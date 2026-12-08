const fs = require('fs');
const os = require('os');
const path = require('path');
const Credential = require('@alicloud/credentials').default;
const { Config } = require('@alicloud/openapi-client');
const OcrClient = require('@alicloud/ocr-api20210707').default;
const ViapiOcrClient = require('@alicloud/ocr20191230').default;
const config = require('../config');

let credential;
let ocrClient;
let viapiOcrClient;

function fileExists(filePath) {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function hasOcrCredentialConfiguration(options = {}) {
  const env = options.env || process.env;
  const aliyun = options.aliyun || config.aliyun;
  const exists = options.fileExists || fileExists;

  if (aliyun.accessKeyId && aliyun.accessKeySecret) return true;
  if (aliyun.ecsRamRoleName || env.ALIBABA_CLOUD_ECS_METADATA || env.OSS_ENABLED === 'true') return true;
  if (env.ALIBABA_CLOUD_CREDENTIALS_URI) return true;
  if (env.ALIYUN_OCR_USE_DEFAULT_CREDENTIAL_CHAIN === 'true') return true;
  if (env.ALIBABA_CLOUD_ROLE_ARN
    && env.ALIBABA_CLOUD_OIDC_PROVIDER_ARN
    && env.ALIBABA_CLOUD_OIDC_TOKEN_FILE) return true;

  if (env.ALIBABA_CLOUD_CREDENTIALS_FILE && exists(env.ALIBABA_CLOUD_CREDENTIALS_FILE)) {
    return true;
  }

  const home = options.homeDir || os.homedir();
  if (exists(path.join(home, '.alibabacloud', 'credentials'))) return true;
  if (env.ALIBABA_CLOUD_CLI_PROFILE_DISABLED !== 'true'
    && exists(path.join(home, '.aliyun', 'config.json'))) return true;

  return false;
}

function getCredential() {
  if (!credential) {
    const { accessKeyId, accessKeySecret, securityToken, ecsRamRoleName } = config.aliyun;
    if (accessKeyId && accessKeySecret) {
      credential = new Credential(securityToken ? {
        type: 'sts',
        accessKeyId,
        accessKeySecret,
        securityToken
      } : {
        type: 'access_key',
        accessKeyId,
        accessKeySecret
      });
    } else if (ecsRamRoleName || process.env.ALIBABA_CLOUD_ECS_METADATA || process.env.OSS_ENABLED === 'true') {
      credential = new Credential({
        type: 'ecs_ram_role',
        ...(ecsRamRoleName || process.env.ALIBABA_CLOUD_ECS_METADATA
          ? { roleName: ecsRamRoleName || process.env.ALIBABA_CLOUD_ECS_METADATA }
          : {}),
        connectTimeout: 1500,
        timeout: 1500
      });
    } else {
      // 已确认存在 Profile/OIDC/Credentials URI 等配置时，使用 SDK 默认链。
      credential = new Credential();
    }
  }
  return credential;
}

function ocrApiEndpoint() {
  return config.aliyun.ocrApiEndpoint || 'ocr-api.cn-hangzhou.aliyuncs.com';
}

function viapiOcrEndpoint() {
  return config.aliyun.viapiOcrEndpoint || `ocr.${config.aliyun.region || 'cn-shanghai'}.aliyuncs.com`;
}

function getOcrClient() {
  if (!ocrClient) {
    ocrClient = new OcrClient(new Config({
      credential: getCredential(),
      endpoint: ocrApiEndpoint(),
      regionId: config.aliyun.ocrApiRegion || 'cn-hangzhou'
    }));
  }
  return ocrClient;
}

function getViapiOcrClient() {
  if (!viapiOcrClient) {
    viapiOcrClient = new ViapiOcrClient(new Config({
      credential: getCredential(),
      endpoint: viapiOcrEndpoint(),
      regionId: config.aliyun.region || 'cn-shanghai'
    }));
  }
  return viapiOcrClient;
}

module.exports = {
  getOcrClient,
  getViapiOcrClient,
  hasOcrCredentialConfiguration,
  ocrApiEndpoint,
  viapiOcrEndpoint
};
