const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const ID = 'support-cloud';
const AAD = Buffer.from('finisher-support:codex-auth:v1');
const fail = code => Object.assign(new Error(`Codex credential vault: ${code}`), { code });
function keyBytes(value) {
  const key = Buffer.from(value || '', 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw fail('codex_vault_key_invalid');
  return key;
}
function authDocument(text) {
  let auth;
  try { auth = JSON.parse(text); } catch { throw fail('codex_auth_invalid'); }
  if (auth.auth_mode !== 'chatgpt' || !auth.tokens?.refresh_token || !auth.tokens?.access_token) throw fail('codex_managed_auth_required');
  return auth;
}
function seal(text, key) {
  authDocument(text);
  const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', keyBytes(key), nonce);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
function open(value, key) {
  try {
    const [version, nonce, tag, data, extra] = value.split('.');
    if (version !== 'v1' || extra || !data) throw Error('Invalid');
    const cipher = crypto.createDecipheriv('aes-256-gcm', keyBytes(key), Buffer.from(nonce, 'base64'));
    cipher.setAAD(AAD); cipher.setAuthTag(Buffer.from(tag, 'base64'));
    const text = Buffer.concat([cipher.update(Buffer.from(data, 'base64')), cipher.final()]).toString('utf8');
    authDocument(text);
    return text;
  } catch { throw fail('codex_vault_decryption_failed'); }
}

async function withCredential(work, { db = require('../lib/prisma'), key = process.env.SUPPORT_CODEX_VAULT_KEY,
  now = () => Date.now(), heartbeatMs = 20000, leaseMs = 120000 } = {}) {
  keyBytes(key);
  const table = db.codexCloudCredential, owner = crypto.randomUUID();
  let expires = now() + leaseMs;
  const claimed = await table.updateMany({ where: { id: ID, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date(now()) } }] },
    data: { leaseOwner: owner, leaseUntil: new Date(expires) } });
  if (!claimed.count) throw fail('codex_vault_missing_or_busy');
  let home, authFile, lastText, timer, heartbeatPending = Promise.resolve(), broken;
  const controller = new AbortController();
  const activeWhere = () => ({ id: ID, leaseOwner: owner, leaseUntil: { gt: new Date(now()) } });
  const lose = () => { broken ||= fail('codex_auth_lease_lost'); controller.abort(); };
  const assertActive = () => {
    if (now() >= expires) lose();
    if (broken) throw broken;
  };
  const heartbeat = async () => {
    try {
      assertActive();
      const next = now() + leaseMs;
      const renewed = await table.updateMany({ where: activeWhere(), data: { leaseUntil: new Date(next) } });
      if (renewed.count !== 1) lose(); else expires = next;
    } catch { lose(); }
  };
  const checkpoint = async () => {
    assertActive();
    if (!authFile) return;
    const text = await fs.readFile(authFile, 'utf8');
    authDocument(text);
    if (text === lastText) return;
    const ciphertext = seal(text, key);
    // Repeating the same encrypted update is safe after an uncertain DB acknowledgement.
    for (let attempt = 0; ; attempt++) {
      assertActive();
      try {
        const saved = await table.updateMany({ where: activeWhere(), data: { ciphertext } });
        if (saved.count !== 1) { lose(); throw broken; }
        lastText = text;
        return;
      } catch (error) {
        if (broken || attempt >= 2) { lose(); throw fail('codex_auth_checkpoint_failed'); }
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
  };
  try {
    const row = await table.findUnique({ where: { id: ID } });
    if (row?.leaseOwner !== owner) throw fail('codex_auth_lease_lost');
    lastText = open(row.ciphertext, key);
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'support-codex-auth-'));
    await fs.chmod(home, 0o700);
    authFile = path.join(home, 'auth.json');
    await fs.writeFile(authFile, lastText, { mode: 0o600 });
    timer = setInterval(() => { heartbeatPending = heartbeatPending.then(heartbeat); }, heartbeatMs);
    timer.unref();
    const result = await work({ home, signal: controller.signal, checkpoint, assertActive });
    await checkpoint(); assertActive();
    return result;
  } finally {
    clearInterval(timer);
    await heartbeatPending;
    // A CLI may refresh even if its turn failed. Retain the latest credential before release.
    try { if (authFile && !broken) await checkpoint(); }
    finally {
      if (home) await fs.rm(home, { recursive: true, force: true });
      await table.updateMany({ where: { id: ID, leaseOwner: owner }, data: { leaseOwner: null, leaseUntil: null } });
    }
  }
}

module.exports = { ID, keyBytes, authDocument, seal, open, withCredential };
