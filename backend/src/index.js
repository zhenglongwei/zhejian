const app = require('./app');
const config = require('./config');
const prisma = require('./lib/prisma');
const storage = require('./services/storage-service');

try {
  const media = storage.validateConfiguration();
  console.log(`[storage] driver=${media.driver}, ossConfigured=${media.ossConfigured}, credentialsConfigured=${media.credentialsConfigured}`);
} catch (error) {
  console.error(`[storage] ${error.message}`);
  if (config.nodeEnv === 'production') process.exit(1);
}

const server = app.listen(config.port, config.host, () => {
  console.log(`zhejian-api listening on http://${config.host}:${config.port}`);
});

async function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
