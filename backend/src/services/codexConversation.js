const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const scope = new AsyncLocalStorage();
const fail = code => Object.assign(new Error(code), { code });
const enabled = () => process.env.SUPPORT_CODEX_PERSISTENT_THREADS === 'true';
const current = () => scope.getStore();
const json = value => JSON.parse(JSON.stringify(value));

// One lease spans investigation, domain operations and the durable outbox commit.
async function withConversation({ conversationId, messageId }, work, {
  db = require('../lib/prisma'), environmentId = process.env.SUPPORT_CODEX_ENV_ID,
  now = Date.now, leaseMs = 120000, heartbeatMs = 20000,
} = {}) {
  if (!Number.isSafeInteger(conversationId) || !Number.isSafeInteger(messageId) || !environmentId) throw fail('codex_conversation_scope_invalid');
  const owner = randomUUID(), table = db.codexConversationSession;
  await table.upsert({ where: { conversationId }, create: { conversationId, environmentId }, update: {} });
  let expires = now() + leaseMs, lost = false;
  const claim = await table.updateMany({ where: { conversationId, environmentId, blockedReason: null,
    OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date(now()) } }] },
    data: { leaseOwner: owner, leaseUntil: new Date(expires) } });
  if (claim.count !== 1) throw fail('codex_conversation_busy_or_blocked');
  const where = () => ({ conversationId, leaseOwner: owner, leaseUntil: { gt: new Date(now()) } });
  const assertActive = () => { if (lost || now() >= expires) throw fail('codex_conversation_lease_lost'); };
  const save = async data => {
    assertActive();
    const result = await table.updateMany({ where: where(), data });
    if (result.count !== 1) { lost = true; throw fail('codex_conversation_lease_lost'); }
  };
  let heartbeat = Promise.resolve();
  const timer = setInterval(() => {
    heartbeat = heartbeat.then(async () => {
      const next = now() + leaseMs;
      try { await save({ leaseUntil: new Date(next) }); expires = next; } catch { lost = true; }
    });
  }, heartbeatMs);
  timer.unref?.();
  try {
    const row = await table.findUnique({ where: { conversationId } });
    const context = { conversationId, messageId, sessionId: row.sessionId, lastMessageId: row.lastMessageId,
      db, assertActive, step: 0, receipts: [], attemptedActions: new Set(), sentHistoryIds: new Set(),
      assertLease: () => save({ leaseOwner: owner }),
      checkpointMessages: lastMessageId => save({ lastMessageId }),
      block: reason => save({ blockedReason: reason }),
      async onSession(id) {
        if (context.sessionId && id !== context.sessionId) throw fail('codex_session_mismatch');
        await save({ sessionId: id }); context.sessionId = id;
      },
    };
    return await scope.run(context, work);
  } finally {
    clearInterval(timer); await heartbeat;
    await table.updateMany({ where: { conversationId, leaseOwner: owner }, data: { leaseOwner: null, leaseUntil: null } });
  }
}

async function runStage(stage, options, run) {
  const ctx = current();
  if (!ctx) return run(options);
  ctx.assertActive();
  await ctx.assertLease();
  const key = { conversationId: ctx.conversationId, messageId: ctx.messageId, stage: `${stage}:${ctx.step}` };
  const where = { conversationId_messageId_stage: key };
  const table = ctx.db.codexConversationTurn;
  const previous = await table.findUnique({ where });
  if (previous?.status === 'COMPLETE') {
    options.restoreStageState?.(previous.output.stageState);
    return previous.output;
  }
  // A process may have died after a remote tool/write. Never replay that turn blindly.
  if (previous) throw fail('codex_turn_reconciliation_required');
  await table.create({ data: key });
  try {
    const result = await run({ ...options, sessionId: ctx.sessionId || undefined,
      onSession: async id => { await ctx.onSession(id); await options.onSession?.(id); },
      assertActive: ctx.assertActive,
      instructions: `${options.instructions}\nContinua este mismo hilo de soporte. Etapa ${stage}, mensaje ${ctx.messageId}, paso ${ctx.step}. Las reglas y el estado fresco de esta solicitud prevalecen sobre recuerdos anteriores. No repitas operaciones completadas. Cambiar de evento o persona exige validar otra vez su identidad. No afirmes envio hasta que el backend aporte el acuse.`,
    });
    await ctx.assertLease();
    const output = { ...result, ...(options.getStageState ? { stageState: options.getStageState() } : {}) };
    await table.update({ where, data: { status: 'COMPLETE', output: json(output) } });
    return result;
  } catch (error) {
    // Keep the RUNNING marker if persistence fails: fail closed on the next execution.
    await table.update({ where, data: { status: 'BLOCKED' } }).catch(() => {});
    await ctx.block('codex_turn_reconciliation_required').catch(() => {});
    throw error;
  }
}

function historyDelta(history) {
  const ctx = current();
  if (!ctx) return history;
  const delta = history.filter(m => !m.id || (m.id > ctx.lastMessageId && !ctx.sentHistoryIds.has(m.id)));
  delta.forEach(m => { if (m.id) ctx.sentHistoryIds.add(m.id); });
  return delta;
}

async function checkpointMessages(lastMessageId) {
  const ctx = current();
  if (!ctx) return;
  ctx.assertActive();
  await ctx.checkpointMessages(lastMessageId);
}

function canContinue({ classification, actionResult, actionError, actionPending, key }, ctx = current()) {
  if (!ctx || !classification.action || !key || ctx.attemptedActions.has(key)) return false;
  ctx.attemptedActions.add(key);
  return ctx.step < 3 && classification.remainingRequests?.length > 0 &&
    actionResult?.verification?.verified === true && !actionError && !actionPending &&
    !classification.needsHuman && !actionResult.needsRepair;
}

function historyTools() {
  const ctx = current();
  if (!ctx) return null;
  return {
    tools: [{ type: 'function', name: 'read_conversation_history',
      description: 'Lee mensajes y evidencias anteriores SOLO de este remitente. Pagina hacia atras con beforeMessageId; no acepta otro conversationId. Las acciones recientes se incluyen como auditoria, no como autorizacion.',
      parameters: { type: 'object', properties: { beforeMessageId: { type: 'integer' } }, additionalProperties: false } }],
    async handleTool(name, args) {
      if (name !== 'read_conversation_history' || Object.keys(args).some(k => k !== 'beforeMessageId') ||
          (args.beforeMessageId !== undefined && (!Number.isSafeInteger(args.beforeMessageId) || args.beforeMessageId < 1))) throw fail('codex_history_scope_invalid');
      await ctx.assertLease();
      const messages = await ctx.db.message.findMany({ where: { conversationId: ctx.conversationId,
        id: { lte: ctx.messageId, ...(args.beforeMessageId ? { lt: args.beforeMessageId } : {}) } },
        take: 20, orderBy: { id: 'desc' }, select: { id: true, direction: true, content: true, contentType: true,
          mediaAnalysis: true, timestamp: true, competitionId: true, deliveryStatus: true } });
      return { messages: messages.reverse(), nextBeforeMessageId: messages.length === 20 ? messages[0].id : null };
    },
  };
}

module.exports = { enabled, current, withConversation, runStage, historyDelta, checkpointMessages, canContinue, historyTools };
