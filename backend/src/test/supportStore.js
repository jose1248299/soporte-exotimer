const assert = require('node:assert/strict');

// Minimal in-memory Prisma delegates for processor acceptance tests, never imported by production.
function createSupportStore() {
  const tables = Object.fromEntries(['conversation', 'message', 'supportCase', 'supportAction',
    'timerContact', 'supportPolicy', 'whatsappDelivery', 'conversationReplyJob'].map(name => [name, []]));
  const clone = value => value == null ? value : structuredClone(value);
  function matches(row, where = {}) {
    return Object.entries(where).every(([key, value]) => {
      if (key === 'OR') return value.some(part => matches(row, part));
      if (key === 'AND') return value.every(part => matches(row, part));
      if (key === 'userType_actionName') return matches(row, value);
      const actual = row[key];
      if (value === null) return actual == null;
      if (typeof value !== 'object' || value instanceof Date) return actual === value;
      if (value.path) return value.path.reduce((v, k) => v?.[k], actual) === value.equals;
      return Object.entries(value).every(([operator, expected]) => {
        if (operator === 'in') return expected.includes(actual);
        if (operator === 'gte') return actual >= expected;
        if (operator === 'lte') return actual <= expected;
        if (operator === 'gt') return actual > expected;
        if (operator === 'lt') return actual < expected;
        if (operator === 'equals') return actual === expected;
        if (operator === 'not') return actual !== expected;
        assert.fail(`Unsupported test filter ${operator}`);
      });
    });
  }
  function patch(row, data) {
    for (const [key, value] of Object.entries(data)) row[key] = value?.increment != null
      ? (row[key] || 0) + value.increment : clone(value);
    return clone(row);
  }
  const db = {};
  for (const [name, rows] of Object.entries(tables)) {
    const find = ({ where, orderBy, take } = {}) => {
      let found = rows.filter(row => matches(row, where));
      for (const order of (Array.isArray(orderBy) ? [...orderBy].reverse() : [orderBy]).filter(Boolean)) {
        const [key, direction] = Object.entries(order)[0];
        found.sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (direction === 'desc' ? -1 : 1));
      }
      return take == null ? found : found.slice(0, take);
    };
    db[name] = {
      findMany: async args => clone(find(args)),
      findFirst: async args => clone(find(args)[0] || null),
      findUnique: async args => {
        const row = clone(find(args)[0] || null);
        if (row && args.include?.conversation) row.conversation = clone(tables.conversation.find(c => c.id === row.conversationId));
        return row;
      },
      create: async ({ data }) => {
        const row = { id: Math.max(0, ...rows.map(x => x.id || 0)) + 1, createdAt: new Date(),
          sendAttempts: 0, status: 'PROPOSED', nextSendAt: null, aiMetadata: null, ...clone(data) };
        rows.push(row); return clone(row);
      },
      update: async ({ where, data }) => { const row = find({ where })[0]; assert.ok(row, `${name} row missing`); return patch(row, data); },
      updateMany: async ({ where, data }) => { const found = find({ where }); found.forEach(row => patch(row, data)); return { count: found.length }; },
      deleteMany: async ({ where }) => { const found = find({ where }); found.forEach(row => rows.splice(rows.indexOf(row), 1)); return { count: found.length }; },
      upsert: async ({ where, create, update }) => find({ where })[0]
        ? db[name].update({ where, data: update }) : db[name].create({ data: create }),
    };
  }
  db.$transaction = async work => typeof work === 'function' ? work(db) : Promise.all(work);
  db.$executeRaw = async () => 1;
  db.$queryRaw = async () => [{ locked: true }];
  return { db, tables, reset: () => Object.values(tables).forEach(rows => rows.splice(0)) };
}
module.exports = { createSupportStore };
