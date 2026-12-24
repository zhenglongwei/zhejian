const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const WORK_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/施工场景.png';
const resultFile = path.join(EVIDENCE_DIR, 'work-evidence.json');
const result = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : { stage: 'work-evidence', checks: [], issues: [] };
function save() { fs.writeFileSync(resultFile, JSON.stringify(result, null, 2)); }

(async () => {
  const flow = await RealFlow.connect();
  try {
    if (await flow.route() !== 'pages/work-evidence/index') {
      await flow.mp.reLaunch(`/pages/work-evidence/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/work-evidence/index');
    }
    await sleep(800);
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.items && cur.items.length ? cur : null;
    }, { timeout: 30000, label: '施工项目加载' });
    await sleep(800);

    s = (await flow.state()).pageData;
    if (!s.items[0].groups.find(g => g.kind === 'finish').photos.length) {
      await flow.useTestImage(WORK_IMAGE);
      const page = await flow.page();
      const card = (await page.$$('.work-card'))[0];
      const adds = await card.$$('.work-add-photo');
      let clicked = false;
      for (const add of adds) {
        if ((await add.text()).includes('完工照') || (await add.text()).includes('完工')) {
          await add.tap();
          clicked = true;
          break;
        }
      }
      if (!clicked && adds.length) { await adds[0].tap(); clicked = true; }
      await flow.assert(clicked, '点击完工照上传');
      await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        const group = cur.items[0].groups.find(g => g.kind === 'finish');
        return group.photos.some(p => (p.url || p.previewUrl) && !p.uploading && !p.uploadError && p.saved !== false);
      }, { timeout: 60000, interval: 1000, label: '完工照上传' });
      result.checks.push('施工完工照真实上传');
    }

    s = (await flow.state()).pageData;
    if (!s.items[0].note) {
      // 照片上传后再点 AI 识图；若服务不可用或看不清，保留证据并手工填写。
      await flow.tapText('AI 识图写施工说明', { exact: true });
      const ai = await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        const it = cur.items[0];
        if (it.noteAiState === 'review' && it.noteAiProposal) return { type: 'proposal', item: it };
        if (it.noteAiState === 'success' && it.note) return { type: 'filled', item: it };
        if (it.noteAiState === 'error' && it.noteAiMessage) return { type: 'error', item: it };
        return null;
      }, { timeout: 90000, interval: 1500, label: 'AI 识图结果' }).catch(error => ({ type: 'timeout', error: error.message }));
      result.aiRecognize = ai.type;
      if (ai.type === 'proposal') {
        result.checks.push('已有手写说明时 AI 识图展示建议，不自动覆盖');
        await flow.screenshot('94-work-ai-proposal');
        await flow.tapText('采用建议', { exact: true });
        await sleep(600);
      } else if (ai.type === 'filled') {
        result.checks.push('AI 识图根据施工照片写入施工说明');
        await flow.screenshot('94-work-ai-filled');
      } else {
        result.issues.push({ type: 'ai-recognize', outcome: ai });
        await flow.screenshot('94-work-ai-unavailable');
      }
      s = (await flow.state()).pageData;
      if (!s.items[0].note) {
        await flow.inputSelector('.work-note[data-index="0"]', '已检查左前大灯灯泡与供电线路，更换灯泡并复测近光、远光，照明恢复正常');
      }
    }

    await sleep(1500);
    await flow.screenshot('95-work-note-photo');
    // 先保存，再点确认完工；这两个都是真实按钮。
    await flow.tapText('保存', { exact: true });
    await sleep(4000);
    s = (await flow.state()).pageData;
    console.log('AFTER_SAVE', JSON.stringify({ note: s.items[0].note, missing: s.items[0].missing, saving: s.items[0].saving }));
    await flow.tapText('确认完工', { exact: true });
    await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.items[0].completedAt ? cur : null;
    }, { timeout: 60000, interval: 1000, label: '逐项完工确认' });
    result.checks.push('施工说明、完工照、逐项确认完工');
    result.status = 'passed';
    save();
    await flow.screenshot('96-work-completed');
    console.log('WORK_DONE', JSON.stringify(result, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    await flow.screenshot('99-work-failure');
    save();
    console.error('WORK_FAILED', result.error);
    process.exitCode = 1;
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})();
