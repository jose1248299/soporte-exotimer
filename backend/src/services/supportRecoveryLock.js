const prisma = require('../lib/prisma');

async function withRecoveryLock(input, work, db = prisma) {
  const competitionId = Number(input.competitionId);
  if (!Number.isSafeInteger(competitionId) || competitionId <= 0 || competitionId > 2147483647) {
    throw new Error('Competencia no valida para recuperar resultados.');
  }
  // All recovery workers share this transaction-scoped lock, including different conversations.
  // It serializes only the two recovery handlers, not external administrative edits.
  return db.$transaction(async tx => {
    const [lock] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(728190, ${competitionId}::integer) AS locked`;
    if (!lock?.locked) throw Object.assign(new Error('Hay otra recuperacion activa; se volvera a comprobar.'), { code: 'RECOVERY_BUSY' });
    return work(tx);
  }, { maxWait: 3000, timeout: 180000 });
}
module.exports = { withRecoveryLock };
