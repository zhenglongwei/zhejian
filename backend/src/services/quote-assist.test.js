const test = require('node:test')
const assert = require('node:assert/strict')

test('直接报价 AI 只把问诊当依据，不伪装成检测结论', async () => {
  const registry = require('../lib/node-ai-review-llm-registry')
  const albumService = require('./service-album.service')
  const capabilityService = require('./node-ai-review.service')
  const dashscope = require('../lib/dashscope-chat')
  const { prisma } = require('../lib/prisma')
  const originals = {
    engines: registry.resolveConfiguredNodeAiReviewEngines,
    loadAlbum: albumService.loadAlbum,
    capability: capabilityService.resolveCapabilityForMerchant,
    chat: dashscope.chatCompletion,
    findUnique: prisma.album.findUnique,
    update: prisma.album.update,
  }
  const album = {
    id: 'quote-inquiry-test',
    merchantId: 'merchant_1',
    vehicleJson: { brand: '大众', series: '朗逸' },
    contentPackageJson: {
      flowVersion: 7,
      flowNodes: [
        { id: 'intake_1', kind: 'intake', sortOrder: 1, content: {} },
        {
          id: 'inquiry_1',
          kind: 'inquiry',
          sortOrder: 2,
          content: {
            chiefComplaint: '转向时有异响',
            symptoms: ['转向异响'],
            assessment: '先核对转向拉杆',
            nextPath: 'quote',
          },
        },
        {
          id: 'inspection_1',
          kind: 'inspection',
          sortOrder: 3,
          status: 'skipped',
          content: {},
          inspectionAdvice: {
            faultAnalysis: '问诊推测的方向',
            inspectOrder: ['检查转向拉杆'],
            imageNotes: [{ note: '不能当成检测照片结论' }],
          },
        },
        {
          id: 'report_1',
          kind: 'inspection_report',
          sortOrder: 4,
          status: 'skipped',
          content: { findings: [{ partName: '旧检测内容', result: '需处理' }] },
        },
        {
          id: 'quote_1',
          kind: 'quote_confirm',
          sortOrder: 5,
          status: 'in_progress',
          content: { lines: [] },
          quoteAssist: { status: 'queued' },
        },
      ],
    },
  }
  const calls = []
  registry.resolveConfiguredNodeAiReviewEngines = () => [{
    id: 'test-engine',
    vendor: 'dashscope',
    protocol: 'dashscope',
    apiUrl: 'https://example.invalid',
    apiKey: 'test',
    model: 'test-model',
  }]
  albumService.loadAlbum = async () => album
  capabilityService.resolveCapabilityForMerchant = async () => ({ entitled: true, llmEnabled: true })
  dashscope.chatCompletion = async (options) => {
    calls.push(options)
    return {
      text: JSON.stringify({
        suggestedLines: [{
          name: '检查并修复转向拉杆',
          note: '',
          kind: 'parts',
          oem: '',
          brand: '',
          economy: '约300-500',
          dealer: '',
          indie: '',
          reason: '根据车主描述，需先核对转向拉杆',
        }],
        omissions: [],
      }),
    }
  }
  prisma.album.findUnique = async () => album
  prisma.album.update = async ({ data }) => {
    if (data.contentPackageJson) album.contentPackageJson = data.contentPackageJson
    return album
  }
  const servicePath = require.resolve('./quote-assist.service')
  delete require.cache[servicePath]
  const { flushQueuedQuoteAssistForAlbum, buildAssistFingerprint } = require(servicePath)
  try {
    await flushQueuedQuoteAssistForAlbum(album.id)
    assert.equal(calls.length, 1)
    const prompt = calls[0].messages[1].content
    const line = prompt.split('\n').find((row) => row.startsWith('Job facts JSON: '))
    assert.ok(line)
    const facts = JSON.parse(line.slice('Job facts JSON: '.length))
    assert.equal(facts.findingsSource, 'inquiry')
    assert.deepEqual(facts.findings, [])
    assert.deepEqual(facts.inquirySymptoms, ['转向异响'])
    assert.equal(facts.inquiryAssessment, '先核对转向拉杆')
    assert.equal(facts.inquiryAdvice.faultAnalysis, '问诊推测的方向')
    assert.deepEqual(facts.inquiryAdvice.inspectOrder, ['检查转向拉杆'])
    assert.equal(facts.inspectionAdvice.faultAnalysis, '')
    assert.deepEqual(facts.inspectionAdvice.imageNotes, [])
    assert.equal(album.contentPackageJson.flowNodes.find((row) => row.kind === 'quote_confirm').quoteAssist.status, 'ready')

    const changed = JSON.parse(JSON.stringify(album))
    changed.contentPackageJson.flowNodes.find((row) => row.kind === 'inquiry').content.symptoms = ['怠速抖动']
    assert.notEqual(
      buildAssistFingerprint(album),
      buildAssistFingerprint(changed),
    )
  } finally {
    registry.resolveConfiguredNodeAiReviewEngines = originals.engines
    albumService.loadAlbum = originals.loadAlbum
    capabilityService.resolveCapabilityForMerchant = originals.capability
    dashscope.chatCompletion = originals.chat
    prisma.album.findUnique = originals.findUnique
    prisma.album.update = originals.update
    delete require.cache[servicePath]
  }
})
