const api = require('../../services/api');

const MAX_PHOTOS = 9;
const NODE_LABELS = { precheck: '预检', quote: '报价', settlement: '结算', work: '施工', quality: '质检', teardown: '拆检', completion: '竣工', delivery: '交车', case: '案例' };
const TIME_GAP = 3 * 60 * 1000;
// 推进按钮：是否满足推进条件由各页面自己校验，这里只负责把店员的选择交回去。
// 不满足时各节点只给「继续补齐」；只有预检有「仍然报价」这一条留痕放行的路。
const ADVANCE_ACTIONS = {
  next: { label: '进入下一步', primary: true },
  quote: { label: '进入报价', primary: true },
  continue: { label: '继续补齐', primary: false },
  force: { label: '仍然提交', primary: false }
};
// 预检沿用原来的按钮文案，节点之外才用通用文案。
const PRECHECK_ADVANCE_LABELS = { continue: '继续预检', force: '仍然报价' };
// 未记录项的处置方式：店员说「全部好了」但还有没记录的项目时逐项询问。
const GAP_ACTIONS = { unchecked: '未检', normal: '已检正常', abnormal: '已检异常', inspect: '现在去检测' };
// 下一步入口的默认文案：报价页沿用原文案，其他节点说「进入下一步」。
const DEFAULT_ADVANCE_URL_LABEL = '进入下一步';
const QUOTE_URL_LABEL = '去报价页确认';

function messageId() {
  return 'm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
}

function clock(value) {
  const date = value ? new Date(value) : new Date();
  const pad = (part) => (part < 10 ? '0' + part : String(part));
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function toMessage(raw, node) {
  const applied = raw.applied && typeof raw.applied === 'object' ? raw.applied : null;
  return {
    id: raw.id,
    role: raw.role === 'ai' ? 'ai' : 'user',
    status: raw.status || 'done',
    text: raw.text || '',
    photos: Array.isArray(raw.photos) ? raw.photos : [],
    applicable: raw.applicable !== false,
    notice: raw.notice || '',
    details: Array.isArray(raw.details) ? raw.details : [],
    // 旧对话没有冲突与清单外新增字段，补齐默认值，渲染时不必再判断。
    applied: applied ? withAppliedDefaults(applied, raw.id, node) : null,
    createdAt: raw.createdAt || Date.now()
  };
}

// 分不清是不是车主诉求时的追问：店员点一个选项，组件只把选择交回页面。
function normalizeAsk(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const question = String(raw.question || '').trim();
  const value = String(raw.value || '').trim();
  if (!question || !value) return null;
  return {
    id: raw.id || 'a1',
    kind: 'demand',
    question,
    value,
    acceptLabel: raw.acceptLabel || '记为车主诉求',
    rejectLabel: raw.rejectLabel || '只是检查发现',
    status: ['pending', 'accepted', 'rejected'].includes(raw.status) ? raw.status : 'pending',
    acceptedText: raw.acceptedText || '',
    rejectedText: raw.rejectedText || ''
  };
}

function chatSub(node) {
  const label = NODE_LABELS[node] || '';
  return `${label ? label + ' · ' : ''}发照片或写一句话`;
}

function withAppliedDefaults(applied, messageId, node) {
  return Object.assign({}, applied, {
    customText: applied.customText || '',
    liftText: applied.liftText || '',
    planText: applied.planText || '',
    nextText: applied.nextText || '',
    unclearText: applied.unclearText || '',
    progressText: applied.progressText || '',
    quoteText: applied.quoteText || '',
    oralText: applied.oralText || '',
    ask: normalizeAsk(applied.ask),
    // 「车主可能问的问题」：只给门店看，一问一答都齐全才渲染。
    questions: (Array.isArray(applied.questions) ? applied.questions : [])
      .filter((entry) => entry && entry.question && entry.answer)
      .slice(0, 4),
    advance: normalizeAdvance(applied.advance, node),
    // 改判回执：改了哪一项、原来是什么、现在是什么，店员照着能核对，也能撤回。
    corrections: (Array.isArray(applied.corrections) ? applied.corrections : [])
      .map((correction) => Object.assign({}, correction, {
        messageId,
        kind: correction.kind === 'remove' ? 'remove' : 'correct'
      })),
    // 店员说「全部好了」时逐项协商的未记录项。
    gaps: (Array.isArray(applied.gaps) ? applied.gaps : [])
      .map((gap) => Object.assign({}, gap, { messageId })),
    undoable: !!applied.undoable,
    undoneText: applied.undoneText || '',
    // 每条冲突自带所属消息编号，渲染时不必再向外层取。
    conflicts: (Array.isArray(applied.conflicts) ? applied.conflicts : [])
      .map((conflict) => Object.assign({}, conflict, { messageId }))
  });
}

// 按钮文案优先用页面给的字（例如 nextLabel / continueLabel / forceLabel），没有才用默认。
function advanceLabel(action, raw, node) {
  const given = String(raw[`${action}Label`] || '').trim();
  if (given) return given;
  if (node === 'precheck' && PRECHECK_ADVANCE_LABELS[action]) return PRECHECK_ADVANCE_LABELS[action];
  return ADVANCE_ACTIONS[action].label;
}

// 推进按钮与下一步入口由应用结果驱动：没有可点的按钮也没有入口时不渲染这一块。
function normalizeAdvance(raw, node) {
  if (!raw || typeof raw !== 'object') return null;
  const choices = (Array.isArray(raw.choices) ? raw.choices : [])
    .filter((action) => ADVANCE_ACTIONS[action])
    .map((action) => ({
      action,
      label: advanceLabel(action, raw, node),
      primary: ADVANCE_ACTIONS[action].primary
    }));
  // quoteUrl 是老写法，nextUrl 是各节点通用的下一步入口，两者都按同一入口跳转。
  const nextUrl = raw.nextUrl || raw.quoteUrl || '';
  const nextLabel = String(raw.nextUrlLabel || '').trim()
    || (raw.quoteUrl && !raw.nextUrl ? QUOTE_URL_LABEL : DEFAULT_ADVANCE_URL_LABEL);
  if (!choices.length && !nextUrl) return null;
  return {
    status: ['ready', 'blocked', 'done'].includes(raw.status) ? raw.status : 'ready',
    hint: raw.hint || '',
    choices,
    nextUrl,
    nextLabel,
    quoteUrl: raw.quoteUrl || ''
  };
}

// 每条消息都带时间；与上一条间隔超过 3 分钟才显示，避免满屏时间。
function withTime(messages) {
  let previous = 0;
  return messages.map((message) => {
    const at = new Date(message.createdAt).getTime() || Date.now();
    const showTime = !previous || at - previous >= TIME_GAP;
    previous = at;
    return Object.assign({}, message, { time: clock(message.createdAt), showTime });
  });
}

// 对话式 AI 助手：店员发照片和文字，AI 回复并把能用的内容直接应用到页面，应用结果回到对话里。
Component({
  properties: {
    node: {
      type: String,
      value: 'precheck'
    },
    orderId: {
      type: String,
      value: ''
    },
    context: {
      type: Object,
      value: { items: [] }
    },
    // 页面应用完成后回传的结果，合并进对应的 AI 消息。
    applied: {
      type: Object,
      value: null,
      observer(next) {
        if (next && next.seq) this.attachApplied(next);
      }
    }
  },

  data: {
    open: false,
    maxPhotos: MAX_PHOTOS,
    nodeLabel: '',
    headSub: '',
    messages: [],
    attachments: [],
    text: '',
    sending: false,
    queued: false,
    loading: false,
    loadError: false,
    scrollIntoView: '',
    // 跨节点对话记录：列表与某个节点的历史分开存，不打断当前节点还在等的回复。
    historyOpen: false,
    viewingHistory: false,
    threads: [],
    threadsLoading: false,
    threadsError: false,
    historyNode: '',
    historyLabel: '',
    historyLoading: false,
    historyError: false,
    historyMessages: [],
    historyScrollIntoView: ''
  },

  methods: {
    open() {
      this.setData({
        open: true,
        nodeLabel: NODE_LABELS[this.data.node] || '',
        headSub: chatSub(this.data.node),
        historyOpen: false,
        viewingHistory: false,
        threads: [],
        threadsLoading: false,
        threadsError: false,
        historyNode: '',
        historyLabel: '',
        historyLoading: false,
        historyError: false,
        historyMessages: [],
        historyScrollIntoView: ''
      });
      // 宿主页面在打开时刷新清单上下文，保证草稿对得上当前页面状态。
      this.triggerEvent('open');
      this.loadMessages();
    },

    close() {
      this.setData({ open: false });
    },

    // 右上角对话记录图标：打开跨节点列表；已经在历史里时再点一次回到当前对话。
    toggleHistory() {
      if (this.data.historyOpen) {
        this.exitHistory();
        return;
      }
      this.setData({
        historyOpen: true,
        viewingHistory: false,
        headSub: '各节点的对话记录',
        threads: [],
        threadsError: false,
        historyNode: '',
        historyLabel: '',
        historyMessages: [],
        historyScrollIntoView: ''
      });
      this.loadThreads();
    },

    // 每个节点有多少条对话：只读，不会触发宿主页面接回应用结果。
    loadThreads() {
      if (!this.data.orderId) {
        this.setData({ threads: [], threadsLoading: false, threadsError: true });
        return;
      }
      const seq = (this._threadSeq || 0) + 1;
      this._threadSeq = seq;
      this.setData({ threadsLoading: true, threadsError: false });
      api.assistantThreads(this.data.orderId).then((result) => {
        if (this._threadSeq !== seq) return;
        const threads = (((result || {}).threads) || [])
          .filter((row) => row && row.node)
          .map((row) => {
            const count = Number(row.count) || 0;
            return {
              node: row.node,
              label: row.label || NODE_LABELS[row.node] || row.node,
              count,
              metaText: count ? `${count} 条对话` : '暂无对话'
            };
          });
        this.setData({ threads, threadsLoading: false });
      }).catch(() => {
        if (this._threadSeq !== seq) return;
        this.setData({ threadsLoading: false, threadsError: true });
      });
    },

    openThread(event) {
      const dataset = event.currentTarget.dataset || {};
      const node = dataset.node || '';
      if (!node) return;
      // 点的是当前节点就直接回当前对话，不重复读一遍。
      if (node === this.data.node) {
        this.exitHistory();
        return;
      }
      const label = NODE_LABELS[node] || node;
      this.setData({
        viewingHistory: true,
        headSub: `${label} · 对话记录`,
        historyNode: node,
        historyLabel: label,
        historyMessages: [],
        historyError: false,
        historyScrollIntoView: ''
      });
      this.loadThread(node);
    },

    loadThread(node) {
      if (!this.data.orderId || !node) {
        this.setData({ historyLoading: false, historyError: true });
        return;
      }
      const seq = (this._historySeq || 0) + 1;
      this._historySeq = seq;
      this.setData({ historyLoading: true, historyError: false });
      api.assistantMessages(this.data.orderId, node).then((result) => {
        if (this._historySeq !== seq || this.data.historyNode !== node) return;
        const messages = withTime((((result || {}).messages) || []).map((raw) => toMessage(raw, node)));
        this.setData({
          historyMessages: messages,
          historyLoading: false,
          historyScrollIntoView: messages.length ? 'msg-' + messages[messages.length - 1].id : ''
        });
      }).catch(() => {
        if (this._historySeq !== seq) return;
        this.setData({ historyLoading: false, historyError: true });
      });
    },

    retryThread() {
      if (this.data.historyNode) this.loadThread(this.data.historyNode);
    },

    backToThreads() {
      this._historySeq = (this._historySeq || 0) + 1;
      this.setData({
        viewingHistory: false,
        headSub: '各节点的对话记录',
        historyNode: '',
        historyLabel: '',
        historyMessages: [],
        historyLoading: false,
        historyError: false,
        historyScrollIntoView: ''
      });
    },

    exitHistory() {
      this._historySeq = (this._historySeq || 0) + 1;
      this.setData({
        historyOpen: false,
        viewingHistory: false,
        headSub: chatSub(this.data.node),
        threads: [],
        threadsLoading: false,
        threadsError: false,
        historyNode: '',
        historyLabel: '',
        historyMessages: [],
        historyLoading: false,
        historyError: false,
        historyScrollIntoView: ''
      });
    },

    // 追问的两个选项：记为车主诉求 / 只是检查发现，落地与留痕由页面执行。
    answerAsk(event) {
      const dataset = event.currentTarget.dataset || {};
      if (!dataset.messageId) return;
      this.triggerEvent('answer', {
        messageId: dataset.messageId,
        askId: dataset.askId || '',
        decision: dataset.decision === 'reject' ? 'reject' : 'accept'
      });
    },

    // 对话保存在服务端，每次打开都按当前工单和节点重新加载。
    loadMessages() {
      if (!this.data.orderId || this.data.sending) return;
      this.setData({ loading: true, loadError: false });
      api.assistantMessages(this.data.orderId, this.data.node).then((result) => {
        const messages = withTime((((result || {}).messages) || []).map((raw) => toMessage(raw, this.data.node)));
        this.setData({
          messages,
          loading: false,
          scrollIntoView: messages.length ? 'msg-' + messages[messages.length - 1].id : ''
        });
        // 页面据此接回每条回复的应用结果，重新进入页面后仍能处理待选择的冲突。
        this.triggerEvent('loaded', { messages });
      }).catch(() => {
        // 加载失败不装作「没有历史」，让店员能看到并重试。
        this.setData({ loading: false, loadError: true });
      });
    },

    choosePhotos() {
      const remain = MAX_PHOTOS - this.data.attachments.length;
      if (remain <= 0) {
        wx.showToast({ title: `一次最多 ${MAX_PHOTOS} 张，先删一张再添加`, icon: 'none' });
        return;
      }
      wx.chooseMedia({
        count: remain,
        mediaType: ['image'],
        sourceType: ['camera', 'album'],
        sizeType: ['compressed'],
        success: (res) => {
          (res.tempFiles || []).forEach((file) => this.addAttachment(file.tempFilePath));
        }
      });
    },

    addAttachment(tempFilePath) {
      const attachment = {
        id: 'at_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        localPath: tempFilePath,
        previewUrl: tempFilePath,
        url: '',
        uploading: true,
        uploadError: false
      };
      this.setData({ attachments: this.data.attachments.concat([attachment]) });
      this.uploadAttachment(attachment.id, tempFilePath);
    },

    uploadAttachment(id, filePath) {
      api.uploadImage(filePath, 'inspection').then((uploaded) => {
        this.patchAttachment(id, {
          url: uploaded.url,
          previewUrl: uploaded.previewUrl || uploaded.url,
          uploading: false,
          uploadError: false
        });
      }).catch(() => {
        this.patchAttachment(id, { uploading: false, uploadError: true });
      }).then(() => {
        this.flushQueue();
      });
    },

    patchAttachment(id, patch) {
      const index = this.data.attachments.findIndex((item) => item.id === id);
      if (index < 0) return;
      const next = {};
      Object.keys(patch).forEach((key) => { next[`attachments[${index}].${key}`] = patch[key]; });
      this.setData(next);
    },

    retryAttachment(event) {
      const attachment = this.data.attachments[Number(event.currentTarget.dataset.index)];
      if (!attachment || attachment.uploading) return;
      this.patchAttachment(attachment.id, { uploading: true, uploadError: false });
      this.uploadAttachment(attachment.id, attachment.localPath);
    },

    removeAttachment(event) {
      const attachments = this.data.attachments.slice();
      attachments.splice(Number(event.currentTarget.dataset.index), 1);
      this.setData({ attachments });
      this.flushQueue();
    },

    // 店员在上传途中点了发送：等最后一张传完就自动发出，不用再点一次。
    flushQueue() {
      if (!this.data.queued || this.data.sending) return;
      if (this.data.attachments.some((item) => item.uploading)) return;
      this.setData({ queued: false });
      this.send();
    },

    onTextInput(event) {
      this.setData({ text: event.detail.value });
    },

    send() {
      if (this.data.sending) return;
      const attachments = this.data.attachments;
      const text = String(this.data.text || '').trim();
      if (!attachments.length && !text) {
        wx.showToast({ title: '请先选择照片或输入文字', icon: 'none' });
        return;
      }
      if (attachments.some((item) => item.uploading)) {
        if (!this.data.queued) this.setData({ queued: true });
        return;
      }
      const ready = attachments.filter((item) => item.url && !item.uploadError);
      if (attachments.length && !ready.length) {
        wx.showToast({ title: '照片上传失败，请重试', icon: 'none' });
        return;
      }

      const photos = ready.map((item) => ({ url: item.url, previewUrl: item.previewUrl }));
      const userMessage = toMessage({ id: messageId(), role: 'user', text, photos });
      const aiMessage = toMessage({ id: messageId(), role: 'ai', status: 'sending', text: '' });
      this.setData({
        messages: withTime(this.data.messages.concat([userMessage, aiMessage])),
        attachments: [],
        text: '',
        sending: true,
        queued: false,
        scrollIntoView: 'msg-' + aiMessage.id
      });

      // 之前的对话由服务端按工单和节点读取，前端只发这一次的内容。
      api.assistantRecognize(this.data.orderId, {
        node: this.data.node,
        text,
        images: photos.map((photo) => ({ url: photo.url })),
        context: this.data.context || { items: [] },
        userMessageId: userMessage.id,
        replyMessageId: aiMessage.id
      }).then((result) => {
        this.finishMessage(aiMessage.id, result, photos);
      }).catch((error) => {
        this.updateMessage(aiMessage.id, {
          status: 'error',
          text: (error && error.message) || 'AI 暂不可用，请手工填写'
        });
      }).then(() => {
        this.setData({ sending: false });
      });
    },

    finishMessage(id, result, photos) {
      const view = result || {};
      if (!view.aiUsed) {
        this.updateMessage(id, { status: 'error', text: view.notice || 'AI 暂不可用，请手工填写' });
        return;
      }
      const applicable = view.applicable !== false;
      this.updateMessage(id, {
        status: 'done',
        text: view.reply || '',
        notice: view.notice || '',
        details: Array.isArray(view.details) ? view.details : [],
        applicable
      });
      // 有关修车流程的内容直接应用到页面，由页面回传应用结果。
      if (applicable) {
        this.triggerEvent('apply', { messageId: id, result: view, photos });
      }
    },

    updateMessage(id, patch) {
      const index = this.data.messages.findIndex((message) => message.id === id);
      if (index < 0) return;
      const next = { scrollIntoView: 'msg-' + id };
      Object.keys(patch).forEach((key) => { next[`messages[${index}].${key}`] = patch[key]; });
      this.setData(next);
    },

    attachApplied(summary) {
      const index = this.data.messages.findIndex((message) => message.id === summary.messageId);
      if (index < 0) return;
      this.setData({
        [`messages[${index}].applied`]: withAppliedDefaults(summary, summary.messageId, this.data.node),
        scrollIntoView: 'msg-' + summary.messageId
      });
    },

    // 店员对「结论不一致」的条目做出选择：由页面写回或保留原结论。
    resolveConflict(event) {
      const dataset = event.currentTarget.dataset || {};
      this.triggerEvent('resolve', {
        messageId: dataset.messageId || '',
        conflictId: dataset.conflictId || '',
        decision: dataset.decision === 'accept' ? 'accept' : 'keep'
      });
    },

    // 店员在对话框里选择进入下一步、继续补齐或仍然报价：校验与推进都由页面执行。
    chooseAdvance(event) {
      const dataset = event.currentTarget.dataset || {};
      const action = ADVANCE_ACTIONS[dataset.action] ? dataset.action : '';
      if (!action) return;
      this.triggerEvent('advance', {
        messageId: dataset.messageId || '',
        action
      });
    },

    // 撤回这次应用：页面按应用前留的快照恢复，组件只把店员的选择交回去。
    undoApplied(event) {
      const dataset = event.currentTarget.dataset || {};
      if (!dataset.messageId) return;
      this.triggerEvent('undo', { messageId: dataset.messageId });
    },

    // 未记录项逐项处置：未检、已检正常、已检异常、现在去检测，落地由页面执行。
    chooseGap(event) {
      const dataset = event.currentTarget.dataset || {};
      const action = GAP_ACTIONS[dataset.action] ? dataset.action : '';
      if (!action) return;
      this.triggerEvent('gap', {
        messageId: dataset.messageId || '',
        itemKey: dataset.itemKey || '',
        checklistKey: dataset.checklistKey || '',
        name: dataset.name || '',
        action
      });
    },

    // 下一步入口（报价页、竣工页、结算页等）由店员自己进去确认：组件只负责跳转。
    openQuotePage(event) {
      const dataset = event.currentTarget.dataset || {};
      if (!dataset.url) return;
      wx.navigateTo({ url: dataset.url });
    }
  }
});
