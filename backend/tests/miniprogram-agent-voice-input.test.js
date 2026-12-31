const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { dedupeTailRepeat, textSimilarity } = require('../../utils/voice-input');

test('语音听写残留：前残稿 + 后正确整句时只保留完整终稿', () => {
  assert.equal(dedupeTailRepeat('我明天想区杭州我明天想去杭州').text, '我明天想去杭州');
  assert.equal(dedupeTailRepeat('帮我查下刹车油帮我查一下刹车油液位').text, '帮我查一下刹车油液位');
  assert.equal(dedupeTailRepeat('刹车油液位正常刹车油液位正常吗').text, '刹车油液位正常吗');
  assert.equal(
    dedupeTailRepeat('帮我检查刹车油液位和轮胎帮我检查刹车油液位和轮胎').text,
    '帮我检查刹车油液位和轮胎'
  );
});

test('纠重不误伤正常重复短词、分句和普通输入', () => {
  assert.equal(dedupeTailRepeat('检查灯光检查灯光检查雨刮').text, '检查灯光检查灯光检查雨刮');
  assert.equal(dedupeTailRepeat('我要报价，我要报价，更换机油').text, '我要报价，我要报价，更换机油');
  assert.equal(dedupeTailRepeat('更换机油更换机油').text, '更换机油更换机油');
  assert.equal(dedupeTailRepeat('把发动机记为异常并绑定照片').text, '把发动机记为异常并绑定照片');
  assert.equal(textSimilarity('检查灯光', '检查轮胎') < 0.68, true);
});

test('AI 输入框不在 bindinput 逐字回写受控 value，失焦与发送前才同步并纠重', () => {
  const js = fs.readFileSync(path.join(__dirname, '../../components/agent-chat/index.js'), 'utf8');
  const wxml = fs.readFileSync(path.join(__dirname, '../../components/agent-chat/index.wxml'), 'utf8');
  const inputFn = js.slice(js.indexOf('onTextInput(event)'), js.indexOf('onTextBlur(event)'));
  assert.ok(inputFn.includes('this._draftText = text'));
  assert.equal(inputFn.includes('this.setData'), false, '输入过程中不能 setData 回写 value');
  assert.equal(inputFn.includes('agentSession.setText'), false, '输入过程中不能同步写草稿存储');
  assert.ok(js.includes('onTextBlur(event)'));
  assert.ok(js.includes('dedupeTailRepeat(raw)'));
  assert.ok(js.includes('dedupeTailRepeat(this.currentDraftText())'));
  assert.ok(wxml.includes('bindblur="onTextBlur"'));
});