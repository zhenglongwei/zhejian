const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const result = { stage: 'quote-create', checks: [], issues: [] };
const file = path.join(EVIDENCE_DIR, 'quote-create.json');
function save() { fs.writeFileSync(file, JSON.stringify(result, null, 2)); }

async function lineElements(flow) {
  const page = await flow.page();
  return page.$$('.line');
}
async function fillLine(flow, index, data) {
  const selector = (field) => `.line:nth-child(${index + 1}) [data-field="${field}"]`;
  if (data.name !== undefined) await flow.inputSelector(`.line [data-index="${index}"][data-field="name"]`, data.name);
  if (data.qty !== undefined) await flow.inputSelector(`.line [data-index="${index}"][data-field="qty"]`, data.qty);
  if (data.price !== undefined) await flow.inputSelector(`.line [data-index="${index}"][data-field="price"]`, data.price);
  if (data.note !== undefined) await flow.inputSelector(`.line [data-index="${index}"][data-field="note"]`, data.note);
}

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/quote/edit/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/quote/edit/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.lines ? cur : null;
    }, { timeout: 30000, label: '报价页加载' });
    await sleep(1000);
    result.initialLines = s.lines.map(x => ({ key: x.key, name: x.name, qty: x.qty, price: x.priceText, supply: x.supplyType }));
    await flow.screenshot('70-quote-initial');

    // 空报价提交校验。
    if (!s.readOnly && !s.lines.some(x => x.name)) {
      await flow.tapText('发给车主确认', { exact: true });
      await sleep(700);
      s = (await flow.state()).pageData;
      await flow.assert(s.formErrorVisible && s.formErrors.length > 0, '空报价被拦截', s.formErrors);
      result.checks.push('空报价/必填校验');
      await flow.screenshot('71-quote-validation');
      await flow.tapInside('form-error-panel', '.form-error-footer').catch(() => {});
    }

    s = (await flow.state()).pageData;
    if (!s.readOnly && (!s.mainQuote || !['sent', 'confirmed'].includes(s.mainQuote.status))) {
      // 第一条项目：刹车片/刹车盘检查关联的大灯项目，使用明确的服务名称和金额。
      const first = s.lines[0];
      if (!first.name) {
        await fillLine(flow, 0, {
          name: '左前大灯近光灯泡检查更换',
          qty: '1',
          price: '180',
          note: '左前近光亮度不足，检查灯泡及供电后更换'
        });
        // 默认纯服务；若未选中则真实点击。
        s = (await flow.state()).pageData;
        if (s.lines[0].supplyType !== 'service') {
          const lines = await lineElements(flow);
          const service = await lines[0].$('.supply-option[data-value="service"]');
          await service.tap();
        }
        result.checks.push('填写报价项目、数量、金额、类型和说明');
      }

      // 第二个项目验证“含配件”必填信息。
      s = (await flow.state()).pageData;
      if (s.lines.length < 2) await flow.tapText('+ 添加项目', { exact: true });
      await sleep(500);
      s = (await flow.state()).pageData;
      if (!s.lines[1].name) {
        await fillLine(flow, 1, {
          name: '制动系统深度检查',
          qty: '1',
          price: '120',
          note: '结合车主反馈检查制动片、制动盘与制动液'
        });
        const lines = await lineElements(flow);
        const parts = await lines[1].$('.supply-option[data-value="parts"]');
        await parts.tap();
        await sleep(400);
        await flow.inputSelector(`.line [data-index="1"][data-field="partBrand"]`, '测试品牌');
        await flow.inputSelector(`.line [data-index="1"][data-field="partModel"]`, '制动系统检查耗材包');
        await flow.inputSelector(`.line [data-index="1"][data-field="warranty"]`, '施工质量质保 12 个月');
        result.checks.push('含配件项目的来源、品牌、型号、质保填写');
      }

      await sleep(500);
      s = (await flow.state()).pageData;
      result.totalText = s.totalText;
      result.linesBeforeSubmit = s.lines.map(x => ({ name: x.name, qty: x.qty, price: x.priceText, supply: x.supplyType, partSource: x.partSource }));
      await flow.screenshot('72-quote-filled');
      save();

      await flow.tapText('发给车主确认', { exact: true });
      // 可能出现“先发布报告”拦截；报告已发布，不应出现。等待分享面板或错误。
      const outcome = await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        if (cur.quoteOwnerLink) return { type: 'share', cur };
        if (cur.formErrorVisible) return { type: 'errors', cur };
        const text = await flow.inspect();
        if (text.some(x => x.text.includes('报价已保存') || x.text.includes('报价已发出'))) return { type: 'native-success', cur };
        return null;
      }, { timeout: 45000, interval: 1000, label: '报价发送结果' });

      if (outcome.type === 'errors') {
        throw new Error('报价校验未通过 ' + JSON.stringify(outcome.cur.formErrors));
      }
      s = outcome.cur;
      result.quoteOwnerLink = s.quoteOwnerLink;
      result.quoteOwnerPath = s.sharePath || s.quoteOwnerPath || (s.quoteOwnerLink && s.quoteOwnerLink.path) || '';
      result.checks.push('报价真实发出并生成车主确认入口');
      await flow.screenshot('73-quote-sent-share');
      save();
      console.log('QUOTE_CREATED', JSON.stringify({ total: result.totalText, checks: result.checks, path: result.quoteOwnerPath }, null, 2));
    } else {
      result.status = 'already-locked';
      console.log('QUOTE_ALREADY_SENT', JSON.stringify(s.mainQuote));
    }
    result.status = result.status || 'passed';
    save();
  } catch (error) {
    result.status = 'failed';
    result.error = error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    await flow.screenshot('99-quote-create-failure');
    save();
    console.error('QUOTE_CREATE_FAILED', result.error);
    process.exitCode = 1;
  } finally { flow.disconnect(); }
})();
