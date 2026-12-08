import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { config } from './config/env';
import { logger } from './config/logger';
import { connectDatabase, disconnectDatabase } from './config/database';
import { closeReadOnlyPool } from './config/readonly-database';
import { errorHandler, notFoundHandler } from './middleware/error.middleware';
import { getTelegramBotService } from './modules/telegram/telegram.service';

// Route imports
import authRoutes from './modules/auth/auth.routes';
import employeeRoutes from './modules/employees/employee.routes';
import attendanceRoutes from './modules/attendance/attendance.routes';
import adminReviewRoutes from './modules/admin-review/admin-review.routes';
import reportsRoutes from './modules/reports/reports.routes';
import { AttendanceCalculationService } from './modules/attendance/attendance-calculation.service';
import { toDateOnly, toISODateString } from './utils/date.utils';

const app = express();

// Trust reverse proxy headers (Render, Railway, Nginx, Cloudflare) for accurate rate-limiting
app.set('trust proxy', 1);

// ── Security middlewares ───────────────────────────────────────────────────
app.use(helmet());
app.use(
  cors({
    origin: config.cors.origin.includes(',')
      ? config.cors.origin.split(',').map((o) => o.trim())
      : config.cors.origin,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

// ── Rate limiting ──────────────────────────────────────────────────────────
const limiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
});
app.use(config.apiPrefix, limiter);

// ── Body parsing ───────────────────────────────────────────────────────────
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Health check ───────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), env: config.nodeEnv });
});

// ── Telegram webhook (if configured) ──────────────────────────────────────
if (config.telegram.webhookUrl) {
  const webhookPath = '/webhook/telegram';
  const botService = getTelegramBotService();
  // Do NOT pass webhookPath to app.use(): Express strips the mount path from req.url,
  // which causes Telegraf's webhookCallback(webhookPath) filter to mismatch and 404.
  app.use(botService.getWebhookCallback(webhookPath));
  logger.info(`Telegram webhook registered at ${webhookPath}`);
}

// ── API routes ─────────────────────────────────────────────────────────────
const api = config.apiPrefix;
app.use(`${api}/auth`, authRoutes);
app.use(`${api}/employees`, employeeRoutes);
app.use(`${api}/attendance`, attendanceRoutes);
app.use(`${api}/admin-review`, adminReviewRoutes);
app.use(`${api}/reports`, reportsRoutes);

// ── 404 & Error handlers ───────────────────────────────────────────────────
app.use(notFoundHandler);
app.use(errorHandler);

// ── Bootstrap ─────────────────────────────────────────────────────────────
async function bootstrap(): Promise<void> {
  await connectDatabase();

  const server = app.listen(config.port, () => {
    logger.info(`🚀 Server running on http://localhost:${config.port}${config.apiPrefix}`);
    logger.info(`📊 Environment: ${config.nodeEnv}`);
  });

  const botService = getTelegramBotService();
  const calculator = new AttendanceCalculationService();
  let maintenanceRunning = false;
  let lastFinalizedDate = '';
  const runAttendanceMaintenance = async () => {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    try {
      const today = toDateOnly(new Date());
      await calculator.ensureDailyRecords(today);
      const yesterday = new Date(today);
      yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      const yesterdayKey = toISODateString(yesterday);
      if (lastFinalizedDate !== yesterdayKey) {
        await calculator.recalculateRange(yesterday, yesterday);
        await calculator.finalizeAbsences(yesterday);
        lastFinalizedDate = yesterdayKey;
      }

      // Check scheduled attendance alerts (late reminders, missing punch-out alerts)
      await botService.getAlertsService().runAlertChecks();
    } catch (error) {
      logger.error('Attendance maintenance failed:', error);
    } finally {
      maintenanceRunning = false;
    }
  };
  void runAttendanceMaintenance();
  const maintenanceTimer = setInterval(() => void runAttendanceMaintenance(), 5 * 60 * 1000);

  // Start Telegram bot (polling in dev, webhook in prod)
  await botService.start();

  // ── Graceful shutdown ────────────────────────────────────────────────────
  const shutdown = async (signal: string) => {
    logger.info(`${signal} received, shutting down gracefully...`);
    clearInterval(maintenanceTimer);
    await botService.stop();
    server.close(async () => {
      await closeReadOnlyPool();
      await disconnectDatabase();
      logger.info('Server closed');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  logger.error('Failed to start server:', err);
  process.exit(1);
});

export default app;
