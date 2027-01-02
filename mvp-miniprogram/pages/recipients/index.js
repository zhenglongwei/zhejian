const api = require('../../services/api');

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function decorateRecipients(list) {
  return (list || []).map((item) => {
    const ready = !!item.ready;
    let tone = 'ok';
    let statusText = `可收 ${Number(item.quota) || 0} 条`;
    if (!ready) {
      if (!item.wechatBound) {
        tone = 'muted';
        statusText = '未绑定微信';
      } else {
        tone = 'warn';
        if (item.isSelf) statusText = item.digestEnabled ? '提醒条数已用完' : '未开启微信提醒';
        else statusText = item.digestEnabled ? '条数已用完，待对方续开' : '待对方开启微信提醒';
      }
    }
    return {
      id: item.id,
      name: item.name || '未命名',
      initial: String(item.name || '·').slice(0, 1),
      isSelf: !!item.isSelf,
      owner: !!item.owner,
      wechatBound: !!item.wechatBound,
      digestEnabled: !!item.digestEnabled,
      quota: Number(item.quota) || 0,
      ready,
      tone,
      statusText
    };
  });
}

Page({
  data: {
    loading: true,
    error: '',
    storeName: '',
    isOwner: false,
    me: { name: '', initial: '', roleLabel: '' },
    digest: {
      configured: false,
      templateId: '',
      bound: false,
      enabled: false,
      quota: 0,
      lastDigestAt: 0
    },
    selfStatusText: '',
    selfTone: 'muted',
    recipients: [],
    subscribing: false,
    invite: null,
    inviting: false,
    adding: false,
    newName: '',
    newPhone: '',
    creating: false
  },

  async onLoad() {
    const app = getApp();
    try {
      await app.globalData.ready;
    } catch (error) {
      // bootstrap 已兜底
    }
    if (!app.globalData.bound) {
      wx.reLaunch({ url: '/pages/bind/index' });
      return;
    }
    const user = app.globalData.user || {};
    const roles = Array.isArray(user.roles) ? user.roles : [];
    this.setData({
      storeName: (app.globalData.store && app.globalData.store.name) || '',
      isOwner: roles.includes('owner'),
      me: {
        name: user.name || '我',
        initial: String(user.name || '我').slice(0, 1),
        roleLabel: user.roleLabel || (roles.includes('owner') ? '老板' : '员工')
      }
    });
    await this.load();
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const [digestResult, recipientResult] = await Promise.all([
        api.getReminderDigest(),
        api.listReminderRecipients()
      ]);
      const digest = Object.assign({
        configured: false,
        templateId: '',
        bound: false,
        enabled: false,
        quota: 0,
        lastDigestAt: 0
      }, digestResult || {});
      let selfStatusText = '未绑定微信';
      let selfTone = 'muted';
      if (digest.bound) {
        if (digest.enabled && Number(digest.quota) > 0) {
          selfStatusText = `已开启 · 剩 ${Number(digest.quota) || 0} 条`;
          selfTone = 'ok';
        } else {
          selfStatusText = '未开启微信提醒';
          selfTone = 'warn';
        }
      }
      const lastAt = formatTime(digest.lastDigestAt);
      this.setData({
        digest,
        selfStatusText,
        selfTone,
        lastText: lastAt,
        recipients: decorateRecipients(recipientResult && recipientResult.recipients),
        loading: false,
        error: ''
      });
    } catch (error) {
      this.setData({ loading: false, error: error.message || '加载失败，请重试' });
    }
  },

  retry() {
    this.load();
  },

  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },

  openWechatReminder() {
    const digest = this.data.digest || {};
    if (this.data.subscribing) return;
    if (!digest.configured || !digest.templateId) {
      wx.showToast({ title: '微信提醒未配置', icon: 'none' });
      return;
    }
    if (!digest.bound) {
      wx.showToast({ title: '当前微信未绑定门店账号', icon: 'none' });
      return;
    }
    const templateId = digest.templateId;
    this.setData({ subscribing: true });
    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success: (res) => {
        if (!res || res[templateId] !== 'accept') {
          this.setData({ subscribing: false });
          wx.showToast({ title: '未开启', icon: 'none' });
          return;
        }
        api.subscribeReminderDigest(1)
          .then(() => {
            wx.showToast({ title: '已开启', icon: 'success' });
            return this.load();
          })
          .catch((error) => {
            wx.showToast({ title: error.message || '开启失败，请重试', icon: 'none', duration: 2600 });
          })
          .finally(() => {
            this.setData({ subscribing: false });
          });
      },
      fail: (error) => {
        this.setData({ subscribing: false });
        const msg = String((error && error.errMsg) || '');
        wx.showToast({ title: msg.includes('cancel') ? '已取消' : '开启失败，请重试', icon: 'none' });
      }
    });
  },

  openAdd() {
    if (this.data.creating) return;
    this.setData({ adding: true, newName: '', newPhone: '', error: '' });
  },

  closeAdd() {
    if (this.data.creating) return;
    this.setData({ adding: false, newName: '', newPhone: '' });
  },

  stopPropagation() {},

  onNameInput(event) {
    this.setData({ newName: event.detail.value });
  },

  onPhoneInput(event) {
    this.setData({ newPhone: event.detail.value });
  },

  async submitAdd() {
    if (this.data.creating) return;
    const name = String(this.data.newName || '').trim();
    const phone = String(this.data.newPhone || '').trim();
    if (!name) {
      wx.showToast({ title: '请填写姓名', icon: 'none' });
      return;
    }
    this.setData({ creating: true });
    try {
      const created = await api.createEmployee({ name, phone, roles: ['staff'] });
      const employee = (created && created.employee) || null;
      if (!employee || !employee.id) throw new Error('添加失败，请重试');
      const inviteResult = await api.createEmployeeInvite(employee.id);
      const invite = (inviteResult && inviteResult.invite) || {};
      this.setData({
        adding: false,
        newName: '',
        newPhone: '',
        invite: {
          employeeName: employee.name || name,
          employeeId: invite.employeeId || employee.id,
          bindCode: invite.bindCode || ''
        }
      });
      await this.load();
    } catch (error) {
      wx.showToast({ title: error.message || '添加失败，请重试', icon: 'none', duration: 2600 });
    } finally {
      this.setData({ creating: false });
    }
  },

  async inviteEmployee(event) {
    if (this.data.inviting) return;
    const id = event.currentTarget.dataset.id;
    const name = event.currentTarget.dataset.name || '员工';
    if (!id) return;
    this.setData({ inviting: true });
    try {
      const result = await api.createEmployeeInvite(id);
      const invite = (result && result.invite) || {};
      this.setData({
        invite: {
          employeeName: name,
          employeeId: invite.employeeId || id,
          bindCode: invite.bindCode || ''
        }
      });
    } catch (error) {
      wx.showToast({ title: error.message || '生成失败，请重试', icon: 'none', duration: 2600 });
    } finally {
      this.setData({ inviting: false });
    }
  },

  closeInvite() {
    this.setData({ invite: null });
  },

  copyInvite() {
    const invite = this.data.invite;
    if (!invite) return;
    const text = `${invite.employeeName}，请打开辙见案例小程序 → 员工绑定\n员工编号：${invite.employeeId}\n一次性绑定码：${invite.bindCode}\n24 小时内有效。绑定后在「我的 → 提醒接收人」开启微信提醒。`;
    wx.setClipboardData({
      data: text,
      success: () => wx.showToast({ title: '已复制', icon: 'success' })
    });
  }
});
