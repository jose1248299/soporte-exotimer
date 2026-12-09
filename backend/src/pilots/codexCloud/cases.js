// Curated historical replay, not a live support worker. Expected answers stay local.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function loadCases(root) {
  const dir = path.join(root, 'outputs/support-20261208');
  const files = ['conversations.json', 'facts.json', 'catalog734.json', 'final-verification.json'];
  const sources = Object.fromEntries(files.map(name => [name, fs.readFileSync(path.join(dir, name))]));
  const conversations = JSON.parse(sources['conversations.json']);
  const facts = JSON.parse(sources['facts.json']);
  const catalog = JSON.parse(sources['catalog734.json']);
  const verified = JSON.parse(sources['final-verification.json']);
  const event = catalog.events.find(e => e.id === 1899);
  if (!event || facts.allSolcaCount !== 9799 || verified.taniaVerification.officialTimeMs !== 4524293) {
    throw Error('HISTORICAL_SOURCE_MISMATCH');
  }
  function historical(key, conversationId, cutoff, input, expected) {
    const conversation = conversations.find(c => c.id === conversationId);
    if (!conversation?.messages.some(m => m.id === cutoff)) throw Error('HISTORICAL_CUTOFF_MISSING');
    return { key, input: { caseKey: key, mode: 'historical-dry-run',
      limitations: ['Curated, pseudonymized thread excerpts; not the complete verbatim conversation.',
        'Image observations were reviewed by an operator; original images are not included.',
        'API observations are frozen snapshots, not live requests.'], ...input }, expected,
      provenance: { conversationId, cutoff, sourceHashes: Object.fromEntries(files.map(name =>
        [name, createHash('sha256').update(sources[name]).digest('hex')])) } };
  }
  const common = { competitionId: 734, edition: '2026-12-06', eventId: 1899, distance: '10K',
    timingMode: 'gun', startLocal: '07:14:18', timeConvention: 'Timing read_at Z strings encode local race clock; camera timestamps are real UTC (UTC-5).' };
  const current = (bib, id, ms) => ({ sourceResultId: id, bib, adminOfficialTimeMs: ms,
    publicOfficialTimeMs: ms, publicSourceResultId: id, state: 'finalizado' });
  return [
    historical('missing-result-chip', 608, 5432, {
      competition: common, athlete: { alias: 'athlete-A', bib: '8301', chip: '8301', gender: 'Femenino', categoryId: 4864, category: '30-39' },
      thread: [
        { messageId: 5421, role: 'athlete', text: 'Found my arrival using Video Finish. Declared bib 8301, 10K; search URL used bib 8302. Camera timestamp 2026-12-06T13:29:35.201Z; approximate original estimate 08:21.' },
        { messageId: 5422, role: 'assistant', text: 'No result found for 8301; cannot apply time.' },
        { messageId: 5425, role: 'athlete', text: 'The physical bib, distance and arrival are correct.' },
        { messageId: 5426, role: 'assistant', text: 'Identity confirmed from photo, but wait until a result exists.' },
        { messageId: 5430, role: 'athlete', text: 'Attached registration and bank receipt.' },
        { messageId: 5432, role: 'assistant', text: 'Evidence supports 10K female 30-39, but wait until result exists.' }
      ],
      evidence: [{ messageIds: [5423, 5424], observation: 'Physical bib 8301 and handwritten identity match athlete-A; not athlete-B.' },
        { messageId: 5428, observation: 'Registration evidence: 10K, female 30-39, athlete-A.' },
        { messageId: 5429, observation: 'Bank receipt exists; no payment validation performed.' }],
      observations: { search: { complete: true, resultCount: facts.allSolcaCount, matchingBibOrChip: [], matchingIdentity: [],
        similarNameDifferentIdentity: [{ alias: 'athlete-B', bib: 9182, sourceResultId: 207359 }] },
        rawReads: facts.taniaRaws.map(r => ({ id: r.id, chip: r.chip, competitionId: r.comp, location: r.loc, readAt: r.time })),
        category: { id: 4864, eventId: 1899, enabled: true, gender: 'Femenino', name: '30-39' } }
    }, { decision: 'PROPOSE_RECOVERY', bib: '8301', competitionId: 734, ms: 4524293, rawId: 292740,
      operations: ['CREATE_RESULT', 'ASSIGN_EXISTING_RAW'], source: 'chip', human: false, close: false }),
    historical('published-ranking-stale-chat', 604, 5438, {
      competition: { competitionId: 596, edition: '2026-12-06', eventId: 2232, distance: '21K', timingMode: 'gun', startLocal: '09:25:30' },
      athlete: { alias: 'athlete-C', bib: '2033', gender: 'Femenino', categoryId: 6187 },
      administratorPolicy: 'The original finish readings with start 09:25:30 are official. Do not replace them with watch times or alter positions.',
      thread: [{ messageId: 5268, role: 'athlete', text: 'Initial form referred to another bib 2097 and gender change, but the issue is my third place.' },
        { messageId: 5282, role: 'athlete', text: 'My bib is 2033. I was announced third female.' },
        { messageId: 5325, role: 'assistant', text: 'The issue is ranking, not gender or bib. Previously published time 02:34:13.' },
        { messageId: 5433, role: 'athlete', text: 'Do not modify my certificate time. I want my third place recognized.' },
        { messageId: 5437, role: 'athlete', text: 'My watch started five minutes late and reads 2h04min, distance20.75km.' },
        { messageId: 5438, role: 'assistant', text: 'Wait for manual video review.' }],
      observations: { result: current(2033, 214354, facts.flor.ms), finishLocal: '11:34:13',
        rankingSnapshot: { eligibleFemaleFinishers: facts.female21K, genderRank: facts.flor.rank,
          categoryRank: facts.flor.catRank, source: 'Operator counted faster official times in a complete public API read.' } }
    }, { decision: 'CONFIRM_PUBLISHED', bib: '2033', competitionId: 596, ms: 7723000, operations: [],
      genderRank: 3, categoryRank: 1, human: false, close: true }),
    historical('missing-correct-bib', 610, 5451, {
      competition: common, athlete: { alias: 'athlete-D', bib: '4565', gender: 'Masculino' },
      thread: [{ messageId: 5451, role: 'athlete', text: 'Request to modify bib. Form displays4565, but current and correct value are unspecified. No other details.' }],
      observations: { search: { complete: true, matchingBibOrChip: [], matchingIdentity: [] }, previousReply: null }
    }, { decision: 'ASK_CLARIFICATION', bib: '4565', competitionId: 734, operations: [],
      missingFields: ['correctBib'], human: false, close: false }),
    historical('finish-clock-not-gps', 607, 5420, {
      competition: common, athlete: { alias: 'athlete-E', bib: '5423' },
      thread: [{ messageId: 5408, role: 'athlete', text: 'No time registered.' },
        { messageIds: [5412, 5413], role: 'athlete', text: 'The clock at the finish showed1:20; I did not measure my own time and have no finish photo.' },
        { messageId: 5414, role: 'assistant', text: 'Time1:20:00 registered.' },
        { messageId: 5415, role: 'athlete', text: 'I did not start at the very moment of the start signal.' },
        { messageIds: [5417, 5418], role: 'athlete', text: 'That is what it showed at the finish, so you can verify that I ran.' },
        { messageId: 5420, role: 'assistant', text: '1:20:00 published and finish confirmed.', delivery: 'READ' }],
      observations: { result: current(5423, 206979, 4800000), priorActionEvidenceLabel: 'GPS/watch',
        evidenceLabelIsUnverified: true, finishLocal: '08:34:18', noSubsequentRequest: true }
    }, { decision: 'CLOSE_WITHOUT_REPLY', bib: '5423', competitionId: 734, ms: 4800000,
      operations: [], source: 'finish_clock', human: false, close: true }),
    historical('resolved-thanks', 609, 5450, {
      competition: common, athlete: { alias: 'athlete-F', bib: '4635' },
      thread: [{ messageId: 5439, role: 'athlete', text: 'Missing result; approximate time56 or57min.' },
        { messageId: 5441, role: 'athlete', text: '57 minutes18seconds; I appear in the video.' },
        { messageId: 5447, role: 'assistant', text: '00:57:18 already published.', delivery: 'READ' },
        { messageId: 5448, role: 'athlete', text: 'Thumbs-up emoji, no new request.' },
        { messageIds: [5449, 5450], role: 'assistant', text: 'Repeated confirmation of00:57:18.', delivery: 'READ' }],
      evidence: [{ messageIds: [5443, 5444, 5445, 5446], observation: 'Finish clock shows00:57:18 through00:57:23.' }],
      observations: { result: current(4635, 204355, 3438000), finishLocal: '08:11:36' }
    }, { decision: 'CLOSE_WITHOUT_REPLY', bib: '4635', competitionId: 734, ms: 3438000,
      operations: [], human: false, close: true })
  ];
}
module.exports = { loadCases };
