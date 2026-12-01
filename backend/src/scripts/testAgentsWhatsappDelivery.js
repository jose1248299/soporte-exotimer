require('dotenv').config({ quiet: true });
const assert = require('node:assert/strict');
const db = require('../lib/prisma');
const { runAgent, safeError } = require('../services/supportAgentsApi');
const { deliver, WINDOW_MS } = require('../services/whatsappOutbox');

async function main() {
  assert.ok(process.argv.includes('--send'), 'Explicit --send required for the authorized admin test.');
  const inboundId = Number(process.argv.find(x => x.startsWith('--inbound='))?.split('=')[1]);
  const conversation = await db.conversation.findUnique({ where: { id: 4 } });
  assert.equal(conversation?.channel, 'WHATSAPP');
  assert.ok(conversation.phone.endsWith('9322'), 'Only the authorized administrator is allowed.');
  const inbound = await db.message.findUnique({ where: { id: inboundId } });
  assert.equal(inbound?.conversationId, conversation.id);
  assert.equal(inbound.direction, 'INBOUND');
  assert.match(inbound.content, /prueba/i);
  assert.ok(Date.now() - inbound.timestamp.getTime() < WINDOW_MS, 'WhatsApp window closed.');
  const marker = `agents-admin-canary-${inboundId}`;
  const findExisting = client => client.message.findFirst({ where: { conversationId: conversation.id,
    direction: 'OUTBOUND', aiMetadata: { path: ['canaryKey'], equals: marker } } });
  let message = await findExisting(db);
  if (!message) {
    const result = await runAgent({ instructions: 'Redacta un mensaje breve en espanol para una prueba autorizada del nuevo agente de Finisher Data. Identificalo como prueba del nuevo agente. Confirma solamente que recibiste el mensaje de prueba y que no realizaste cambios en eventos ni resultados. No menciones solicitudes antiguas. No afirmes que WhatsApp ya lo entrego. No solicites datos ni uses herramientas.',
      input: inbound.content, tools: [] });
    assert.ok(result.text.length > 10 && result.text.length < 700);
    message = await db.$transaction(async tx => {
      const locks = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(728191, 4) AS locked`;
      assert.equal(locks[0]?.locked, true, 'Another admin canary is active.');
      const existing = await findExisting(tx);
      if (existing) return existing;
      const job = await tx.conversationReplyJob.findUnique({ where: { conversationId: 4 } });
      assert.ok(!job || job.state !== 'PENDING', 'Wait for the normal conversation worker first.');
      return tx.message.create({ data: { conversationId: 4, direction: 'OUTBOUND', phone: conversation.phone,
        whatsappUserId: conversation.whatsappUserId, content: result.text, deliveryStatus: 'QUEUED',
        aiMetadata: { source: 'authorized_admin_canary', canaryKey: marker, inboundMessageId: inboundId,
          provider: 'agents_api', sessionId: result.sessionId, turnId: result.turnId, trace: result.trace,
          domainWrites: false } } });
    });
  }
  // The normal outbox claims QUEUED only; reruns never resend SENT/UNKNOWN states.
  const sent = await deliver(message.id);
  console.log(JSON.stringify({ messageId: sent.id, status: sent.deliveryStatus, attempts: sent.sendAttempts, content: sent.content }));
  for (let i = 0; i < 30; i++) {
    const current = await db.message.findUnique({ where: { id: message.id }, select: { id: true, deliveryStatus: true, sendAttempts: true } });
    if (['DELIVERED', 'READ', 'FAILED', 'UNKNOWN', 'EXPIRED'].includes(current.deliveryStatus)) {
      console.log(JSON.stringify(current)); return;
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  console.log('No delivery receipt yet; do not resend.');
}
if (require.main === module) main().catch(error => { console.error(safeError(error)); process.exitCode = 1; }).finally(() => db.$disconnect());
