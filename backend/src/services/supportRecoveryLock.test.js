const test = require('node:test');
const assert = require('node:assert/strict');
const { withRecoveryLock } = require('./supportRecoveryLock');

function locks() {
  const held = new Set();
  return { $transaction: async work => {
    let acquired;
    try {
      return await work({ $queryRaw: async (_sql, id) => {
        if (held.has(id)) return [{ locked: false }];
        held.add(id); acquired = id; return [{ locked: true }];
      } });
    } finally { if (acquired) held.delete(acquired); }
  } };
}

test('recoveries from different conversations cannot mutate the same competition concurrently', async () => {
  const db = locks(); let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const first = withRecoveryLock({ competitionId: 606 }, async () => {
    entered(); await new Promise(resolve => { release = resolve; }); return 'done';
  }, db);
  await started;
  await assert.rejects(withRecoveryLock({ competitionId: 606 }, () => assert.fail('Must not mutate'), db), e => e.code === 'RECOVERY_BUSY');
  assert.equal(await withRecoveryLock({ competitionId: 734 }, () => 'different competition', db), 'different competition');
  release(); await first;
  assert.equal(await withRecoveryLock({ competitionId: 606 }, () => 'reread after release', db), 'reread after release');
});

test('failed recovery releases lock; invalid scope cannot acquire a connection', async () => {
  const db = locks();
  await assert.rejects(withRecoveryLock({ competitionId: 606 }, () => { throw Error('Failed verification'); }, db));
  assert.equal(await withRecoveryLock({ competitionId: 606 }, () => true, db), true);
  await assert.rejects(withRecoveryLock({ competitionId: '../1' }, () => assert.fail(), { $transaction: () => assert.fail() }));
});
