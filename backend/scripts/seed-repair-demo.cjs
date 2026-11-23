/**
 * 灌入维修主线演示数据到指定相册
 * 运行：cd backend && node scripts/seed-repair-demo.cjs --albumId=<id> [--reset]
 * --reset：先清空该相册的 repair_* 数据再灌入。
 */
require('dotenv').config()
const { prisma } = require('../src/lib/prisma')
const repair = require('../src/services/repair-order.service')
const {
  REPAIR_ISSUE_SOURCE,
  REPAIR_QUOTE_KIND,
  REPAIR_LINE_DECISION,
  REPAIR_WORK_STATUS,
  REPAIR_ACCEPTANCE,
} = require('../../constants/repair-order')

function parseArgs() {
  const out = {}
  process.argv.slice(2).forEach((a) => {
    const m = /^--(\w+)(?:=(.*))?$/.exec(a)
    if (m) out[m[1]] = m[2] === undefined ? true : m[2]
  })
  return out
}

async function resetRepairData(albumId) {
  await prisma.repairEvent.deleteMany({ where: { albumId } })
  await prisma.repairReport.deleteMany({ where: { albumId } })
  await prisma.repairRework.deleteMany({ where: { albumId } })
  await prisma.repairWork.deleteMany({ where: { albumId } })
  await prisma.repairQuoteLine.deleteMany({ where: { albumId } })
  await prisma.repairQuote.deleteMany({ where: { albumId } })
  await prisma.repairIssue.deleteMany({ where: { albumId } })
  await prisma.repairOrder.deleteMany({ where: { albumId } })
}

async function main() {
  const args = parseArgs()
  const albumId = args.albumId
  if (!albumId) {
    console.error('用法：node scripts/seed-repair-demo.cjs --albumId=<id> [--reset]')
    process.exit(1)
  }
  const album = await prisma.album.findUnique({ where: { id: albumId } })
  if (!album) {
    console.error('相册不存在：', albumId)
    process.exit(1)
  }
  const opts = {
    storeId: album.storeId || '',
    merchantId: album.merchantId || '',
    storeName: album.storeName || '',
    actorRole: 'merchant',
    actorName: '演示顾问',
  }

  if (args.reset) {
    console.log('[reset] 清空', albumId, '的维修数据')
    await resetRepairData(albumId)
  }

  // 维修单头
  await repair.ensureOrder(albumId, { storeId: opts.storeId, storeName: opts.storeName })
  await repair.updateOrder(
    albumId,
    {
      mileage: 62000,
      advisor: '李顾问',
      eta: '今日 18:30',
      initialState: {
        exterior: '完好',
        interior: '整洁',
        fuel: '3/4 箱',
        items: '行驶证、钥匙 ×1',
      },
    },
    opts,
  )

  // 问题
  const ownerIssue = await repair.createIssue(
    albumId,
    {
      title: '高速踩刹车方向盘抖动',
      source: REPAIR_ISSUE_SOURCE.OWNER_REQUEST,
      ownerRequest: '100km/h 以上踩刹车方向盘明显抖动，低速不明显',
      summary: '前刹车系统需检查',
    },
    opts,
  )
  const det1 = await repair.createIssue(
    albumId,
    {
      title: '前刹车盘变形/刹车片偏磨',
      source: REPAIR_ISSUE_SOURCE.DETECTION,
      diagnosis: '前刹车盘端面跳动超差，刹车片剩余 4mm',
      summary: '建议光盘或更换前刹',
    },
    opts,
  )
  const det2 = await repair.createIssue(
    albumId,
    {
      title: '刹车油含水量超标',
      source: REPAIR_ISSUE_SOURCE.DETECTION,
      diagnosis: '含水量 4%，超过 3% 安全阈值',
      summary: '建议更换刹车油',
    },
    opts,
  )

  // V1 正式报价
  const v1 = await repair.createQuote(
    albumId,
    {
      kind: REPAIR_QUOTE_KIND.FORMAL,
      scopeText: '前轮刹车系统保养',
      boundaryText: '不含四轮定位、不含后刹',
      discovery: '前盘变形、片偏磨；刹车油含水量高',
      impact: '高速制动抖动，长期影响制动安全',
      lines: [
        { issueId: det1.id, name: '前刹车盘光盘', amount: 400, note: '左右前轮', createsWork: true },
        { issueId: det1.id, name: '前刹车片更换', amount: 680, note: '含工时', createsWork: true },
        { issueId: det2.id, name: '刹车油更换', amount: 260, createsWork: true },
        { issueId: det2.id, name: '刹车油检测', amount: 80, createsWork: false },
      ],
    },
    opts,
  )
  await repair.sendQuote(albumId, v1.id, opts)

  // 逐行决定：前两项 agree，刹车油更换 pending，检测行 defer
  const lineDisc = v1.lines.find((l) => l.name === '前刹车盘光盘')
  const linePad = v1.lines.find((l) => l.name === '前刹车片更换')
  const lineFluid = v1.lines.find((l) => l.name === '刹车油更换')
  const lineCheck = v1.lines.find((l) => l.name === '刹车油检测')
  await repair.confirmQuote(albumId, v1.id, {
    ...opts,
    channel: 'owner',
    channelNote: '车主同意先做前刹，刹车油下次',
    decisions: [
      { lineId: lineDisc.id, decision: REPAIR_LINE_DECISION.AGREE },
      { lineId: linePad.id, decision: REPAIR_LINE_DECISION.AGREE },
      { lineId: lineCheck.id, decision: REPAIR_LINE_DECISION.DEFER, note: '已含检测，不重复计费' },
      // lineFluid 保持 pending（待批准）
    ],
  })

  // 施工流转：光盘 → 施工中；刹车片 → 完工待复检
  const works = await prisma.repairWork.findMany({ where: { albumId } })
  const workDisc = works.find((w) => w.name === '前刹车盘光盘')
  const workPad = works.find((w) => w.name === '前刹车片更换')
  if (workDisc) {
    await repair.startWork(albumId, workDisc.id, opts)
  }
  if (workPad) {
    await repair.startWork(albumId, workPad.id, opts)
    await repair.completeWork(albumId, workPad.id, opts)
  }

  // 再生成一条返工：刹车片复检不通过 → 返工 → 完成
  if (workPad) {
    const acc = await repair.acceptWork(
      albumId,
      workPad.id,
      { result: REPAIR_ACCEPTANCE.REWORK, reason: '试车仍有轻微异响，需重新装配' },
      opts,
    )
    if (acc && acc.rework) {
      await repair.finishRework(albumId, acc.rework.id, opts)
    }
  }

  // S1 补充报价草稿（未发出）
  await repair.createQuote(
    albumId,
    {
      kind: REPAIR_QUOTE_KIND.ADDON,
      scopeText: '补充：空气滤与空调滤更换',
      lines: [
        { issueId: det1.id, name: '空气滤芯更换', amount: 120, createsWork: true },
        { issueId: det1.id, name: '空调滤芯更换', amount: 150, createsWork: true },
      ],
    },
    opts,
  )

  // 生成交车报告（不发车主，保持 in-progress 演示态）
  await repair.generateReport(albumId, {
    ...opts,
    conclusion: '前刹光盘及片更换后高速抖动消除，刹车油建议下次保养更换',
    warrantyPeriod: '刹车片 1 年 / 2 万公里',
    warrantyNotes: '异响属装配问题已返工处理，质保期内免费复修',
  })

  const view = await repair.getRepairView(albumId, opts)
  console.log('[seed] 完成 →', albumId)
  console.log('  问题 %d 条，报价 %d 个，施工 %d 条，返工 %d 条', view.issues.length, view.quotes.length, view.work.filter((w) => !w.isVirtual).length, view.reworks.length)
  console.log('  批准 %s，待批准 %s', view.overview.approvedText, view.overview.pendingText)
  console.log('  todo:', view.overview.todo.label)

  await prisma.$disconnect()
}

main().catch((e) => {
  console.error('[FAIL]', e && e.message)
  console.error(e && e.stack)
  process.exit(1)
})
