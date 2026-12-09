const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryStore } = require('../pilots/codexCloud/memoryStore');

test('production processor analyzes pending media then resolves two corrections in one chat with one outbox response', async t => {
  const store = memoryStore();
  const stub = () => { throw Error('Unstubbed persistence'); };
  const db = { ...store.db, conversation:{findUnique:stub,update:stub}, timerContact:{findFirst:stub},
    message:{findFirst:stub,findMany:stub,create:stub,update:stub,updateMany:stub},
    supportAction:{findMany:stub,findFirst:stub,create:stub,update:stub},supportCase:{update:stub},$transaction:stub };
  global.__soporteExotimerPrisma=db;
  const ai = require('./ai'), client = require('./exotimerClient'), agents = require('./supportAgentsApi');
  const env = { SUPPORT_REASONING_ENGINE:process.env.SUPPORT_REASONING_ENGINE, SUPPORT_CODEX_PERSISTENT_THREADS:process.env.SUPPORT_CODEX_PERSISTENT_THREADS, SUPPORT_CODEX_ENV_ID:process.env.SUPPORT_CODEX_ENV_ID };
  Object.assign(process.env,{SUPPORT_REASONING_ENGINE:'codex_cloud',SUPPORT_CODEX_PERSISTENT_THREADS:'true',SUPPORT_CODEX_ENV_ID:'test'});
  t.after(()=>{ for (const [k,v] of Object.entries(env)) v===undefined?delete process.env[k]:process.env[k]=v; });
  const c={id:910,channel:'WHATSAPP',phone:'51999999999',userType:'TIMER',status:'OPEN'};
  const inbound={id:80,conversationId:c.id,direction:'INBOUND',content:'Corrige los nombres de los dorsales 82 y 83.',timestamp:new Date(),createdAt:new Date(),aiMetadata:{},
    contentType:'IMAGE',mediaData:Buffer.from('fixture'),mediaMimeType:'image/png',mediaAnalysis:{provider:'codex_cloud',status:'PENDING'}};
  const messages=[inbound], actions=[], calls=[], modelSessions=[];
  t.mock.method(db.conversation,'findUnique',async()=>({...c}));
  t.mock.method(db.conversation,'update',async({data})=>Object.assign(c,data));
  t.mock.method(db.timerContact,'findFirst',async()=>({id:1}));
  t.mock.method(db.message,'findFirst',async({where})=>messages.filter(m=>m.direction===where.direction).at(-1)||null);
  t.mock.method(db.message,'findMany',async({where})=>messages.filter(m=>!where.direction||m.direction===where.direction).slice().reverse());
  t.mock.method(db.message,'create',async({data})=>{const row={id:81,...data};messages.push(row);return row;});
  t.mock.method(db.message,'update',async({data})=>Object.assign(inbound,data));
  t.mock.method(db.message,'updateMany',async()=>({count:1}));
  t.mock.method(db.supportAction,'findMany',async()=>actions.slice().reverse());
  t.mock.method(db.supportAction,'findFirst',async({where})=>actions.find(a=>a.name===where.name&&a.input._idempotencyKey===where.input.equals)||null);
  t.mock.method(db.supportAction,'create',async({data})=>{const a={id:actions.length+1,status:'PROPOSED',...data};actions.push(a);return a;});
  t.mock.method(db.supportAction,'update',async({where,data})=>Object.assign(actions.find(a=>a.id===where.id),data));
  t.mock.method(db.supportCase,'update',async({where,data})=>({id:where.id,...data}));
  t.mock.method(db,'$transaction',async fn=>fn(db));
  t.mock.method(require('./supportCases'),'findOrCreateSupportCase',async()=>({id:9,competitionId:612}));
  t.mock.method(require('./supportPolicies'),'getPolicy',async()=>({enabled:true,requiresHuman:false}));
  t.mock.method(client,'requiresConfirmation',()=>false);
  t.mock.method(client,'executeAction',async(_type,name,input)=>{calls.push({name,input});return {changed:{dorsal:input.dorsal},verification:{verified:true,publicVerified:true}};});
  const sid='6b196590-1c90-83e9-b323-3f0e9779b1bc';
  const invoke=async(stage,text)=>agents.runAgent({stage,instructions:'test',input:text,turn:async options=>{
    modelSessions.push(options.sessionId);return {sessionId:sid,text:JSON.stringify({toolCalls:[],finalText:text})};
  }});
  let decisions=0;
  const mediaCall=t.mock.method(ai,'analyzeImageEvidence',async()=>{
    const result=await invoke('media:80','evidence');
    return {status:'COMPLETE',provider:'codex_cloud',summary:'Requested name correction',agentAudit:{sessionId:result.sessionId}};
  });
  t.mock.method(ai,'classifyMessage',async()=>{
    const index=decisions++;
    const result=await invoke('investigate','decision');
    return {userType:'TIMER',confidence:1,intent:'correction',summary:'Requested name correction',needsHuman:false,
      action:'EXOTIMER_UPDATE_RESULT_PARTICIPANT_DATA',actionInput:{competitionId:612,dorsal:String(82+index),participantName:index?'Runner B':'Runner A'},
      remainingRequests:index?[]:['Correct bib 83'],agentAudit:{provider:'codex_cloud',sessionId:result.sessionId}};
  });
  t.mock.method(ai,'composeReply',async input=>{
    assert.equal(input.contextActionResult.flowReceipts.length,2);
    return (await invoke('respond','Ambos nombres corregidos y verificados.')).text;
  });
  const delivery=t.mock.method(require('./whatsappOutbox'),'deliver',async()=>({status:'SENT'}));
  delete require.cache[require.resolve('./supportProcessor')];
  const processor=require('./supportProcessor');
  await processor.processConversationReply(c.id);
  assert.deepEqual(calls.map(c=>c.input.dorsal),['82','83']);
  assert.deepEqual(modelSessions,[undefined,sid,sid,sid]);
  assert.equal(mediaCall.mock.callCount(),1);
  assert.equal(inbound.mediaAnalysis.status,'COMPLETE');
  assert.equal(messages.filter(m=>m.direction==='OUTBOUND').length,1);
  assert.equal(delivery.mock.callCount(),1);
  assert.equal(store.sessions.get(c.id).lastMessageId,80);
  await processor.processConversationReply(c.id);
  assert.equal(calls.length,2);
  assert.equal(delivery.mock.callCount(),1);
});
