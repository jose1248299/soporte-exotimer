const fs = require('node:fs/promises');
const assert = require('node:assert/strict');

async function main() {
  if (!process.argv.includes('--allow-cloud')) throw Error('--allow-cloud required');
  const output = process.argv.find(x => x.startsWith('--output='))?.slice(9);
  if (!output) throw Error('--output required');
  Object.assign(process.env, { SUPPORT_REASONING_ENGINE: 'codex_cloud', SUPPORT_CODEX_PERSISTENT_THREADS: 'true', OPENAI_API_KEY: '' });
  require('../config');
  const { PrismaClient } = require('@prisma/client');
  const live = new PrismaClient();
  const store = require('../test/supportStore').createSupportStore();
  const sessions = require('../pilots/codexCloud/memoryStore').memoryStore();
  Object.assign(store.db, { codexConversationSession: sessions.db.codexConversationSession,
    codexConversationTurn: sessions.db.codexConversationTurn, codexCloudCredential: live.codexCloudCredential });
  global.__soporteExotimerPrisma = store.db;
  const client = require('../services/racelineClient');
  const api = client.apiRequest;
  let deniedWrites = 0, deliveries = 0;
  client.apiRequest = args => {
    if (args.method && args.method !== 'GET') { deniedWrites++; throw Error('Evaluation forbids domain writes'); }
    return api(args);
  };
  client.apiMultipartRequest = () => { deniedWrites++; throw Error('Evaluation forbids uploads'); };
  require('../services/whatsappOutbox').deliver = async () => { deliveries++; return { status: 'SIMULATED' }; };
  const processor = require('../services/supportProcessor');
  const report = { productionResultWrites: false, productionSupportWrites: false, whatsappSent: false, cases: [] };
  try {
    for (const [conversationId, messageId] of [[611, 5456], [612, 5457], [613, 5461]]) {
      store.reset();
      const conversation = await live.conversation.findUnique({ where: { id: conversationId } });
      const messages = await live.message.findMany({ where: { conversationId, id: { lte: messageId } }, omit: { mediaData: true }, orderBy: { id: 'asc' } });
      for (const m of messages) m.aiMetadata = null;
      store.tables.conversation.push(conversation);
      store.tables.message.push(...messages);
      store.tables.supportCase.push(...await live.supportCase.findMany({ where: { conversationId } }));
      store.tables.supportAction.push(...await live.supportAction.findMany({ where: { conversationId } }));
      store.tables.supportPolicy.push(...await live.supportPolicy.findMany());
      const result = await processor.processConversationReply(conversationId);
      const turns = [...sessions.turns.values()].filter(x => x.conversationId === conversationId);
      const classification = result.classification;
      const check = { conversationId, bib: classification.actionInput?.dorsal, action: classification.action,
        remainingRequests: classification.remainingRequests, status: store.tables.conversation[0].status,
        resolution: classification.resolutionAudit, reply: result.reply,
        sessionId: sessions.sessions.get(conversationId)?.sessionId,
        stages: turns.map(t => ({ stage: t.stage, status: t.status, sessionId: t.output?.sessionId })),
        trace: classification.agentAudit?.trace, deniedWrites };
      report.cases.push(check);
      await fs.writeFile(output, JSON.stringify(report, null, 2));
      assert.ok(turns.some(t => t.stage.startsWith('investigate:') && t.status === 'COMPLETE'));
      assert.ok(turns.some(t => t.stage.startsWith('respond:') && t.status === 'COMPLETE'));
      assert.equal(new Set(turns.map(t => t.output?.sessionId)).size, 1);
      assert.equal(deniedWrites, 0);
      if (conversationId === 611) {
        assert.equal(check.status, 'RESOLVED');
        assert.equal(check.resolution?.verified, true);
        assert.equal(check.resolution?.officialTimeMs, 2533000);
      } else {
        assert.notEqual(check.status, 'RESOLVED');
        assert.ok(check.remainingRequests?.length);
        assert.equal(classification.needsHuman, false);
      }
      console.log(JSON.stringify({ conversationId, passed: true, status: check.status, action: check.action, stages: check.stages.map(t => t.stage) }));
    }
    report.passed = true; report.simulatedOutboxResponses = deliveries;
    await fs.writeFile(output, JSON.stringify(report, null, 2));
  } finally { await live.$disconnect(); }
}
main().catch(e => { console.error({ code: e.code || e.name, message: e.message }); process.exitCode = 1; });
