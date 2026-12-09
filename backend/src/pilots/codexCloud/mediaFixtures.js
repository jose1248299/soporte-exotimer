const { createCanvas } = require('@napi-rs/canvas');
const { PDFDocument } = require('pdf-lib');

function card(lines) {
  const canvas = createCanvas(1200, 600), ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 1200, 600);
  ctx.fillStyle = '#111111'; ctx.font = '36px sans-serif';
  lines.forEach((line, i) => ctx.fillText(line, 40, 70 + i * 65));
  return canvas.toBuffer('image/png');
}
async function fixtures() {
  const image = card(['EVIDENCIA DE PRUEBA - NO ES UN ATLETA REAL', 'Dorsal: 82', 'Hora de META: 09:08:46.200', 'Duracion GPS: 00:49:56.200']);
  const pdf = await PDFDocument.create();
  for (const lines of [
    ['BASES DEMO - NO PUBLICAR', 'Carrera Nube 2027', 'Fecha: 15 de mayo de 2027', 'Distancia: 10 km', 'Categoria: Open mujer'],
    ['INSCRIPCIONES', 'Individual: S/ 170.00', 'Duplas: S/ 340.00', 'Cierre: 21 de abril de 2027', 'Codigo visual de control: AZUL-731'],
  ]) {
    const png = await pdf.embedPng(card(lines));
    pdf.addPage([1200, 600]).drawImage(png, { x: 0, y: 0, width: 1200, height: 600 });
  }
  return { image, pdf: Buffer.from(await pdf.save()) };
}
module.exports = { fixtures, card };
