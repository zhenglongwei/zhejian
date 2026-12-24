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

function envOptionalBool(name) {
  if (process.env[name] == null || process.env[name] === '') return null;
  return envBool(name, false);
}

function envUnitNumber(name, fallback) {
  if (process.env[name] == null || process.env[name] === '') return fallback;
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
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
  assistant: {
    // 悬浮 AI 助手：一次调用综合多张照片与文字，输出结构化草稿；未单独配置时复用车辆视觉通道。
    enabled: envBool(
      'ASSISTANT_VISION_ENABLED',
      Boolean(envStr('ASSISTANT_VISION_API_KEY') || envStr('OCR_VISION_API_KEY') || envStr('INSP_VISION_API_KEY')
        || envStr('GEO_VISION_API_KEY') || envStr('DASHSCOPE_API_KEY'))
    ),
    baseUrl: (envStr('ASSISTANT_VISION_BASE_URL')
      || envStr('OCR_VISION_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1')).replace(/\/$/, ''),
    apiKey: envStr('ASSISTANT_VISION_API_KEY') || envStr('OCR_VISION_API_KEY')
      || envStr('INSP_VISION_API_KEY') || envStr('GEO_VISION_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('ASSISTANT_VISION_MODEL') || envStr('OCR_VISION_MODEL')
      || envStr('INSP_VISION_MODEL') || envStr('GEO_VISION_MODEL', 'qwen-vl-plus'),
    timeoutMs: envNumber('ASSISTANT_VISION_TIMEOUT_MS', 90000)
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
  caseReview: {
    // 文本硬规则与模型提示词版本独立记录；变更规则时应递增版本。
    ruleVersion: envStr('CASE_REVIEW_RULE_VERSION', 'case-text-rules-v1'),
    confidenceThreshold: envUnitNumber('CASE_REVIEW_CONFIDENCE_THRESHOLD', 0.7),
    maxSemanticChars: envNumber('CASE_REVIEW_MAX_SEMANTIC_CHARS', 30000),
    vision: {
      // 专用开关优先；未设置时尊重旧视觉通道的显式关闭，再按可用凭据推断。
      enabled: envOptionalBool('CASE_REVIEW_VISION_ENABLED')
        ?? (envStr('CASE_REVIEW_VISION_API_KEY') ? true
          : envOptionalBool('INSP_VISION_ENABLED')
            ?? envOptionalBool('GEO_VISION_ENABLED')
            ?? envOptionalBool('OCR_VISION_FALLBACK_ENABLED')
            ?? Boolean(envStr('INSP_VISION_API_KEY') || envStr('GEO_VISION_API_KEY')
              || envStr('OCR_VISION_API_KEY') || envStr('DASHSCOPE_API_KEY'))),
      baseUrl: (envStr('CASE_REVIEW_VISION_BASE_URL') || envStr('INSP_VISION_BASE_URL')
        || envStr('GEO_VISION_BASE_URL') || envStr('OCR_VISION_BASE_URL')
        || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
      apiKey: envStr('CASE_REVIEW_VISION_API_KEY') || envStr('INSP_VISION_API_KEY')
        || envStr('GEO_VISION_API_KEY') || envStr('OCR_VISION_API_KEY') || envStr('DASHSCOPE_API_KEY'),
      model: envStr('CASE_REVIEW_VISION_MODEL') || envStr('INSP_VISION_MODEL')
        || envStr('GEO_VISION_MODEL') || envStr('OCR_VISION_MODEL', 'qwen-vl-plus'),
      timeoutMs: envNumber('CASE_REVIEW_VISION_TIMEOUT_MS',
        envNumber('INSP_VISION_TIMEOUT_MS', envNumber('GEO_VISION_TIMEOUT_MS',
          envNumber('OCR_VISION_TIMEOUT_MS', 45000))))
    },
    semantic: {
      enabled: envOptionalBool('CASE_REVIEW_SEMANTIC_ENABLED')
        ?? Boolean(envStr('CASE_REVIEW_SEMANTIC_API_KEY') || envStr('WORK_AI_API_KEY')
          || envStr('QUOTE_AI_API_KEY') || envStr('DASHSCOPE_API_KEY')),
      baseUrl: (envStr('CASE_REVIEW_SEMANTIC_BASE_URL') || envStr('WORK_AI_BASE_URL')
        || envStr('QUOTE_AI_BASE_URL') || envStr('PHOTO_CAPTION_BASE_URL')
        || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
      apiKey: envStr('CASE_REVIEW_SEMANTIC_API_KEY') || envStr('WORK_AI_API_KEY')
        || envStr('QUOTE_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'),
      model: envStr('CASE_REVIEW_SEMANTIC_MODEL') || envStr('WORK_AI_MODEL')
        || envStr('QUOTE_AI_MODEL', 'qwen-plus'),
      timeoutMs: envNumber('CASE_REVIEW_SEMANTIC_TIMEOUT_MS', 60000)
    }
  },
  workAi: {
    // 仅整理店员填写的文字和已有检测事实，不发送施工照片；可安全复用预检文本模型配置。
    enabled: envBool('WORK_AI_ENABLED', Boolean(envStr('WORK_AI_API_KEY') || envStr('QUOTE_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'))),
    baseUrl: (envStr('WORK_AI_BASE_URL') || envStr('QUOTE_AI_BASE_URL') || envStr('PHOTO_CAPTION_BASE_URL')
      || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
    apiKey: envStr('WORK_AI_API_KEY') || envStr('QUOTE_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('WORK_AI_MODEL') || envStr('QUOTE_AI_MODEL') || envStr('PHOTO_CAPTION_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('WORK_AI_TIMEOUT_MS', 30000)
  },
  precheckAi: {
    // 只读接车诉求与车辆信息做清单编排，不发送照片；未单独配置时复用门店文本模型。
    enabled: envBool('PRECHECK_AI_ENABLED', Boolean(envStr('PRECHECK_AI_API_KEY') || envStr('WORK_AI_API_KEY')
      || envStr('QUOTE_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'))),
    baseUrl: (envStr('PRECHECK_AI_BASE_URL') || envStr('WORK_AI_BASE_URL') || envStr('QUOTE_AI_BASE_URL')
      || envStr('PHOTO_CAPTION_BASE_URL')
      || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
    apiKey: envStr('PRECHECK_AI_API_KEY') || envStr('WORK_AI_API_KEY') || envStr('QUOTE_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('PRECHECK_AI_MODEL') || envStr('WORK_AI_MODEL') || envStr('QUOTE_AI_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('PRECHECK_AI_TIMEOUT_MS', 30000)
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
  ownerQa: {
    // 车主问答只发送本单结构化事实与车主问题，不发送照片；未单独配置时复用门店文本模型。
    baseUrl: (envStr('OWNER_QA_BASE_URL') || envStr('WORK_AI_BASE_URL') || envStr('QUOTE_AI_BASE_URL')
      || envStr('REPORT_AI_BASE_URL') || envStr('PHOTO_CAPTION_BASE_URL')
      || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
    apiKey: envStr('OWNER_QA_API_KEY') || envStr('WORK_AI_API_KEY') || envStr('QUOTE_AI_API_KEY')
      || envStr('REPORT_AI_API_KEY') || envStr('PHOTO_CAPTION_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('OWNER_QA_MODEL') || envStr('WORK_AI_MODEL') || envStr('QUOTE_AI_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('OWNER_QA_TIMEOUT_MS', 30000)
  },
  alertAi: {
    // 只比对项目名称与检测发现是否对得上，不发送照片；未单独配置时复用门店文本模型。
    enabled: envBool('ALERT_AI_ENABLED', Boolean(envStr('ALERT_AI_API_KEY') || envStr('QUOTE_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'))),
    baseUrl: (envStr('ALERT_AI_BASE_URL') || envStr('QUOTE_AI_BASE_URL') || envStr('PHOTO_CAPTION_BASE_URL')
      || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
    apiKey: envStr('ALERT_AI_API_KEY') || envStr('QUOTE_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('ALERT_AI_MODEL') || envStr('QUOTE_AI_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('ALERT_AI_TIMEOUT_MS', 12000)
  },
  aliyunVin: {
    appCode: envStr('ALIYUN_VIN_APPCODE'),
    host: envStr('ALIYUN_VIN_HOST', 'https://sxvinv2.market.alicloudapi.com'),
    path: envStr('ALIYUN_VIN_PATH', '/vin/query/v2'),
    timeoutMs: envNumber('ALIYUN_VIN_TIMEOUT_MS', 12000)
  },
  quoteAi: {
    // 与其余通道同一套回落：没单独配报价密钥时用施工/通义千问的凭据，否则预发拿不到报价草稿。
    baseUrl: (envStr('QUOTE_AI_BASE_URL') || envStr('WORK_AI_BASE_URL')
      || envStr('PHOTO_CAPTION_BASE_URL')
      || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
    apiKey: envStr('QUOTE_AI_API_KEY') || envStr('WORK_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('QUOTE_AI_MODEL') || envStr('WORK_AI_MODEL') || envStr('PHOTO_CAPTION_MODEL', 'qwen-plus'),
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
