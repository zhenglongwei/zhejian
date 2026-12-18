const { RealFlow } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    const result = await flow.mp.evaluate(() => {
      const auth = require('services/auth.js');
      return auth.restoreSession({ forceRefresh: true }).then((session) => ({
        store: session && session.store,
        user: session && session.user
      }));
    });
    console.log('SESSION_REFRESHED', JSON.stringify(result, null, 2));
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
