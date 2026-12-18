const { RealFlow } = require('./driver.cjs');

(async () => {
  const flow = await RealFlow.connect();
  try {
    const state = await flow.state();
    console.log('CURRENT_STATE', JSON.stringify(state, null, 2));
    const shot = await flow.screenshot('self-check-current');
    console.log('SCREENSHOT', shot);
    await flow.saveReport({ status: 'self-check-ok', state });
  } finally {
    flow.disconnect();
  }
})().catch((error) => {
  console.error('SELF_CHECK_FAILED', error && error.stack || error);
  process.exitCode = 1;
});
