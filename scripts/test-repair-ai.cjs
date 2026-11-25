/**
 * 维修主线 AI · 后端服务层测试（纯内存 mock，无 DB / 无网络）
 * 覆盖：AC-01/02/03/04/05/06/13 + 解析校验
 * 运行：node scripts/test-repair-ai.cjs
 */
const path = require('path')

process.env.REPAIR_AI_ENABLED = 'true'
process.env.REPAIR_AI_REQUIRE_PAID = 'false'
process.env.GEO_LLM_API_KEY = 'test-key'
process.env.GEO_LLM_MODEL = 'qwen-test'
process.env.GEO_LLM_API_URL = 'https://example/v1'
process.env.REPAIR_AI_TIMEOUT_MS = '3000'

const BACKEND = path.resolve(__dirname, '..', 'backend', 'src')

// 先捕获真实 config 模块（随后会被 mock 覆盖 require.cache），用于导出形状契约断言
const realConfigMod = require(path.join(BACKEND, 'config'))

const calls = { business: [] }
const aiStore = []

const mockPrisma = {
  repairAiSuggestion: {
    findMany: async (args) =>
      aiStore.filter((r) => {
        const w = (args && args.where) || {}
        if (w.albumId && r.albumId !== w.albumId) return false
        if (w.stage && r.stage !== w.stage) return false
        if (w.status && r.status !== w.status) return false
        if (w.inputHash && r.inputHash !== w.inputHash) return false
        if (w.quoteId !== undefined && r.quoteId !== w.quoteId) return false
        if (w.workId !== undefined && r.workId !== w.workId) return false
        return true
      }),
    create: async (args) => {
      const row = Object.assign({ createdAt: new Date() }, args.data)
      aiStore.push(row)
      return row
    },
    updateMany: async (args) => {
      const w = (args && args.where) || {}
      let n = 0
      aiStore.forEach((r) => {
        if (w.status && r.status !== w.status) return
        if (w.albumId && r.albumId !== w.albumId) return
        if (w.stage && r.stage !== w.stage) return
        if (w.quoteId !== undefined && r.quoteId !== w.quoteId) return
        if (w.workId !== undefined && r.workId !== w.workId) return
        r.status = (args.data && args.data.status) || r.status
        n += 1
      })
      return { count: n }
    },
    update: async (args) => {
      const row = aiStore.find((r) => r.id === args.where.id)
      if (!row) throw new Error('not found')
      Object.assign(row, args.data)
      return row
    },
    findUnique: async (args) => aiStore.find((r) => r.id === args.where.id) || null,
  },
  repairOrder: {
    findUnique: async () => ({ albumId: 'album1' }),
  },
  repairWork: {
    findUnique: async () => ({ id: 'w1', orderId: 'o1' }),
    update: async (args) => {
      calls.business.push({ model: 'repairWork', args })
      return {}
    },
  },
  repairRework: {
    findUnique: async () => ({ id: 'rw1', orderId: 'o1' }),
    update: async (args) => {
      calls.business.push({ model: 'repairRework', args })
      return {}
    },
  },
  repairQuoteLine: {
    findUnique: async () => ({ id: 'l1', orderId: 'o1' }),
    update: async (args) => {
      calls.business.push({ model: 'repairQuoteLine', args })
      return {}
    },
    create: async (args) => {
      calls.business.push({ model: 'repairQuoteLine.create', args })
      return {}
    },
  },
  repairQuote: {
    findUnique: async () => ({ id: 'q1', orderId: 'o1', issueId: 'i1', status: 'draft' }),
  },
  repairReport: {
    upsert: async (args) => {
      calls.business.push({ model: 'repairReport', args })
      return {}
    },
  },
}

let chatCallCount = 0
let chatShouldThrow = false
let chatResponse = null
const mockChat = {
  chatCompletion: async () => {
    chatCallCount += 1
    if (chatShouldThrow) throw new Error('boom')
    return { text: chatResponse }
  },
}

const mockConfig = {
  repairAi: { enabled: true, requirePaid: false, paidPlans: ['index_99', 'optimize_299'], timeoutMs: 3000 },
  geoLlm: { apiUrl: 'https://x', apiKey: 'k', model: 'qwen-test' },
  albumVision: { apiUrl: 'https://x', apiKey: 'k', model: 'qwen-vl', maxImages: 8 },
}
const mockView = {
  order: { id: 'o1' },
  album: { plate: '京A', modelLine: '速腾', storeName: '测试店' },
  quotes: [
    {
      id: 'q1',
      issueId: 'i1',
      issueTitle: '刹车异响',
      code: 'Q1',
      status: 'draft',
      issued: false,
      scopeText: '检查刹车',
      discovery: '',
      lines: [
        { id: 'l1', name: '刹车', note: '', amount: 100, partFee: 0, laborFee: 100, partBrand: '', plan: '', decision: '' },
      ],
    },
  ],
  work: [
    { id: 'w1', issueId: 'i1', name: '前刹车片更换', status: 'done', evidenceNote: '', images: ['http://img/1.jpg'] },
  ],
  issues: [{ id: 'i1', title: '刹车异响', projects: [] }],
  delivery: { completed: [{ id: 'w1', name: '前刹车片更换', verify: '已完成' }], unprocessed: [], warranty: { period: '', notes: '', conclusion: '' } },
  reworks: [],
}
const mockRepairService = { getRepairView: async () => mockView }
const mockSubService = { getOrCreateSubscription: async () => ({ plan: 'index_99', status: 'active' }) }

// 注入 mock 到 require.cache
function inject(rel, exports) {
  const p = require.resolve(path.join(BACKEND, rel))
  require.cache[p] = { id: p, filename: p, loaded: true, exports }
}
inject('lib/prisma', { prisma: mockPrisma })
inject('lib/dashscope-chat', mockChat)
inject('services/repair-order.service', mockRepairService)
inject('services/merchant-subscription.service', mockSubService)
inject('config', { config: mockConfig, isStagingPublicHost: () => false })

const service = require(path.join(BACKEND, 'services/repair-ai.service'))
const rules = require(path.join(BACKEND, 'utils/repair-ai-rules'))
const { resolveRepairAiCapability } = require(path.join(BACKEND, 'utils/repair-ai-capability'))

let pass = 0
let fail = 0
function assert(cond, msg) {
  if (cond) {
    pass += 1
  } else {
    fail += 1
    console.error('  ✗ ' + msg)
  }
}

async function main() {
  console.log('== config contract ==')
  assert(realConfigMod.config && 'repairAi' in realConfigMod.config, 'config 模块应导出 config.repairAi（防 require 层级回归）')
  assert(realConfigMod.config && 'geoLlm' in realConfigMod.config, 'config 模块应导出 config.geoLlm')

  console.log('== capability ==')
  assert(resolveRepairAiCapability(null, { enabled: false }).reason === 'ai_disabled', 'AC-01 disabled → ai_disabled')
  assert(resolveRepairAiCapability({ plan: 'free', status: 'active' }, { enabled: true, requirePaid: true, paidPlans: ['index_99'] }).entitled === false, 'AC-02 非付费套餐 → entitled false')
  assert(resolveRepairAiCapability({ plan: 'index_99', status: 'active' }, { enabled: true, requirePaid: true, paidPlans: ['index_99'] }).entitled === true, '付费套餐 → entitled true')
  assert(resolveRepairAiCapability({ plan: 'free', status: 'active' }, { enabled: true, requirePaid: false }).entitled === true, 'requirePaid=false → 免费可用')

  console.log('== rules parse ==')
  const parsedQuote = rules.parseModelOutput('quote', JSON.stringify({
    suggestions: [
      { kind: 'quote_name', payload: { lineId: 'l1', currentName: '刹车', suggestedName: '前刹车片更换', reason: 'r' } },
      { kind: 'quote_name', payload: { suggestedName: '' } },
      { kind: 'unknown_kind', payload: {} },
    ],
  }))
  assert(parsedQuote.length === 1, 'quote 非法 kind 与缺字段被过滤，保留 1 条')
  assert(parsedQuote[0].kind === 'quote_name' && parsedQuote[0].payload.suggestedName === '前刹车片更换', 'quote_name 解析正确')

  const parsedWork = rules.parseModelOutput('work', JSON.stringify({
    suggestions: [
      { kind: 'work_evidence', payload: { workId: 'w1', ok: [{ label: 'x', url: 'http://secret' }], missing: [{ label: '缺图', reason: '无' }] } },
    ],
  }))
  assert(parsedWork.length === 1, 'work_evidence 解析保留')
  assert(!JSON.stringify(parsedWork[0].payload).includes('secret'), 'AC-06 work_evidence payload 剥离图片 url')

  console.log('== rules hash ==')
  const c1 = rules.buildStageContext(mockView, 'work', { workId: 'w1' })
  const h1 = rules.buildInputHash('work', c1, { workId: 'w1' })
  const c2 = rules.buildStageContext(Object.assign({}, mockView, { work: [{ id: 'w1', issueId: 'i1', name: '前刹车片更换', status: 'done', evidenceNote: '', images: ['http://img/2.jpg'] }] }), 'work', { workId: 'w1' })
  const h2 = rules.buildInputHash('work', c2, { workId: 'w1' })
  assert(h1 !== h2, 'AC-06 图片变化 → inputHash 变化')
  assert(h1 === rules.buildInputHash('work', c1, { workId: 'w1' }), '同上下文 hash 稳定')

  console.log('== service generate (quote) ==')
  aiStore.length = 0
  calls.business.length = 0
  chatCallCount = 0
  chatShouldThrow = false
  chatResponse = JSON.stringify({ suggestions: [{ kind: 'quote_name', payload: { lineId: 'l1', currentName: '刹车', suggestedName: '前刹车片更换', reason: '规范命名' } }] })

  const res = await service.generateRepairAi('album1', 'quote', { quoteId: 'q1' }, { merchantId: 'm1' })
  assert(res.suggestions.length === 1, '生成返回 1 条建议')
  assert(chatCallCount === 1, '调用模型 1 次')
  assert(calls.business.length === 0, 'AC-04 生成阶段不写任何业务表')
  assert(res.suggestions[0].status === 'suggested', '状态 suggested')
  assert(res.suggestions[0].model === 'qwen-test', 'AC-13 落表含 model')

  console.log('== AC-07 issued quote guard ==')
  const origIssued = mockView.quotes[0].issued
  const origStatus = mockView.quotes[0].status
  mockView.quotes[0].issued = true
  mockView.quotes[0].status = 'issued'
  const issuedRes = await service.generateRepairAi('album1', 'quote', { quoteId: 'q1', force: true }, { merchantId: 'm1' })
  assert(issuedRes.suggestions.length === 0 && issuedRes.reason === 'quote_issued', 'AC-07 已发出报价不产出建议')
  mockView.quotes[0].issued = origIssued
  mockView.quotes[0].status = origStatus

  console.log('== service idempotency ==')
  const res2 = await service.generateRepairAi('album1', 'quote', { quoteId: 'q1' }, { merchantId: 'm1' })
  assert(chatCallCount === 1, 'AC-03 同 hash 非 force 不重调模型')
  assert(res2.suggestions.length === 1, '复用已有建议')

  const res3 = await service.generateRepairAi('album1', 'quote', { quoteId: 'q1', force: true }, { merchantId: 'm1' })
  assert(chatCallCount === 2, 'force 重调模型')
  const staleCount = aiStore.filter((r) => r.status === 'stale').length
  assert(staleCount === 1, 'AC-03 force 后旧记录变 stale')
  assert(res3.suggestions.length === 1, 'force 返回新建议')

  console.log('== service degrade ==')
  chatShouldThrow = true
  const res4 = await service.generateRepairAi('album1', 'quote', { quoteId: 'q1', force: true }, { merchantId: 'm1' })
  assert(res4.suggestions.length === 0, 'AC-05 模型失败返回空建议')
  assert(res4.reason === 'model_failed', 'AC-05 失败带 reason，不抛错')

  console.log('== service accept writeback ==')
  chatShouldThrow = false
  aiStore.length = 0
  chatResponse = JSON.stringify({
    suggestions: [{ kind: 'work_instruction', payload: { workId: 'w1', draft: '已完成前刹车片更换，试车正常。' } }],
  })
  const workRes = await service.generateRepairAi('album1', 'work', { workId: 'w1', kind: 'work_instruction' }, { merchantId: 'm1' })
  assert(workRes.suggestions.length === 1, '生成施工说明建议')
  calls.business.length = 0
  const acc = await service.updateRepairAi('album1', workRes.suggestions[0].id, 'accept', { merchantId: 'm1', actorName: '店员A' })
  assert(acc.status === 'accepted', '采纳后状态 accepted')
  assert(calls.business.length === 1 && calls.business[0].model === 'repairWork', '采纳写回 repairWork.evidenceNote')
  assert(acc.acceptedBy === '店员A', 'AC-13 采纳留痕 acceptedBy')

  console.log(`\n结果：${pass} 通过，${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
