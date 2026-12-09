const { parseVideoFinishFindingMessage, normalizeVideoFinishClock } = require('../utils/videoFinish');
const { normalizeDorsal } = require('../utils/dorsal');
const normalized = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const distance = value => normalized(value).replace(/kilometros|kilometers|km/g, 'k').replace(/\s/g, '');

function findingInHistory(text, history = []) {
  return parseVideoFinishFindingMessage(text) || [...history].reverse()
    .filter(m => m.direction === 'INBOUND').map(m => parseVideoFinishFindingMessage(m.content)).find(Boolean) || null;
}

async function verifyResolution({ classification, finding, resultContext, actionResult, actionError, actionPending },
  { read = (competitionId, resultId) => require('./supportAgentReads').createReadTools({ previousClassification: { actionInput: { resultId } } })
    .handleTool('read_result', { competitionId, resultId }) } = {}) {
  const input = classification.actionInput || {};
  const competitionId = Number(input.competitionId), dorsal = normalizeDorsal(input.dorsal || input.currentDorsal);
  if (!finding || classification.needsHuman || actionError || actionPending ||
      !Array.isArray(classification.remainingRequests) || classification.remainingRequests.length ||
      ![null, undefined, 'EXOTIMER_GET_RESULTS', 'EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION'].includes(classification.action) ||
      competitionId !== Number(finding.competitionId) || dorsal !== normalizeDorsal(finding.dorsal) ||
      (input.targetField && !/^(tiempo|time)$/i.test(input.targetField))) return null;
  const observations = classification.agentAudit?.observations || [];
  const observed = observations.filter(x => x.tool === 'read_result').map(x => x.output)
    .find(x => x.competitionId === competitionId && normalizeDorsal(x.dorsal) === dorsal);
  const resultId = Number(input.resultId || actionResult?.changed?.resultId || observed?.id || resultContext?.result?.resultId);
  if (!Number.isSafeInteger(resultId) || resultId <= 0) return null;
  // Re-read after the decision/write: cached action receipts do not prove current publication.
  const result = await read(competitionId, resultId);
  const publication = result.publication;
  const meta = result.assignments?.find(x => x.key === 'loc_Meta');
  const validated = actionResult?.videoFinishValidation;
  const correctedClock = validated?.valid === true && Number(validated.resultId) === resultId &&
    Number(validated.competitionId) === competitionId && normalizeDorsal(validated.dorsal) === dorsal
    ? validated.correctedFinishClock : null;
  const requestedClock = normalizeVideoFinishClock(correctedClock || finding.videoFinishMarkedTime);
  const date = String(finding.eventDate || '').slice(0, 10);
  const finish = String(result.finishAt || '');
  const tokens = new Set(normalized(finding.participantName || finding.athleteName).split(/\s+/).filter(t => t.length > 2));
  const nameMatches = [...tokens].filter(t => normalized(result.name).split(/\s+/).includes(t)).length >= 2;
  const verified = result.id === resultId && result.competitionId === competitionId && normalizeDorsal(result.dorsal) === dorsal &&
    nameMatches && distance(finding.videoFinishDistance || finding.distance) === distance(result.eventName) &&
    result.state === 'finalizado' && Number.isSafeInteger(result.officialTimeMs) && result.officialTimeMs > 0 &&
    publication?.sourceResultId === resultId && publication.state === 'finalizado' && publication.officialTimeMs === result.officialTimeMs &&
    Date.parse(publication.finishAt) === Date.parse(finish) && meta?.rawId && meta.elapsedMs === result.officialTimeMs &&
    Date.parse(meta.readAt) === Date.parse(finish) && /^\d{4}-\d{2}-\d{2}$/.test(date) && finish.slice(0, 10) === date &&
    requestedClock && normalizeVideoFinishClock(finish) === requestedClock;
  return { verified: Boolean(verified), checkedAt: new Date().toISOString(), competitionId, resultId, dorsal,
    officialTimeMs: result.officialTimeMs, finishAt: result.finishAt, meta, publication };
}

module.exports = { findingInHistory, verifyResolution };
