const assert = require('node:assert/strict');
const { apiRequest } = require('./racelineClient');
const prisma = require('../lib/prisma');
const { allPages, norm, categories } = require('./supportAgentReads');

async function recoverResultAssignment(input, { api = apiRequest, db = prisma,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const { competitionId, resultId, registrationId, conversationId } = input;
  for (const value of [competitionId, resultId, registrationId, conversationId]) {
    assert.ok(Number.isSafeInteger(Number(value)) && Number(value) > 0, 'Identificador requerido');
  }
  const bib = String(input.newDorsal || '').replace(/^0+(?=\d)/, '');
  assert.match(bib, /^\d{1,10}$/);
  const detail = async () => {
    const value = await api({ method: 'GET', path: `/timing/api/v1/results/detail/${resultId}/` });
    return value.item || value;
  };
  const before = await detail();
  assert.equal(before.competition_id, Number(competitionId));
  assert.equal(before.registration_id, Number(registrationId));
  assert.equal(norm(before.participant_display_name), norm(input.athleteName), 'Identidad no coincide');
  const reg = await api({ method: 'GET', path: `/registration/api/v1/inscriptions/${registrationId}` });
  assert.equal(reg.competition_id, Number(competitionId));
  assert.equal(reg.event_id, before.event_id);
  assert.equal(reg.category_id, before.category_id);
  const p = reg.participant_payload || {};
  assert.equal(norm(p.display_name || `${p.first_name || ''} ${p.last_name || ''}`), norm(before.participant_display_name));
  const evidence = await db.message.findMany({ where: { conversationId: Number(conversationId), direction: 'INBOUND',
    competitionId: Number(competitionId), contentType: 'IMAGE' }, select: { id: true, mediaAnalysis: true } });
  assert.ok(evidence.some(m => String(m.mediaAnalysis?.extracted?.dorsal || '').replace(/^0+(?=\d)/, '') === bib
    && Number(m.mediaAnalysis?.confidence) >= 0.8), 'Falta evidencia de dorsal en este caso');
  const alreadyAssigned = String(before.dorsal) === bib && before.chip === bib;
  assert.ok(alreadyAssigned || (before.dorsal == null && before.chip == null), 'Resultado ya tiene otra asignacion');
  const results = await allPages(api, '/timing/api/v1/results/admin/', { competition_id: Number(competitionId) });
  assert.ok(!results.some(x => x.id !== Number(resultId) && (String(x.dorsal) === bib || String(x.chip) === bib)), 'Dorsal/chip pertenece a otro resultado');
  const reads = (await allPages(api, `/timing/api/v1/raws/by-competition/${competitionId}/`, { chip: bib }))
    .filter(x => String(x.chip) === bib);
  assert.ok(reads.some(x => x.location === 'SALIDA') && reads.some(x => x.location === 'META'), 'No hay salida y meta reales');
  const request = { method: 'PATCH', path: `/timing/api/v1/results/${resultId}`, data: { dorsal: Number(bib), chip: bib } };
  if (!alreadyAssigned) {
    assert.equal((await detail()).updated_at, before.updated_at, 'Resultado modificado durante la revision');
    await api(request);
  }
  const after = await detail();
  for (const key of ['competition_id', 'registration_id', 'event_id', 'category_id', 'gender', 'person_id', 'salida']) {
    assert.deepEqual(after[key], before[key], `Cambio inesperado: ${key}`);
  }
  assert.equal(String(after.dorsal), bib); assert.equal(after.chip, bib);
  const start = after.raw_assignments?.find(x => x.location === 'SALIDA');
  const finish = after.raw_assignments?.find(x => x.location === 'META');
  const startRead = reads.find(x => x.id === start?.raw_id && x.location === 'SALIDA');
  const finishRead = reads.find(x => x.id === finish?.raw_id && x.location === 'META');
  assert.ok(startRead && finishRead, 'Lecturas asignadas no verificadas');
  const elapsed = Date.parse(finishRead.read_at) - Date.parse(startRead.read_at);
  assert.ok(Number.isSafeInteger(after.official_time_ms) && after.official_time_ms > 0);
  assert.ok(after.official_time_ms === elapsed || after.official_time_ms === finish.elapsed_ms, 'Tiempo no coincide con lecturas');
  assert.equal(Date.parse(after.finish_at), Date.parse(finishRead.read_at));
  assert.equal(after.state, 'finalizado');
  let publicVerified = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await wait(1000 * attempt);
    const pub = await api({ method: 'GET', path: '/results/api/v1/results/', params: { competition_id: Number(competitionId), dorsal: Number(bib), limit: 50 } });
    const published = (Array.isArray(pub) ? pub : pub.items || []).find(x => x.source_result_id === Number(resultId));
    if (published?.official_time_ms === after.official_time_ms && published.state === 'finalizado') {
      publicVerified = true; break;
    }
  }
  if (!publicVerified) throw Object.assign(new Error('Resultado administrativo verificado; publicacion pendiente de comprobar.'), {
    code: 'RECOVERY_PUBLICATION_PENDING', recoveryCheckpoint: { competitionId: Number(competitionId), resultId: Number(resultId),
      officialTimeMs: after.official_time_ms, publicVerified: false, noNewRaw: true },
  });
  return { changed: { competitionId: Number(competitionId), resultId: Number(resultId),
    before: { dorsal: before.dorsal, chip: before.chip }, after: { dorsal: after.dorsal, chip: after.chip, officialTimeMs: after.official_time_ms } },
    verification: { verified: true, sourceResultId: Number(resultId), officialTimeMs: after.official_time_ms,
      finishAt: after.finish_at, startRawId: start.raw_id, finishRawId: finish.raw_id, publicVerified: true },
    noNewRaw: true, noNewParticipant: true, idempotentReplay: alreadyAssigned,
    request: { method: request.method, endpoint: request.path, payload: request.data } };
}
async function recoverMissingResult(input, { api = apiRequest, db = prisma, wait } = {}) {
  const c = Number(input.competitionId), registrationId = Number(input.registrationId), conversationId = Number(input.conversationId);
  for (const value of [c, registrationId, conversationId]) assert.ok(Number.isSafeInteger(value) && value > 0);
  const bib = String(input.newDorsal || '').replace(/^0+(?=\d)/, ''); assert.match(bib, /^\d{1,10}$/);
  const reg = await api({ method: 'GET', path: `/registration/api/v1/inscriptions/${registrationId}` });
  assert.equal(reg.competition_id, c);
  const p = reg.participant_payload || {};
  const name = p.display_name || `${p.first_name || ''} ${p.last_name || ''}`.trim();
  assert.equal(norm(name), norm(input.athleteName), 'Identidad no coincide');
  const evidence = await db.message.findMany({ where: { conversationId, competitionId: c, direction: 'INBOUND', contentType: 'IMAGE' }, select: { mediaAnalysis: true } });
  assert.ok(evidence.some(m => String(m.mediaAnalysis?.extracted?.dorsal || '').replace(/^0+(?=\d)/, '') === bib
    && Number(m.mediaAnalysis?.confidence) >= 0.8), 'Falta evidencia de dorsal');
  const results = await allPages(api, '/timing/api/v1/results/admin/', { competition_id: c });
  const matches = results.filter(x => x.registration_id === registrationId);
  assert.ok(matches.length <= 1, 'Varios resultados para la inscripcion');
  if (matches.length) return recoverResultAssignment({ ...input, resultId: matches[0].id }, { api, db, wait });
  assert.ok(!results.some(x => String(x.dorsal) === bib || String(x.chip) === bib || norm(x.participant_display_name) === norm(name)), 'Existe resultado que requiere conciliacion');
  const reads = (await allPages(api, `/timing/api/v1/raws/by-competition/${c}/`, { chip: bib })).filter(x => String(x.chip) === bib);
  assert.ok(reads.some(x => x.location === 'SALIDA') && reads.some(x => x.location === 'META'), 'Faltan lecturas reales');
  const full = await api({ method: 'GET', path: `/catalog/api/v1/competitions/${c}/full` });
  const event = full.events?.find(x => x.id === reg.event_id);
  const category = event && categories(event).find(x => x.id === reg.category_id && x.enabled);
  assert.ok(event && category && event.name && category.name, 'Combinacion de evento/categoria no comprobada');
  const gender = reg.gender || p.gender;
  assert.ok(gender && p.first_name, 'Datos de participante incompletos');
  const payload = { competition_id: c, event_id: reg.event_id, category_id: reg.category_id, registration_id: registrationId,
    participantName: p.first_name, participantLastname: p.last_name || '', participant_display_name: name,
    event_name: event.name, category_name: category.name, gender, dorsal: Number(bib), chip: bib, salida: event.name,
    athlete_payload: { ...p, name: p.first_name, lastname: p.last_name || '', birth: p.birth_date },
    participant_snapshot_payload: { ...p, name: p.first_name, lastname: p.last_name || '', event_id: reg.event_id, category_id: reg.category_id }, document: {} };
  const freshReg = await api({ method: 'GET', path: `/registration/api/v1/inscriptions/${registrationId}` });
  assert.deepEqual(freshReg, reg, 'Inscripcion modificada durante revision');
  const fresh = await allPages(api, '/timing/api/v1/results/admin/', { competition_id: c });
  assert.ok(!fresh.some(x => x.registration_id === registrationId || String(x.dorsal) === bib || String(x.chip) === bib || norm(x.participant_display_name) === norm(name)), 'Resultado creado por otro proceso');
  const created = await api({ method: 'POST', path: '/timing/api/v1/results/create/', data: payload });
  const resultId = created.id || created.item?.id; assert.ok(resultId);
  const verified = await recoverResultAssignment({ ...input, resultId }, { api, db, wait });
  const afterReg = await api({ method: 'GET', path: `/registration/api/v1/inscriptions/${registrationId}` });
  assert.equal(afterReg.status, reg.status); assert.equal(afterReg.paid_at, reg.paid_at);
  return { ...verified, idempotentReplay: false, restoredMissingResult: true, noNewParticipant: true,
    request: { method: 'POST', endpoint: '/timing/api/v1/results/create/', payload: { competition_id: c, registration_id: registrationId, dorsal: Number(bib), chip: bib, event_id: reg.event_id, category_id: reg.category_id, participantDataSource: 'verified_existing_registration' } } };
}
module.exports = { recoverResultAssignment, recoverMissingResult };
