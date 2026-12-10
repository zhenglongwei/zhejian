const auth = require('./services/auth');
const { normalizeRoles, rolesOf, roleLabel } = require('./constants/permissions');
const {
  setAppInstance: setRequestAppInstance,
  setUnauthorizedHandler,
  setForbiddenHandler
} = require('./utils/request');
const {
  ACTIVE_ENV,
  resolveEnvironment,
  userKeyFor,
  storeKeyFor
} = require('./config/env');

function runtimeEnvironment() {
  let envVersion = 'develop';
  let platform = 'devtools';
  try {
    envVersion = wx.getAccountInfoSync().miniProgram.envVersion || 'develop';
    platform = wx.getSystemInfoSync().platform || 'devtools';
  } catch (error) {
    // 保留开发者工具默认值，后续请求失败会显示明确错误。
  }
  return { envVersion, platform };
}

const MOCK_ROLES = ['advisor'];
const MOCK_USER = {
  id: 'u_001',
  name: '陈师傅',
  initial: '陈',
  role: 'advisor',
  roles: MOCK_ROLES,
  roleLabel: '服务顾问',
  storeName: '杭州临平 · 辙见示范店'
};

const MOCK_ROLE_EMPLOYEES = Object.freeze({
  owner: { id: 'u_owner_demo', name: '演示老板', initial: '老' },
  advisor: { id: 'u_001', name: '陈师傅', initial: '陈' },
  technician: { id: 'u_tech_demo', name: '演示师傅', initial: '师' }
});

function normalizeUser(user) {
  if (!user || !user.id) return user;
  const roles = rolesOf(user);
  return Object.assign({}, user, {
    role: roles[0] || '',
    roles,
    roleLabel: roleLabel(roles)
  });
}

const MOCK_STORE = {
  id: 's_001',
  name: '杭州临平 · 辙见示范店',
  address: '浙江省杭州市临平区南苑街道',
  phone: '0571-8888 8888'
};

App({
  globalData: {
    env: 'api',
    envName: ACTIVE_ENV,
    envLabel: '',
    authMode: 'mock',
    apiBase: '',
    dataScope: '',
    authState: 'mock',
    authReady: null,
    user: MOCK_USER,
    store: MOCK_STORE
  },

  onLaunch(options = {}) {
    // onLaunch 期间 getApp() 可能尚未注册，必须显式注入实例。
    setRequestAppInstance(this);
    auth.setAppInstance(this);
    const runtime = runtimeEnvironment();
    let launchOptions = options;
    try {
      launchOptions = wx.getLaunchOptionsSync() || options;
    } catch (error) {
      // 使用 onLaunch 入参兜底。
    }
    // 开发者工具自定义编译模式可用启动参数 env=staging 临时覆盖；
    // 未传 env 时始终使用 config/env.js 的 ACTIVE_ENV。
    const launchEnv = launchOptions.query && launchOptions.query.env;
    const selectedEnv = ['local', 'staging', 'production'].includes(launchEnv)
      ? launchEnv
      : ACTIVE_ENV;
    this._ownerEntry = /^pages\/owner\/(intake|quote|precheck|diagnosis|progress|completion|settlement|report)\//.test(String(launchOptions.path || ''));
    this.applyEnvironment(selectedEnv, runtime);
  },

  applyEnvironment(selectedEnv, runtime = runtimeEnvironment()) {
    const environment = resolveEnvironment(runtime, selectedEnv);
    const envName = environment.name;
    // 兼容旧版本只存一份 token 的真机预览；仅迁移到预发，避免串到本地/生产。
    if (envName === 'staging' && !wx.getStorageSync('zj:token:staging') && wx.getStorageSync('zj:token')) {
      wx.setStorageSync('zj:token:staging', wx.getStorageSync('zj:token'));
      wx.removeStorageSync('zj:token');
    }
    const cachedUser = wx.getStorageSync(userKeyFor(envName));
    const cachedStore = wx.getStorageSync(storeKeyFor(envName));
    // mock 身份固定映射到数据库真实员工，避免界面角色与 x-employee-id 不一致。
    const mockRole = cachedUser && (cachedUser.mockRole || cachedUser.role);
    const mockIdentity = environment.authMode === 'mock' && MOCK_ROLE_EMPLOYEES[mockRole]
      ? MOCK_ROLE_EMPLOYEES[mockRole]
      : null;
    const baseMockUser = mockIdentity
      ? Object.assign({}, MOCK_USER, mockIdentity, {
          role: mockRole,
          roles: [mockRole],
          mockRole
        })
      : MOCK_USER;
    this.globalData.user = mockIdentity
      ? baseMockUser
      : (cachedUser && cachedUser.id
          ? normalizeUser(cachedUser)
          : (environment.authMode === 'mock' ? baseMockUser : {}));
    this.globalData.store = cachedStore && cachedStore.id
      ? cachedStore
      : (environment.authMode === 'mock' ? MOCK_STORE : {});

    Object.assign(this.globalData, {
      envName,
      requestedEnv: environment.requestedEnv,
      envLabel: environment.label,
      envVersion: runtime.envVersion,
      platform: runtime.platform,
      apiBase: environment.apiBase,
      authMode: environment.authMode,
      dataScope: environment.dataScope,
      envNotice: environment.notice || '',
      authError: environment.blockedReason || '',
      environmentBlocked: !!environment.blocked
    });

    if (environment.blocked) {
      this.globalData.authState = 'login-failed';
      wx.showModal({
        title: '环境暂不可用',
        content: environment.blockedReason || '当前环境尚未就绪',
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }

    if (this._ownerEntry) {
      this.globalData.authState = 'owner-link';
      this.globalData.authReady = Promise.resolve(null);
      return;
    }

    if (environment.authMode === 'jwt') {
      this.globalData.authState = 'logging-in';
      setUnauthorizedHandler(async () => {
        const session = await auth.restoreSession({ force: true });
        if (!session || !session.bound) {
          this.redirectToBinding();
          throw new Error('请先绑定门店员工');
        }
        return session;
      });
      setForbiddenHandler(async () => {
        // 员工角色可能刚被老板调整；session 接口会读取最新数据库状态。
        return auth.restoreSession({ forceRefresh: true });
      });
      const restoring = auth.restoreSession();
      const startupGeneration = auth.currentSessionGeneration();
      this.globalData.authReady = restoring
        .then((session) => {
          if (!auth.isCurrentGeneration(startupGeneration)) return null;
          if (session && session.bound === false) {
            this.globalData.authState = 'unbound';
            this.redirectToBinding();
          }
          return session;
        })
        .catch((error) => {
          if (!auth.isCurrentGeneration(startupGeneration)) return null;
          this.globalData.authState = wx.getStorageSync(auth.bindTicketKey()) ? 'unbound' : 'login-failed';
          this.globalData.authError = error.message || '微信登录失败';
          this.redirectToBinding();
          return null;
        });
    } else {
      this.globalData.authState = 'mock';
      this.globalData.authReady = Promise.resolve(null);
    }
  },

  onShow(options = {}) {
    const path = String(options.path || '');
    if (/^pages\/owner\/(intake|quote|precheck|diagnosis|progress|completion|settlement|report)\//.test(path) && !this.globalData.environmentBlocked) {
      this._ownerEntry = true;
      this.globalData.authState = 'owner-link';
      this.globalData.authReady = Promise.resolve(null);
    }
  },

  setUser(user) {
    const normalized = normalizeUser(user);
    this.globalData.user = normalized;
    wx.setStorageSync(userKeyFor(this.globalData.envName), normalized);
  },

  currentRoles() {
    return rolesOf(this.globalData.user || {});
  },

  hasPermission(permission) {
    return require('./constants/permissions').can(this.currentRoles(), permission);
  },

  switchMockRole(role) {
    if (this.globalData.authMode !== 'mock') {
      throw new Error('仅本地 mock 模式可切换身份');
    }
    const normalized = normalizeRoles(role);
    const key = normalized[0];
    const identity = MOCK_ROLE_EMPLOYEES[key];
    if (!identity) throw new Error('未知演示角色');
    const user = Object.assign({}, MOCK_USER, identity, {
      role: key,
      roles: [key],
      roleLabel: roleLabel([key]),
      mockRole: key
    });
    this.setUser(user);
    return user;
  },

  setStore(store) {
    this.globalData.store = store;
    wx.setStorageSync(storeKeyFor(this.globalData.envName), store);
  },

  redirectToBinding() {
    const pages = getCurrentPages();
    const current = pages[pages.length - 1];
    if (current && current.route === 'pages/mine/index') return;
    if (this._redirectingToBinding) return;
    this._redirectingToBinding = true;
    wx.reLaunch({
      url: '/pages/mine/index?bind=1',
      complete: () => {
        setTimeout(() => { this._redirectingToBinding = false; }, 800);
      }
    });
  }
});
