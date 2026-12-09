require('./config');
const cloud = require('./services/supportCodexCloud');

async function main() {
  if (!cloud.enabled()) throw Object.assign(Error('Worker requires codex_cloud'), { code: 'codex_engine_required' });
  await cloud.validateConfiguration();
  // One private auth session and one consumer. API instances must disable their reply worker.
  process.env.SUPPORT_REPLY_CONCURRENCY = '1';
  const probe = await cloud.runAgent({ instructions: 'Connectivity check. Return READY.', input: 'READY', timeoutMs: 90000 });
  if (probe.text.trim() !== 'READY') throw Object.assign(Error('Probe failed'), { code: 'codex_probe_failed' });
  await require('./lib/prisma').$queryRaw`SELECT 1`;
  require('./services/replyJobs').startReplyWorker();
  console.log('Codex Cloud reply worker ready.');
  // replyJobs deliberately unrefs its timer because the web server normally owns process lifetime.
  setInterval(() => {}, 60000);
}

main().catch(error => {
  console.error('Codex Cloud worker startup failed:', require('./services/supportAgentsApi').safeError(error));
  process.exitCode = 1;
});
