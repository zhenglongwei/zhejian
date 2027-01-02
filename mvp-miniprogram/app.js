const auth = require('./services/auth');

App({
  globalData: {
    apiBase: '',
    token: '',
    user: null,
    store: null,
    bound: false,
    authError: '',
    ready: null,
    casePrefill: null,
    casePrefillNotice: '',
    caseResultDraft: null,
    caseResultCache: null
  },

  onLaunch() {
    this.globalData.ready = auth.bootstrap(this).catch((error) => {
      this.globalData.authError = error.message || '登录失败，请稍后重试';
      this.globalData.bound = false;
      return { bound: false, error: this.globalData.authError };
    });
  }
});
