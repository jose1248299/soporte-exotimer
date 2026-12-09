const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const media = require('./codexMedia');
const cloud = require('./supportCodexCloud');
const conversation = require('./codexConversation');
const { memoryStore } = require('../pilots/codexCloud/memoryStore');
const { fixtures } = require('../pilots/codexCloud/mediaFixtures');
const sid = '6b19746c-654c-83e9-913c-54293df771a3';

test('image attachments use real files, not base64 in the prompt; only first turn attaches them', async () => {
  const { image } = await fixtures(); let file;
  await media.withAttachments({ buffer: image, mimeType: 'image/png' }, async prepared => {
    file = prepared.files[0]; assert.deepEqual(await fs.readFile(file), image);
    assert.ok(cloud.cliArguments({ environmentId: 'test', sessionId: sid, images: prepared.files }).includes(file));
    const turns = [];
    await cloud.runAgent({ input: 'Inspect image', images: prepared.files, turn: async options => {
      turns.push(options);
      return { sessionId: sid, text: turns.length === 1 ? 'invalid' : JSON.stringify({ toolCalls: [], finalText: 'ok' }) };
    } });
    assert.deepEqual(turns[0].images, [file]); assert.deepEqual(turns[1].images, []);
    assert.doesNotMatch(turns[0].prompt, /base64|data:image/);
  });
  await assert.rejects(fs.access(file));
});

test('scanned PDFs render every page, without relying on embedded text', async () => {
  const { pdf } = await fixtures(); let directory;
  await media.withAttachments({ buffer: pdf, mimeType: 'application/pdf', filename: '../../unsafe.pdf' }, async prepared => {
    assert.equal(prepared.pages, 2); assert.equal(prepared.files.length, 2);
    assert.ok(prepared.text.every(page => !page.text.trim()));
    directory = path.dirname(prepared.files[0]);
    for (const file of prepared.files) assert.ok((await fs.stat(file)).size > 1000);
  });
  await assert.rejects(fs.access(directory));
});

test('invalid images, PDFs, oversized files and long documents fail explicitly and clean temporary data', async () => {
  await assert.rejects(media.withAttachments({ buffer: Buffer.from('not an image') }, () => assert.fail()), { code: 'codex_image_format_unsupported' });
  await assert.rejects(media.withAttachments({ buffer: Buffer.from('bad pdf'), filename: 'x.pdf' }, () => assert.fail()), { code: 'codex_pdf_invalid' });
  await assert.rejects(media.withAttachments({ buffer: Buffer.alloc(21 * 1024 * 1024) }, () => assert.fail()), { code: 'codex_media_size_limit' });
  const { PDFDocument } = require('pdf-lib'); const pdf = await PDFDocument.create();
  for (let i = 0; i < 25; i++) pdf.addPage();
  await assert.rejects(media.withAttachments({ buffer: await pdf.save(), filename: 'x.pdf' }, () => assert.fail()), { code: 'codex_pdf_page_limit' });
});

test('image and PDF entry points choose Cloud without an API key, preserving prompts and output contract', async t => {
  const previous = process.env.SUPPORT_REASONING_ENGINE;
  process.env.SUPPORT_REASONING_ENGINE = 'codex_cloud';
  t.after(() => previous === undefined ? delete process.env.SUPPORT_REASONING_ENGINE : process.env.SUPPORT_REASONING_ENGINE = previous);
  const ai = require('./ai');
  const observed = [];
  t.mock.method(media, 'analyze', async args => { observed.push(args); return { summary: 'Cloud', provider: 'codex_cloud' }; });
  assert.equal((await ai.analyzeImageEvidence({ buffer: Buffer.from('test'), mimeType: 'image/png', messageId: 1 })).provider, 'codex_cloud');
  assert.equal((await ai.analyzeDocumentEvidence({ buffer: Buffer.from('test'), filename: 'rules.pdf', messageId: 2 })).provider, 'codex_cloud');
  assert.ok(observed[0].input.expectedJson.extracted.evidenceFinishDateTime === null);
  assert.ok(observed[1].input.expectedJson.extracted.tickets);
  assert.deepEqual(observed.map(x => x.messageId), [1, 2]);
});

test('media analysis and later investigation reuse one durable chat and completed attachments are not resent', async () => {
  const { image } = await fixtures(), store = memoryStore(); let calls = 0;
  const work = () => media.analyze({ buffer: image, mimeType: 'image/png', messageId: 10, input: {}, instructions: 'Read' }, {
    run: options => conversation.runStage(options.stage, options, async args => {
      calls++; await args.onSession(sid);
      return { sessionId: sid, text: JSON.stringify({ summary: 'Read', extracted: { dorsal: '82' }, relevance: 'alta', confidence: 0.95 }) };
    }),
  });
  for (let i = 0; i < 2; i++) await conversation.withConversation({ conversationId: 1, messageId: 10 }, work, { db: store.db, environmentId: 'test' });
  assert.equal(calls, 1);
  await conversation.withConversation({ conversationId: 1, messageId: 10 }, () => conversation.runStage('investigate', {}, async options => {
    assert.equal(options.sessionId, sid); return { text: 'ok', sessionId: sid };
  }), { db: store.db, environmentId: 'test' });
});

test('pending media is saved once and Cloud failures never silently fall back to the old API', async t => {
  const previous = process.env.SUPPORT_REASONING_ENGINE;
  process.env.SUPPORT_REASONING_ENGINE = 'codex_cloud';
  t.after(() => previous === undefined ? delete process.env.SUPPORT_REASONING_ENGINE : process.env.SUPPORT_REASONING_ENGINE = previous);
  const messages = [{ id: 1, contentType: 'IMAGE', mediaData: Buffer.from('test'), mediaAnalysis: { status: 'PENDING' } }];
  let calls = 0, writes = 0;
  const deps = { db: { message: { update: async () => { writes++; } } }, analyzeImageEvidence: async () => {
    calls++; return { status: 'COMPLETE', provider: 'codex_cloud' };
  } };
  await media.analyzePending(messages, deps); await media.analyzePending(messages, deps);
  assert.equal(calls, 1); assert.equal(writes, 1);
  messages[0].mediaAnalysis.status = 'PENDING';
  deps.analyzeImageEvidence = async () => { throw Object.assign(Error('Cloud unavailable'), { code: 'codex_turn_failed' }); };
  await assert.rejects(media.analyzePending(messages, deps), { code: 'codex_turn_failed' });
  assert.equal(writes, 1);
});

test('unreadable local evidence is retained as unavailable, never strong evidence or an API fallback', async () => {
  const message = { id: 1, contentType: 'DOCUMENT', mediaData: Buffer.from('test'), mediaAnalysis: { status: 'PENDING' } };
  await media.analyzePending([message], { db: { message: { update: async () => {} } }, analyzeDocumentEvidence: async () => {
    throw Object.assign(Error('locked'), { code: 'codex_pdf_password_required' });
  } });
  assert.equal(message.mediaAnalysis.status, 'UNAVAILABLE');
  assert.equal(message.mediaAnalysis.confidence, 0);
  assert.equal(message.mediaAnalysis.hasStrongEvidence, false);
});
