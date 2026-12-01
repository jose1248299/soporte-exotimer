function asksForDuplicatePayment(text) {
  const normalized = String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return normalized.split(/[.!?\n;]+|\bpero\b|\bsin embargo\b/).some(clause => {
    if (!/pagar nuevamente|volver a pagar|pague nuevamente/.test(clause)) return false;
    return !/\bno (?:necesitas?|debes?|tienes? que|hace falta|es necesario)\b/.test(clause);
  });
}
module.exports = { asksForDuplicatePayment };
