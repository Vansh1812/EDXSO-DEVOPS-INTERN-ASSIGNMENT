const client = require('prom-client');
const { pool } = require('./db');
const { videoQueue, redisConnection } = require('./queue');
const { logger } = require('./logger');

const register = new client.Registry();
client.collectDefaultMetrics({ register });

const httpRequestsTotal = new client.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
});

const httpRequestDurationSeconds = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [register],
});

const jobsCreatedTotal = new client.Counter({
  name: 'jobs_created_total',
  help: 'Total number of video generation jobs created',
  registers: [register],
});

const jobsFailedTotal = new client.Counter({
  name: 'jobs_failed_total',
  help: 'Total number of permanently failed video generation jobs',
  registers: [register],
});

const bullmqQueueWaiting = new client.Gauge({
  name: 'bullmq_queue_waiting',
  help: 'Number of waiting jobs in the BullMQ video-generation queue',
  registers: [register],
});

const bullmqQueueActive = new client.Gauge({
  name: 'bullmq_queue_active',
  help: 'Number of active jobs in the BullMQ video-generation queue',
  registers: [register],
});

const bullmqQueueFailed = new client.Gauge({
  name: 'bullmq_queue_failed',
  help: 'Number of failed jobs in the BullMQ video-generation queue',
  registers: [register],
});

const workerUp = new client.Gauge({
  name: 'worker_up',
  help: 'Whether the worker heartbeat is active (1 = up, 0 = down)',
  registers: [register],
});

let lastSyncedFailedCount = 0;

async function refreshDynamicMetrics() {
  try {
    const [counts, heartbeat, failedRes] = await Promise.all([
      videoQueue.getJobCounts('waiting', 'active', 'failed'),
      redisConnection.get('worker:heartbeat'),
      pool.query("SELECT COUNT(*)::int AS cnt FROM jobs WHERE status = 'failed'"),
    ]);

    bullmqQueueWaiting.set(counts.waiting || 0);
    bullmqQueueActive.set(counts.active || 0);
    bullmqQueueFailed.set(counts.failed || 0);
    workerUp.set(heartbeat ? 1 : 0);

    const currentFailed = failedRes.rows[0]?.cnt || 0;
    if (currentFailed > lastSyncedFailedCount) {
      jobsFailedTotal.inc(currentFailed - lastSyncedFailedCount);
      lastSyncedFailedCount = currentFailed;
    }
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to refresh Prometheus dynamic metrics');
  }
}

module.exports = {
  register,
  httpRequestsTotal,
  httpRequestDurationSeconds,
  jobsCreatedTotal,
  jobsFailedTotal,
  refreshDynamicMetrics,
};
