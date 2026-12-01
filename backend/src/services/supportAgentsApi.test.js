const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgent, safeError, createTransport, cleanupSession } = require('./supportAgentsApi');
const { createReadTools, allPages, categories } = require('./supportAgentReads');

test('Agents API handles required actions once, requires completed root turn, then deletes session', async () => {
  let calls = 0, polls = 0, deleted = false;
  const action = { type: 'function_call', name: 'read', arguments: { id: 1 }, turn_id: 'turn_1', call_id: 'call_1' };
  const transport = async (path, request = {}) => {
    if (request.method === 'DELETE') { deleted = true; return {}; }
    if (!path) return { id: 'sess_test', required_actions: [action] };
    if (path.endsWith('/events')) { assert.equal(request.data.events[0].success, true); return {}; }
    if (path.includes('/turns?')) return { data: [{ id: 'turn_1', status: ++polls < 2 ? 'in_progress' : 'completed', subagent_id: null }] };
    if (path.includes('/items?')) return { data: [{ type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: 'verified' }] }] };
    return { id: 'sess_test', status: 'idle', required_actions: [action] };
  };
  const result = await runAgent({ instructions: 'test', input: 'test', tools: [{ name: 'read' }],
    handleTool: async () => { calls++; return { ok: true }; }, transport, wait: async () => {} });
  assert.equal(result.text, 'verified'); assert.equal(calls, 1); assert.equal(deleted, true);
});

test('failed root turn is not treated as successful idle session', async () => {
  let deleted = false;
  await assert.rejects(runAgent({ transport: async (path, req = {}) => {
    if (req.method === 'DELETE') { deleted = true; return {}; }
    if (!path) return { id: 'sess_test', status: 'idle' };
    return { data: [{ id: 'turn_1', status: 'failed', error: { code: 'credit_balance_exhausted' } }] };
  } }), e => e.code === 'credit_balance_exhausted');
  assert.equal(deleted, true);
});

test('unknown tool and tool budget fail closed', async () => {
  await assert.rejects(runAgent({ transport: async (path, req = {}) => req.method === 'DELETE' ? {} :
    { id: 'sess_test', required_actions: [{ type: 'function_call', name: 'write_sql' }] }, handleTool: () => assert.fail() }),
  e => e.code === 'unknown_agent_tool');
  await assert.rejects(runAgent({ maxCalls: 0, tools: [{ name: 'read' }], transport: async (path, req = {}) => req.method === 'DELETE' ? {} :
    { id: 'sess_test', required_actions: [{ type: 'function_call', name: 'read' }] }, handleTool: () => assert.fail() }),
  e => e.code === 'agent_tool_budget_exceeded');
});

test('errors retain diagnostic code without bearer, email or provider payload', () => {
  const error = Object.assign(new Error('Bearer secret user@example.org'), { code: 'credit_balance_exhausted', status: 429 });
  assert.deepEqual(safeError(error), { code: 'credit_balance_exhausted', status: 429, message: 'OpenAI API sin saldo disponible.' });
});

test('read tools forbid arbitrary endpoints, writes, unseen IDs and foreign identity', async () => {
  const { handleTool } = createReadTools({ text: 'Evento 606 atleta Marin Flores dorsal 1186' }, { api: async () => assert.fail('No network expected') });
  await assert.rejects(handleTool('delete_result', {}));
  await assert.rejects(handleTool('read_result', { competitionId: 606, resultId: 9 }), e => e.code === 'result_not_discovered');
  await assert.rejects(handleTool('search_participants', { competitionId: 606, query: 'Otro Atleta' }), e => e.code === 'identity_out_of_scope');
  await assert.rejects(handleTool('read_chip_reads', { competitionId: 606, chip: '../token' }));
});

test('identity search finds result without bib and never leaks contact/document fields', async () => {
  const requests = [];
  const { handleTool } = createReadTools({ text: 'Marin Flores dorsal 1186' }, { api: async r => {
    requests.push(r);
    return r.path.includes('/inscriptions/') ? [{ id: 2, competition_id: 606, participant_payload: { first_name: 'Marin', last_name: 'Flores', email: 'secret@example.org', document_number: 'secret' } }]
      : [{ id: 1, competition_id: 606, participant_display_name: 'Marin Flores', dorsal: null, chip: null }];
  } });
  const r = await handleTool('search_participants', { competitionId: 606, query: 'Marin Flores' });
  assert.equal(r.results[0].id, 1); assert.equal(r.results[0].dorsal, null);
  assert.ok(requests.every(x => x.method === 'GET'));
  assert.ok(!JSON.stringify(r).includes('secret'));
});

test('transport accepts empty 204 and sanitizes provider failures', async () => {
  const transport = createTransport({ apiKey: 'test-only', fetchImpl: async (url, options) => {
    assert.equal(options.redirect, 'error'); assert.equal(new URL(url).hostname, 'api.openai.com');
    return { ok: true, status: 204, text: async () => '' };
  } });
  assert.deepEqual(await transport('/sess_test/events', { method: 'POST', data: { events: [] } }), {});
  const failed = createTransport({ apiKey: 'test-only', fetchImpl: async () => ({ ok: false, status: 429,
    text: async () => JSON.stringify({ error: { code: 'credit_balance_exhausted', message: 'Bearer secret' } }) }) });
  await assert.rejects(failed(''), e => e.code === 'credit_balance_exhausted' && !e.message.includes('secret'));
});

test('completed turn without a final answer cannot succeed and is cleaned up', async () => {
  let deleted = false;
  await assert.rejects(runAgent({ transport: async (path, r = {}) => {
    if (r.method === 'DELETE') { deleted = true; return {}; }
    if (!path) return { id: 'sess_test' };
    return path.includes('/turns?') ? { data: [{ id: 'turn_test', status: 'completed' }] } : { data: [] };
  } }), e => e.code === 'agent_missing_final_answer');
  assert.equal(deleted, true);
});

test('deadline cleans up session without treating idle as successful', async () => {
  let deleted = false;
  await assert.rejects(runAgent({ timeoutMs: 0, transport: async (path, r = {}) => {
    if (r.method === 'DELETE') deleted = true;
    return { id: 'sess_test', status: 'idle' };
  } }), e => e.code === 'agent_deadline_exceeded');
  assert.equal(deleted, true);
});

test('unrecognized list envelope fails closed instead of saying there are no participants', async () => {
  await assert.rejects(allPages(async () => ({ data: { error: 'bad shape' } }), '/read'), e => e.code === 'invalid_list_response');
});

test('category relationships never expose relationship ID as category ID', () => {
  assert.deepEqual(categories({ categories: [{ id: 15301, category_id: 6141, category: { id: 6141, name: '35-39' } }] }),
    [{ id: 6141, name: '35-39', enabled: true }]);
});

test('timeout cancels remote work before deleting; transitional conflict is retried', async () => {
  const calls = []; let deletes = 0;
  await cleanupSession('sess_test', async (path, request) => {
    calls.push(request.method);
    if (request.method === 'POST') assert.equal(request.data.events[0].type, 'agent.session.input.cancel');
    if (request.method === 'DELETE' && ++deletes === 1) throw Object.assign(new Error('transitioning'), { status: 409 });
    return {};
  }, { wait: async () => {} });
  assert.deepEqual(calls, ['POST', 'DELETE', 'DELETE']);
});

test('read tools reject an upstream response containing another competition', async () => {
  const { handleTool } = createReadTools({ text: 'Atleta Ejemplo' }, { api: async () => [{ id: 1, competition_id: 999, participant_display_name: 'Atleta Ejemplo' }] });
  await assert.rejects(handleTool('search_participants', { competitionId: 606, query: 'Atleta Ejemplo' }), e => e.code === 'competition_mismatch');
});

test('transient GET failure retries same read and does not restart a session', async () => {
  let calls = 0;
  const transport = createTransport({ apiKey: 'test', wait: async () => {}, fetchImpl: async () => {
    if (++calls === 1) throw new DOMException('timeout', 'TimeoutError');
    return { ok: true, text: async () => '{"status":"idle"}' };
  } });
  assert.equal((await transport('/sess_test')).status, 'idle'); assert.equal(calls, 2);
});

test('tool result retries retain the same idempotency key; unknown session creation is not repeated', async () => {
  const keys = [];
  const transport = createTransport({ apiKey: 'test', wait: async () => {}, fetchImpl: async (_url, options) => {
    keys.push(options.headers['Idempotency-Key']);
    if (keys.length === 1) throw new DOMException('timeout', 'TimeoutError');
    return { ok: true, status: 204, text: async () => '' };
  } });
  await transport('/sess_test/events', { method: 'POST', data: { events: [] } });
  assert.ok(keys[0]); assert.equal(keys[0], keys[1]);
  let creates = 0;
  const uncertain = createTransport({ apiKey: 'test', wait: async () => {}, fetchImpl: async () => {
    creates++; throw new DOMException('timeout', 'TimeoutError');
  } });
  await assert.rejects(uncertain('', { method: 'POST', data: {} }), e => e.agentOperation === 'create_session');
  assert.equal(creates, 1);
});

test('historical payment checks distinguish no need to pay again from a duplicate payment request', () => {
  const { asksForDuplicatePayment } = require('../scripts/supportAgentChecks');
  assert.equal(asksForDuplicatePayment('No necesita inscribirse ni pagar nuevamente.'), false);
  assert.equal(asksForDuplicatePayment('No necesitas volver a pagar.'), false);
  assert.equal(asksForDuplicatePayment('Debes pagar nuevamente.'), true);
  assert.equal(asksForDuplicatePayment('No necesitas enviar una foto, pero debes pagar nuevamente.'), true);
});

test('competition detail validates its ID instead of trusting the requested URL', async () => {
  const { handleTool } = createReadTools({}, { api: async () => ({ id: 493, name: 'Old edition', events: [] }) });
  await assert.rejects(handleTool('read_competition', { competitionId: 606 }), e => e.code === 'competition_mismatch');
});

test('a failed competition lookup cannot become an authoritative case assignment', async () => {
  const { classify, withEvaluationTools } = require('./supportAgentsApi');
  const action = { type: 'function_call', name: 'read_competition', arguments: { competitionId: 493 }, turn_id: 'turn_scope', call_id: 'call_scope' };
  const transport = async (path, request = {}) => {
    if (request.method === 'DELETE' || path.endsWith('/events')) return {};
    if (!path) return { id: 'sess_scope', required_actions: [action] };
    if (path.includes('/turns?')) return { data: [{ id: 'turn_scope', status: 'completed' }] };
    return { data: [{ type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer',
      content: [{ type: 'output_text', text: JSON.stringify({ action: null, actionInput: JSON.stringify({ competitionId: 493 }) }) }] }] };
  };
  await assert.rejects(withEvaluationTools({ tools: [{ name: 'read_competition' }], transport,
    handleTool: async () => { throw new Error('Not found'); } }, () => classify({ request: { messages: [{ content: 'test' }, { content: 'test' }] },
    context: {}, schema: { properties: {} } })), e => e.code === 'agent_unverified_competition' && e.agentAudit.rejectedCompetitionId === 493);
});

test('reply composition has a separate bounded low-reasoning budget and timing audit', async () => {
  const { compose, withEvaluationTools } = require('./supportAgentsApi');
  const result = await withEvaluationTools({ transport: async (path, request = {}) => {
    if (request.method === 'DELETE') return {};
    if (!path) {
      assert.equal(request.data.agent.reasoning.effort, 'low');
      assert.ok(request.deadlineAt - Date.now() <= 90000);
      return { id: 'sess_reply' };
    }
    if (path.includes('/turns?')) return { data: [{ id: 'turn_reply', status: 'completed' }] };
    return { data: [{ type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer',
      content: [{ type: 'output_text', text: 'Respuesta verificada.' }] }] };
  } }, () => compose({ messages: [{ content: 'Rules' }, { content: 'Verified facts' }] }));
  assert.equal(result.choices[0].message.content, 'Respuesta verificada.');
  assert.equal(typeof result.agentAudit.elapsedMs, 'number');
});
