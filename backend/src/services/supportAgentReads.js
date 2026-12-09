const { apiRequest } = require('./racelineClient');
const { z } = require('zod');

const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');
const rows = value => {
  const list = Array.isArray(value) ? value : value?.items || value?.results || value?.data;
  if (!Array.isArray(list)) throw Object.assign(new Error('Respuesta de lista no reconocida'), { code: 'invalid_list_response' });
  return list;
};
const categories = event => (event.categories || []).map(link => link.category
  ? { ...link.category, enabled: link.is_enabled !== false }
  : { ...link, enabled: link.is_enabled !== false });
const id = z.number().int().positive();
const query = z.string().trim().min(2).max(150);
const schemas = {
  find_competitions: z.object({ query }).strict(),
  search_participants: z.object({ competitionId: id, query }).strict(),
  read_result: z.object({ competitionId: id, resultId: id }).strict(),
  read_inscription: z.object({ competitionId: id, registrationId: id }).strict(),
  read_chip_reads: z.object({ competitionId: id, chip: z.string().regex(/^\d{1,10}$/) }).strict(),
  read_competition: z.object({ competitionId: id }).strict(),
};
const definitions = [
  ['find_competitions', 'Busca competencia y edicion por nombre. No presupone que una URL antigua sea la edicion correcta.', { query: { type: 'string' } }],
  ['search_participants', 'Busca por identidad O dorsal en inscripciones Y resultados administrativos. Usa nombre si dorsal no aparece; una referencia de compra externa no es registrationId.', { competitionId: { type: 'integer' }, query: { type: 'string' } }],
  ['read_result', 'Lee resultado administrativo, lecturas asignadas y publicacion del mismo source_result_id.', { competitionId: { type: 'integer' }, resultId: { type: 'integer' } }],
  ['read_inscription', 'Lee estado exacto de inscripcion, pago y confirmacion; nunca aprueba pagos.', { competitionId: { type: 'integer' }, registrationId: { type: 'integer' } }],
  ['read_chip_reads', 'Lee lecturas reales SALIDA/META del chip declarado; incluye milisegundos y no modifica nada.', { competitionId: { type: 'integer' }, chip: { type: 'string' } }],
  ['read_competition', 'Consulta configuracion y fechas de competencia, eventos, categorias y URL de bases. Una URL no significa que hayas leido su contenido.', { competitionId: { type: 'integer' } }],
];
const tools = definitions.map(([name, description, properties]) => ({ type: 'function', name, description,
  parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } }));

async function allPages(api, path, params = {}) {
  const found = [];
  for (let offset = 0; offset < 20000; offset += 500) {
    const page = rows(await api({ method: 'GET', path, params: { ...params, limit: 500, offset } }));
    found.push(...page);
    if (page.length < 500) return found;
  }
  throw Object.assign(new Error('Consulta incompleta: limite de paginacion.'), { code: 'incomplete_pagination' });
}

function resultSummary(x) {
  return { id: x.id, competitionId: x.competition_id, registrationId: x.registration_id,
    name: x.participant_display_name, dorsal: x.dorsal, chip: x.chip, eventId: x.event_id,
    eventName: x.event_name, categoryId: x.category_id, categoryName: x.category_name, gender: x.gender,
    state: x.state, officialTimeMs: x.official_time_ms, finishAt: x.finish_at, updatedAt: x.updated_at };
}
function inscriptionSummary(x) {
  const p = x.participant_payload || {};
  return { id: x.id, competitionId: x.competition_id, name: p.display_name || `${p.first_name || ''} ${p.last_name || ''}`.trim(),
    dorsal: x.dorsal, chip: x.chip, eventId: x.event_id, categoryId: x.category_id, gender: x.gender || p.gender,
    status: x.status, paidAt: x.paid_at, confirmedAt: x.confirmed_at, voucherStatus: x.voucher_status,
    hasEmail: Boolean(p.email), updatedAt: x.updated_at };
}

function createReadTools(context = {}, { api = apiRequest } = {}) {
  let source = norm(JSON.stringify({ text: context.text, history: context.history, previousClassification: context.previousClassification }));
  const operator = context.trustedSystemUser || context.forcedTimer;
  const discovered = { results: new Set(), registrations: new Set() };
  const previous = context.previousClassification?.actionInput || {};
  if (previous.resultId) discovered.results.add(Number(previous.resultId));
  if (previous.inscriptionId) discovered.registrations.add(Number(previous.inscriptionId));
  const cache = new Map();
  const load = async (key, fn) => { if (!cache.has(key)) cache.set(key, await fn()); return cache.get(key); };
  const identityInThread = q => operator || norm(q).split(/\s+/).every(token => source.includes(token));
  async function handleTool(name, input) {
    if (!schemas[name]) throw Object.assign(new Error('Herramienta no permitida'), { code: 'tool_denied' });
    const args = schemas[name].parse(input);
    const c = args.competitionId;
    if (name === 'find_competitions') {
      const list = await load('competitions', () => allPages(api, '/catalog/api/v1/competitions/'));
      const tokens = norm(args.query).split(/\s+/).filter(x => x.length > 2);
      return list.filter(x => tokens.every(t => norm(x.name || x.title).includes(t))).slice(0, 20)
        .map(x => ({ id: x.id, name: x.name || x.title, date: x.date || x.event_date || x.start_date, city: x.city }));
    }
    if (name === 'search_participants') {
      if (!identityInThread(args.query)) throw Object.assign(new Error('Identidad fuera del hilo'), { code: 'identity_out_of_scope' });
      const results = await load(`results:${c}`, () => allPages(api, '/timing/api/v1/results/admin/', { competition_id: c }));
      const regs = await load(`registrations:${c}`, () => allPages(api, '/registration/api/v1/inscriptions/', { competition_id: c }));
      if ([...results, ...regs].some(row => row.competition_id !== c)) {
        throw Object.assign(new Error('Lista fuera de la competencia solicitada'), { code: 'competition_mismatch' });
      }
      const q = norm(args.query).replace(/[.,;]+$/, '');
      const matches = x => {
        const p = x.participant_payload || {};
        const names = norm(x.participant_display_name || p.display_name || `${p.first_name || ''} ${p.last_name || ''}`);
        const exact = [x.id, x.dorsal, x.chip, p.email, p.document_number, p.phone].filter(v => v != null).some(v => norm(v) === q);
        return exact || (q.split(/\s+/).length >= 2 && q.split(/\s+/).every(t => names.includes(t)));
      };
      const rr = results.filter(matches).slice(0, 10), ir = regs.filter(matches).slice(0, 10);
      rr.forEach(x => discovered.results.add(x.id)); ir.forEach(x => discovered.registrations.add(x.id));
      return { results: rr.map(resultSummary), inscriptions: ir.map(inscriptionSummary),
        truncated: results.filter(matches).length > 10 || regs.filter(matches).length > 10 };
    }
    if (name === 'read_result') {
      if (!operator && !discovered.results.has(args.resultId)) throw Object.assign(new Error('Primero buscar identidad'), { code: 'result_not_discovered' });
      const raw = await api({ method: 'GET', path: `/timing/api/v1/results/detail/${args.resultId}/` });
      const d = raw.item || raw;
      if (d.competition_id !== c) throw Object.assign(new Error('Otra competencia'), { code: 'competition_mismatch' });
      const pub = d.dorsal == null ? [] : rows(await api({ method: 'GET', path: '/results/api/v1/results/', params: { competition_id: c, dorsal: d.dorsal, limit: 50 } }));
      const p = pub.find(x => x.source_result_id === args.resultId);
      return { ...resultSummary(d), assignments: (d.raw_assignments || []).map(x => ({ key: x.key, location: x.location, rawId: x.raw_id, readAt: x.raw?.read_at || x.read_at, elapsedMs: x.elapsed_ms })),
        publication: p ? { sourceResultId: p.source_result_id, officialTimeMs: p.official_time_ms, state: p.state, finishAt: p.finish_at } : null };
    }
    if (name === 'read_inscription') {
      if (!operator && !discovered.registrations.has(args.registrationId)) throw Object.assign(new Error('Primero buscar identidad'), { code: 'inscription_not_discovered' });
      const r = await api({ method: 'GET', path: `/registration/api/v1/inscriptions/${args.registrationId}` });
      if (r.competition_id !== c) throw Object.assign(new Error('Otra competencia'), { code: 'competition_mismatch' });
      return inscriptionSummary(r);
    }
    if (name === 'read_chip_reads') {
      if (!identityInThread(args.chip)) throw Object.assign(new Error('Chip fuera del hilo'), { code: 'chip_out_of_scope' });
      const list = await allPages(api, `/timing/api/v1/raws/by-competition/${c}/`, { chip: args.chip });
      return list.filter(x => String(x.chip) === args.chip).slice(0, 100).map(x => ({ id: x.id, chip: x.chip, location: x.location, readAt: x.read_at }));
    }
    const full = await api({ method: 'GET', path: `/catalog/api/v1/competitions/${c}/full` });
    if (full.id !== c) throw Object.assign(new Error('Otra competencia'), { code: 'competition_mismatch' });
    return { id: full.id, name: full.name, date: full.date || full.event_date || full.start_date,
      basesUrl: full.bases_url || null, events: (full.events || []).map(e => ({ id: e.id, name: e.name,
        categories: categories(e).map(cat => ({ id: cat.id, name: cat.name, gender: cat.gender_rule, enabled: cat.enabled })) })) };
  }
  return { tools, handleTool, addHistory: messages => { source += ' ' + norm(JSON.stringify(messages)); } };
}
module.exports = { createReadTools, tools, schemas, allPages, resultSummary, inscriptionSummary, norm, categories };
