const fs = require('node:fs/promises');
const path = require('node:path');
const { loadCases } = require('../pilots/codexCloud/cases');
const { POLICY, grade, assertSafeInput } = require('../pilots/codexCloud/pilot');
const { runAgent } = require('../services/supportCodexCloud');

async function main() {
  if (!process.argv.includes('--allow-cloud')) throw Error('Explicit --allow-cloud required. No production writes are permitted.');
  const root = path.resolve(__dirname, '../../..');
  const selected = process.argv.find(x => x.startsWith('--case='))?.slice(7);
  const cases = loadCases(root).filter(c => !selected || c.key === selected);
  if (!cases.length) throw Error('Unknown case');
  const report = { startedAt: new Date().toISOString(), transport: 'codex-exec-cloud',
    productionWrites: false, whatsappSent: false, liveApi: false, results: [] };
  const archive = path.join(root, '.codex-cloud-pilot', `bridge-evaluation-${Date.now()}.json`);
  for (const spec of cases) {
    assertSafeInput(spec.input);
    const { observations, ...input } = spec.input;
    const result = await runAgent({
      instructions: POLICY.replace(/Your only permitted file change[^\n]+\n/, '')
        .replace(/Write the JSON file[^\n]+/, '') +
        '\nDo NOT create files. First request read_snapshot for this caseKey to obtain the frozen API observations, then return the decision JSON as finalText.',
      input: JSON.stringify(input),
      tools: [{ type: 'function', name: 'read_snapshot', description: 'Returns frozen observations for this historical case; no live APIs.',
        parameters: { type: 'object', properties: { caseKey: { type: 'string' } }, required: ['caseKey'], additionalProperties: false } }],
      handleTool: async (name, args) => {
        if (name !== 'read_snapshot' || args.caseKey !== spec.key) throw Error('Outside historical scope');
        return observations;
      }, maxCalls: 4,
    });
    const answer = JSON.parse(result.text), checks = grade(spec, answer);
    if (!result.trace.some(t => t.name === 'read_snapshot' && t.success)) {
      checks.passed = false; checks.issues.push('missing_backend_tool_round_trip');
    }
    report.results.push({ caseKey: spec.key, checks, answer, sessionId: result.sessionId, trace: result.trace, elapsedMs: result.elapsedMs });
    await fs.writeFile(archive, JSON.stringify(report, null, 2));
    await fs.writeFile(path.join(root, '.codex-cloud-pilot', 'bridge-evaluation-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ caseKey: spec.key, checks, elapsedMs: result.elapsedMs }));
  }
  if (report.results.some(x => !x.checks.passed)) process.exitCode = 1;
}
main().catch(error => { console.error({ ...require('../services/supportAgentsApi').safeError(error), diagnostic: error.diagnostic, audit: error.agentAudit }); process.exitCode = 1; });
