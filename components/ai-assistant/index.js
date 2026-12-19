const api = require('../../services/api');

const MAX_PHOTOS = 9;
const MAX_HISTORY = 8;

function messageId() {
  return 'm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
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
    messages: [],
    attachments: [],
    text: '',
    sending: false,
    scrollIntoView: ''
  },

  methods: {
    open() {
      this.setData({ open: true });
      // 宿主页面在打开时刷新清单上下文，保证草稿对得上当前页面状态。
      this.triggerEvent('open');
    },

    close() {
      this.setData({ open: false });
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
          previewUrl: uploaded.previewUrl || filePath,
          uploading: false,
          uploadError: false
        });
      }).catch(() => {
        this.patchAttachment(id, { uploading: false, uploadError: true });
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
        wx.showToast({ title: '照片正在上传，请稍候', icon: 'none' });
        return;
      }
      const ready = attachments.filter((item) => item.url && !item.uploadError);
      if (attachments.length && !ready.length) {
        wx.showToast({ title: '照片上传失败，请重试', icon: 'none' });
        return;
      }

      const history = this.data.messages
        .filter((message) => (message.role === 'user' ? (message.text || message.photos.length) : message.status === 'done'))
        .slice(-MAX_HISTORY)
        .map((message) => ({
          role: message.role === 'ai' ? 'assistant' : 'user',
          text: message.text || '（发了照片）'
        }));
      const userMessage = {
        id: messageId(),
        role: 'user',
        status: 'done',
        text,
        photos: ready.map((item) => ({ url: item.url, previewUrl: item.previewUrl }))
      };
      const aiMessage = { id: messageId(), role: 'ai', status: 'sending', text: '', photos: [] };
      this.setData({
        messages: this.data.messages.concat([userMessage, aiMessage]),
        attachments: [],
        text: '',
        sending: true,
        scrollIntoView: 'msg-' + aiMessage.id
      });

      const photos = ready.map((item) => ({ url: item.url, previewUrl: item.previewUrl }));
      api.assistantRecognize(this.data.orderId, {
        node: this.data.node,
        text,
        images: photos.map((photo) => ({ url: photo.url })),
        context: this.data.context || { items: [] },
        history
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
        [`messages[${index}].applied`]: summary,
        scrollIntoView: 'msg-' + summary.messageId
      });
    }
  }
});
