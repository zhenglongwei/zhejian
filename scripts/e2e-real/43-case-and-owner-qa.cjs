/**
 * F15/F16 真实 UI 验收：案例车牌自动打码与段落折叠、车主端 AI 问答（中立回答，不转交门店）。
 * 依赖 42-full-journey.cjs 交车后生成的案例草稿与工单（读取同一份 journey-context.json，需同一 TEST_RUN_ID）。
 * 只通过可见控件推进，不直接写库；不再有转交门店兜底，AI 不可用直接报错。
 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const CONTEXT_FILE = path.join(EVIDENCE_DIR, 'journey-context.json');

function loadContext() {
  try { return JSON.parse(fs.readFileSync(CONTEXT_FILE, 'utf8')); } catch { return {}; }
}
async function data(flow) { return (await flow.state()).pageData; }

async function tapSectionAction(flow, index, text) {
  const selector = `.case-body-section__actions .case-link[data-index="${index}"]`;
  const find = async () => {
    const page = await flow.page();
    const links = await page.$$(selector);
    for (const link of links) {
      const label = String(await link.text() || '').replace(/\s+/g, ' ').trim();
      if (label === text) return { element: link };
    }
    return null;
  };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const found = await find();
    if (!found) return false;
    // 先滚动到可见位置再重新取元素，避免点中屏幕外的旧节点。
    const visible = await flow.ensureVisible(found, find);
    if (!visible || !visible.element) return false;
    await visible.element.tap();
    await sleep(450);
    return true;
  }
  return false;
}

// F15-②：自动生成的段落默认折叠并标注，店员展开查看或直接标记「已核对」。
async function caseSections(flow, context) {
  const caseId = context.caseId;
  if (!caseId) throw new Error('上下文缺少 caseId，请先跑完 42-full-journey.cjs');
  await flow.mp.reLaunch(`/pages/case/detail/index?id=${encodeURIComponent(caseId)}`);
  await flow.waitRoute('pages/case/detail/index');
  let s = await flow.waitFor(async () => {
    const current = await data(flow);
    return !current.loading && current.item && current.formSections ? current : null;
  }, { timeout: 45000, interval: 700, label: '案例详情加载' });

  const generated = s.formSections.filter((section) => section.generated);
  if (!generated.length) throw new Error('案例没有自动生成的段落，无法验证默认折叠');
  generated.forEach((section) => {
    if (!section.collapsed) throw new Error(`自动生成段落未默认折叠：${section.key}`);
    if (!/自动生成/.test(section.label)) throw new Error(`自动生成段落标注缺失：${section.key} ${section.label}`);
  });
  flow.log('case-sections-default-collapsed', {
    generated: generated.map((section) => ({ key: section.key, label: section.label })),
    manual: s.formSections.filter((section) => !section.generated).map((section) => section.key)
  });
  await flow.screenshot('301-case-sections-collapsed');

  let index = s.formSections.findIndex((section) => section.generated);
  if (!(await tapSectionAction(flow, index, '展开查看'))) throw new Error('找不到「展开查看」');
  s = await data(flow);
  if (s.formSections[index].collapsed) throw new Error('展开查看未生效');
  if (!(await tapSectionAction(flow, index, '收起'))) throw new Error('找不到「收起」');
  s = await data(flow);
  if (!s.formSections[index].collapsed) throw new Error('收起未生效');

  // 有未保存修改（例如默认选入代表图）时先保存，再标记核对。
  if (s.dirty) {
    await flow.tapText(s.primaryText || '保存修改', { exact: true });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return !current.dirty && !current.saving ? current : null;
    }, { timeout: 45000, interval: 800, label: '保存案例草稿' });
    index = s.formSections.findIndex((section) => section.generated && !section.reviewed);
    if (index < 0) throw new Error('保存后没有可标记核对的自动生成段落');
  }

  if (!(await tapSectionAction(flow, index, '已核对'))) throw new Error('找不到「已核对」');
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    const section = current.formSections[index];
    return section && section.reviewed ? current : null;
  }, { timeout: 30000, interval: 600, label: '标记核对' });
  if (s.formSections[index].label !== '自动生成，已核对') {
    throw new Error(`核对标注未更新：${s.formSections[index].label}`);
  }
  if (s.dirty) throw new Error('标记核对不应产生未保存修改');
  flow.log('case-section-reviewed', { key: s.formSections[index].key, by: s.formSections[index].reviewedByName });
  await flow.screenshot('302-case-section-reviewed');
  return s;
}

// F15-①：打开打码弹窗即自动识别车牌位置，店员核对后保存才生成公开副本。
// 逐张尝试：识别到车牌就走「确认遮挡」，都没识别到再回到第一张走「无需遮挡」。
async function caseAutoMask(flow) {
  const s = await data(flow);
  const targets = (s.imageCandidates || []).filter((image) => !image.excluded && !image.hasPublicCopy);
  if (!targets.length) {
    flow.log('case-auto-mask-skipped', { reason: '没有待生成公开副本的已选照片' });
    return;
  }
  const openAndDetect = async (target) => {
    await flow.tapSelector(`.case-mini-btn--primary[data-source="${target.sourcePhotoId}"]`, { timeout: 10000 });
    const current = await flow.waitFor(async () => {
      const state = await data(flow);
      return state.maskVisible && !state.maskAutoDetecting && state.maskAutoHint ? state : null;
    }, { timeout: 45000, interval: 600, label: '车牌自动识别' });
    flow.log('case-auto-mask-detected', {
      sourcePhotoId: target.sourcePhotoId,
      regions: current.maskRegions.length,
      hint: current.maskAutoHint
    });
    return current;
  };
  const waitPublicCopy = async (target) => flow.waitFor(async () => {
    const state = await data(flow);
    const image = (state.imageCandidates || []).find((entry) => entry.sourcePhotoId === target.sourcePhotoId);
    return image && image.hasPublicCopy ? state : null;
  }, { timeout: 60000, interval: 800, label: '生成公开副本' });

  for (const target of targets) {
    const current = await openAndDetect(target);
    if (!current.maskRegions.length) {
      await flow.tapSelector('.case-modal__close', { timeout: 8000 });
      await flow.waitFor(async () => !(await data(flow)).maskVisible, { timeout: 10000, interval: 400, label: '关闭打码弹窗' });
      continue;
    }
    await flow.screenshot('303-case-auto-mask-dialog');
    await flow.tapText('确认遮挡并生成公开副本', { exact: true });
    const saved = await waitPublicCopy(target);
    if (saved.maskVisible) await flow.tapSelector('.case-modal__close', { timeout: 8000 }).catch(() => {});
    flow.log('case-auto-mask-saved', { sourcePhotoId: target.sourcePhotoId, detected: current.maskRegions.length });
    await flow.screenshot('304-case-auto-mask-saved');
    return;
  }

  // 全部照片都没有识别到车牌：至少完成一张「无需遮挡」副本，验证保存链路。
  const fallback = targets[0];
  await openAndDetect(fallback);
  await flow.tapText('无需遮挡，直接生成副本', { exact: true });
  const saved = await waitPublicCopy(fallback);
  if (saved.maskVisible) await flow.tapSelector('.case-modal__close', { timeout: 8000 }).catch(() => {});
  flow.log('case-auto-mask-saved', { sourcePhotoId: fallback.sourcePhotoId, detected: 0 });
  await flow.screenshot('304-case-auto-mask-saved');
}

// F16：车主在进度页提问 → 中立 AI 直接回答并留痕 → 商家端不再出现转交问答卡片。
async function ownerQa(flow, context) {
  const orderId = context.orderId;
  if (!orderId) throw new Error('上下文缺少 orderId');
  await flow.mp.reLaunch(`/pages/order/detail/index?id=${encodeURIComponent(orderId)}`);
  await flow.waitRoute('pages/order/detail/index');
  await flow.waitFor(async () => {
    const current = await data(flow);
    return current.order && current.workflowActions ? current : null;
  }, { timeout: 45000, interval: 700, label: '工单详情加载' });

  await flow.tapSelector('.btn[data-scope="progress"]', { timeout: 10000 });
  let s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.ownerLink && current.ownerLink.token ? current : null;
  }, { timeout: 30000, interval: 600, label: '生成车主进度链接' });
  const ownerPath = `/pages/owner/progress/index?token=${encodeURIComponent(s.ownerLink.token)}`;

  await flow.mp.reLaunch(ownerPath);
  await flow.waitRoute('pages/owner/progress/index');
  await flow.waitFor(async () => {
    const current = await data(flow);
    return !current.loading && current.progress && current.nodes ? current : null;
  }, { timeout: 45000, interval: 700, label: '车主进度页加载' });
  const delivered = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.qaQuick && current.qaQuick.length ? current : null;
  }, { timeout: 15000, interval: 400, label: '车主快捷问法加载' });
  const quickQuestions = delivered.qaQuick || [];
  const beforeCount = (delivered.qaItems || []).length;
  if (!quickQuestions.includes('施工合不合理？')) {
    throw new Error(`交车阶段快捷问法未切到施工与交车：${quickQuestions.join('、')}`);
  }
  if (quickQuestions.some((question) => /值不值|能不能不做|只修不换/.test(question))) {
    throw new Error(`交车阶段仍出现报价决策问法：${quickQuestions.join('、')}`);
  }
  await flow.tapText('施工合不合理？', { exact: true });
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    const items = current.qaItems || [];
    if (current.qaError) return { qaError: current.qaError };
    return items.length === beforeCount + 1 && items[0].question === '施工合不合理？' ? current : null;
  }, { timeout: 90000, interval: 1000, label: '车主提问' });
  if (s.qaError) throw new Error(`AI 问答失败且没有转交兜底：${s.qaError}`);
  const asked = s.qaItems[0];
  if (asked.question !== '施工合不合理？') throw new Error(`问题未如实记录：${asked.question}`);
  if (asked.status !== 'answered' || asked.handoff) {
    throw new Error(`问答应直接由 AI 回答，不应出现转交状态：${asked.status} / ${asked.handoff}`);
  }
  if (!asked.answer || /留言给门店|转交门店|待门店答复/.test(asked.answer)) {
    throw new Error(`回答缺失或仍含转交话术：${asked.answer}`);
  }
  flow.log('owner-qa-answered', {
    status: asked.status,
    statusLabel: asked.statusLabel,
    quickQuestions,
    answerPreview: String(asked.answer).slice(0, 80)
  });
  await flow.screenshot('305-owner-qa-answered');

  // 商家端工单详情不再出现车主问答/代答入口。
  await flow.mp.reLaunch(`/pages/order/detail/index?id=${encodeURIComponent(orderId)}`);
  await flow.waitRoute('pages/order/detail/index');
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.order && current.workflowActions ? current : null;
  }, { timeout: 45000, interval: 700, label: '工单详情加载' });
  const page = await flow.page();
  const staffQaCards = await page.$$('.owner-qa-item');
  if (staffQaCards.length) throw new Error('商家端仍展示车主问答代答卡片');
  if (s.ownerQuestions !== undefined || s.ownerQuestionPending !== undefined) {
    throw new Error('商家端页面仍加载车主问答数据');
  }
  flow.log('staff-owner-qa-handoff-removed', { orderId });
  await flow.screenshot('306-staff-no-owner-qa-handoff');
}

async function main() {
  let flow;
  try {
    flow = await RealFlow.connect();
    const context = loadContext();
    await caseSections(flow, context);
    await caseAutoMask(flow);
    await ownerQa(flow, context);
    await flow.saveReport({ status: 'case-and-owner-qa-passed', context: loadContext() });
    console.log('CASE_AND_OWNER_QA_OK');
  } catch (error) {
    console.error('CASE_AND_OWNER_QA_FAILED', error.stack || error);
    if (flow) {
      const state = await flow.state().catch(() => null);
      fs.writeFileSync(path.join(EVIDENCE_DIR, 'case-owner-qa-failure.json'), JSON.stringify({
        message: error.message,
        state
      }, null, 2));
      await flow.screenshot('399-case-owner-qa-failure').catch(() => {});
    }
    process.exitCode = 1;
  } finally {
    if (flow) {
      await flow.restoreChooseMedia().catch(() => {});
      flow.disconnect();
    }
  }
}

main();
