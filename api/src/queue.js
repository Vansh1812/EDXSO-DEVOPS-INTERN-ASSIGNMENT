const { Queue } = require('bullmq');
const IORedis = require('ioredis');
const { logger } = require('./logger');

const redisConnection = new IORedis(process.env.REDIS_URL || 'redis://redis:6379', {
  maxRetriesPerRequest: null,
});

redisConnection.on('error', (err) => {
  logger.error({ err: err.message }, 'Redis connection error');
});

const QUEUE_NAME = 'video-generation';

const videoQueue = new Queue(QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
    removeOnComplete: 100,
    removeOnFail: 100,
  },
});

module.exports = { videoQueue, redisConnection, QUEUE_NAME };
