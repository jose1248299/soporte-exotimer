const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../test/supportStore').createSupportStore();
global.__soporteExotimerPrisma = store.db;
let scenario;
const domain = require('./racelineClient');
domain.apiRequest = async request => scenario.api(request);
const waba = require('./waba');
waba.sendTextMessage = async () => {
  scenario.sends++;
  if (scenario.sendFailure) throw Object.assign(new Error('Lost acknowledgement'), { code: 'ETIMEDOUT' });
  return { messages: [{ id: 'wamid.acceptance-test' }] };
};
const config = require('../config');
config.openai.apiKey = 'test-only';
process.env.SUPPORT_REASONING_ENGINE = 'agents_api';
process.env.DATABASE_URL = 'test-only-not-a-database';
const { processConversationReply } = require('./supportProcessor');
const { withEvaluationTools } = require('./supportAgentsApi');
const { recordStatuses } = require('./whatsappDelivery');
const outbox = require('./whatsappOutbox');

function setup(options = {}) {
  store.reset();
  const now = new Date(Date.now() - 1000);
  store.tables.conversation.push({ id: 1, channel: 'WHATSAPP', userType: 'ATHLETE', phone: '51900000001', status: 'OPEN', classification: null });
  store.tables.message.push({ id: 1, conversationId: 1, competitionId: 606, direction: 'INBOUND',
    content: 'Mi dorsal 1186 no aparece. Soy Atleta Ejemplo.', contentType: 'IMAGE', timestamp: now, createdAt: now,
    mediaAnalysis: { confidence: 0.95, extracted: { dorsal: '1186' } } });
  const before = { id: 201351, competition_id: 606, registration_id: 35980, event_id: 1781, category_id: 6112,
    participant_display_name: 'Atleta Ejemplo', dorsal: null, chip: null, gender: 'Masculino', salida: '6K', updated_at: 'v1' };
  const raws = [{ id: 238735, chip: '1186', location: 'SALIDA', read_at: '2026-11-29T06:22:51.660Z' },
    { id: 241684, chip: '1186', location: 'META', read_at: '2026-11-29T07:11:28.753Z' }];
  const after = { ...before, dorsal: 1186, chip: '1186', state: 'finalizado', official_time_ms: 2917093,
    finish_at: raws[1].read_at, raw_assignments: raws.map(x => ({ location: x.location, raw_id: x.id, elapsed_ms: 2917093 })) };
  const decision = { userType: 'ATHLETE', confidence: 0.95, intent: 'recover_result', summary: 'Recuperar asociacion verificada.',
    action: 'EXOTIMER_RECOVER_RESULT_BIB_CHIP', actionInput: { competitionId: 606, resultId: before.id, registrationId: 35980,
      newDorsal: '1186', athleteName: 'Atleta Ejemplo' }, needsHuman: false, remainingRequests: options.partial ? ['Revisar categoria'] : [] };
  let finalText, sessions = 0;
  scenario = { sends: 0, writes: 0, composeAttempts: 0, ...options,
    api: async request => {
      if (request.method === 'PATCH') { scenario.writes++; return after; }
      assert.ok(!request.method || request.method === 'GET', 'Unexpected domain mutation');
      if (request.path.includes('/detail/')) return { item: scenario.writes ? after : before };
      if (request.path.includes('/admin/')) return [scenario.writes ? after : before];
      if (request.path.includes('/raws/')) return raws;
      if (request.path.includes('/inscriptions/')) return { id: 35980, competition_id: 606, event_id: 1781, category_id: 6112,
        participant_payload: { display_name: 'Atleta Ejemplo' } };
      if (request.path.startsWith('/results/')) return scenario.publicPending ? [] : [{ source_result_id: before.id, state: 'finalizado', official_time_ms: 2917093 }];
      throw Error(`Unexpected fixture read: ${request.path}`);
    },
    transport: async (path, request = {}) => {
      if (request.method === 'DELETE' || path.endsWith('/events')) return {};
      if (!path) {
        if (request.data.agent.text) finalText = JSON.stringify({ ...decision, actionInput: JSON.stringify(decision.actionInput) });
        else {
          scenario.composeAttempts++;
          if (scenario.failComposeOnce && scenario.composeAttempts === 1) throw Object.assign(new Error('Temporary provider failure'), { code: 'agents_http_timeout' });
          const context = JSON.parse(request.data.input);
          finalText = context.actionPending ? 'Tu solicitud queda pendiente de revision.' :
            context.actionError ? 'La correccion no quedo verificada.' :
              'Tu resultado figura publicado en 00:48:37.093. Actualiza la pagina para verlo.';
        }
        return { id: `sess_fixture${++sessions}` };
      }
      if (path.includes('/turns?')) return { data: [{ id: 'turn_fixture', status: 'completed' }] };
      if (path.includes('/items?')) return { data: [{ type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
        content: [{ type: 'output_text', text: finalText }] }] };
      throw Error(`Unexpected model request ${path}`);
    } };
  if (options.requiresHuman || options.disabled) store.tables.supportPolicy.push({ userType: 'ATHLETE',
    actionName: decision.action, enabled: !options.disabled, requiresHuman: Boolean(options.requiresHuman) });
  return scenario;
}
const run = () => withEvaluationTools({ tools: [], transport: scenario.transport }, () => processConversationReply(1));

test('cloud decision traverses real handler, case persistence and outbox; only acknowledgement proves delivery', async () => {
  const s = setup(); await run();
  assert.equal(s.writes, 1); assert.equal(s.sends, 1);
  const message = store.tables.message.find(x => x.direction === 'OUTBOUND');
  assert.equal(message.deliveryStatus, 'ACCEPTED'); assert.equal(store.tables.supportCase[0].status, 'RESOLVED');
  assert.equal(store.tables.supportAction.at(-1).output.verification.officialTimeMs, 2917093);
  assert.equal(message.aiMetadata.classification.agentAudit.provider, 'agents_api');
  await recordStatuses([{ id: message.providerMessageId, status: 'delivered', timestamp: Math.floor(Date.now() / 1000) }], store.db);
  assert.equal(message.deliveryStatus, 'DELIVERED');
  await run(); assert.equal(s.writes, 1); assert.equal(s.sends, 1);
});

test('a completed recovery does not close the remaining category request', async () => {
  setup({ partial: true }); await run(); assert.notEqual(store.tables.supportCase[0].status, 'RESOLVED');
});

for (const option of ['requiresHuman', 'disabled']) test(`cloud action respects saved policy ${option}`, async () => {
  const s = setup({ [option]: true }); await run(); assert.equal(s.writes, 0);
  assert.equal(store.tables.conversation[0].status, 'WAITING_HUMAN');
});

test('composition failure after verified mutation retries without repeating the correction', async () => {
  const s = setup({ failComposeOnce: true }); await assert.rejects(run(), e => e.code === 'agents_http_timeout');
  assert.equal(s.writes, 1); assert.equal(s.sends, 0);
  await run(); assert.equal(s.writes, 1); assert.equal(s.sends, 1);
  assert.equal(store.tables.supportAction.at(-1).status, 'SKIPPED');
});

test('uncertain WhatsApp acceptance never re-executes correction or resends blindly', async () => {
  const s = setup({ sendFailure: true }); await run();
  const message = store.tables.message.find(x => x.direction === 'OUTBOUND'); assert.equal(message.deliveryStatus, 'UNKNOWN');
  await outbox.recover(); await run(); assert.equal(s.sends, 1); assert.equal(s.writes, 1);
});

test('busy recovery goes back to the reply queue without a permanent failed-action deduplication', async () => {
  const s = setup(), query = store.db.$queryRaw;
  store.db.$queryRaw = async () => [{ locked: false }];
  try { await assert.rejects(run(), e => e.code === 'RECOVERY_BUSY'); }
  finally { store.db.$queryRaw = query; }
  assert.equal(s.writes, 0); assert.equal(s.sends, 0); assert.equal(store.tables.supportAction.at(-1).status, 'SKIPPED');
  await run(); assert.equal(s.writes, 1); assert.equal(s.sends, 1);
});

test('publication lag is retried without another correction or premature resolution', async () => {
  const s = setup({ publicPending: true });
  await assert.rejects(run(), e => e.code === 'RECOVERY_PUBLICATION_PENDING');
  assert.equal(s.writes, 1); assert.equal(s.sends, 0);
  const action = store.tables.supportAction.at(-1);
  assert.equal(action.status, 'SKIPPED'); assert.equal(action.output.publicVerified, false);
  assert.notEqual(store.tables.supportCase[0]?.status, 'RESOLVED');
  s.publicPending = false;
  await run(); assert.equal(s.writes, 1); assert.equal(s.sends, 1);
  assert.equal(store.tables.supportCase[0].status, 'RESOLVED');
});
