// 微信支付 APIv3 最小客户端：做订阅收费需要的 JSAPI/Native 下单、支付参数、回调验签解密与查单。
// 不引第三方 SDK：签名用商户私钥 RSA-SHA256，回调用微信支付平台公钥/平台证书验签，资源用 APIv3 密钥 AES-256-GCM 解密。
const crypto = require('node:crypto');
const fs = require('node:fs');
const config = require('../config');

function readPem(inline, filePath) {
  const text = String(inline || '').trim();
  if (text) return text.replace(/\\n/g, '\n');
  const file = String(filePath || '').trim();
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    return '';
  }
}

function toPublicKey(pem) {
  const text = String(pem || '').trim();
  if (!text) return null;
  if (text.includes('BEGIN CERTIFICATE')) {
    return new crypto.X509Certificate(text).publicKey;
  }
  return crypto.createPublicKey(text);
}

function createWechatPay(options = {}) {
  const opts = options || {};
  const appId = String(opts.appId || '');
  const mchId = String(opts.mchId || '');
  const serialNo = String(opts.serialNo || '');
  const apiV3Key = String(opts.apiV3Key || '');
  const apiBase = String(opts.apiBase || 'https://api.mch.weixin.qq.com').replace(/\/+$/, '');
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 10000;
  const notifyUrl = String(opts.notifyUrl || '');
  const description = String(opts.description || '辙见门店订阅');
  const platformSerialNo = String(opts.platformSerialNo || '');
  const privatePem = readPem(opts.privateKey, opts.privateKeyPath);
  const platformPem = readPem(opts.platformPublicKey, opts.platformPublicKeyPath);
  // 允许测试注入网络实现与时钟，生产走全局 fetch / 当前时间。
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (...args) => fetch(...args);
  const now = typeof opts.now === 'function' ? opts.now : () => new Date();

  let privateKey = null;
  let platformKey = null;
  function getPrivateKey() {
    if (!privateKey && privatePem) privateKey = crypto.createPrivateKey(privatePem);
    return privateKey;
  }
  function getPlatformKey() {
    if (!platformKey && platformPem) platformKey = toPublicKey(platformPem);
    return platformKey;
  }

  function isConfigured() {
    return Boolean(appId && mchId && serialNo && apiV3Key && privatePem);
  }

  function sign(message) {
    const key = getPrivateKey();
    if (!key) {
      const error = new Error('未配置微信支付商户私钥');
      error.code = 'WXPAY_NOT_CONFIGURED';
      throw error;
    }
    return crypto.createSign('RSA-SHA256').update(message, 'utf8').sign(key, 'base64');
  }

  function authorization(method, urlPath, body) {
    const timestamp = String(Math.floor(now().getTime() / 1000));
    const nonceStr = crypto.randomBytes(16).toString('hex');
    const message = `${method}\n${urlPath}\n${timestamp}\n${nonceStr}\n${body}\n`;
    const signature = sign(message);
    return `WECHATPAY2-SHA256-RSA2048 mchid="${mchId}",nonce_str="${nonceStr}",signature="${signature}",timestamp="${timestamp}",serial_no="${serialNo}"`;
  }

  async function request(method, urlPath, payload) {
    if (!isConfigured()) {
      const error = new Error('微信支付未配置');
      error.code = 'WXPAY_NOT_CONFIGURED';
      throw error;
    }
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let data = {};
    try {
      response = await fetchImpl(apiBase + urlPath, {
        method,
        headers: {
          Authorization: authorization(method, urlPath, body),
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'zhejian-subscription/1.0'
        },
        body: payload === undefined ? undefined : body,
        signal: controller.signal
      });
      const text = await response.text();
      try {
        data = text ? JSON.parse(text) : {};
      } catch (error) {
        data = {};
      }
    } catch (error) {
      const wrapped = new Error('微信支付服务暂时不可用，请稍后重试');
      wrapped.code = 'WXPAY_UNAVAILABLE';
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const failure = new Error(data.message || '微信支付请求失败');
      failure.code = data.code || 'WXPAY_REQUEST_FAILED';
      failure.httpStatus = response.status;
      throw failure;
    }
    return data;
  }

  async function createJsapiPrepay({ outTradeNo, amountFen, openid, attach }) {
    if (!notifyUrl) {
      const error = new Error('未配置微信支付回调地址');
      error.code = 'WXPAY_NOT_CONFIGURED';
      throw error;
    }
    const data = await request('POST', '/v3/pay/transactions/jsapi', {
      appid: appId,
      mchid: mchId,
      description,
      out_trade_no: outTradeNo,
      notify_url: notifyUrl,
      ...(attach ? { attach } : {}),
      amount: { total: amountFen, currency: 'CNY' },
      payer: { openid }
    });
    if (!data || !data.prepay_id) {
      const error = new Error('微信下单未返回预支付标识');
      error.code = 'WXPAY_PREPAY_FAILED';
      throw error;
    }
    return data.prepay_id;
  }

  async function createNativePrepay({ outTradeNo, amountFen, attach }) {
    if (!notifyUrl) {
      const error = new Error('未配置微信支付回调地址');
      error.code = 'WXPAY_NOT_CONFIGURED';
      throw error;
    }
    const data = await request('POST', '/v3/pay/transactions/native', {
      appid: appId,
      mchid: mchId,
      description,
      out_trade_no: outTradeNo,
      notify_url: notifyUrl,
      ...(attach ? { attach } : {}),
      amount: { total: amountFen, currency: 'CNY' }
    });
    if (!data || !data.code_url) {
      const error = new Error('微信下单未返回收款二维码');
      error.code = 'WXPAY_PREPAY_FAILED';
      throw error;
    }
    return data.code_url;
  }

  function buildPayParams(prepayId) {
    const timeStamp = String(Math.floor(now().getTime() / 1000));
    const nonceStr = crypto.randomBytes(16).toString('hex');
    const pkg = `prepay_id=${prepayId}`;
    const paySign = sign(`${appId}\n${timeStamp}\n${nonceStr}\n${pkg}\n`);
    return { appId, timeStamp, nonceStr, package: pkg, signType: 'RSA', paySign };
  }

  function decryptResource(resource) {
    const key = Buffer.from(apiV3Key, 'utf8');
    const raw = Buffer.from(String(resource.ciphertext || ''), 'base64');
    if (!key.length || raw.length <= 16) {
      const error = new Error('回调资源无法解密');
      error.code = 'WXPAY_DECRYPT_FAILED';
      throw error;
    }
    const authTag = raw.subarray(raw.length - 16);
    const payload = raw.subarray(0, raw.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(resource.nonce || ''), 'utf8'));
    decipher.setAuthTag(authTag);
    if (resource.associated_data) decipher.setAAD(Buffer.from(String(resource.associated_data), 'utf8'));
    return Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8');
  }

  function parseNotify(headers, rawBody) {
    const h = headers || {};
    const timestamp = String(h['wechatpay-timestamp'] || '');
    const nonce = String(h['wechatpay-nonce'] || '');
    const signature = String(h['wechatpay-signature'] || '');
    const serial = String(h['wechatpay-serial'] || '');
    const key = getPlatformKey();
    if (!mchId || !apiV3Key || !key) {
      const error = new Error('微信支付未配置');
      error.code = 'WXPAY_NOT_CONFIGURED';
      throw error;
    }
    if (!timestamp || !nonce || !signature) {
      const error = new Error('回调签名头缺失');
      error.code = 'WXPAY_SIGNATURE_MISSING';
      throw error;
    }
    if (platformSerialNo && serial && serial !== platformSerialNo) {
      const error = new Error('回调证书序列号不匹配');
      error.code = 'WXPAY_SERIAL_MISMATCH';
      throw error;
    }
    const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
    const message = `${timestamp}\n${nonce}\n${bodyBuffer.toString('utf8')}\n`;
    const ok = crypto.verify('RSA-SHA256', Buffer.from(message, 'utf8'), key, Buffer.from(signature, 'base64'));
    if (!ok) {
      const error = new Error('回调验签失败');
      error.code = 'WXPAY_SIGNATURE_INVALID';
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(bodyBuffer.toString('utf8'));
    } catch (error) {
      const failure = new Error('回调报文格式异常');
      failure.code = 'WXPAY_NOTIFY_INVALID';
      throw failure;
    }
    const resource = parsed && parsed.resource;
    if (!resource) {
      const failure = new Error('回调缺少资源');
      failure.code = 'WXPAY_NOTIFY_INVALID';
      throw failure;
    }
    let data;
    try {
      data = JSON.parse(decryptResource(resource));
    } catch (error) {
      if (error && error.code) throw error;
      const failure = new Error('回调资源无法解密');
      failure.code = 'WXPAY_DECRYPT_FAILED';
      throw failure;
    }
    return {
      eventType: parsed.event_type || '',
      outTradeNo: String((data && data.out_trade_no) || ''),
      transactionId: String((data && data.transaction_id) || ''),
      tradeState: String((data && data.trade_state) || ''),
      appId: String((data && data.appid) || ''),
      mchId: String((data && data.mchid) || ''),
      amount: data && data.amount ? data.amount : null
    };
  }

  async function queryByOutTradeNo(outTradeNo) {
    const urlPath = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(mchId)}`;
    const data = await request('GET', urlPath);
    return {
      tradeState: String((data && data.trade_state) || ''),
      transactionId: String((data && data.transaction_id) || ''),
      appId: String((data && data.appid) || ''),
      mchId: String((data && data.mchid) || ''),
      amount: data && data.amount ? data.amount : null
    };
  }

  return {
    isConfigured,
    sign,
    authorization,
    createJsapiPrepay,
    createNativePrepay,
    buildPayParams,
    parseNotify,
    decryptResource,
    queryByOutTradeNo
  };
}

let defaultClient = null;
function getDefaultClient() {
  if (!defaultClient) {
    defaultClient = createWechatPay(Object.assign({ appId: config.wechat.appId }, config.wechatPay));
  }
  return defaultClient;
}

module.exports = {
  createWechatPay,
  getDefaultClient,
  isConfigured: () => getDefaultClient().isConfigured()
};
