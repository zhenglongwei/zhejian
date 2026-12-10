/**
 * 小程序唯一环境开关。
 *
 * local      微信开发者工具 + 本机 Node API + 本机 MySQL（zhejian_m0）+ mock 员工
 * staging    M0 隔离预发 + zhejian_m0_staging + 微信登录/JWT
 * production 正式生产 API + 微信登录/JWT
 *
 * 修改下面这一行后，在微信开发者工具中重新编译即可。
 * 真机预览/体验版选择 local 时会自动使用 staging；正式版只能使用 production。
 */
const ACTIVE_ENV = 'staging';

const ENVIRONMENTS = {
  local: {
    name: 'local',
    label: '本地数据库',
    apiBase: 'http://127.0.0.1:3000/api/v1',
    authMode: 'mock',
    dataScope: '本机 zhejian_m0 数据库，仅用于常规开发测试。',
    // 手机上的 127.0.0.1 指向手机自身，因此 local 只允许开发者工具使用。
    devtoolsOnly: true
  },
  staging: {
    name: 'staging',
    label: '预发环境',
    apiBase: 'https://staging.zhejian.simplewin.cn/m0-api/api/v1',
    authMode: 'jwt',
    dataScope: 'M0 隔离预发数据库，不影响旧预发和生产。',
    devtoolsOnly: false
  },
  production: {
    name: 'production',
    label: '生产环境',
    // 生产门店端 M0 API 正式发布后使用根路径；不要把 /m0-api 带到正式版。
    apiBase: 'https://zhejian.simplewin.cn/api/v1',
    authMode: 'jwt',
    dataScope: '正式生产数据库。',
    devtoolsOnly: false,
    // 当前生产仍是旧版服务，尚无 /merchant/auth/wechat-login 和 M0 工单接口。
    // 完成生产后端迁移与发布后，将此值改为 true。
    ready: false,
    blockedReason: '生产门店端 API 尚未发布；请先部署生产后端，再启用 production.ready。'
  }
};

function tokenKeyFor(envName) {
  return `zj:token:${envName}`;
}

function bindTicketKeyFor(envName) {
  return `zj:bindTicket:${envName}`;
}

function userKeyFor(envName) {
  return `zj:user:${envName}`;
}

function storeKeyFor(envName) {
  return `zj:store:${envName}`;
}

/**
 * 纯函数解析运行环境，便于 Node 测试，不依赖 wx。
 * runtime: { envVersion: 'develop'|'trial'|'release', platform: 'devtools'|'android'|'ios' }
 */
function resolveEnvironment(runtime = {}, selected = ACTIVE_ENV) {
  const requested = String(selected || ACTIVE_ENV);
  const profile = ENVIRONMENTS[requested];
  if (!profile) {
    throw new Error(`未知环境 "${requested}"，可选 local、staging、production`);
  }

  const envVersion = runtime.envVersion || 'develop';
  const platform = runtime.platform || 'devtools';
  const isDevtools = platform === 'devtools';
  const result = Object.assign({}, profile, {
    requestedEnv: requested,
    envVersion,
    platform,
    blocked: false,
    notice: ''
  });

  if (envVersion === 'release' && requested !== 'production') {
    return Object.assign(result, {
      blocked: true,
      authMode: 'unconfigured',
      blockedReason: '正式版必须将 ACTIVE_ENV 设置为 production 后再上传。'
    });
  }

  if (requested === 'local' && !isDevtools) {
    const staging = ENVIRONMENTS.staging;
    return Object.assign({}, staging, {
      requestedEnv: requested,
      envVersion,
      platform,
      blocked: false,
      notice: '真机不能访问电脑的 127.0.0.1，已自动切换到预发环境。'
    });
  }

  if (requested === 'production' && profile.ready !== true) {
    return Object.assign(result, {
      blocked: true,
      authMode: 'unconfigured',
      blockedReason: profile.blockedReason
    });
  }

  return result;
}

module.exports = {
  ACTIVE_ENV,
  ENVIRONMENTS,
  resolveEnvironment,
  tokenKeyFor,
  bindTicketKeyFor,
  userKeyFor,
  storeKeyFor
};
