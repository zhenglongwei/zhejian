const api = require('../../services/api');

function pad2(value) {
  return value < 10 ? `0${value}` : `${value}`;
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function wxLogin() {
  return new Promise((resolve, reject) => {
    wx.login({
      success(res) { resolve(res && res.code ? res.code : ''); },
      fail() { reject(new Error('微信登录失败，请重试')); }
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

Page({
  data: {
    storeName: '',
    loading: true,
    billing: null,
    casePlans: [],
    mockMode: false,
    payingKey: '',
    casePaidText: '',
    visibilityPaidText: ''
  },

  async onLoad() {
    const app = getApp();
    try {
      await app.globalData.ready;
    } catch (error) {
      // ready 已兜底
    }
    if (!app.globalData.bound) {
      wx.reLaunch({ url: '/pages/bind/index' });
      return;
    }
    const store = app.globalData.store || {};
    this.setData({ storeName: store.name || '' });
    await this.loadBilling();
  },

  async onShow() {
    if (this._loaded) await this.loadBilling();
  },

  async loadBilling() {
    try {
      const billing = await api.getMvpBilling();
      this._loaded = true;
      const plans = Array.isArray(billing.plans) ? billing.plans : [];
      this.setData({
        loading: false,
        billing,
        casePlans: plans.filter((item) => item.product === 'case'),
        mockMode: billing.payChannel === 'mock',
        casePaidText: formatDate(billing.case && billing.case.paidThrough),
        visibilityPaidText: formatDate(billing.visibility && billing.visibility.paidThrough)
      });
    } catch (error) {
      this.setData({ loading: false });
      wx.showToast({ title: (error && error.message) || '加载失败，请重试', icon: 'none' });
    }
  },

  async buyPlan(event) {
    const planKey = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.key;
    if (!planKey || this.data.payingKey || !this.data.billing) return;
    if (this.data.billing.freeMode) return;
    if (!this.data.billing.payable) {
      wx.showToast({ title: '在线支付暂未开通', icon: 'none' });
      return;
    }
    this.setData({ payingKey: planKey });
    try {
      if (this.data.mockMode) {
        const created = await api.createMvpOrder({ planKey });
        await api.mockPayMvpOrder(created.order.id);
        await this.finishPaid();
        return;
      }
      const code = await wxLogin();
      if (!code) throw new Error('微信登录失败，请重试');
      const created = await api.createMvpOrder({ planKey, code });
      if (this.data.billing.payChannel === 'jsapi') {
        await this.requestJsapiPayment(created.payParams);
      } else {
        await this.requestVirtualPayment(created.payParams);
      }
      await this.waitForPaid(created.order.id);
      await this.finishPaid();
    } catch (error) {
      const message = (error && error.message) || '支付失败，请重试';
      wx.showToast({ title: message, icon: 'none' });
    } finally {
      this.setData({ payingKey: '' });
    }
  },

  requestJsapiPayment(payParams) {
    return new Promise((resolve, reject) => {
      if (!payParams || !payParams.package) {
        reject(new Error('支付参数缺失，请重试'));
        return;
      }
      if (typeof wx.requestPayment !== 'function') {
        reject(new Error('当前微信版本不支持在线支付，请升级微信'));
        return;
      }
      wx.requestPayment({
        timeStamp: payParams.timeStamp,
        nonceStr: payParams.nonceStr,
        package: payParams.package,
        signType: payParams.signType || 'RSA',
        paySign: payParams.paySign,
        success: () => resolve(true),
        fail: (err) => {
          const msg = String((err && err.errMsg) || '');
          if (msg.indexOf('cancel') >= 0) {
            reject(new Error('已取消支付'));
          } else {
            reject(new Error('支付失败，请重试'));
          }
        }
      });
    });
  },

  requestVirtualPayment(payParams) {
    return new Promise((resolve, reject) => {
      if (!payParams || !payParams.signData) {
        reject(new Error('支付参数缺失，请重试'));
        return;
      }
      if (typeof wx.requestVirtualPayment !== 'function') {
        reject(new Error('当前微信版本不支持在线支付，请升级微信'));
        return;
      }
      wx.requestVirtualPayment({
        signData: payParams.signData,
        paySig: payParams.paySig,
        signature: payParams.signature,
        mode: payParams.mode || 'short_series_goods',
        success: () => resolve(true),
        fail: (err) => {
          const msg = String((err && err.errMsg) || '');
          if (msg.indexOf('cancel') >= 0) {
            reject(new Error('已取消支付'));
          } else {
            reject(new Error('支付失败，请重试'));
          }
        }
      });
    });
  },

  async waitForPaid(orderId) {
    for (let i = 0; i < 10; i += 1) {
      try {
        const order = await api.getMvpOrder(orderId);
        if (order && order.status === 'paid') return true;
      } catch (error) {
        // 继续轮询
      }
      await wait(1500);
    }
    throw new Error('支付结果确认中，请稍后刷新页面');
  },

  async finishPaid() {
    wx.showToast({ title: '开通成功', icon: 'none' });
    await this.loadBilling();
  }
});
