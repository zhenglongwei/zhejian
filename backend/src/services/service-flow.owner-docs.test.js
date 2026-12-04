const test = require('node:test')
const assert = require('node:assert/strict')
const {
  buildOwnerFlowView,
  healFinishReportPackage,
  mergeConfirmPayload,
} = require('./service-flow.service')
const {
  contentOfFlowNode,
  collectQuoteConfirmGaps,
} = require('../../../utils/service-flow-docs')
const {
  buildOwnerPreviewDoc,
  previewAlbumOf,
  workItemsFromFindings,
} = require('../../../utils/owner-preview-doc')

function albumWithFlow(flowNodes) {
  return {
    storeName: '测试店',
    vehicleJson: { plate: '浙A12345', brand: '大众', series: '朗逸' },
    vehicleDisplay: '大众 朗逸',
    contentPackageJson: {
      flowVersion: 6,
      flowNodes,
    },
  }
}

test('单据已发给车主但节点仍 locked/pending：车主仍可见（送达状态为真源）', () => {
  // 真实序列：报价在检测完成的同一会话里发出、商家未整页刷新 → quote 节点在库里仍是 locked
  const view = buildOwnerFlowView(
    albumWithFlow([
      {
        id: 'intake_1',
        kind: 'intake',
        title: '接车',
        sortOrder: 1,
        status: 'pending',
        content: {
          chiefComplaint: '到店检查异响',
          pendingImages: [{ url: 'https://cdn.example.com/intake-front.jpg' }],
        },
        document: { docType: 'intake_confirm', status: 'delivered' },
      },
      {
        id: 'quote_1',
        kind: 'quote_confirm',
        title: '方案确认',
        sortOrder: 4,
        status: 'locked',
        document: {
          docType: 'quote_confirm',
          status: 'pending_confirm',
          payload: { lines: [{ name: '更换前刹车片', amount: 480 }] },
        },
      },
    ]),
    [],
  )
  const intake = view.docs.find((row) => row && row.kind === 'intake')
  assert.ok(intake)
  assert.equal(intake.locked, false)
  const quote = view.docs.find((row) => row && row.kind === 'quote_confirm')
  assert.ok(quote)
  assert.equal(quote.locked, false)
  assert.equal(quote.needsConfirm, true)
})

test('直接报价时车主不看问诊和已跳过的检测报告', () => {
  const view = buildOwnerFlowView(
    albumWithFlow([
      { id: 'inquiry_1', kind: 'inquiry', sortOrder: 1, status: 'completed', content: { chiefComplaint: '左前门划痕' } },
      { id: 'inspection_1', kind: 'inspection', sortOrder: 2, status: 'skipped', content: {} },
      { id: 'report_1', kind: 'inspection_report', sortOrder: 3, status: 'skipped', content: {}, document: { docType: 'inspection_report', status: 'draft' } },
      { id: 'quote_1', kind: 'quote_confirm', sortOrder: 4, status: 'in_progress', content: {}, document: { docType: 'quote_confirm', status: 'pending_confirm', payload: { lines: [{ name: '局部补漆', amount: 500 }] } } },
    ]),
    [],
  )
  assert.equal(view.docs.some((row) => row.kind === 'inquiry'), false)
  assert.equal(view.docs.some((row) => row.kind === 'inspection_report'), false)
  assert.equal(view.docs.some((row) => row.kind === 'quote_confirm'), true)
})

test('问诊可直接报价，并在报价发出前改回继续检测', async () => {
  const { completeFlowNode } = require('./service-flow.service')
  const { buildStandardFlowNodes } = require('../../../constants/service-flow-nodes')
  const albumService = require('./service-album.service')
  const { prisma } = require('../lib/prisma')
  const flowNodes = buildStandardFlowNodes()
  const intake = flowNodes.find((row) => row.kind === 'intake')
  intake.status = 'completed'
  intake.document = { ...intake.document, status: 'delivered' }
  const inquiry = flowNodes.find((row) => row.kind === 'inquiry')
  inquiry.status = 'in_progress'
  const quote = flowNodes.find((row) => row.kind === 'quote_confirm')
  quote.content = { ...quote.content, lines: [{ name: '左前门局部补漆', amount: 500 }] }
  const album = {
    id: 'inquiry-flow-test',
    vehicleJson: {},
    contentPackageJson: { flowVersion: 7, flowNodes },
  }
  const originals = {
    loadAlbum: albumService.loadAlbum,
    assertMerchantAlbum: albumService.assertMerchantAlbum,
    assertAlbumContentEditable: albumService.assertAlbumContentEditable,
    mapNodesForView: albumService.mapNodesForView,
    findUnique: prisma.album.findUnique,
    update: prisma.album.update,
  }
  albumService.loadAlbum = async () => album
  albumService.assertMerchantAlbum = () => {}
  albumService.assertAlbumContentEditable = () => {}
  albumService.mapNodesForView = (current) => (current.contentPackageJson.flowNodes || [])
    .slice()
    .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
  prisma.album.findUnique = async () => album
  prisma.album.update = async ({ data }) => {
    if (data.contentPackageJson) album.contentPackageJson = data.contentPackageJson
    return album
  }
  const complete = (nextPath) => completeFlowNode(
    album.id,
    'store_1',
    inquiry.id,
    {
      content: {
        chiefComplaint: '左前门有划痕',
        symptoms: [],
        assessment: '外观损伤，可局部补漆',
        nextPath,
      },
      nextPath,
    },
    'merchant_1',
  )
  try {
    await assert.rejects(
      completeFlowNode(album.id, 'store_1', inquiry.id, { content: { chiefComplaint: '', nextPath: 'quote' } }, 'merchant_1'),
      /先写车主描述/,
    )
    await complete('quote')
    let nodes = album.contentPackageJson.flowNodes
    assert.equal(nodes.find((row) => row.kind === 'inquiry').status, 'completed')
    assert.equal(nodes.find((row) => row.kind === 'inspection').status, 'skipped')
    assert.equal(nodes.find((row) => row.kind === 'inspection_report').status, 'skipped')
    assert.equal(nodes.find((row) => row.kind === 'quote_confirm').status, 'in_progress')
    assert.equal(nodes.find((row) => row.kind === 'quote_confirm').document.status, 'draft')

    await complete('inspect')
    nodes = album.contentPackageJson.flowNodes
    assert.equal(nodes.find((row) => row.kind === 'inspection').status, 'in_progress')
    assert.equal(nodes.find((row) => row.kind === 'inspection_report').status, 'locked')
    assert.equal(nodes.find((row) => row.kind === 'quote_confirm').status, 'locked')
    assert.equal(nodes.find((row) => row.kind === 'quote_confirm').content.lines[0].name, '左前门局部补漆')
  } finally {
    albumService.loadAlbum = originals.loadAlbum
    albumService.assertMerchantAlbum = originals.assertMerchantAlbum
    albumService.assertAlbumContentEditable = originals.assertAlbumContentEditable
    albumService.mapNodesForView = originals.mapNodesForView
    prisma.album.findUnique = originals.findUnique
    prisma.album.update = originals.update
  }
})

test('车主维修工单：封存 workItems 为空时回落施工记录图和说明', () => {
  const view = buildOwnerFlowView(
    albumWithFlow([
      {
        id: 'work_1',
        kind: 'work',
        title: '维修工单',
        sortOrder: 4,
        status: 'completed',
        content: {
          findings: [
            {
              partName: '右前门',
              caption: '补漆并更换饰条',
              brand: '原厂',
              images: [{ url: 'https://cdn.example.com/work-door.jpg' }],
            },
          ],
          workerName: '张工',
          finishedAt: '2026-11-01',
        },
        document: {
          docType: 'work',
          status: 'completed',
          payload: {
            workItems: [],
            workerName: '张工',
          },
        },
      },
    ]),
    [],
  )
  const work = view.docs.find((row) => row && row.kind === 'work')
  assert.ok(work)
  assert.equal(work.locked, false)
  assert.equal(work.items.length, 1)
  assert.equal(work.items[0].name, '右前门')
  assert.equal(work.items[0].note, '补漆并更换饰条')
  assert.equal(work.items[0].brand, '原厂')
  assert.equal(work.items[0].images.length, 1)
  assert.match(work.items[0].images[0].url, /work-door\.jpg/)

  const expected = buildOwnerPreviewDoc({
    family: 'work',
    album: previewAlbumOf(albumWithFlow([])),
    workItems: workItemsFromFindings([
      {
        partName: '右前门',
        caption: '补漆并更换饰条',
        brand: '原厂',
        images: [{ url: 'https://cdn.example.com/work-door.jpg' }],
      },
    ]),
  }).doc
  assert.equal(work.items[0].name, expected.items[0].name)
  assert.equal(work.items[0].note, expected.items[0].note)
  assert.equal(work.items[0].brand, expected.items[0].brand)
  assert.equal(work.items[0].images[0].url, expected.items[0].images[0].url)
})

test('车主交车报告：只读已生成正文', () => {
  const payload = {
    acceptanceItems: [
      { id: 'acc_1', kind: 'work', name: '右前门', note: '自然光下无明显色差', result: 'pass' },
      {
        id: 'exterior',
        kind: 'exterior',
        name: '外观',
        note: '整车外观无磕碰，漆面干净',
        result: 'pass',
        images: [
          { url: 'https://cdn.example.com/finish-front.jpg' },
          { url: 'https://cdn.example.com/finish-side.jpg' },
        ],
      },
    ],
    workItems: [{ name: '右前门', note: '补漆并更换饰条', amount: 800 }],
    warrantyPeriod: '12 个月',
    warrantyNotes: '不含事故损伤',
    delivererName: '李店长',
    workDurationMinutes: 150,
    finishedAt: '2026-11-17 09:42',
    totalAmount: 800,
  }
  const view = buildOwnerFlowView(
    albumWithFlow([
      {
        id: 'repair_1',
        kind: 'repair_report',
        title: '交车报告',
        sortOrder: 6,
        status: 'in_progress',
        content: payload,
        document: {
          docType: 'repair_report',
          status: 'pending_confirm',
        },
      },
    ]),
    [],
  )
  const repair = view.docs.find((row) => row && row.kind === 'repair_report')
  assert.ok(repair)
  assert.equal(repair.acceptanceItems.length, 2)
  assert.equal(repair.acceptanceItems[0].name, '右前门')
  assert.equal(repair.acceptanceItems[0].resultLabel, '合格')
  // 外观固定最后一行，图挂在这一行上
  assert.equal(repair.acceptanceItems[1].name, '外观')
  assert.equal(repair.acceptanceItems[1].kind, 'exterior')
  assert.equal(repair.acceptanceItems[1].images.length, 2)
  assert.equal(repair.workItems.length, 1)
  assert.equal(repair.workItems[0].name, '右前门')
  assert.equal(Number(repair.workItems[0].amount), 800)
  assert.equal(repair.warrantyNotes, '不含事故损伤')
  assert.equal(repair.signName, '李店长')
  // 交车凭证：整车照、施工时长、交车时间，不再有合计
  assert.deepEqual(
    repair.exteriorImages.map((row) => row.url),
    ['https://cdn.example.com/finish-front.jpg', 'https://cdn.example.com/finish-side.jpg'],
  )
  assert.equal(repair.workDurationText, '约 2.5 小时')
  assert.equal(repair.signAtLabel, '交车时间')
  assert.equal(repair.signAt, '11月17日 09:42')
  assert.equal(repair.totalAmountLabel, '')
  assert.deepEqual(repair.reportLinks, [])

  const expected = buildOwnerPreviewDoc({
    family: 'finish',
    album: previewAlbumOf(albumWithFlow([])),
    workItems: payload.workItems,
    acceptanceItems: payload.acceptanceItems,
    warrantyPeriod: payload.warrantyPeriod,
    warrantyNotes: payload.warrantyNotes,
    workDurationMinutes: payload.workDurationMinutes,
    signName: payload.delivererName,
    signAt: repair.signAt,
  }).doc
  assert.deepEqual(
    repair.acceptanceItems.map((row) => row.name),
    expected.acceptanceItems.map((row) => row.name),
  )
  assert.deepEqual(
    repair.acceptanceItems.map((row) => row.images.map((img) => img.url)),
    expected.acceptanceItems.map((row) => row.images.map((img) => img.url)),
  )
})

test('旧册薄报告：主诉从 inspection_report.content 读取（payload 为空）', () => {
  const pkg = {
    flowVersion: 6,
    flowNodes: [
      {
        id: 'inspect_report_1',
        kind: 'inspection_report',
        status: 'delivered',
        content: { chiefComplaint: '右前门剐蹭，需局部补漆' },
        document: { docType: 'inspection_report', status: 'delivered', payload: {} },
      },
      {
        id: 'work_1',
        kind: 'work',
        status: 'completed',
        content: {
          findings: [{ partName: '右前门', caption: '补漆并更换饰条', brand: '原厂' }],
        },
      },
      {
        id: 'delivery_1',
        kind: 'delivery_photos',
        status: 'completed',
        content: {
          acceptanceItems: [
            { id: 'acc_1', kind: 'work', name: '右前门', note: '自然光下无明显色差', result: 'pass' },
          ],
          warrantyPeriod: '12 个月',
          delivererName: '李店长',
        },
      },
      {
        id: 'repair_1',
        kind: 'repair_report',
        document: {
          docType: 'repair_report',
          status: 'pending_confirm',
          payload: {},
        },
      },
    ],
  }
  const { pkg: next, changed } = healFinishReportPackage(pkg)
  assert.equal(changed, true)
  const report = next.flowNodes.find((row) => row.kind === 'repair_report')
  assert.equal(contentOfFlowNode(report).chiefComplaint, '右前门剐蹭，需局部补漆')
})

test('旧册交车报告缺验收清单：heal 只修补 content，交车凭证现场补回整车照', () => {
  const pkg = {
    flowVersion: 6,
    flowNodes: [
      {
        id: 'work_1',
        kind: 'work',
        status: 'completed',
        content: {
          findings: [{ id: 'f1', partName: '右前门补漆', images: [{ url: 'work.jpg' }] }],
        },
      },
      {
        id: 'delivery_1',
        kind: 'delivery_photos',
        status: 'completed',
        content: {
          warrantyPeriod: '12 个月',
          delivererName: '李店长',
          acceptanceItems: [
            { id: 'acc_1', kind: 'work', name: '右前门补漆', note: '自然光下无色差', result: 'pass' },
            { id: 'ext_1', kind: 'exterior', name: '外观', images: [{ url: 'exterior.jpg' }] },
          ],
        },
        document: { status: 'confirmed' },
      },
      {
        id: 'repair_1',
        kind: 'repair_report',
        content: {
          workItems: [{ name: '右前门补漆', images: [{ url: 'work.jpg' }] }],
          warrantyPeriod: '12 个月',
          delivererName: '李店长',
        },
        document: {
          docType: 'repair_report',
          status: 'pending_confirm',
          payload: {},
          renderDoc: {
            family: 'finish',
            revision: 2,
            frozenAt: '2026-11-17T00:00:00.000Z',
            doc: { rows: [] },
            quoteLines: [],
            hasBody: true,
          },
        },
      },
    ],
  }
  const { pkg: next, changed } = healFinishReportPackage(pkg)
  assert.equal(changed, true)
  const report = next.flowNodes.find((row) => row.kind === 'repair_report')
  const body = contentOfFlowNode(report)
  const exterior = body.acceptanceItems.find((row) => row.kind === 'exterior')
  assert.ok(exterior)
  assert.equal(exterior.images[0].url, 'exterior.jpg')
  // 交车报告不再读冻结快照，heal 也不重写它
  assert.equal(report.document.renderDoc.revision, 2)
  assert.deepEqual(report.document.renderDoc.doc.rows, [])
  // 车主端凭证从 content 现场构建：整车照与相关报告入口都在
  const view = buildOwnerFlowView(albumWithFlow(next.flowNodes), [])
  const repair = view.docs.find((row) => row && row.kind === 'repair_report')
  assert.ok(repair)
  assert.equal(repair.exteriorImages[0].url, 'exterior.jpg')
  assert.deepEqual(
    repair.reportLinks.map((row) => row.title),
    ['维修工单'],
  )
})

test('车主接车报告：已发出但只留了留证时仍有入店照片', () => {
  const view = buildOwnerFlowView(
    albumWithFlow([
      {
        id: 'intake_1',
        kind: 'intake',
        title: '接车',
        status: 'completed',
        content: {
          chiefComplaint: '地面有油迹',
          pendingImages: [{ url: 'https://cdn.example.com/intake-front.jpg' }],
        },
        document: {
          docType: 'intake_confirm',
          status: 'delivered',
          payload: {},
        },
      },
    ]),
    [],
  )
  const intake = view.docs.find((row) => row && row.kind === 'intake')
  assert.ok(intake)
  assert.equal(intake.locked, false)
  assert.equal(intake.photos.length, 1)
  assert.match(intake.photos[0].url, /intake-front/)
})

test('接车报告：商家定稿预览与车主打开同一份图和诉求', () => {
  const { buildIntakePreviewFromContent } = require('../../../utils/owner-preview-doc')
  const content = {
    chiefComplaint: '过坎异响',
    photos: [{ url: 'https://cdn.example.com/intake-a.jpg' }],
    pendingImages: [{ url: 'https://cdn.example.com/intake-a.jpg' }],
    belongings: '雨伞',
    receiverName: '王师傅',
    receivedAt: '2026-11-03',
  }
  const album = albumWithFlow([])
  const merchant = buildIntakePreviewFromContent(content, album, {
    issued: true,
    mileageText: '里程 12,000 km',
  })
  const view = buildOwnerFlowView(
    albumWithFlow([
      {
        id: 'intake_1',
        kind: 'intake',
        status: 'completed',
        content,
        document: { docType: 'intake_confirm', status: 'delivered', payload: {} },
      },
    ]),
    [],
  )
  const owner = view.docs.find((row) => row && row.kind === 'intake')
  assert.ok(owner)
  assert.equal(owner.chiefComplaint, merchant.doc.chiefComplaint)
  assert.equal(owner.photos.length, merchant.doc.photos.length)
  assert.equal(owner.photos[0].url, merchant.doc.photos[0].url)
  assert.equal(owner.belongings, merchant.doc.belongings)
  assert.equal(owner.signName, merchant.doc.signName)
})

test('旧册已发出接车：heal 把留证收回定稿 photos', () => {
  const pkg = {
    flowVersion: 6,
    flowNodes: [
      {
        id: 'intake_1',
        kind: 'intake',
        status: 'completed',
        content: {
          pendingImages: [{ url: 'https://cdn.example.com/intake-heal.jpg' }],
        },
        document: { status: 'delivered', payload: {} },
      },
    ],
  }
  const { pkg: next, changed } = healFinishReportPackage(pkg)
  assert.equal(changed, true)
  const intake = next.flowNodes.find((row) => row.kind === 'intake')
  assert.equal(intake.content.photos.length, 1)
  assert.match(intake.content.photos[0].url, /intake-heal/)
})

test('信封模式下车主确认：方案在节点 content，确认校验能读到（回归：请至少填写一行方案项目）', () => {
  // 真实序列：商家发送报价后 document.payload 被信封模式清空，方案只留在 content.lines
  const node = {
    id: 'quote_1',
    kind: 'quote_confirm',
    status: 'in_progress',
    content: {
      lines: [
        { name: '拆检', amount: 0 },
        { name: '刹车片更换', amount: 300 },
      ],
    },
    document: { docType: 'quote_confirm', status: 'pending_confirm', payload: {} },
  }
  const merged = mergeConfirmPayload(node, {})
  assert.equal(merged.lines.length, 2)
  assert.deepEqual(collectQuoteConfirmGaps(merged), [])

  // 确认动作不改方案内容：前端传来的空编辑行不得盖掉商家方案
  const mergedWithBlank = mergeConfirmPayload(node, { lines: [{ name: '', amount: '' }] })
  assert.equal(mergedWithBlank.lines.length, 2)
  assert.deepEqual(collectQuoteConfirmGaps(mergedWithBlank), [])
})

