require('../config');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const vault = require('../services/codexCredentialVault');
const prisma = require('../lib/prisma');
const arg = name => process.argv.find(x => x.startsWith(`--${name}=`))?.slice(name.length + 3);

async function main() {
  if (!process.argv.includes('--allow-production')) throw Error('Explicit bootstrap authorization required');
  const authFile = arg('auth-file'), keyFile = arg('key-file');
  if (!authFile || !keyFile || !path.isAbsolute(authFile) || !path.isAbsolute(keyFile)) throw Error('Absolute private auth/key paths required');
  const source = await fs.readFile(authFile, 'utf8');
  vault.authDocument(source);
  let key;
  try { key = (await fs.readFile(keyFile, 'utf8')).trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    key = crypto.randomBytes(32).toString('base64');
    await fs.writeFile(keyFile, key, { flag: 'wx', mode: 0o600 });
  }
  // Exclusive bootstrap: never overwrite a session that a running worker refreshed.
  await prisma.codexCloudCredential.create({ data: { id: vault.ID, ciphertext: vault.seal(source, key) } });
  console.log(JSON.stringify({ seeded: true, encrypted: true, secretsPrinted: false }));
}
main().catch(error => { console.error({ code: error.code || 'codex_bootstrap_failed' }); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
