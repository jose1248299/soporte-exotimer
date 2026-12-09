const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const vault = require('./codexCredentialVault');
const key = crypto.randomBytes(32).toString('base64');
const auth = refresh => JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'test-access', refresh_token: refresh } });
function database(ciphertext) {
  const row = { id: vault.ID, ciphertext, leaseOwner: null, leaseUntil: null };
  return { row, codexCloudCredential: {
    findUnique: async () => ({ ...row }),
    updateMany: async ({ where, data }) => {
      if (where.leaseOwner && row.leaseOwner !== where.leaseOwner) return { count: 0 };
      if (where.OR && row.leaseUntil && row.leaseUntil >= where.OR[1].leaseUntil.lt) return { count: 0 };
      if (where.leaseUntil?.gt && (!row.leaseUntil || row.leaseUntil <= where.leaseUntil.gt)) return { count: 0 };
      Object.assign(row, data); return { count: 1 };
    },
  } };
}

test('Vault encrypts managed auth with authenticated encryption and rejects tampering', () => {
  const encrypted = vault.seal(auth('test-refresh'), key);
  assert.doesNotMatch(encrypted, /test-refresh|test-access/);
  assert.equal(vault.open(encrypted, key), auth('test-refresh'));
  assert.throws(() => vault.open(encrypted, crypto.randomBytes(32).toString('base64')));
  assert.throws(() => vault.open(encrypted.replace(/^v1/, 'v2'), key));
  assert.throws(() => vault.seal('{"auth_mode":"apikey"}', key));
});

test('Vault persists refreshed credentials and removes the temporary auth directory', async () => {
  const db = database(vault.seal(auth('old-refresh'), key));
  let folder;
  const result = await vault.withCredential(async ({ home, checkpoint }) => {
    folder = home;
    assert.equal(await fs.readFile(path.join(home, 'auth.json'), 'utf8'), auth('old-refresh'));
    await fs.writeFile(path.join(home, 'auth.json'), auth('new-refresh'));
    await checkpoint();
    assert.equal(vault.open(db.row.ciphertext, key), auth('new-refresh'));
    return 'done';
  }, { db, key });
  assert.equal(result, 'done');
  assert.equal(db.row.leaseOwner, null);
  await assert.rejects(fs.access(folder));
});

test('Concurrent containers cannot use the same auth; a failing turn still saves refresh', async () => {
  const db = database(vault.seal(auth('old'), key));
  await assert.rejects(vault.withCredential(async ({ home }) => {
    await assert.rejects(vault.withCredential(() => assert.fail('Concurrent auth'), { db, key }), { code: 'codex_vault_missing_or_busy' });
    await fs.writeFile(path.join(home, 'auth.json'), auth('rotated'));
    throw Error('Turn failed');
  }, { db, key }), /Turn failed/);
  assert.equal(vault.open(db.row.ciphertext, key), auth('rotated'));
  assert.equal(db.row.leaseOwner, null);
});

test('Lost lease cannot overwrite credentials owned by another worker', async () => {
  const db = database(vault.seal(auth('old'), key));
  await assert.rejects(vault.withCredential(async ({ home, checkpoint }) => {
    db.row.leaseOwner = 'another-worker';
    await fs.writeFile(path.join(home, 'auth.json'), auth('must-not-save'));
    await checkpoint();
  }, { db, key }), { code: 'codex_auth_checkpoint_failed' });
  assert.equal(vault.open(db.row.ciphertext, key), auth('old'));
  assert.equal(db.row.leaseOwner, 'another-worker');
});

test('Expired lease fails before accepting an answer', async () => {
  const db = database(vault.seal(auth('old'), key));
  let time = Date.now();
  await assert.rejects(vault.withCredential(async ({ assertActive }) => {
    time += 120001;
    assertActive();
  }, { db, key, now: () => time }), { code: 'codex_auth_lease_lost' });
});
