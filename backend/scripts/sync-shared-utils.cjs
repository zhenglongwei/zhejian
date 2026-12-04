/**
 * 同步小程序根目录 utils/constants 到 backend/vendor/shared（生产部署用）
 * 运行：cd backend && npm run sync:shared-utils
 */
const fs = require('fs')
const path = require('path')

const BACKEND_ROOT = path.join(__dirname, '..')
const REPO_ROOT = path.join(BACKEND_ROOT, '..')
const VENDOR_ROOT = path.join(BACKEND_ROOT, 'vendor/shared')

const FILES = [
  'constants/part-type.js',
  'constants/legal-meta.js',
  'constants/compliance-copy.js',
  'constants/mask-risk-rules.js',
  'constants/album-evidence-guide.js',
  /** ALB-UX：service-album-stages 依赖四阶段模板常量 */
  'constants/service-album-node-templates.js',
  'constants/service-album-stages.js',
  /** 服务流程节点链：节点工厂与发现项结构（此前靠手动复制，易漂移） */
  'constants/service-flow-nodes.js',
  'utils/album-part-pairs.js',
  'utils/album-compare-pairs.js',
  'utils/album-compare-stage-images.js',
  'utils/album-evidence-items.js',
  'utils/album-summary.js',
  'utils/album-ai-summary.js',
  'utils/desensitize-url.js',
  /** 服务流程文档/草稿读写：发现项归一化与节点读写真源 */
  'utils/service-flow-docs.js',
  'utils/service-flow-placeholders.js',
  'utils/service-flow-quote-draft.js',
  /** 节点完成与跳过状态：后端进度、阶段锁共用同一口径 */
  'utils/service-flow-progress.js',
  /** 补充报价节点的插入与补充施工的锁状态 */
  'utils/service-flow-addon-insert.js',
  /** 阶段锁与可编辑判断（补充施工按增项处理） */
  'utils/flow-stage-locks.js',
  'utils/owner-preview-doc.js',
]

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function copyFile(relativePath) {
  const src = path.join(REPO_ROOT, relativePath)
  const dest = path.join(VENDOR_ROOT, relativePath)
  if (!fs.existsSync(src)) {
    throw new Error(`Missing source file: ${src}`)
  }
  ensureDir(path.dirname(dest))
  let content = fs.readFileSync(src, 'utf8')
  if (relativePath === 'utils/desensitize-url.js') {
    content = content.replace(
      "require('../services/config')",
      "require('../services/config-stub')",
    )
  }
  fs.writeFileSync(dest, content, 'utf8')
}

function writeConfigStub() {
  const dest = path.join(VENDOR_ROOT, 'services/config-stub.js')
  ensureDir(path.dirname(dest))
  fs.writeFileSync(
    dest,
    `'use strict'
/** backend vendor stub for shared desensitize-url */
module.exports = {
  ENV: { mode: 'prod', baseUrl: '' },
}
`,
    'utf8',
  )
}

function main() {
  FILES.forEach(copyFile)
  writeConfigStub()
  console.log(`[sync-shared-utils] synced ${FILES.length} files to ${VENDOR_ROOT}`)
}

main()
