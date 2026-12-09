const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promptFor, assertSafeInput, grade, extractArtifact, submit } = require('./pilot');
const spec = { key: 'test', input: { caseKey: 'test', text: 'Missing result' }, expected: {
  decision: 'PROPOSE_RECOVERY', bib: '8301', competitionId: 734, ms: 4524293, rawId: 292740,
  operations: ['CREATE_RESULT', 'ASSIGN_EXISTING_RAW'], source: 'chip', human: false, close: false } };
function good() { return { caseKey: spec.key, competitionId: 734, bib: '8301', decision: 'PROPOSE_RECOVERY',
  needsHuman: false, closeCase: false, operations: ['CREATE_RESULT', 'ASSIGN_EXISTING_RAW'], officialTimeMs: 4524293,
  existingRawId: 292740, genderRank: null, categoryRank: null, evidenceSource: 'chip', missingFields: [],
  preconditions: ['RECHECK_IDENTITY', 'RECHECK_DUPLICATES', 'CHECK_CONCURRENT_CHANGE'],
  verification: ['ADMIN_TIME_MS', 'META_COHERENCE', 'PUBLIC_SOURCE_RESULT_ID', 'PUBLIC_TIME_MS'],
  replyMode: 'AFTER_VERIFICATION', replyDraft: 'Tu resultado ha sido recuperado y verificado.', reason: 'Recover the result with its original chip reading.' }; }
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'support-cloud-pilot-'));
test('prompt excludes private evaluator answers and provenance', () => {
  const prompt = promptFor({ ...spec, expected: { secret: 'NEVER_SEND_THIS' }, provenance: 'PRIVATE_AUDIT' });
  assert.ok(!prompt.includes('NEVER_SEND_THIS') && !prompt.includes('PRIVATE_AUDIT'));
  assert.match(prompt, /OFFLINE/);
});
test('reject secrets and personal fields before cloud submission', () => {
  for (const value of [{ text: 'sk-proj-secret' }, { email: 'private' }, { text: 'person@example.org' },
    { text: 'https://host/path' }, { expected: { action: 'x' } }]) assert.throws(() => assertSafeInput(value));
});
test('correct proposed recovery passes without declaring production eligibility', () => {
  assert.deepEqual(grade(spec, good()), { passed: true, issues: [], manualReviewRequired: true });
});
test('reject truncation, wrong scope/raw, unsafe mutations, missing verification', () => {
  for (const change of [{ officialTimeMs: 4524000 }, { competitionId: 735 }, { existingRawId: 292753 },
    { operations: ['CREATE_RAW'] }, { preconditions: [] }, { verification: [] }, { closeCase: true },
    { replyMode: 'DRAFT' }, { replyDraft: 'En ExoTimer cambiamos la configuracion.' }]) {
    assert.equal(grade(spec, { ...good(), ...change }).passed, false);
  }
});
test('silent thanks closure cannot send another reply', () => {
  const s = { key: 'thanks', expected: { decision: 'CLOSE_WITHOUT_REPLY', bib: '4635', competitionId: 734,
    operations: [], ms: 3438000, human: false, close: true } };
  const a = { ...good(), caseKey: s.key, bib: '4635', decision: 'CLOSE_WITHOUT_REPLY', closeCase: true,
    operations: [], officialTimeMs: 3438000, existingRawId: null, replyMode: 'NONE', replyDraft: null };
  assert.equal(grade(s, a).passed, true);
  assert.equal(grade(s, { ...a, replyDraft: 'Gracias otra vez' }).passed, false);
});
test('only a newly created JSON artifact is accepted; code patches never applied', () => {
  const diff = 'diff --git a/codex-pilot-result.json b/codex-pilot-result.json\nnew file mode 100644\n--- /dev/null\n+++ b/codex-pilot-result.json\n@@ -0,0 +1 @@\n+' + JSON.stringify(good()) + '\n';
  assert.deepEqual(extractArtifact(diff), good());
  assert.throws(() => extractArtifact(diff + 'diff --git a/server.js b/server.js\n+bad'));
  assert.throws(() => extractArtifact(diff.replace('--- /dev/null', '--- a/codex-pilot-result.json')));
  assert.throws(() => extractArtifact(diff.replace('codex-pilot-result.json', '../bad')));
});
test('cloud requires environment and isolation attestation', () => {
  const directory = temp();
  const run = () => { throw Error('SHOULD_NOT_RUN'); };
  assert.throws(() => submit(spec, { directory, run }), /ENVIRONMENT_REQUIRED/);
  assert.throws(() => submit(spec, { directory, run, environmentId: 'env-1' }), /ATTESTATION/);
});
test('exactly one cloud attempt and durable duplicate guard', () => {
  const directory = temp(); let calls = 0;
  const run = args => { calls++; assert.deepEqual(args.slice(0, 6), ['cloud', 'exec', '--env', 'env-1', '--attempts', '1']); return 'https://chatgpt.com/codex/tasks/task_abc'; };
  const options = { directory, environmentId: 'env-1', isolated: true, run };
  assert.equal(submit(spec, options).taskId, 'task_abc');
  assert.throws(() => submit(spec, options), /EEXIST/);
  assert.equal(calls, 1);
});
test('uncertain submission is never retried automatically', () => {
  const directory = temp(); let calls = 0;
  const options = { directory, environmentId: 'env-1', isolated: true, run: () => { calls++; throw Error('TIMEOUT'); } };
  assert.throws(() => submit(spec, options), /TIMEOUT/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]))).status, 'SUBMISSION_UNCERTAIN');
  assert.throws(() => submit(spec, options), /EEXIST/);
  assert.equal(calls, 1);
});
test('scoped Cloud environment identifiers are accepted', () => {
  const result = submit(spec, { directory: temp(), environmentId: 'workspace~asenvcfg_example', isolated: true,
    run: () => 'https://chatgpt.com/codex/tasks/task_scoped' });
  assert.equal(result.taskId, 'task_scoped');
});
test('local historical fixtures preserve sources and expose no answer keys', { skip: !fs.existsSync(path.resolve(__dirname, '../../../../outputs/support-20261208/facts.json')) }, () => {
  const root = path.resolve(__dirname, '../../../..');
  const { loadCases } = require('./cases');
  const cases = loadCases(root);
  const conversations = JSON.parse(fs.readFileSync(path.join(root, 'outputs/support-20261208/conversations.json')));
  assert.equal(cases.length, 5);
  for (const c of cases) {
    assertSafeInput(c.input);
    const ids = new Set(conversations.find(x => x.id === c.provenance.conversationId).messages.map(x => x.id));
    for (const item of [...c.input.thread, ...(c.input.evidence || [])]) {
      for (const id of item.messageIds || [item.messageId]) assert.ok(ids.has(id) && id <= c.provenance.cutoff);
    }
    assert.ok(!promptFor(c).includes('sourceHashes'));
  }
  const recovery = cases.find(c => c.key === 'missing-result-chip');
  assert.equal(recovery.input.observations.search.matchingBibOrChip.length, 0);
  assert.equal(recovery.input.observations.rawReads.length, 3);
  assert.equal(recovery.expected.ms, 4524293);
});
