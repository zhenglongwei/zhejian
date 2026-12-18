const { RealFlow } = require('./driver.cjs');

(async () => {
  const flow = await RealFlow.connect();
  try {
    const accounts = await flow.mp.testAccounts();
    console.log('TEST_ACCOUNTS', JSON.stringify(accounts, null, 2));
    await flow.saveReport({ status: 'test-accounts-read', accounts });
  } finally {
    flow.disconnect();
  }
})().catch((error) => {
  console.error('TEST_ACCOUNTS_FAILED', error && error.stack || error);
  process.exitCode = 1;
});
