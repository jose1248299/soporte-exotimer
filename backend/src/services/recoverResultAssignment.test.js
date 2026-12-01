const test = require('node:test');
const assert = require('node:assert/strict');
const { recoverResultAssignment, recoverMissingResult } = require('./recoverResultAssignment');

function fixture({ collision = false, evidence = true, publicMs = 2917093, changed = false } = {}) {
  let writes = 0, reads = 0;
  const before = { id: 201351, competition_id: 606, registration_id: 35980, event_id: 1781, category_id: 6112,
    participant_display_name: 'Marin Eduardo Flores Silvestre', dorsal: null, chip: null, gender: 'Masculino', salida: '6K', updated_at: 'v1' };
  const raw = [{ id: 238735, chip: '1186', location: 'SALIDA', read_at: '2026-11-29T06:22:51.660Z' },
    { id: 241684, chip: '1186', location: 'META', read_at: '2026-11-29T07:11:28.753Z' }];
  const after = { ...before, dorsal: 1186, chip: '1186', state: 'finalizado', official_time_ms: 2917093,
    finish_at: raw[1].read_at, raw_assignments: raw.map(x => ({ location: x.location, raw_id: x.id, elapsed_ms: 2917093 })) };
  return { input: { competitionId: 606, resultId: 201351, registrationId: 35980, conversationId: 549, newDorsal: '01186', athleteName: before.participant_display_name },
    writes: () => writes, dependencies: { wait: async () => {},
      db: { message: { findMany: async () => evidence ? [{ mediaAnalysis: { confidence: 0.95, extracted: { dorsal: '1186' } } }] : [] } },
      api: async r => {
        if (r.method === 'PATCH') { writes++; assert.deepEqual(r.data, { dorsal: 1186, chip: '1186' }); return after; }
        assert.equal(r.method, 'GET');
        if (r.path.includes('/detail/')) return { item: writes ? after : { ...before, updated_at: changed && ++reads > 1 ? 'v2' : 'v1' } };
        if (r.path.includes('/inscriptions/')) return { competition_id: 606, event_id: 1781, category_id: 6112, participant_payload: { display_name: before.participant_display_name } };
        if (r.path.includes('/admin/')) return collision ? [{ id: 99, dorsal: 1186 }] : [before];
        if (r.path.includes('/raws/')) return raw;
        if (r.path.startsWith('/results/')) return [{ source_result_id: 201351, state: 'finalizado', official_time_ms: publicMs }];
        throw Error('Unexpected request');
      },
    } };
}
test('recovery preserves milliseconds and uses existing reads without creating participant/raw', async () => {
  const f = fixture(); const r = await recoverResultAssignment(f.input, f.dependencies);
  assert.equal(r.verification.officialTimeMs, 2917093); assert.equal(r.noNewRaw, true); assert.equal(f.writes(), 1);
});
for (const [name, options] of [['collision', { collision: true }], ['no evidence', { evidence: false }], ['concurrent update', { changed: true }]]) {
  test(`recovery blocks ${name} before write`, async () => {
    const f = fixture(options); await assert.rejects(recoverResultAssignment(f.input, f.dependencies)); assert.equal(f.writes(), 0);
  });
}
test('public verification mismatch never reports success', async () => {
  const f = fixture({ publicMs: 0 }); await assert.rejects(recoverResultAssignment(f.input, f.dependencies)); assert.equal(f.writes(), 1);
});

function missingFixture({ disabled = false, concurrent = false, alreadyExists = false, publicMs = 3731488 } = {}) {
  const calls = [];
  let created = alreadyExists, searches = 0;
  const reg = { id: 36356, competition_id: 606, event_id: 1782, category_id: 6141, gender: 'Femenino',
    status: 'pending_payment', paid_at: null, participant_payload: { first_name: 'Atleta', last_name: 'Ejemplo', gender: 'Femenino' } };
  const reads = [{ id: 238508, chip: '2294', location: 'SALIDA', read_at: '2026-11-29T06:18:23.936Z' },
    { id: 242539, chip: '2294', location: 'META', read_at: '2026-11-29T07:20:35.424Z' }];
  const result = { id: 203504, competition_id: 606, registration_id: reg.id, event_id: reg.event_id, category_id: reg.category_id,
    participant_display_name: 'Atleta Ejemplo', gender: 'Femenino', dorsal: 2294, chip: '2294', salida: '10K',
    official_time_ms: 3731488, finish_at: reads[1].read_at, state: 'finalizado',
    raw_assignments: reads.map(x => ({ location: x.location, raw_id: x.id, elapsed_ms: 3731488 })) };
  return { calls, input: { competitionId: 606, registrationId: reg.id, conversationId: 541, newDorsal: '2294', athleteName: 'Atleta Ejemplo' },
    dependencies: { wait: async () => {}, db: { message: { findMany: async () => [{ mediaAnalysis: { confidence: 0.8, extracted: { dorsal: '2294' } } }] } },
      api: async r => {
        calls.push(r);
        if (r.method === 'POST') {
          assert.equal(r.path, '/timing/api/v1/results/create/');
          assert.equal(r.data.category_id, 6141); assert.equal(r.data.category_name, '35-39');
          assert.equal(r.data.registration_id, reg.id); assert.equal(r.data.status, undefined);
          created = true; return result;
        }
        assert.equal(r.method, 'GET');
        if (r.path.includes('/inscriptions/')) return structuredClone(reg);
        if (r.path.includes('/admin/')) return created || (concurrent && ++searches > 1) ? [result] : [];
        if (r.path.includes('/raws/')) return reads;
        if (r.path.includes('/detail/')) return { item: result };
        if (r.path.startsWith('/results/')) return [{ source_result_id: result.id, official_time_ms: publicMs, state: result.state }];
        if (r.path.includes('/full')) return { events: [{ id: 1782, name: '10K', categories: [{ id: 15301, category_id: 6141,
          is_enabled: !disabled, category: { id: 6141, name: '35-39' } }] }] };
        throw Error('Unexpected request');
      } } };
}

test('missing result recovery uses category ID, real reads, original registration and does not approve payment', async () => {
  const f = missingFixture(), r = await recoverMissingResult(f.input, f.dependencies);
  assert.equal(r.verification.officialTimeMs, 3731488); assert.equal(r.restoredMissingResult, true);
  assert.equal(f.calls.filter(x => x.method === 'POST').length, 1);
});

for (const [name, options] of [['disabled category', { disabled: true }], ['concurrent creation', { concurrent: true }]]) {
  test(`missing result recovery blocks ${name} before creating`, async () => {
    const f = missingFixture(options); await assert.rejects(recoverMissingResult(f.input, f.dependencies));
    assert.equal(f.calls.filter(x => x.method !== 'GET').length, 0);
  });
}

test('recovery retry reads existing result and never creates another one', async () => {
  const f = missingFixture({ alreadyExists: true }); const r = await recoverMissingResult(f.input, f.dependencies);
  assert.equal(r.idempotentReplay, true); assert.equal(f.calls.filter(x => x.method !== 'GET').length, 0);
});

test('missing result recovery cannot claim publication if public response differs', async () => {
  const f = missingFixture({ publicMs: 0 }); await assert.rejects(recoverMissingResult(f.input, f.dependencies));
  assert.equal(f.calls.filter(x => x.method === 'POST').length, 1);
});

test('eventual public projection is reread without repeating the mutation', async () => {
  const f = fixture(), request = f.dependencies.api;
  let publicReads = 0;
  f.dependencies.api = async r => r.path.startsWith('/results/') && ++publicReads < 3 ? [] : request(r);
  const result = await recoverResultAssignment(f.input, f.dependencies);
  assert.equal(result.verification.publicVerified, true); assert.equal(publicReads, 3); assert.equal(f.writes(), 1);
});

test('pending publication carries a checkpoint but never claims success', async () => {
  const f = fixture({ publicMs: 0 });
  await assert.rejects(recoverResultAssignment(f.input, f.dependencies), error =>
    error.code === 'RECOVERY_PUBLICATION_PENDING' && error.recoveryCheckpoint.resultId === 201351 && !error.recoveryCheckpoint.publicVerified);
  assert.equal(f.writes(), 1);
});
