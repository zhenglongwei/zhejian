const crypto = require('node:crypto');
const express = require('express');
const config = require('../config');
const { asyncHandler } = require('../lib/response');
const { HttpError } = require('../lib/http-error');
const mvpBilling = require('../services/mvp-billing-service');

const router = express.Router();
const xmlBody = express.text({ type: ['text/xml', 'application/xml', 'application/*+xml'], limit: '200kb' });

function sha1Hex(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function hmacHex(key, message) {
  return crypto.createHmac('sha256', String(key)).update(String(message)).digest('hex');
}

function verifyWechatSignature(query, token, encrypted) {
  const timestamp = String((query && query.timestamp) || '');
  const nonce = String((query && query.nonce) || '');
  if (!timestamp || !nonce) return false;
  if (encrypted != null) {
    const signature = String((query && query.msg_signature) || '');
    if (!signature) return false;
    const expected = sha1Hex([token, timestamp, nonce, encrypted].sort().join(''));
    return expected === signature;
  }
  const signature = String((query && query.signature) || '');
  if (!signature) return false;
  const expected = sha1Hex([token, timestamp, nonce].sort().join(''));
  return expected === signature;
}

function extractXmlTag(xml, tag) {
  const cdata = new RegExp(`<${tag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`).exec(xml);
  if (cdata) return cdata[1].trim();
  const plain = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return plain ? plain[1].trim() : '';
}

function parseXmlNotify(xml) {
  return {
    Event: extractXmlTag(xml, 'Event'),
    OutTradeNo: extractXmlTag(xml, 'OutTradeNo'),
    Env: extractXmlTag(xml, 'Env'),
    WeChatPayInfo: { TransactionId: extractXmlTag(xml, 'TransactionId') },
    GoodsInfo: { ActualPrice: extractXmlTag(xml, 'ActualPrice') }
  };
}

// 微信消息推送安全模式（EncodingAESKey）：AES-256-CBC，IV 取密钥前 16 字节，明文为 16 随机字节 + 4 字节网络序长度 + 消息 + AppId。
function decryptWechatMessage(encrypted, encodingAESKey) {
  const key = Buffer.from(`${encodingAESKey}=`, 'base64');
  if (key.length !== 32) throw new Error('invalid encodingAESKey');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(Buffer.from(String(encrypted), 'base64')), decipher.final()]);
  const pad = decrypted[decrypted.length - 1];
  const raw = decrypted.subarray(0, decrypted.length - pad);
  const msgLength = raw.readUInt32BE(16);
  return {
    message: raw.subarray(20, 20 + msgLength).toString('utf8'),
    appId: raw.subarray(20 + msgLength).toString('utf8')
  };
}

function parseMessageBody(body) {
  if (typeof body !== 'string') return body || {};
  const trimmed = body.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed); } catch (error) { return {}; }
  }
  return parseXmlNotify(trimmed);
}

function verifyMiniGamePush(payload, envConfig) {
  const event = String(payload.Event || '');
  const mini = payload.MiniGame || {};
  const sig = String(mini.PayEventSig || payload.PayEventSig || '');
  const rawPayload = mini.Payload != null ? mini.Payload : payload.Payload;
  const isMock = mini.IsMock === true || payload.IsMock === true || Number(mini.Env || payload.Env) === 1;
  if (!sig || rawPayload == null) return null;
  const virtual = (envConfig.mvpPay && envConfig.mvpPay.virtual) || {};
  const appKey = isMock ? virtual.sandboxAppKey : virtual.appKey;
  if (!appKey) return null;
  const expected = hmacHex(appKey, `${event}&${rawPayload}`);
  if (expected !== sig) return null;
  try {
    const parsed = JSON.parse(String(rawPayload || '{}'));
    parsed.Event = parsed.Event || event;
    return parsed;
  } catch (error) {
    return null;
  }
}

// 普通微信支付 APIv3 JSAPI 回调（复用已验证的 WXPAY_* 商户配置）。
router.post('/wxpay-notify', async (req, res) => {
  const envConfig = req.app && req.app.locals && req.app.locals.mvpConfig ? req.app.locals.mvpConfig : config;
  try {
    await mvpBilling.handleWxpayNotify({ headers: req.headers, rawBody: req.rawBody }, { config: envConfig });
    res.status(200).json({ code: 'SUCCESS', message: '成功' });
  } catch (error) {
    console.warn('[mvp-pay] wxpay notify rejected', error && (error.code || error.name || 'ERROR'));
    res.status(500).json({ code: 'FAIL', message: '处理失败' });
  }
});

router.post('/notify', xmlBody, asyncHandler(async (req, res) => {
  const envConfig = req.app && req.app.locals && req.app.locals.mvpConfig ? req.app.locals.mvpConfig : config;
  const token = envConfig.mvpPay && envConfig.mvpPay.notifyToken;
  const aesKey = envConfig.mvpPay && envConfig.mvpPay.encodingAESKey;
  const query = req.query || {};

  let payload = req.body || {};
  const encrypted = typeof payload === 'string'
    ? extractXmlTag(payload, 'Encrypt')
    : (payload && payload.Encrypt ? String(payload.Encrypt) : '');

  if (encrypted) {
    if (!token || !aesKey) {
      throw new HttpError(503, '支付回调加密配置缺失', 'MVP_NOTIFY_NOT_CONFIGURED');
    }
    if (!verifyWechatSignature(query, token, encrypted)) {
      throw new HttpError(403, '回调签名校验失败', 'MVP_NOTIFY_SIGNATURE_INVALID');
    }
    let decrypted;
    try {
      decrypted = decryptWechatMessage(encrypted, aesKey);
    } catch (error) {
      throw new HttpError(400, '回调解密失败', 'MVP_NOTIFY_DECRYPT_FAILED');
    }
    payload = parseMessageBody(decrypted.message);
  } else {
    if (typeof payload === 'string') {
      if (token && !verifyWechatSignature(query, token, null)) {
        throw new HttpError(403, '回调签名校验失败', 'MVP_NOTIFY_SIGNATURE_INVALID');
      }
      if (!token && envConfig.nodeEnv === 'production') {
        throw new HttpError(503, '支付回调尚未配置校验口令', 'MVP_NOTIFY_NOT_CONFIGURED');
      }
      payload = parseXmlNotify(payload);
    } else if (payload && (payload.MiniGame && payload.MiniGame.PayEventSig || payload.PayEventSig)) {
      const verified = verifyMiniGamePush(payload, envConfig);
      if (!verified) {
        throw new HttpError(403, '回调签名校验失败', 'MVP_NOTIFY_SIGNATURE_INVALID');
      }
      payload = verified;
    } else if (token) {
      if (!verifyWechatSignature(query, token, null)) {
        throw new HttpError(403, '回调签名校验失败', 'MVP_NOTIFY_SIGNATURE_INVALID');
      }
    } else if (envConfig.nodeEnv === 'production') {
      throw new HttpError(503, '支付回调尚未配置校验口令', 'MVP_NOTIFY_NOT_CONFIGURED');
    }
  }

  await mvpBilling.handleVirtualNotify(payload || {});
  // 微信小程序虚拟支付发货通知要求返回 ErrCode=0 表示已成功处理。
  res.json({ ErrCode: 0, ErrMsg: 'success' });
}));

module.exports = router;
module.exports.__testing = {
  sha1Hex,
  verifyWechatSignature,
  decryptWechatMessage,
  parseXmlNotify,
  verifyMiniGamePush
};
