const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const contextFile = path.join(EVIDENCE_DIR, 'flow-context.json');
const context = fs.existsSync(contextFile) ? JSON.parse(fs.readFileSync(contextFile, 'utf8')) : {};
context.orderId = ORDER_ID;
context.quoteId = context.quoteId || 'q_3261de7f-81c4-4e88-baed-5eb661b93bd8';
context.ownerQuotePath = context.ownerQuotePath || '';
fs.writeFileSync(contextFile, JSON.stringify(context, null, 2));

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/order/detail/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/order/detail/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order ? cur : null;
    }, { timeout: 30000, label: '工单加载' });
    console.log('ORDER_AFTER_QUOTE', JSON.stringify({
      status: s.order.workflowStatus,
      label: s.order.workflowLabel,
      startedAt: s.order.startedAt,
      works: (s.order.works || []).map(w => ({ name: w.name, quoteLineId: w.quoteLineId, status: w.status })),
      actions: s.workflowActions
    }, null, 2));
    await flow.assert(s.order.workflowStatus === 'ready_to_start' || s.order.workflowStatus === 'assignment_pending',
      '报价确认后进入待开工/待派工', s.order.workflowStatus);
    if (s.order.startedAt || s.order.workflowStatus === 'ready_to_start') {
      await flow.assert((s.order.works || []).length === 1, '只有已同意项目进入施工', s.order.works && s.order.works.map(w => w.name));
    }
    await flow.screenshot('90-order-quote-confirmed');

    if (!s.order.startedAt) {
      const start = (s.workflowActions || []).find(x => x.key === 'start');
      if (start) {
        await flow.tapText('开始施工', { exact: true });
      } else {
        const assign = (s.workflowActions || []).find(x => x.key === 'assign');
        if (!assign) throw new Error('既没有开始施工也没有派工入口：' + JSON.stringify(s.workflowActions));
        await flow.tapText('派工', { exact: true });
        s = await flow.waitFor(async () => {
          const cur = (await flow.state()).pageData;
          return cur.showAssignment ? cur : null;
        }, { timeout: 10000, label: '派工弹窗' });
        const page = await flow.page();
        const options = await page.$$('.employee-option');
        let assigned = false;
        for (const option of options) {
          if ((await option.text()).includes('测试技师')) {
            await option.tap();
            assigned = true;
            break;
          }
        }
        await flow.assert(assigned, '选择测试技师派工');
        await flow.waitFor(async () => !(await flow.state()).pageData.showAssignment, { timeout: 30000, label: '派工完成' });
        await sleep(1000);
        s = (await flow.state()).pageData;
        console.log('ASSIGNED', s.order.assignedToName, s.order.workflowStatus);
        await flow.tapText('开始施工', { exact: true });
      }
      await flow.waitFor(async () => !!(await flow.state()).pageData.order.startedAt, { timeout: 30000, label: '开工成功' });
    }
    s = (await flow.state()).pageData;
    console.log('REPAIR_STARTED', s.order.startedAt);
    await flow.tapText('施工留证', { exact: true });
    await flow.waitRoute('pages/work-evidence/index');
    await flow.waitFor(async () => (await flow.state()).pageData.items && (await flow.state()).pageData.items.length, { timeout: 30000, label: '施工项目加载' });
    s = (await flow.state()).pageData;
    console.log('WORK_ITEMS', JSON.stringify(s.items.map(x => ({ name: x.name, note: x.note, groups: x.groups.map(g => ({ kind: g.kind, label: g.label, primary: g.primary, required: g.required, photos: g.photos.length })), missing: x.missing, editable: x.editable })), null, 2));
    await flow.screenshot('92-work-evidence-start');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
