// Offline persistence double: no Prisma import, network or operational credentials.
function memoryStore() {
  const sessions = new Map(), turns = new Map(), messages = [];
  const copy = value => value == null ? value : structuredClone(value);
  function matches(row, where) {
    return row && Object.entries(where).every(([key, value]) => {
      if (key === 'OR') return value.some(v => matches(row, v));
      if (value && typeof value === 'object' && !(value instanceof Date)) {
        return Object.entries(value).every(([op, n]) => op === 'lt' ? row[key] < n : op === 'lte' ? row[key] <= n : op === 'gt' ? row[key] > n : false);
      }
      return row[key] === value;
    });
  }
  const turnKey = key => JSON.stringify([key.conversationId, key.messageId, key.stage]);
  const db = {
    codexConversationSession: {
      async upsert({ where, create }) {
        if (!sessions.has(where.conversationId)) sessions.set(where.conversationId, { sessionId: null, leaseOwner: null, leaseUntil: null, blockedReason: null, lastMessageId: 0, ...copy(create) });
        return copy(sessions.get(where.conversationId));
      },
      async updateMany({ where, data }) {
        const row = sessions.get(where.conversationId);
        if (!matches(row, where)) return { count: 0 };
        Object.assign(row, copy(data)); return { count: 1 };
      },
      async findUnique({ where }) { return copy(sessions.get(where.conversationId)); },
    },
    codexConversationTurn: {
      async findUnique({ where }) { return copy(turns.get(turnKey(where.conversationId_messageId_stage))); },
      async create({ data }) {
        const key = turnKey(data); if (turns.has(key)) throw Error('duplicate stage');
        turns.set(key, { status: 'RUNNING', ...copy(data) }); return copy(turns.get(key));
      },
      async update({ where, data }) { const row = turns.get(turnKey(where.conversationId_messageId_stage)); Object.assign(row, copy(data)); return copy(row); },
    },
    message: { async findMany({ where, take }) { return messages.filter(x => matches(x, where)).sort((a,b)=>b.id-a.id).slice(0,take).map(copy); } },
  };
  return { db, sessions, turns, messages };
}
module.exports = { memoryStore };
