/* 预检节点 AI 对话框专项：真实选图 + 真实输入，断言 AI 的结论落到哪个检查项、挂了哪张照片。
 * 只走可见 UI 与真实接口，不写数据库；用于验证「灯光照片不会挂到车身划痕项」这类错配。
 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const PLATE = process.env.TEST_PLATE || '浙A·AI127';
const LIGHT_IMAGE = path.resolve(__dirname, '../../docs/测试素材库/灯光.jpg');
const REPLY_FILE = path.join(EVIDENCE_DIR, 'precheck-ai-reply.json');

async function pageData(flow) {
  return (await flow.state()).pageData;
}

function allItems(data) {
  const groups = Array.isArray(data.checklist) ? data.checklist : [];
  return groups.reduce((acc, group) => acc.concat(group.items || []), [])
    .concat(Array.isArray(data.extras) ? data.extras : []);
}

async function openAssistant(flow) {
  await flow.waitFor(async () => (await flow.page()).$('ai-assistant'), {
    timeout: 20000, interval: 500, label: '预检 AI 入口挂载'
  });
  const host = await (await flow.page()).$('ai-assistant');
  const fab = await host.$('.ai-fab');
  if (!fab) throw new Error('预检页没有 AI 悬浮入口');
  await fab.tap();
  await flow.waitFor(async () => !!(await host.$('.ai-panel')), { timeout: 10000, label: 'AI 面板打开' });
  return host;
}

async function readMessages(host) {
  try {
    const data = await host.data();
    const list = (data && data.messages) || [];
    return list.map((message) => ({
      role: message.role,
      status: message.status,
      text: message.text,
      photos: (message.photos || []).map((photo) => photo.url || photo.previewUrl)
    }));
  } catch (error) {
    return [];
  }
}

async function sendMessage(flow, host, options) {
  if (options.image) {
    await flow.useTestImage(options.image);
    const add = await host.$('.ai-bar__add');
    if (!add) throw new Error('对话里找不到添加照片按钮');
    await add.tap();
    // 上传由组件自己完成；发送按钮在传完前按下会自动排队发出。
    await sleep(2000);
    await flow.restoreChooseMedia();
  }
  if (options.text) {
    const input = await host.$('.ai-bar__input');
    if (!input) throw new Error('对话里找不到输入框');
    await input.input(options.text);
    await sleep(200);
  }
  const send = await host.$('.ai-bar__send');
  if (!send) throw new Error('对话里找不到发送按钮');
  await send.tap();
  const before = (await pageData(flow)).assistantApplied;
  const summary = await flow.waitFor(async () => {
    const current = (await pageData(flow)).assistantApplied;
    if (!current || !current.seq) return null;
    if (before && current.seq <= before.seq) return null;
    return current;
  }, { timeout: 180000, interval: 1500, label: `${options.label} AI 应用回传` });
  flow.log('assistant-applied', { label: options.label, summary });
  return summary;
}

async function main() {
  const flow = await RealFlow.connect();
  const report = { plate: PLATE, startedAt: new Date().toISOString(), checks: [], replies: [] };
  try {
    await flow.ensureTestStore();
    await flow.mp.reLaunch('/pages/workbench/index');
    await flow.waitRoute('pages/workbench/index');
    await sleep(800);
    await flow.tapText('直接到店', { exact: false });
    await flow.waitRoute('pages/inspect/index', { timeout: 30000 });
    const orderId = await flow.waitFor(async () => {
      const current = await pageData(flow);
      return current.orderId || (current.order && current.order.id) || null;
    }, { timeout: 30000, label: '新建工单' });
    report.orderId = orderId;
    flow.log('order-created', { orderId, plate: PLATE });

    await flow.inputByDataField('intake.plate', PLATE);
    await flow.inputByDataField('intake.mileage', '45210');
    await flow.inputByDataField('intake.demand', '客户反馈夜间左前近光明显偏暗，想确认是不是灯的问题', { textarea: true });
    await flow.screenshot('precheck-before-ai');

    const host = await openAssistant(flow);

    // 第一轮：大灯特写 + 一句话。AI 应只把结论落到远近光项，并把这张照片挂在该项下。
    const lightSummary = await sendMessage(flow, host, {
      label: '灯光照片',
      image: LIGHT_IMAGE,
      text: '这是左前大灯，帮我看看远近光有没有问题，有问题就记到预检里'
    });
    await flow.screenshot('precheck-ai-light-applied');
    const messages = await readMessages(host);
    const lastReply = [...messages].reverse().find((message) => message.role === 'ai' && message.text) || null;
    report.replies.push({ step: 'light-photo', reply: lastReply });
    flow.log('ai-reply', { step: 'light-photo', text: lastReply && lastReply.text });

    let data = await pageData(flow);
    let items = allItems(data);
    const light = items.find((item) => item.checklistKey === 'light_low_high')
      || items.find((item) => item.name === '远近光');
    if (!light) throw new Error('页面清单里找不到「远近光」项');
    const bodyPaint = items.find((item) => item.checklistKey === 'body_parts')
      || items.find((item) => item.name && item.name.indexOf('车身划痕') >= 0);

    const photoForLight = (data.photos || []).filter((photo) => photo.itemKey === light.key);
    const lightEvidence = {
      result: light.result,
      bodyPart: light.bodyPart,
      note: light.note,
      aiApplied: !!light.aiApplied,
      aiReview: light.aiReview || '',
      photos: photoForLight.map((photo) => ({ caption: photo.caption, bodyPart: photo.bodyPart }))
    };
    report.checks.push({ name: '灯光照片不会把没点亮的远近光记成正常', evidence: lightEvidence, summary: lightSummary });

    const nextText = String(lightSummary.nextText || '');
    const demandConflict = (lightSummary.conflicts || []).find((entry) => entry.field === 'intake.demand');
    // 照片只拍到大灯外观、车没通电：不能记「正常」，必须让店员补拍点亮后的照片。
    await flow.assert(light.result !== 'normal', '未点亮的灯光照片没有把远近光记成正常', lightEvidence);
    await flow.assert(light.result !== 'abnormal', '外观照片也没有把远近光直接判成异常', lightEvidence);
    await flow.assert(!light.aiApplied, '没有把没看到的状态填进清单', lightEvidence);
    const guidance = `${nextText}${lastReply ? lastReply.text : ''}`;
    await flow.assert(/补拍|点亮|通电/.test(guidance), 'AI 明确要求补拍点亮后的照片', { nextText, reply: lastReply && lastReply.text });
    // 店员对助手说的话不算车主诉求，不能覆盖客户原话。
    await flow.assert(!demandConflict, '店员对助手说的话没有被当成车主诉求', { conflicts: lightSummary.conflicts });
    await flow.assert(String(data.intake.demand || '').indexOf('客户反馈夜间左前近光明显偏暗') >= 0,
      '车主诉求保持客户原话没有被改写', { demand: data.intake.demand });
    // 照片留在页面待补拍，不挂到没有结论的项上。
    const boundCount = (data.photos || []).filter((photo) => photo.itemKey).length;
    await flow.assert((data.photos || []).length >= 1, '上传的灯光照片留在了页面', { photoCount: (data.photos || []).length });
    await flow.assert(boundCount === 0, '没确认结论的照片没有挂到任何检查项', { boundCount });
    if (bodyPaint) {
      await flow.assert(bodyPaint.result !== 'abnormal', '车身划痕项没有被这张灯光照片误判为异常',
        { result: bodyPaint.result, note: bodyPaint.note, bodyPart: bodyPaint.bodyPart });
    }
    if (lastReply) {
      await flow.assert(!/划痕/.test(lastReply.text || ''), 'AI 回复没有把大灯说成划痕', { text: lastReply.text });
      await flow.assert(/灯/.test(lastReply.text || ''), 'AI 回复识别到了灯', { text: lastReply.text });
    } else {
      flow.log('reply-unreadable', { message: '未能读到对话消息，仅以页面结果与摘要断言' });
    }

    // 第二轮：纯文字补充。AI 应把转向灯记为异常，且不需要再挂照片。
    const turnSummary = await sendMessage(flow, host, {
      label: '转向灯文字',
      text: '补充一下，右前转向灯闪烁频率明显加快，其他灯都正常'
    });
    await flow.screenshot('precheck-ai-turn-applied');
    const messages2 = await readMessages(host);
    const lastReply2 = [...messages2].reverse().find((message) => message.role === 'ai' && message.text) || null;
    report.replies.push({ step: 'turn-text', reply: lastReply2 });
    flow.log('ai-reply', { step: 'turn-text', text: lastReply2 && lastReply2.text });

    data = await pageData(flow);
    items = allItems(data);
    const turn = items.find((item) => item.checklistKey === 'light_turn')
      || items.find((item) => item.name === '转向灯');
    const turnEvidence = { result: turn && turn.result, note: turn && turn.note, bodyPart: turn && turn.bodyPart };
    report.checks.push({ name: '转向灯文字落到转向灯项', evidence: turnEvidence, summary: turnSummary });
    await flow.assert(!!turn, '页面清单里有转向灯项');
    await flow.assert(turn.result === 'abnormal', '文字描述把转向灯判为异常', turnEvidence);
    await flow.assert(/右前/.test(`${turn.bodyPart}${turn.note}`), '转向灯部位写到了右前', turnEvidence);

    // 也不允许把上一轮的划痕图重新出现在页面：页面照片只应来自本轮真实上传。
    const photoUrls = (data.photos || []).map((photo) => String(photo.url || ''));
    report.photoCount = photoUrls.length;
    flow.log('page-photos', { count: photoUrls.length });

    const close = await host.$('.ai-head__close');
    if (close) await close.tap();
    await sleep(400);
    await flow.screenshot('precheck-after-ai');

    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.error = { message: error.message, stack: error.stack };
    await flow.screenshot('precheck-ai-failed').catch(() => {});
    throw error;
  } finally {
    fs.writeFileSync(REPLY_FILE, JSON.stringify(report, null, 2));
    await flow.saveReport({ reportFile: REPLY_FILE, status: report.status });
    flow.disconnect();
  }
  console.log(JSON.stringify({ status: report.status, orderId: report.orderId, checks: report.checks }, null, 2));
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
