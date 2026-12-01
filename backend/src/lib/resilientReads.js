const READS = new Set(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy']);
const TRANSIENT = new Set(['P1001', 'P1002', 'P1017', 'P2024']);

async function retryRead({ operation, args, query }, { wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await query(args); }
    catch (error) {
      // Never retry mutations, raw SQL, authorization errors or aborted transactions.
      if (!READS.has(operation) || !TRANSIENT.has(error.code || error.errorCode) || attempt >= 2) throw error;
      await wait(500 * 2 ** attempt);
    }
  }
}

const readRetryExtension = { name: 'bounded-read-retries', query: { $allModels: { $allOperations: retryRead } } };
module.exports = { retryRead, readRetryExtension };
