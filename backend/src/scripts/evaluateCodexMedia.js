const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');

async function main() {
  if (!process.argv.includes('--allow-cloud')) throw Error('Explicit --allow-cloud required. Uses synthetic evidence only.');
  const output = process.argv.find(arg => arg.startsWith('--output='))?.slice(9);
  if (!output) throw Error('--output is required');
  process.env.SUPPORT_REASONING_ENGINE = 'codex_cloud';
  process.env.OPENAI_API_KEY = '';
  const ai = require('../services/ai'), agents = require('../services/supportAgentsApi');
  const flow = require('../services/codexConversation');
  const store = require('../pilots/codexCloud/memoryStore').memoryStore();
  const { image, pdf } = await require('../pilots/codexCloud/mediaFixtures').fixtures();
  const report = { productionWrites: false, whatsappSent: false, openaiApiKeyPresent: false, steps: [] };
  for (const spec of [{ id: 1, kind: 'image' }, { id: 2, kind: 'pdf' }]) {
    await flow.withConversation({ conversationId: 1, messageId: spec.id }, async () => {
      const analysis = spec.kind === 'image'
        ? await ai.analyzeImageEvidence({ buffer: image, mimeType: 'image/png', messageId: spec.id, caption: 'Lee los datos visibles sin cambiar nada.' })
        : await ai.analyzeDocumentEvidence({ buffer: pdf, mimeType: 'application/pdf', filename: 'scanned-fixture.pdf', messageId: spec.id, caption: 'Lee todas las paginas, sin crear eventos.' });
      assert.equal(analysis.provider, 'codex_cloud');
      if (spec.kind === 'image') {
        assert.equal(String(analysis.extracted.dorsal), '82');
        assert.equal(analysis.extracted.evidenceFinishTime, '09:08:46.200');
        assert.equal(analysis.extracted.gpsElapsedTime, '00:49:56.200');
      } else {
        assert.equal(analysis.agentAudit.pages, 2);
        assert.equal(analysis.extracted.eventDate, '2027-05-15');
        assert.deepEqual(analysis.extracted.tickets.map(t => t.price).sort((a,b)=>a-b), [170,340]);
        assert.ok(JSON.stringify(analysis).includes('AZUL-731'));
      }
      report.steps.push({ kind: spec.kind, analysis });
      console.log(JSON.stringify({ kind: spec.kind, verified: true, sessionId: analysis.agentAudit.sessionId }));
    }, { db: store.db, environmentId: process.env.SUPPORT_CODEX_ENV_ID });
  }
  await flow.withConversation({ conversationId: 1, messageId: 3 }, async () => {
    const result = await agents.runAgent({ stage: 'respond', instructions: 'Prueba sin herramientas. Responde JSON {dorsal:string,finish:string,code:string}. Recuerda solamente los datos visibles en la imagen y en la segunda pagina del PDF recibidos antes. No inventes.', input: 'Recuerda el dorsal, la hora de meta y el codigo visual del PDF.' });
    const answer = JSON.parse(result.text);
    assert.deepEqual(answer, { dorsal: '82', finish: '09:08:46.200', code: 'AZUL-731' });
    report.steps.push({ kind: 'continuity', sessionId: result.sessionId, answer });
  }, { db: store.db, environmentId: process.env.SUPPORT_CODEX_ENV_ID });
  assert.equal(new Set(report.steps.map(x => x.sessionId || x.analysis.agentAudit.sessionId)).size, 1);
  report.passed = true;
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: true, steps: report.steps.length, uniqueChats: 1 }));
}
main().catch(error => { console.error({ code: error.code || error.name, message: error.code ? 'Media evaluation failed' : error.message }); process.exitCode = 1; })
  .finally(() => require('../lib/prisma').$disconnect());
