const fs = require('fs');
const path = require('path');
const { analyzeImage } = require('/var/www/zhejian-m0-staging/current/backend/src/services/case-review');

(async () => {
  const files = process.argv.slice(2);
  const output = [];
  for (const file of files) {
    const started = Date.now();
    const name = path.basename(file);
    try {
      const ext = path.extname(name).toLowerCase();
      const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      const result = await analyzeImage({
        imageId: name,
        sourcePhotoId: name,
        mimeType,
        buffer: fs.readFileSync(file)
      });
      const row = {
        name,
        elapsedMs: Date.now() - started,
        status: result.status,
        complete: result.complete,
        categories: (result.categories || []).map((category) => ({
          category: category.category,
          status: category.status,
          present: category.present,
          confidence: category.confidence
        })),
        issues: (result.issues || []).map((issue) => ({
          code: issue.riskCode,
          status: issue.status,
          reason: issue.reason
        }))
      };
      output.push(row);
      console.log('SAMPLE', JSON.stringify(row));
    } catch (error) {
      output.push({ name, error: error.message });
      console.log('SAMPLE_ERROR', name, error.message);
    }
  }
  fs.writeFileSync('/tmp/case-vision-extra-results.json', JSON.stringify(output, null, 2));
})().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
