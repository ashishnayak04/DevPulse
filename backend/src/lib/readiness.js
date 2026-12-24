const { existsSync } = require('node:fs');
const { join } = require('node:path');

function createReadinessCheck({ prisma, redis, clientBuildPath, requireClient, timeoutMs = 1500 }) {
  let currentDatabaseCheck;
  return async function isReady() {
    if (redis.status !== 'ready' || (requireClient && !existsSync(join(clientBuildPath, 'index.html')))) {
      return false;
    }
    if (!currentDatabaseCheck) {
      currentDatabaseCheck = Promise.resolve()
        .then(() => prisma.$queryRaw`SELECT 1`)
        .then(() => true, () => false)
        .finally(() => { currentDatabaseCheck = undefined; });
    }
    let timer;
    try {
      const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, false); });
      return (await Promise.race([currentDatabaseCheck, timeout])) && redis.status === 'ready';
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { createReadinessCheck };
