const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../config');
const { classifyMessage } = require('./ai');
const { withEvaluationTools } = require('./supportAgentsApi');

function transportFor(decision) {
  return async (path, request = {}) => {
    if (request.method === 'DELETE') return {};
    if (!path) return { id: 'sess_mock' };
    if (path.includes('/turns?')) return { data: [{ id: 'turn_mock', status: 'completed' }] };
    return { data: [{ type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify({ ...decision, actionInput: JSON.stringify(decision.actionInput) }) }] }] };
  };
}

async function classify(t, decision, context = {}) {
  const oldEngine = process.env.SUPPORT_REASONING_ENGINE, oldKey = config.openai.apiKey;
  process.env.SUPPORT_REASONING_ENGINE = 'agents_api'; config.openai.apiKey = 'test-only';
  t.after(() => { config.openai.apiKey = oldKey;
    if (oldEngine === undefined) delete process.env.SUPPORT_REASONING_ENGINE; else process.env.SUPPORT_REASONING_ENGINE = oldEngine; });
  return withEvaluationTools({ tools: [], transport: transportFor(decision) }, () => classifyMessage({
    text: 'Consulta de prueba', forcedTimer: false, trustedSystemUser: false, history: [], ...context,
  }));
}

const base = { userType: 'ATHLETE', confidence: 0.95, intent: 'test', summary: 'Prueba',
  action: null, actionInput: {}, needsHuman: false, remainingRequests: [] };

for (const role of ['SYSTEM_USER', 'TIMER']) {
  test(`cloud classification cannot promote an external athlete to ${role}`, async t => {
    const d = await classify(t, { ...base, userType: role, action: 'EXOTIMER_UPDATE_RESULT_DORSAL', actionInput: { confirmed: true } });
    assert.equal(d.userType, 'ATHLETE'); assert.equal(d.action, null); assert.equal(d.needsHuman, true);
    assert.equal(d.actionInput.confirmed, undefined);
  });
}

test('cloud classification retains the existing action contract and records research provenance', async t => {
  const d = await classify(t, { ...base, action: 'EXOTIMER_RECOVER_RESULT_BIB_CHIP',
    actionInput: { competitionId: 606, registrationId: 35980, resultId: 201351, newDorsal: '1186', athleteName: 'Atleta Ejemplo', confirmed: true } });
  assert.equal(d.action, 'EXOTIMER_RECOVER_RESULT_BIB_CHIP');
  assert.equal(d.actionInput.resultId, 201351); assert.equal(d.actionInput.confirmed, undefined);
  assert.equal(d.agentAudit.provider, 'agents_api');
});

test('unknown cloud actions are rejected before any executor can run', async t => {
  await assert.rejects(classify(t, { ...base, action: 'WRITE_SQL' }), /decision valida/);
});

test('a malformed serialized action input is rejected, not converted to heuristic success', async t => {
  await assert.rejects(classify(t, { ...base, actionInput: 'not an object' }), /decision valida/);
});
