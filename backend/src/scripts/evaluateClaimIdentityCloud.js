const fs = require('node:fs/promises');
const assert = require('node:assert/strict');

async function main() {
  if (!process.argv.includes('--allow-cloud')) throw Error('--allow-cloud required');
  const output = process.argv.find(x => x.startsWith('--output='))?.slice(9);
  if (!output) throw Error('--output required');
  Object.assign(process.env, { SUPPORT_REASONING_ENGINE: 'codex_cloud', SUPPORT_CODEX_PERSISTENT_THREADS: 'true', SUPPORT_CODEX_CANARY_PHONE: '', OPENAI_API_KEY: '' });
  require('../config');
  const live = new (require('@prisma/client').PrismaClient)();
  const store = require('../test/supportStore').createSupportStore();
  const sessions = require('../pilots/codexCloud/memoryStore').memoryStore();
  Object.assign(store.db, { codexConversationSession: sessions.db.codexConversationSession,
    codexConversationTurn: sessions.db.codexConversationTurn, codexCloudCredential: live.codexCloudCredential });
  global.__soporteExotimerPrisma = store.db;
  const api = require('../services/racelineClient');
  const request = api.apiRequest;
  let deniedWrites = 0, deliveries = 0;
  api.apiRequest = args => {
    if (args.method && args.method !== 'GET') { deniedWrites++; throw Error('Evaluation forbids domain writes'); }
    return request(args);
  };
  api.apiMultipartRequest = () => { deniedWrites++; throw Error('Evaluation forbids uploads'); };
  const client = require('../services/exotimerClient');
  const execute = client.executeAction;
  const simulatedWrites = [];
  client.executeAction = async (role, name, input, options) => {
    if (name.startsWith('EXOTIMER_GET_')) return execute(role, name, input, options);
    assert.equal(name, 'EXOTIMER_UPDATE_RESULT_PARTICIPANT_DATA', 'Only an identity correction can be simulated');
    assert.equal(Number(input.competitionId), 734);
    assert.equal(String(input.dorsal), '11453');
    assert.equal(input.participantName, 'Yajahira');
    assert.equal(input.participantLastname, 'Hurtado');
    simulatedWrites.push({ name, input });
    return { simulated: true, changed: { resultId: input.resultId, dorsal: '11453',
      after: { participantName: 'Yajahira', participantLastname: 'Hurtado' } },
      verification: { verified: true, publicVerified: true, simulated: true } };
  };
  require('../services/whatsappOutbox').deliver = async () => { deliveries++; return { status: 'SIMULATED' }; };
  const processor = require('../services/supportProcessor');
  const report = { startedAt: new Date().toISOString(), productionResultWrites: false, productionSupportWrites: false,
    whatsappSent: false, mutationVerification: 'SIMULATED ONLY; no claim of live result correction', checkpoints: [] };
  try {
    const conversation = await live.conversation.findUnique({ where: { id: 614 } });
    const history = await live.message.findMany({ where: { conversationId: 614, id: { lte: 5481 } }, omit: { mediaData: true }, orderBy: { id: 'asc' } });
    store.tables.conversation.push({ ...conversation, status: 'OPEN', classification: history.find(m => m.id === 5476)?.aiMetadata?.classification });
    store.tables.supportPolicy.push(...await live.supportPolicy.findMany());
    store.tables.message.push(...history.filter(m => m.id <= 5476));
    for (const messageId of [5477, 5479, 5481]) {
      const inbound = history.find(m => m.id === messageId);
      store.tables.message.push({ ...inbound, aiMetadata: null, supportCaseId: null, createdAt: new Date(), timestamp: new Date(Date.now() + 1000) });
      const result = await processor.processConversationReply(614);
      const c = result.classification;
      const check = { messageId, action: c.action, needsHuman: c.needsHuman, remainingRequests: c.remainingRequests,
        summary: c.summary, reply: result.reply, status: store.tables.conversation[0].status,
        cases: store.tables.supportCase.map(x => ({ id: x.id, status: x.status })), trace: c.agentAudit?.trace };
      report.checkpoints.push(check);
      await fs.writeFile(output, JSON.stringify(report, null, 2));
      assert.equal(c.needsHuman, false, 'Same sender forms must not cause unsupported human escalation');
      assert.equal(store.tables.supportCase.length, 1, 'Followups must retain one pending case');
      assert.equal(deniedWrites, 0);
      if (messageId !== 5481 || !simulatedWrites.length) {
        assert.notEqual(check.status, 'RESOLVED');
        assert.ok(c.remainingRequests?.length);
      } else {
        assert.deepEqual(c.remainingRequests, []);
        assert.equal(check.status, 'RESOLVED');
      }
      console.log(JSON.stringify({ messageId, passed: true, action: c.action, status: check.status, reply: check.reply }));
    }
    const turns = [...sessions.turns.values()];
    assert.ok(turns.every(t => t.status === 'COMPLETE'));
    assert.equal(new Set(turns.map(t => t.output?.sessionId)).size, 1);
    assert.equal(deliveries, 3);
    report.simulatedWrites = simulatedWrites;
    report.stages = turns.map(t => ({ messageId: t.messageId, stage: t.stage, status: t.status, sessionId: t.output?.sessionId }));
    report.passed = true;
    await fs.writeFile(output, JSON.stringify(report, null, 2));
  } finally { await live.$disconnect(); }
}
main().catch(e => { console.error({ code: e.code || e.name, message: e.message }); process.exitCode = 1; });
