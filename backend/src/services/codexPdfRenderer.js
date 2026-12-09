const fs = require('node:fs/promises');
const path = require('node:path');

async function render(input) {
  const { createCanvas, DOMMatrix, ImageData, Path2D } = require('@napi-rs/canvas');
  Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = pdfjs.getDocument({ data: new Uint8Array(Buffer.from(input.data, 'base64')), isEvalSupported: false,
    standardFontDataUrl: path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts').replace(/\\/g, '/') + '/',
    useSystemFonts: true, disableFontFace: true, maxImageSize: 16000000, verbosity: 0 });
  const doc = await loading.promise;
  try {
    if (doc.numPages > 24) throw Object.assign(Error('PDF exceeds 24 pages'), { code: 'codex_pdf_page_limit' });
    const files = [], text = [];
    let bytes = 0;
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number), original = page.getViewport({ scale: 1 });
      const scale = Math.min(2, 1800 / Math.max(original.width, original.height));
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const image = canvas.toBuffer('image/png');
      bytes += image.length;
      if (bytes > 32 * 1024 * 1024) throw Object.assign(Error('Rendered PDF too large'), { code: 'codex_pdf_render_limit' });
      const file = path.join(input.directory, `page-${number}.png`);
      await fs.writeFile(file, image, { mode: 0o600 });
      files.push(file);
      const content = await page.getTextContent();
      text.push({ page: number, text: content.items.map(item => item.str || '').join(' ').slice(0, 6000) });
      canvas.width = 1; canvas.height = 1; page.cleanup();
    }
    return { files, pages: doc.numPages, text };
  } finally { await doc.destroy(); }
}
async function main() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 30 * 1024 * 1024) throw Error('Input too large');
  }
  return render(JSON.parse(input));
}
main().then(result => process.stdout.write(JSON.stringify({ result }))).catch(error => {
  process.stdout.write(JSON.stringify({ error: error.code || (error.name === 'PasswordException' ? 'codex_pdf_password_required' : 'codex_pdf_invalid') }));
});
