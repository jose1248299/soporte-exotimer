const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../test/supportStore').createSupportStore();
global.__soporteExotimerPrisma = store.db;
process.env.SUPPORT_REASONING_ENGINE = 'codex_cloud';
process.env.SUPPORT_CODEX_PERSISTENT_THREADS = 'false';
const ai = require('./ai');
const client = require('./exotimerClient');
const outbox = require('./whatsappOutbox');
const result = { id: 123, dorsal: 11453, chip: '11453', state: 'finalizado', official_time_ms: 4230349,
  participant: { name: 'Maria Jose', lastname: 'Reyes' }, event: { name: '10K' } };

for (const mode of ['ownership', 'pending', 'category', 'identity', 'human']) test(`published result does not close ${mode} claim`, async () => {
  const { inspectAthleteResultPreflight } = require('./supportProcessor');
  const classification = { userType: 'ATHLETE', intent: 'resultado no publicado', summary: 'Revisar resultado',
    action: 'EXOTIMER_CREATE_RESULT_CORRECTION_CASE', needsHuman: mode === 'human',
    remainingRequests: mode === 'pending' ? ['Verificar quien corrio'] : [],
    actionInput: { competitionId: 734, dorsal: '11453', athleteName: mode === 'identity' ? 'Yajahira Hurtado' : 'Maria Jose Reyes',
      ...(mode === 'category' ? { targetField: 'categoria' } : {}) } };
  const preflight = await inspectAthleteResultPreflight({ classification, userType: 'ATHLETE',
    text: mode === 'ownership' ? 'Corri con dorsal de otra persona y no aparece mi resultado' : 'No aparece mi resultado',
    execute: async (_role, action) => action === 'EXOTIMER_GET_RESULTS' ? [result] : result });
  assert.equal(preflight.resolution, null);
  assert.equal(preflight.classification.action, classification.action);
  assert.equal(preflight.classification.needsHuman, classification.needsHuman);
  assert.deepEqual(preflight.classification.remainingRequests, classification.remainingRequests);
});

test('pending ownership survives followups and thanks in one support case', async t => {
  store.reset();
  store.tables.conversation.push({ id: 1, channel: 'WHATSAPP', phone: '51999999999', userType: 'ATHLETE', status: 'OPEN' });
  t.mock.method(ai, 'classifyMessage', async () => ({ userType: 'ATHLETE', confidence: 1,
    intent: 'resultado no aparece', summary: 'Confirmar titular del resultado, mismo remitente',
    action: 'EXOTIMER_CREATE_RESULT_CORRECTION_CASE', needsHuman: false,
    actionInput: { competitionId: 734, resultId: 123, dorsal: '11453', athleteName: 'Yajahira Hurtado', requestedCorrection: 'Revisar atribucion' },
    remainingRequests: ['Confirmar nombre completo de quien corrio'] }));
  t.mock.method(ai, 'composeReply', async () => 'Confirma el nombre completo de quien corrio.');
  const execute = t.mock.method(client, 'executeAction', async (_role, name) => {
    if (name === 'EXOTIMER_GET_RESULTS') return [result];
    if (name === 'EXOTIMER_GET_RESULT_DETAIL') return result;
    if (name === 'EXOTIMER_CREATE_RESULT_CORRECTION_CASE') return { created: true };
    throw Error('Unexpected mutation: ' + name);
  });
  const deliver = t.mock.method(outbox, 'deliver', async () => ({ status: 'SIMULATED' }));
  delete require.cache[require.resolve('./supportProcessor')];
  const processor = require('./supportProcessor');
  for (const content of ['Corri con dorsal de otra persona, no aparece mi resultado', '11453', 'Gracias']) {
    await store.db.message.create({ data: { conversationId: 1, direction: 'INBOUND', contentType: 'TEXT', content,
      timestamp: new Date(Date.now() + 1000), createdAt: new Date() } });
    await processor.processConversationReply(1);
    assert.notEqual(store.tables.conversation[0].status, 'RESOLVED');
    assert.equal(store.tables.supportCase.length, 1);
    assert.notEqual(store.tables.supportCase[0].status, 'RESOLVED');
    assert.doesNotMatch(store.tables.supportCase[0].summary, /Resultado verificado como actualizado/);
  }
  assert.equal(deliver.mock.callCount(), 3);
  assert.ok(execute.mock.calls.every(c => ['EXOTIMER_GET_RESULTS', 'EXOTIMER_GET_RESULT_DETAIL', 'EXOTIMER_CREATE_RESULT_CORRECTION_CASE'].includes(c.arguments[1])));
});
