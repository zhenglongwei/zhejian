const api = require('../../services/api');

const TIME_GAP = 3 * 60 * 1000;
const STORAGE_PREFIX = 'ownerQaChat:';

function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function withTime(rows) {
  let last = 0;
  return rows.map((row) => {
    const at = row.createdAt ? new Date(row.createdAt).getTime() : 0;
    const showTime = !!at && (!last || at - last > TIME_GAP);
    if (at) last = at;
    return { ...row, showTime, time: formatTime(row.createdAt) };
  });
}

function staffTag(item) {
  if (!item || item.status !== 'answered_by_staff') return '';
  return `门店答复${item.answeredByName ? ` · ${item.answeredByName}` : ''}`;
}

Component({
  properties: {
    token: { type: String, value: '' },
    fabBottom: { type: String, value: '' }
  },

  data: {
    open: false,
    messages: [],
    text: '',
    sending: false,
    loading: false,
    loadError: false,
    quick: [],
    placeholder: '例如：输入您想了解的问题',
    scrollIntoView: ''
  },

  observers: {
    token(value) {
      if (value && this.data.open && !this.data.messages.length && !this.data.loading) this.load();
    }
  },

  lifetimes: {
    attached() {
      const cached = wx.getStorageSync(this.storageKey());
      if (cached && typeof cached === 'object') {
        this.setData({ open: !!cached.open, text: cached.text || '' });
      }
      if (this.data.open && this.data.token) this.load();
    }
  },

  methods: {
    storageKey() {
      return STORAGE_PREFIX + (this.data.token || '');
    },

    persist() {
      wx.setStorageSync(this.storageKey(), { open: this.data.open, text: this.data.text });
    },

    open() {
      this.setData({ open: true });
      this.persist();
      this.load();
    },

    close() {
      this.setData({ open: false });
      this.persist();
    },

    load() {
      if (!this.data.token) return Promise.resolve();
      this.setData({ loading: true, loadError: false });
      return api.getOwnerQa(this.data.token).then((result) => {
        const quick = ((result && result.quickQuestions) || []).filter(Boolean);
        const patch = {
          loading: false,
          loadError: false,
          messages: withTime(this.historyMessages((result && result.items) || []))
        };
        if (quick.length) {
          patch.quick = quick;
          patch.placeholder = `例如：${quick[0]}`;
        }
        this.setData(patch, () => this.scrollBottom());
      }).catch(() => {
        this.setData({ loading: false, loadError: true });
      });
    },

    historyMessages(items) {
      const rows = [];
      items.slice().reverse().forEach((item) => {
        rows.push({ id: `${item.id}-q`, role: 'user', text: item.question, createdAt: item.askedAt });
        rows.push({
          id: `${item.id}-a`,
          role: 'ai',
          status: 'done',
          text: item.answer,
          tag: staffTag(item),
          createdAt: item.answeredAt || item.askedAt
        });
      });
      return rows;
    },

    onTextInput(event) {
      this.setData({ text: event.detail.value });
      this.persist();
    },

    // 快捷问法与手动输入同一条路：先填进输入框，再走 send，车主看到的始终是同一串对话。
    tapQuick(event) {
      if (this.data.sending) return Promise.resolve();
      this.setData({ text: event.currentTarget.dataset.question || '' });
      return this.send();
    },

    send() {
      if (this.data.sending) return Promise.resolve();
      const question = String(this.data.text || '').trim();
      if (!question) {
        wx.showToast({ title: '请输入要问的问题', icon: 'none' });
        return Promise.resolve();
      }
      if (!this.data.token) return Promise.resolve();
      const id = `m${Date.now()}`;
      const now = new Date().toISOString();
      const rows = this.data.messages.concat([
        { id, role: 'user', text: question, createdAt: now },
        { id: `${id}-a`, role: 'ai', status: 'sending', text: '', createdAt: now }
      ]);
      this.setData({ text: '', sending: true, messages: withTime(rows), scrollIntoView: `msg-${id}-a` });
      this.persist();
      return api.askOwnerQa(this.data.token, { question }).then((item) => {
        this.finishMessage(`${id}-a`, {
          status: 'done',
          text: item.answer,
          tag: staffTag(item),
          createdAt: item.answeredAt || now
        });
      }).catch((error) => {
        this.finishMessage(`${id}-a`, {
          status: 'error',
          text: (error && error.message) || '提问未成功，请稍后重试',
          createdAt: now
        });
      });
    },

    finishMessage(id, patch) {
      const messages = this.data.messages.map((row) => (row.id === id ? { ...row, ...patch } : row));
      this.setData({ sending: false, messages: withTime(messages) }, () => this.scrollBottom());
    },

    retryMessage(event) {
      if (this.data.sending) return;
      const index = this.data.messages.findIndex((row) => row.id === event.currentTarget.dataset.id);
      const question = index > 0 ? this.data.messages[index - 1].text : '';
      if (!question) return;
      this.setData({ messages: this.data.messages.slice(0, index - 1), text: question });
      return this.send();
    },

    scrollBottom() {
      const last = this.data.messages[this.data.messages.length - 1];
      if (last) this.setData({ scrollIntoView: `msg-${last.id}` });
    }
  }
});