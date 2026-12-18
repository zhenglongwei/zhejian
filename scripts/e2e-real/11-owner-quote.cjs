const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const contextFile = path.join(EVIDENCE_DIR, 'flow-context.json');
const resultFile = path.join(EVIDENCE_DIR, 'owner-quote.json');
const context = fs.existsSync(contextFile) ? JSON.parse(fs.readFileSync(contextFile, 'utf8')) : {};
const result = { stage: 'owner-quote', checks: [] };
function save() {
  fs.writeFileSync(contextFile, JSON.stringify(context, null, 2));
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2));
}

(async () => {
  const flow = await RealFlow.connect();
  try {
    let s = (await flow.state()).pageData;
    if (s.quoteOwnerLink && s.quoteOwnerLink.path) {
      context.quoteId = s.quoteOwnerLink.quoteId;
      context.ownerQuotePath = s.quoteOwnerLink.path;
      context.orderId = s.orderId || context.orderId;
      save();
    }
    if (!context.ownerQuotePath) throw new Error('缺少车主报价路径，请先在商家端生成分享入口');
    if (!(await flow.route()).startsWith('pages/owner/quote')) {
      await flow.mp.reLaunch(context.ownerQuotePath);
      await flow.waitRoute('pages/owner/quote/index');
    }
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.detail && cur.lines ? cur : null;
    }, { timeout: 30000, label: '车主报价加载' });
    await sleep(800);
    result.quote = { id: s.detail.quote.id, status: s.detail.quote.status, totalText: s.totalText, lines: s.lines.map(x => ({ name: x.name, amount: x.amountText })) };
    await flow.screenshot('80-owner-quote-preview');

    if (s.detail.quote.status === 'sent') {
      await flow.tapText('确认报价', { exact: false });
      await sleep(700);
      s = (await flow.state()).pageData;
      await flow.assert(s.formErrorVisible && s.formErrors.some(x => x.key === 'line_0' || x.key === 'line_1'),
        '未逐项选择时拦截提交', s.formErrors);
      result.checks.push('车主未逐项选择时不能确认');
      await flow.screenshot('81-owner-quote-validation');
      await flow.tapInside('form-error-panel', '.form-error-footer').catch(() => {});

      await flow.tapSelector('.decision-btn[data-index="0"][data-decision="agree"]');
      await flow.tapSelector('.decision-btn[data-index="1"][data-decision="defer"]');
      await flow.tapSelector('.reason-entry[data-index="1"]');
      await sleep(400);
      await flow.inputSelector('.owner-sheet__input', '本次先处理灯光，制动问题路试后再决定');
      await flow.tapText('保存原因', { exact: true });
      await sleep(500);
      s = (await flow.state()).pageData;
      await flow.assert(s.lines[0].decision === 'agree' && s.lines[1].decision === 'defer', '逐项选择已记录');
      await flow.assert(s.lines[1].decisionNote.includes('路试后再决定'), '暂缓原因已保存');
      result.agreedText = s.agreedText;
      result.checks.push('同意/暂缓/原因填写与同意金额联动');
      await flow.screenshot('82-owner-quote-decisions');
      save();

      await flow.tapText('确认报价', { exact: false });
      result.waitingForNativeConfirm = true;
      save();
      console.log('WAITING_FOR_NATIVE_QUOTE_CONFIRM');
      const confirmed = await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.detail.quote.status === 'confirmed' ? cur : null;
      }, { timeout: 180000, interval: 1000, label: '原生确认后报价锁定' });
      result.confirmedAt = confirmed.detail.quote.confirmedAt;
      result.decisions = confirmed.lines.map(x => ({ name: x.name, decision: x.decision, note: x.decisionNote }));
      result.checks.push('车主确认报价，版本锁定');
    } else {
      result.checks.push('报价已确认，复用现状');
      result.decisions = s.lines.map(x => ({ name: x.name, decision: x.decision, note: x.decisionNote }));
    }
    result.status = 'passed';
    save();
    await flow.screenshot('83-owner-quote-confirmed');
    console.log('OWNER_QUOTE_DONE', JSON.stringify(result, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    await flow.screenshot('99-owner-quote-failure');
    save();
    console.error('OWNER_QUOTE_FAILED', result.error);
    process.exitCode = 1;
  } finally { flow.disconnect(); }
})();
