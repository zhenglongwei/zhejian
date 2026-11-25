const path = require('path')

require('dotenv').config({ path: path.join(__dirname, '../../.env') })

function envBool(name, defaultValue = false) {
  const raw = process.env[name]
  if (raw == null || raw === '') return defaultValue
  return String(raw).trim().toLowerCase() === 'true'
}

function envStr(name, fallback = '') {
  const raw = process.env[name]
  if (raw == null || raw === '') return fallback
  return String(raw).trim()
}

function resolvePublicBaseUrl() {
  if (process.env.PUBLIC_BASE_URL) {
    return String(process.env.PUBLIC_BASE_URL).replace(/\/$/, '')
  }
  const nodeEnv = process.env.NODE_ENV || 'development'
  if (nodeEnv === 'production') {
    return 'https://zhejian.simplewin.cn'
  }
  const host = process.env.HOST || '127.0.0.1'
  const port = Number(process.env.PORT || 3000)
  return `http://${host}:${port}`
}

function isStagingPublicHost(baseUrl) {
  const raw = String(baseUrl || '')
  try {
    const href = raw.includes('://') ? raw : `https://${raw}`
    const host = new URL(href).hostname.toLowerCase()
    return (
        host === 'staging.zhejian.simplewin.cn' ||
        host === 'staging.geo.simplewin.cn' ||
        host.startsWith('staging.')
      )
  } catch (e) {
    return /staging\.(zhejian|geo)\.simplewin\.cn/i.test(raw)
  }
}

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '127.0.0.1',
  publicBaseUrl: resolvePublicBaseUrl(),
  isStagingPublicSite: isStagingPublicHost(resolvePublicBaseUrl()),
  devAuthEnabled: process.env.DEV_AUTH_ENABLED !== 'false',
  devTokens: {
    user: process.env.DEV_USER_TOKEN || 'dev_user_token_change_me',
    merchant: process.env.DEV_MERCHANT_TOKEN || 'dev_merchant_token_change_me',
    system: process.env.DEV_SYSTEM_TOKEN || 'dev_system_token_change_me',
    admin: process.env.DEV_ADMIN_TOKEN || process.env.DEV_SYSTEM_TOKEN || 'dev_system_token_change_me',
  },
  adminPassword: process.env.ADMIN_PASSWORD || 'admin_change_me',
  jwt: {
    secret: process.env.JWT_SECRET || '',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },
  wechat: {
    appId: process.env.WECHAT_APP_ID || '',
    appSecret: process.env.WECHAT_APP_SECRET || '',
    get configured() {
      return Boolean(this.appId && this.appSecret)
    },
    subscribeTemplates: {
      consult: process.env.WECHAT_TMPL_CONSULT || '',
      album: process.env.WECHAT_TMPL_ALBUM || '',
      audit: process.env.WECHAT_TMPL_AUDIT || '',
      lead: process.env.WECHAT_TMPL_LEAD || '',
      // 「订单状态变更提醒」：确认报价、确认交车两步共用这一张模板
      order_status: process.env.WECHAT_TMPL_ORDER_STATUS || '',
      // 「服务评价通知」：门店邀请车主评价时送达
      review: process.env.WECHAT_TMPL_REVIEW || '',
      subscription_renew: process.env.WECHAT_TMPL_SUBSCRIPTION_RENEW || '',
    },
    subscribeFields: {
      consult: {
        service: process.env.WECHAT_TMPL_CONSULT_FIELD_SERVICE || 'thing1',
        status: process.env.WECHAT_TMPL_CONSULT_FIELD_STATUS || 'thing2',
        tips: process.env.WECHAT_TMPL_CONSULT_FIELD_TIPS || 'thing6',
      },
      album: {
        service: process.env.WECHAT_TMPL_ALBUM_FIELD_SERVICE || 'thing1',
        status: process.env.WECHAT_TMPL_ALBUM_FIELD_STATUS || 'thing2',
        tips: process.env.WECHAT_TMPL_ALBUM_FIELD_TIPS || 'thing6',
      },
      audit: {
        auditStatus: process.env.WECHAT_TMPL_AUDIT_FIELD_STATUS || 'phrase1',
        caseNo: process.env.WECHAT_TMPL_AUDIT_FIELD_CASE_NO || 'character_string14',
        auditTime: process.env.WECHAT_TMPL_AUDIT_FIELD_TIME || 'date2',
        remark: process.env.WECHAT_TMPL_AUDIT_FIELD_REMARK || 'thing3',
      },
      lead: {
        sender: process.env.WECHAT_TMPL_LEAD_FIELD_SENDER || 'name1',
        leadTime: process.env.WECHAT_TMPL_LEAD_FIELD_TIME || 'time1',
        tips: process.env.WECHAT_TMPL_LEAD_FIELD_TIPS || 'thing2',
      },
      subscription_renew: {
        renewType:
          process.env.WECHAT_TMPL_SUBSCRIPTION_RENEW_FIELD_TYPE || 'phrase1',
        renewDesc:
          process.env.WECHAT_TMPL_SUBSCRIPTION_RENEW_FIELD_DESC || 'thing2',
      },
      order_status: {
        orderStatus: process.env.WECHAT_TMPL_ORDER_STATUS_FIELD_STATUS || 'phrase2',
        orderContent: process.env.WECHAT_TMPL_ORDER_STATUS_FIELD_CONTENT || 'thing3',
        tips: process.env.WECHAT_TMPL_ORDER_STATUS_FIELD_TIPS || 'thing4',
        changeTime: process.env.WECHAT_TMPL_ORDER_STATUS_FIELD_TIME || 'time5',
      },
      review: {
        orderContent: process.env.WECHAT_TMPL_REVIEW_FIELD_CONTENT || 'thing3',
        reviewFeedback: process.env.WECHAT_TMPL_REVIEW_FIELD_FEEDBACK || 'thing15',
        serviceDate: process.env.WECHAT_TMPL_REVIEW_FIELD_DATE || 'date1',
      },
    },
  },
  wechatPay: {
    mchId: process.env.WECHAT_PAY_MCH_ID || '',
    apiV3Key: process.env.WECHAT_PAY_API_V3_KEY || '',
    certSerial: (() => {
      const raw = process.env.WECHAT_PAY_CERT_SERIAL || ''
      return raw.replace(/^serial=/i, '').replace(/:/g, '').trim().toUpperCase()
    })(),
    privateKey: (() => {
      const inline = process.env.WECHAT_PAY_PRIVATE_KEY || ''
      if (inline) return inline.replace(/\\n/g, '\n')
      try {
        const fs = require('fs')
        const keyPath = process.env.WECHAT_PAY_PRIVATE_KEY_PATH || ''
        if (keyPath && fs.existsSync(keyPath)) {
          return fs.readFileSync(keyPath, 'utf8')
        }
      } catch (e) {
        /* ignore */
      }
      return ''
    })(),
    notifyUrl:
      process.env.WECHAT_PAY_NOTIFY_URL ||
      `${resolvePublicBaseUrl()}/api/v1/pay/wechat/notify`,
    /** 公钥模式：商户平台「微信支付公钥」页的公钥 ID */
    publicKeyId: process.env.WECHAT_PAY_PUBLIC_KEY_ID || '',
    publicKey: (() => {
      const inline = process.env.WECHAT_PAY_PUBLIC_KEY || ''
      if (inline) return inline.replace(/\\n/g, '\n')
      try {
        const fs = require('fs')
        const keyPath = process.env.WECHAT_PAY_PUBLIC_KEY_PATH || ''
        if (keyPath && fs.existsSync(keyPath)) {
          return fs.readFileSync(keyPath, 'utf8')
        }
      } catch (e) {
        /* ignore */
      }
      return ''
    })(),
    /** 联调：设 1 则套餐实付 1 分（仅下单金额，权益仍按套餐） */
    subscriptionTestAmountCents: (() => {
      const raw = process.env.WECHAT_PAY_SUBSCRIPTION_TEST_AMOUNT_CENTS
      if (!raw) return null
      const n = Number(raw)
      return Number.isFinite(n) && n >= 1 ? Math.round(n) : null
    })(),
    get configured() {
      return Boolean(
        this.mchId &&
          this.apiV3Key &&
          this.certSerial &&
          this.privateKey &&
          config.wechat.appId,
      )
    },
    get publicKeyMode() {
      return Boolean(this.publicKeyId && this.publicKey)
    },
  },
  /** MVP：提交入驻后自动通过（运营审核后台就绪后设为 false） */
  merchantAutoApprove: process.env.MERCHANT_AUTO_APPROVE !== 'false',
  /** TEST-ONLY: 允许商家手填车主手机号；测试通过后设为 false 或删除环境变量 */
  merchantOwnerPhoneTest: process.env.MERCHANT_OWNER_PHONE_TEST === 'true',
  aliyun: {
    region: process.env.ALIYUN_REGION || 'cn-shanghai',
    /** 文字识别 OCR API（2021-07-07），官方仅杭州；勿拼 ocr-api.cn-shanghai */
    ocrApiEndpoint: process.env.ALIYUN_OCR_API_ENDPOINT || '',
    /** VIAPI 车牌 OCR（ocr20191230），默认 ocr.{region}.aliyuncs.com */
    viapiOcrEndpoint: process.env.ALIYUN_VIAPI_OCR_ENDPOINT || '',
  },
  /** ALB-UX-02 · 云市场 VIN 解析（Authorization: APPCODE …） */
  aliyunVin: {
    appCode: envStr('ALIYUN_VIN_APPCODE'),
    host: envStr('ALIYUN_VIN_HOST', 'https://sxvinv2.market.alicloudapi.com'),
    path: envStr('ALIYUN_VIN_PATH', '/vin/query/v2'),
    timeoutMs: Number(process.env.ALIYUN_VIN_TIMEOUT_MS || 12000),
  },
  desensitize: {
    /** 只有 dev 有意义（本地角标引擎）；其余值一律走「大模型给框 → 贴码」 */
    engine: process.env.DESENSITIZE_ENGINE || 'model',
    apiTimeoutMs: Number(process.env.DESENSITIZE_API_TIMEOUT_MS || 15000),
    /** 引擎升级时递增，使旧 pre-mask READY 缓存失效 */
    cacheVersion: process.env.DESENSITIZE_CACHE_VERSION || 'aliyun-v9',
  },
  /** PV-REFORM · PublicView 读侧（H5/Feed 优先 snapshot.publicView） */
  publicViewV2: envBool('PUBLIC_VIEW_V2', true),
  /**
   * 节点确认前检查 + 增量脱敏（成本开关）
   * 真源：docs/04_维修过程相册/28_ §4.4
   * 前期全员免费；关总闸则走原来的直接确认。
   */
  nodeAiReview: {
    enabled: envBool('NODE_AI_REVIEW_ENABLED', true),
    requirePaid: envBool('NODE_AI_REVIEW_REQUIRE_PAID', false),
    paidPlans: envStr('NODE_AI_REVIEW_PAID_PLANS', 'index_99,optimize_299')
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean),
    // 没显式设开关时，看有没有配上能看图的大模型：配了就开。
    // 之前只看 GEO_LLM_ENABLED，导致老板配了火山方舟的 key 却整段走规则、不调模型。
    llmEnabled:
      process.env.NODE_AI_REVIEW_LLM_ENABLED == null ||
      String(process.env.NODE_AI_REVIEW_LLM_ENABLED).trim() === ''
        ? Boolean(
            process.env.GEO_LLM_ENABLED === 'true' ||
              process.env.DASHSCOPE_API_KEY ||
              process.env.GEO_VISION_API_KEY ||
              process.env.GEO_LLM_API_KEY ||
              process.env.ARK_API_KEY ||
              process.env.VOLCENGINE_API_KEY ||
              process.env.GEO_PROBE_DOUBAO_API_KEY ||
              process.env.NODE_AI_REVIEW_DOUBAO_API_KEY,
          )
        : envBool('NODE_AI_REVIEW_LLM_ENABLED', false),
  },
  /**
   * 维修主线 AI（P0）：报价检查 / 施工说明与留证 / 交车报告起草
   * 总闸默认关；模型与 key 复用 geoLlm（文本）与 albumVision（视觉），不重复配
   * 真源：docs/04_维修过程相册/31_维修主线AI能力方案.md
   */
  repairAi: {
    enabled: envBool('REPAIR_AI_ENABLED', false),
    requirePaid: envBool('REPAIR_AI_REQUIRE_PAID', false),
    paidPlans: envStr('REPAIR_AI_PAID_PLANS', 'index_99,optimize_299')
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean),
    // 单次模型调用上层超时（覆盖 chatCompletion 默认 45s），超时即降级
    timeoutMs: Number(process.env.REPAIR_AI_TIMEOUT_MS || 20000),
  },
  geoProbe: {
    enabled: process.env.GEO_PROBE_ENABLED === 'true',
    dryRun: process.env.GEO_PROBE_DRY_RUN === 'true',
    /** @deprecated 单引擎遗留；多引擎见 GEO_PROBE_ENGINES */
    apiUrl:
      process.env.GEO_PROBE_API_URL ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey: process.env.GEO_PROBE_API_KEY || process.env.DASHSCOPE_API_KEY || '',
    model: process.env.GEO_PROBE_MODEL || 'qwen-plus',
    engine: process.env.GEO_PROBE_ENGINE || 'qwen',
    engines: process.env.GEO_PROBE_ENGINES || process.env.GEO_PROBE_ENGINE || 'qwen',
    timeoutMs: Number(process.env.GEO_PROBE_TIMEOUT_MS || 120000),
    batchLimit: Number(process.env.GEO_PROBE_BATCH_LIMIT || 20),
    /** qwen3.6-plus 等混合思考模型：探测需直接答案，默认关思考 */
    enableThinking: process.env.GEO_PROBE_ENABLE_THINKING === 'true',
  },
  geoLlm: {
    enabled: process.env.GEO_LLM_ENABLED === 'true',
    dryRun: process.env.GEO_LLM_DRY_RUN === 'true',
    apiUrl:
      process.env.GEO_LLM_API_URL ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey: process.env.GEO_LLM_API_KEY || process.env.DASHSCOPE_API_KEY || '',
    // 案例写顺走 Flash：比 qwen3.6-plus 便宜一个数量级；看图任务仍用 geoVision
    model: process.env.GEO_LLM_MODEL || 'qwen3.7-flash',
    timeoutMs: Number(process.env.GEO_LLM_TIMEOUT_MS || 90000),
    enableThinking: process.env.GEO_LLM_ENABLE_THINKING === 'true',
  },
  geoVision: {
    enabled: process.env.GEO_VISION_ENABLED === 'true',
    dryRun: process.env.GEO_VISION_DRY_RUN === 'true',
    apiUrl:
      process.env.GEO_VISION_API_URL ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey: process.env.GEO_VISION_API_KEY || process.env.DASHSCOPE_API_KEY || '',
    model: process.env.GEO_VISION_MODEL || 'qwen3.6-plus',
    timeoutMs: Number(process.env.GEO_VISION_TIMEOUT_MS || 90000),
    enableThinking: process.env.GEO_VISION_ENABLE_THINKING === 'true',
  },
  /** PUB-GEO · 相册主题卡按需识图（默认跟随 GEO_VISION_*；上传路径禁止调用） */
  albumVision: {
    enabled:
      process.env.ALBUM_VISION_ENABLED === 'true' ||
      (process.env.ALBUM_VISION_ENABLED !== 'false' &&
        process.env.GEO_VISION_ENABLED === 'true'),
    dryRun:
      process.env.ALBUM_VISION_DRY_RUN === 'true' ||
      process.env.GEO_VISION_DRY_RUN === 'true',
    apiUrl:
      process.env.ALBUM_VISION_API_URL ||
      process.env.GEO_VISION_API_URL ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey:
      process.env.ALBUM_VISION_API_KEY ||
      process.env.GEO_VISION_API_KEY ||
      process.env.DASHSCOPE_API_KEY ||
      '',
    model: process.env.ALBUM_VISION_MODEL || process.env.GEO_VISION_MODEL || 'qwen-vl-plus',
    timeoutMs: Number(process.env.ALBUM_VISION_TIMEOUT_MS || process.env.GEO_VISION_TIMEOUT_MS || 90000),
    maxImages: Number(process.env.ALBUM_VISION_MAX_IMAGES || 8),
  },
  /** B-PLAN · 报价表多模态 LLM（按序 failover） */
  planQuoteLlm: {
    apiUrl:
      process.env.PLAN_QUOTE_LLM_API_URL ||
      process.env.GEO_VISION_API_URL ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey:
      process.env.PLAN_QUOTE_LLM_API_KEY || process.env.DASHSCOPE_API_KEY || '',
    model: process.env.PLAN_QUOTE_LLM_MODEL || process.env.GEO_VISION_MODEL || 'qwen-vl-plus',
    timeoutMs: Number(process.env.PLAN_QUOTE_LLM_TIMEOUT_MS || 90000),
    enableThinking: process.env.PLAN_QUOTE_LLM_ENABLE_THINKING === 'true',
  },
  /** B-INSP-01 · 相册检查 AI（文本综合 + 可选 VL 读图） */
  inspLlm: {
    enabled: envBool('INSP_LLM_ENABLED'),
    dryRun: envBool('INSP_LLM_DRY_RUN'),
    apiUrl:
      envStr('INSP_LLM_API_URL') ||
      envStr('GEO_LLM_API_URL') ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey: envStr('INSP_LLM_API_KEY') || envStr('DASHSCOPE_API_KEY') || '',
    model: envStr('INSP_LLM_MODEL') || envStr('GEO_LLM_MODEL') || 'qwen-plus',
    timeoutMs: Number(envStr('INSP_LLM_TIMEOUT_MS') || 90000),
    enableThinking: envBool('INSP_LLM_ENABLE_THINKING'),
  },
  /** GEO-IGAIN-C04 · 首页 Organization.sameAs（合规外链，逗号分隔） */
  geo: {
    organizationSameAs: String(process.env.GEO_ORG_SAME_AS || 'https://simplewin.cn')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  },
  /** Phase 2 · 原图 signed URL（生产默认开启） */
  media: {
    get signedUrlsEnabled() {
      if (process.env.MEDIA_SIGNED_URLS_ENABLED != null && process.env.MEDIA_SIGNED_URLS_ENABLED !== '') {
        return envBool('MEDIA_SIGNED_URLS_ENABLED')
      }
      return (process.env.NODE_ENV || 'development') === 'production'
    },
    signingSecret: envStr('MEDIA_SIGNING_SECRET') || envStr('JWT_SECRET') || '',
    signedUrlTtlSec: Number(process.env.MEDIA_SIGNED_URL_TTL_SEC || 7200),
    /** 阿里云 OSS（B-MEDIA-01）；关闭时仍用本地 MEDIA_STORAGE_DIR */
    oss: {
      enabled: envBool('OSS_ENABLED'),
      bucket: envStr('OSS_BUCKET', 'zhejian-heyuan'),
      region: envStr('OSS_REGION', 'cn-heyuan'),
      endpoint: envStr('OSS_ENDPOINT', 'oss-cn-heyuan.aliyuncs.com'),
      internalEndpoint: envStr(
        'OSS_INTERNAL_ENDPOINT',
        'oss-cn-heyuan-internal.aliyuncs.com',
      ),
      /**
       * 生产默认走内网；若 ECS 访问 -internal 卡住，设 OSS_USE_INTERNAL_ENDPOINT=false
       * （运行中超时也会自动改走外网，重启后仍读此开关）。迁移脚本也读此开关。
       */
      useInternalEndpoint: (() => {
        if (
          process.env.OSS_USE_INTERNAL_ENDPOINT != null &&
          process.env.OSS_USE_INTERNAL_ENDPOINT !== ''
        ) {
          return envBool('OSS_USE_INTERNAL_ENDPOINT')
        }
        return (process.env.NODE_ENV || 'development') === 'production'
      })(),
      uploadTokenTtlSec: Number(process.env.OSS_UPLOAD_TOKEN_TTL_SEC || 900),
      signedUrlTtlSec: Number(process.env.OSS_SIGNED_URL_TTL_SEC || 7200),
      desensitizedSignedUrlTtlSec: Number(
        process.env.OSS_DESENSITIZED_SIGNED_URL_TTL_SEC || 86400,
      ),
      maxUploadBytes: 10 * 1024 * 1024,
    },
  },
  /** Phase 2 · CORS 白名单（逗号分隔；生产未设则使用默认域） */
  cors: {
    allowedOrigins: (() => {
      const raw = envStr('CORS_ALLOWED_ORIGINS')
      if (raw) {
        return raw.split(',').map((item) => item.trim()).filter(Boolean)
      }
      if ((process.env.NODE_ENV || 'development') === 'production') {
        return [
          'https://zhejian.simplewin.cn',
          'https://staging.zhejian.simplewin.cn',
          'https://simplewin.cn',
          'https://www.simplewin.cn',
        ]
      }
      return []
    })(),
  },
  /** Phase 2 · API 限流 */
  rateLimit: {
    enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    globalPerMin: Number(process.env.RATE_LIMIT_GLOBAL_PER_MIN || 300),
    loginPer15Min: Number(process.env.RATE_LIMIT_LOGIN_PER_15MIN || 20),
    uploadPerMin: Number(process.env.RATE_LIMIT_UPLOAD_PER_MIN || 30),
    desensitizePerMin: Number(process.env.RATE_LIMIT_DESENSITIZE_PER_MIN || 20),
    payNotifyPerMin: Number(process.env.RATE_LIMIT_PAY_NOTIFY_PER_MIN || 120),
  },
  /**
   * 公开案例列表/详情：DB 为空时是否回落 content-seed 演示案例。
   * 生产默认关（H5-A-02）；本地开发默认开；可用 CONTENT_PUBLIC_CASE_FALLBACK 强制开关。
   */
  contentPublicCaseFallback: (() => {
    if (process.env.CONTENT_PUBLIC_CASE_FALLBACK != null && process.env.CONTENT_PUBLIC_CASE_FALLBACK !== '') {
      return envBool('CONTENT_PUBLIC_CASE_FALLBACK', false)
    }
    return (process.env.NODE_ENV || 'development') !== 'production'
  })(),
  /** PUB-RIGHT · 审核通过后通知车主；生产默认必须发出短信才可进入窗口 */
  sms: {
    signName: envStr('ALIYUN_SMS_SIGN_NAME', '杭州盈简科技'),
    templateNotify: envStr('ALIYUN_SMS_TPL_CASE_NOTIFY'),
    /** 官网登录验证码模板（阿里云控制台申请「验证码」类模板，变量 ${code}） */
    templateVerifyCode: envStr('ALIYUN_SMS_TPL_VERIFY_CODE', 'SMS_332185412'),
    /**
     * 调试用固定验证码：设置后所有手机号收到的验证码都是它（老板初期自测 / 冒烟测试用）。
     * 生产环境绝不能配置。
     */
    debugCode: envStr('SMS_DEBUG_CODE'),
    /** 可选。生产默认走 ECS 实例角色，与 OSS/脱敏同一套凭证；本地才需要 AccessKey。 */
    accessKeyId: envStr('ALIBABA_CLOUD_ACCESS_KEY_ID') || envStr('ALIYUN_ACCESS_KEY_ID'),
    accessKeySecret: envStr('ALIBABA_CLOUD_ACCESS_KEY_SECRET') || envStr('ALIYUN_ACCESS_KEY_SECRET'),
    regionId: envStr('ALIYUN_SMS_REGION', 'cn-hangzhou'),
    required: (() => {
      if (process.env.SMS_REQUIRED != null && process.env.SMS_REQUIRED !== '') {
        return envBool('SMS_REQUIRED', false)
      }
      return (process.env.NODE_ENV || 'development') === 'production'
    })(),
    windowHours: Number(process.env.CASE_NOTIFY_WINDOW_HOURS || 48),
  },
  /**
   * 微信群归档 → 案例（内部工具，见 docs/04_维修过程相册/22）
   * 只做两件事：把群聊理解成事实（extract）、把事实写成符合《07》的案例（compose）。
   * 默认复用 geoLlm 的 key 与模型；没配 key 时接口返回 503，页面降级成手填。
   */
  wechatArchive: {
    apiUrl:
      envStr('WECHAT_ARCHIVE_API_URL') ||
      envStr('GEO_LLM_API_URL') ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey:
      envStr('WECHAT_ARCHIVE_API_KEY') ||
      envStr('GEO_LLM_API_KEY') ||
      envStr('DASHSCOPE_API_KEY') ||
      '',
    model: envStr('WECHAT_ARCHIVE_MODEL') || envStr('GEO_LLM_MODEL') || 'qwen-plus',
    /**
     * 密钥是从哪个环境变量拿到的。页面报错时要能直接告诉老板「该配哪一项」，
     * 而不是让他猜。只暴露变量名，不暴露值。
     */
    apiKeySource: [
      'WECHAT_ARCHIVE_API_KEY',
      'GEO_LLM_API_KEY',
      'DASHSCOPE_API_KEY',
    ].find((name) => Boolean(envStr(name))) || '',
    timeoutMs: Number(envStr('WECHAT_ARCHIVE_TIMEOUT_MS') || 90000),
    enableThinking: envBool('WECHAT_ARCHIVE_ENABLE_THINKING'),
    /**
     * 配额按用户等级（2026-09-02 老板定）：
     *   游客（未登录）按 IP，每天 1 次生成；
     *   登录用户按账号，每天 3 次（复用小程序商家账号体系，官网手机号验证码登录即注册）；
     *   白名单手机号（老板自己）登录后不限次、不占总闸；
     *   付费额度以后接 MerchantSubscription，现在只预留映射位置。
     * generate 一次（内部两次大模型调用）算 1 次，不再按调用次数拆扣。
     */
    publicPerIpPerDay: Number(envStr('WECHAT_ARCHIVE_PUBLIC_PER_IP') || 1),
    loggedInPerUserPerDay: Number(envStr('WECHAT_ARCHIVE_LOGGEDIN_PER_USER') || 3),
    /** 不限次白名单：逗号分隔手机号。登录后不限次、不计入总闸（老板干活入口） */
    unlimitedPhones: (envStr('WECHAT_ARCHIVE_UNLIMITED_PHONES') || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    /** 全局总闸：全站每天最多烧多少次（含登录用户）。一人公司的保险丝，超了当天对外直接关门 */
    publicDailyCap: Number(envStr('WECHAT_ARCHIVE_PUBLIC_DAILY_CAP') || 300),
    /** 解析不调大模型，给个宽松但不无限的次数，防脚本 */
    publicParsePerIpPerDay: Number(envStr('WECHAT_ARCHIVE_PUBLIC_PARSE_PER_IP') || 60),
    enabled: process.env.WECHAT_ARCHIVE_PUBLIC_ENABLED !== 'false',
    /** 单次粘贴的群聊文本上限，超了直接拒——长群聊没有归档价值，还容易把 token 烧穿 */
    maxChars: Number(envStr('WECHAT_ARCHIVE_MAX_CHARS') || 20000),
  },
  /** 卷十六 · GEO 体检：官网公开入口已下线，这套配置只服务内部巡检脚本 */
  geoCheck: {
    dailyLimitPerIp: Number(process.env.GEO_CHECK_DAILY_LIMIT || 8),
    baiduSearchUrl: envStr(
      'GEO_CHECK_BAIDU_SEARCH_URL',
      'https://qianfan.baidubce.com/v2/ai_search/web_search',
    ),
    baiduApiKey:
      envStr('GEO_CHECK_BAIDU_API_KEY') ||
      envStr('QIANFAN_API_KEY') ||
      envStr('GEO_PROBE_WENXIN_API_KEY'),
    amapKey: envStr('GEO_CHECK_AMAP_KEY') || envStr('AMAP_WEB_KEY') || envStr('AMAP_KEY'),
    // 名字里带 vision 是历史遗留：这套 key 原本给截图识别用。截图通道撤掉之后，
    // 它现在只服务 geo-check-prompts 生成业务题，是纯文本调用，不是视觉模型。
    // 改名要动 .env 和 geo-check-env 的对外字段，收益不大，先留着名字、写清用途。
    visionApiKey:
      envStr('GEO_CHECK_VISION_API_KEY') ||
      envStr('GEO_VISION_API_KEY') ||
      envStr('DASHSCOPE_API_KEY') ||
      envStr('GEO_LLM_API_KEY') ||
      envStr('GEO_PROBE_API_KEY') ||
      envStr('INSP_LLM_API_KEY'),
    visionApiUrl: envStr(
      'GEO_CHECK_VISION_API_URL',
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    ),
    visionModel: envStr('GEO_CHECK_VISION_MODEL', 'qwen-vl-plus'),
    timeoutMs: Number(process.env.GEO_CHECK_TIMEOUT_MS || 45000),
  },
}

module.exports = { config, isStagingPublicHost }
