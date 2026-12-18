const { RealFlow, sleep } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    let s = await flow.waitFor(async () => (await flow.state()).pageData.item ? (await flow.state()).pageData : null, { timeout: 30000 });
    console.log('CASE', JSON.stringify({ title: s.item.title, status: s.item.status, score: s.item.qualityScore, price: s.item.price, evidence: s.item.evidenceGroups.map(g => ({ title: g.title, count: g.photos.length })), cert: s.certificationApproved, published: s.published }, null, 2));
    await flow.screenshot('140-case-draft');
    if (!s.certificationApproved && !s.published) {
      await flow.tapText('去完成认证', { exact: true });
      await flow.waitRoute('pages/certification/index');
      await sleep(1000);
      s = (await flow.state()).pageData;
      console.log('CERT_PAGE', JSON.stringify({ statusText: s.statusText, fields: s.fields.map(f => ({ key: f.key, label: f.label, preview: !!f.previewUrl })), submitting: s.submitting }, null, 2));
      await flow.screenshot('141-certification-required');
    }
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
