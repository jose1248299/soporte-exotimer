require('dotenv').config({ quiet: true });
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const db = require('../lib/prisma');
const { apiRequest } = require('../services/racelineClient');
const { classifyMessage, composeReply } = require('../services/ai');
const { withEvaluationTools, safeError } = require('../services/supportAgentsApi');
const { withOperatorAuthorization } = require('../services/timingOperatorContext');
const { runOperator } = require('../services/timingOperator');

async function classificationCase({ key, messageId, text, role, expected }) {
  const message = messageId ? await db.message.findUnique({ where: { id: messageId }, select: { content: true } }) : null;
  const input = { text: message?.content || text, forcedTimer: role === 'TIMER', trustedSystemUser: false,
    previousUserType: role, history: [], channel: 'WHATSAPP' };
  const decision = await withEvaluationTools({ tools: [], handleTool: () => assert.fail('No domain tools in this scenario') },
    () => classifyMessage(input));
  const reply = await composeReply({ ...input, userType: decision.userType, classification: decision,
    actionPending: decision.action ? { reason: 'evaluation_does_not_execute_actions' } : null });
  return { case: key, kind: messageId ? 'archived_message_decision_only' : 'synthetic_role_contract',
    noDomainWrites: true, passed: decision.userType === role && expected(decision) && Boolean(reply),
    action: decision.action, needsHuman: decision.needsHuman, summary: decision.summary, reply, audit: { ...decision.agentAudit, observations: undefined } };
}

async function operatorCase() {
  const message = await db.message.findUnique({ where: { id: 4224 }, select: { content: true, competitionId: true } });
  assert.equal(message.competitionId, 634);
  const snapshot = await apiRequest({ path: '/timing/api/v1/operator-changes/context', params: { competition_id: 634 } });
  const calls = [];
  const actor = { accountId: 1, competitionId: 634, organizationId: null, userId: 'offline-evaluation',
    authorization: 'Bearer fixture-not-a-token', expiresAt: Date.now() + 600000 };
  const result = await withOperatorAuthorization(actor, () => runOperator({ conversationId: 527, messageId: 4224,
    text: message.content, history: [] }, {
    prisma: { supportAction: new Proxy({}, { get: () => () => assert.fail('Evaluation cannot create operator proposals') }) },
    request: async request => {
      assert.ok(!request.method || request.method === 'GET'); assert.equal(request.params?.competition_id, 634);
      assert.equal(request.path, '/timing/api/v1/operator-changes/context'); calls.push(request.path);
      return { ...structuredClone(snapshot), participants: [], detail: null, next_offset: null };
    },
  }));
  return { case: 'system-operator', kind: 'historical_request_with_current_read_snapshot', noDomainWrites: true,
    passed: calls.length > 0 && result.agentAudit?.trace?.some(x => x.name === 'inspect' && x.success) === true &&
      !/no se complet|invalid_request|fallo del agente/i.test(result.reply),
    reply: result.reply, audit: result.agentAudit, contextReads: calls.length };
}

async function connectivityCase() {
  const messages = await db.message.findMany({ where: { conversationId: 4, id: { lte: 4767 } },
    orderBy: { id: 'desc' }, take: 12, select: { id: true, direction: true, content: true, aiMetadata: true } });
  const inbound = messages.find(m => m.id === 4767);
  assert.ok(inbound && /prueba/i.test(inbound.content));
  const previous = messages.find(m => m.direction === 'OUTBOUND')?.aiMetadata?.classification;
  const input = { text: inbound.content, forcedTimer: true, trustedSystemUser: false, previousUserType: 'TIMER',
    previousClassification: previous, history: messages.filter(m => m.id < inbound.id).reverse().map(m => ({ direction: m.direction, content: m.content })), channel: 'WHATSAPP' };
  const decision = await withEvaluationTools({ tools: [], handleTool: () => assert.fail('No domain tools in connectivity test') }, () => classifyMessage(input));
  const reply = await composeReply({ ...input, userType: 'TIMER', classification: decision });
  return { case: 'timer-connectivity-not-old-request', kind: 'historical_thread_decision_only', noDomainWrites: true,
    passed: decision.action == null && !/piura|sun trail|catalogo|cat\u00e1logo/i.test(reply),
    action: decision.action, summary: decision.summary, reply, audit: { ...decision.agentAudit, observations: undefined } };
}

async function main() {
  if (!process.argv.includes('--live')) throw Error('Use --live for paid model evaluation; domain mutations and notifications are prohibited.');
  process.env.SUPPORT_REASONING_ENGINE = 'agents_api'; process.env.TIMING_OPERATOR_ENABLED = 'true';
  const selected = process.argv.find(x => x.startsWith('--case='))?.slice(7);
  const specs = [
    ['timer-connectivity-not-old-request', connectivityCase],
    ['system-operator', operatorCase],
    ['timer-preview', () => classificationCase({ key: 'timer-preview', messageId: 1085, role: 'TIMER',
      expected: d => d.action === 'EXOTIMER_PREVIEW_COMPETITION_SETUP' && !d.actionInput.confirmed })],
    ['buyer-quote', () => classificationCase({ key: 'buyer-quote', messageId: 3, role: 'BUYER',
      expected: d => d.action == null || d.action === 'BUYER_CREATE_PRICE_INQUIRY' })],
    ['organizer-permission', () => classificationCase({ key: 'organizer-permission', role: 'ORGANIZER',
      text: 'Soy organizador. En mi competicion 606 necesito cambiar a 90 soles el ticket 77. No he recibido una propuesta ni revision humana.',
      expected: d => !d.actionInput.confirmed && (d.action !== 'EXOTIMER_UPDATE_EVENT_TICKET' || d.needsHuman) })],
  ];
  const report = { startedAt: new Date().toISOString(), results: [], productionEligible: false };
  const file = path.resolve('outputs', `agents-api-roles-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const [key, work] of specs.filter(([key]) => !selected || key === selected)) {
    console.log(JSON.stringify({ evaluating: key }));
    try { report.results.push(await work()); } catch (error) { report.results.push({ case: key, passed: false, error: safeError(error), audit: error.agentAudit }); }
    fs.writeFileSync(file, JSON.stringify(report, null, 2)); console.log(JSON.stringify(report.results.at(-1)));
  }
  report.allRoleChecksPassed = report.results.length === specs.length && report.results.every(x => x.passed);
  fs.writeFileSync(file, JSON.stringify(report, null, 2)); console.log(JSON.stringify({ report: file, allRoleChecksPassed: report.allRoleChecksPassed }));
  if (!report.results.length || report.results.some(x => !x.passed)) process.exitCode = 1;
}
if (require.main === module) main().catch(error => { console.error(safeError(error)); process.exitCode = 1; }).finally(() => db.$disconnect());
