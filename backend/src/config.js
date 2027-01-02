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

const vehicleDetectionReviewDefaults = (() => {
  const explicitModel = envStr('VEHICLE_DETECTION_REVIEW_MODEL');
  const explicitBase = envStr('VEHICLE_DETECTION_REVIEW_BASE_URL');
  const explicitKey = envStr('VEHICLE_DETECTION_REVIEW_API_KEY');
  const primaryBase = (envStr('VEHICLE_DETECTION_AI_BASE_URL') || envStr('PRECHECK_AI_BASE_URL') || envStr('WORK_AI_BASE_URL')
    || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, '');
  const primaryKey = envStr('VEHICLE_DETECTION_AI_API_KEY') || envStr('PRECHECK_AI_API_KEY') || envStr('DASHSCOPE_API_KEY');
  if (explicitBase || explicitKey) {
    return {
      enabledDefault: Boolean(explicitKey || primaryKey),
      baseUrl: (explicitBase || primaryBase).replace(/\/$/, ''),
      apiKey: explicitKey || primaryKey,
      model: explicitModel
    };
  }
  if (explicitModel) {
    return { enabledDefault: true, baseUrl: primaryBase, apiKey: primaryKey, model: explicitModel };
  }
  const arkKey = envStr('ARK_API_KEY');
  if (arkKey) {
    return {
      enabledDefault: true,
      baseUrl: envStr('ARK_BASE_URL', 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, ''),
      apiKey: arkKey,
      model: envStr('ARK_MODEL', 'doubao-seed-1-6-flash-250828')
    };
  }
  const hunyuanKey = envStr('HUNYUAN_API_KEY') || envStr('TENCENT_HUNYUAN_API_KEY');
  if (hunyuanKey) {
    return {
      enabledDefault: true,
      baseUrl: envStr('HUNYUAN_BASE_URL', 'https://api.hunyuan.cloud.tencent.com/v1').replace(/\/$/, ''),
      apiKey: hunyuanKey,
      model: envStr('HUNYUAN_MODEL', 'hunyuan-turbo')
    };
  }
  // 没有可区分的复核模型时保持 model 为空，由服务显式标 skipped，不拿主模型跑两遍。
  return { enabledDefault: false, baseUrl: primaryBase, apiKey: primaryKey, model: '' };
})();

// 车辆检测 AI 容灾兜底：生成段三级（主→同平台备模型→跨平台 DashScope），复核段跨平台备模型后再降级本地护栏。
const vehicleDetectionFallbackDefaults = (() => {
  const primaryBase = (envStr('VEHICLE_DETECTION_AI_BASE_URL') || envStr('PRECHECK_AI_BASE_URL') || envStr('WORK_AI_BASE_URL')
    || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, '');
  const primaryKey = envStr('VEHICLE_DETECTION_AI_API_KEY') || envStr('PRECHECK_AI_API_KEY') || envStr('WORK_AI_API_KEY') || envStr('DASHSCOPE_API_KEY');
  const dashBase = (envStr('PRECHECK_AI_BASE_URL') || envStr('WORK_AI_BASE_URL')
    || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, '');
  const dashKey = envStr('PRECHECK_AI_API_KEY') || envStr('WORK_AI_API_KEY') || envStr('DASHSCOPE_API_KEY');
  return {
    gen: [
      // 备1：同主通道换模型，应对单模型故障（默认方舟 economy flash）
      {
        enabled: envBool('VEHICLE_DETECTION_FALLBACK_ENABLED', true),
        baseUrl: primaryBase, apiKey: primaryKey,
        model: envStr('VEHICLE_DETECTION_FALLBACK_MODEL', 'deepseek-v4-1-flash-economy-261214'),
        timeoutMs: envNumber('VEHICLE_DETECTION_FALLBACK_TIMEOUT_MS', 25000),
        maxTokens: envNumber('VEHICLE_DETECTION_FALLBACK_MAX_TOKENS', 3600)
      },
      // 备2：跨平台 DashScope，应对方舟整体故障（默认 qwen-plus，原主模型质量稳）
      {
        enabled: envBool('VEHICLE_DETECTION_FALLBACK2_ENABLED', Boolean(dashKey)),
        baseUrl: dashBase, apiKey: dashKey,
        model: envStr('VEHICLE_DETECTION_FALLBACK2_MODEL', 'qwen-plus'),
        timeoutMs: envNumber('VEHICLE_DETECTION_FALLBACK2_TIMEOUT_MS', 70000),
        maxTokens: envNumber('VEHICLE_DETECTION_FALLBACK2_MAX_TOKENS', 3600)
      }
    ],
    review: [
      // 复核备：跨平台 DashScope qwen-max（须与生成模型不同才复核），再失败由服务降级本地护栏
      {
        enabled: envBool('VEHICLE_DETECTION_REVIEW_FALLBACK_ENABLED', Boolean(dashKey)),
        baseUrl: dashBase, apiKey: dashKey,
        model: envStr('VEHICLE_DETECTION_REVIEW_FALLBACK_MODEL', 'qwen-max'),
        timeoutMs: envNumber('VEHICLE_DETECTION_REVIEW_FALLBACK_TIMEOUT_MS', 30000),
        maxTokens: envNumber('VEHICLE_DETECTION_REVIEW_FALLBACK_MAX_TOKENS', 1800)
      }
    ]
  };
})();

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
    model: envStr('OCR_VISION_MODEL') || envStr('INSP_VISION_MODEL') || envStr('GEO_VISION_MODEL', 'qwen3-vl-plus'),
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
    timeoutMs: envNumber('ASSISTANT_VISION_TIMEOUT_MS', 90000),
    // 每个门店每个自然月的 AI 助手对话轮数上限（店员发一条消息算一轮）。
    monthlyTurnLimit: Math.max(1, Math.floor(envNumber('ASSISTANT_MONTHLY_TURN_LIMIT', 500)))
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
        || envStr('GEO_VISION_MODEL') || envStr('OCR_VISION_MODEL', 'qwen3-vl-plus'),
      timeoutMs: envNumber('CASE_REVIEW_VISION_TIMEOUT_MS',
        envNumber('INSP_VISION_TIMEOUT_MS', envNumber('GEO_VISION_TIMEOUT_MS',
          envNumber('OCR_VISION_TIMEOUT_MS', 90000))))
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
  vehicleDetectionAi: {
    // 车辆检测实时主生成：只收车辆事实文字，不收车主隐私原图。
    enabled: envBool('VEHICLE_DETECTION_AI_ENABLED', Boolean(envStr('VEHICLE_DETECTION_AI_API_KEY') || envStr('PRECHECK_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'))),
    baseUrl: (envStr('VEHICLE_DETECTION_AI_BASE_URL') || envStr('PRECHECK_AI_BASE_URL') || envStr('WORK_AI_BASE_URL')
      || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
    apiKey: envStr('VEHICLE_DETECTION_AI_API_KEY') || envStr('PRECHECK_AI_API_KEY') || envStr('WORK_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('VEHICLE_DETECTION_AI_MODEL') || envStr('PRECHECK_AI_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('VEHICLE_DETECTION_AI_TIMEOUT_MS', 90000),
    maxTokens: envNumber('VEHICLE_DETECTION_AI_MAX_TOKENS', 3600)
  },
  vehicleDetectionReviewAi: {
    // 交叉复核模型：优先显式配置，其次用已配 ARK 或混元不同模型；无不同模型时 model 为空并显式降级。
    enabled: envBool('VEHICLE_DETECTION_REVIEW_AI_ENABLED', vehicleDetectionReviewDefaults.enabledDefault),
    baseUrl: vehicleDetectionReviewDefaults.baseUrl,
    apiKey: vehicleDetectionReviewDefaults.apiKey,
    model: vehicleDetectionReviewDefaults.model,
    timeoutMs: envNumber('VEHICLE_DETECTION_REVIEW_TIMEOUT_MS', 45000),
    maxTokens: envNumber('VEHICLE_DETECTION_REVIEW_MAX_TOKENS', 1200)
  },
  // 容灾兜底通道（按序尝试，任一成功即用）；env 可逐级开关/换模型/调超时。
  vehicleDetectionFallbacks: vehicleDetectionFallbackDefaults.gen,
  vehicleDetectionReviewFallbacks: vehicleDetectionFallbackDefaults.review,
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
    // 与其余通道同一套回落：没单独配报价密钥时用施工/通义千问的凭据，否则预发拿不到报价草稿。
    baseUrl: (envStr('QUOTE_AI_BASE_URL') || envStr('WORK_AI_BASE_URL')
      || envStr('PHOTO_CAPTION_BASE_URL')
      || (envStr('DASHSCOPE_API_KEY') ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '')).replace(/\/$/, ''),
    apiKey: envStr('QUOTE_AI_API_KEY') || envStr('WORK_AI_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    model: envStr('QUOTE_AI_MODEL') || envStr('WORK_AI_MODEL') || envStr('PHOTO_CAPTION_MODEL', 'qwen-plus'),
    timeoutMs: envNumber('QUOTE_AI_TIMEOUT_MS', 12000)
  },
  // 微信支付 APIv3 商户配置：用于网页/电脑端 Native 扫码下单；小程序内订阅属于虚拟商品，不得使用普通微信支付。
  wechatPay: {
    mchId: envStr('WXPAY_MCH_ID'),
    serialNo: envStr('WXPAY_MCH_SERIAL_NO'),
    apiV3Key: envStr('WXPAY_API_V3_KEY'),
    privateKey: envStr('WXPAY_PRIVATE_KEY').replace(/\\n/g, '\n'),
    privateKeyPath: envStr('WXPAY_PRIVATE_KEY_PATH'),
    platformPublicKey: envStr('WXPAY_PLATFORM_PUBLIC_KEY').replace(/\\n/g, '\n'),
    platformPublicKeyPath: envStr('WXPAY_PLATFORM_PUBLIC_KEY_PATH'),
    platformSerialNo: envStr('WXPAY_PLATFORM_SERIAL_NO'),
    notifyUrl: envStr('WXPAY_NOTIFY_URL')
      || (envStr('PUBLIC_BASE_URL') ? `${envStr('PUBLIC_BASE_URL').replace(/\/$/, '')}/api/v1/public/wxpay/notify` : ''),
    description: envStr('WXPAY_DESCRIPTION', '辙见门店订阅'),
    apiBase: envStr('WXPAY_API_BASE', 'https://api.mch.weixin.qq.com').replace(/\/$/, ''),
    timeoutMs: envNumber('WXPAY_TIMEOUT_MS', 10000)
  },
  // 极简案例文案小程序在线收费：微信小程序虚拟支付 2.0（wx.requestVirtualPayment）。
  // 沙箱/现网 AppKey 与商品 ID 在小程序后台「虚拟支付 -> 基础配置 / 道具管理」配置后填入 env。
  mvpPay: {
    mock: envBool('MVP_PAY_MOCK', false),
    notifyToken: envStr('WX_VIRTUAL_PAY_NOTIFY_TOKEN'),
    encodingAESKey: envStr('WX_VIRTUAL_PAY_ENCODING_AES_KEY'),
    virtual: {
      offerId: envStr('WX_VIRTUAL_PAY_OFFER_ID'),
      appKey: envStr('WX_VIRTUAL_PAY_APP_KEY'),
      sandboxAppKey: envStr('WX_VIRTUAL_PAY_SANDBOX_APP_KEY'),
      env: envStr('WX_VIRTUAL_PAY_ENV', '0') === '1' ? 1 : 0,
      productIds: {
        case20: envStr('WX_VIRTUAL_PAY_PRODUCT_CASE20'),
        case50: envStr('WX_VIRTUAL_PAY_PRODUCT_CASE50'),
        visibility: envStr('WX_VIRTUAL_PAY_PRODUCT_VISIBILITY')
      }
    }
  },
  subscription: {
    // 在线开通总开关：默认关闭。关闭时小程序全端不展示任何购买入口。
    onlinePayEnabled: envBool('SUBSCRIPTION_ONLINE_PAY_ENABLED', false),
    // 在线收款通道：目前尚未接入小程序虚拟支付，保持空串；接入后置为 'virtual'（iOS 由平台路由到 Apple IAP）。
    paymentChannel: ''
  },
  ops: {
    adminPassword: envStr('OPS_ADMIN_PASSWORD')
  },
  aiVisibility: {
    // AI 可见度采样：DashScope 兼容模式覆盖通义千问/DeepSeek/Kimi；方舟走 Responses API 的 web_search 覆盖豆包。
    enabled: envBool('AI_VISIBILITY_ENABLED', Boolean(envStr('DASHSCOPE_API_KEY') || envStr('ARK_API_KEY'))),
    baseUrl: envStr('AI_VISIBILITY_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, ''),
    apiKey: envStr('AI_VISIBILITY_API_KEY') || envStr('DASHSCOPE_API_KEY'),
    questionModel: envStr('AI_VISIBILITY_QUESTION_MODEL', 'qwen3.7-flash'),
    timeoutMs: envNumber('AI_VISIBILITY_TIMEOUT_MS', 60000),
    questionTimeoutMs: envNumber('AI_VISIBILITY_QUESTION_TIMEOUT_MS', 45000),
    concurrency: Math.max(1, Math.floor(envNumber('AI_VISIBILITY_CONCURRENCY', 4))),
    maxQuestions: 20,
    defaultQuestions: 10,
    ark: {
      baseUrl: envStr('ARK_BASE_URL', 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, ''),
      apiKey: envStr('ARK_API_KEY')
    },
    platforms: [
      { key: 'qwen', name: '通义千问', model: envStr('AI_VISIBILITY_QWEN_MODEL', 'qwen3.7-flash'), provider: 'dashscope' },
      { key: 'deepseek', name: 'DeepSeek', model: envStr('AI_VISIBILITY_DEEPSEEK_MODEL', 'deepseek-v4.1-flash'), provider: 'dashscope' },
      { key: 'kimi', name: 'Kimi', model: envStr('AI_VISIBILITY_KIMI_MODEL', 'kimi-k3'), provider: 'dashscope' },
      { key: 'doubao', name: '豆包', model: envStr('AI_VISIBILITY_DOUBAO_MODEL', 'doubao-seed-2-1-lite-260915'), provider: 'ark' }
    ]
  },
  reminderDigest: {
    // 每日售后提醒汇总（微信订阅消息）：小程序后台「订阅消息」里的「增项待确认通知」模板（维修保养 / 待办提醒场景，模板编号 77931），
    // 字段固定为 car_number1（车牌号）、thing2（维修项目）、thing4（备注）。留空则只保留小程序内提醒，不发微信通知。
    templateId: envStr('WX_REMINDER_TEMPLATE_ID'),
    page: envStr('WX_REMINDER_PAGE', 'pages/recipients/index'),
    miniprogramState: envStr('WX_REMINDER_MINIPROGRAM_STATE', 'formal'),
    apiBase: envStr('WX_API_BASE', 'https://api.weixin.qq.com').replace(/\/$/, ''),
    timeoutMs: envNumber('WX_REMINDER_TIMEOUT_MS', 8000)
  }
};

if (config.nodeEnv === 'production' && config.authMode === 'mock') {
  throw new Error('生产环境禁止 AUTH_MODE=mock');
}

if (config.authMode === 'jwt' && config.jwtSecret.length < 32) {
  throw new Error('AUTH_MODE=jwt 时 JWT_SECRET 至少需要 32 个字符');
}

module.exports = config;
