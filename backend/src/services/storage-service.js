const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const Credential = require('@alicloud/credentials').default;
const config = require('../config');
const { HttpError } = require('../lib/http-error');

const STORAGE_SCHEME = 'storage://';
const SAFE_STORE = /^[a-zA-Z0-9_-]+$/;
const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,191}$/;
const SAFE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9/._-]*$/;
const PUBLIC_CASE_PREFIX = 'public-cases/';
const UPLOAD_METHODS = new Set(['intake', 'inspection', 'teardown', 'evidence', 'repair', 'quality', 'completion', 'delivery', 'general', 'certification', 'store', 'mvp_store', 'mvp_chat']);
const CRED_MAX_AGE_MS = 5 * 60 * 1000;
const CRED_REFRESH_MARGIN_MS = 5 * 60 * 1000;

let credential;
let cachedCreds = null;
let ossClient = null;
let publicEndpointSticky = false;
let credentialFactory = (options) => new Credential(options);

function storageNotConfigured(message) {
  return new HttpError(503, message, 'STORAGE_NOT_CONFIGURED');
}

function assertStoreId(storeId) {
  if (!SAFE_STORE.test(String(storeId || ''))) {
    throw new HttpError(400, '门店标识不正确', 'INVALID_STORE_ID');
  }
}

function normalizeKey(key) {
  const value = String(key || '').replace(STORAGE_SCHEME, '').replace(/^\/+/, '');
  if (!SAFE_KEY.test(value) || value.split('/').includes('..') || value.includes('//')) {
    throw new HttpError(400, '图片存储路径不正确', 'INVALID_STORAGE_KEY');
  }
  return value;
}

function isManagedKey(url) {
  return String(url || '').startsWith(STORAGE_SCHEME);
}

function keyFromUrl(url) {
  return normalizeKey(String(url || '').slice(STORAGE_SCHEME.length));
}

function extensionFor(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'jpg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  return 'webp';
}

function contentTypeFor(key) {
  const extension = path.extname(key).toLowerCase();
  if (extension === '.png') return 'image/png';
  if (extension === '.webp') return 'image/webp';
  return 'image/jpeg';
}

function localPath(key) {
  const root = path.resolve(config.storage.localDir);
  const absolute = path.resolve(root, ...key.split('/'));
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new HttpError(400, '图片路径越界', 'INVALID_STORAGE_KEY');
  }
  return absolute;
}

function parseCredExpiryMs(raw) {
  const value = raw && (raw.expiration || raw.expireTime || raw.Expiration || raw.expirationTime);
  if (!value) return 0;
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

async function resolveOssCredentials(force = false) {
  const now = Date.now();
  if (!force && cachedCreds && cachedCreds.accessKeyId && cachedCreds.accessKeySecret) {
    const age = now - cachedCreds.fetchedAt;
    const remain = cachedCreds.expiresAt ? cachedCreds.expiresAt - now : 0;
    if (age < CRED_MAX_AGE_MS && (!remain || remain > CRED_REFRESH_MARGIN_MS)) return cachedCreds;
  }

  const options = config.storage.oss;
  if (options.accessKeyId && options.accessKeySecret) {
    cachedCreds = {
      accessKeyId: options.accessKeyId,
      accessKeySecret: options.accessKeySecret,
      securityToken: options.securityToken || '',
      fetchedAt: now,
      expiresAt: 0
    };
    return cachedCreds;
  }

  if (!credential) {
    credential = credentialFactory({
      type: 'ecs_ram_role',
      ...(options.ecsRamRoleName ? { roleName: options.ecsRamRoleName } : {}),
      connectTimeout: 3000,
      timeout: 5000
    });
  }
  try {
    const raw = await credential.getCredential();
    if (!raw || !raw.accessKeyId || !raw.accessKeySecret) throw new Error('empty credential');
    cachedCreds = {
      accessKeyId: raw.accessKeyId,
      accessKeySecret: raw.accessKeySecret,
      securityToken: raw.securityToken || '',
      fetchedAt: now,
      expiresAt: parseCredExpiryMs(raw)
    };
    return cachedCreds;
  } catch (error) {
    console.error('[storage] unable to resolve Aliyun credential', error.code || 'UNKNOWN');
    throw storageNotConfigured('无法获取 OSS 临时凭据，请检查 ECS RAM 角色或 AccessKey 配置');
  }
}

function publicEndpointHost() {
  const options = config.storage.oss;
  if (options.endpoint) return String(options.endpoint).replace(/^https?:\/\//, '');
  const region = options.region || 'cn-hangzhou';
  return `oss-${region.replace(/^oss-/, '')}.aliyuncs.com`;
}

function activeEndpointHost() {
  const options = config.storage.oss;
  if (!publicEndpointSticky && options.useInternalEndpoint && options.internalEndpoint) {
    return String(options.internalEndpoint).replace(/^https?:\/\//, '');
  }
  if (options.endpoint) return String(options.endpoint).replace(/^https?:\/\//, '');
  if (options.internalEndpoint) {
    return String(options.internalEndpoint).replace(/-internal(?=\.aliyuncs\.com)/, '').replace(/^https?:\/\//, '');
  }
  return publicEndpointHost();
}

async function getOssClient(forceCredentials = false) {
  const options = config.storage.oss;
  if (!options.bucket || !(options.region || options.endpoint || options.internalEndpoint)) {
    throw storageNotConfigured('OSS 尚未配置 Bucket 和地域，请联系管理员');
  }
  const creds = await resolveOssCredentials(forceCredentials);
  if (ossClient && ossClient.__zhejianAk === creds.accessKeyId && ossClient.__zhejianEndpoint === activeEndpointHost()) {
    return ossClient;
  }
  let OSS;
  try {
    OSS = require('ali-oss');
  } catch {
    throw storageNotConfigured('OSS 依赖未安装，请先执行 npm install');
  }
  const region = /^oss-/.test(options.region || '') ? options.region : `oss-${options.region || 'cn-hangzhou'}`;
  const client = new OSS({
    accessKeyId: creds.accessKeyId,
    accessKeySecret: creds.accessKeySecret,
    stsToken: creds.securityToken || undefined,
    bucket: options.bucket,
    region,
    endpoint: `https://${activeEndpointHost()}`,
    secure: true,
    timeout: options.requestTimeoutMs
  });
  client.__zhejianAk = creds.accessKeyId;
  client.__zhejianEndpoint = activeEndpointHost();
  ossClient = client;
  return client;
}

function isTimeoutError(error) {
  const code = String(error && (error.code || error.name) || '').toUpperCase();
  const message = String(error && error.message || '');
  return ['ECONNRESET', 'ETIMEDOUT', 'OSS_TIMEOUT', 'TIMEOUT'].includes(code) || /timeout|超时/i.test(message);
}

async function withOssFailover(operation) {
  const usedInternal = !publicEndpointSticky
    && config.storage.oss.useInternalEndpoint
    && !!config.storage.oss.internalEndpoint;
  try {
    const client = await getOssClient();
    return await operation(client);
  } catch (error) {
    if (!usedInternal || !isTimeoutError(error)) throw error;
    console.warn('[storage] OSS internal endpoint timeout; switching this process to public endpoint');
    publicEndpointSticky = true;
    ossClient = null;
    const client = await getOssClient();
    return operation(client);
  }
}

function configuredDriver() {
  const driver = String(config.storage.driver || 'local').toLowerCase();
  if (!['local', 'oss'].includes(driver)) {
    throw storageNotConfigured('STORAGE_DRIVER 仅支持 local 或 oss');
  }
  if (driver === 'local' && config.nodeEnv === 'production' && !config.jwtSecret) {
    throw storageNotConfigured('生产环境使用本地图片存储时必须配置 JWT_SECRET 作为签名密钥');
  }
  if (driver === 'oss' && !config.storage.oss.bucket) {
    throw storageNotConfigured('OSS_BUCKET 未配置');
  }
  return driver;
}

function validateConfiguration() {
  const driver = configuredDriver();
  if (driver === 'local') {
    fs.mkdir(config.storage.localDir, { recursive: true }).catch(() => {
      console.warn('[storage] local directory is not writable:', config.storage.localDir);
    });
  }
  const options = config.storage.oss;
  return {
    driver,
    ossConfigured: !!(options.bucket && options.region),
    credentialsConfigured: !!(
      (options.accessKeyId && options.accessKeySecret) || options.ecsRamRoleName
    ),
    endpoint: driver === 'oss' ? activeEndpointHost() : ''
  };
}

async function objectExists(key) {
  if (configuredDriver() === 'oss') {
    try {
      await withOssFailover((client) => client.head(key));
      return true;
    } catch (error) {
      if (error.code === 'NoSuchKey' || error.status === 404) return false;
      throw new HttpError(502, '图片存储检查失败，请稍后重试', 'OSS_HEAD_FAILED');
    }
  }
  try {
    await fs.access(localPath(key));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function saveImage(storeId, buffer, originalName, method = 'general', options = {}) {
  assertStoreId(storeId);
  if (!UPLOAD_METHODS.has(method)) throw new HttpError(400, '图片用途不正确', 'INVALID_UPLOAD_METHOD');
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new HttpError(400, '请选择需要上传的图片', 'EMPTY_IMAGE');
  }
  if (buffer.length > config.storage.maxImageBytes) {
    throw new HttpError(413, '图片不能超过 8MB', 'IMAGE_TOO_LARGE');
  }
  const { hasSupportedImageSignature } = require('./vehicle-ocr.service');
  if (!hasSupportedImageSignature(buffer)) {
    throw new HttpError(400, '图片内容不是有效的 JPG、PNG 或 WebP 文件', 'INVALID_IMAGE_CONTENT');
  }

  const extension = extensionFor(buffer);
  const prefix = config.storage.oss.prefix.replace(/^\/+|\/+$/g, '');
  const driver = configuredDriver();
  const now = new Date();
  const yyyy = String(now.getUTCFullYear()).padStart(4, '0');
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  // 只有带工单号的节点业务照片做内容指纹复用（有 Photo 记录可做引用计数）；
  // 对话框临时附图和证件照沿用独立 UUID 路径，避免清理未保存照片时误删聊天历史引用。
  const dedupe = method !== 'certification' && options.dedupe === true;
  const digest = crypto.createHash('sha256').update(buffer).digest('hex');
  const key = dedupe
    ? [prefix, storeId, 'photos', `${digest}.${extension}`].filter(Boolean).join('/')
    : [prefix, storeId, method, `${yyyy}/${mm}/${dd}`, `${crypto.randomUUID()}.${extension}`].filter(Boolean).join('/');

  let deduped = false;
  if (dedupe && await objectExists(key)) {
    deduped = true;
  } else if (driver === 'local') {
    const target = localPath(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.writeFile(target, buffer, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!dedupe || error.code !== 'EEXIST') throw error;
      deduped = true;
    }
  } else {
    try {
      await withOssFailover((client) => client.put(key, buffer, {
        mime: contentTypeFor(key),
        headers: {
          'x-oss-object-acl': 'private',
          'Cache-Control': 'private, max-age=300'
        }
      }));
    } catch (error) {
      console.error('[storage] OSS upload failed', error.code || 'UNKNOWN');
      throw new HttpError(502, '图片上传到 OSS 失败，请稍后重试', 'OSS_UPLOAD_FAILED');
    }
  }

  return {
    key,
    url: STORAGE_SCHEME + key,
    previewUrl: method === 'certification' ? '' : signDownloadUrl(key, storeId),
    contentType: contentTypeFor(key),
    size: buffer.length,
    originalName: String(originalName || '').slice(0, 120),
    digest,
    deduped,
    driver
  };
}

async function deleteUnreferencedImage(url, options = {}) {
  if (!isManagedKey(url)) return false;
  const key = keyFromUrl(url);
  if (isCertificationKey(key)) return false;
  const db = options.db || require('../lib/prisma');
  const references = await db.photo.count({ where: { url: STORAGE_SCHEME + key } });
  if (references > 0) return false;
  return deleteImage(key);
}

async function deleteImage(key) {
  const normalized = normalizeKey(key);
  if (configuredDriver() === 'oss') {
    try {
      await withOssFailover((client) => client.delete(normalized));
    } catch (error) {
      if (error.code === 'NoSuchKey' || error.status === 404) return false;
      console.error('[storage] OSS delete failed', error.code || 'UNKNOWN');
      throw new HttpError(502, '图片删除失败，请稍后重试', 'OSS_DELETE_FAILED');
    }
    return true;
  }
  try {
    await fs.unlink(localPath(normalized));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function assertSafeCaseSegment(value, label) {
  const text = String(value || '');
  if (!SAFE_SEGMENT.test(text)) {
    throw new HttpError(400, `${label}不正确`, 'INVALID_PUBLIC_CASE_KEY');
  }
  return text;
}

function publicCasePrefix(storeId, caseId) {
  const store = assertSafeCaseSegment(storeId, '门店标识');
  const caseIdText = assertSafeCaseSegment(caseId, '案例标识');
  return `${PUBLIC_CASE_PREFIX}${store}/${caseIdText}/`;
}

// 公开副本固定使用 public-cases/<store>/<case>/，与 OSS 上传前缀和私有原图隔离。
function normalizePublicCaseKey(key, context = {}) {
  const normalized = normalizeKey(key);
  if (!normalized.startsWith(PUBLIC_CASE_PREFIX)) {
    throw new HttpError(404, '公开图片不存在', 'PUBLIC_IMAGE_NOT_FOUND');
  }
  const segments = normalized.split('/');
  if (segments.length !== 4 || !['.jpg', '.jpeg', '.png'].includes(path.extname(normalized).toLowerCase())) {
    throw new HttpError(404, '公开图片不存在', 'PUBLIC_IMAGE_NOT_FOUND');
  }
  if (context.storeId && segments[1] !== String(context.storeId)) {
    throw new HttpError(404, '公开图片不存在', 'PUBLIC_IMAGE_NOT_FOUND');
  }
  if (context.caseId && segments[2] !== String(context.caseId)) {
    throw new HttpError(404, '公开图片不存在', 'PUBLIC_IMAGE_NOT_FOUND');
  }
  return normalized;
}

async function savePublicCaseImage({ storeId, caseId, buffer, contentType } = {}) {
  const prefix = publicCasePrefix(storeId, caseId);
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new HttpError(400, '公开图片内容为空', 'EMPTY_PUBLIC_IMAGE');
  }
  if (buffer.length > config.storage.maxImageBytes) {
    throw new HttpError(413, '公开图片过大', 'IMAGE_TOO_LARGE');
  }
  const extension = extensionFor(buffer);
  if (!['jpg', 'png'].includes(extension)
    || (contentType && contentTypeFor(`image.${extension}`) !== contentType)) {
    throw new HttpError(400, '公开副本仅支持 JPEG 或 PNG', 'INVALID_PUBLIC_IMAGE_CONTENT');
  }
  const digest = crypto.createHash('sha256').update(buffer).digest('hex');
  const key = `${prefix}${digest}.${extension === 'jpg' ? 'jpg' : 'png'}`;
  const driver = configuredDriver();
  let created = true;

  if (driver === 'local') {
    const target = localPath(key);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(target, buffer, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await fs.readFile(target);
      if (!existing.equals(buffer)) {
        throw new HttpError(409, '公开图片内容发生冲突，请重新生成', 'PUBLIC_IMAGE_CONFLICT');
      }
      created = false;
    }
  } else {
    try {
      await withOssFailover((client) => client.put(key, buffer, {
        mime: contentTypeFor(key),
        headers: {
          // 永不设置 public-read；读取仍由受控公开路由逐次校验案例状态。
          'x-oss-object-acl': 'private',
          'Cache-Control': 'private, no-store',
          'x-oss-forbid-overwrite': 'true'
        }
      }));
    } catch (error) {
      // 相同内容指纹的并发/重复上传可安全复用；其他 OSS 错误不得伪装成功。
      if (error.status === 409 || error.code === 'FileAlreadyExists') {
        created = false;
      } else {
        console.error('[storage] public case image upload failed', error.code || 'UNKNOWN');
        throw new HttpError(502, '公开图片保存失败，请稍后重试', 'OSS_UPLOAD_FAILED');
      }
    }
  }

  return {
    key,
    url: STORAGE_SCHEME + key,
    contentType: contentTypeFor(key),
    size: buffer.length,
    digest,
    driver,
    created
  };
}

async function readPublicCaseImage(key, context = {}) {
  const normalized = normalizePublicCaseKey(key, context);
  // 不返回 OSS 302：带签名的最终 URL 在 TTL 内无法因撤回立即失效。
  const image = await readImageBuffer(normalized, { ...context, redirect: false });
  return { ...image, key: normalized, cacheControl: 'no-store, max-age=0' };
}

function filesBaseUrl() {
  const explicit = String(config.storage.publicBaseUrl || '').replace(/\/+$/, '');
  if (explicit) {
    if (/\/files$/.test(explicit)) return explicit;
    if (/\/api\/v1$/.test(explicit)) return `${explicit}/files`;
    return `${explicit}/api/v1/files`;
  }
  if (config.publicBaseUrl) {
    return `${config.publicBaseUrl}/api/v1/files`;
  }
  return `http://127.0.0.1:${config.port}/api/v1/files`;
}

function signCertificationUrl(storeId, kind, imageKey = '') {
  assertStoreId(storeId);
  if (!['license', 'idFront', 'idBack'].includes(kind)) {
    throw new HttpError(400, '证件类型不正确', 'INVALID_CERTIFICATE_KIND');
  }
  // 时间对齐到 TTL 窗口，同一窗口内重复打开页面得到同一个 URL，浏览器/微信 WebView 才能命中缓存。
  const ttl = Math.max(300, Number(config.storage.signedUrlTtlSeconds) || 7200);
  const expires = (Math.floor(Date.now() / 1000 / ttl) + 1) * ttl;
  const signature = signLocalKey(`certification:${storeId}:${kind}`, expires);
  // 换图后 key 变化，v 随之变化，避免命中旧图缓存。
  const version = crypto.createHash('sha1').update(String(imageKey || '')).digest('hex').slice(0, 8);
  return `${filesBaseUrl()}/certification/${encodeURIComponent(storeId)}/${kind}?expires=${expires}&signature=${signature}&v=${version}`;
}

function verifyCertificationSignature(storeId, kind, expires, signature) {
  if (!['license', 'idFront', 'idBack'].includes(kind) || !SAFE_STORE.test(String(storeId || ''))) return false;
  if (!/^\d+$/.test(String(expires || '')) || Number(expires) < Math.floor(Date.now() / 1000)) return false;
  const expected = signLocalKey(`certification:${storeId}:${kind}`, Number(expires));
  const actual = Buffer.from(String(signature || ''));
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}

// 证件预览图只用于页面回显（约 150px 高），按 1080 宽转 JPEG 后传输量约为原图 1/20。
const CERT_PREVIEW_PROCESS = 'image/resize,w_1080/format,jpg/quality,q_80';
const CERT_PREVIEW_CACHE = 'private, max-age=3600';
// 普通业务图（接车/施工/交车照片）同样按 1080 宽预览，原图只给 AI 识别用。
const IMAGE_PREVIEW_PROCESS = 'image/resize,w_1080/format,jpg/quality,q_80';
const IMAGE_PREVIEW_CACHE = 'private, max-age=3600';
// AI 识别入参：1600 宽 JPEG，base64 体积约为原图 1/10，识别质量无损。
const AI_INPUT_PROCESS = 'image/resize,w_1600/format,jpg/quality,q_85';

async function readCertificationImage(storeId, kind, expires, signature, options = {}) {
  if (!verifyCertificationSignature(storeId, kind, expires, signature)) {
    throw new HttpError(403, '证件访问地址已失效', 'IMAGE_URL_EXPIRED');
  }
  const prisma = require('../lib/prisma');
  const certification = await prisma.storeCertification.findUnique({ where: { storeId } });
  const columns = { license: 'licenseKey', idFront: 'idFrontKey', idBack: 'idBackKey' };
  const key = certification && certification[columns[kind]];
  if (!key) throw new HttpError(404, '证件图片不存在', 'IMAGE_NOT_FOUND');
  const image = await readImageBuffer(key, options.preview ? { process: CERT_PREVIEW_PROCESS } : {});
  return options.preview ? { ...image, cacheControl: CERT_PREVIEW_CACHE } : image;
}

function isCertificationKey(key) {
  const normalized = normalizeKey(key);
  return normalized.split('/').includes('certification');
}

function assertNonCertificationKey(key) {
  if (isCertificationKey(key)) {
    throw new HttpError(404, '图片不存在', 'IMAGE_NOT_FOUND');
  }
}

function signDownloadUrl(key, storeId) {
  const normalized = normalizeKey(key);
  assertNonCertificationKey(normalized);
  const ownerPrefixes = [
    `${config.storage.oss.prefix.replace(/^\/+|\/+$/g, '')}/${storeId}/`,
    `merchant-photos/${storeId}/`
  ].filter(Boolean);
  if (storeId && !ownerPrefixes.some((prefix) => normalized.startsWith(prefix))) {
    throw new HttpError(404, '图片不存在', 'IMAGE_NOT_FOUND');
  }

  // 时间对齐到 TTL 窗口：同一窗口内同一张图 URL 不变，微信 WebView 才能命中缓存。
  const ttl = Math.max(300, Number(config.storage.signedUrlTtlSeconds) || 7200);
  const expires = (Math.floor(Date.now() / 1000 / ttl) + 1) * ttl;
  const signature = signLocalKey(normalized, expires);
  const version = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 8);
  return `${filesBaseUrl()}/image?key=${encodeURIComponent(normalized)}&expires=${expires}&signature=${signature}&v=${version}`;
}

function signLocalKey(key, expires) {
  const secret = config.jwtSecret || 'zhejian-local-development-image-secret';
  return crypto.createHmac('sha256', secret).update(`${key}:${expires}`).digest('hex');
}

function verifySignedUrl(key, expires, signature, scope = '') {
  if (!/^\d+$/.test(String(expires || '')) || Number(expires) < Math.floor(Date.now() / 1000)) return false;
  const expected = signLocalKey(`${scope ? `${scope}:` : ''}${key}`, Number(expires));
  const actual = Buffer.from(String(signature || ''));
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}

// 商家案例预览签名与普通存储 URL 隔离；令牌只授权指定图片和案例版本。
function signCasePreviewToken({ caseId, imageId, storeId, contentVersion, expires }) {
  const exp = Number(expires);
  const payload = `${caseId}:${imageId}:${storeId}:${contentVersion}`;
  return crypto.createHmac('sha256', config.jwtSecret || 'zhejian-local-development-image-secret')
    .update(`case-preview:${payload}:${exp}`).digest('hex');
}

function verifyCasePreviewToken({ caseId, imageId, storeId, contentVersion, expires, signature }) {
  if (!/^\d+$/.test(String(expires || '')) || Number(expires) < Math.floor(Date.now() / 1000)) return false;
  const expected = signCasePreviewToken({ caseId, imageId, storeId, contentVersion, expires: Number(expires) });
  const actual = Buffer.from(String(signature || ''));
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}

async function readImageBuffer(key, options = {}) {
  const normalized = normalizeKey(key);
  if (configuredDriver() === 'oss') {
    if (config.storage.oss.readMode === 'redirect' && !options.process && options.redirect !== false) {
      const client = await getOssClient();
      return {
        redirect: client.signatureUrl(normalized, {
          expires: config.storage.signedUrlTtlSeconds,
          method: 'GET'
        })
      };
    }
    try {
      const result = await withOssFailover((client) => client.get(
        normalized,
        options.process ? { process: options.process } : undefined
      ));
      return {
        buffer: Buffer.isBuffer(result.content) ? result.content : Buffer.from(result.content),
        // OSS 图片处理转了格式（format,jpg）时，响应类型必须跟着变，不能沿用 key 的扩展名。
        contentType: /format,jpg/i.test(String(options.process || ''))
          ? 'image/jpeg'
          : contentTypeFor(normalized)
      };
    } catch (error) {
      if (error.code === 'NoSuchKey' || error.status === 404) {
        throw new HttpError(404, '图片不存在', 'IMAGE_NOT_FOUND');
      }
      console.error('[storage] OSS read failed', error.code || 'UNKNOWN');
      throw new HttpError(502, '图片读取失败', 'OSS_READ_FAILED');
    }
  }

  let buffer;
  try {
    buffer = await fs.readFile(localPath(normalized));
  } catch (error) {
    if (error.code === 'ENOENT') throw new HttpError(404, '图片不存在', 'IMAGE_NOT_FOUND');
    throw error;
  }
  return { buffer, contentType: contentTypeFor(normalized) };
}

async function readImage(key, expires, signature, options = {}) {
  const normalized = normalizeKey(key);
  assertNonCertificationKey(normalized);
  if (!verifySignedUrl(normalized, expires, signature)) {
    throw new HttpError(403, '图片访问地址已失效', 'IMAGE_URL_EXPIRED');
  }
  const image = await readImageBuffer(
    normalized,
    options.preview ? { process: IMAGE_PREVIEW_PROCESS } : {}
  );
  return options.preview ? { ...image, cacheControl: IMAGE_PREVIEW_CACHE } : image;
}

function isExternalDisplayUrl(url) {
  const value = String(url || '');
  return /^https?:\/\//i.test(value) || value.startsWith('mock://') || value.startsWith('test-image://');
}

function displayUrl(url, storeId) {
  if (isManagedKey(url)) {
    try {
      return signDownloadUrl(keyFromUrl(url), storeId);
    } catch (error) {
      console.warn('[storage] display URL unavailable', error.code || 'UNKNOWN');
      return '';
    }
  }
  return url;
}

module.exports = {
  STORAGE_SCHEME,
  __testing: {
    resetCredentials() {
      credential = null;
      cachedCreds = null;
      ossClient = null;
      publicEndpointSticky = false;
      credentialFactory = (options) => new Credential(options);
    },
    setCredentialFactory(factory) {
      credentialFactory = factory;
    },
    expireCachedCredentials() {
      if (cachedCreds) cachedCreds.expiresAt = Date.now() + 60000;
    }
  },
  validateConfiguration,
  saveImage,
  deleteImage,
  deleteUnreferencedImage,
  PUBLIC_CASE_PREFIX,
  publicCasePrefix,
  normalizePublicCaseKey,
  savePublicCaseImage,
  readPublicCaseImage,
  readPublicImage: readPublicCaseImage,
  AI_INPUT_PROCESS,
  signDownloadUrl,
  signCasePreviewToken,
  verifyCasePreviewToken,
  isCertificationKey,
  assertNonCertificationKey,
  signCertificationUrl,
  verifyCertificationSignature,
  readCertificationImage,
  readImage,
  readImageBuffer,
  readLocalImage: readImage,
  displayUrl,
  isManagedKey,
  keyFromUrl,
  verifyLocalSignature: verifySignedUrl,
  verifySignedUrl,
  contentTypeFor,
  resolveOssCredentials,
  activeEndpointHost
};
