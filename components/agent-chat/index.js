// 统一 Agent 对话壳：负责消息、照片、动作回执与确认卡；
// 页面通过 scene 提供当前节点/焦点/摘要，并通过 agentactions 事件静默刷新真实页面状态。
const api = require('../../services/api');
const agentSession = require('../../utils/agent-session');
const agentExecutor = require('../../utils/agent-executor');

const MAX_PHOTOS = 9;
const TIME_GAP = 3 * 60 * 1000;
const STATUS_TEXT = {
  waiting: '待执行',
  running: '执行中',
  done: '已执行',
  error: '未执行',
  stale: '状态已变化',
  expired: '已过期',
  cancelled: '已取消'
};

function messageId() {
  return 'm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
}

function clock(value) {
  const date = value ? new Date(value) : new Date();
  const pad = (part) => (part < 10 ? '0' + part : String(part));
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function chatSub(node) {
  return `${agentExecutor.nodeLabel(node)} · 发照片或写一句话`;
}

function withTime(messages) {
  let previous = 0;
  return (messages || []).map((message) => {
    const at = new Date(message.createdAt || Date.now()).getTime() || Date.now();
    const showTime = !previous || at - previous >= TIME_GAP;
    previous = at;
    return Object.assign({}, message, { time: clock(message.createdAt), showTime });
  });
}

function missingText(action) {
  const list = Array.isArray(action.missing) ? action.missing : [];
  return list.length ? list.join('、') : '';
}

function ownerLinkOf(raw) {
  const link = raw && typeof raw === 'object' ? raw : null;
  if (!link || !String(link.path || '').trim()) return null;
  return {
    scope: link.scope || '',
    path: String(link.path),
    expiresIn: Number(link.expiresIn) || 0
  };
}

function normalizeAction(raw) {
  const action = raw && typeof raw === 'object' ? raw : {};
  return {
    tool: action.tool || '',
    title: action.title || '',
    node: action.node || '',
    nodeLabel: agentExecutor.nodeLabel(action.node),
    readOnly: !!action.readOnly,
    ok: !!action.ok,
    receipt: action.receipt || '',
    error: action.error || '',
    cues: Array.isArray(action.cues) ? action.cues : [],
    missingText: missingText(action),
    ownerLink: ownerLinkOf(action.ownerLink || (action.data && action.data.ownerLink)),
    ownerLinkCopied: false,
    undo: action.undo && action.undo.token ? { token: action.undo.token, title: action.undo.title || '' } : null,
    undoDone: !!action.undoDone,
    undoBusy: false,
    undoReceipt: '',
    undoError: ''
  };
}

function statusOf(raw) {
  if (raw && ['waiting', 'running', 'done', 'error', 'stale', 'expired', 'cancelled'].includes(raw.status)) return raw.status;
  if (raw && raw.ok === true) return 'done';
  if (raw && raw.stale) return 'stale';
  if (raw && raw.error) return 'error';
  return 'waiting';
}

function settledStatusOf(item) {
  const status = statusOf(item);
  const expiresAt = Number(item && item.expiresAt) || 0;
  if (status === 'waiting' && expiresAt && expiresAt <= Date.now()) return 'expired';
  return status;
}

function normalizeConfirmation(raw) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const status = settledStatusOf(item);
  return {
    tool: item.tool || '',
    title: item.title || '需要确认',
    node: item.node || '',
    nodeLabel: agentExecutor.nodeLabel(item.node),
    preview: item.preview || item.title || '',
    token: status === 'waiting' ? (item.token || '') : '',
    status,
    statusText: STATUS_TEXT[status] || '',
    busy: false,
    receipt: item.receipt || '',
    error: item.error || '',
    ownerLink: ownerLinkOf(item.ownerLink || (item.data && item.data.ownerLink)),
    ownerLinkCopied: false
  };
}

function agentViewOf(agent) {
  if (!agent || typeof agent !== 'object') return null;
  const actions = (Array.isArray(agent.actions) ? agent.actions : [])
    .filter((action) => action && !action.readOnly && !action.pendingConfirmation)
    .map(normalizeAction);
  const confirmations = (Array.isArray(agent.confirmations) ? agent.confirmations : []).map(normalizeConfirmation);
  if (!actions.length && !confirmations.length) return null;
  return { actions, confirmations };
}

function toViewMessage(raw) {
  const source = raw || {};
  return {
    id: source.id || messageId(),
    role: source.role === 'ai' ? 'ai' : 'user',
    status: source.status || 'done',
    text: source.text || '',
    photos: Array.isArray(source.photos) ? source.photos : [],
    notice: source.notice || '',
    agent: agentViewOf(source.agent),
    createdAt: source.createdAt || Date.now()
  };
}

Component({
  properties: {
    orderId: {
      type: String,
      value: ''
    },
    // 页面当前状态：node=停在哪个节点，focusItem/focusField=当前焦点，summary=页面摘要，ready=页面数据是否已就绪。
    scene: {
      type: Object,
      value: { node: 'precheck', ready: false },
      observer(next) {
        if (!this._attached) return;
        this.onSceneChange(next || {});
      }
    }
  },

  data: {
    open: false,
    maxPhotos: MAX_PHOTOS,
    nodeLabel: '预检',
    headSub: '',
    messages: [],
    attachments: [],
    text: '',
    sending: false,
    queued: false,
    loading: false,
    loadError: false,
    scrollIntoView: '',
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

  lifetimes: {
    attached() {
      this._attached = true;
      this._unloaded = false;
      const scene = this.data.scene || {};
      const node = scene.node || 'precheck';
      const session = agentSession.read(this.data.orderId);
      this.setData({
        open: !!session.open,
        text: session.text || '',
        nodeLabel: agentExecutor.nodeLabel(node),
        headSub: chatSub(node)
      });
      this._lastNode = node;
      if (this.data.orderId) this.loadMessages();
    },
    detached() {
      this._attached = false;
      this._unloaded = true;
    }
  },

  methods: {
    onSceneChange(next) {
      const node = next.node || 'precheck';
      const changed = node !== this._lastNode;
      this._lastNode = node;
      this.setData({
        nodeLabel: agentExecutor.nodeLabel(node),
        headSub: this.data.historyOpen ? this.data.headSub : chatSub(node)
      });
      if (changed && !this.data.historyOpen) this.loadMessages();
    },

    open() {
      agentSession.patch(this.data.orderId, { open: true, text: this.data.text || '' });
      this.setData({ open: true });
      this.triggerEvent('open');
      this.loadMessages();
    },

    close() {
      agentSession.patch(this.data.orderId, { open: false, text: this.data.text || '' });
      this.setData({ open: false });
    },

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
              label: row.label || agentExecutor.nodeLabel(row.node),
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
      const current = (this.data.scene || {}).node || 'precheck';
      if (node === current) {
        this.exitHistory();
        return;
      }
      const label = agentExecutor.nodeLabel(node);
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
        const messages = withTime((((result || {}).messages) || []).map(toViewMessage));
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
      const node = (this.data.scene || {}).node || 'precheck';
      this.setData({
        historyOpen: false,
        viewingHistory: false,
        headSub: chatSub(node),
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

    loadMessages() {
      if (!this.data.orderId || this.data.sending) return Promise.resolve();
      const node = (this.data.scene || {}).node || 'precheck';
      const seq = (this._loadSeq || 0) + 1;
      this._loadSeq = seq;
      this.setData({ loading: true, loadError: false });
      return api.assistantMessages(this.data.orderId, node).then((result) => {
        if (this._loadSeq !== seq || this._unloaded) return;
        const messages = withTime((((result || {}).messages) || []).map(toViewMessage));
        this.setData({
          messages,
          loading: false,
          scrollIntoView: messages.length ? 'msg-' + messages[messages.length - 1].id : ''
        });
        this.triggerEvent('loaded', { messages });
      }).catch(() => {
        if (this._loadSeq !== seq || this._unloaded) return;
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

    flushQueue() {
      if (!this.data.queued || this.data.sending) return;
      if (this.data.attachments.some((item) => item.uploading)) return;
      this.setData({ queued: false });
      this.send();
    },

    onTextInput(event) {
      const text = event.detail.value;
      this.setData({ text });
      agentSession.setText(this.data.orderId, text);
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
      const scene = this.data.scene || {};
      const node = scene.node || 'precheck';
      const pagePayload = {
        node,
        focusItem: scene.focusItem || '',
        focusField: scene.focusField || '',
        summary: scene.summary || ''
      };
      if (scene.fields && typeof scene.fields === 'object') pagePayload.fields = scene.fields;
      const userMessage = toViewMessage({ id: messageId(), role: 'user', text, photos });
      const aiMessageId = messageId();
      const aiMessage = toViewMessage({ id: aiMessageId, role: 'ai', status: 'sending', text: '' });
      agentSession.patch(this.data.orderId, { open: true, text: '' });
      this.setData({
        messages: withTime(this.data.messages.concat([userMessage, aiMessage])),
        attachments: [],
        text: '',
        sending: true,
        queued: false,
        scrollIntoView: 'msg-' + aiMessageId
      });

      api.agentRun(this.data.orderId, {
        node,
        text,
        images: photos.map((photo) => ({ url: photo.url })),
        page: pagePayload,
        userMessageId: userMessage.id,
        replyMessageId: aiMessageId
      }).then((result) => {
        this.finishMessage(aiMessageId, result, node);
      }).catch((error) => {
        this.updateMessage(aiMessageId, {
          status: 'error',
          text: (error && error.message) || 'AI 暂不可用，请手工填写'
        });
      }).then(() => {
        if (this._unloaded) return;
        this.setData({ sending: false });
      });
    },

    finishMessage(id, result, node) {
      const view = result || {};
      if (!view.aiUsed) {
        this.updateMessage(id, { status: 'error', text: view.notice || 'AI 暂不可用，请手工填写' });
        return;
      }
      this.updateMessage(id, {
        status: 'done',
        text: view.reply || '',
        agent: agentViewOf(view)
      });
      const results = (Array.isArray(view.actions) ? view.actions : [])
        .filter((action) => action && !action.readOnly && !action.pendingConfirmation)
        .map((action) => ({
          tool: action.tool,
          title: action.title,
          node: action.node || node,
          ok: !!action.ok,
          receipt: action.receipt || '',
          error: action.error || '',
          cues: Array.isArray(action.cues) ? action.cues : [],
          data: action.data && typeof action.data === 'object' ? action.data : {},
          missing: Array.isArray(action.missing) ? action.missing : []
        }));
      this.triggerEvent('agentactions', {
        results,
        changed: !!view.changed,
        source: 'send',
        replyMessageId: id
      });
    },

    updateMessage(id, patch) {
      const index = this.data.messages.findIndex((message) => message.id === id);
      if (index < 0) return;
      const next = { scrollIntoView: 'msg-' + id };
      Object.keys(patch).forEach((key) => { next[`messages[${index}].${key}`] = patch[key]; });
      this.setData(next);
    },

    patchConfirmation(messageId, index, patch) {
      const messageIndex = this.data.messages.findIndex((message) => message.id === messageId);
      if (messageIndex < 0) return;
      const next = {};
      Object.keys(patch).forEach((key) => {
        next[`messages[${messageIndex}].agent.confirmations[${index}].${key}`] = patch[key];
      });
      this.setData(next);
    },

    undoAction(event) {
      const dataset = event.currentTarget.dataset || {};
      const messageIndex = this.data.messages.findIndex((message) => message.id === dataset.messageId);
      if (messageIndex < 0) return;
      const actions = this.data.messages[messageIndex].agent.actions || [];
      const index = Number(dataset.index);
      const action = actions[index];
      if (!action || !action.undo || !action.undo.token || action.undoBusy) return;
      const token = action.undo.token;
      this.setData({ [`messages[${messageIndex}].agent.actions[${index}].undoBusy`]: true });
      api.agentUndo(this.data.orderId, token).then((result) => {
        const view = result || {};
        this.setData({
          [`messages[${messageIndex}].agent.actions[${index}].undoBusy`]: false,
          [`messages[${messageIndex}].agent.actions[${index}].undoDone`]: true,
          [`messages[${messageIndex}].agent.actions[${index}].undo.token`]: '',
          [`messages[${messageIndex}].agent.actions[${index}].undoReceipt`]: view.receipt || '已撤回',
          [`messages[${messageIndex}].agent.actions[${index}].undoError`]: '',
          [`messages[${messageIndex}].agent.actions[${index}].error`]: ''
        });
        this.triggerEvent('agentactions', {
          results: [{
            tool: 'undo',
            title: (action.undo && action.undo.title) || '撤回修改',
            node: action.node || '',
            ok: true,
            receipt: view.receipt || '',
            error: '',
            cues: Array.isArray(view.cues) ? view.cues : [],
            data: view.data || {}
          }],
          changed: true,
          source: 'undo'
        });
      }).catch((error) => {
        const message = (error && error.message) || '撤回失败';
        this.setData({
          [`messages[${messageIndex}].agent.actions[${index}].undoBusy`]: false,
          [`messages[${messageIndex}].agent.actions[${index}].undoDone`]: true,
          [`messages[${messageIndex}].agent.actions[${index}].undoError`]: message
        });
        wx.showToast({ title: message, icon: 'none' });
      });
    },

    confirmAction(event) {
      const dataset = event.currentTarget.dataset || {};
      const messageIndex = this.data.messages.findIndex((message) => message.id === dataset.messageId);
      if (messageIndex < 0) return;
      const confirmations = this.data.messages[messageIndex].agent.confirmations || [];
      const index = Number(dataset.index);
      const confirmation = confirmations[index];
      if (!confirmation || confirmation.status !== 'waiting' || confirmation.busy) return;
      const node = (this.data.scene || {}).node || 'precheck';
      this.patchConfirmation(dataset.messageId, index, { busy: true });
      api.agentConfirm(this.data.orderId, confirmation.token).then((result) => {
        const view = result || {};
        const confirmPatch = {
          busy: false,
          status: view.ok ? 'done' : 'error',
          statusText: view.ok ? STATUS_TEXT.done : STATUS_TEXT.error,
          token: '',
          receipt: view.receipt || '',
          error: view.error || ''
        };
        const ownerLink = ownerLinkOf(view.data && view.data.ownerLink);
        if (ownerLink) {
          confirmPatch.ownerLink = ownerLink;
          confirmPatch.ownerLinkCopied = false;
        }
        this.patchConfirmation(dataset.messageId, index, confirmPatch);
        this.triggerEvent('agentactions', {
          results: [{
            tool: confirmation.tool,
            title: confirmation.title,
            node: confirmation.node || node,
            ok: !!view.ok,
            receipt: view.receipt || '',
            error: view.error || '',
            cues: Array.isArray(view.cues) ? view.cues : [],
            data: view.data && typeof view.data === 'object' ? view.data : {}
          }],
          changed: !!view.ok,
          source: 'confirm'
        });
      }).catch((error) => {
        this.patchConfirmation(dataset.messageId, index, {
          busy: false,
          status: 'error',
          statusText: STATUS_TEXT.error,
          error: (error && error.message) || '操作失败'
        });
        wx.showToast({ title: (error && error.message) || '操作失败', icon: 'none' });
      });
    },

    cancelConfirm(event) {
      const dataset = event.currentTarget.dataset || {};
      this.patchConfirmation(dataset.messageId, Number(dataset.index), {
        status: 'cancelled',
        statusText: STATUS_TEXT.cancelled,
        token: ''
      });
    },

    copyOwnerLink(event) {
      const dataset = event.currentTarget.dataset || {};
      const messageIndex = this.data.messages.findIndex((message) => message.id === dataset.messageId);
      if (messageIndex < 0) return;
      const kind = ['actions', 'confirmations'].includes(dataset.kind) ? dataset.kind : 'actions';
      const list = ((this.data.messages[messageIndex] || {}).agent || {})[kind] || [];
      const index = Number(dataset.index);
      const item = list[index];
      const path = item && item.ownerLink && item.ownerLink.path;
      if (!path) return;
      wx.setClipboardData({
        data: path,
        success: () => {
          this.setData({ [`messages[${messageIndex}].agent.${kind}[${index}].ownerLinkCopied`]: true });
          wx.showToast({ title: '车主链接路径已复制', icon: 'none' });
        }
      });
    }
  }
});
