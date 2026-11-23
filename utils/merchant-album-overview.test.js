const test = require('node:test')
const assert = require('node:assert/strict')
const { buildMerchantAlbumOverview, buildMerchantDocBrief } = require('./merchant-album-overview')

function node(partial) {
  return {
    id: partial.kind,
    status: 'completed',
    sortOrder: partial.sortOrder,
    photoCount: 0,
    previewImages: [],
    ...partial,
  }
}

test('施工中的详情用真实车牌和五张单据', () => {
  const view = buildMerchantAlbumOverview(
    {
      vehicle: { plate: '粤B7K52M', brand: '宝马', series: '3系', modelYear: '2021', mileage: 68420 },
      userPhone: '13700002021',
      userPhoneDisplay: '137****2021',
      createdAt: '2026-10-11T01:00:00.000Z',
    },
    [
      node({ kind: 'intake', sortOrder: 0, photoCount: 4 }),
      node({ kind: 'inspection', sortOrder: 1, content: { findings: [{ result: '状态良好' }, { result: '需处理' }] } }),
      node({
        kind: 'inspection_report',
        sortOrder: 2,
        content: { findings: [{ result: '状态良好' }, { result: '需处理' }] },
        document: { status: 'delivered' },
      }),
      node({
        kind: 'quote_confirm',
        sortOrder: 3,
        content: { lines: [{ amount: 2860 }] },
        document: { status: 'confirmed' },
      }),
      node({
        id: 'work',
        kind: 'work',
        sortOrder: 4,
        status: 'in_progress',
        photoCount: 4,
        content: { findings: [{ partName: '气门室盖垫' }] },
        previewImages: [{ url: 'https://example.com/a.jpg', caption: '施工前' }],
      }),
      node({ id: 'delivery', kind: 'delivery_photos', sortOrder: 5, status: 'locked' }),
      node({ id: 'repair', kind: 'repair_report', sortOrder: 6, status: 'locked', document: { status: 'draft' } }),
    ],
    new Date('2026-10-11T04:30:00.000Z'),
  )
  assert.equal(view.plate, '粤B·7K52M')
  assert.equal(view.pill.text, '施工中')
  assert.equal(view.vehicleName, '宝马 3系 2021款')
  assert.equal(view.quick, '粤B·7K52M · 68,420 km')
  assert.match(view.meta, /137 \*\*\*\* 2021/)
  assert.deepEqual(
    view.docs.map((doc) => `${doc.title}:${doc.label}`),
    ['接车报告:已发出', '检测报告:已完成', '报价单:已确认', '维修工单:施工中'],
  )
  assert.equal(view.rows[2].detail, '¥2,860 · 已确认')
  assert.equal(view.rows[3].state, 'current')
  assert.equal(view.rows[3].shots.length, 1)
  assert.equal(view.rows[4].state, 'todo')
  assert.equal(view.action, '补充施工记录')
  assert.equal(view.timelineRows.map((row) => row.title).join(','), '接车建档,全面检测,首次报价,维修施工,完工交车')
})

test('补充报价节点存在即出现在全过程留证，只有撤销才移除', () => {
  const album = { vehicle: { plate: '粤B7K52M', brand: '宝马', series: '3系' } }
  const base = [
    node({ kind: 'intake', sortOrder: 0, photoCount: 3 }),
    node({ kind: 'inspection', sortOrder: 1 }),
    node({ kind: 'inspection_report', sortOrder: 2, document: { status: 'delivered' } }),
    node({
      kind: 'quote_confirm',
      sortOrder: 3,
      content: { lines: [{ name: '下摆臂胶套', amount: 1400 }] },
      document: { status: 'confirmed' },
    }),
    node({
      id: 'work',
      kind: 'work',
      sortOrder: 4,
      status: 'in_progress',
      photoCount: 9,
      content: { findings: [{ partName: '下摆臂胶套' }] },
    }),
    node({ id: 'delivery', kind: 'delivery_photos', sortOrder: 6, status: 'locked' }),
    node({ id: 'repair', kind: 'repair_report', sortOrder: 7, status: 'locked' }),
  ]
  const blank = buildMerchantAlbumOverview(album, [
    ...base.slice(0, 5),
    node({
      id: 'addon',
      kind: 'quote_confirm',
      sortOrder: 5,
      status: 'in_progress',
      insertedReason: 'addon',
      content: { lines: [{ name: '' }], discovery: { images: [], note: '' } },
      document: { status: 'draft' },
    }),
    ...base.slice(5),
  ])
  assert.equal(
    blank.timelineRows.map((row) => row.title).join(','),
    '接车建档,全面检测,首次报价,维修施工,补充报价,完工交车',
  )
  assert.equal(blank.timelineRows[3].mark, '进行中')
  assert.equal(blank.timelineRows[4].title, '补充报价')
  assert.equal(blank.timelineRows[4].index, 5)
  assert.equal(blank.action, '补充施工记录')
  const named = buildMerchantAlbumOverview(album, [
    ...base.slice(0, 5),
    node({
      id: 'addon',
      kind: 'quote_confirm',
      sortOrder: 5,
      status: 'in_progress',
      insertedReason: 'addon',
      content: { lines: [{ name: '下摆臂胶套', amount: 380 }] },
      document: { status: 'draft' },
    }),
    ...base.slice(5),
  ])
  assert.equal(named.timelineRows.map((row) => row.title).join(','), '接车建档,全面检测,首次报价,维修施工,补充报价,完工交车')
})

test('补充报价节点存在即出现，未撤销前挡住交车', () => {
  const view = buildMerchantAlbumOverview(
    { vehicle: { plate: '粤B7K52M', brand: '宝马', series: '3系' } },
    [
      node({ kind: 'intake', sortOrder: 0, photoCount: 3 }),
      node({ kind: 'inspection', sortOrder: 1 }),
      node({ kind: 'inspection_report', sortOrder: 2, document: { status: 'delivered' } }),
      node({
        kind: 'quote_confirm',
        sortOrder: 3,
        content: { lines: [{ name: '下摆臂胶套', amount: 1400 }] },
      document: { status: 'confirmed' },
      }),
      node({
        id: 'work',
        kind: 'work',
        sortOrder: 4,
        status: 'completed',
        photoCount: 9,
        content: { findings: [{ partName: '下摆臂胶套' }] },
      }),
      node({
        id: 'addon',
        kind: 'quote_confirm',
        sortOrder: 5,
        status: 'in_progress',
        insertedReason: 'addon',
        content: { lines: [{ name: '' }] },
        document: { status: 'draft' },
      }),
      node({ id: 'delivery', kind: 'delivery_photos', sortOrder: 6, status: 'locked' }),
      node({ id: 'repair', kind: 'repair_report', sortOrder: 7, status: 'locked' }),
    ],
  )
  assert.equal(view.timelineRows.find((row) => row.state === 'current').title, '补充报价')
  assert.equal(view.timelineRows.find((row) => row.title === '维修施工').mark, '已完成')
  assert.equal(view.pill.text, '进行中')
  assert.equal(view.timelineRows.some((row) => row.title === '补充报价'), true)
})

test('单据简要层用真实项目，未确认不盖存证章', () => {
  const album = {
    storeName: '驰援汽车服务中心',
    serviceName: '发动机渗油维修',
    vehicle: { plate: '粤B7K52M', brand: '宝马', series: '3系', mileage: 68420 },
  }
  const nodes = [
    node({
      kind: 'inspection_report',
      sortOrder: 2,
      content: {
        findings: [{ partName: '气门室盖垫', result: '需处理' }],
      },
      document: {
        status: 'delivered',
      },
    }),
    node({
      kind: 'quote_confirm',
      sortOrder: 3,
      content: {
        lines: [{ name: '更换气门室盖垫', amount: 1680 }, { name: '施工服务费', amount: 600 }],
      },
      document: {
        status: 'draft',
      },
    }),
    node({ id: 'work', kind: 'work', sortOrder: 4, status: 'locked' }),
  ]
  const report = buildMerchantDocBrief(album, nodes, '检测报告')
  assert.equal(report.lines[0].name, '气门室盖垫')
  assert.equal(report.lines[0].amount, '')
  assert.equal(report.sealed, true)
  assert.equal(report.vehicleLine, '粤B·7K52M / 68,420km')
  const quote = buildMerchantDocBrief(album, nodes, '报价单')
  assert.equal(quote.totalText, '¥2,280')
  assert.equal(quote.sealed, false)
  assert.equal(quote.canSend, true)
  const pending = buildMerchantDocBrief(album, nodes, '交车报告')
  assert.equal(pending.emptyText, '还没有这份内容')
  assert.equal(pending.sealed, false)
  assert.equal(pending.canSend, false)
})

test('交车已发给车主时，详情底栏写待客户确认', () => {
  const view = buildMerchantAlbumOverview(
    { vehicle: { plate: '粤B12345', brand: '大众', series: '高尔夫' } },
    [
      node({ kind: 'intake', sortOrder: 0, status: 'completed' }),
      node({ kind: 'inspection', sortOrder: 1, status: 'completed' }),
      node({
        kind: 'inspection_report',
        sortOrder: 2,
        status: 'completed',
        document: { status: 'delivered' },
      }),
      node({
        kind: 'quote_confirm',
        sortOrder: 3,
        status: 'completed',
        content: { lines: [{ name: '下摆臂胶套', amount: 1400 }] },
      document: { status: 'confirmed' },
      }),
      node({
        id: 'work',
        kind: 'work',
        sortOrder: 4,
        status: 'completed',
        content: { findings: [{ partName: '下摆臂胶套' }] },
      }),
      node({ id: 'delivery', kind: 'delivery_photos', sortOrder: 5, status: 'completed' }),
      node({
        id: 'repair',
        kind: 'repair_report',
        sortOrder: 6,
        status: 'in_progress',
        document: { status: 'pending_confirm' },
      }),
    ],
  )
  assert.equal(view.action, '待客户确认')
  assert.equal(view.pill.text, '交车中')
})

test('时间线只摘这一步自己的分析，交车不借用施工的补拍提示', () => {
  const view = buildMerchantAlbumOverview(
    { vehicle: { plate: '粤B12345', brand: '大众', series: '高尔夫' } },
    [
      node({ kind: 'intake', sortOrder: 0, status: 'completed' }),
      node({ kind: 'inspection', sortOrder: 1, status: 'completed' }),
      node({ kind: 'inspection_report', sortOrder: 2, status: 'completed', document: { status: 'delivered' } }),
      node({
        kind: 'quote_confirm',
        sortOrder: 3,
        status: 'completed',
        content: { lines: [{ name: '下摆臂胶套', amount: 1400 }] },
      document: { status: 'confirmed' },
      }),
      node({
        id: 'work',
        kind: 'work',
        sortOrder: 4,
        status: 'completed',
        workAdvice: {
          status: 'ready',
          gaps: [{ kind: 'missing', title: '侧裙', body: '报价里的侧裙，施工没有做。' }],
          items: [],
        },
        content: { findings: [{ id: 'f1', partName: '下摆臂胶套', caption: '已经更换' }] },
      }),
      node({
        id: 'delivery',
        kind: 'delivery_photos',
        sortOrder: 5,
        status: 'in_progress',
        aiReview: { suggestions: [{ title: '侧裙/车门下沿修复近景' }] },
        deliveryAdvice: {
          status: 'ready',
          repair: { title: '这次维修', body: '已完成下摆臂胶套更换。' },
          warranty: { title: '质保', body: '质保期为1年。' },
          care: { title: '用车', body: '新喷漆部位避免高压水枪。' },
        },
      }),
      node({ id: 'repair', kind: 'repair_report', sortOrder: 6, status: 'in_progress', document: { status: 'draft' } }),
    ],
  )
  const work = view.timelineRows.find((row) => row.title === '维修施工')
  const finish = view.timelineRows.find((row) => row.title === '完工交车')
  assert.equal(work.state, 'done')
  assert.equal(work.advice, '')
  assert.equal(finish.advice, '')
})

test('已经写上或只是告知的意见不进时间线', () => {
  const view = buildMerchantAlbumOverview(
    { vehicle: { plate: '粤B12345' } },
    [
      node({
        kind: 'intake',
        sortOrder: 0,
        status: 'completed',
        intakeAdvice: { status: 'ready', covered: true, risks: [], fixes: [] },
      }),
      node({ kind: 'inspection', sortOrder: 1, status: 'completed' }),
      node({ kind: 'inspection_report', sortOrder: 2, status: 'completed', document: { status: 'delivered' } }),
      node({
        kind: 'quote_confirm',
        sortOrder: 3,
        status: 'completed',
        content: { lines: [{ name: '下摆臂胶套', amount: 1400 }] },
      document: { status: 'confirmed' },
      }),
      node({
        id: 'work',
        kind: 'work',
        sortOrder: 4,
        status: 'completed',
        workAdvice: {
          status: 'ready',
          gaps: [],
          items: [{ id: 'f1', partName: '下摆臂胶套', body: '已经更换胶套。' }],
        },
        content: { findings: [{ id: 'f1', partName: '下摆臂胶套', caption: '已经更换胶套。' }] },
      }),
      node({
        kind: 'delivery_photos',
        sortOrder: 5,
        status: 'in_progress',
        deliveryAdvice: { status: 'ready', repair: { body: '已完成下摆臂胶套更换。' } },
      }),
      node({ kind: 'repair_report', sortOrder: 6, status: 'in_progress', document: { status: 'draft' } }),
    ],
  )
  const intake = view.timelineRows.find((row) => row.title === '接车建档')
  const work = view.timelineRows.find((row) => row.title === '维修施工')
  const finish = view.timelineRows.find((row) => row.title === '完工交车')
  assert.equal(intake.advice, '')
  assert.equal(work.advice, '')
  assert.equal(finish.advice, '')
})

test('横排单据按节点区分首次、历次补充报价与施工', () => {
  const album = { vehicle: { plate: '粤B12345' } }
  const nodes = [
    node({
      id: 'q0',
      kind: 'quote_confirm',
      sortOrder: 1,
      content: { lines: [{ name: '首次报价项目', amount: 400 }] },
      document: { status: 'confirmed' },
    }),
    node({
      id: 'w0',
      kind: 'work',
      sortOrder: 2,
      content: { findings: [{ partName: '首次施工项目' }] },
    }),
    node({
      id: 'q1',
      kind: 'quote_confirm',
      sortOrder: 3,
      insertedReason: 'addon',
      content: { lines: [{ name: '第一次补充项目', amount: 100 }] },
      document: { status: 'confirmed' },
    }),
    node({
      id: 'q2',
      kind: 'addon_quote_confirm',
      sortOrder: 4,
      insertedReason: 'addon',
      content: { lines: [{ name: '第二次补充项目', amount: 400 }] },
      document: { status: 'confirmed' },
    }),
    node({
      id: 'w1',
      kind: 'work',
      sortOrder: 5,
      insertedReason: 'addon',
      content: { findings: [{ partName: '补充施工项目' }] },
    }),
  ]
  const view = buildMerchantAlbumOverview(album, nodes)
  assert.deepEqual(
    view.docs.map((doc) => [doc.title, doc.nodeId]),
    [
      ['报价单', 'q0'],
      ['维修工单', 'w0'],
      ['补充报价单', 'q1'],
      ['补充报价单', 'q2'],
      ['补充施工', 'w1'],
    ],
  )
  const first = buildMerchantDocBrief(album, nodes, '报价单', 'q0')
  const addon1 = buildMerchantDocBrief(album, nodes, '补充报价单', 'q1')
  const addon2 = buildMerchantDocBrief(album, nodes, '补充报价单', 'q2')
  assert.equal(first.lines[0].name, '首次报价项目')
  assert.equal(first.totalText, '¥400')
  assert.equal(addon1.lines[0].name, '第一次补充项目')
  assert.equal(addon1.totalText, '¥100')
  assert.equal(addon1.nodeId, 'q1')
  assert.equal(addon1.stageKey, 'quote')
  assert.equal(addon2.lines[0].name, '第二次补充项目')
  assert.equal(addon2.totalText, '¥400')
  assert.equal(addon2.nodeId, 'q2')
  const work = buildMerchantDocBrief(album, nodes, '补充施工', 'w1')
  assert.equal(work.lines[0].name, '补充施工项目')
  assert.equal(work.totalText, '')
  assert.equal(work.nodeId, 'w1')
  assert.equal(work.stageKey, 'work')
})

test('车主确认交车后时间线末补一条客户评价，未评价时给邀请动作', () => {
  const nodes = [
    node({ kind: 'intake', sortOrder: 0, photoCount: 2 }),
    node({ kind: 'work', sortOrder: 1, content: { findings: [{ partName: '刹车片' }] } }),
    node({ id: 'repair', kind: 'repair_report', sortOrder: 2, document: { status: 'confirmed' } }),
  ]
  const pending = buildMerchantAlbumOverview({ vehicle: { plate: '粤B7K52M' } }, nodes)
  const pendingRow = pending.timelineRows[pending.timelineRows.length - 1]
  assert.equal(pendingRow.key, 'review')
  assert.equal(pendingRow.title, '客户评价')
  assert.equal(pendingRow.index, pending.timelineRows.length)
  assert.equal(pendingRow.state, 'current')
  assert.equal(pendingRow.invite, true)
  assert.equal(pendingRow.mark, '待评价')

  const reviewed = buildMerchantAlbumOverview(
    {
      vehicle: { plate: '粤B7K52M' },
      reviewBrief: { reviewed: true, reviewId: 'rev-1', overallScore: 4.5, replied: true },
    },
    nodes,
  )
  const reviewedRow = reviewed.timelineRows[reviewed.timelineRows.length - 1]
  assert.equal(reviewedRow.state, 'done')
  assert.equal(reviewedRow.mark, '已评价')
  assert.equal(reviewedRow.invite, false)
  assert.equal(reviewedRow.reviewId, 'rev-1')
  assert.equal(reviewedRow.detail, '综合 4.5 星 · 门店已回复')

  const notDelivered = buildMerchantAlbumOverview(
    { vehicle: { plate: '粤B7K52M' } },
    nodes.map((row) =>
      row.kind === 'repair_report' ? { ...row, document: { status: 'pending_confirm' } } : row,
    ),
  )
  assert.equal(notDelivered.timelineRows.some((row) => row.key === 'review'), false)
})

test('时间线已完成行带真实完结时刻，缺时间的留空回落状态词', () => {
  const nodes = [
    node({ kind: 'intake', sortOrder: 0, updatedAt: new Date(2026, 10, 18, 14, 5).toISOString(), photoCount: 2 }),
    node({ kind: 'work', sortOrder: 1, content: { finishedAt: new Date(2026, 10, 19, 9, 30).toISOString() } }),
    node({ id: 'repair', kind: 'repair_report', sortOrder: 2, document: { status: 'confirmed' } }),
  ]
  const done = buildMerchantAlbumOverview({ vehicle: { plate: '粤B7K52M' } }, nodes)
  assert.equal(done.timelineRows[0].timeLabel, '11-18 14:05')
  assert.equal(done.timelineRows[1].timeLabel, '11-19 09:30')

  const inProgress = buildMerchantAlbumOverview({ vehicle: { plate: '粤B7K52M' } }, [
    nodes[0],
    node({ id: 'repair', kind: 'repair_report', sortOrder: 1, status: 'pending', document: { status: 'pending_confirm' } }),
  ])
  const current = inProgress.timelineRows.find((row) => row.state === 'current')
  assert.equal(current.timeLabel, '')

  const reviewed = buildMerchantAlbumOverview(
    {
      vehicle: { plate: '粤B7K52M' },
      reviewBrief: {
        reviewed: true,
        reviewId: 'rev-1',
        overallScore: 5,
        replied: false,
        reviewedAt: new Date(2026, 10, 20, 16, 2).toISOString(),
      },
    },
    nodes,
  )
  const review = reviewed.timelineRows[reviewed.timelineRows.length - 1]
  assert.equal(review.key, 'review')
  assert.equal(review.timeLabel, '11-20 16:02')
})

test('总览返回维修项目主线与待确认金额', () => {
  const view = buildMerchantAlbumOverview(
    { vehicle: { plate: '粤B7K52M', brand: '宝马', series: '3系' } },
    [
      node({
        id: 'quote',
        kind: 'quote_confirm',
        sortOrder: 0,
        content: { lines: [{ name: '更换气门室盖垫', amount: 2860 }] },
        document: { status: 'confirmed' },
      }),
      node({
        id: 'addon',
        kind: 'quote_confirm',
        sortOrder: 1,
        subKind: 'add_on_quote',
        content: { lines: [{ name: '节温器座检修', amount: 680 }] },
        document: { status: 'pending_confirm' },
      }),
    ],
  )

  assert.equal(view.issues.length, 2)
  assert.equal(view.issueSummary.totals.approved, 2860)
  assert.equal(view.issueSummary.totals.pending, 680)
  assert.equal(view.issueSummary.amountLine, '已批准 ¥2,860 · 待确认 ¥680')
  assert.equal(view.issueSummary.headline, '1 项待车主确认')
  assert.equal(
    view.issues.find((issue) => issue.title === '节温器座检修').nodeId,
    'addon',
  )
})
