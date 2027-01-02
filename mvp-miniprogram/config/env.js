const ACTIVE_ENV = 'production';

const ENVIRONMENTS = {
  staging: {
    name: 'staging',
    apiBase: 'https://staging.zhejian.simplewin.cn/m0-api/api/v1',
    tokenKey: 'zj:token:staging',
    userKey: 'zj:user:staging',
    storeKey: 'zj:store:staging',
    bindTicketKey: 'zj:bindTicket:staging'
  },
  production: {
    name: 'production',
    apiBase: 'https://zhejian.simplewin.cn/api/v1',
    tokenKey: 'zj:token:production',
    userKey: 'zj:user:production',
    storeKey: 'zj:store:production',
    bindTicketKey: 'zj:bindTicket:production'
  }
};

const env = ENVIRONMENTS[ACTIVE_ENV];

module.exports = {
  ACTIVE_ENV,
  ENVIRONMENTS,
  env
};






