const { RealFlow } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.item && !data.loading && !data.reviewing ? data : null;
    }, { timeout: 30000, label: '案例详情' });
    await flow.tapText('检测文字与图片', { exact: true, timeout: 10000 });
    const state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      if (data.item && !data.reviewing && data.reviewBatch && data.reviewBatch.completedAt) return data;
      return null;
    }, { timeout: 180000, interval: 1500, label: '真实图文检测完成' });
    const batch = state.reviewBatch;
    console.log('REVIEW_RESULT', JSON.stringify({
      caseVersion: state.item.contentVersion,
      batchId: batch.id,
      batchVersion: batch.contentVersion,
      status: batch.status,
      errorCode: batch.errorCode,
      errorMessage: batch.errorMessage,
      text: batch.results && batch.results.text && {
        status: batch.results.text.status,
        passed: batch.results.text.passed,
        complete: batch.results.text.complete,
        semanticStatus: batch.results.text.semanticStatus
      },
      images: batch.results && batch.results.images && batch.results.images.map((image) => ({
        imageId: image.imageId,
        sourcePhotoId: image.sourcePhotoId,
        status: image.status,
        passed: image.passed,
        complete: image.complete,
        riskCodes: image.riskCodes,
        issues: (image.issues || []).filter((issue) => issue.status !== 'passed').map((issue) => ({
          code: issue.code, category: issue.category, reason: issue.reason,
          confidence: issue.confidence, uncertain: issue.uncertain,
          bbox: issue.bbox || issue.regions || issue.coordinates
        }))
      })),
      issues: state.reviewIssues,
      actionErrors: state.actionErrors,
      reviewPassed: state.reviewPassed,
      primaryText: state.primaryText,
      nextStep: state.nextStep
    }, null, 2));
    await flow.screenshot(batch.status === 'passed' ? '183-case-review-passed' : '183-case-review-blocked');
    await flow.saveReport({ caseId: CASE_ID, batchId: batch.id, status: batch.status });
  } finally {
    flow.disconnect();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
