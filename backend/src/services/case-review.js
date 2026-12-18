'use strict';

const crypto = require('crypto');
const config = require('../config');
const {
  DEFAULT_RULE_VERSION,
  normalizeTextFields,
  analyzeLocalText,
  createIssue
} = require('./case-review-rules');
const {
  VISION_PROMPT_VERSION,
  SEMANTIC_PROMPT_VERSION,
  ReviewProviderError,
  cleanShort,
  normalizeVisionResult,
  incompleteImageResult,
  createHttpVisionProvider,
  normalizeSemanticFindings,
  createHttpSemanticProvider
} = require('./case-review-providers');

const REVIEW_SCOPE = 'all';
const REVIEW_STATUSES = Object.freeze({
  PASSED: 'passed',
  RISK: 'risk',
  FAILED: 'failed',
  INCOMPLETE: 'review_incomplete'
});

function providerErrorReason(error, kind) {
  if (error instanceof ReviewProviderError) return error.safeMessage;
  if (error && error.name === 'AbortError') return `${kind}超时，本次检测未完成`;
  return `${kind}暂时不可用，本次检测未完成`;
}

function versionOf(value, fallback = 1) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function safeErrorCode(error, fallback) {
  if (error instanceof ReviewProviderError && /^[A-Z0-9_]{1,80}$/.test(String(error.code || ''))) {
    return error.code;
  }
  if (error && error.name === 'AbortError') return 'PROVIDER_TIMEOUT';
  if (error && typeof error.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)) return error.code;
  return fallback;
}

function contentFingerprint(textInput, images = []) {
  const fields = normalizeTextFields(textInput).map((field) => ({
    fieldKey: field.fieldKey,
    field: field.field,
    text: field.text
  }));
  const imageFingerprints = images.map((image) => ({
    imageId: image.imageId || image.id || '',
    sourcePhotoId: image.sourcePhotoId || image.photoId || '',
    publicKey: image.publicKey || '',
    contentVersion: versionOf(image.contentVersion, null),
    excluded: image.excluded === true,
    maskRegions: image.maskRegions || null,
    // 调用方已有原图/公开副本哈希时可传入；不把图片内容或密钥写进指纹。
    hash: image.contentHash || image.sha256 || (Buffer.isBuffer(image.buffer) && image.buffer.length
      ? crypto.createHash('sha256').update(image.buffer).digest('hex')
      : image.dataUrl || image.base64
        ? crypto.createHash('sha256').update(String(image.dataUrl || image.base64)).digest('hex')
        : '')
  }));
  return crypto.createHash('sha256').update(JSON.stringify({
    fields,
    images: imageFingerprints
  })).digest('hex');
}

function emptyTextResult(reason) {
  const issue = {
    type: 'text',
    status: 'review_incomplete',
    severity: 'uncertain',
    blocking: true,
    code: 'TEXT_REVIEW_INCOMPLETE',
    riskCode: 'TEXT_REVIEW_INCOMPLETE',
    category: 'incomplete',
    fieldKey: '',
    field: '全部公开文字',
    reason,
    suggestion: '请重试或人工核对全部公开文字，不能跳过检测',
    certain: false,
    confidence: null,
    provider: 'case-review',
    modelVersion: DEFAULT_RULE_VERSION
  };
  return {
    type: 'text',
    status: 'review_incomplete',
    complete: false,
    passed: false,
    issues: [issue],
    risks: [issue],
    riskCodes: [issue.riskCode]
  };
}

async function analyzeText(input, options = {}) {
  const local = analyzeLocalText(input, options);
  if (!local || local.status === 'review_incomplete' || !Array.isArray(local.checks)) {
    return local || emptyTextResult('本地文字规则未能完成');
  }

  // localOnly 只供界面做即时规则预检；完整发布审核必须调用 analyzeLocalText 后再做语义审核。
  if (options.localOnly) {
    const skipped = {
      type: 'text',
      status: 'review_incomplete',
      severity: 'uncertain',
      blocking: true,
      code: 'SEMANTIC_REVIEW_REQUIRED',
      riskCode: 'SEMANTIC_REVIEW_REQUIRED',
      category: 'semantic',
      fieldKey: '',
      field: '全部公开文字',
      reason: '本次仅完成本地规则预检，语义与事实冲突审核尚未执行',
      suggestion: '完成完整文字检测后再发布',
      certain: false,
      confidence: null,
      provider: 'case-review',
      modelVersion: SEMANTIC_PROMPT_VERSION
    };
    const issues = local.issues.concat(skipped);
    return {
      ...local,
      status: local.issues.length ? 'risk' : 'review_incomplete',
      complete: false,
      passed: false,
      localPassed: local.passed === true,
      semanticStatus: 'skipped',
      semantic: null,
      issues,
      risks: issues,
      riskCodes: [...new Set(issues.map((issue) => issue.riskCode))]
    };
  }

  // 硬规则命中后仍可执行语义检查以列出全部问题；显式跳过或缺少提供方时，
  // 不得把“未执行语义”伪装成完整通过。
  const semanticRequested = options.semantic !== false && options.useSemantic !== false;
  const semanticConfig = options.semanticConfig || (config.caseReview && config.caseReview.semantic);
  const hasSemanticProvider = Boolean(options.semanticProvider || options.semanticFetch || semanticConfig);
  if (!semanticRequested || !hasSemanticProvider) {
    const reason = semanticRequested ? '语义审核提供方未配置，完整文字检测未完成' : '语义审核被跳过，完整文字检测未完成';
    const issue = {
      type: 'text',
      status: 'review_incomplete',
      severity: 'uncertain',
      blocking: true,
      code: 'SEMANTIC_REVIEW_REQUIRED',
      riskCode: 'SEMANTIC_REVIEW_REQUIRED',
      category: 'semantic',
      fieldKey: '',
      field: '全部公开文字',
      reason,
      suggestion: '配置并完成语义审核；未完成前不能发布',
      certain: false,
      confidence: null,
      provider: 'case-review',
      modelVersion: SEMANTIC_PROMPT_VERSION
    };
    const issues = local.issues.concat(issue);
    return {
      ...local,
      status: local.issues.length ? 'risk' : 'review_incomplete',
      complete: false,
      passed: false,
      semanticStatus: 'not_requested',
      semantic: null,
      issues,
      risks: issues,
      riskCodes: [...new Set(issues.map((entry) => entry.riskCode))]
    };
  }

  const fields = normalizeTextFields(input);

  let semanticIssues = [];
  let semanticStatus = 'passed';
  let modelVersion = SEMANTIC_PROMPT_VERSION;
  let provider = 'case-semantic-http';
  try {
    const semanticProvider = options.semanticProvider || createHttpSemanticProvider({
      config: semanticConfig,
      fetchImpl: options.semanticFetch || options.fetchImpl,
      confidenceThreshold: options.confidenceThreshold
    });
    const semanticResult = await semanticProvider.review({
      fields,
      facts: options.facts || {},
      contentVersion: options.contentVersion
    });
    if (!semanticResult || typeof semanticResult !== 'object') {
      throw new ReviewProviderError('PROVIDER_INVALID_RESPONSE', '语义审核返回空结果');
    }
    modelVersion = cleanShort(semanticResult.__model || semanticResult.model || semanticProvider.promptVersion, 120)
      || SEMANTIC_PROMPT_VERSION;
    provider = semanticResult.__provider || semanticProvider.name || provider;
    semanticIssues = normalizeSemanticFindings(semanticResult, fields, {
      confidenceThreshold: options.confidenceThreshold,
      modelVersion,
      provider
    });
    semanticStatus = semanticIssues.some((issue) => issue.status === 'risk')
      ? 'risk'
      : semanticIssues.length ? 'review_incomplete' : 'passed';
  } catch (error) {
    semanticStatus = 'review_incomplete';
    const reason = providerErrorReason(error, '语义审核');
    const errorCode = safeErrorCode(error, 'SEMANTIC_REVIEW_UNAVAILABLE');
    semanticIssues = [{
      type: 'text',
      status: 'review_incomplete',
      severity: 'uncertain',
      blocking: true,
      code: errorCode,
      riskCode: errorCode,
      category: 'semantic',
      fieldKey: '',
      field: '全部公开文字',
      reason,
      suggestion: '请重试语义检测；未完成前不能发布',
      certain: false,
      confidence: null,
      provider,
      modelVersion
    }];
  }

  const issues = local.issues.concat(semanticIssues);
  const riskIssues = issues.filter((issue) => issue.status === 'risk');
  const incompleteIssues = issues.filter((issue) => issue.status !== 'risk');
  const status = riskIssues.length ? 'risk' : incompleteIssues.length ? 'review_incomplete' : 'passed';
  return {
    ...local,
    status,
    complete: incompleteIssues.length === 0 && semanticStatus !== 'review_incomplete',
    passed: status === 'passed',
    issues,
    risks: issues,
    riskCodes: [...new Set(issues.map((issue) => issue.riskCode))],
    semanticStatus,
    semantic: {
      status: semanticStatus,
      provider,
      modelVersion,
      issues: semanticIssues
    }
  };
}

async function withImageCoordinateContext(image) {
  const knownWidth = Number(image.imageWidth || image.width);
  const knownHeight = Number(image.imageHeight || image.height);
  if (knownWidth > 0 && knownHeight > 0) {
    return { ...image, imageWidth: knownWidth, imageHeight: knownHeight };
  }
  if (!Buffer.isBuffer(image.buffer) || image.buffer.length < 12) return image;
  try {
    const sharp = require('sharp');
    const metadata = await sharp(image.buffer, { limitInputPixels: 40_000_000 }).metadata();
    if (!metadata.width || !metadata.height) return image;
    return { ...image, imageWidth: metadata.width, imageHeight: metadata.height };
  } catch {
    // 图片字节不可读时视觉提供方也会失败；这里不改变原有错误分类。
    return image;
  }
}

async function analyzeImage(image, options = {}) {
  if (Buffer.isBuffer(image)) image = { buffer: image };
  else if (typeof image === 'string' && /^data:image\/(?:jpeg|png|webp);base64,/i.test(image)) {
    image = { dataUrl: image };
  }
  if (!image || typeof image !== 'object') {
    return incompleteImageResult({}, 'IMAGE_RESULT_INCOMPLETE', '图片检测项为空，不能默认安全');
  }
  image = await withImageCoordinateContext(image);
  const provider = options.visionProvider || options.provider;
  if (!provider || typeof provider.analyze !== 'function') {
    const configured = options.visionConfig || (config.caseReview && config.caseReview.vision);
    if (options.localOnly) {
      return incompleteImageResult(image, 'IMAGE_REVIEW_REQUIRED', '本地规则不能替代图片视觉检测');
    }
    if (!configured || configured.enabled === false) {
      return incompleteImageResult(image, 'REVIEW_NOT_CONFIGURED', '图片视觉检测尚未配置，不能判定通过');
    }
    const httpProvider = createHttpVisionProvider({
      config: configured,
      fetchImpl: options.fetchImpl || options.visionFetch,
      confidenceThreshold: options.confidenceThreshold
    });
    return analyzeImage(image, { ...options, visionProvider: httpProvider, visionConfig: configured });
  }

  const providerName = cleanShort(provider.name || 'case-vision-provider', 80);
  const promptVersion = cleanShort(provider.promptVersion || VISION_PROMPT_VERSION, 120);
  try {
    const parsed = await provider.analyze(image, options);
    if (!parsed || typeof parsed !== 'object') {
      return incompleteImageResult(image, 'PROVIDER_INVALID_RESPONSE', '视觉审核返回空结果', {
        provider: providerName,
        modelVersion: promptVersion
      });
    }
    const modelVersion = cleanShort(parsed.__model || parsed.model || promptVersion, 120) || promptVersion;
    return normalizeVisionResult(parsed, image, {
      confidenceThreshold: options.confidenceThreshold,
      provider: parsed.__provider || providerName,
      modelVersion
    });
  } catch (error) {
    const errorCode = safeErrorCode(error, 'VISION_REVIEW_UNAVAILABLE');
    return incompleteImageResult(
      image,
      errorCode,
      providerErrorReason(error, '图片检测'),
      { provider: providerName, modelVersion: promptVersion }
    );
  }
}

function summarizeImages(imageResults) {
  const results = Array.isArray(imageResults) ? imageResults : [];
  const issues = results.flatMap((result) => result && typeof result === 'object' && Array.isArray(result.issues)
    ? result.issues.filter((issue) => issue && issue.status !== 'passed') : []);
  const expected = results.length;
  const completed = results.filter((result) => result && result.complete === true).length;
  const riskCount = results.filter((result) => result && result.status === 'risk').length;
  const incompleteCount = results.filter((result) => result && result.status !== 'risk' && result.status !== 'passed').length;
  const passedCount = results.filter((result) => result && result.passed === true).length;
  return {
    expected,
    completed,
    passed: passedCount,
    risk: riskCount,
    incomplete: incompleteCount,
    issues
  };
}

function aggregateReview(input = {}) {
  input = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const textResult = input.textResult || input.text;
  const rawImageResults = input.imageResults != null ? input.imageResults : input.images;
  const imageResultsValid = rawImageResults == null || Array.isArray(rawImageResults);
  const imageResults = Array.isArray(rawImageResults) ? rawImageResults : [];
  const contentVersion = versionOf(input.contentVersion);
  const ruleVersion = input.ruleVersion || (textResult && textResult.modelVersion) || DEFAULT_RULE_VERSION;
  const modelVersion = input.modelVersion || [
    textResult && textResult.semantic && textResult.semantic.modelVersion,
    ...(imageResults.map((image) => image && image.modelVersion).filter(Boolean))
  ].filter(Boolean).join('|').slice(0, 120) || VISION_PROMPT_VERSION;
  const provider = input.provider || [
    textResult && textResult.provider,
    textResult && textResult.semantic && textResult.semantic.provider,
    ...imageResults.map((image) => image && image.provider)
  ].filter(Boolean).join(',') || 'case-review';

  const rawTextIssues = textResult && Array.isArray(textResult.issues) ? textResult.issues : [];
  const textIssues = rawTextIssues.filter((issue) => issue && typeof issue === 'object');
  const imageSummary = summarizeImages(imageResults);
  const issues = textIssues.concat(imageSummary.issues);
  if (textIssues.length !== rawTextIssues.length) {
    issues.push(emptyTextResult('文字检测结果包含无效条目').issues[0]);
  }

  if (!textResult || typeof textResult !== 'object') {
    issues.push(emptyTextResult('缺少文字检测结果').issues[0]);
  } else {
    if (!Array.isArray(textResult.issues)) {
      issues.push(emptyTextResult('文字检测结果格式不完整').issues[0]);
    } else if (textResult.passed !== true || textResult.complete !== true || textResult.status !== 'passed'
      || (textResult.semanticStatus && textResult.semanticStatus !== 'passed')) {
      if (!textResult.issues.some((issue) => issue && issue.status !== 'passed')) {
        issues.push(emptyTextResult('文字检测未完整通过，但未返回具体阻断原因').issues[0]);
      }
    }
  }
  if (!imageResultsValid) {
    issues.push(incompleteImageResult({}, 'IMAGE_RESULT_INCOMPLETE', '图片检测结果列表无效').issues[0]);
  }
  if (imageResults.length) {
    imageResults.forEach((result, index) => {
      if (!result || typeof result !== 'object' || !Array.isArray(result.issues)) {
        issues.push(incompleteImageResult(
          { imageId: `images.${index}` },
          'IMAGE_RESULT_INCOMPLETE',
          `第 ${index + 1} 张图片缺少有效检测结果`
        ).issues[0]);
      } else if (result.passed !== true || result.complete !== true || result.status !== 'passed'
        || (Array.isArray(result.categories) && result.categories.some((category) => !category || category.status !== 'passed'))) {
        if (!result.issues.some((issue) => issue && issue.status !== 'passed')) {
          issues.push(incompleteImageResult(
            result,
            result.status === 'risk' ? 'IMAGE_RISK_UNSPECIFIED' : 'IMAGE_RESULT_INCOMPLETE',
            `第 ${index + 1} 张图片未完整通过，但未返回具体原因`
          ).issues[0]);
        }
      }
    });
  }

  const riskIssues = issues.filter((issue) => issue && issue.status === 'risk');
  const incompleteIssues = issues.filter((issue) => issue && issue.status !== 'risk');
  let status = 'passed';
  if (riskIssues.length) status = 'risk';
  else if (incompleteIssues.length || !textResult || textResult.passed !== true) status = 'review_incomplete';

  if (input.expectedImageCount != null && Number(input.expectedImageCount) !== imageSummary.expected) {
    status = 'review_incomplete';
    const issue = incompleteImageResult({}, 'IMAGE_COUNT_MISMATCH', '检测图片数量与当前公开图片数量不一致').issues[0];
    issues.push(issue);
    incompleteIssues.push(issue);
  }

  const blockingReasons = issues.map((issue) => {
    const target = issue.field || issue.imageId || issue.sourcePhotoId || '公开内容';
    return `${target}：${issue.reason}`;
  });
  const uniqueReasons = [...new Set(blockingReasons)].slice(0, 50);
  const passed = status === 'passed';
  const batch = {
    caseId: input.caseId || '',
    contentVersion,
    scope: REVIEW_SCOPE,
    status,
    trigger: input.trigger || 'content_change',
    ruleVersion: cleanShort(ruleVersion, 80),
    modelVersion: cleanShort(modelVersion, 120),
    provider: cleanShort(provider, 80),
    results: {
      version: 1,
      contentFingerprint: input.contentFingerprint || '',
      text: textResult,
      images: imageResults,
      items: issues,
      checks: issues,
      summary: {
        textFields: textResult && Array.isArray(textResult.checks) ? textResult.checks.length : 0,
        images: imageSummary,
        riskCount: riskIssues.length,
        incompleteCount: incompleteIssues.length,
        issueCount: issues.length
      },
      blockingReasons: uniqueReasons
    },
    errorCode: status === 'passed' ? null
      : riskIssues.length ? 'CASE_REVIEW_RISK_FOUND' : 'CASE_REVIEW_INCOMPLETE',
    errorMessage: passed ? null : uniqueReasons.slice(0, 10).join('；').slice(0, 2000),
    startedAt: input.startedAt || null,
    completedAt: input.completedAt || new Date(),
    createdById: input.createdById || null,
    createdByName: input.createdByName || null,
    // 供主服务更新 PublicCase / CaseImage，不代表已经持久化。
    // PublicCase 现有筛选只识别 unreviewed/pending/running/failed/passed/stale；
    // 详细 risk/review_incomplete 保留在批次 outcome 与逐项 results 中。
    outcome: status,
    caseUpdate: {
      reviewStatus: passed ? 'passed' : 'failed',
      privacyPassed: passed,
      privacyBlockReasons: uniqueReasons
    },
    imageUpdates: imageResults.filter((result) => result && typeof result === 'object').map((result) => ({
      imageId: result.imageId || '',
      sourcePhotoId: result.sourcePhotoId || '',
      reviewStatus: result.status || 'review_incomplete',
      passed: result.passed === true,
      riskCodes: Array.isArray(result.riskCodes) ? result.riskCodes : []
    }))
  };
  return { ...batch, passed, canPublish: passed, blockingReasons: uniqueReasons, issues };
}

async function reviewCase(input = {}) {
  input = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const contentVersion = versionOf(input.contentVersion);
  const ruleVersion = input.ruleVersion || (config.caseReview && config.caseReview.ruleVersion) || DEFAULT_RULE_VERSION;
  const startedAt = new Date();
  const textInput = input.text != null ? input.text : input.fields;
  const allImages = Array.isArray(input.images) ? input.images : [];
  const images = allImages.filter((image) => image && image.excluded !== true);
  const expectedImageCount = input.expectedImageCount == null ? images.length : input.expectedImageCount;
  const fingerprint = input.contentFingerprint || contentFingerprint(textInput, allImages);

  let textResult;
  if (input.skipText === true) textResult = emptyTextResult('文字检测被跳过，不能判定通过');
  else {
    textResult = await analyzeText(textInput, {
      facts: input.facts || {},
      contentVersion,
      ruleVersion,
      semantic: input.semantic,
      localOnly: input.localOnly,
      useSemantic: input.useSemantic,
      semanticProvider: input.semanticProvider,
      semanticFetch: input.semanticFetch || input.fetchImpl,
      fetchImpl: input.fetchImpl,
      confidenceThreshold: input.confidenceThreshold
    });
  }

  const imageResults = [];
  for (const image of images) {
    const result = input.visionProvider
      ? await analyzeImage(image, {
        visionProvider: input.visionProvider,
        fetchImpl: input.fetchImpl,
        confidenceThreshold: input.confidenceThreshold
      })
      : await analyzeImage(image, {
        fetchImpl: input.fetchImpl,
        visionFetch: input.visionFetch,
        confidenceThreshold: input.confidenceThreshold
      });
    imageResults.push(result);
  }

  return aggregateReview({
    ...input,
    contentVersion,
    ruleVersion,
    textResult,
    imageResults,
    expectedImageCount,
    contentFingerprint: fingerprint,
    startedAt,
    completedAt: new Date()
  });
}

function assertBatchUsable(batch, current = {}) {
  current = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const currentVersion = versionOf(current.contentVersion, null);
  if (currentVersion == null) {
    return { usable: false, status: 'stale', reason: '当前案例内容版本无效，请刷新后重新检测' };
  }
  if (!batch || typeof batch !== 'object') {
    return { usable: false, status: 'missing', reason: '当前内容版本尚无检测批次' };
  }
  if (batch.scope !== REVIEW_SCOPE) {
    return { usable: false, status: 'stale', reason: '检测批次范围不是全部文字和图片' };
  }
  if (versionOf(batch.contentVersion, null) !== currentVersion) {
    return { usable: false, status: 'stale', reason: '检测批次不属于当前内容版本，请重新检测' };
  }
  if (current.latestReviewBatchId != null && current.latestReviewBatchId !== ''
    && (!batch.id || batch.id !== current.latestReviewBatchId)) {
    return { usable: false, status: 'stale', reason: '该批次已不是最新批次，请使用最新检测结果' };
  }
  if (batch.status !== 'passed' || batch.completedAt == null) {
    return { usable: false, status: batch.status || 'review_incomplete', reason: '最新批次未全部通过或尚未完成' };
  }
  if (!batch.results || !Array.isArray(batch.results.items)
    || batch.results.items.length !== 0
    || !batch.results.text || batch.results.text.passed !== true
    || batch.results.text.complete !== true || batch.results.text.status !== 'passed'
    || (batch.results.text.semanticStatus && batch.results.text.semanticStatus !== 'passed')
    || !Array.isArray(batch.results.images)
    || batch.results.images.some((image) => !image || image.passed !== true
      || image.complete !== true || image.status !== 'passed')) {
    return { usable: false, status: 'review_incomplete', reason: '批次缺少完整的文字或图片逐项通过结果，不能用于发布' };
  }
  if (batch.results && batch.results.contentFingerprint && current.contentFingerprint
    && batch.results.contentFingerprint !== current.contentFingerprint) {
    return { usable: false, status: 'stale', reason: '检测后文字或图片内容已变化，请重新检测' };
  }
  const expectedImages = Array.isArray(current.images)
    ? current.images.filter((image) => !image.excluded) : null;
  if (expectedImages) {
    const results = batch.results && Array.isArray(batch.results.images) ? batch.results.images : [];
    const missing = expectedImages.filter((image) => !results.some((result) => {
      const expectedIds = [image.id, image.imageId].filter(Boolean).map(String);
      return expectedIds.includes(String(result.imageId || ''))
        || (image.sourcePhotoId && image.sourcePhotoId === result.sourcePhotoId);
    })).map((image) => image.id || image.imageId || image.sourcePhotoId).filter(Boolean);
    if (missing.length || results.length !== expectedImages.length || results.some((image) => image.passed !== true)) {
      return { usable: false, status: 'review_incomplete', reason: '当前公开图片未全部通过同一批次检测', missingImageIds: missing };
    }
    // 图片 contentVersion 记录“最后一次图片变更”，文字编辑不会回写图片版本；
    // 因此它可以小于当前案例版本，只有超过当前版本才属于异常数据。
    if (expectedImages.some((image) => image.contentVersion != null
      && versionOf(image.contentVersion, null) > currentVersion)) {
      return { usable: false, status: 'stale', reason: '存在不属于当前内容版本的公开图片，请重新检测' };
    }
  }
  return { usable: true, status: 'passed', reason: '' };
}

module.exports = {
  REVIEW_SCOPE,
  REVIEW_STATUSES,
  contentFingerprint,
  analyzeText,
  analyzeImage,
  aggregateReview,
  reviewCase,
  assertBatchUsable
};
