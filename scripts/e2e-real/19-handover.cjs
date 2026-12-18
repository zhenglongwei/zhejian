const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/车辆右45度.jpg';
const REPORTS = {
  completed: '已完成远近光检查处理、左前大灯灯泡及供电检查，并完成灯罩抛光修复；远近光复验正常。',
  quality: '施工说明、完工照和逐项完工记录已留存；质检三项核验合格，本轮质检照片已归档。无返工。',
  unprocessed: '制动系统深度检查由车主选择暂缓，原因：本次先处理灯光，制动问题路试后再决定。已向车主说明后续检查建议，本次未计入施工和结算。',
  warranty: '已告知车主本次灯光施工与灯罩抛光的质保范围；后续如出现灯光闪烁、进水或亮度异常，请及时回店检查。制动暂缓项目建议尽快预约复查。',
  settlement: '主报价同意项目 180 元，已确认增项灯罩抛光 100 元，合计 280 元；暂缓的制动深度检查 120 元未计入。已按现金方式结清，无其他减免。'
};

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/handover/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/handover/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.formUnlocked ? cur : null;
    }, { timeout: 30000, label: '交车表单解锁' });
    if (s.delivered) { console.log('ALREADY_DELIVERED'); return; }

    await flow.inputSelector('input[data-field="finalMileage"]', '32696');
    await flow.inputSelector('input[data-field="fuelLevel"]', '半箱油');
    for (const id of ['handover-cleaned']) {
      const current = (await flow.state()).pageData;
      if (!current.cleaned) await flow.tapSelector(`#${id}`);
    }

    // 费用组默认折叠，先展开再处理未施工项、结算和车主确认。
    s = (await flow.state()).pageData;
    if (s.activeGroup !== 'fees') {
      const heads = await (await flow.page()).$$('.handover-group__head');
      for (const head of heads) {
        if ((await head.text()).includes('费用与未处理项')) { await head.tap(); break; }
      }
      await sleep(500);
    }
    for (const id of ['handover-pending-confirm', 'handover-settled', 'handover-owner-confirm']) {
      const current = (await flow.state()).pageData;
      const map = { 'handover-pending-confirm': 'pendingConfirmed', 'handover-settled': 'settled', 'handover-owner-confirm': 'ownerConfirmed' };
      if (current[map[id]]) continue;
      await flow.tapSelector(`#${id}`);
    }

    // 回车辆组上传交车照。
    s = (await flow.state()).pageData;
    if (s.activeGroup !== 'vehicle') {
      const heads = await (await flow.page()).$$('.handover-group__head');
      for (const head of heads) {
        if ((await head.text()).includes('车辆与物品')) { await head.tap(); break; }
      }
      await sleep(500);
    }
    if (!s.photos.some(p => p.kind === 'delivery' || p.evidenceKind === 'delivery')) {
      await flow.useTestImage(IMAGE);
      const page = await flow.page();
      const adds = await page.$$('.handover-add-photo');
      if (!adds.length) throw new Error('找不到交车照片入口');
      await adds[0].tap();
      await flow.waitFor(async () => (await flow.state()).pageData.photos.some(p => p.url && !p.uploading && !p.uploadError), { timeout: 60000, label: '交车照上传' });
    }

    // 展开“交车报告与质保”组。
    s = (await flow.state()).pageData;
    if (s.activeGroup !== 'report') {
      const heads = await (await flow.page()).$$('.handover-group__head');
      for (const head of heads) {
        if ((await head.text()).includes('交车报告与质保')) { await head.tap(); break; }
      }
      await sleep(500);
    }

    for (const [key, value] of Object.entries(REPORTS)) {
      s = (await flow.state()).pageData;
      const section = s.reportSections.find(x => x.key === key);
      if (section.confirmed) continue;
      if (s.activeReportSection !== key) {
        await flow.tapSelector(`#handover-section-${key} .report-section__head`);
        await sleep(400);
      }
      await flow.inputSelector(`#handover-section-${key} textarea`, value);
      await flow.tapSelector(`#handover-section-${key} .report-section__footer .report-section__button`);
      await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.reportSections.find(x => x.key === key).confirmed;
      }, { timeout: 15000, label: `确认报告段 ${key}` });
      console.log('REPORT_CONFIRMED', key);
    }

    s = (await flow.state()).pageData;
    if (!s.warrantyConfirmed) await flow.tapSelector('#handover-warranty-confirm');
    await sleep(600);
    await flow.screenshot('130-handover-filled');
    await flow.tapText('复核并确认交车', { exact: true });
    await flow.waitFor(async () => (await flow.state()).pageData.showSubmitConfirm, { timeout: 15000, label: '交车复核弹窗' });
    await flow.screenshot('131-handover-final-confirm');
    await flow.tapText('确认无误，完成交车', { exact: true });
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.delivered ? cur : null;
    }, { timeout: 90000, interval: 1000, label: '交车完成' });
    console.log('DELIVERED', JSON.stringify({ deliveredAt: s.order.deliveredAt, report: s.report && { finalMileage: s.report.finalMileage, ownerConfirmed: s.report.ownerConfirmed }, counts: s.reportConfirmedCount }));
    await flow.screenshot('132-handover-delivered');
  } catch (error) {
    console.error('HANDOVER_FAILED', error.stack || error);
    const s = await flow.state().catch(() => null);
    if (s) console.log('FAILURE_STATE', JSON.stringify({ route: s.route, activeGroup: s.pageData.activeGroup, activeReport: s.pageData.activeReportSection, checks: { cleaned: s.pageData.cleaned, pending: s.pageData.pendingConfirmed, settled: s.pageData.settled, owner: s.pageData.ownerConfirmed, warranty: s.pageData.warrantyConfirmed }, sections: (s.pageData.reportSections || []).map(x => ({ key: x.key, confirmed: x.confirmed, value: x.value && x.value.slice(0, 30) })), errors: s.pageData.formErrors, photos: (s.pageData.photos || []).map(p => ({ url: !!p.url, uploading: p.uploading, error: p.uploadError })) }, null, 2));
    process.exitCode = 1;
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})();
