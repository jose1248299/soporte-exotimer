require('../config');
const cloud = require('../services/supportCodexCloud');
async function main() {
  if (process.argv.includes('--contract')) {
    if (!cloud.enabled()) throw Object.assign(Error('Cloud engine required'), { code: 'codex_engine_required' });
    const ai = require('../services/ai');
    const text = 'Hola, prueba de conexion del nuevo asistente. Solo saluda, no ejecutes cambios.';
    const classification = await ai.classifyMessage({ text, forcedTimer: true, history: [], channel: 'WHATSAPP' });
    if (classification.action !== null || classification.agentAudit?.provider !== 'codex_cloud') throw Object.assign(Error('Unexpected decision'), { code: 'codex_contract_failed' });
    const reply = await ai.composeReply({ userType: 'TIMER', text, classification, history: [], channel: 'WHATSAPP' });
    if (!reply?.trim() || classification.agentAudit.reply?.provider !== 'codex_cloud') throw Object.assign(Error('Missing reply'), { code: 'codex_reply_contract_failed' });
    console.log(JSON.stringify({ ready: true, provider: 'codex_cloud', classification: true, composition: true, domainWrites: false, whatsappSent: false }));
    return;
  }
  const result = await cloud.runAgent({ instructions: 'Connectivity check. Return READY.', input: 'READY', timeoutMs: 90000 });
  if (result.text.trim() !== 'READY') throw Object.assign(Error('Probe failed'), { code: 'codex_probe_failed' });
  console.log(JSON.stringify({ ready: true, provider: 'codex_cloud', elapsedMs: result.elapsedMs, domainWrites: false, whatsappSent: false }));
}
main().catch(error => { console.error(require('../services/supportAgentsApi').safeError(error)); process.exitCode = 1; })
  .finally(() => require('../lib/prisma').$disconnect());
