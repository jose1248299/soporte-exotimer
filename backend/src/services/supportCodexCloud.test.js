const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgent, cliArguments, childEnvironment, validateConfiguration } = require('./supportCodexCloud');
const sid = '6b18c64b-5970-83e8-9ef4-cd23bf981000';
const response = value => ({ text: JSON.stringify(value), sessionId: sid });
const call = (name, args) => ({ name, arguments: JSON.stringify(args) });

test('Cloud round trip resumes one chat, executes allowed reads and returns the decision', async () => {
  const turns = [], reads = [];
  const result = await runAgent({ instructions: 'Investigate.', input: 'Dorsal 83',
    tools: [{ name: 'read_result' }], schema: { type: 'object' },
    handleTool: async (name, args) => { reads.push({ name, args }); return { officialTimeMs: 2996200 }; },
    turn: async args => {
      turns.push(args);
      return turns.length === 1 ? response({ toolCalls: [call('read_result', { resultId: 1 })], finalText: null })
        : response({ toolCalls: [], finalText: '{"action":null}' });
    },
  });
  assert.equal(turns[0].sessionId, undefined);
  assert.equal(turns[1].sessionId, sid);
  assert.match(turns[1].prompt, /2996200/);
  assert.equal(reads.length, 1);
  assert.equal(result.text, '{"action":null}');
  assert.equal(result.trace[0].success, true);
});

test('Unknown tool invalidates the whole batch before any callback', async () => {
  let calls = 0;
  await assert.rejects(runAgent({ tools: [{ name: 'read_result' }],
    handleTool: () => calls++, turn: async () => response({
      toolCalls: [call('read_result', {}), call('shell', {})], finalText: null,
    }) }), { code: 'codex_tool_denied' });
  assert.equal(calls, 0);
});

test('Malformed arguments, mixed final and tools, and malformed envelope cannot write', async () => {
  for (const value of [
    { toolCalls: [{ name: 'read_result', arguments: 'oops' }], finalText: null },
    { toolCalls: [call('read_result', {})], finalText: 'already changed' },
    { toolCalls: [], finalText: 'ok', shell: 'run something' },
  ]) {
    let calls = 0;
    await assert.rejects(runAgent({ tools: [{ name: 'read_result' }],
      handleTool: () => calls++, turn: async () => response(value) }));
    assert.equal(calls, 0);
  }
});

test('Repeated requests are not executed twice', async () => {
  let calls = 0;
  await assert.rejects(runAgent({ tools: [{ name: 'read_result' }], handleTool: () => { calls++; return {}; },
    turn: async () => response({ toolCalls: [call('read_result', { resultId: 1 })], finalText: null }),
  }), { code: 'codex_duplicate_tool_request' });
  assert.equal(calls, 1);
});

test('Budgets and missing completion fail closed', async () => {
  await assert.rejects(runAgent({ timeoutMs: 0, turn: async () => { throw Error('Must not run'); } }), { code: 'codex_deadline_exceeded' });
  await assert.rejects(runAgent({ maxCalls: 0, tools: [{ name: 'read_result' }],
    turn: async () => response({ toolCalls: [call('read_result', {})], finalText: null }),
  }), { code: 'codex_tool_budget_exceeded' });
  await assert.rejects(runAgent({ turn: async () => response({ toolCalls: [], finalText: null }) }), { code: 'codex_missing_final' });
});

test('Tool errors are sanitized and recorded, never leak upstream payload/credential', async () => {
  let turns = 0;
  const result = await runAgent({ tools: [{ name: 'read_result' }],
    handleTool: () => { throw Object.assign(Error('secret-token body'), { code: 'http_401' }); },
    turn: async ({ prompt }) => {
      if (!turns++) return response({ toolCalls: [call('read_result', {})], finalText: null });
      assert.doesNotMatch(prompt, /secret-token/);
      return response({ toolCalls: [], finalText: 'No se pudo verificar.' });
    },
  });
  assert.equal(result.trace[0].code, 'http_401');
});

test('Session mismatch cannot attach results to another conversation', async () => {
  let turns = 0;
  await assert.rejects(runAgent({ tools: [{ name: 'read_result' }], handleTool: async () => ({}),
    turn: async () => ++turns === 1 ? response({ toolCalls: [call('read_result', {})], finalText: null })
      : { ...response({ toolCalls: [], finalText: 'ok' }), sessionId: 'other' },
  }), { code: 'codex_session_mismatch' });
});

test('CLI uses stdin, ignores local config, and only starts Cloud', () => {
  assert.deepEqual(cliArguments({ environmentId: 'env~cfg', sessionId: sid }),
    ['exec', 'resume', '--cloud', '--json', '--ignore-user-config', '--skip-git-repo-check', sid, '-']);
  assert.throws(() => cliArguments({ environmentId: '--evil value' }));
  assert.throws(() => cliArguments({ environmentId: 'env', sessionId: '../other' }));
});

test('CLI environment never inherits application credentials or production database', () => {
  assert.deepEqual(childEnvironment({ PATH: 'bin', HOME: '/home', SUPPORT_CODEX_HOME: '/dedicated',
    OPENAI_API_KEY: 'private', DATABASE_URL: 'private', META_ACCESS_TOKEN: 'private', NODE_OPTIONS: '--require evil' }),
  { PATH: 'bin', HOME: '/home', CODEX_HOME: '/dedicated' });
});

test('Production requires durable dedicated auth, not a copied bootstrap on ephemeral disk', async () => {
  const old = { ...process.env };
  try {
    process.env.NODE_ENV = 'production'; process.env.SUPPORT_CODEX_ENV_ID = 'env';
    process.env.SUPPORT_CODEX_HOME = require('node:os').tmpdir();
    delete process.env.SUPPORT_CODEX_AUTH_PERSISTENT;
    await assert.rejects(validateConfiguration(), { code: 'codex_persistent_auth_required' });
  } finally { process.env = old; }
});

test('Format repair resumes the same chat and never executes rejected tool batches', async () => {
  let turns = 0, calls = 0;
  const result = await runAgent({ tools: [{ name: 'read_result' }],
    handleTool: async () => { calls++; return {}; },
    turn: async ({ sessionId }) => {
      turns++;
      if (turns > 1) assert.equal(sessionId, sid);
      if (turns === 1) return response({ toolCalls: [call('read_result', {})], finalText: 'I will investigate' });
      if (turns === 2) { assert.equal(calls, 0); return response({ toolCalls: [call('read_result', {})], finalText: null }); }
      return response({ toolCalls: [], finalText: 'verified' });
    },
  });
  assert.equal(calls, 1); assert.equal(result.text, 'verified');
});

test('Reasoning router selects Codex without an API-key fallback', async () => {
  const agent = require('./supportAgentsApi'), codex = require('./supportCodexCloud');
  const previous = process.env.SUPPORT_REASONING_ENGINE, original = codex.runAgent;
  try {
    process.env.SUPPORT_REASONING_ENGINE = 'codex_cloud';
    codex.runAgent = async () => { throw Object.assign(Error('quota'), { code: 'codex_turn_failed' }); };
    assert.equal(agent.enabled(), true); assert.equal(agent.needsApiKey(), false);
    assert.equal(agent.provider(), 'codex_cloud');
    await assert.rejects(agent.runAgent({}), { code: 'codex_turn_failed' });
  } finally {
    codex.runAgent = original;
    if (previous === undefined) delete process.env.SUPPORT_REASONING_ENGINE; else process.env.SUPPORT_REASONING_ENGINE = previous;
  }
});

test('Elapsed-time helper preserves hours and all milliseconds, rejects ambiguous clocks', () => {
  const { calculateElapsed } = require('./supportCodexCloud');
  assert.equal(calculateElapsed({ start: '2026-12-06T07:14:18.000Z', end: '2026-12-06T08:29:42.293Z' }).elapsedMs, 4524293);
  assert.equal(calculateElapsed({ start: '2026-12-06T00:00:00Z', end: '2026-12-06T00:49:56.200Z' }).elapsedMs, 2996200);
  assert.throws(() => calculateElapsed({ start: '07:14:18', end: '08:29:42' }));
  assert.throws(() => calculateElapsed({ start: '2026-12-06T08:00:00Z', end: '2026-12-06T07:00:00Z' }));
});

test('Canary selects Cloud only for the configured administrator conversation', async () => {
  const agent = require('./supportAgentsApi'), old = { ...process.env };
  try {
    process.env.SUPPORT_REASONING_ENGINE = 'codex_cloud';
    process.env.SUPPORT_CODEX_CANARY_PHONE = '51123456789';
    await agent.withConversationEngine({ channel: 'WHATSAPP', phone: '51123456789' }, async () => {
      await Promise.resolve(); assert.equal(agent.provider(), 'codex_cloud'); assert.equal(agent.enabled(), true);
    });
    await agent.withConversationEngine({ channel: 'WHATSAPP', phone: '51999999999' }, async () => {
      await Promise.resolve(); assert.equal(agent.enabled(), false);
    });
    await agent.withConversationEngine({ channel: 'EXOTIMER', phone: '51123456789' }, async () => assert.equal(agent.enabled(), false));
  } finally { process.env = old; }
});
