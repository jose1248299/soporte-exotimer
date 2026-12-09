const fs = require('node:fs');
const path = require('node:path');
const { loadCases } = require('./cases');
const { POLICY, hash, promptFor, grade, extractArtifact, cli, submit, writeJson } = require('./pilot');
const root = path.resolve(__dirname, '../../../..');
const directory = path.join(root, '.codex-cloud-pilot');
const arg = name => process.argv.find(x => x.startsWith(`--${name}=`))?.slice(name.length + 3);

function main() {
  const command = process.argv[2] || 'prepare';
  const cases = loadCases(root);
  fs.mkdirSync(directory, { recursive: true });
  if (command === 'prepare') {
    const manifest = { createdAt: new Date().toISOString(), productionEligible: false,
      cloudExecuted: false, caseCount: cases.length, cases: [] };
    for (const spec of cases) {
      const prompt = promptFor(spec);
      fs.writeFileSync(path.join(directory, `${spec.key}.prompt.txt`), prompt);
      manifest.cases.push({ key: spec.key, promptSha256: hash(prompt), promptBytes: Buffer.byteLength(prompt), provenance: spec.provenance });
    }
    writeJson(path.join(directory, 'manifest.json'), manifest);
    const bundle = { instructions: POLICY.replace('Return precisely this JSON shape', 'For each case, return precisely this JSON shape') +
      '\nFor this batch write an array of five decision objects to codex-pilot-result.json. Do not execute proposals. Evaluate all cases independently.',
      cases: cases.map(c => c.input) };
    writeJson(path.join(directory, 'cloud-inputs.json'), bundle);
    console.log(JSON.stringify({ status: 'PREPARED_NOT_EXECUTED', caseCount: cases.length, directory }));
    return;
  }
  if (command === 'import-ui') {
    const source = arg('file'), chatUrl = arg('chat-url');
    if (!source || !/^https:\/\/chatgpt\.com\/(?:c|local|codex)\/[\w/-]+(?:\?hostId=local)?$/.test(chatUrl || '')) throw Error('UI_ARTIFACT_AND_CHAT_URL_REQUIRED');
    const answers = JSON.parse(fs.readFileSync(path.resolve(source), 'utf8'));
    if (!Array.isArray(answers) || answers.length !== cases.length || new Set(answers.map(a => a.caseKey)).size !== cases.length) throw Error('EXACT_CASE_SET_REQUIRED');
    const report = { collectedAt: new Date().toISOString(), transport: 'manual-cloud-ui-artifact', chatUrl,
      inputSha256: hash(fs.readFileSync(path.join(directory, 'cloud-inputs.json'))),
      artifactSha256: hash(fs.readFileSync(path.resolve(source))), programmaticDispatchVerified: false,
      productionEligible: false, domainWrites: false, whatsappSent: false,
      results: cases.map(spec => { const answer = answers.find(a => a.caseKey === spec.key); return {
        caseKey: spec.key, answer, checks: grade(spec, answer) }; }) };
    writeJson(path.join(directory, 'ui-evaluation-report.json'), report);
    console.log(JSON.stringify({ results: report.results.map(r => ({ caseKey: r.caseKey, ...r.checks })), productionEligible: false }));
    if (report.results.some(r => !r.checks.passed)) process.exitCode = 1;
    return;
  }
  if (command === 'submit') {
    const selected = cases.find(x => x.key === arg('case'));
    if (!selected) throw Error('SELECT_ONE_CASE');
    if (!process.argv.includes('--allow-cloud')) throw Error('EXPLICIT_CLOUD_OPT_IN_REQUIRED');
    const result = submit(selected, { environmentId: arg('environment'), isolated: process.argv.includes('--isolated-environment'), directory });
    console.log(JSON.stringify(result));
    return;
  }
  if (command === 'status') {
    const id = arg('task');
    if (!/^task_[\w-]+$/.test(id || '')) throw Error('VALID_TASK_ID_REQUIRED');
    console.log(cli(['cloud', 'status', id], { cwd: directory }));
    return;
  }
  if (command === 'collect') {
    const taskId = arg('task');
    if (!/^task_[\w-]+$/.test(taskId || '')) throw Error('VALID_TASK_ID_REQUIRED');
    const journals = fs.readdirSync(directory).filter(x => /^[a-f0-9]{64}\.json$/.test(x))
      .map(x => JSON.parse(fs.readFileSync(path.join(directory, x), 'utf8')));
    const journal = journals.find(j => j.taskId === taskId && j.status === 'SUBMITTED');
    if (!journal) throw Error('TASK_NOT_SUBMITTED_BY_PILOT');
    const spec = cases.find(c => c.key === journal.caseKey);
    if (!spec || hash(promptFor(spec)) !== journal.promptSha256) throw Error('FIXTURE_CHANGED_AFTER_SUBMIT');
    const listing = JSON.parse(cli(['cloud', 'list', '--json'], { cwd: directory }));
    const task = listing.tasks?.find(t => t.id === taskId);
    if (!task || !['ready', 'completed', 'succeeded'].includes(task.status)) throw Error('TASK_NOT_CONFIRMED_COMPLETE');
    const answer = extractArtifact(cli(['cloud', 'diff', taskId], { cwd: directory }).replace(/\r\n/g, '\n'));
    const report = { taskId, caseKey: spec.key, collectedAt: new Date().toISOString(),
      promptSha256: journal.promptSha256, answer, checks: grade(spec, answer),
      cloudExecuted: true, domainWrites: false, whatsappSent: false, productionEligible: false,
      limitations: ['Frozen curated historical replay; no live tools, original image perception, delivery or full-role coverage tested.',
        'Programmatic checks are necessary but not sufficient; manually inspect reasoning and draft.'] };
    writeJson(path.join(directory, `${taskId}.report.json`), report);
    console.log(JSON.stringify({ caseKey: spec.key, taskId, checks: report.checks, productionEligible: false }));
    if (!report.checks.passed) process.exitCode = 1;
    return;
  }
  throw Error('UNKNOWN_PILOT_COMMAND');
}
if (require.main === module) {
  try { main(); } catch (error) { console.error(JSON.stringify({ error: error.message, productionEligible: false })); process.exitCode = 1; }
}
module.exports = { main };
