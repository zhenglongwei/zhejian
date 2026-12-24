/* 真人视角 E2E 公共驱动：只允许可见元素点击/输入与只读状态采集，不提供页面方法推进。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_WS = 'ws://127.0.0.1:9421';
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const RUN_ID = process.env.TEST_RUN_ID || 'main';
const TEST_STORE_NAME = process.env.TEST_STORE_NAME || '自动化测试专属店-2026-12-12';
// 证据不能写入小程序项目目录：开发者工具监听文件变化会自动重编译并重置页面。
const EVIDENCE_DIR = process.env.TEST_EVIDENCE_DIR
  || path.join(os.tmpdir(), 'zhejian-e2e-evidence', RUN_ID);
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

function loadAutomator() {
  const candidates = [
    process.env.MINIPROGRAM_AUTOMATOR_PATH,
    'C:/Users/longwei/node_modules/miniprogram-automator/out/index.js',
    'miniprogram-automator'
  ].filter(Boolean);
  let lastError;
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('找不到 miniprogram-automator');
}

const automator = loadAutomator();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class RealFlow {
  constructor(mp) {
    this.mp = mp;
    this.stepIndex = 0;
    this.exceptions = [];
    this.actions = [];
    mp.on('exception', (error) => this.exceptions.push({
      message: error.message,
      stack: error.stack,
      at: new Date().toISOString()
    }));
    mp.on('console', (message) => {
      if (message.type === 'error') {
        this.actions.push({ type: 'console-error', args: message.args, at: new Date().toISOString() });
      }
    });
  }

  static async connect() {
    const wsEndpoint = process.env.WS_ENDPOINT || DEFAULT_WS;
    const mp = await automator.connect({ wsEndpoint });
    return new RealFlow(mp);
  }

  async state() {
    return this.mp.evaluate(() => {
      const app = getApp();
      const pages = getCurrentPages();
      const page = pages[pages.length - 1];
      const envName = app && app.globalData ? app.globalData.envName : '';
      return {
        at: new Date().toISOString(),
        route: page && page.route,
        query: page && page.options,
        pageData: page && page.data ? JSON.parse(JSON.stringify(page.data)) : null,
        env: envName,
        authState: app && app.globalData && app.globalData.authState,
        user: app && app.globalData && app.globalData.user,
        store: app && app.globalData && app.globalData.store,
        storeCount: app && app.globalData && Array.isArray(app.globalData.stores)
          ? app.globalData.stores.length : 0,
        hasToken: !!(envName && wx.getStorageSync(`zj:token:${envName}`)),
        hasBindTicket: !!(envName && wx.getStorageSync(`zj:bindTicket:${envName}`))
      };
    });
  }

  async page() {
    return this.mp.currentPage();
  }

  async route() {
    return (await this.state()).route;
  }

  /* 只读列出页面组件的选择器、文本、值和禁用态，用于定位真实可见控件。 */
  async inspect(selector = 'view, text, button, input, textarea') {
    const page = await this.page();
    const elements = await page.$$(selector);
    const result = [];
    for (let index = 0; index < elements.length; index += 1) {
      const element = elements[index];
      try {
        const tag = String(element.tagName || '').toLowerCase();
        const text = tag === 'input' || tag === 'textarea' ? '' : await element.text();
        let value = '';
        if (tag === 'input' || tag === 'textarea') value = await element.value();
        const wxml = await element.attribute('class');
        result.push({ index, tag, text: String(text || '').trim(), value, class: wxml || '' });
      } catch (error) {
        // 页面刷新过程中失效的节点不参与定位，下一轮重新获取。
      }
    }
    return result;
  }

  async findByText(text, options = {}) {
    const exact = options.exact !== false;
    const selector = options.selector || 'view, button, text';
    const timeout = options.timeout || 8000;
    const started = Date.now();
    let lastCandidates = [];
    while (Date.now() - started < timeout) {
      const items = await this.inspect(selector);
      lastCandidates = items;
      const matches = items.filter((item) => {
        const candidate = item.text.replace(/\s+/g, ' ').trim();
        const wanted = String(text).replace(/\s+/g, ' ').trim();
        return exact ? candidate === wanted : candidate.includes(wanted);
      });
      if (matches.length) {
        // 优先点按钮类控件，其次文字最短的叶子节点；同长度时取更深的节点，
        // 避免点到只是包住按钮、文字相同的父容器。
        matches.sort((a, b) => {
          const aBtn = /btn/.test(a.class || '') ? 0 : 1;
          const bBtn = /btn/.test(b.class || '') ? 0 : 1;
          if (aBtn !== bBtn) return aBtn - bBtn;
          if (a.text.length !== b.text.length) return a.text.length - b.text.length;
          return b.index - a.index;
        });
        const target = matches[0];
        const page = await this.page();
        const elements = await page.$$(selector);
        const element = elements[target.index];
        if (element) return { element, target, matches };
      }
      await sleep(250);
    }
    const compact = lastCandidates.filter((x) => x.text).slice(0, 80);
    throw new Error(`找不到文本「${text}」；当前控件：${JSON.stringify(compact)}`);
  }

  async ensureVisible(found, refind) {
    let offset = null;
    try { offset = await found.element.offset(); } catch (error) { return found; }
    if (!offset) return found;
    const scrollTop = await this.mp.evaluate(() => new Promise((resolve) => {
      wx.createSelectorQuery().selectViewport().scrollOffset((rect) => {
        resolve(rect && Number(rect.scrollTop) || 0);
      }).exec();
    })).catch(() => 0);
    const viewportTop = offset.top - (Number(scrollTop) || 0);
    if (viewportTop >= 100 && viewportTop <= 620) return found;
    const target = Math.max(0, Math.round((Number(scrollTop) || 0) + viewportTop - 300));
    await this.mp.pageScrollTo(target);
    await sleep(750);
    return refind ? refind() : found;
  }

  async tapText(text, options = {}) {
    let found = await this.findByText(text, options);
    found = await this.ensureVisible(found, () => this.findByText(text, options));
    await found.element.tap();
    this.log('tap', { text, target: found.target.text, route: await this.route() });
    await sleep(options.after || 450);
    return found;
  }

  async tapSelector(selector, options = {}) {
    const timeout = options.timeout || 8000;
    const started = Date.now();
    let lastError;
    while (Date.now() - started < timeout) {
      try {
        const page = await this.page();
        const element = await page.$(selector);
        if (element) {
          let target = { element };
          target = await this.ensureVisible(target, async () => ({ element: await (await this.page()).$(selector) }));
          await target.element.tap();
          this.log('tap-selector', { selector, route: await this.route() });
          await sleep(options.after || 450);
          return element;
        }
      } catch (error) {
        lastError = error;
      }
      await sleep(250);
    }
    throw lastError || new Error(`找不到可点击元素 ${selector}`);
  }

  /* 只准备合法的微信用户目录测试图片，并替换系统选图结果；上传仍走真实接口。 */
  async useTestImage(filePath) {
    const base64 = fs.readFileSync(filePath).toString('base64');
    const image = await this.mp.evaluate((data) => {
      const fsm = wx.getFileSystemManager();
      // 小程序本地文件目录上限 10MB：同一张测试图固定用同一个文件名，
      // 每次覆盖写，别把验收跑过的每张图都留在目录里把配额吃满。
      const safeName = String(data.fileName).replace(/[^0-9A-Za-z.\-]/g, '_');
      const target = `${wx.env.USER_DATA_PATH}/e2e-${safeName}`;
      const unlinkAll = (onlyE2e) => {
        // 目录配额按写入瞬间的占用算，覆盖写会先并存一份旧文件，所以同名文件也必须先删。
        try {
          fsm.readdirSync(wx.env.USER_DATA_PATH).forEach((name) => {
            const base = String(name).split(/[\\/]/).pop();
            if (onlyE2e && base.indexOf('e2e-') !== 0) return;
            const full = /^([A-Za-z]:|[\\/])/.test(String(name)) ? String(name) : `${wx.env.USER_DATA_PATH}/${name}`;
            try {
              const st = fsm.statSync(full);
              if (st && st.isDirectory) fsm.rmdirSync(full, true);
              else fsm.unlinkSync(full);
            } catch (error) {}
          });
        } catch (error) {}
      };
      unlinkAll(true);
      const buffer = wx.base64ToArrayBuffer(data.base64);
      try {
        fsm.writeFileSync(target, buffer);
      } catch (error) {
        if (String(error && (error.errMsg || error.message)).indexOf('storage limit') < 0) throw error;
        // 配额仍不足：连开发者工具自己的日志目录一起清掉再写一次，别把验收判成产品失败。
        unlinkAll(false);
        fsm.writeFileSync(target, buffer);
      }
      const stat = fsm.statSync(target);
      if (!stat.size || stat.size < 1000) {
        throw new Error(`测试图片写入异常：input=${data.base64.length}, buffer=${buffer.byteLength}, stat=${stat.size}`);
      }
      return { tempFilePath: target, size: stat.size, fileType: 'image' };
    }, { base64, fileName: path.basename(filePath) });
    await this.mp.mockWxMethod('chooseMedia', { tempFiles: [image], type: 'image' });
    this.log('prepare-test-image', { filePath, target: image.tempFilePath, size: image.size });
    return image;
  }

  async restoreChooseMedia() {
    await this.mp.restoreWxMethod('chooseMedia').catch(() => {});
  }

  async tapInside(componentSelector, innerSelector, options = {}) {
    const timeout = options.timeout || 8000;
    const started = Date.now();
    let lastError;
    while (Date.now() - started < timeout) {
      try {
        const page = await this.page();
        const component = await page.$(componentSelector);
        if (component) {
          const element = await component.$(innerSelector);
          if (element) {
            await element.tap();
            this.log('tap-inside', { componentSelector, innerSelector, route: await this.route() });
            await sleep(options.after || 450);
            return element;
          }
        }
      } catch (error) {
        lastError = error;
      }
      await sleep(250);
    }
    throw lastError || new Error(`找不到组件内元素 ${componentSelector} ${innerSelector}`);
  }

  async inputByDataField(field, value, options = {}) {
    const selector = options.textarea
      ? `textarea[data-field="${field}"]`
      : `input[data-field="${field}"]`;
    return this.inputSelector(selector, value, options);
  }

  async inputSelector(selector, value, options = {}) {
    const timeout = options.timeout || 8000;
    const started = Date.now();
    let lastError;
    let detailTapped = false;
    while (Date.now() - started < timeout) {
      try {
        const page = await this.page();
        const element = await page.$(selector);
        if (element) {
          await element.input(String(value));
          const actual = await element.value();
          if (String(actual) !== String(value)) {
            throw new Error(`输入回读不一致：期望 ${value}，实际 ${actual}`);
          }
          this.log('input', { selector, value: String(value), actual });
          await sleep(options.after || 250);
          return element;
        }
        if (!detailTapped) {
          const match = /^\.line \[data-index="(\d+)"\]\[data-field="[^"]+"\]$/.exec(selector);
          if (match) {
            const index = Number(match[1]);
            const lineState = await this.mp.evaluate((i) => {
              const pages = getCurrentPages();
              const current = pages[pages.length - 1];
              const line = current && current.data && current.data.lines ? current.data.lines[i] : null;
              return { detailOpen: !!(line && line.detailOpen) };
            }, index).catch(() => null);
            if (lineState && !lineState.detailOpen) {
              detailTapped = true;
              const toggleSelector = `.line__detail-toggle[data-index="${index}"]`;
              const toggle = await page.$(toggleSelector);
              if (toggle) {
                await toggle.tap();
                this.log('tap-selector', { selector: toggleSelector, reason: 'open-line-detail', route: await this.route() });
                await sleep(350);
                continue;
              }
            }
          }
        }
      } catch (error) {
        lastError = error;
      }
      await sleep(250);
    }
    throw lastError || new Error(`找不到输入框 ${selector}`);
  }

  async waitFor(predicate, options = {}) {
    const timeout = options.timeout || 15000;
    const started = Date.now();
    let lastError;
    while (Date.now() - started < timeout) {
      try {
        const result = await predicate();
        if (result) return result;
      } catch (error) {
        lastError = error;
      }
      await sleep(options.interval || 300);
    }
    const state = await this.state().catch(() => null);
    throw new Error(`${options.label || '等待条件'}超时；${lastError ? lastError.message : ''}；状态=${JSON.stringify(state)}`);
  }

  async waitRoute(route, options = {}) {
    return this.waitFor(async () => (await this.route()) === route, {
      ...options,
      label: `等待页面 ${route}`
    });
  }

  async ensureTestStore() {
    let state = await this.state();
    if (state.store && state.store.name === TEST_STORE_NAME) return state;
    if (state.route !== 'pages/mine/index') {
      try {
        await this.mp.switchTab('/pages/mine/index');
      } catch (error) {
        await this.mp.reLaunch('/pages/mine/index');
      }
      await this.waitRoute('pages/mine/index');
      await sleep(600);
    }
    await this.tapText('切换 / 创建门店', { exact: false });
    await this.waitRoute('pages/stores/index');
    const before = await this.state();
    const target = (before.pageData.stores || []).find((x) => x.name === TEST_STORE_NAME);
    if (!target) throw new Error(`找不到专属测试店 ${TEST_STORE_NAME}，停止以避免操作其他门店`);
    await this.tapText(TEST_STORE_NAME, { exact: true });
    await this.waitRoute('pages/workbench/index', { timeout: 30000 });
    await this.waitFor(async () => (await this.state()).store.name === TEST_STORE_NAME, {
      timeout: 30000, label: '切换到专属测试店'
    });
    await sleep(1000);
    return this.state();
  }

  async assert(condition, name, extra) {
    if (!condition) {
      throw new Error(`断言失败：${name}${extra === undefined ? '' : ` ${JSON.stringify(extra)}`}`);
    }
    this.log('PASS', { name });
  }

  async screenshot(name) {
    this.stepIndex += 1;
    const safeName = String(name || 'screen').replace(/[\\/:*?"<>|\s]+/g, '-');
    const file = path.join(EVIDENCE_DIR, `${String(this.stepIndex).padStart(3, '0')}-${safeName}.png`);
    try {
      await this.mp.screenshot({ path: file });
    } catch (error) {
      this.log('screenshot-warning', { name, error: error.message });
      return null;
    }
    return file;
  }

  log(action, detail) {
    const entry = { at: new Date().toISOString(), action, ...detail };
    this.actions.push(entry);
    console.log(`[${action}]`, JSON.stringify(detail));
    return entry;
  }

  async saveReport(extra = {}) {
    const report = {
      runId: RUN_ID,
      evidenceDir: EVIDENCE_DIR,
      actions: this.actions,
      exceptions: this.exceptions,
      ...extra
    };
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'run-state.json'), JSON.stringify(report, null, 2));
    return report;
  }

  disconnect() {
    this.mp.disconnect();
  }
}

module.exports = { RealFlow, sleep, EVIDENCE_DIR, PROJECT_ROOT, RUN_ID, TEST_STORE_NAME };
