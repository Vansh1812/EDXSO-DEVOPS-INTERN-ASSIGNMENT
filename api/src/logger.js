const { AsyncLocalStorage } = require('async_hooks');
const pino = require('pino');

const logContext = new AsyncLocalStorage();

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  base: { service: 'api' },
  timestamp: pino.stdTimeFunctions.isoTime,
  mixin() {
    const store = logContext.getStore();
    return {
      request_id: store ? store.request_id : null,
      job_id: store ? store.job_id : null,
    };
  },
});

function setJobIdInContext(jobId) {
  const store = logContext.getStore();
  if (store) {
    store.job_id = jobId;
  }
}

module.exports = { logger, logContext, setJobIdInContext };
