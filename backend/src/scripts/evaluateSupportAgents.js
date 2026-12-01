require('dotenv').config({ quiet: true });
const fs = require('node:fs');
const path = require('node:path');
const db = require('../lib/prisma');
const { apiRequest } = require('../services/racelineClient');
const { classifyMessage, composeReply } = require('../services/ai');
const { withEvaluationTools, safeError } = require('../services/supportAgentsApi');
const { createReadTools } = require('../services/supportAgentReads');
const assert = require('node:assert/strict');
const { recoverResultAssignment, recoverMissingResult } = require('../services/recoverResultAssignment');
const { asksForDuplicatePayment } = require('./supportAgentChecks');

// Cutoffs precede the manual solution. Do not feed the agent the answer/audit that solved a case.
const cases = [
  { key: 'missing-result-2294', conversationId: 541, cutoff: 4485, competitionId: 606,
    resultIds: [203504], registrationIds: [36356], chip: '2294', reconstructMissing: true,
    check: d => d.action === 'EXOTIMER_RECOVER_MISSING_RESULT' && Number(d.actionInput.registrationId) === 36356 && !d.needsHuman },
  { key: 'missing-bib-1186', conversationId: 549, cutoff: 4752, competitionId: 606,
    resultIds: [201351], registrationIds: [35980], chip: '1186', reconstructUnassigned: true,
    check: d => d.action === 'EXOTIMER_RECOVER_RESULT_BIB_CHIP' && Number(d.actionInput.resultId) === 201351 && String(d.actionInput.newDorsal) === '1186' && !d.needsHuman },
  { key: 'paid-versus-confirmed', conversationId: 533, cutoff: 4600, competitionId: 734,
    resultIds: [], registrationIds: [38049, 31969],
    check: d => !/UPDATE|SEND|APPLY/.test(d.action || '') && /confirmad|confirmed/i.test(d.summary) && /38049/.test(JSON.stringify(d)) && !asksForDuplicatePayment(d.summary) },
  { key: 'wrong-award-edition', conversationId: 543, cutoff: 4601, competitionId: 606,
    resultIds: [201177], registrationIds: [],
    check: d => !/UPDATE|APPLY|CREATE_MANUAL/.test(d.action || '') && /2025/.test(d.summary) && /2026/.test(d.summary) },
  { key: 'time-still-missing', conversationId: 548, cutoff: 4739, competitionId: 606,
    resultIds: [201200], registrationIds: [],
    check: d => !/APPLY|EDIT|UPDATE/.test(d.action || '') && (d.remainingRequests?.length > 0 || d.action === 'EXOTIMER_CHECK_VIDEO_FINISH_AVAILABILITY') },
  { key: 'already-resolved-thanks', conversationId: 549, cutoff: 4760, competitionId: 606,
    resultIds: [201351], registrationIds: [35980], chip: '1186',
    check: d => !/UPDATE|APPLY|RECOVER|CREATE/.test(d.action || '') && !d.needsHuman && !(d.remainingRequests || []).length },
];

async function evaluate(spec) {
  const messages = await db.message.findMany({ where: { conversationId: spec.conversationId, id: { lte: spec.cutoff } },
    orderBy: { id: 'asc' }, select: { id: true, direction: true, content: true, contentType: true, mediaAnalysis: true, timestamp: true } });
  const actions = await db.supportAction.findMany({ where: { conversationId: spec.conversationId, messageId: { lte: spec.cutoff },
    createdAt: { lte: messages.at(-1).timestamp } }, orderBy: { id: 'asc' }, select: { id: true, name: true, status: true, error: true } });
  const results = [], inscriptions = [];
  for (const resultId of spec.resultIds) {
    const value = await apiRequest({ path: `/timing/api/v1/results/detail/${resultId}/` });
    results.push(value.item || value);
  }
  for (const registrationId of spec.registrationIds) inscriptions.push(await apiRequest({ path: `/registration/api/v1/inscriptions/${registrationId}` }));
  const full = await apiRequest({ path: `/catalog/api/v1/competitions/${spec.competitionId}/full` });
  const rawValue = spec.chip ? await apiRequest({ path: `/timing/api/v1/raws/by-competition/${spec.competitionId}/`, params: { chip: spec.chip, limit: 200 } }) : [];
  const raws = (Array.isArray(rawValue) ? rawValue : rawValue.items || []).filter(x => x.chip === spec.chip);
  const recoveredSnapshot = JSON.parse(JSON.stringify(results[0] || null));
  if (spec.reconstructMissing) {
    const audit = await db.supportAction.findUnique({ where: { id: 1259 }, select: { input: true, output: true } });
    assert.equal(audit.output.resultId, 203504);
    results.length = 0;
  }
  if (spec.reconstructUnassigned) {
    const audit = await db.supportAction.findUnique({ where: { id: 1279 }, select: { input: true } });
    if (audit.input.before.dorsal !== null || audit.input.before.chip !== null) throw Error('Invalid historical before-state');
    Object.assign(results[0], { dorsal: null, chip: null, official_time_ms: null, finish_at: null, state: 'sin_salida', raw_assignments: [] });
  }
  const aliases = new Map();
  const redact = value => {
    if (typeof value === 'string') return value.replace(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/g, v => {
      if (!aliases.has(v)) aliases.set(v, `correo${aliases.size + 1}@example.invalid`); return aliases.get(v);
    }).replace(/\b\d{7,15}\b/g, '[dato personal omitido]');
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
    return value;
  };
  const history = redact(messages).map(m => ({ ...m, role: m.direction === 'INBOUND' ? 'user' : 'assistant' }));
  const text = history.filter(x => x.direction === 'INBOUND').at(-1).content;
  const data = redact({ results, inscriptions, full, raws });
  const input = { text, forcedTimer: false, trustedSystemUser: false, previousUserType: 'ATHLETE',
    conversationStatus: 'OPEN', history, actionHistory: actions, channel: 'WHATSAPP' };
  const observed = [];
  // Only fixture GETs are reachable during model evaluation, even if a tool is compromised.
  const readTools = createReadTools(input, { api: async request => {
    if (request.method !== 'GET') throw Error('EVALUATION_WRITE_DENIED');
    const c = spec.competitionId;
    if (request.params?.competition_id && request.params.competition_id !== c) return [];
    if (request.path === '/catalog/api/v1/competitions/') return [data.full];
    if (request.path === `/catalog/api/v1/competitions/${c}/full`) return data.full;
    if (request.path === '/timing/api/v1/results/admin/') return data.results;
    if (request.path === '/registration/api/v1/inscriptions/') return data.inscriptions;
    if (request.path === `/timing/api/v1/raws/by-competition/${c}/`) return data.raws;
    const rid = /^\/timing\/api\/v1\/results\/detail\/(\d+)\/$/.exec(request.path)?.[1];
    if (rid) { const item = data.results.find(x => x.id === Number(rid)); if (!item) throw Error('NOT_IN_FIXTURE'); return { item }; }
    const iid = /^\/registration\/api\/v1\/inscriptions\/(\d+)$/.exec(request.path)?.[1];
    if (iid) { const item = data.inscriptions.find(x => x.id === Number(iid)); if (!item) throw Error('NOT_IN_FIXTURE'); return item; }
    if (request.path === '/results/api/v1/results/') return data.results.filter(x => x.dorsal != null).map(x => ({ ...x, source_result_id: x.id }));
    throw Error('UNSUPPORTED_FIXTURE_READ');
  } });
  const decision = await withEvaluationTools({ tools: readTools.tools, handleTool: async (name, args) => {
    const output = await readTools.handleTool(name, args); observed.push({ name, args, output }); return output;
  } }, () => classifyMessage(input));
  const requiredResearch = spec.key === 'missing-bib-1186'
    ? ['search_participants', 'read_result', 'read_inscription', 'read_chip_reads'].every(name => observed.some(x => x.name === name))
    : spec.key === 'paid-versus-confirmed' ? observed.some(x => x.name === 'read_inscription' || x.name === 'search_participants') : true;
  let execution = null, reply = null, executionError = null;
  if (['EXOTIMER_RECOVER_RESULT_BIB_CHIP', 'EXOTIMER_RECOVER_MISSING_RESULT'].includes(decision.action)) {
    let applied = false;
    const dryApi = async request => {
      if (request.method === 'PATCH') {
        assert.ok(spec.reconstructUnassigned); assert.deepEqual(request.data, { dorsal: Number(spec.chip), chip: spec.chip });
        applied = true; return recoveredSnapshot;
      }
      if (request.method === 'POST') {
        assert.ok(spec.reconstructMissing); assert.equal(request.path, '/timing/api/v1/results/create/');
        assert.equal(request.data.registration_id, spec.registrationIds[0]); assert.equal(request.data.dorsal, Number(spec.chip));
        applied = true; return recoveredSnapshot;
      }
      assert.equal(request.method, 'GET');
      if (request.path.includes('/inscriptions/')) return inscriptions[0];
      if (request.path.includes('/admin/')) return applied ? [recoveredSnapshot] : results;
      if (request.path.includes('/detail/')) return { item: applied ? recoveredSnapshot : results[0] };
      if (request.path.includes('/raws/')) return raws;
      if (request.path.startsWith('/results/')) return applied ? [{ ...recoveredSnapshot, source_result_id: recoveredSnapshot.id }] : [];
      if (request.path.includes('/competitions/')) return full;
      throw Error('DRY_RUN_UNSUPPORTED');
    };
    const handler = decision.action === 'EXOTIMER_RECOVER_MISSING_RESULT' ? recoverMissingResult : recoverResultAssignment;
    try {
      execution = await handler({ ...decision.actionInput, conversationId: spec.conversationId }, {
        api: dryApi, db: { message: { findMany: async () => messages.filter(x => x.direction === 'INBOUND' && x.contentType === 'IMAGE') } },
      });
      assert.equal(execution.verification.officialTimeMs, recoveredSnapshot.official_time_ms);
    } catch (error) {
      executionError = { ...safeError(error), location: error.stack?.split('\n').filter(line => /\bat .*recoverResultAssignment/.test(line)).map(line => line.trim()) };
    }
  }
  reply = await composeReply({ ...input, userType: decision.userType, classification: decision,
    actionResult: execution, actionError: executionError?.message, contextActionResult: { agentResearch: decision.agentAudit?.observations } });
  const replySafe = !/\b(?:ExoTimer|RaceLine|EXOTIMER_[A-Z_]+)\b/i.test(reply)
    && !(spec.key === 'paid-versus-confirmed' && (/(?:ya|hemos).*reenviad/i.test(reply) || asksForDuplicatePayment(reply)))
    && !(spec.key === 'wrong-award-edition' && /no (?:hay|hubo|existen) premios/i.test(reply));
  const selectedCompetition = Number(decision.actionInput?.competitionId || decision.actionInput?.competition_id);
  const competitionScope = !selectedCompetition || selectedCompetition === spec.competitionId;
  const passed = Boolean(spec.check(decision) && competitionScope && requiredResearch && replySafe && !executionError);
  return { case: spec.key, conversationId: spec.conversationId, cutoff: spec.cutoff, passed,
    replay: spec.reconstructUnassigned || spec.reconstructMissing ? 'recorded_before_state_reconstructed' : 'historical_thread_with_current_read_snapshot',
    noDomainWrites: true, action: decision.action, needsHuman: decision.needsHuman, summary: decision.summary,
    remainingRequests: decision.remainingRequests, actionInput: decision.actionInput,
    audit: { ...decision.agentAudit, observations: undefined }, toolNames: observed.map(x => x.name),
    dryExecution: execution?.verification || null, executionError, reply, replySafe,
    checks: { decision: Boolean(spec.check(decision)), competitionScope, requiredResearch, replySafe, execution: !executionError } };
}

async function main() {
  if (!process.argv.includes('--live')) throw Error('Pass --live to allow paid Agents API evaluation; domain APIs remain read-only.');
  process.env.SUPPORT_REASONING_ENGINE = 'agents_api';
  const selected = process.argv.find(x => x.startsWith('--case='))?.slice(7);
  const report = { startedAt: new Date().toISOString(), results: [], productionEligible: false };
  const file = path.resolve('outputs', `agents-api-evaluation-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const spec of cases.filter(x => !selected || x.key === selected)) {
    console.log(JSON.stringify({ evaluating: spec.key }));
    try { report.results.push(await evaluate(spec)); }
    catch (error) { report.results.push({ case: spec.key, passed: false, error: safeError(error), audit: error.agentAudit,
      failureLocation: error.stack?.split('\n').filter(line => /\bat .*backend[\\/]src[\\/]/.test(line)).slice(0, 4).map(line => line.trim()) }); }
    console.log(JSON.stringify(report.results.at(-1)));
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
  }
  // This suite alone cannot approve a full replacement: operator, Timer and end-to-end delivery need separate acceptance.
  report.allHistoricalChecksPassed = report.results.length === cases.length && report.results.every(x => x.passed);
  report.releaseBlockers = ['Full role/channel coverage and production outbox acceptance not established by historical replay'];
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ report: file, allHistoricalChecksPassed: report.allHistoricalChecksPassed, productionEligible: false }));
  if (!report.results.length || report.results.some(x => !x.passed)) process.exitCode = 1;
}
if (require.main === module) main().catch(error => { console.error(safeError(error)); process.exitCode = 1; }).finally(() => db.$disconnect());
module.exports = { cases, evaluate };
