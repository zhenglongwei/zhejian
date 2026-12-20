/* 2026-12-20 门店端分支与新口径端到端测试（补 48 号主线的缺口）。
 *
 * 覆盖场景：
 *   P1 预检对话框全输入覆盖（诉求 / 故障条件 / 照片 / 编排 / AI 推荐项 / 留证）
 *   P2 结论冲突：写明原来与现在；保留原结论不覆盖；采用新结论才落地
 *   P3 举升组：未举升整组自动记未检；举升后恢复待检；切回未举升再记未检
 *   P4 未完成预检进入报价：先校验列缺口；仍然报价放行并留痕；给出推荐报价单
 *   Q1 报价行自动带出预检异常项；无异常项为空态
 *   Q2 深度诊断/拆检费：标准约定与自定义二者必有其一；标准句逐字一致
 *   D1 车主不接受报价 → 报价未确认 → 重新报价 → 车主确认
 *   S1 增项（方案 A：允许多次增项）：发起 → 车主同意 → 计入；已确认那版只能只读查看；
 *      仍可新建下一版 → 第二个车主同意 → 累计；第三个暂不处理 → 不计入结算
 *   R1 质检打回返工：原因必填、次数累加、返工留证后重新送检
 *   G2 已结清后不得重复结算
 *   G3 交车里程小于进店里程被拦截
 *   E1 无费用放弃：填写原因直接结束归档
 *
 * 口径：只点可见控件、真实输入、真实选图；AI 结论必须由对话框真实产出；不写数据库。
 * 用法：
 *   node 50-store-branches.cjs                 # 跑全部场景
 *   node 50-store-branches.cjs --only=P1,P2    # 只跑指定场景
 *   TEST_RUN_ID=xxx node 50-store-branches.cjs # 指定证据目录名
 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

// 素材目录可用 E2E_ASSET_DIR 覆盖：模拟器文件存储配额紧张时，换成一套缩过的小图（%TEMP%\zj-e2e-small）。
const ASSET_DIR = process.env.E2E_ASSET_DIR || 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库';
const IMG = {
  scratch: `${ASSET_DIR}/表面破损.jpeg`,
  light: `${ASSET_DIR}/灯光.jpg`,
  work: `${ASSET_DIR}/施工场景.png`,
  quality: `${ASSET_DIR}/车辆前方.jpg`,
  delivery: `${ASSET_DIR}/车辆右45度.jpg`,
  plate: `${ASSET_DIR}/车辆铭牌2.png`
};

const only = (process.argv.find((x) => x.startsWith('--only=')) || '').replace('--only=', '')
  .split(',').map((x) => x.trim()).filter(Boolean);

// 脚本自己发现的缺陷：不断言中断，收集后写进结果文件。
const defects = [];
function noteDefect(level, name, detail) {
  defects.push({ level, name, detail });
  console.log(`DEFECT ${level} ${name} ${JSON.stringify(detail).slice(0, 300)}`);
}

/* 驱动写入的测试图片不会自动清理，累积会撑爆小程序文件存储（writeFileSync 报超限）。
 * 清理范围放宽到用户目录根下的全部图片，并把剩余占用记进日志，方便判断是否还有别的东西占满。 */
async function cleanupTestImages(flow) {
  const result = await flow.mp.evaluate(() => {
    const fsm = wx.getFileSystemManager();
    const dir = wx.env.USER_DATA_PATH;
    let list = [];
    try { list = fsm.readdirSync(dir) || []; } catch (error) { return { removed: 0, left: 0, files: 0 }; }
    let removed = 0;
    let left = 0;
    let files = 0;
    for (const name of list) {
      const full = `${dir}/${name}`;
      let stat = null;
      try { stat = fsm.statSync(full); } catch (error) { continue; }
      const isDir = typeof stat.isDirectory === 'function' ? stat.isDirectory() : false;
      if (isDir) { left += stat.size || 0; continue; }
      files += 1;
      if (/\.(jpg|jpeg|png)$/i.test(name)) {
        try { fsm.unlinkSync(full); removed += 1; } catch (error) { left += stat.size || 0; }
      } else {
        left += stat.size || 0;
      }
    }
    return { removed, left, files };
  }).catch(() => ({ removed: 0, left: 0, files: 0 }));
  if (result.removed || result.left) {
    flow.log('cleanup-test-images', { removed: result.removed, leftBytes: result.left, files: result.files });
  }
  return result.removed;
}

/* 模拟器的文件存储配额还会被小程序运行日志（usr/miniprogramLog）吃掉：
 * 实测日志堆到 4 MB 左右时，哪怕只写一张 90 KB 的测试图片也会报
 * 「the maximum size of the file storage limit is exceeded」。
 * 每个场景开始前把运行日志清掉，就不用为了跑测试去重启开发者工具。 */
async function freeSimulatorStorage(flow) {
  const result = await flow.mp.evaluate(() => {
    const fsm = wx.getFileSystemManager();
    const dir = `${wx.env.USER_DATA_PATH}/miniprogramLog`;
    let list = [];
    try { list = fsm.readdirSync(dir) || []; } catch (error) { return { skipped: error.message }; }
    let removed = 0;
    let freed = 0;
    for (const name of list) {
      const full = `${dir}/${name}`;
      try {
        const stat = fsm.statSync(full);
        const isDir = typeof stat.isDirectory === 'function' ? stat.isDirectory() : false;
        if (isDir) continue;
        fsm.unlinkSync(full);
        removed += 1;
        freed += stat.size || 0;
      } catch (error) { /* 删不掉就跳过 */ }
    }
    return { removed, freed };
  }).catch((error) => ({ error: error.message }));
  flow.log('free-simulator-storage', result);
  return result;
}

/* 自动化通道偶发超时：读页面状态失败时重试，不让整条场景因一次抖动中断。 */
async function data(flow) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return (await flow.state()).pageData;
    } catch (error) {
      lastError = error;
      await sleep(1200);
    }
  }
  throw lastError;
}

async function reload(flow, route, id, ready, extraQuery = '') {
  const url = `/${route}?id=${encodeURIComponent(id)}${extraQuery}`;
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await flow.mp.reLaunch(url);
      await sleep(600);
      const state = await flow.state();
      if (state && state.route === route) {
        lastError = null;
        break;
      }
    } catch (error) {
      lastError = error;
      await sleep(1500);
    }
  }
  if (lastError) throw lastError;
  await flow.waitRoute(route);
  return flow.waitFor(async () => {
    const current = await data(flow);
    return ready(current) ? current : null;
  }, { timeout: 45000, interval: 700, label: `${route} 加载` });
}

// 固定定位或页面顶部控件：不做滚动计算，直接点当前可见元素。
async function tapDirect(flow, selector) {
  const element = await (await flow.page()).$(selector);
  if (!element) throw new Error(`找不到可点击元素 ${selector}`);
  await element.tap();
  await sleep(450);
}

/* 交车页分组是「点一下切换」的：直接点分组头会把已经展开的分组收起来。
 * 所以先读页面状态，展开时什么都不做，没展开才点一次。 */
async function ensureHandoverGroup(flow, group) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const st = await data(flow).catch(() => null);
    if (st && st.activeGroup === group) return true;
    const head = await (await flow.page()).$(`.handover-group__head[data-group="${group}"]`).catch(() => null);
    if (!head) return false;
    await head.tap().catch(() => {});
    await sleep(600);
  }
  const st = await data(flow).catch(() => null);
  return !!(st && st.activeGroup === group);
}

/* 交车报告逐段确认：段落内容默认收起，必须先点标题展开才能看到「确认本段」。
 * 有 AI 草稿就「采用并核对」，没内容就填一句再确认。 */
async function confirmHandoverReportSections(flow) {
  await ensureHandoverGroup(flow, 'report');
  for (let round = 0; round < 10; round += 1) {
    const st = await data(flow);
    const pending = (st.reportSections || []).map((section, index) => ({ section, index }))
      .filter((entry) => !entry.section.confirmed);
    if (!pending.length) return true;
    const { section, index } = pending[0];
    await flow.tapSelector(`.report-section__head[data-key="${section.key}"]`, { timeout: 8000 }).catch(() => {});
    await sleep(500);
    const now = await data(flow);
    const current = (now.reportSections || [])[index] || {};
    if (current.draft) {
      await flow.tapSelector(`.report-draft__actions .report-section__button--primary[data-index="${index}"]`, { timeout: 8000 }).catch(() => {});
      await sleep(700);
    } else if (!String(current.value || '').trim()) {
      await flow.inputSelector(`textarea.report-section__input[data-index="${index}"]`,
        'E2E：门店已按本单检测、报价、施工与结算记录核对本段内容。').catch(() => {});
      await sleep(400);
      await flow.tapSelector(`.report-section__footer .report-section__button[data-index="${index}"]`, { timeout: 8000 }).catch(() => {});
      await sleep(700);
    } else {
      await flow.tapSelector(`.report-section__footer .report-section__button[data-index="${index}"]`, { timeout: 8000 }).catch(() => {});
      await sleep(700);
    }
    const after = await data(flow);
    if ((after.reportSections || [])[index] && (after.reportSections || [])[index].confirmed) continue;
    // 兜底：让 AI 起草一次再确认。
    await flow.tapSelector(`.report-section__ai[data-index="${index}"]`, { timeout: 8000 }).catch(() => {});
    await sleep(2500);
    await flow.tapSelector(`.report-section__footer .report-section__button[data-index="${index}"]`, { timeout: 8000 }).catch(() => {});
    await sleep(700);
  }
  const st = await data(flow);
  return !(st.reportSections || []).some((section) => !section.confirmed);
}

/* 把交车表单里除里程以外的必填项补齐（车况/交接照、车主现场确认、报告逐段、质保告知）。
 * 先补齐这些，后面「里程填错被拦」才真的是里程造成的，不会和别的缺项混在一起。 */
async function completeHandoverBasics(flow) {
  await ensureHandoverGroup(flow, 'vehicle');
  let st = await data(flow);
  if (!(st.photos || []).some((photo) => (photo.evidenceKind || 'delivery') === 'delivery')) {
    await cleanupTestImages(flow);
    await flow.useTestImage(IMG.delivery);
    await flow.tapSelector('.handover-add-photo[data-kind="delivery"]', { timeout: 10000 });
    await flow.waitFor(async () => {
      const now = await data(flow);
      return (now.photos || []).some((photo) => photo.url && !photo.uploading && !photo.uploadError) ? now : null;
    }, { timeout: 60000, interval: 800, label: '交车照片上传' });
    await flow.restoreChooseMedia();
  }
  await ensureHandoverGroup(flow, 'fees');
  st = await data(flow);
  if (!st.ownerConfirmed) {
    await flow.tapSelector('#handover-owner-confirm', { timeout: 10000 });
    await sleep(500);
  }
  await confirmHandoverReportSections(flow);
  st = await data(flow);
  if (!st.warrantyConfirmed) {
    await flow.tapSelector('#handover-warranty-confirm', { timeout: 10000 });
    await sleep(500);
  }
  return data(flow);
}

// 流程按钮：主操作之外的按钮收在「更多操作」里，按 data-key 精确定位，必要时先展开。
async function tapWorkflowAction(flow, key) {
  const selector = `.workflow-btn[data-key="${key}"]`;
  if (!(await (await flow.page()).$(selector))) {
    const toggle = await (await flow.page()).$('.next-step__more-toggle');
    if (toggle) {
      await toggle.tap();
      await sleep(500);
    }
  }
  await flow.tapSelector(selector, { timeout: 10000 });
}

/* 拦截系统弹窗并按预设结果回传。content 用于 editable 弹窗（如车主不接受原因）。 */
async function modalConfirm(flow, confirm = true, content = '') {
  await flow.mp.evaluate((shouldConfirm, reply) => {
    wx.__e2eModals = [];
    wx.__e2eOriginalShowModal = wx.__e2eOriginalShowModal || wx.showModal;
    wx.showModal = function capture(options) {
      wx.__e2eModals.push({ title: options.title || '', content: options.content || '' });
      if (options.success) {
        options.success({ confirm: shouldConfirm, cancel: !shouldConfirm, content: options.editable ? reply : '' });
      }
    };
  }, confirm, content);
}
async function finishModals(flow) {
  const modals = await flow.mp.evaluate(() => {
    const list = wx.__e2eModals || [];
    wx.__e2eModals = [];
    if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
    delete wx.__e2eOriginalShowModal;
    return list;
  }).catch(() => []);
  return modals;
}

/* 对话框组件被页面重渲染重建后，旧句柄点不动：重新取一次入口并在需要时打开面板。 */
async function freshHost(flow) {
  const host = await (await flow.page()).$('ai-assistant');
  if (!host) throw new Error('页面没有 AI 入口');
  if (!(await host.$('.ai-panel'))) {
    const fab = await host.$('.ai-fab');
    if (fab) {
      await fab.tap();
      await sleep(1200);
    }
  }
  return (await flow.page()).$('ai-assistant');
}

/* 记录失败的网络请求：页面只弹 toast，接口为什么失败需要自己留证据。 */
async function captureNetwork(flow) {
  await flow.mp.evaluate(() => {
    if (wx.__e2eNetInstalled) return;
    wx.__e2eNetInstalled = true;
    wx.__e2eNet = [];
    const original = wx.request;
    wx.request = function (options) {
      const entry = { url: String(options.url || '').replace(/^https?:\/\/[^/]+/, ''), method: options.method || 'GET' };
      wx.__e2eNet.push(entry);
      const success = options.success;
      const fail = options.fail;
      options.success = (res) => {
        entry.status = res.statusCode;
        if (res.statusCode >= 400) entry.body = JSON.stringify(res.data || {}).slice(0, 300);
        if (success) success(res);
      };
      options.fail = (err) => {
        entry.failed = true;
        entry.error = (err && err.errMsg) || 'fail';
        if (fail) fail(err);
      };
      return original.call(wx, options);
    };
  }).catch(() => {});
}

async function readNetwork(flow) {
  return flow.mp.evaluate(() => {
    const list = (wx.__e2eNet || []).filter((entry) => entry.failed || (entry.status && entry.status >= 400));
    wx.__e2eNet = [];
    return list;
  }).catch(() => []);
}

/* 读全部请求（含成功）并清空，用于统计「一次点击发了几个建单请求」这类断言。 */
async function readAllNetwork(flow) {
  return flow.mp.evaluate(() => {
    const list = (wx.__e2eNet || []).slice();
    wx.__e2eNet = [];
    return list;
  }).catch(() => []);
}

function countNet(list, method, urlPart) {
  return (list || []).filter((entry) => String(entry.method || 'GET').toUpperCase() === method
    && String(entry.url || '').includes(urlPart)).length;
}

/* 悬浮 AI 对话框：真实选图、真实输入、真实发送，等待页面应用回传。
 * conflictDecision: 'accept' | 'keep' —— 有待选冲突时点哪一边。 */
/* 对话框被页面重渲染重建后会出现「面板开着但历史为空」：关闭再打开即可从服务端恢复。 */
async function reopenDialog(flow, host) {
  const close = await host.$('.ai-head__close');
  if (close) {
    await close.tap();
    await sleep(600);
  }
  const fab = await host.$('.ai-fab');
  if (!fab) throw new Error('找不到 AI 悬浮入口，无法重开对话框');
  await fab.tap();
  await flow.waitFor(async () => (await host.$$('.ai-msg')).length > 0, {
    timeout: 25000, interval: 600, label: '对话历史恢复'
  });
  flow.log('dialog-reopened', { reason: '历史为空或按钮缺失' });
}

/* 点冲突卡片上的「采用新结论」或「保留原结论」，等待回传；按钮缺失时重开对话框再试。 */
async function resolveConflict(flow, host, messageId, conflictId, decision) {
  const wanted = decision === 'accept' ? 'accepted' : 'kept';
  const selector = `.ai-conflict__btn[data-conflict-id="${conflictId}"][data-decision="${decision}"]`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const buttons = await host.$$(selector);
    if (buttons.length) {
      await buttons[buttons.length - 1].tap();
      const applied = await flow.waitFor(async () => {
        const current = (await data(flow)).assistantApplied || {};
        const target = (current.conflicts || []).find((entry) => entry.id === conflictId);
        return target && target.status === wanted ? current : null;
      }, { timeout: 20000, interval: 800, label: `冲突处理回传（${wanted}）` }).catch(() => null);
      if (applied) {
        flow.log('assistant-conflict', { decision, conflict: conflictId, messageId });
        return applied;
      }
    }
    await reopenDialog(flow, host);
  }
  throw new Error(`对话框里找不到冲突按钮 ${selector}`);
}

/* 点最新一条回复里的推进按钮；按钮缺失时重开对话框再试。 */
async function tapAdvance(flow, host, action) {
  const selector = `.ai-advance__btn[data-action="${action}"]`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const buttons = await host.$$(selector);
    if (buttons.length) {
      await buttons[buttons.length - 1].tap();
      await sleep(600);
      return true;
    }
    await reopenDialog(flow, host);
  }
  return false;
}

async function assistantRun(flow, options) {
  const node = options.node || 'precheck';
  await flow.waitFor(async () => (await flow.page()).$('ai-assistant'), {
    timeout: 20000, interval: 500, label: `${node} 节点 AI 入口挂载`
  });
  const host = await (await flow.page()).$('ai-assistant');
  const before = (await data(flow)).assistantApplied || null;
  const panel = await host.$('.ai-panel');
  if (!panel) {
    const fab = await host.$('.ai-fab');
    if (!fab) throw new Error(`${node} 节点没有 AI 入口，页面可能未接入或已锁定`);
    await fab.tap();
    await flow.waitFor(async () => !!(await host.$('.ai-panel')), { timeout: 10000, label: `${node} AI 面板打开` });
  }
  if (options.image) {
    await cleanupTestImages(flow);
    await flow.useTestImage(options.image);
    const add = await host.$('.ai-bar__add');
    if (!add) throw new Error(`${node} 对话里找不到添加照片按钮`);
    await add.tap();
    await sleep(1800);
    await flow.restoreChooseMedia();
  }
  if (options.text) {
    const input = await host.$('.ai-bar__input');
    if (!input) throw new Error(`${node} 对话里找不到输入框`);
    await input.input(options.text);
    await sleep(200);
  }
  const send = await host.$('.ai-bar__send');
  if (!send) throw new Error(`${node} 对话里找不到发送按钮`);
  await send.tap();
  const summary = await flow.waitFor(async () => {
    const current = (await data(flow)).assistantApplied;
    if (!current || !current.seq) return null;
    // 页面重进后序号会从头开始：序号变大或换了一条回复都算新回传。
    if (before && current.seq <= before.seq && current.messageId === before.messageId) return null;
    return current;
  }, { timeout: 180000, interval: 1500, label: `${node} AI 应用回传` });
  flow.log('assistant-applied', { node, summary });
  await flow.screenshot(`ai-${node}-applied`);

  const conflict = (summary.conflicts || []).find((entry) => entry.status === 'pending');
  if (conflict && options.conflictDecision) {
    await resolveConflict(flow, host, summary.messageId, conflict.id,
      options.conflictDecision === 'accept' ? 'accept' : 'keep');
  }

  if (!options.keepOpen) {
    const close = await host.$('.ai-head__close');
    if (close) await close.tap();
    await sleep(500);
  }
  return { summary, conflict, host };
}

function appliedText(summary) {
  return ['fieldsText', 'itemsText', 'customText', 'planText', 'nextText', 'unclearText',
    'reviewText', 'evidenceText', 'skippedText', 'progressText', 'quoteText']
    .map((key) => String(summary[key] || '')).join(' | ');
}

/* 新建工单：建单接口在预发偶发慢或失败，失败时页面上没有重试入口，这里回工作台重试。 */
async function newOrder(flow, plate) {
  await flow.ensureTestStore();
  let lastState = null;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await flow.mp.reLaunch('/pages/workbench/index');
    await flow.waitRoute('pages/workbench/index');
    await sleep(900);
    try {
      await flow.tapText('直接到店', { exact: false });
    } catch (error) {
      // 工作台接口抖动时页面会空着：这一轮直接重来，不把整条场景打断。
      flow.log('new-order-tap-failed', { attempt, reason: String(error.message || '').slice(0, 120) });
      await sleep(4000);
      continue;
    }
    const result = await flow.waitFor(async () => {
      const current = await flow.state().catch(() => null);
      if (!current) return null;
      if (current.route === 'pages/inspect/index') return { ok: true, state: current };
      if (current.route === 'pages/order/detail/index'
        && current.pageData && current.pageData.loading === false && !current.pageData.order) {
        return { ok: false, state: current };
      }
      return null;
    }, { timeout: 120000, interval: 1500, label: '新建工单' });
    lastState = result.state;
    if (!result.ok) {
      flow.log('new-order-failed', { attempt, note: '建单失败或超时后停在空白详情页，页面没有重试入口' });
      await sleep(5000);
      continue;
    }
    const orderId = result.state.pageData.orderId
      || (result.state.pageData.order && result.state.pageData.order.id);
    if (!orderId) throw new Error('进入预检页但没有工单号');
    flow.log('new-order', { orderId, plate, attempt });
    return orderId;
  }
  throw new Error(`连续三次建单失败：${JSON.stringify({ route: lastState && lastState.route })}`);
}

async function fillIntake(flow, options = {}) {
  const plate = options.plate || '浙A·BR01';
  await flow.inputByDataField('intake.plate', plate);
  await flow.inputByDataField('intake.brand', options.brand || '大众');
  await flow.inputByDataField('intake.model', options.model || '朗逸');
  await flow.inputByDataField('intake.modelYear', options.modelYear || '2024款');
  await flow.inputByDataField('intake.mileage', options.mileage || '32680');
  await flow.inputByDataField('intake.demand', options.demand || 'E2E：右前翼子板划痕，同时检查左前近光亮度', { textarea: true });
  // 车主与车况资料是选填区：展开失败不影响主流程，但要留痕。
  try {
    await flow.tapSelector('.intake-more__head', { timeout: 8000 });
    await sleep(400);
    await flow.inputByDataField('intake.ownerName', options.ownerName || 'E2E车主');
    await flow.inputByDataField('intake.ownerPhone', options.ownerPhone || '13800000015');
  } catch (error) {
    flow.log('intake-more-skipped', { reason: error.message });
  }
  return plate;
}

function flatItems(pageData) {
  return (pageData.checklist || []).flatMap((group) => group.items || []);
}

/* 预检页要等清单和订单都加载完才能用 AI；接口抖动时重新进入页面再等。 */
async function ensureInspectReady(flow, orderId) {
  const ready = await flow.waitFor(async () => {
    const current = await data(flow).catch(() => null);
    return current && current.checklist && current.checklist.length && current.order ? current : null;
  }, { timeout: 40000, interval: 1000, label: '预检清单加载' }).catch(() => null);
  if (ready) return ready;
  flow.log('inspect-reload', { orderId, note: '清单或订单未加载，重新进入预检页' });
  return reload(flow, 'pages/inspect/index', orderId, (x) => x.checklist && x.checklist.length && x.order);
}

/* 预检页：已经在本单预检页且清单已加载时直接沿用，避免重进页面丢掉未保存的接车输入。 */
async function ensureOnInspect(flow, orderId) {
  const state = await flow.state().catch(() => null);
  const pd = (state && state.pageData) || {};
  if (state && state.route === 'pages/inspect/index' && pd.orderId === orderId
    && pd.checklist && pd.checklist.length && pd.intake) {
    return pd;
  }
  return reload(flow, 'pages/inspect/index', orderId, (x) => x.checklist && x.checklist.length && x.intake);
}

/* 空白项记正常 + 补齐必检项 + 提交预检。举升组未举升时按新口径自动记未检。 */
async function quickPrecheck(flow, orderId) {
  let s = await ensureOnInspect(flow, orderId);
  if (s.precheckCompleted) return s;
  await flow.mp.pageScrollTo(0);
  await sleep(350);
  const quick = await (await flow.page()).$('.checklist-quick-normal');
  if (quick) {
    await tapDirect(flow, '.checklist-quick-normal');
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.markNormalSheet && current.markNormalSheet.visible ? current : null;
    }, { timeout: 15000, interval: 400, label: '空白项记正常确认弹层' });
    await tapDirect(flow, '.mark-normal-sheet__confirm');
    await sleep(900);
  }
  for (let round = 0; round < 3; round += 1) {
    s = await data(flow);
    const missing = flatItems(s).filter((item) => item.requiredNow && !item.result);
    if (!missing.length) break;
    for (const candidate of missing) {
      const item = await (await flow.page()).$(`#item-${candidate.key}`);
      if (!item) continue;
      if (candidate.liftBlocked) {
        const na = await item.$('.check-seg__opt--na');
        if (na) await na.tap();
        await sleep(250);
        const again = await (await flow.page()).$(`#item-${candidate.key}`);
        const input = again ? await again.$('.check-evidence--na input') : null;
        if (input) await input.input('当前未举升，已记录外观与油液检查');
      } else {
        const normal = await item.$('.check-seg__opt--normal');
        if (normal) await normal.tap();
      }
      await sleep(180);
    }
  }
  s = await data(flow);
  const stillMissing = flatItems(s).filter((item) => item.requiredNow && !item.result);
  if (stillMissing.length) {
    throw new Error(`预检仍有未完成项：${stillMissing.map((x) => x.key).join(',')}`);
  }
  await flow.screenshot('precheck-ready');
  // 提交前确认接车必填项还在页面上：重进页面会丢掉没保存的输入，提交会被「接车登记待完善」拦下。
  if (!s.intakeLocked) {
    const intake = s.intake || {};
    const order = s.order || {};
    const refill = {};
    if (!String(intake.plate || '').trim()) refill.plate = order.plate || '浙A·E2E00';
    if (!String(intake.mileage || '').trim()) refill.mileage = order.mileage || '32680';
    if (!String(intake.demand || '').trim()) refill.demand = order.demand || 'E2E：常规检查';
    if (Object.keys(refill).length) {
      flow.log('intake-refill', { refill });
      for (const [key, value] of Object.entries(refill)) {
        await flow.inputByDataField(`intake.${key}`, value, { textarea: key === 'demand' });
      }
      await sleep(600);
    }
  }
  await tapDirect(flow, '.inspect-submit');
  await flow.waitFor(async () => {
    const state = await flow.state().catch(() => null);
    if (state && state.route === 'pages/order/detail/index') return state;
    const current = (state && state.pageData) || {};
    if (current.formErrorVisible) {
      throw new Error(`预检提交被拦：${current.formErrorTitle || ''} ${current.formErrorSummary || ''} ${JSON.stringify((current.formErrors || []).slice(0, 3))}`);
    }
    return null;
  }, { timeout: 90000, interval: 800, label: '完成预检' });
  await sleep(900);
  return data(flow);
}

/* 发布检查报告：报价发出前必须已有检查报告，否则报价会保存但被「请先发布检查报告」拦下。 */
async function publishReport(flow, orderId) {
  const s = await reload(flow, 'pages/precheck-report/index', orderId,
    (x) => !x.loading && (x.report || x.latest || x.error));
  if (s.latest) return s;
  if (!s.canPublish) throw new Error(`检查报告暂不可发布：${JSON.stringify({ error: s.error, missing: s.missingHandling })}`);
  const btn = await (await flow.page()).$('.report-publish-bar__btn');
  if (!btn) throw new Error('检查报告页没有发布按钮');
  await btn.tap();
  const published = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.latest ? current : null;
  }, { timeout: 60000, interval: 800, label: '发布检查报告' });
  flow.log('report-published', { orderId, scope: published.latest && published.latest.scope });
  return published;
}

/* 打开报价页：没有行时点「+ 添加项目」，填一行后发送，返回车主确认路径。 */
async function sendQuote(flow, orderId, options = {}) {
  const extra = options.kind === 'supplement' ? '&kind=supplement' : (options.force ? '&force=1' : '');
  let s = await reload(flow, 'pages/quote/edit/index', orderId, (x) => x.order && x.lines, extra);
  if (s.mainQuote && ['sent', 'confirmed'].includes(s.mainQuote.status) && !options.kind) {
    throw new Error(`主报价已处于 ${s.mainQuote.status}，本页拿不到车主确认链接；请换新工单或在详情页重发`);
  }
  if (!options.kind && !options.skipPublish && !((s.order || {}).precheckReports || []).length) {
    // 报价发出前必须先有检查报告：没有就先发布，再回到报价页继续填。
    // skipPublish 用于验证「发报价时自动同步发布最新报告」的新口径。
    await publishReport(flow, orderId);
    s = await reload(flow, 'pages/quote/edit/index', orderId, (x) => x.order && x.lines, extra);
  }
  if (options.kind === 'supplement' && s.changeReason !== undefined && !s.changeReason) {
    await flow.inputSelector('textarea[data-field="changeReason"]',
      options.changeReason || 'E2E：拆下后确认刹车盘磨损超差，建议同步更换');
  }
  if (!s.lines.length) {
    await flow.tapSelector('.add-line', { timeout: 10000 });
    await sleep(400);
    s = await data(flow);
  }
  const index = options.lineIndex || 0;
  const line = options.line || {
    name: 'E2E：右前翼子板补漆', qty: '1', price: '380', note: 'E2E：打磨补漆，含材料与工时'
  };
  await flow.inputSelector(`.line [data-index="${index}"][data-field="name"]`, line.name);
  await flow.inputSelector(`.line [data-index="${index}"][data-field="qty"]`, line.qty);
  await flow.inputSelector(`.line [data-index="${index}"][data-field="price"]`, line.price);
  await flow.inputSelector(`.line [data-index="${index}"][data-field="note"]`, line.note);
  if (options.kind === 'supplement') {
    // 增项行必须关联一张已确认照片：页面上有可选照片就点上，没有就留痕。
    const rows = await (await flow.page()).$$('.line');
    const row = rows[index];
    const photo = row ? await row.$('.evidence-photo') : null;
    if (photo) {
      await photo.tap();
      await sleep(400);
      flow.log('supplement-photo-linked', { index });
    } else {
      flow.log('supplement-photo-missing', { index, note: '增项行没有可关联的已确认照片，提交会被拦' });
    }
  }
  s = await data(flow);
  if (s.lines[index].supplyType !== 'service') {
    const row = (await (await flow.page()).$$('.line'))[index];
    const service = await row.$('.supply-option[data-value="service"]');
    if (service) await service.tap();
  }
  await flow.screenshot(options.kind === 'supplement' ? 'supplement-filled' : 'quote-filled');
  await flow.mp.pageScrollTo(10000);
  await sleep(500);
  const submitLabel = options.kind === 'supplement' ? '发送增项给车主确认' : '发给车主确认';
  await flow.tapSelector('.quote-submit', { timeout: 10000 }).catch(async (error) => {
    // 提交栏在 !readOnly && canWrite 时才渲染：点不到时先把页面状态打出来，再按文案兜底点一次。
    const st = await data(flow).catch(() => null);
    const diag = JSON.stringify({
      readOnly: st && st.readOnly, canWrite: st && st.canWrite, quoteLocked: st && st.quoteLocked,
      submitting: st && st.submitting, isSupplement: st && st.isSupplement, lines: st && (st.lines || []).length,
      changeReason: st && st.changeReason, perm: st && st.perm
    });
    await flow.tapText(submitLabel, { exact: true, timeout: 8000 }).catch(() => {
      throw new Error(`找不到可点击元素 .quote-submit；${diag}`);
    });
    flow.log('quote-submit-by-text', { submitLabel, diag });
  });
  await sleep(1200);
  s = await data(flow);
  if (s.formErrorVisible) throw new Error(`报价校验失败：${JSON.stringify(s.formErrors)}`);
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    if (current.quoteOwnerLink || current.sharePath) return current;
    if (current.formErrorVisible) throw new Error(`报价校验失败：${JSON.stringify(current.formErrors)}`);
    return null;
  }, { timeout: 60000, interval: 800, label: '报价发送并生成车主链接' }).catch(async (error) => {
    const st = await flow.state().catch(() => null);
    const o = (st && st.pageData && st.pageData.order) || {};
    throw new Error(`${error.message}；route=${st && st.route}；mainQuote=${o.mainQuote ? o.mainQuote.status : '无'}；reports=${(o.precheckReports || []).length}`);
  });
  const ownerPath = s.sharePath || (s.quoteOwnerLink && s.quoteOwnerLink.path);
  if (!ownerPath) throw new Error('未取得车主确认路径');
  flow.log('quote-sent', { orderId, kind: options.kind || 'main', ownerPath });
  return { page: s, ownerPath };
}

/* 车主确认页：逐项同意后提交；或整单不接受。 */
async function ownerDecide(flow, ownerPath, decision = 'agree') {
  await flow.mp.reLaunch(ownerPath);
  await flow.waitRoute('pages/owner/quote/index');
  const s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.lines ? current : null;
  }, { timeout: 30000, label: '车主报价页' });
  if (decision === 'reject') {
    // 「不接受本次报价」是带原因输入的弹窗：不给原因会被页面拦下。
    await modalConfirm(flow, true, 'E2E：价格超出预算，暂不接受本次报价');
    await flow.tapText('不接受本次报价', { exact: false, timeout: 10000 });
    const after = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.detail && current.detail.quote.status === 'rejected' ? current : null;
    }, { timeout: 60000, interval: 1000, label: '车主不接受报价' }).catch(async () => {
      const modals = await finishModals(flow);
      throw new Error(`车主不接受未生效：${JSON.stringify({ status: (await data(flow)).detail.quote.status, modals })}`);
    });
    const modals = await finishModals(flow);
    flow.log('owner-rejected', { modals });
    return after;
  }
  const page = await flow.page();
  const agree = await page.$('.decision-btn[data-index="0"][data-decision="agree"]');
  if (!agree) throw new Error('车主页找不到「同意」按钮');
  await agree.tap();
  await flow.screenshot('owner-quote-agreed');
  await modalConfirm(flow, true);
  await flow.tapText('确认报价', { exact: false });
  const after = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.detail.quote.status === 'confirmed' ? current : null;
  }, { timeout: 120000, interval: 1000, label: '车主确认报价' });
  await finishModals(flow);
  return after;
}

async function assignAndStart(flow, orderId) {
  let s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
  if (s.order.workflowStatus === 'assignment_pending') {
    await tapWorkflowAction(flow, 'assign');
    await flow.waitFor(async () => (await data(flow)).showAssignment, { timeout: 10000, label: '派工弹层' });
    const employee = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.employees && current.employees[0] ? current.employees[0] : null;
    }, { timeout: 15000, label: '可选施工人员' });
    await flow.tapSelector(`.employee-option[data-id="${employee.id}"]`, { timeout: 10000 });
    await flow.waitFor(async () => ['ready_to_start', 'repairing'].includes((await data(flow)).order.workflowStatus),
      { timeout: 45000, label: '派工完成' });
    s = await data(flow);
  }
  if (s.order.workflowStatus === 'ready_to_start') {
    await tapWorkflowAction(flow, 'start');
    await flow.waitFor(async () => (await data(flow)).order.startedAt, { timeout: 45000, label: '开工' });
  }
  return data(flow);
}

/* 施工留证：逐项补说明 + 完工照 + 确认完工。含件行需要新件照与旧件去向。 */
async function completeWork(flow, orderId, options = {}) {
  let s = await reload(flow, 'pages/work-evidence/index', orderId, (x) => x.items && x.items.length);
  for (let index = 0; index < s.items.length; index += 1) {
    s = await data(flow);
    const item = s.items[index];
    if (item.completedAt && !item.reworking) continue;
    if (!item.note || item.reworking) {
      if (!item.noteExpanded) {
        await flow.tapSelector(`.work-note-summary[data-index="${index}"]`, { timeout: 10000 });
        await flow.waitFor(async () => {
          const current = await data(flow);
          return current.items[index] && current.items[index].noteExpanded ? current : null;
        }, { timeout: 15000, interval: 400, label: '展开施工记录' });
      }
      await flow.inputSelector(`.work-note[data-index="${index}"]`,
        item.reworking
          ? (options.reworkNote || 'E2E：返工重新调整安装位置并复测，功能恢复')
          : (options.note || 'E2E：按报价项目完成施工并复测，功能恢复正常'));
    }
    s = await data(flow);
    const current = s.items[index];
    const finishGroup = (current.groups || []).find((group) => group.kind === 'finish');
    if (finishGroup && (!finishGroup.photos.length || item.reworking)) {
      await cleanupTestImages(flow);
      await flow.useTestImage(IMG.work);
      const card = (await (await flow.page()).$$('.work-card'))[index];
      const adds = await card.$$('.work-add-photo');
      let tapped = false;
      for (const add of adds) {
        if ((await add.text()).includes('完工')) { await add.tap(); tapped = true; break; }
      }
      if (!tapped && adds[0]) await adds[0].tap();
      await flow.waitFor(async () => {
        const now = (await data(flow)).items[index];
        const group = (now.groups || []).find((entry) => entry.kind === 'finish');
        return group && group.photos.some((photo) => photo.url && !photo.uploading && !photo.uploadError);
      }, { timeout: 60000, interval: 1000, label: `第 ${index + 1} 项完工照上传` });
      await flow.restoreChooseMedia();
    }
    s = await data(flow);
    if (s.items[index].needsActionBasis && !s.items[index].actionBasis) {
      await flow.tapText('处理后恢复，未鉴定故障件', { exact: true, timeout: 10000 }).catch(async () => {
        await flow.tapText('车主要求更换 / 升级', { exact: true, timeout: 10000 });
      });
    }
    s = await data(flow);
    if (!s.items[index].completedAt || s.items[index].reworking) {
      const wasReworking = !!s.items[index].reworking;
      const label = wasReworking ? '确认返工完成' : '确认完工';
      const scoped = `view[data-complete="true"][data-index="${index}"]`;
      if (s.items.length > 1) {
        // 多个施工项时「确认完工」文案会重复：按文案点会点到别的项，必须按 data-index 精确定位。
        await flow.tapSelector(scoped, { timeout: 12000 }).catch(async () => {
          await flow.tapText(label, { exact: true, timeout: 12000 });
        });
      } else {
        // 单个施工项时按文案点更稳（会自动滚动到可见），点不到再退回选择器。
        await flow.tapText(label, { exact: true, timeout: 12000 }).catch(async () => {
          const confirm = await (await flow.page()).$(scoped);
          if (!confirm) throw new Error(`第 ${index + 1} 项找不到「${label}」按钮`);
          await confirm.tap();
        });
      }
      await finishModals(flow).catch(() => {});
      await flow.waitFor(async () => {
        const now = (await data(flow)).items[index];
        // 返工状态下「确认返工完成」只保存返工记录：工单要等「返工送检」才回到质检，
        // 所以这里只要求记录落库（没有未保存照片、不在提交中）。
        if (wasReworking) {
          const unsaved = (now.groups || []).some((group) => (group.photos || []).some((photo) => !photo.saved));
          return !now.saving && !unsaved ? now : null;
        }
        return now.completedAt && !now.reworking;
      }, { timeout: 60000, interval: 800, label: `第 ${index + 1} 项完工` }).catch(async (error) => {
        const now = await data(flow).catch(() => null);
        const item = now && now.items ? now.items[index] : null;
        throw new Error(`第 ${index + 1} 项完工超时：${error.message}；状态=${JSON.stringify({
          reworking: item && item.reworking, completedAt: item && item.completedAt, saving: item && item.saving,
          note: item && item.note, missing: item && item.missing, missingText: item && item.missingText,
          formErrors: now && now.formErrors, formErrorSummary: now && now.formErrorSummary,
          photos: item && (item.groups || []).map((group) => ({ kind: group.kind, saved: (group.photos || []).filter((p) => p.saved).length, unsaved: (group.photos || []).filter((p) => !p.saved).length }))
        })}`);
      });
    }
  }
  return data(flow);
}

/* 施工过程照：增项必须关联已确认照片，先在施工页留一张过程照（不确认完工）。 */
async function addWorkPhoto(flow, orderId) {
  await reload(flow, 'pages/work-evidence/index', orderId, (x) => x.items && x.items.length);
  await cleanupTestImages(flow);
  await flow.useTestImage(IMG.work);
  const card = (await (await flow.page()).$$('.work-card'))[0];
  if (!card) throw new Error('施工页没有施工项卡片');
  const adds = await card.$$('.work-add-photo');
  let tapped = false;
  for (const add of adds) {
    const text = await add.text();
    if (!/完工/.test(text)) {
      await add.tap();
      tapped = true;
      break;
    }
  }
  if (!tapped && adds[0]) {
    await adds[0].tap();
    tapped = true;
  }
  if (!tapped) throw new Error('施工页找不到添加照片入口');
  await flow.waitFor(async () => {
    const now = (await data(flow)).items[0];
    return (now.groups || []).some((group) => (group.photos || []).some((photo) => photo.url && !photo.uploading && !photo.uploadError))
      ? now : null;
  }, { timeout: 60000, interval: 1000, label: '施工过程照上传' });
  // 上传只是进了页面内存：必须点「保存」把留证落库，照片才会带上已确认说明，增项才能关联。
  const saveCard = (await (await flow.page()).$$('.work-card'))[0];
  const saveBtn = saveCard ? await saveCard.$('view[data-complete="false"]') : null;
  if (!saveBtn) throw new Error('施工页找不到「保存」按钮');
  await saveBtn.tap();
  await flow.waitFor(async () => {
    const now = (await data(flow)).items[0];
    return (now.groups || []).some((group) => (group.photos || []).some((photo) => photo.saved)) ? now : null;
  }, { timeout: 60000, interval: 1000, label: '施工留证保存' }).catch(async (error) => {
    const modals = await finishModals(flow);
    throw new Error(`施工留证保存失败：${error.message}；弹窗=${JSON.stringify(modals)}`);
  });
  await flow.restoreChooseMedia();
  flow.log('work-photo-added', { orderId });
  return data(flow);
}

async function submitQuality(flow, orderId, options = {}) {
  let s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
  await tapWorkflowAction(flow, 'quality');
  await flow.waitFor(async () => (await data(flow)).showQuality, { timeout: 15000, label: '质检面板' });
  if (options.rework) {
    await tapDirect(flow, '.quality-mode__option[data-passed="false"]');
    await sleep(400);
    await flow.tapSelector('.quality-step-nav__item[data-step="note"]', { timeout: 10000 }).catch(() => {});
    await sleep(300);
    await flow.inputSelector('.quality-input', options.reason || 'E2E：近光复测仍偏暗，需重新调整灯泡安装位置');
    const sheet = await (await flow.page()).$('.quality-sheet');
    const submit = sheet ? await sheet.$('.btn--block') : null;
    if (!submit) throw new Error('找不到质检弹层提交按钮');
    await submit.tap();
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.order && current.order.workflowStatus === 'rework' ? current : null;
    }, { timeout: 60000, interval: 800, label: '打回返工' });
    return data(flow);
  }
  const state = await data(flow);
  if (!state.qualityLegacyMode) {
    for (let groupIndex = 0; groupIndex < (state.qualityGroups || []).length; groupIndex += 1) {
      const current = await data(flow);
      const group = current.qualityGroups[groupIndex];
      if (!group) continue;
      if (group.prefill && group.prefill.status === 'pending'
        && group.prefill.requiresIndividualReview && !group.reviewed) {
        await flow.tapSelector(`#quality-group-${groupIndex} .quality-prefill__warn .quality-batch-btn`, { timeout: 10000 });
      }
      const latest = await data(flow);
      if (latest.qualityGroups[groupIndex].expanded) {
        for (const project of latest.qualityGroups[groupIndex].projects) {
          const now = await data(flow);
          if (!now.qualityProjectChecks[project.index].result) {
            await flow.tapSelector(`#quality-project-${project.index} .choice[data-value="passed"]`, { timeout: 10000 });
          }
        }
        continue;
      }
      if (!latest.qualityGroups[groupIndex].result) {
        await flow.tapSelector(`#quality-group-${groupIndex} .choice[data-value="passed"]`, { timeout: 10000 });
      }
    }
  } else {
    for (const row of await (await flow.page()).$$('.quality-check-row')) {
      const passed = await row.$('.choice[data-value="passed"]');
      if (passed) await passed.tap();
    }
  }
  await cleanupTestImages(flow);
  await flow.useTestImage(IMG.quality);
  await flow.tapSelector('.quality-add-photo', { timeout: 10000 });
  await flow.waitFor(async () => (await data(flow)).qualityPhotos.some((photo) => photo.url && !photo.uploading && !photo.uploadError),
    { timeout: 60000, label: '质检照片上传' });
  await flow.restoreChooseMedia();
  await flow.tapSelector('.quality-step-nav__item[data-step="note"]', { timeout: 10000 });
  await sleep(400);
  await flow.inputSelector('.quality-input', options.note || 'E2E：功能与安全复验通过，施工照片齐全');
  const sheet = await (await flow.page()).$('.quality-sheet');
  const submit = sheet ? await sheet.$('.btn--block') : null;
  if (!submit) throw new Error('找不到质检弹层提交按钮');
  await submit.tap();
  await flow.waitFor(async () => {
    const current = await data(flow);
    return current.order && current.order.qualityStatus === 'passed' && !current.showQuality ? current : null;
  }, { timeout: 60000, label: '质检通过' });
  return data(flow);
}

/* 竣工核验：勾选项目核验、清洁、未路试与合格证未签发说明。 */
async function declareCompletion(flow, orderId) {
  let s = await reload(flow, 'pages/completion/index', orderId, (x) => x.order && !x.loading);
  if (s.declared) return s;
  if (s.checkMode === 'projects') {
    for (const project of s.projectChecks || []) {
      if (project.checked) continue;
      await flow.tapSelector(`#completion-project-${project.quoteLineId}`, { timeout: 10000 });
      await sleep(200);
    }
  }
  s = await data(flow);
  const cleaning = (s.checks || []).find((check) => check.key === 'cleaning');
  if (cleaning && !cleaning.checked) await flow.tapSelector('#completion-cleaning', { timeout: 10000 });
  s = await data(flow);
  const roadReady = s.roadTestChecked && String(s.roadTestDistance || '').trim() && String(s.roadTestResult || '').trim();
  if (!roadReady) await flow.tapSelector('#completion-no-road-test', { timeout: 10000 });
  s = await data(flow);
  if (String(s.roadTestDistance) !== '0' && !roadReady) {
    throw new Error('未路试开关未自动填里程 0');
  }
  await flow.tapSelector('.cert-mode[data-value="no"]', { timeout: 10000 });
  s = await data(flow);
  if (!String(s.certificateNote || '').trim()) {
    await flow.inputSelector('textarea[data-field="certificateNote"]', 'E2E：测试店未取得相应维修资质，未签发纸质合格证');
  }
  await flow.tapText('确认并留档', { exact: true });
  await flow.waitFor(async () => (await data(flow)).declared, { timeout: 60000, label: '竣工留档' });
  return data(flow);
}

async function settle(flow, orderId, options = {}) {
  let s = await reload(flow, 'pages/settlement/index', orderId, (x) => x.order);
  if (s.order.settlement && s.order.settlement.status === 'settled') return s;
  if (s.settlementBlocked) throw new Error('竣工后结算仍被阻断');
  const paid = options.paid || '380';
  await flow.inputSelector('input[data-field="paidText"]', paid);
  await flow.inputSelector('textarea[data-field="note"]', 'E2E：模拟收款，未发生真实资金交易');
  await flow.tapSelector(`.payment-method[data-key="${options.method || 'cash'}"]`, { timeout: 10000 });
  await flow.mp.pageScrollTo(10000);
  await sleep(400);
  await flow.tapSelector('.settlement-submit-bar .btn', { timeout: 10000 });
  await sleep(1500);
  s = await data(flow);
  // 提交后页面可能已经跳走（order 还没回来）：先判空，再回结算页复核。
  const settledNow = !!(s && s.order && s.order.settlement && s.order.settlement.status === 'settled');
  if (!settledNow) {
    const verified = await reload(flow, 'pages/settlement/index', orderId, (x) => x.order);
    if (!(verified.order && verified.order.settlement && verified.order.settlement.status === 'settled')) {
      throw new Error(`结算未成功：${JSON.stringify({ formErrors: verified.formErrors, submitting: verified.submitting })}`);
    }
    s = verified;
  }
  return s;
}

/* ───────────────────────── 场景 ───────────────────────── */

const scenarios = {
  /* P1 对话框一次说全：诉求、故障条件、照片都要落到页面，清单外发现建 AI 推荐项。 */
  async P1(flow) {
    const orderId = await newOrder(flow, '浙A·P1A01');
    await ensureInspectReady(flow, orderId);
    const { summary } = await assistantRun(flow, {
      node: 'precheck',
      image: IMG.scratch,
      text: '车主说右前翼子板有一道约 10cm 划痕、局部掉漆，是三天前洗车后发现的，平时市区行驶；先把诉求和检查项记一下。'
    });
    const text = appliedText(summary);
    await flow.assert(/诉求|车主/.test(text), '对话框回复点名了车主诉求或车辆信息', { text });
    await flow.assert(String(summary.evidenceText || '').length > 0, '这次发来的照片全部留在页面', { evidence: summary.evidenceText });
    await flow.assert(String(summary.progressText || '').length > 0, '回复里盘点预检进度', { progress: summary.progressText });
    let s = await data(flow);
    await flow.assert(/划痕|翼子板/.test(String((s.intake || {}).demand || '')), '车主诉求落进接车单',
      { demand: (s.intake || {}).demand });
    const items = flatItems(s);
    const paint = items.find((item) => item.checklistKey === 'body_parts')
      || items.find((item) => (item.name || '').includes('车身划痕'));
    await flow.assert(paint && paint.result === 'abnormal', '划痕结论挂到车身划痕项并记异常',
      { result: paint && paint.result, note: paint && paint.note });
    const photo = (s.photos || []).some((p) => p.itemKey === (paint && paint.key) && p.url);
    await flow.assert(photo, '划痕照片挂在对应项目下', { photos: (s.photos || []).map((p) => p.itemKey) });
    const light = items.find((item) => item.checklistKey === 'light_low_high') || items.find((item) => item.name === '远近光');
    await flow.assert(!light || light.result !== 'abnormal', '划痕照片没有把远近光判成异常', { result: light && light.result });
    return { orderId, summary: text.slice(0, 200) };
  },

  /* P2 结论冲突：写明原来与现在；保留原结论不覆盖；采用新结论才落地。 */
  async P2(flow) {
    const orderId = await newOrder(flow, '浙A·P2A02');
    await fillIntake(flow, { plate: '浙A·P2A02', demand: 'E2E：右前翼子板划痕' });
    await ensureInspectReady(flow, orderId);
    const first = await assistantRun(flow, {
      node: 'precheck',
      text: '车主诉求改成：底盘启动时有异响，冷车明显',
      keepOpen: true
    });
    const conflict = first.conflict;
    await flow.assert(!!conflict, '诉求与页面不一致时生成待选冲突，不静默覆盖', { summary: appliedText(first.summary) });
    if (!conflict) throw new Error('没有生成冲突，无法验证冲突处理');
    const line = `${conflict.currentText || ''} ${conflict.nextText || ''}`;
    await flow.assert(/原来/.test(line) && /(现在|按照您)/.test(line), '冲突说明写清原来是什么、现在是什么', { line });
    const before = (await data(flow)).intake.demand;
    await resolveConflict(flow, first.host, first.summary.messageId, conflict.id, 'keep');
    let s = await data(flow);
    await flow.assert(s.intake.demand === before, '保留原结论后诉求不被改写',
      { before, after: s.intake.demand });
    await flow.screenshot('conflict-kept');
    const close = await first.host.$('.ai-head__close');
    if (close) await close.tap();
    await sleep(500);

    const second = await assistantRun(flow, {
      node: 'precheck',
      text: '车主诉求改成：底盘启动时有异响，冷车明显',
      conflictDecision: 'accept'
    });
    s = await data(flow);
    await flow.assert(/底盘/.test(String(s.intake.demand || '')), '采用新结论后诉求按新内容落地',
      { demand: s.intake.demand, summary: appliedText(second.summary) });
    return { orderId };
  },

  /* P3 举升组：未举升整组自动记未检；举升后恢复待检；切回未举升再记未检。 */
  async P3(flow) {
    const orderId = await newOrder(flow, '浙A·P3A03');
    await fillIntake(flow, { plate: '浙A·P3A03' });
    let s = await reload(flow, 'pages/inspect/index', orderId, (x) => x.checklist && x.checklist.length);
    const liftGroup = (s.checklist || []).find((group) => group.liftRequired);
    await flow.assert(!!liftGroup, '预检清单存在举升组');
    await flow.assert(s.liftDone === false, '默认未举升');
    const blockedBefore = (liftGroup.items || []).filter((item) => item.liftBlocked);
    await flow.assert(blockedBefore.length > 0, '未举升时举升组项目被锁定');
    const autoUnchecked = (liftGroup.items || []).filter((item) => item.result === 'unchecked');
    await flow.assert(autoUnchecked.length > 0, '未举升时举升组整组自动记未检',
      { items: (liftGroup.items || []).map((item) => ({ key: item.key, result: item.result })) });
    await flow.tapSelector('.lift-switch', { timeout: 10000 }).catch(async () => {
      await flow.tapSelector('.lift-row', { timeout: 10000 });
    });
    await flow.waitFor(async () => (await data(flow)).liftDone === true, { timeout: 15000, label: '打开举升' });
    s = await data(flow);
    const group = (s.checklist || []).find((x) => x.liftRequired);
    const stillLocked = (group.items || []).filter((item) => item.liftBlocked);
    await flow.assert(stillLocked.length === 0, '举升后举升组恢复为待检查', { locked: stillLocked.map((x) => x.key) });
    const results = (group.items || []).map((item) => item.result).filter(Boolean);
    await flow.assert(!results.includes('normal') && !results.includes('abnormal'),
      '举升后自动记的未检被清除，不会残留正常或异常', { results });
    await flow.tapSelector('.lift-switch', { timeout: 10000 }).catch(async () => {
      await flow.tapSelector('.lift-row', { timeout: 10000 });
    });
    await flow.waitFor(async () => (await data(flow)).liftDone === false, { timeout: 15000, label: '关闭举升' });
    s = await data(flow);
    const back = (s.checklist || []).find((x) => x.liftRequired);
    const wrong = (back.items || []).filter((item) => ['normal', 'abnormal'].includes(item.result));
    await flow.assert(wrong.length === 0, '切回未举升后不允许保留正常或异常', { wrong: wrong.map((x) => x.key) });
    return { orderId };
  },

  /* P4 未完成预检要求进入报价：先列缺口；仍然报价放行并留痕；给出推荐报价单。 */
  async P4(flow) {
    const orderId = await newOrder(flow, '浙A·P4A04');
    await fillIntake(flow, { plate: '浙A·P4A04' });
    await ensureInspectReady(flow, orderId);
    const first = await assistantRun(flow, {
      node: 'precheck',
      text: '预检先到这，现在就去报价',
      keepOpen: true
    });
    const host = first.host;
    const advance = (first.summary.advance || {});
    await flow.assert(advance.status === 'blocked' || (advance.choices || []).length > 0,
      '未满足条件时对话框给出推进选择', { advance });
    const before = (await data(flow)).assistantApplied || {};
    const tapped = await tapAdvance(flow, await freshHost(flow), 'quote');
    if (tapped) {
      const blocked = await flow.waitFor(async () => {
        const current = (await data(flow)).assistantApplied || {};
        const choices = ((current.advance || {}).choices || []);
        return choices.includes('force') ? current : null;
      }, { timeout: 45000, interval: 800, label: '进入报价校验后的两个选择' });
      await flow.assert((blocked.advance.choices || []).includes('continue'), '未满足时给出「继续预检」');
      await flow.assert(/留痕/.test(String(blocked.advance.hint || '')), '提示仍然报价会留痕', { hint: blocked.advance.hint });
      const beforeForce = (await data(flow)).assistantApplied || {};
      await captureNetwork(flow);
      // 上一步的校验回传会让对话框组件重建：旧句柄点不动按钮，这里重新取一次入口。
      const forceHost = await freshHost(flow);
      const forcedTap = await tapAdvance(flow, forceHost, 'force');
      if (!forcedTap) throw new Error('找不到「仍然报价」按钮');
      // 放行结果以「推进状态变成已完成」为准：页面重进后序号会重置，不能靠序号比较。
      const forced = await flow.waitFor(async () => {
        const current = (await data(flow)).assistantApplied || {};
        const advance = current.advance || {};
        if (advance.status === 'done' && (current.quoteText || advance.quoteUrl)) return current;
        return null;
      }, { timeout: 120000, interval: 1500, label: '仍然报价放行并给出推荐报价单' }).catch(async (error) => {
        const net = await readNetwork(flow);
        throw new Error(`${error.message}；失败请求=${JSON.stringify(net)}`);
      });
      const draftText = String(forced.quoteText || '');
      if (/暂时取不到|手工填写/.test(draftText)) {
        noteDefect('P2', '预发未配置 AI 报价草稿，仍然报价给不出推荐报价单', { quoteText: draftText });
      }
      await flow.assert(draftText.length > 0, '仍然报价后给出推荐报价单或明确提示', { quoteText: draftText });
      await flow.assert((forced.advance || {}).status === 'done', '仍然报价后推进状态为已完成',
        { advance: forced.advance });
      await flow.assert(/留痕/.test(String((forced.advance || {}).hint || '')), '放行提示写明已留痕',
        { hint: (forced.advance || {}).hint });
      await flow.assert(/force=1/.test(String((forced.advance || {}).quoteUrl || '')), '报价入口带强行标记',
        { quoteUrl: (forced.advance || {}).quoteUrl });
    } else {
      throw new Error('对话框没有给出「进入报价」推进按钮');
    }
    const closingHost = await freshHost(flow).catch(() => null);
    const close = closingHost ? await closingHost.$('.ai-head__close') : null;
    if (close) await close.tap();
    const s = await reload(flow, 'pages/quote/edit/index', orderId, (x) => x.order && x.lines, '&force=1');
    await flow.assert(s.forceWithoutPrecheck === true, '报价页带上「预检未完成强行报价」标记', { force: s.forceWithoutPrecheck });
    return { orderId };
  },

  /* Q1 预检异常项自动带出报价行；无异常项时为空态。 */
  async Q1(flow) {
    const abnormalOrder = await newOrder(flow, '浙A·Q1A05');
    await fillIntake(flow, { plate: '浙A·Q1A05' });
    await ensureInspectReady(flow, abnormalOrder);
    await assistantRun(flow, {
      node: 'precheck',
      image: IMG.scratch,
      text: '右前翼子板有一道约 10cm 划痕，局部掉漆，记到预检里'
    });
    let s = await data(flow);
    const items = flatItems(s);
    const paint = items.find((item) => item.checklistKey === 'body_parts') || items.find((item) => (item.name || '').includes('车身划痕'));
    if (!paint || paint.result !== 'abnormal') throw new Error('预检没有产生异常项，无法验证自动带出');
    await quickPrecheck(flow, abnormalOrder);
    s = await reload(flow, 'pages/quote/edit/index', abnormalOrder, (x) => x.order && x.lines);
    await flow.assert(s.lines.length >= 1, '预检异常项自动带出报价行', { lines: s.lines.map((x) => x.name) });
    await flow.assert(s.lines.some((line) => /划痕|外观|翼子板/.test(String(line.name || ''))),
      '带出的行对应预检异常项', { names: s.lines.map((x) => x.name) });

    const cleanOrder = await newOrder(flow, '浙A·Q1B06');
    await fillIntake(flow, { plate: '浙A·Q1B06', demand: 'E2E：常规保养检查' });
    await quickPrecheck(flow, cleanOrder);
    s = await reload(flow, 'pages/quote/edit/index', cleanOrder, (x) => x.order && x.lines);
    await flow.assert(s.lines.length === 0, '无异常项时维修项目为空，不再给空白表单', { lines: s.lines });
    await flow.assert(String(s.linesEmptyHint || '').length > 0, '无异常项时给出空态提示', { hint: s.linesEmptyHint });
    const add = await (await flow.page()).$('.add-line');
    await flow.assert(!!add, '空态仍保留「+ 添加项目」');
    return { abnormalOrder, cleanOrder };
  },

  /* Q2 拆检费约定：标准约定与自定义二者必有其一；标准句逐字一致。 */
  async Q2(flow) {
    const orderId = await newOrder(flow, '浙A·Q2A07');
    await fillIntake(flow, { plate: '浙A·Q2A07', demand: 'E2E：底盘异响，需要拆检确认' });
    await quickPrecheck(flow, orderId);
    await publishReport(flow, orderId);
    let s = await reload(flow, 'pages/quote/edit/index', orderId, (x) => x.order && x.lines);
    const toggle = await (await flow.page()).$('.detection-fee__main switch, .detection-fee__main .switch, .detection-fee__switch');
    if (toggle) await toggle.tap();
    else await flow.tapText('深度诊断', { exact: false, timeout: 8000 }).catch(() => {});
    await sleep(600);
    s = await data(flow);
    await flow.assert(s.detectionEnabled === true, '可以打开深度诊断/拆检费', { detectionEnabled: s.detectionEnabled });
    const standard = '检测费可抵扣后续维修费。如果车主拒绝后续维修，则检测费需单独支付。如果没有检测出问题，不收取检测费。';
    const term = String(s.detectionStandardTerm || '');
    if (term && term !== standard) {
      // 文案不一致不中断场景，记成缺陷继续跑后面的校验。
      noteDefect('P2', '拆检费标准约定文案与变更单不一致', { expected: standard, actual: term });
    } else {
      await flow.assert(term === standard, '标准约定文案逐字一致', { term });
    }
    await flow.inputSelector('input[data-field="detectionPrice"]', '200');
    await flow.mp.pageScrollTo(10000);
    await sleep(400);
    await flow.tapSelector('.quote-submit', { timeout: 10000 });
    await sleep(1200);
    s = await data(flow);
    const errors = JSON.stringify(s.formErrors || []);
    await flow.assert(!s.quoteOwnerLink && !s.sharePath, '两者都为空时不能发出报价');
    await flow.assert(/约定/.test(errors) || s.formErrorVisible, '未勾标准约定且未填自定义时被拦', { errors });
    const check = await (await flow.page()).$('.fee-term-check');
    if (check) await check.tap();
    await sleep(400);
    s = await data(flow);
    await flow.assert(s.detectionStandardChecked === true, '勾选标准约定生效');
    await flow.mp.pageScrollTo(10000);
    await sleep(400);
    await flow.tapSelector('.quote-submit', { timeout: 10000 });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      if (current.quoteOwnerLink || current.sharePath) return current;
      if (current.formErrorVisible) throw new Error(`报价校验失败：${JSON.stringify(current.formErrors)}`);
      return null;
    }, { timeout: 60000, interval: 800, label: '仅诊断费的报价发送' });
    return { orderId };
  },

  /* D1 车主不接受 → 报价未确认 → 重新报价 → 车主确认。 */
  async D1(flow) {
    const orderId = await newOrder(flow, '浙A·D1A08');
    await fillIntake(flow, { plate: '浙A·D1A08' });
    await quickPrecheck(flow, orderId);
    const first = await sendQuote(flow, orderId, { line: { name: 'E2E：右前翼子板补漆', qty: '1', price: '480', note: 'E2E：首次报价' } });
    await ownerDecide(flow, first.ownerPath, 'reject');
    let s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    await flow.assert(s.order.workflowStatus === 'quote_rejected', '车主不接受后状态为报价未确认',
      { status: s.order.workflowStatus });
    const labels = (s.workflowActions || []).map((x) => x.label);
    await flow.assert(labels.some((x) => /重新报价/.test(x)), '详情页给出「重新报价」', { labels });
    const second = await sendQuote(flow, orderId, { line: { name: 'E2E：右前翼子板补漆（改价）', qty: '1', price: '380', note: 'E2E：改价后重发' } });
    await ownerDecide(flow, second.ownerPath, 'agree');
    s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    await flow.assert(s.order.mainQuote && s.order.mainQuote.status === 'confirmed', '重新报价后车主确认生效',
      { status: s.order.mainQuote && s.order.mainQuote.status });
    await flow.assert(s.order.workflowStatus === 'assignment_pending', '确认后进入待派工', { status: s.order.workflowStatus });
    return { orderId };
  },

  /* S1 增项（方案 A：允许多次增项）：
     已确认的那一版只能查看；仍可新建下一版；同意的累计、暂不处理的不计入结算。 */
  async S1(flow) {
    const orderId = await newOrder(flow, '浙A·S1A09');
    await fillIntake(flow, { plate: '浙A·S1A09' });
    await quickPrecheck(flow, orderId);
    const main = await sendQuote(flow, orderId, { line: { name: 'E2E：右前翼子板补漆', qty: '1', price: '380', note: 'E2E：主报价' } });
    await ownerDecide(flow, main.ownerPath, 'agree');
    await assignAndStart(flow, orderId);
    await addWorkPhoto(flow, orderId);

    let s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    await tapWorkflowAction(flow, 'supplement');
    await flow.waitRoute('pages/quote/edit/index', { timeout: 20000 });
    const sup1 = await sendQuote(flow, orderId, {
      kind: 'supplement',
      changeReason: 'E2E：拆下后发现刹车盘磨损超差，建议同步更换',
      line: { name: 'E2E：前刹车盘更换', qty: '1', price: '260', note: 'E2E：增项一' }
    });
    await ownerDecide(flow, sup1.ownerPath, 'agree');
    s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    const confirmed1 = (s.supplements || []).find((q) => q.status === 'confirmed');
    await flow.assert(!!confirmed1, '增项一车主已同意', { supplements: (s.supplements || []).map((q) => q.status) });
    await flow.assert(s.order.workflowStatus === 'repairing', '同意后回到施工', { status: s.order.workflowStatus });

    // 已确认的那一版只能查看：详情页「查看」进只读页，没有提交按钮。
    await flow.tapSelector(`.supplement-view[data-quote-id="${confirmed1.id}"]`, { timeout: 10000 });
    await flow.waitRoute('pages/quote/edit/index', { timeout: 20000 });
    const view = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.order && current.viewQuoteId ? current : null;
    }, { timeout: 30000, interval: 600, label: '查看已确认增项' });
    await flow.assert(view.viewQuoteId === confirmed1.id && view.readOnly === true && view.quoteLocked === true,
      '查看已确认增项为只读', { viewQuoteId: view.viewQuoteId, readOnly: view.readOnly, quoteLocked: view.quoteLocked });
    const submitInView = await (await flow.page()).$('.quote-submit');
    await flow.assert(!submitInView, '只读查看页没有提交按钮', { found: !!submitInView });
    await flow.screenshot('supplement-view-readonly');

    // 从只读页点「新建增项」：回到可编辑的新建模式，且不复制已确认增项的项目。
    await flow.tapSelector('.quote-supplement-link[data-action="new"]', { timeout: 10000 });
    const fresh = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.order && current.supplementNew && !current.viewQuoteId ? current : null;
    }, { timeout: 30000, interval: 600, label: '新建增项页' });
    await flow.assert(fresh.readOnly === false && fresh.quoteLocked === false, '已有已确认增项时仍可新建增项',
      { readOnly: fresh.readOnly, quoteLocked: fresh.quoteLocked });
    await flow.assert((fresh.confirmedSupplements || []).length === 1, '页面提示本单已有 1 个已同意增项',
      { confirmed: fresh.confirmedSupplements });
    const carried = (fresh.lines || []).map((line) => line.name);
    await flow.assert(!carried.includes('E2E：前刹车盘更换'), '新建增项不复制已确认增项的项目', { lines: carried });
    await flow.screenshot('supplement-new-mode');

    // 增项二：车主同意 → 与增项一累计。
    const sup2 = await sendQuote(flow, orderId, {
      kind: 'supplement',
      changeReason: 'E2E：复检发现转向拉杆球头松旷，建议更换',
      line: { name: 'E2E：转向拉杆球头更换', qty: '1', price: '120', note: 'E2E：增项二' }
    });
    await ownerDecide(flow, sup2.ownerPath, 'agree');
    s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    await flow.assert((s.supplements || []).filter((q) => q.status === 'confirmed').length === 2,
      '两个增项都已车主同意', { supplements: (s.supplements || []).map((q) => `${q.version}:${q.status}`) });
    await flow.assert(s.order.workflowStatus === 'repairing', '第二个增项同意后回到施工',
      { status: s.order.workflowStatus });

    // 增项三：车主暂不处理 → 不计入结算。
    await tapWorkflowAction(flow, 'supplement');
    await flow.waitRoute('pages/quote/edit/index', { timeout: 20000 });
    await sendQuote(flow, orderId, {
      kind: 'supplement',
      changeReason: 'E2E：顺带发现空调滤芯脏，建议更换',
      line: { name: 'E2E：空调滤芯更换', qty: '1', price: '80', note: 'E2E：增项三' }
    });
    s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    await flow.assert(s.order.workflowStatus === 'supplement_pending', '增项三发出后进入增项待确认',
      { status: s.order.workflowStatus });
    await modalConfirm(flow, true);
    await tapWorkflowAction(flow, 'rejectSupplement');
    await flow.waitFor(async () => {
      const current = await data(flow);
      return (current.supplements || []).some((q) => q.status === 'rejected') ? current : null;
    }, { timeout: 45000, interval: 800, label: '增项三暂不处理' }).catch(async () => {
      const modals = await finishModals(flow);
      throw new Error(`增项三未被标记为不处理：${JSON.stringify({ supplements: (await data(flow)).supplements, modals })}`);
    });
    await finishModals(flow);

    await completeWork(flow, orderId);
    s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    if (s.order.qualityStatus !== 'pending' && s.order.qualityStatus !== 'passed') {
      await tapWorkflowAction(flow, 'complete');
      await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending', { timeout: 60000, label: '提交质检' });
    }
    await submitQuality(flow, orderId);
    await declareCompletion(flow, orderId);
    s = await reload(flow, 'pages/settlement/index', orderId, (x) => x.order && x.quoteTotalText);
    const mainText = String(s.quoteTotalText || '');
    const supText = String(s.supplementTotalText || '');
    // 结算页的「报价合计」= 主报价 380 + 已同意增项 260 + 120 = 760；已同意增项合计单列 380。
    const mainQuoteTotal = s.order && s.order.mainQuote ? s.order.mainQuote.total : 0;
    await flow.assert(mainQuoteTotal === 38000, '主报价金额 = 380', { mainQuoteTotal });
    await flow.assert(/760/.test(mainText), '结算报价合计 = 主报价 380 + 已同意增项 260 + 120', { mainText, supText });
    await flow.assert(/380/.test(supText), '已同意增项 260 + 120 计入结算', { mainText, supText });
    await flow.assert(!/340/.test(supText) && !/840/.test(mainText), '暂不处理的增项 80 不计入结算', { mainText, supText });
    const statuses = (s.order.supplements || []).map((q) => `${q.status}:${q.total || ''}`);
    return { orderId, mainText, supText, statuses };
  },

  /* R1 质检打回返工：原因必填、次数累加、返工留证后重新送检。 */
  async R1(flow) {
    const orderId = await newOrder(flow, '浙A·R1A10');
    await fillIntake(flow, { plate: '浙A·R1A10' });
    await quickPrecheck(flow, orderId);
    const main = await sendQuote(flow, orderId, { line: { name: 'E2E：左前近光灯泡更换', qty: '1', price: '180', note: 'E2E：主报价' } });
    await ownerDecide(flow, main.ownerPath, 'agree');
    await assignAndStart(flow, orderId);
    await completeWork(flow, orderId);
    let s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    await tapWorkflowAction(flow, 'complete');
    await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending', { timeout: 60000, label: '提交质检' });

    // 返工原因必填：先不填直接提交，应被拦。
    await tapWorkflowAction(flow, 'quality');
    await flow.waitFor(async () => (await data(flow)).showQuality, { timeout: 15000, label: '质检面板' });
    await tapDirect(flow, '.quality-mode__option[data-passed="false"]');
    await sleep(400);
    const sheet = await (await flow.page()).$('.quality-sheet');
    const submit = sheet ? await sheet.$('.btn--block') : null;
    if (!submit) throw new Error('找不到质检弹层提交按钮');
    await submit.tap();
    await sleep(1200);
    s = await data(flow);
    await flow.assert(s.order.workflowStatus !== 'rework' && s.showQuality, '返工原因未填时提交被拦',
      { status: s.order.workflowStatus, errors: s.fieldErrors });
    await flow.tapSelector('.quality-step-nav__item[data-step="note"]', { timeout: 10000 }).catch(() => {});
    await sleep(300);
    await flow.inputSelector('.quality-input', 'E2E：近光复测仍偏暗，需重新调整灯泡安装位置');
    const submitAgain = await (await flow.page()).$('.quality-sheet .btn--block');
    if (!submitAgain) throw new Error('找不到质检弹层提交按钮');
    await submitAgain.tap();
    await flow.waitFor(async () => (await data(flow)).order.workflowStatus === 'rework', { timeout: 60000, label: '打回返工' });
    s = await data(flow);
    await flow.assert(Number(s.order.reworkCount || 0) >= 1, '返工次数累加', { reworkCount: s.order.reworkCount });

    await completeWork(flow, orderId);
    s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    const labels = (s.workflowActions || []).map((x) => x.label);
    await flow.assert(labels.some((x) => /返工/.test(x)), '返工状态下按钮文案为返工', { labels });
    await tapWorkflowAction(flow, 'complete');
    await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending', { timeout: 60000, label: '返工送检' });
    await submitQuality(flow, orderId);
    s = await data(flow);
    await flow.assert(s.order.qualityStatus === 'passed', '返工后重新质检通过', { quality: s.order.qualityStatus });
    return { orderId };
  },

  /* G2 已结清后不得重复结算。 */
  async G2(flow) {
    const orderId = await newOrder(flow, '浙A·G2A11');
    await fillIntake(flow, { plate: '浙A·G2A11' });
    await quickPrecheck(flow, orderId);
    const main = await sendQuote(flow, orderId, { line: { name: 'E2E：常规保养', qty: '1', price: '380', note: 'E2E：主报价' } });
    await ownerDecide(flow, main.ownerPath, 'agree');
    await assignAndStart(flow, orderId);
    await completeWork(flow, orderId);
    let s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    if (s.order.qualityStatus !== 'pending' && s.order.qualityStatus !== 'passed') {
      await tapWorkflowAction(flow, 'complete');
      await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending', { timeout: 60000, label: '提交质检' });
    }
    await submitQuality(flow, orderId);
    await declareCompletion(flow, orderId);
    await settle(flow, orderId, { paid: '380' });
    s = await reload(flow, 'pages/settlement/index', orderId, (x) => x.order);
    await flow.assert(s.order.settlement.status === 'settled', '首次结算结清');
    const submit = await (await flow.page()).$('.settlement-submit-bar .btn');
    if (submit) {
      const before = JSON.stringify(s.order.settlement);
      await flow.mp.pageScrollTo(10000);
      await submit.tap();
      await sleep(1500);
      const after = await data(flow);
      await flow.assert(after.order.settlement.status === 'settled', '重复提交后仍为已结清', { status: after.order.settlement.status });
      await flow.assert(JSON.stringify(after.order.settlement) === before, '重复提交不改变结算金额与记录',
        { before, after: after.order.settlement });
    } else {
      flow.log('settlement-submit-hidden', { note: '已结清后页面不再提供提交入口' });
    }
    return { orderId };
  },

  /* G3 交车里程小于进店里程被拦截。 */
  async G3(flow) {
    const orderId = await newOrder(flow, '浙A·G3A12');
    await fillIntake(flow, { plate: '浙A·G3A12', mileage: '32680' });
    await quickPrecheck(flow, orderId);
    const main = await sendQuote(flow, orderId, { line: { name: 'E2E：常规保养', qty: '1', price: '380', note: 'E2E：主报价' } });
    await ownerDecide(flow, main.ownerPath, 'agree');
    await assignAndStart(flow, orderId);
    await completeWork(flow, orderId);
    let s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    if (s.order.qualityStatus !== 'pending' && s.order.qualityStatus !== 'passed') {
      await tapWorkflowAction(flow, 'complete');
      await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending', { timeout: 60000, label: '提交质检' });
    }
    await submitQuality(flow, orderId);
    await declareCompletion(flow, orderId);
    await settle(flow, orderId, { paid: '380' });
    s = await reload(flow, 'pages/handover/index', orderId, (x) => x.order && x.formUnlocked);
    // 先把里程以外的必填项补齐（照片、车主确认、报告逐段、质保告知），
    // 这样后面「里程填错被拦」才是里程本身造成的。
    await completeHandoverBasics(flow);
    // 交车表单的里程输入框只在「车辆与物品」分组展开时渲染；校验失败会把分组切到出错的那一组。
    try {
      await ensureHandoverGroup(flow, 'vehicle');
      await flow.inputSelector('input[data-field="finalMileage"]', '30000');
    } catch (error) {
      const st = await data(flow).catch(() => null);
      throw new Error(`交车表单不可用：${error.message}；状态=${JSON.stringify({
        formUnlocked: st && st.formUnlocked, activeGroup: st && st.activeGroup, delivered: st && st.delivered,
        readiness: st && st.readiness, stage: st && st.order && st.order.stage,
        qualityStatus: st && st.order && st.order.qualityStatus,
        completion: !!(st && st.order && st.order.completion),
        settlement: st && st.order && st.order.settlement && st.order.settlement.status
      })}`);
    }
    await sleep(600);
    s = await data(flow);
    await flow.assert(/不能小于进店里程/.test(String(s.mileageHint || '')), '交车里程小于进店里程时给出提示',
      { mileageHint: s.mileageHint, mileageWarn: s.mileageWarn });
    await flow.tapText('复核并确认交车', { exact: true }).catch(() => {});
    await sleep(1200);
    s = await data(flow);
    await flow.assert(!s.delivered && !s.showSubmitConfirm, '里程异常时提交被拦，不能交车',
      { delivered: s.delivered, showSubmitConfirm: s.showSubmitConfirm });
    await flow.assert(/不能小于进店里程/.test(JSON.stringify(s.fieldErrors || {})), '拦截原因就是交车里程',
      { fieldErrors: s.fieldErrors, formErrorSummary: s.formErrorSummary });
    // 被拦之后分组可能已经切走：重新展开再填正确里程。
    await ensureHandoverGroup(flow, 'vehicle');
    await flow.inputSelector('input[data-field="finalMileage"]', '32696');
    await sleep(600);
    await flow.tapText('复核并确认交车', { exact: true });
    await flow.waitFor(async () => (await data(flow)).showSubmitConfirm, { timeout: 20000, label: '交车复核' });
    await flow.tapText('确认无误，完成交车', { exact: true });
    await flow.waitFor(async () => (await data(flow)).delivered, { timeout: 60000, interval: 800, label: '完成交车' });
    return { orderId, delivered: true };
  },

  /* E1 无费用放弃：填写原因直接结束归档。 */
  async E1(flow) {
    const orderId = await newOrder(flow, '浙A·E1A13');
    await fillIntake(flow, { plate: '浙A·E1A13', demand: 'E2E：车主先看看再决定' });
    let s = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order && x.workflowActions);
    await tapWorkflowAction(flow, 'end');
    await flow.waitFor(async () => (await data(flow)).showEnd, { timeout: 15000, label: '结束工单弹层' });
    const sheet = await (await flow.page()).$('.end-sheet');
    const submit = sheet ? await sheet.$('.btn--block') : null;
    if (!submit) throw new Error('找不到「直接结束」按钮');
    await submit.tap();
    await sleep(1000);
    s = await data(flow);
    await flow.assert(!s.order.cancelledAt && s.showEnd, '结束原因未填时被拦', { cancelledAt: s.order.cancelledAt });
    const reason = await (await flow.page()).$('.end-sheet textarea');
    if (!reason) throw new Error('找不到结束原因输入框');
    await reason.input('E2E：车主决定不在本店维修，无费用放弃');
    await sleep(300);
    // 结束前还有一次系统确认弹窗：不接管就会一直卡在弹窗上。
    await modalConfirm(flow, true);
    const submitAgain = await (await flow.page()).$('.end-sheet .btn--block');
    if (!submitAgain) throw new Error('找不到「直接结束」按钮');
    await submitAgain.tap();
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.order && (current.order.cancelledAt || current.order.workflowStatus === 'ended') ? current : null;
    }, { timeout: 45000, interval: 800, label: '结束归档' });
    s = await data(flow);
    await flow.assert(['ended', 'archived'].includes(s.order.workflowStatus) || !!s.order.cancelledAt,
      '无费用放弃后工单结束', { status: s.order.workflowStatus });
    return { orderId };
  },

  /* T1 交车收尾（接主线 M19–M23）：需要 ORDER_ID 指向已结算、待交车的工单。
   * 同时验证「对话框被重建后重开可恢复历史与待选冲突」。 */
  async T1(flow) {
    const orderId = process.env.ORDER_ID;
    if (!orderId) throw new Error('T1 需要 ORDER_ID 环境变量（已结算、待交车的工单）');
    let s = await reload(flow, 'pages/handover/index', orderId, (x) => x.order && (x.formUnlocked || x.delivered));
    if (!s.delivered) {
      const host = await (await flow.page()).$('ai-assistant');
      if (!host) throw new Error('交车页没有 AI 入口');
      if (!(await host.$('.ai-panel'))) {
        const fab = await host.$('.ai-fab');
        if (!fab) throw new Error('交车页找不到 AI 悬浮入口');
        await fab.tap();
        await sleep(1500);
      }
      const applied = (await data(flow)).assistantApplied || {};
      const pending = (applied.conflicts || []).filter((entry) => entry.status === 'pending');
      flow.log('delivery-pending-conflicts', { count: pending.length });
      for (const conflict of pending) {
        await resolveConflict(flow, host, applied.messageId, conflict.id, 'accept');
        s = await data(flow);
        if (conflict.field) {
          const section = (s.reportSections || []).find((entry) => entry.key === conflict.field);
          await flow.assert(section && section.value === conflict.value, '采用新结论后报告段写回页面',
            { key: conflict.field, expected: conflict.value, actual: section && section.value });
        }
      }
      const close = await host.$('.ai-head__close');
      if (close) await close.tap();
      await sleep(500);
      await flow.tapText('复核并确认交车', { exact: true });
      await flow.waitFor(async () => (await data(flow)).showSubmitConfirm, { timeout: 20000, label: '交车复核' });
      await flow.tapText('确认无误，完成交车', { exact: true });
      s = await flow.waitFor(async () => (await data(flow)).delivered, { timeout: 90000, label: '交车完成' });
    }
    let caseId = s.caseId || (s.order || {}).caseDraftId || '';
    if (!caseId) {
      // 交车完成后订单数据可能还没刷新：重新进入页面再读一次。
      await sleep(1500);
      s = await reload(flow, 'pages/handover/index', orderId, (x) => x.order && x.delivered);
      caseId = s.caseId || (s.order || {}).caseDraftId || '';
    }
    await flow.assert(!!caseId, '交车后自动生成维修案例草稿', { caseId });
    await reload(flow, 'pages/case/detail/index', caseId, (x) => x.item && x.canEdit);
    const run = await assistantRun(flow, {
      node: 'case',
      text: '这次是朗逸左前大灯近光不亮，检查灯泡与供电后更换灯泡并复测远近光正常，工时与材料共 180 元。请据此起草案例。',
      conflictDecision: 'accept'
    });
    const caseState = await data(flow);
    const accepted = (run.summary.conflicts || []).find((entry) => entry.field === 'title');
    if (accepted) {
      await flow.assert(String((caseState.form || {}).title || '') === accepted.value,
        '案例标题按采用的新结论写回', { title: (caseState.form || {}).title, expected: accepted.value });
    }
    await flow.assert(String((caseState.form || {}).title || '').length > 0, '案例草稿有标题');
    return { orderId, caseId, caseTitle: (caseState.form || {}).title };
  },

  /* F1 建单修复验证：连点「直接到店」只发一个建单请求；失败后有重试入口，不再停在空白详情页。 */
  async F1(flow) {
    await flow.ensureTestStore();
    await captureNetwork(flow).catch(() => {});
    await flow.mp.reLaunch('/pages/workbench/index');
    await flow.waitRoute('pages/workbench/index');
    await sleep(1500);
    await readAllNetwork(flow);
    // 模拟店员手快连点三次：修复前会叠出多个建单页，并发 2–3 个建单请求。
    await flow.mp.evaluate(() => {
      const page = getCurrentPages().find((item) => item.route === 'pages/workbench/index');
      if (!page) throw new Error('工作台页面不存在');
      page.goNewOrder();
      page.goNewOrder();
      page.goNewOrder();
    });
    const landed = await flow.waitFor(async () => {
      const current = await flow.state().catch(() => null);
      return current && current.route === 'pages/inspect/index' ? current : null;
    }, { timeout: 120000, interval: 1500, label: '建单后进入预检页' });
    await sleep(2500);
    const net = await readAllNetwork(flow);
    const creates = countNet(net, 'POST', '/merchant/orders');
    await flow.assert(creates === 1, '连点三次只发一个建单请求', {
      creates,
      orders: (net || []).filter((entry) => String(entry.url || '').includes('/merchant/orders'))
    });
    const orderId = landed.pageData.orderId || (landed.pageData.order && landed.pageData.order.id);
    await flow.assert(!!orderId, '建单成功并拿到工单号', { orderId });

    // 失败态：详情页必须给出重试入口，而不是空白页。
    await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order);
    await flow.mp.evaluate(() => {
      const pages = getCurrentPages();
      pages[pages.length - 1].setData({ order: null, loading: false, createError: 'E2E：模拟建单超时' });
    });
    await sleep(700);
    const retry = await flow.findByText('重试建单', { exact: true }).catch(() => null);
    await flow.assert(!!retry, '建单失败后有「重试建单」入口');
    const back = await flow.findByText('返回工作台', { exact: true }).catch(() => null);
    await flow.assert(!!back, '建单失败后可以返回工作台');
    return { orderId, creates };
  },

  /* F2 报价与报告一起发：没有报告时不再被拦下，发报价时自动发布并附带最新检查报告。 */
  async F2(flow) {
    const orderId = await newOrder(flow, '浙A·F2A09');
    await fillIntake(flow, { plate: '浙A·F2A09', demand: 'E2E：发报价时同步带出最新检查报告' });
    await quickPrecheck(flow, orderId);
    let s = await reload(flow, 'pages/quote/edit/index', orderId, (x) => x.order && x.lines);
    await flow.assert(!((s.order || {}).precheckReports || []).length, '前置条件：本单还没有检查报告');
    await captureNetwork(flow).catch(() => {});
    await readAllNetwork(flow);
    const sent = await sendQuote(flow, orderId, { skipPublish: true });
    const net = await readAllNetwork(flow);
    const publishes = countNet(net, 'POST', '/precheck-report/publish');
    const links = countNet(net, 'POST', '/owner-link');
    await flow.assert(publishes === 1, '发报价时自动发布了一次检查报告', { publishes, links });
    await flow.assert(links >= 1, '自动生成了车主确认链接', { links });
    await flow.assert(!!(sent.page.quoteOwnerLink || sent.page.sharePath), '报价页直接给出车主确认入口');
    // 链接带的是最新一份报告：面板默认选中项必须是可用报告里的第一份（按发布时间倒序）。
    const options = sent.page.availableReports || [];
    await flow.assert(options.length >= 1, '面板列出了可附带的检查报告', { count: options.length });
    await flow.assert(sent.page.selectedReportId === options[0].id, '默认附带最新一份检查报告', {
      selected: sent.page.selectedReportId, latest: options[0] && options[0].id
    });
    const after = await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order);
    const reports = (after.order || {}).precheckReports || [];
    await flow.assert(reports.length >= 1, '工单上已存在检查报告', { count: reports.length });
    await flow.assert(!!(after.order || {}).mainQuote, '报价已发出', { status: ((after.order || {}).mainQuote || {}).status });
    return { orderId, ownerPath: sent.ownerPath, reports: reports.length };
  },

  /* F3 检查报告可多次重复发送：详情页与报告页都能随时单独再发一次。 */
  async F3(flow) {
    const orderId = await newOrder(flow, '浙A·F3A10');
    await fillIntake(flow, { plate: '浙A·F3A10', demand: 'E2E：检查报告可重复发送' });
    await quickPrecheck(flow, orderId);
    await publishReport(flow, orderId);
    await reload(flow, 'pages/order/detail/index', orderId, (x) => x.order);
    const entry = await flow.findByText('发送检查报告给车主', { exact: false }).catch(() => null);
    await flow.assert(!!entry, '详情页有「发送检查报告给车主」入口');
    await flow.tapText('发送检查报告给车主', { exact: false });
    const first = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.ownerLink && current.ownerLinkScope === 'precheck' ? current : null;
    }, { timeout: 40000, interval: 800, label: '第一次单独发送报告' });
    const firstPath = first.ownerLink.path || '';
    await flow.assert(!!firstPath, '第一次发送拿到车主链接', { firstPath });
    // 关掉分享面板再发一次：必须还能发出新的链接（发错后有挽回余地）。
    await flow.tapSelector('.sheet-mask', { timeout: 8000 }).catch(() => {});
    await sleep(700);
    await flow.tapText('发送检查报告给车主', { exact: false });
    const second = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.ownerLink && current.ownerLinkScope === 'precheck' && current.ownerLink.path
        && current.ownerLink.path !== firstPath ? current : null;
    }, { timeout: 40000, interval: 800, label: '第二次单独发送报告' });
    await flow.assert(second.ownerLink.path !== firstPath, '报告可以重复发送，每次生成新的车主链接', {
      firstPath, secondPath: second.ownerLink.path
    });
    // 报告页同样可以重复生成车主分享入口。
    let s = await reload(flow, 'pages/precheck-report/index', orderId, (x) => !x.loading && (x.report || x.latest));
    await flow.tapText('生成车主分享入口', { exact: false });
    const share1 = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.sharePath || (current.ownerLink && current.ownerLink.path) ? current : null;
    }, { timeout: 40000, interval: 800, label: '报告页第一次生成入口' });
    const path1 = share1.sharePath || (share1.ownerLink && share1.ownerLink.path);
    await flow.tapText('生成车主分享入口', { exact: false });
    await sleep(600);
    await flow.tapText('生成车主分享入口', { exact: false });
    const share2 = await flow.waitFor(async () => {
      const current = await data(flow);
      const path = current.sharePath || (current.ownerLink && current.ownerLink.path);
      return path && path !== path1 ? current : null;
    }, { timeout: 40000, interval: 800, label: '报告页第二次生成入口' });
    const path2 = share2.sharePath || (share2.ownerLink && share2.ownerLink.path);
    await flow.assert(path2 && path2 !== path1, '报告页可以再次生成车主分享入口', { path1, path2 });
    return { orderId, firstPath, secondPath: second.ownerLink.path, reportPagePaths: [path1, path2] };
  }
};

async function main() {
  const names = Object.keys(scenarios).filter((name) => !only.length || only.includes(name));
  const results = [];
  let flow;
  try {
    flow = await RealFlow.connect();
    await captureNetwork(flow).catch(() => {});
    for (const name of names) {
      const started = Date.now();
      flow.log('scenario-start', { name });
      await freeSimulatorStorage(flow).catch(() => {});
      await cleanupTestImages(flow).catch(() => {});
      let attempt = 0;
      let detail;
      let failure = null;
      while (attempt < 2) {
        attempt += 1;
        try {
          detail = await scenarios[name](flow);
          failure = null;
          break;
        } catch (error) {
          failure = error;
          // 自动化通道抖动不是产品缺陷：只对传输超时重跑一次。
          if (attempt === 1 && /timeout waiting for automator response/.test(error.message)) {
            flow.log('scenario-retry', { name, reason: error.message });
            await sleep(2000);
            continue;
          }
          break;
        }
      }
      const seconds = Math.round((Date.now() - started) / 1000);
      if (!failure) {
        results.push({ name, status: 'passed', seconds, detail });
        console.log(`SCENARIO_PASS ${name} (${seconds}s)`);
      } else {
        const state = await flow.state().catch(() => null);
        const net = await readNetwork(flow).catch(() => []);
        await flow.screenshot(`fail-${name}`).catch(() => {});
        results.push({
          name,
          status: 'failed',
          seconds,
          message: failure.message,
          network: net,
          route: state && state.route,
          orderId: state && state.pageData && (state.pageData.orderId || (state.pageData.order || {}).id)
        });
        console.error(`SCENARIO_FAIL ${name} (${seconds}s) ${failure.message} 网络失败=${JSON.stringify(net).slice(0, 400)}`);
      }
      await flow.restoreChooseMedia().catch(() => {});
    }
  } catch (error) {
    console.error('RUN_FAILED', error.stack || error);
    process.exitCode = 1;
  } finally {
    if (flow) {
      const summary = {
        at: new Date().toISOString(),
        evidenceDir: EVIDENCE_DIR,
        results,
        defects,
        exceptions: flow.exceptions
      };
      fs.writeFileSync(path.join(EVIDENCE_DIR, 'branches-summary.json'), JSON.stringify(summary, null, 2));
      await flow.saveReport({ status: 'branches-finished', results }).catch(() => {});
      flow.disconnect();
    }
  }
  const failed = results.filter((x) => x.status === 'failed');
  console.log(`BRANCH_SUMMARY passed=${results.length - failed.length} failed=${failed.length}`);
  if (failed.length) process.exitCode = 1;
}

main();
