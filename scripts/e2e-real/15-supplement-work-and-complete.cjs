const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/喷漆效果1.jpeg';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/work-evidence/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/work-evidence/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.items.length >= 1 ? cur : null;
    }, { timeout: 30000, label: '施工列表' });
    console.log('ITEMS', JSON.stringify(s.items.map((x, i) => ({ i, name: x.name, completed: !!x.completedAt, note: x.note, missing: x.missing, groups: x.groups.map(g => g.kind) }))));
    const index = s.items.findIndex(x => x.name.includes('抛光'));
    if (index < 0) throw new Error('没有找到增项施工项目');
    const item = s.items[index];
    if (!item.completedAt) {
      await flow.inputSelector(`.work-note[data-index="${index}"]`, '已完成左前大灯灯罩清洁、打磨与抛光，透光恢复，复验灯光正常');
      const hasFinish = item.groups.find(g => g.kind === 'finish').photos.some(p => p.url);
      if (!hasFinish) {
        await flow.useTestImage(IMAGE);
        const page = await flow.page();
        const card = (await page.$$('.work-card'))[index];
        const adds = await card.$$('.work-add-photo');
        if (!adds.length) throw new Error('没有完工照上传按钮');
        await adds[0].tap();
        await flow.waitFor(async () => {
          const cur = (await flow.state()).pageData;
          return cur.items[index].groups.find(g => g.kind === 'finish').photos.some(p => p.url && !p.uploading && !p.uploadError);
        }, { timeout: 60000, label: '增项完工照上传' });
      }
      await sleep(1500);
      await flow.tapText('保存', { exact: true });
      await flow.waitFor(async () => !(await flow.state()).pageData.items[index].saving, { timeout: 45000 });
      await sleep(1000);
      await flow.tapText('确认完工', { exact: true });
      await flow.waitFor(async () => (await flow.state()).pageData.items[index].completedAt, { timeout: 60000, label: '增项完工' });
      console.log('SUPPLEMENT_WORK_COMPLETED');
    }

    await flow.mp.reLaunch(`/pages/order/detail/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/order/detail/index');
    s = (await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.order.workflowStatus ? cur : null;
    }, { timeout: 30000, label: '工单详情加载' }));
    console.log('BEFORE_COMPLETE_REPAIR', JSON.stringify({ status: s.order.workflowStatus, actions: s.workflowActions, amounts: s.order.amounts }));
    if (s.order.workflowStatus === 'repairing') {
      await flow.tapText('完工送检', { exact: true });
      await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.order.workflowStatus === 'quality_pending';
      }, { timeout: 60000, label: '完工送检' });
      console.log('QUALITY_PENDING');
    }
    await flow.screenshot('104-quality-pending');
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
