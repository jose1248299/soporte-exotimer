const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryStore } = require('../pilots/codexCloud/memoryStore');
const conversation = require('./codexConversation');
const cloud = require('./supportCodexCloud');
const sid = '6b196590-1c90-83e9-b323-3f0e9779b1bc';
const environmentId = 'offline-test';
const opts = store => ({ db: store.db, environmentId });
const run = (store, messageId, work, conversationId = 1) => conversation.withConversation({ conversationId, messageId }, work, opts(store));

test('one Cloud chat spans investigation, verified action receipts, response and later messages after restart', async () => {
  const store = memoryStore(), ids = [], prompts = [];
  const execute = options => cloud.runAgent({ ...options, environmentId, turn: async input => {
    ids.push(input.sessionId); prompts.push(input.prompt);
    return { sessionId: sid, text: JSON.stringify({ toolCalls: [], finalText: 'ok' }) };
  } });
  await run(store, 10, async () => {
    await conversation.runStage('investigate', { input: 'case A', instructions: 'read' }, execute);
    await conversation.runStage('respond', { input: 'verified officialTimeMs=2996200', instructions: 'reply' }, execute);
    await conversation.checkpointMessages(10);
  });
  await run(store, 12, () => conversation.runStage('investigate', { input: 'case B, another event', instructions: 'recheck identity' }, execute));
  assert.deepEqual(ids, [undefined, sid, sid]);
  assert.match(prompts[1], /2996200/);
  assert.equal(store.sessions.size, 1);
  assert.equal(store.sessions.get(1).leaseOwner, null);
});

test('completed stages replay from durable cache without invoking Cloud again', async () => {
  const store = memoryStore(); let calls = 0;
  const stage = () => conversation.runStage('investigate', {}, async options => {
    calls++; await options.onSession(sid); return { text: 'decision', sessionId: sid };
  });
  await run(store, 10, stage); await run(store, 10, stage);
  assert.equal(calls, 1);
});

test('concurrent workers and different environments cannot resume an owned conversation', async () => {
  const store = memoryStore();
  await run(store, 10, async () => {
    await assert.rejects(run(store, 10, () => assert.fail('second worker')), { code: 'codex_conversation_busy_or_blocked' });
  });
  await assert.rejects(conversation.withConversation({ conversationId: 1, messageId: 11 }, () => {}, { db: store.db, environmentId: 'other' }), { code: 'codex_conversation_busy_or_blocked' });
});

test('cached investigation restores observations and failed reads for validation and audit', async () => {
  const store = memoryStore();
  const state = { observations: [{ tool: 'read_result', output: { competitionId: 612 } }], failedCompetitions: [99] };
  await run(store, 10, () => conversation.runStage('investigate', { getStageState: () => state }, async options => {
    await options.onSession(sid); return { text: 'decision', sessionId: sid };
  }));
  let restored;
  await run(store, 10, () => conversation.runStage('investigate', { restoreStageState: value => { restored = value; } }, () => assert.fail('duplicate turn')));
  assert.deepEqual(restored, state);
});

test('different participants cannot share their Cloud session or historical messages', async () => {
  const store = memoryStore();
  store.messages.push({ id: 1, conversationId: 1, content: 'own' }, { id: 2, conversationId: 2, content: 'foreign' });
  await run(store, 10, async () => {
    const tool = conversation.historyTools();
    assert.deepEqual((await tool.handleTool('read_conversation_history', {})).messages.map(m => m.content), ['own']);
    await assert.rejects(tool.handleTool('read_conversation_history', { conversationId: 2 }), { code: 'codex_history_scope_invalid' });
    await conversation.current().onSession(sid);
  });
  await run(store, 11, async () => assert.equal(conversation.current().sessionId, null), 2);
});

test('timeout persists the first chat ID and blocks automatic uncertain continuation', async () => {
  const store = memoryStore();
  await assert.rejects(run(store, 10, () => conversation.runStage('investigate', {}, async options => {
    await options.onSession(sid); throw Object.assign(Error('timeout'), { code: 'codex_deadline_exceeded' });
  })), { code: 'codex_deadline_exceeded' });
  assert.equal(store.sessions.get(1).sessionId, sid);
  await assert.rejects(run(store, 11, () => assert.fail()), { code: 'codex_conversation_busy_or_blocked' });
});

test('expired or stolen lease rejects further model work and domain mutations', async () => {
  const store = memoryStore();
  await run(store, 10, async () => {
    store.sessions.get(1).leaseOwner = 'another-worker';
    await assert.rejects(conversation.current().assertLease(), { code: 'codex_conversation_lease_lost' });
    await assert.rejects(conversation.runStage('respond', {}, () => assert.fail()), { code: 'codex_conversation_lease_lost' });
  });
  assert.equal(store.sessions.get(1).leaseOwner, 'another-worker');
});

test('history is incremental, includes human outbound changes and can be paged within the same conversation', async () => {
  const store = memoryStore();
  await run(store, 10, async () => {
    assert.equal(conversation.historyDelta([{id:1},{id:10}]).length, 2);
    assert.equal(conversation.historyDelta([{id:1},{id:10}]).length, 0);
    await conversation.checkpointMessages(10);
  });
  await run(store, 12, async () => {
    assert.deepEqual(conversation.historyDelta([{id:10},{id:11,direction:'OUTBOUND'},{id:12}]).map(m=>m.id), [11,12]);
  });
});

test('multiple requests continue only with verified receipts and stop on ambiguity, policy or duplicate', () => {
  const ctx = () => ({ step: 0, attemptedActions: new Set() });
  const request = { classification: { action:'CORRECT', remainingRequests:['other bib'] }, actionResult: { verification:{verified:true} }, key:'first' };
  const state = ctx();
  assert.equal(conversation.canContinue(request, state), true);
  assert.equal(conversation.canContinue(request, state), false);
  for (const change of [{actionError:'timeout'}, {actionPending:{}}, {actionResult:{verification:{verified:false}}},
    {classification:{...request.classification,needsHuman:true}}, {actionResult:{verification:{verified:true},needsRepair:true}}]) {
    assert.equal(Boolean(conversation.canContinue({...request,...change},ctx())), false);
  }
  assert.equal(conversation.canContinue(request,{...ctx(),step:3}), false);
});
