const express = require("express");
const cors = require("cors");
const config = require("./config");
const webhookRouter = require("./routes/webhook");
const conversationsRouter = require("./routes/conversations");
const timersRouter = require("./routes/timers");
const photographersRouter = require("./routes/photographers");
const organizersRouter = require("./routes/organizers");
const actionsRouter = require("./routes/actions");
const settingsRouter = require("./routes/settings");
const notificationsRouter = require("./routes/notifications");
const exotimerSupportRouter = require("./routes/exotimerSupport");
const { requireExotimerApiKey, requireFirebaseAuth } = require("./middleware/auth");

const app = express();

if (config.env === "production" && !process.env.DATABASE_URL?.trim()) {
  throw new Error("DATABASE_URL es obligatorio en produccion.");
}

const prisma = require("./lib/prisma");

app.use(cors());
// The bounded workbook endpoint parses its own body, before the smaller chat limit.
app.use("/api/exotimer/start-list", require("./routes/startListImports"));
app.use(express.json({ limit: "2mb", verify: (req, _res, buffer) => { req.rawBody = buffer; } }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "soporte-exotimer",
    supportEngine: require('./services/supportAgentsApi').enabled() ? require('./services/supportAgentsApi').provider() : 'legacy',
    ...(process.env.SUPPORT_REASONING_ENGINE === 'codex_cloud' ? {
      rollout: process.env.SUPPORT_CODEX_CANARY_PHONE ? 'canary' : 'all',
      conversationMode: require('./services/codexConversation').enabled() ? 'persistent' : 'stateless',
      mediaEngine: 'codex_cloud',
      videoFinishFlow: 'investigate_verify_close',
      claimClosureFlow: 'pending_requests_guard',
    } : {}) });
});

app.get("/health/db", async (_req, res) => {
  if (!process.env.DATABASE_URL?.trim()) {
    return res.status(503).json({ ok: false, database: "missing" });
  }

  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true, database: "connected" });
  } catch (error) {
    res.status(503).json({ ok: false, database: "unavailable" });
  }
});

app.use("/api/webhook", webhookRouter);
app.use("/api/conversations", requireFirebaseAuth, conversationsRouter);
app.use("/api/timers", requireFirebaseAuth, timersRouter);
app.use("/api/photographers", requireFirebaseAuth, photographersRouter);
app.use("/api/organizers", requireFirebaseAuth, organizersRouter);
app.use("/api/actions", requireFirebaseAuth, actionsRouter);
app.use("/api/settings", requireFirebaseAuth, settingsRouter);
app.use("/api/notifications", requireFirebaseAuth, notificationsRouter);
app.use("/api/exotimer", requireExotimerApiKey, exotimerSupportRouter);

app.use((err, _req, res, _next) => {
  console.error("Unhandled error:", err);
  res.status(500).json({ error: "Error interno" });
});

async function start() {
  if (require('./services/supportCodexCloud').enabled()) {
    const probe = await require('./services/supportCodexCloud').runAgent({ instructions: 'Connectivity check. Return READY.', input: 'READY', timeoutMs: 90000 });
    if (probe.text.trim() !== 'READY') throw Object.assign(Error('Cloud probe failed'), { code: 'codex_probe_failed' });
  }
  app.listen(config.port, () => {
  console.log(`Soporte Exotimer escuchando en puerto ${config.port}`);
  console.log('Motor de soporte activo:', require('./services/supportAgentsApi').enabled() ? require('./services/supportAgentsApi').provider() : 'legacy');
  if (process.env.DATABASE_URL?.trim() && process.env.SUPPORT_REPLY_WORKER_ENABLED !== 'false') require("./services/replyJobs").startReplyWorker();
  if (process.env.DATABASE_URL?.trim()) require("./services/slackCorrections").startSlackCorrectionWorker();
  });
}
start().catch(error => {
  console.error('Support startup failed:', require('./services/supportAgentsApi').safeError(error));
  prisma.$disconnect().finally(() => { process.exitCode = 1; });
});
