const { Worker } = require('bullmq');
const IORedis = require('ioredis');
const { Pool } = require('pg');
const { logger, logContext } = require('./logger');

const QUEUE_NAME = 'video-generation';
const JOB_COST_CREDITS = 10;
const RECONCILE_INTERVAL_MS = 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 5 * 1000;
const HEARTBEAT_TTL_SECONDS = 20;
const HEARTBEAT_KEY = 'worker:heartbeat';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  logger.error({ err: err.message }, 'Unexpected PostgreSQL pool error');
});

const redisConnection = new IORedis(process.env.REDIS_URL || 'redis://redis:6379', {
  maxRetriesPerRequest: null,
});

redisConnection.on('error', (err) => {
  logger.error({ err: err.message }, 'Redis connection error');
});

function getSimulatedSleepMs() {
  const configured = process.env.SIMULATED_SLEEP_MS;
  if (configured !== undefined && configured !== '') {
    const parsed = Number(configured);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  // Default: random between 30000ms and 90000ms
  return 30000 + Math.floor(Math.random() * 60001);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function markJobProcessing(jobId, attemptNumber) {
  const res = await pool.query(
    `UPDATE jobs
     SET status = 'processing', attempts = $1, updated_at = NOW()
     WHERE id = $2 AND status IN ('queued', 'processing')
     RETURNING id`,
    [attemptNumber, jobId]
  );
  return res.rows.length > 0;
}

async function commitJobSuccess(jobId, resultUrl) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const jobRes = await client.query(
      'SELECT user_id, status FROM jobs WHERE id = $1 FOR UPDATE',
      [jobId]
    );
    if (jobRes.rows.length === 0) {
      await client.query('ROLLBACK');
      logger.warn('Job not found during commit');
      return;
    }

    const job = jobRes.rows[0];
    if (job.status === 'completed' || job.status === 'failed') {
      await client.query('ROLLBACK');
      logger.warn({ status: job.status }, 'Job already finalized; skipping commit');
      return;
    }

    await client.query(
      `UPDATE jobs
       SET status = 'completed', result_url = $1, error_message = NULL, updated_at = NOW()
       WHERE id = $2`,
      [resultUrl, jobId]
    );

    await client.query(
      'UPDATE users SET reserved_credits = reserved_credits - $1 WHERE id = $2',
      [JOB_COST_CREDITS, job.user_id]
    );

    await client.query(
      `INSERT INTO credit_ledger (user_id, job_id, type, amount)
       VALUES ($1, $2, 'COMMIT', $3)`,
      [job.user_id, jobId, JOB_COST_CREDITS]
    );

    await client.query('COMMIT');
    logger.info({ user_id: job.user_id, result_url: resultUrl }, 'Job completed and credits committed');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function releaseJobOnFailure(jobId, errorMessage) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const jobRes = await client.query(
      'SELECT user_id, status FROM jobs WHERE id = $1 FOR UPDATE',
      [jobId]
    );
    if (jobRes.rows.length === 0) {
      await client.query('ROLLBACK');
      logger.warn('Job not found during failure release');
      return;
    }

    const job = jobRes.rows[0];
    if (job.status === 'completed' || job.status === 'failed') {
      await client.query('ROLLBACK');
      logger.warn({ status: job.status }, 'Job already finalized; skipping release');
      return;
    }

    await client.query(
      `UPDATE jobs
       SET status = 'failed', error_message = $1, updated_at = NOW()
       WHERE id = $2`,
      [errorMessage, jobId]
    );

    await client.query(
      `UPDATE users
       SET reserved_credits = reserved_credits - $1,
           available_credits = available_credits + $1
       WHERE id = $2`,
      [JOB_COST_CREDITS, job.user_id]
    );

    await client.query(
      `INSERT INTO credit_ledger (user_id, job_id, type, amount)
       VALUES ($1, $2, 'RELEASE', $3)`,
      [job.user_id, jobId, JOB_COST_CREDITS]
    );

    await client.query('COMMIT');
    logger.info({ user_id: job.user_id, error_message: errorMessage }, 'Job permanently failed and credits released');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function reconcileStuckJobs() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stuckRes = await client.query(
      `SELECT id, user_id
       FROM jobs
       WHERE status IN ('queued', 'processing')
         AND updated_at < NOW() - INTERVAL '5 minutes'
       FOR UPDATE SKIP LOCKED`
    );

    for (const row of stuckRes.rows) {
      await logContext.run({ request_id: 'reconciler', job_id: row.id }, async () => {
        await client.query(
          `UPDATE jobs
           SET status = 'failed',
               error_message = 'Reconciled: job timed out after 5 minutes',
               updated_at = NOW()
           WHERE id = $1`,
          [row.id]
        );

        await client.query(
          `UPDATE users
           SET reserved_credits = reserved_credits - $1,
               available_credits = available_credits + $1
           WHERE id = $2`,
          [JOB_COST_CREDITS, row.user_id]
        );

        await client.query(
          `INSERT INTO credit_ledger (user_id, job_id, type, amount)
           VALUES ($1, $2, 'RELEASE', $3)`,
          [row.user_id, row.id, JOB_COST_CREDITS]
        );

        logger.warn({ user_id: row.user_id }, 'Reconciled stuck job and released credits');
      });
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logContext.run({ request_id: 'reconciler', job_id: null }, () => {
      logger.error({ err: err.message }, 'Reconciliation loop error');
    });
  } finally {
    client.release();
  }
}

const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const { job_id: jobId, prompt, request_id: requestId } = job.data;
    const attemptNumber = job.attemptsMade + 1;

    return logContext.run({ request_id: requestId || null, job_id: jobId }, async () => {
      logger.info({ attempt: attemptNumber }, 'Processing video generation job');

      const active = await markJobProcessing(jobId, attemptNumber);
      if (!active) {
        logger.warn('Job is no longer in queued/processing state; skipping');
        return;
      }

      const sleepMs = getSimulatedSleepMs();
      logger.info({ sleep_ms: sleepMs }, 'Simulating video generation');
      await sleep(sleepMs);

      if (typeof prompt === 'string' && prompt.includes('FAIL_TEST')) {
        throw new Error('Simulated generation failure triggered by FAIL_TEST');
      }

      const resultUrl = `https://cdn.example.com/videos/${jobId}.mp4`;
      await commitJobSuccess(jobId, resultUrl);
      return { resultUrl };
    });
  },
  {
    connection: redisConnection,
    concurrency: 5,
  }
);

worker.on('failed', async (job, err) => {
  if (!job) return;
  const { job_id: jobId, request_id: requestId } = job.data || {};
  const maxAttempts = job.opts?.attempts || 3;
  const isFinalAttempt = job.attemptsMade >= maxAttempts;

  await logContext.run({ request_id: requestId || null, job_id: jobId || null }, async () => {
    logger.warn(
      { attempt: job.attemptsMade, max_attempts: maxAttempts, is_final: isFinalAttempt, err: err.message },
      'Video generation attempt failed'
    );

    if (isFinalAttempt && jobId) {
      try {
        await releaseJobOnFailure(jobId, err.message);
      } catch (releaseErr) {
        logger.error({ err: releaseErr.message }, 'Failed to release credits after permanent job failure');
      }
    } else if (jobId) {
      await pool
        .query('UPDATE jobs SET error_message = $1, updated_at = NOW() WHERE id = $2', [
          err.message,
          jobId,
        ])
        .catch(() => {});
    }
  });
});

worker.on('error', (err) => {
  logContext.run({ request_id: null, job_id: null }, () => {
    logger.error({ err: err.message }, 'BullMQ worker error');
  });
});

const reconcileTimer = setInterval(reconcileStuckJobs, RECONCILE_INTERVAL_MS);

async function publishHeartbeat() {
  try {
    await redisConnection.set(HEARTBEAT_KEY, String(Date.now()), 'EX', HEARTBEAT_TTL_SECONDS);
  } catch (err) {
    logContext.run({ request_id: 'heartbeat', job_id: null }, () => {
      logger.error({ err: err.message }, 'Failed to publish worker heartbeat');
    });
  }
}

publishHeartbeat();
const heartbeatTimer = setInterval(publishHeartbeat, HEARTBEAT_INTERVAL_MS);

logContext.run({ request_id: 'startup', job_id: null }, () => {
  logger.info('Worker started and listening for video generation jobs');
});

async function shutdown(signal) {
  logContext.run({ request_id: 'shutdown', job_id: null }, () => {
    logger.info({ signal }, 'Shutting down worker');
  });
  clearInterval(reconcileTimer);
  clearInterval(heartbeatTimer);
  await redisConnection.del(HEARTBEAT_KEY).catch(() => {});
  await worker.close().catch(() => {});
  await redisConnection.quit().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
