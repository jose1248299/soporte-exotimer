const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../test/supportStore').createSupportStore();
global.__soporteExotimerPrisma = store.db;
process.env.SUPPORT_REASONING_ENGINE = 'codex_cloud';
process.env.SUPPORT_CODEX_PERSISTENT_THREADS = 'false';
const ai = require('./ai');
const client = require('./exotimerClient');
const reads = require('./supportAgentReads');
const outbox = require('./whatsappOutbox');

for (const mode of ['resolved', 'partial', 'publication_pending']) test(`Video Finish processor persists ${mode} without repeating a result mutation`, async t => {
  store.reset();
  store.tables.conversation.push({ id: 1, channel: 'WHATSAPP', phone: '51999999999', userType: 'ATHLETE', status: 'OPEN' });
  store.tables.message.push({ id: 1, conversationId: 1, direction: 'INBOUND', contentType: 'TEXT', timestamp: new Date(), createdAt: new Date(),
    content: '[Hallazgo generado por Finisher Data]\nOrigen: recuperacion autoservicio de resultado\nID Evento: 734\nFecha: 2026-12-06\nDorsal declarado: 441\nNombre completo: Anderson Achury Aranda\nDistancia declarada: 5K\nHora marcada en el evento: 07:56:31\nDetalle visual: gorra blanca' });
  t.mock.method(ai, 'classifyMessage', async () => ({ userType: 'ATHLETE', confidence: 1, intent: 'already_published', summary: 'Llegada publicada', action: null,
    actionInput: { competitionId: 734, resultId: 203939, dorsal: '441', targetField: 'tiempo' }, needsHuman: false,
    remainingRequests: mode === 'partial' ? ['Confirmar categoria'] : [] }));
  t.mock.method(ai, 'composeReply', async () => 'Tu resultado esta disponible.');
  const execute = t.mock.method(client, 'executeAction', async (_role, name) => {
    assert.equal(name, 'EXOTIMER_GET_RESULT_DETAIL'); return null;
  });
  t.mock.method(reads, 'createReadTools', () => ({ handleTool: async () => ({ id: 203939, competitionId: 734, dorsal: 441,
    name: 'Anderson Achuri Aranda', eventName: '5K', state: 'finalizado', officialTimeMs: 2533000, finishAt: '2026-12-06T07:56:31Z',
    assignments: [{ key: 'loc_Meta', rawId: 305758, readAt: '2026-12-06T07:56:31Z', elapsedMs: 2533000 }],
    publication: mode === 'publication_pending' ? null : { sourceResultId: 203939, state: 'finalizado', officialTimeMs: 2533000, finishAt: '2026-12-06T07:56:31Z' } }) }));
  const deliver = t.mock.method(outbox, 'deliver', async () => ({ status: 'SENT' }));
  delete require.cache[require.resolve('./supportProcessor')];
  await require('./supportProcessor').processConversationReply(1);
  assert.ok(execute.mock.calls.every(call => call.arguments[1] === 'EXOTIMER_GET_RESULT_DETAIL'));
  assert.equal(deliver.mock.callCount(), 1);
  assert.equal(store.tables.conversation[0].status === 'RESOLVED', mode === 'resolved');
  assert.equal(store.tables.supportCase[0].status === 'RESOLVED', mode === 'resolved');
  assert.equal(store.tables.message.filter(m => m.direction === 'OUTBOUND').length, 1);
  if (mode === 'resolved') {
    await require('./supportProcessor').processConversationReply(1);
    assert.equal(deliver.mock.callCount(), 1);
  }
});
