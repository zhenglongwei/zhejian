/* 预约：工作台真实进入，空车牌校验、登记、到店转预检。 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const resultFile = path.join(EVIDENCE_DIR, 'appointment.json');
const result = { stage: 'appointment', startedAt: new Date().toISOString(), checks: [], issues: [] };
const PLATE = '浙A·T0212';
function save() { fs.writeFileSync(resultFile, JSON.stringify(result, null, 2)); }

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.ensureTestStore();
    await flow.mp.reLaunch('/pages/workbench/index'); // 仅用于失败后的统一恢复，不计入页面跳转测试。
    await flow.waitRoute('pages/workbench/index');
    await sleep(900);
    await flow.screenshot('30-workbench-empty');
    await flow.tapText('预约', { exact: true });
    await flow.waitRoute('pages/appointment/index');
    await flow.waitFor(async () => !(await flow.state()).pageData.loading, { timeout: 15000, label: '预约加载' }).catch(() => {});
    await sleep(800);

    let s = await flow.state();
    const existing = s.pageData.appointments.find((x) => x.plate === PLATE);
    if (existing && existing.status === 'arrived' && existing.orderId) {
      result.orderId = existing.orderId;
      result.status = 'passed-existing-order';
      save();
      console.log('APPOINTMENT_ALREADY_ARRIVED', existing.orderId);
      return;
    }

    if (!existing) {
      await flow.tapText('新建预约', { exact: true });
      await sleep(400);
      s = await flow.state();
      await flow.assert(s.pageData.showForm === true, '新建预约表单展开');
      await flow.tapText('保存预约', { exact: true });
      await sleep(600);
      s = await flow.state();
      await flow.assert(s.pageData.formErrorVisible && s.pageData.formErrors.some((x) => x.key === 'plate'),
        '空车牌被拦截', s.pageData.formErrors);
      await flow.screenshot('31-appointment-validation');
      await flow.tapInside('form-error-panel', '.form-error-footer').catch(() => {});

      await flow.inputByDataField('plate', PLATE);
      await flow.inputByDataField('ownerName', '预约车主');
      await flow.inputByDataField('ownerPhone', '13800000002');
      await flow.inputByDataField('request', '预约测试：刹车冷车异响，到店后检查', { textarea: true });
      await flow.screenshot('32-appointment-filled');
      await flow.tapText('保存预约', { exact: true });
      await flow.waitFor(async () => {
        const cur = await flow.state();
        return !cur.pageData.showForm && cur.pageData.appointments.some((x) => x.plate === PLATE);
      }, { timeout: 25000, label: '预约保存并出现在列表' });
      result.checks.push('预约登记、必填校验、列表回显');
    } else {
      result.checks.push('复用已登记预约');
    }

    s = await flow.state();
    const appointment = s.pageData.appointments.find((x) => x.plate === PLATE);
    result.appointment = appointment;
    await flow.screenshot('33-appointment-list');

    // 点击该预约卡片内的“已到店，转预检”。
    const page = await flow.page();
    const cards = await page.$$('.appointment-item');
    let arrivedClicked = false;
    for (const card of cards) {
      if (!(await card.text()).includes(PLATE)) continue;
      const buttons = await card.$$('.btn');
      for (const button of buttons) {
        if ((await button.text()).includes('已到店')) {
          await button.tap();
          arrivedClicked = true;
          break;
        }
      }
      break;
    }
    await flow.assert(arrivedClicked, '点击已到店转预检');
    await flow.waitRoute('pages/inspect/index', { timeout: 30000 });
    await flow.waitFor(async () => {
      const cur = await flow.state();
      return cur.pageData.orderId || (cur.pageData.order && cur.pageData.order.id);
    }, { timeout: 30000, label: '预检单加载' });
    s = await flow.state();
    result.orderId = s.pageData.orderId || (s.pageData.order && s.pageData.order.id);
    result.order = { id: result.orderId, plate: s.pageData.intake && s.pageData.intake.plate };
    result.checks.push('预约到店成功转为预检工单');
    result.status = 'passed';
    result.finishedAt = new Date().toISOString();
    save();
    await flow.screenshot('34-appointment-arrived-inspect');
    await flow.saveReport({ status: 'appointment-passed', result });
    console.log('APPOINTMENT_DONE', JSON.stringify(result, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error && error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    await flow.screenshot('99-appointment-failure');
    save();
    await flow.saveReport({ status: 'appointment-failed', result }).catch(() => {});
    console.error('APPOINTMENT_FAILED', result.error);
    process.exitCode = 1;
  } finally {
    flow.disconnect();
  }
})();
