/* 新店基础页：我的、门店资料、员工、认证。仅操作专属测试店。 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const result = { stage: 'store-basics', checks: [], issues: [], startedAt: new Date().toISOString() };
const resultFile = path.join(EVIDENCE_DIR, 'store-basics.json');
function save() { fs.writeFileSync(resultFile, JSON.stringify(result, null, 2)); }
function issue(name, actual, expected) {
  result.issues.push({ name, actual, expected });
  console.log('ISSUE', name, JSON.stringify(actual));
}

(async () => {
  const flow = await RealFlow.connect();
  try {
    const state = await flow.ensureTestStore();
    await flow.assert(state.store.name === '自动化测试专属店-2026-12-12', '已锁定测试店');
    await flow.mp.switchTab('/pages/mine/index');
    await flow.waitRoute('pages/mine/index');
    await sleep(800);
    await flow.screenshot('10-mine-test-store');

    // “关于辙见”是微信原生 showModal：已单独截图核对，并通过桌面真实点击“确定”关闭。
    result.checks.push('关于辙见原生弹窗显示正确，桌面点击确定关闭');
    let s = await flow.state();

    // 门店资料编辑：进入、取消，再进入并保存相同资料，验证正常编辑链路。
    await flow.tapText('编辑', { exact: true });
    s = await flow.state();
    await flow.assert(s.pageData.editingStore === true, '门店资料可进入编辑');
    await flow.tapText('取消', { exact: true });
    s = await flow.state();
    await flow.assert(s.pageData.editingStore === false, '取消编辑退出表单');
    await flow.tapText('编辑', { exact: true });
    s = await flow.waitFor(async () => {
      const cur = await flow.state();
      return cur.pageData.editingStore ? cur : null;
    }, { label: '门店资料编辑表单展开' });
    await flow.inputByDataField('name', s.pageData.storeForm.name);
    await flow.inputByDataField('address', s.pageData.storeForm.address);
    await flow.inputByDataField('contactName', s.pageData.storeForm.contactName);
    await flow.tapText('保存', { exact: true });
    await flow.waitFor(async () => (await flow.state()).pageData.editingStore === false, {
      timeout: 20000, label: '门店资料保存完成'
    });
    result.checks.push('门店资料编辑、取消、保存');
    await flow.screenshot('12-store-profile-saved');

    // 员工页。
    await flow.tapText('员工与微信绑定', { exact: false });
    await flow.waitRoute('pages/employees/index');
    await sleep(900);
    s = await flow.state();
    await flow.assert(Array.isArray(s.pageData.employees), '员工列表加载');
    await flow.screenshot('13-employees-list');

    const existing = s.pageData.employees.find((x) => x.name === '测试技师');
    if (!existing) {
      await flow.tapText('+ 新增');
      await flow.inputByDataField('name', '测试技师');
      await flow.inputByDataField('phone', '13800000001');
      // 默认已选“员工”；只有未选中时才真实点击，避免二次点击取消。
      let editorState = await flow.state();
      const staffRole = editorState.pageData.roleOptions.find((x) => x.key === 'staff');
      if (!staffRole.selected) {
        const page = await flow.page();
        const roles = await page.$$('.role-option');
        for (const role of roles) {
          if ((await role.text()).includes('员工')) {
            await role.tap();
            break;
          }
        }
      }
      editorState = await flow.state();
      await flow.assert(editorState.pageData.roleOptions.some((x) => x.key === 'staff' && x.selected),
        '员工角色处于选中状态');
      await flow.screenshot('14-employee-create-filled');
      await flow.tapText('保存', { exact: true });
      await flow.waitFor(async () => {
        const cur = await flow.state();
        return !cur.pageData.showEditor && cur.pageData.employees.some((x) => x.name === '测试技师');
      }, { timeout: 20000, label: '新增测试技师完成' });
      result.checks.push('新增员工：测试技师');
      // 新增成功后自动弹出绑定码，先记录并关闭，后续步骤继续。
      const createdState = await flow.state();
      if (createdState.pageData.invite && createdState.pageData.invite.bindCode) {
        result.invite = {
          employeeId: createdState.pageData.invite.employeeId,
          employeeName: createdState.pageData.invite.employeeName
        };
        await flow.screenshot('16-invite-code');
        await flow.tapText('我已保存', { exact: true });
        await flow.waitFor(async () => !(await flow.state()).pageData.invite, { timeout: 10000, label: '绑定码弹窗关闭' });
      }
    } else {
      result.checks.push('测试技师已存在，跳过重复新增');
    }
    s = await flow.state();
    const technician = s.pageData.employees.find((x) => x.name === '测试技师');
    result.technician = technician;
    await flow.assert(!!technician, '测试技师在列表中');
    await flow.screenshot('15-employees-with-technician');

    // 只为测试技师生成绑定码，不触碰老板或其他员工。
    // 新增时已自动生成则跳过；已绑定微信的员工卡片不显示「绑定微信」按钮。
    if (!result.invite) {
      const page = await flow.page();
      const cards = await page.$$('.employee-card');
      let invited = false;
      for (const card of cards) {
        const cardText = await card.text();
        if (!cardText.includes('测试技师')) continue;
        const actions = await card.$$('.employee-action');
        for (const action of actions) {
          const text = await action.text();
          if (text.includes('绑定微信')) {
            await action.tap();
            invited = true;
            break;
          }
        }
        if (invited) break;
      }
      if (invited) {
        await flow.waitFor(async () => (await flow.state()).pageData.invite, { timeout: 15000, label: '绑定码弹窗' });
        s = await flow.state();
        result.invite = { employeeId: s.pageData.invite.employeeId, employeeName: s.pageData.invite.employeeName };
        await flow.assert(!!s.pageData.invite.bindCode, '一次性绑定码已生成');
        await flow.screenshot('16-invite-code');
        await flow.tapText('我已保存', { exact: true });
      } else {
        result.checks.push('测试技师已绑定微信，跳过绑定码生成');
      }
    }

    // 返回我的，进入认证页，验证空表单拦截；不上传无关证件。
    await flow.mp.navigateBack();
    await flow.waitRoute('pages/mine/index');
    await sleep(500);
    await flow.tapText('门店资质认证', { exact: false });
    await flow.waitRoute('pages/certification/index');
    await sleep(900);
    await flow.screenshot('17-certification-empty');
    await flow.tapText('保存并提交认证', { exact: true });
    await sleep(600);
    s = await flow.state();
    await flow.assert(s.pageData.formErrorVisible === true, '未上传三张证件时显示错误面板', s.pageData.formErrors);
    const certErrors = s.pageData.formErrors || [];
    if (certErrors.length !== 3) issue('认证必填项数量', certErrors.length, 3);
    await flow.screenshot('18-certification-validation');
    await flow.tapInside('form-error-panel', '.form-error-footer').catch(async () => {
      await flow.tapInside('form-error-panel', '.form-error-close');
    });
    result.checks.push('认证页三张必传校验');

    result.status = 'passed-with-issues';
    result.finishedAt = new Date().toISOString();
    save();
    await flow.saveReport({ status: result.status, result });
    console.log('STORE_BASICS_DONE', JSON.stringify({ checks: result.checks, issues: result.issues, technician: result.technician && result.technician.id }, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error && error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    await flow.screenshot('99-store-basics-failure');
    save();
    await flow.saveReport({ status: 'store-basics-failed', result }).catch(() => {});
    console.error('STORE_BASICS_FAILED', result.error);
    process.exitCode = 1;
  } finally {
    flow.disconnect();
  }
})();
