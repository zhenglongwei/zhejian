const { RealFlow, sleep } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.item ? cur : null;
    }, { timeout: 30000, label: '案例详情' });
    console.log('LOADED', JSON.stringify({
      version: s.item.contentVersion, summarySaveRequired: s.summarySaveRequired,
      primaryText: s.primaryText, nextStep: s.nextStep,
      images: s.imageCandidates.map((i) => ({ source: i.sourcePhotoId, id: i.id, selected: i.selected, copy: i.hasPublicCopy })),
      sections: s.formSections.map((x) => ({ key: x.key, title: x.title, body: x.body.slice(0, 80) }))
    }, null, 2));
    await flow.screenshot('178-case-new-detail');
    await flow.assert(s.summarySaveRequired && s.primaryText === '保存并更新汇总', '旧草稿要求先保存汇总');
    await flow.tapText('保存并更新汇总', { exact: true });
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.item && !cur.summarySaveRequired && !cur.saving ? cur : null;
    }, { timeout: 60000, interval: 1000, label: '保存汇总完成' });
    await flow.assert(s.item.contentVersion >= 2, '保存后内容版本递增', s.item.contentVersion);
    console.log('SUMMARY_SAVED', JSON.stringify({ version: s.item.contentVersion, primaryText: s.primaryText, actionErrors: s.actionErrors }));
    await flow.screenshot('179-case-summary-saved');
  } finally { flow.disconnect(); }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
