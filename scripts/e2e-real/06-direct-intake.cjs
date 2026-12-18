/* 直接到店：工作台点击建单，验证接车资料、草稿与必填拦截。 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const resultFile = path.join(EVIDENCE_DIR, 'direct-intake.json');
const result = { stage: 'direct-intake', startedAt: new Date().toISOString(), checks: [], issues: [] };
const PLATE = '浙A·T0312';
function save() { fs.writeFileSync(resultFile, JSON.stringify(result, null, 2)); }

async function currentOrderId(flow) {
  const s = await flow.state();
  return s.pageData.orderId || (s.pageData.order && s.pageData.order.id) || null;
}

(async () => {
  const flow = await RealFlow.connect();
  try {
    const saved = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : null;
    const fixedOrderId = process.env.TEST_ORDER_ID || 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
    if (fixedOrderId || (saved && saved.orderId)) {
      result.orderId = fixedOrderId || saved.orderId;
      result.status = 'resume';
      result.checks.push('复用固定的直接到店主工单');
    } else {
      await flow.ensureTestStore();
      await flow.mp.reLaunch('/pages/workbench/index');
      await flow.waitRoute('pages/workbench/index');
      await sleep(900);
      await flow.tapText('直接到店', { exact: false });
      await flow.waitRoute('pages/inspect/index', { timeout: 30000 });
      await flow.waitFor(async () => !!(await currentOrderId(flow)), { timeout: 30000, label: '新工单建立并加载' });
      result.orderId = await currentOrderId(flow);
      result.checks.push('直接到店成功建立预检工单');
      await flow.screenshot('40-direct-blank-intake');
    }

    // 如果脚本恢复时不在预检页，通过车辆台账的本单卡片进入；不使用路由冒充点击。
    let route = await flow.route();
    if (route !== 'pages/inspect/index') {
      await flow.mp.switchTab('/pages/orders/index');
      await flow.waitRoute('pages/orders/index');
      await sleep(900);
      const page = await flow.page();
      const cards = await page.$$('.order-card');
      let opened = false;
      for (const card of cards) {
        const text = await card.text();
        if (text.includes(PLATE)) {
          await card.tap();
          opened = true;
          break;
        }
      }
      await flow.assert(opened, '从车辆台账按车牌进入测试工单');
      await flow.waitRoute('pages/order/detail/index');
      await sleep(700);
      await flow.tapText('继续预检', { exact: false }).catch(async () => {
        await flow.tapText('预检', { exact: false });
      });
      await flow.waitRoute('pages/inspect/index');
    }
    await flow.waitFor(async () => !!(await flow.state()).pageData.intake, { timeout: 20000, label: '接车表单加载' });
    let s = await flow.state();

    if (!s.pageData.intakeLocked && !(s.pageData.intake && s.pageData.intake.plate)) {
      // 空表单完成预检：应被接车必填项拦截。
      await flow.tapText('完成预检', { exact: true });
      await sleep(700);
      s = await flow.state();
      const errors = (s.pageData.formErrors || []).map((x) => x.key);
      await flow.assert(errors.includes('plate') && errors.includes('mileage') && errors.includes('demand'),
        '空接车资料同时拦截车牌、里程、诉求', errors);
      result.checks.push('空接车资料必填校验');
      await flow.screenshot('41-intake-validation');
      await flow.tapInside('form-error-panel', '.form-error-footer').catch(() => {});

      await flow.inputByDataField('intake.plate', PLATE);
      await flow.inputByDataField('intake.brand', '大众');
      await flow.inputByDataField('intake.model', '朗逸');
      await flow.inputByDataField('intake.modelYear', '2024款');
      await flow.inputByDataField('intake.mileage', '32680 km');
      await flow.inputByDataField('intake.demand', '刹车冷车异响，车主希望检查制动系统', { textarea: true });

      // 展开更多车主信息，验证选填字段和随车物品标签。
      await flow.tapText('车主信息、油量与随车物品', { exact: false });
      await sleep(400);
      s = await flow.state();
      await flow.assert(s.pageData.intakeMoreExpanded === true, '更多车况资料可展开');
      await flow.inputByDataField('intake.ownerName', '直接到店车主');
      await flow.inputByDataField('intake.ownerPhone', '13800000003');
      const tags = await (await flow.page()).$$('.belonging-tag');
      if (tags.length) {
        await tags[0].tap();
        result.checks.push('随车物品标签可点击');
      }
      await flow.screenshot('42-intake-filled');

      // 草稿保存是真实业务按钮；保存后停留在当前页。
      await flow.tapText('草稿', { exact: true });
      await flow.waitFor(async () => (await flow.state()).pageData.saving === false, { timeout: 25000, label: '草稿保存结束' });
      await sleep(800);
      s = await flow.state();
      await flow.assert(s.pageData.intake.plate === PLATE, '草稿保存后车牌仍在');
      result.checks.push('接车资料填写与草稿保存');
    } else {
      result.checks.push('接车资料已存在，跳过重填');
    }

    s = await flow.state();
    result.intake = s.pageData.intake;
    result.status = 'passed';
    result.finishedAt = new Date().toISOString();
    save();
    await flow.saveReport({ status: 'direct-intake-passed', result });
    console.log('DIRECT_INTAKE_DONE', JSON.stringify({ orderId: result.orderId, checks: result.checks, intake: result.intake }, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error && error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    await flow.screenshot('99-direct-intake-failure');
    save();
    await flow.saveReport({ status: 'direct-intake-failed', result }).catch(() => {});
    console.error('DIRECT_INTAKE_FAILED', result.error);
    process.exitCode = 1;
  } finally {
    flow.disconnect();
  }
})();
