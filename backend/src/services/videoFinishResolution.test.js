const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyResolution, findingInHistory } = require('./videoFinishResolution');
const text = `Hola, encontre mi llegada.
[Hallazgo generado por Finisher Data]
Origen: recuperacion autoservicio de resultado
ID Evento: 734
Evento: SOLCA 2026
Fecha: 2026-12-06
Nombre completo: Anderson Achury Aranda
Dorsal declarado: 00441
Distancia declarada: 5K
Hora marcada en el evento: 07:56:31
Timestamp exacto de camara: 2026-12-06T12:56:31.798Z
Detalle visual: Gorra blanca`;
const decision = () => ({ userType: 'ATHLETE', action: null, needsHuman: false, remainingRequests: [],
  actionInput: { competitionId: 734, resultId: 203939, dorsal: '441', targetField: 'tiempo' } });
const snapshot = () => ({ id: 203939, competitionId: 734, dorsal: 441, state: 'finalizado', officialTimeMs: 2533000,
  name: 'Anderson Achuri Aranda', eventName: '5K',
  finishAt: '2026-12-06T07:56:31Z', assignments: [{ key: 'loc_Meta', rawId: 305758, elapsedMs: 2533000, readAt: '2026-12-06T07:56:31Z' }],
  publication: { sourceResultId: 203939, state: 'finalizado', officialTimeMs: 2533000, finishAt: '2026-12-06T07:56:31Z' } });

test('structured Video Finish reaches Cloud investigation instead of the deterministic shortcut', async t => {
  const agents = require('./supportAgentsApi');
  t.mock.method(agents, 'enabled', () => true);
  t.mock.method(agents, 'provider', () => 'codex_cloud');
  t.mock.method(agents, 'needsApiKey', () => false);
  const call = t.mock.method(agents, 'classify', async ({ request }) => {
    assert.match(request.messages[1].content, /videoFinishFinding/);
    return { decision: { ...decision(), confidence: 1, intent: 'already_published', summary: 'Publicado.' }, audit: { provider: 'codex_cloud' } };
  });
  const result = await require('./ai').classifyMessage({ text, history: [] });
  assert.equal(call.mock.callCount(), 1);
  assert.equal(result.action, null);
  assert.deepEqual(result.remainingRequests, []);
});

test('legacy Video Finish retains deterministic handling with explicit completion intent', async t => {
  t.mock.method(require('./supportAgentsApi'), 'enabled', () => false);
  const result = await require('./ai').classifyMessage({ text });
  assert.equal(result.action, 'EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION');
  assert.deepEqual(result.remainingRequests, []);
});

test('already published arrival closes only after fresh exact admin/META/publication reads', async () => {
  let calls = 0;
  const result = await verifyResolution({ classification: decision(), finding: findingInHistory(text) }, { read: async (c, r) => {
    calls++; assert.equal(c, 734); assert.equal(r, 203939); return snapshot();
  } });
  assert.equal(calls, 1);
  assert.equal(result.verified, true);
  assert.equal(result.officialTimeMs, 2533000);
});

for (const [name, change] of [
  ['other public source', r => { r.publication.sourceResultId++; }],
  ['millisecond mismatch', r => { r.publication.officialTimeMs++; }],
  ['missing publication', r => { r.publication = null; }],
  ['META mismatch', r => { r.assignments[0].elapsedMs++; }],
  ['changed arrival', r => { r.finishAt = '2026-12-06T07:56:32Z'; }],
  ['other bib', r => { r.dorsal++; }],
  ['other identity', r => { r.name = 'Otra Persona'; }],
  ['other distance', r => { r.eventName = '10K'; }],
  ['other competition', r => { r.competitionId++; }],
  ['missing META', r => { r.assignments = []; }],
]) test(`does not close on ${name}`, async () => {
  const r = snapshot(); change(r);
  assert.equal((await verifyResolution({ classification: decision(), finding: findingInHistory(text) }, { read: async () => r })).verified, false);
});

for (const change of [c => { c.remainingRequests = ['Revisar categoria']; }, c => { delete c.remainingRequests; },
  c => { c.needsHuman = true; }, c => { c.actionInput.dorsal = '5502'; }]) test('partial or unconfirmed request cannot close', async () => {
  const c = decision(); change(c);
  assert.equal(await verifyResolution({ classification: c, finding: findingInHistory(text) }, { read: async () => { throw Error('Unexpected read'); } }), null);
});

test('a follow-up uses the newest finding in inbound history, not an old assistant message', () => {
  assert.equal(findingInHistory('Gracias', [{ direction: 'INBOUND', content: text }]).dorsal, '441');
  assert.equal(findingInHistory('Gracias', [{ direction: 'OUTBOUND', content: text }]), null);
});

module.exports = { text, decision, snapshot };
