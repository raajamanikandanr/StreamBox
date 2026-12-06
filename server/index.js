import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { testConnection } from './db.js';
import { seedDatabase } from './seed.js';
import { getSmsConfig } from './services/smsService.js';

import moviesRouter from './routes/movies.js';
import authRouter from './routes/auth.js';
import plansRouter from './routes/plans.js';
import progressRouter from './routes/progress.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Middlewares
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());

// Request logger for real-time visibility
app.use((req, res, next) => {
  console.log(`[API ${req.method}] ${req.url}`);
  next();
});

// Routes
app.use('/api/movies', moviesRouter);
app.use('/api/admin/movies', moviesRouter);
app.use('/api/auth', authRouter);
app.use('/api/plans', plansRouter);
app.use('/api/subscriptions', plansRouter);
app.use('/api/progress', progressRouter);

// Health check & DB/SMS status
app.get('/api/health', async (req, res) => {
  const dbConnected = await testConnection();
  const smsConfig = getSmsConfig();
  res.json({
    status: 'ok',
    database: dbConnected ? 'connected' : 'disconnected',
    sms: {
      provider: smsConfig.provider,
      route: smsConfig.route,
      status: smsConfig.mode
    },
    timestamp: new Date().toISOString()
  });
});

// Serve built Vite frontend in production when dist/index.html exists
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, '../dist');
const distIndexPath = path.join(distDir, 'index.html');

if (fs.existsSync(distIndexPath)) {
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) {
      return next();
    }
    res.sendFile(distIndexPath);
  });
}

// Start server and initialize database
app.listen(PORT, '0.0.0.0', async () => {
  const smsConfig = getSmsConfig();
  console.log(`[StreamBox Server] Backend running at http://0.0.0.0:${PORT} (Local & Network)`);
  console.log(
    `[StreamBox SMS] Provider=${smsConfig.provider} Route=${smsConfig.route} Mode=${smsConfig.mode} Auth=${smsConfig.authType}`
  );
  console.log('[StreamBox Server] Connecting to PostgreSQL database...');
  await seedDatabase();
});
