const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

function envStr(name, fallback = '') {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = String(raw).trim();
  const wrapped = value.match(/^[`'"]([\s\S]*)[`'"]$/);
  return wrapped ? wrapped[1].trim() : value;
}

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function envBool(name, fallback = false) {
  if (process.env[name] == null || process.env[name] === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(process.env[name]).toLowerCase());
}

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 3000),
  host: envStr('HOST', '127.0.0.1'),
  authMode: process.env.AUTH_MODE || 'mock',
  jwtSecret: process.env.JWT_SECRET || '',
  publicBaseUrl: envStr('PUBLIC_BASE_URL').replace(/\/$/, ''),
  mockStoreId: process.env.MOCK_STORE_ID || 's_001',
  mockEmployeeId: process.env.MOCK_EMPLOYEE_ID || 'u_001',
  merchantBindCode: envStr('MERCHANT_BIND_CODE'),
  wechat: {
    appId: envStr('WECHAT_APP_ID'),
    appSecret: envStr('WECHAT_APP_SECRET'),
    timeoutMs: envNumber('WECHAT_TIMEOUT_MS', 10000)
  },
  corsOrigin: process.env.CORS_ORIGIN || '*',
  aliyun: {
    region: envStr('ALIYUN_REGION', 'cn-shanghai'),
    ocrApiEndpoint: envStr('ALIYUN_OCR_API_ENDPOINT'),
    ocrApiRegion: envStr('ALIYUN_OCR_API_REGION', 'cn-hangzhou'),
    viapiOcrEndpoint: envStr('ALIYUN_VIAPI_OCR_ENDPOINT'),
    ocrTimeoutMs: envNumber('ALIYUN_OCR_TIMEOUT_MS', 8000),
    accessKeyId: envStr('ALIBABA_CLOUD_ACCESS_KEY_ID') || envStr('ALIYUN_ACCESS_KEY_ID'),
    accessKeySecret: envStr('ALIBABA_CLOUD_ACCESS_KEY_SECRET') || envStr('ALIYUN_ACCESS_KEY_SECRET'),
    securityToken: envStr('ALIBABA_CLOUD_SECURITY_TOKEN') || envStr('ALIYUN_SECURITY_TOKEN'),
    ecsRamRoleName: envStr('ALIBABA_CLOUD_ECS_METADATA_ROLE_NAME')
      || envStr('ALIBABA_CLOUD_ECS_METADATA')
      || envStr('ECS_RAM_ROLE_NAME')
  },
  storage: {
    driver: envStr('STORAGE_DRIVER', process.env.OSS_ENABLED === 'true' ? 'oss' : 'local'),
    localDir: envStr('STORAGE_LOCAL_DIR', path.resolve(__dirname, '../storage')),
    publicBaseUrl: envStr('STORAGE_PUBLIC_BASE_URL'),
    signedUrlTtlSeconds: envNumber('STORAGE_SIGNED_URL_TTL_SECONDS', envNumber('OSS_SIGNED_URL_TTL_SEC', 7200)),
    maxImageBytes: envNumber('STORAGE_MAX_IMAGE_BYTES', 8 * 1024 * 1024),
    oss: {
      region: envStr('ALIYUN_OSS_REGION') || envStr('OSS_REGION') || envStr('ALIYUN_REGION', 'cn-hangzhou'),
      bucket: envStr('ALIYUN_OSS_BUCKET') || envStr('OSS_BUCKET'),
      endpoint: envStr('ALIYUN_OSS_ENDPOINT') || envStr('OSS_ENDPOINT'),
      internalEndpoint: envStr('ALIYUN_OSS_INTERNAL_ENDPOINT') || envStr('OSS_INTERNAL_ENDPOINT'),
      useInternalEndpoint: envBool(
        'OSS_USE_INTERNAL_ENDPOINT',
        (process.env.NODE_ENV || 'development') === 'production'
      ),
      readMode: envStr('STORAGE_OSS_READ_MODE', 'proxy'),
      requestTimeoutMs: envNumber('OSS_REQUEST_TIMEOUT_MS', 30000),
      accessKeyId: envStr('ALIYUN_OSS_ACCESS_KEY_ID') || envStr('ALIBABA_CLOUD_ACCESS_KEY_ID') || envStr('ALIYUN_ACCESS_KEY_ID'),
      accessKeySecret: envStr('ALIYUN_OSS_ACCESS_KEY_SECRET') || envStr('ALIBABA_CLOUD_ACCESS_KEY_SECRET') || envStr('ALIYUN_ACCESS_KEY_SECRET'),
      securityToken: envStr('ALIYUN_OSS_SECURITY_TOKEN') || envStr('ALIBABA_CLOUD_SECURITY_TOKEN') || envStr('ALIYUN_SECURITY_TOKEN'),
      ecsRamRoleName: envStr('ALIYUN_OSS_ECS_ROLE_NAME')
        || envStr('ALIBABA_CLOUD_ECS_METADATA_ROLE_NAME')
        || envStr('ALIBABA_CLOUD_ECS_METADATA')
        || envStr('ECS_RAM_ROLE_NAME'),
      prefix: envStr('ALIYUN_OSS_PREFIX', 'merchant-photos')
    }
  },
  vehicleVision: {
    enabled: envBool(
      'OCR_VISION_FALLBACK_ENABLED',
      Boolean(envStr('OCR_VISION_API_KEY') || envStr('INSP_VISION_API_KEY') || envStr('GEO_VISION_API_KEY') || envStr('DASHSCOPE_API_KEY'))
    ),
    baseUrl: envStr('OCR_VISION_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, ''),
    apiKey: envStr('OCR_VISION_API_KEY') || envStr('INSP_VISION_API_KEY') || envStr('GEO_VISION_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('OCR_VISION_MODEL') || envStr('INSP_VISION_MODEL') || envStr('GEO_VISION_MODEL', 'qwen-vl-plus'),
    timeoutMs: envNumber('OCR_VISION_TIMEOUT_MS', 20000)
  },
  photoCaption: {
    enabled: envBool(
      'PHOTO_CAPTION_ENABLED',
      Boolean(envStr('PHOTO_CAPTION_API_KEY') || envStr('OCR_VISION_API_KEY')
        || envStr('INSP_VISION_API_KEY') || envStr('GEO_VISION_API_KEY') || envStr('DASHSCOPE_API_KEY'))
    ),
    baseUrl: (envStr('PHOTO_CAPTION_BASE_URL')
      || envStr('OCR_VISION_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1')).replace(/\/$/, ''),
    apiKey: envStr('PHOTO_CAPTION_API_KEY') || envStr('OCR_VISION_API_KEY')
      || envStr('INSP_VISION_API_KEY') || envStr('GEO_VISION_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('PHOTO_CAPTION_MODEL') || envStr('OCR_VISION_MODEL')
      || envStr('INSP_VISION_MODEL') || envStr('GEO_VISION_MODEL', 'qwen-vl-plus'),
    timeoutMs: envNumber('PHOTO_CAPTION_TIMEOUT_MS', 45000)
  },
  workAi: {
    enabled: envBool('WORK_AI_ENABLED', Boolean(envStr('WORK_AI_API_KEY') || envStr('QUOTE_AI_API_KEY'))),
    baseUrl: (envStr('WORK_AI_BASE_URL') || envStr('QUOTE_AI_BASE_URL')).replace(/\/$/, ''),
    apiKey: envStr('WORK_AI_API_KEY') || envStr('QUOTE_AI_API_KEY'),
    model: envStr('WORK_AI_MODEL') || envStr('QUOTE_AI_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('WORK_AI_TIMEOUT_MS', 30000)
  },
  workVision: {
    // 施工原图含车主与维修现场信息，禁止默认复用外部通用视觉通道。
    // 只有显式配置内部专用视觉服务后才发送图片；未配置时仅返回本地必缺项。
    enabled: envBool('WORK_VISION_ENABLED', false),
    baseUrl: envStr('WORK_VISION_BASE_URL').replace(/\/$/, ''),
    apiKey: envStr('WORK_VISION_API_KEY'),
    model: envStr('WORK_VISION_MODEL', 'internal-work-vision'),
    timeoutMs: envNumber('WORK_VISION_TIMEOUT_MS', 45000)
  },
  reportAi: {
    baseUrl: (envStr('REPORT_AI_BASE_URL') || envStr('QUOTE_AI_BASE_URL')).replace(/\/$/, ''),
    apiKey: envStr('REPORT_AI_API_KEY') || envStr('QUOTE_AI_API_KEY'),
    model: envStr('REPORT_AI_MODEL') || envStr('QUOTE_AI_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('REPORT_AI_TIMEOUT_MS', 30000)
  },
  aliyunVin: {
    appCode: envStr('ALIYUN_VIN_APPCODE'),
    host: envStr('ALIYUN_VIN_HOST', 'https://sxvinv2.market.alicloudapi.com'),
    path: envStr('ALIYUN_VIN_PATH', '/vin/query/v2'),
    timeoutMs: envNumber('ALIYUN_VIN_TIMEOUT_MS', 12000)
  },
  quoteAi: {
    baseUrl: envStr('QUOTE_AI_BASE_URL').replace(/\/$/, ''),
    apiKey: envStr('QUOTE_AI_API_KEY'),
    model: envStr('QUOTE_AI_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('QUOTE_AI_TIMEOUT_MS', 12000)
  }
};

if (config.nodeEnv === 'production' && config.authMode === 'mock') {
  throw new Error('生产环境禁止 AUTH_MODE=mock');
}

if (config.authMode === 'jwt' && config.jwtSecret.length < 32) {
  throw new Error('AUTH_MODE=jwt 时 JWT_SECRET 至少需要 32 个字符');
}

module.exports = config;
