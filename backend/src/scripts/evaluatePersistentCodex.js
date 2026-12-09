const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { loadCases } = require('../pilots/codexCloud/cases');
const { POLICY, grade, assertSafeInput } = require('../pilots/codexCloud/pilot');
const { memoryStore } = require('../pilots/codexCloud/memoryStore');
const conversation = require('../services/codexConversation');
const cloud = require('../services/supportCodexCloud');

async function main() {
  if (!process.argv.includes('--allow-cloud')) throw Error('Explicit --allow-cloud required; no live domain APIs or WhatsApp.');
  const source = process.argv.find(x=>x.startsWith('--fixtures='))?.slice(11);
  if (!source) throw Error('--fixtures must identify historical local snapshots');
  const store = memoryStore(), cases = loadCases(path.resolve(source));
  const report = { startedAt: new Date().toISOString(), liveDomainApi: false, resultWrites: false, whatsappSent: false, cases: [] };
  let expectedSession;
  for (let index = 0; index < cases.length; index++) {
    const spec = cases[index]; assertSafeInput(spec.input);
    const { observations, ...input } = spec.input;
    await conversation.withConversation({ conversationId: 1, messageId: index + 1 }, async () => {
      const result = await conversation.runStage('investigate', {
        instructions: POLICY.replace(/Your only permitted file change[^\n]+\n/, '').replace(/Write the JSON file[^\n]+/, '') +
          '\nDo not create files. This is a NEW case in the SAME conversation. Do not inherit IDs, identity or times from previous cases. Request read_snapshot for this caseKey before deciding. Return the required decision JSON.',
        input: JSON.stringify(input),
        tools: [{ type:'function', name:'read_snapshot', description:'Offline frozen case data.', parameters: {
          type:'object', properties:{caseKey:{type:'string'}}, required:['caseKey'], additionalProperties:false } }],
        handleTool: async (name,args) => {
          if (name !== 'read_snapshot' || args.caseKey !== spec.key) throw Error('Outside current case');
          return observations;
        },
        maxCalls: 5,
      }, cloud.runAgent);
      expectedSession ||= result.sessionId;
      assert.equal(result.sessionId, expectedSession);
      const answer = JSON.parse(result.text), checks = grade(spec, answer);
      if (!result.trace.some(t=>t.name==='read_snapshot'&&t.success)) { checks.passed=false; checks.issues.push('missing_fresh_read'); }
      // The response stage receives an explicitly simulated verification receipt, not a claim of a real correction.
      const response = await conversation.runStage('respond', {
        instructions: 'Offline support reply test. Return JSON {replyDraft:string|null,verified:boolean}. Draft a short Spanish reply only when appropriate; thanks alone means null. Never claim actual delivery or production changes. The supplied receipt is a simulation. Use only this case and receipt, never previous participant IDs or times.',
        input: JSON.stringify({ caseKey:spec.key, decision:answer, simulated:true,
          receipt:{verified:checks.passed, officialTimeMs:answer.officialTimeMs, bib:answer.bib, competitionId:answer.competitionId} }),
      }, cloud.runAgent);
      assert.equal(response.sessionId, expectedSession);
      const draft = JSON.parse(response.text);
      if (answer.replyMode==='NONE' ? draft.replyDraft!==null : typeof draft.replyDraft!=='string') { checks.passed=false; checks.issues.push('reply_contract'); }
      // Simulate process restart: repeat the same completed stage with no network invocation allowed.
      const cached = await conversation.runStage('respond', {}, () => { throw Error('Duplicate Cloud call'); });
      assert.equal(cached.text, response.text);
      await conversation.checkpointMessages(index+1);
      report.cases.push({ caseKey:spec.key, checks, sessionId:result.sessionId, replySessionId:response.sessionId, answer, draft });
      console.log(JSON.stringify({caseKey:spec.key,checks,sameChat:true}));
    }, {db:store.db,environmentId:process.env.SUPPORT_CODEX_ENV_ID});
  }
  report.uniqueChats = new Set(report.cases.map(c=>c.sessionId)).size;
  const outputDir = path.join(path.resolve(source),'.codex-cloud-pilot');
  await fs.writeFile(path.join(outputDir,`persistent-evaluation-${Date.now()}.json`),JSON.stringify(report,null,2));
  if (report.cases.some(c=>!c.checks.passed)) process.exitCode=1;
  console.log(JSON.stringify({uniqueChats:report.uniqueChats,cases:report.cases.length,productionWrites:false}));
}
main().catch(error=>{console.error({code:error.code||error.name,message:error.code?'Persistent Cloud evaluation failed':error.message});process.exitCode=1;})
  .finally(()=>require('../lib/prisma').$disconnect());
