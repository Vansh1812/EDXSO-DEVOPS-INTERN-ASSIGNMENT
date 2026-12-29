const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const { logger, logContext, setJobIdInContext } = require('./logger');
const { pool } = require('./db');
const { videoQueue, redisConnection } = require('./queue');
const { authenticate, getJwtSecret } = require('./middleware/auth');
const {
  register,
  httpRequestsTotal,
  httpRequestDurationSeconds,
  jobsCreatedTotal,
  refreshDynamicMetrics,
} = require('./metrics');

const JOB_COST_CREDITS = 10;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Fail fast if JWT_SECRET is not configured
getJwtSecret();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

// Request tracing middleware (ensures request_id and job_id on every pino log line)
app.use((req, res, next) => {
  const requestId = req.get('X-Request-Id') || crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  logContext.run({ request_id: requestId, job_id: null }, () => {
    const startNs = process.hrtime.bigint();
    const start = Date.now();
    res.on('finish', () => {
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      const route = req.route ? req.route.path : req.path;
      const labels = {
        method: req.method,
        route,
        status_code: String(res.statusCode),
      };
      if (route !== '/metrics') {
        httpRequestsTotal.inc(labels);
        httpRequestDurationSeconds.observe(labels, durationSec);
      }

      logger.info(
        {
          method: req.method,
          path: req.originalUrl,
          status_code: res.statusCode,
          duration_ms: Date.now() - start,
        },
        'HTTP request completed'
      );
    });
    next();
  });
});

// Health check endpoint
app.get('/health', async (req, res) => {
  const checks = { postgres: 'down', redis: 'down' };
  try {
    await pool.query('SELECT 1');
    checks.postgres = 'up';
  } catch (err) {
    logger.error({ err: err.message }, 'Postgres health check failed');
  }

  try {
    const pong = await redisConnection.ping();
    if (pong === 'PONG') {
      checks.redis = 'up';
    }
  } catch (err) {
    logger.error({ err: err.message }, 'Redis health check failed');
  }

  const healthy = checks.postgres === 'up' && checks.redis === 'up';
  return res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    ...checks,
  });
});

// Prometheus metrics endpoint
app.get('/metrics', async (req, res) => {
  await refreshDynamicMetrics();
  res.setHeader('Content-Type', register.contentType);
  res.end(await register.metrics());
});

// POST /api/auth/login
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const result = await pool.query(
      'SELECT id, email, password_hash, role, available_credits, reserved_credits FROM users WHERE LOWER(email) = LOWER($1)',
      [email.trim()]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const user = result.rows[0];
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { sub: user.id, email: user.email, role: user.role },
      getJwtSecret(),
      { expiresIn: process.env.JWT_EXPIRES_IN || '1h' }
    );

    logger.info({ user_id: user.id, role: user.role }, 'User logged in');
    return res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        available_credits: user.available_credits,
        reserved_credits: user.reserved_credits,
      },
    });
  } catch (err) {
    logger.error({ err: err.message }, 'Login failed');
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/generate
app.post('/api/generate', authenticate, async (req, res) => {
  const idempotencyKey = (req.get('Idempotency-Key') || '').trim();
  if (!idempotencyKey) {
    return res.status(400).json({ error: 'Idempotency-Key header is required' });
  }
  if (idempotencyKey.length > 128) {
    return res.status(400).json({ error: 'Idempotency-Key header must be <= 128 characters' });
  }

  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt) {
    return res.status(400).json({ error: 'Prompt is required' });
  }
  if (prompt.length > 1000) {
    return res.status(400).json({ error: 'Prompt must be <= 1000 characters' });
  }

  const userId = req.user.id;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Fast path: check if idempotency key already exists for this user
    const existingRes = await client.query(
      'SELECT id, status FROM jobs WHERE user_id = $1 AND idempotency_key = $2',
      [userId, idempotencyKey]
    );
    if (existingRes.rows.length > 0) {
      await client.query('COMMIT');
      const existing = existingRes.rows[0];
      setJobIdInContext(existing.id);
      logger.info({ user_id: userId, idempotency_key: idempotencyKey }, 'Idempotent replay: returning existing job');
      return res.status(202).json({ job_id: existing.id, status: existing.status });
    }

    // Lock user row to prevent concurrent credit overdraft
    const userRes = await client.query(
      'SELECT available_credits FROM users WHERE id = $1 FOR UPDATE',
      [userId]
    );
    if (userRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'User not found' });
    }

    const availableCredits = userRes.rows[0].available_credits;
    if (availableCredits < JOB_COST_CREDITS) {
      await client.query('ROLLBACK');
      logger.warn({ user_id: userId, available_credits: availableCredits }, 'Insufficient credits');
      return res.status(402).json({ error: 'Insufficient credits' });
    }

    await client.query(
      'UPDATE users SET available_credits = available_credits - $1, reserved_credits = reserved_credits + $1 WHERE id = $2',
      [JOB_COST_CREDITS, userId]
    );

    const jobRes = await client.query(
      `INSERT INTO jobs (user_id, idempotency_key, status, prompt)
       VALUES ($1, $2, 'queued', $3)
       RETURNING id, status`,
      [userId, idempotencyKey, prompt]
    );
    const job = jobRes.rows[0];
    setJobIdInContext(job.id);

    await client.query(
      `INSERT INTO credit_ledger (user_id, job_id, type, amount)
       VALUES ($1, $2, 'RESERVE', $3)`,
      [userId, job.id, JOB_COST_CREDITS]
    );

    await client.query('COMMIT');

    // Enqueue job in BullMQ after DB commit
    await videoQueue.add(
      'generate-video',
      {
        job_id: job.id,
        user_id: userId,
        prompt,
        request_id: req.requestId,
      },
      {
        jobId: job.id,
      }
    );

    jobsCreatedTotal.inc();
    logger.info({ user_id: userId }, 'Reserved credits and enqueued video generation job');
    return res.status(202).json({ job_id: job.id, status: job.status });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});

    // Handle concurrent duplicate idempotency_key race condition
    if (err.code === '23505') {
      const retryRes = await pool.query(
        'SELECT id, status FROM jobs WHERE user_id = $1 AND idempotency_key = $2',
        [userId, idempotencyKey]
      );
      if (retryRes.rows.length > 0) {
        const existing = retryRes.rows[0];
        setJobIdInContext(existing.id);
        logger.info({ user_id: userId }, 'Concurrent idempotent replay: returning existing job');
        return res.status(202).json({ job_id: existing.id, status: existing.status });
      }
    }

    logger.error({ err: err.message, user_id: userId }, 'Failed to create generation job');
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// GET /api/jobs/:id
app.get('/api/jobs/:id', authenticate, async (req, res) => {
  const jobId = req.params.id;
  if (!UUID_REGEX.test(jobId)) {
    return res.status(404).json({ error: 'Job not found' });
  }

  setJobIdInContext(jobId);

  try {
    const result = await pool.query(
      `SELECT id, user_id, status, prompt, result_url, error_message, attempts, created_at, updated_at
       FROM jobs
       WHERE id = $1`,
      [jobId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const job = result.rows[0];
    if (job.user_id !== req.user.id && req.user.role !== 'admin') {
      logger.warn({ user_id: req.user.id, owner_id: job.user_id }, 'Cross-user job access denied');
      return res.status(403).json({ error: 'Forbidden' });
    }

    return res.json({
      job_id: job.id,
      status: job.status,
      prompt: job.prompt,
      attempts: job.attempts,
      result_url: job.result_url,
      error_message: job.error_message,
      created_at: job.created_at,
      updated_at: job.updated_at,
    });
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to fetch job');
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/jobs (recent jobs for current user)
app.get('/api/jobs', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id AS job_id, status, prompt, attempts, result_url, error_message, created_at, updated_at
       FROM jobs
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [req.user.id]
    );
    return res.json({ jobs: result.rows });
  } catch (err) {
    logger.error({ err: err.message, user_id: req.user.id }, 'Failed to list jobs');
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/credits
app.get('/api/credits', authenticate, async (req, res) => {
  try {
    const userRes = await pool.query(
      'SELECT available_credits, reserved_credits FROM users WHERE id = $1',
      [req.user.id]
    );
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const ledgerRes = await pool.query(
      `SELECT id, job_id, type, amount, created_at
       FROM credit_ledger
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [req.user.id]
    );

    return res.json({
      available_credits: userRes.rows[0].available_credits,
      reserved_credits: userRes.rows[0].reserved_credits,
      ledger: ledgerRes.rows,
    });
  } catch (err) {
    logger.error({ err: err.message, user_id: req.user.id }, 'Failed to fetch credits');
    return res.status(500).json({ error: 'Internal server error' });
  }
});

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, () => {
  logger.info({ port }, 'API server listening');
});

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down API server');
  server.close(async () => {
    await videoQueue.close().catch(() => {});
    await redisConnection.quit().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
