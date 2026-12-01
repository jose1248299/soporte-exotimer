const test = require('node:test');
const assert = require('node:assert/strict');
const { retryRead } = require('../lib/resilientReads');

test('transient database read reconnects without discarding its query scope', async () => {
  let calls = 0; const delays = [], args = { where: { conversationId: 4 }, take: 1 };
  const result = await retryRead({ operation: 'findMany', args, query: async input => {
    assert.equal(input, args); if (++calls < 3) throw Object.assign(new Error('Unavailable'), { code: 'P1001' });
    return [1];
  } }, { wait: async ms => delays.push(ms) });
  assert.deepEqual(result, [1]); assert.deepEqual(delays, [500, 1000]);
});

test('database retry cannot repeat a write, raw query or failed transaction', async () => {
  for (const [operation, code] of [['update', 'P1001'], ['create', 'P1017'], ['$queryRaw', 'P1001'], ['findMany', 'P2028'], ['findMany', 'P1000']]) {
    let calls = 0;
    await assert.rejects(retryRead({ operation, query: async () => { calls++; throw Object.assign(new Error('Failure'), { code }); } }));
    assert.equal(calls, 1);
  }
});

test('persistent read outage remains a failure after three attempts', async () => {
  let calls = 0;
  await assert.rejects(retryRead({ operation: 'findUnique', query: async () => {
    calls++; throw Object.assign(new Error('Failure'), { errorCode: 'P1001' });
  } }, { wait: async () => {} })); assert.equal(calls, 3);
});
