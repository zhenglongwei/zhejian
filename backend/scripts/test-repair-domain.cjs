/**
 * 维修领域服务端到端校验（本地 DB）
 * 运行：cd backend && node scripts/test-repair-domain.cjs [--albumId=xxx] [--keep]
 * 默认创建临时相册并在结束后清理；--keep 保留数据供页面查看。
 */
require('dotenv').config()
const { prisma } = require('../src/lib/prisma')
const repair = require('../src/services/repair-order.service')
const adapter = require('../../packageMerchant/pages/repair-prototype/adapter')
const { rejects: assertRejects } = require('node:assert/strict')
const {
  REPAIR_ISSUE_SOURCE,
  REPAIR_QUOTE_KIND,
  REPAIR_QUOTE_STATUS,
  REPAIR_LINE_DECISION,
  REPAIR_WORK_STATUS,
} = require('../../constants/repair-order')

function parseArgs() {
  const out = {}
  process.argv.slice(2).forEach((a) => {
    const m = /^--(\w+)(?:=(.*))?$/.exec(a)
    if (m) out[m[1]] = m[2] === undefined ? true : m[2]
  })
  return out
}

function assert(cond, msg) {
  if (!cond) {
    const e = new Error('断言失败：' + msg)
    e.code = 'ASSERT'
    throw e
  }
}

async function main() {
  const args = parseArgs()
  const useExisting = !!args.albumId
  let albumId = args.albumId
  let scratch = null

  if (!albumId) {
    scratch = await prisma.album.create({
      data: {
        id: `test_repair_${Date.now()}`,
        merchantId: 'test_merchant_repair',
        storeId: 'test_store_repair',
        storeName: '测试门店',
        serviceName: '维修领域校验',
        userPhone: '13800000000',
        vehicleJson: { plate: '浙A·T0001', brand: '测试', series: '车型', modelYear: '2024' },
      },
    })
    albumId = scratch.id
    console.log('[setup] 临时相册', albumId)
  }

  const opts = {
    storeId: 'test_store_repair',
    merchantId: 'test_merchant_repair',
    storeName: '测试门店',
    actorRole: 'merchant',
    actorName: '测试顾问',
  }

  try {
    // 1. ensureOrder + updateOrder
    const order = await repair.ensureOrder(albumId, { storeId: opts.storeId, storeName: opts.storeName })
    assert(order && order.id, '维修单应创建')
    await repair.updateOrder(albumId, { mileage: 58000, advisor: '张顾问', eta: '今日 18:00' }, opts)

    // 2. 问题：1 条车主诉求 + 2 条检测
    const ownerIssue = await repair.createIssue(
      albumId,
      { title: '刹车异响', source: REPAIR_ISSUE_SOURCE.OWNER_REQUEST, ownerRequest: '踩刹车有金属摩擦声' },
      opts,
    )
    const det1 = await repair.createIssue(
      albumId,
      { title: '前刹车片磨损', source: REPAIR_ISSUE_SOURCE.DETECTION, diagnosis: '厚度 3mm' },
      opts,
    )
    const det2 = await repair.createIssue(
      albumId,
      { title: '刹车油含水量高', source: REPAIR_ISSUE_SOURCE.DETECTION },
      opts,
    )
    // 约束：不能再建一条 owner_request
    let blocked = false
    try {
      await repair.createIssue(albumId, { title: 'x', source: REPAIR_ISSUE_SOURCE.OWNER_REQUEST }, opts)
    } catch (e) {
      blocked = true
    }
    assert(blocked, '应拒绝第二条车主诉求')

    // 3. 不同问题各自从 V1 编号；同一问题的下一版为 V2。
    const quote = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: det1.id,
        scopeText: '前轮刹车系统',
        lines: [
          {
            name: '前刹车片更换',
            amount: 1,
            plan: '换配件',
            partBrand: '博世',
            partFee: 500,
            laborFee: 180,
            note: '含工时',
            createsWork: true,
          },
          {
            name: '刹车盘光盘',
            amount: 1,
            plan: '修复',
            partBrand: '泰明顿',
            partFee: 999,
            laborFee: 300,
            createsWork: true,
          },
        ],
      },
      opts,
    )
    const fluidQuote = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: det2.id,
        lines: [
          { name: '刹车油检测', plan: '修复', laborFee: 120, createsWork: false },
        ],
      },
      opts,
    )
    assert(quote.code === 'V1', `首个问题报价应为 V1，实际 ${quote.code}`)
    assert(fluidQuote.code === 'V1', `第二个问题报价应独立为 V1，实际 ${fluidQuote.code}`)
    const quoteV2 = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: det1.id,
        lines: [{ name: '前刹车片复检', plan: '修复', laborFee: 50, createsWork: false }],
      },
      opts,
    )
    assert(quoteV2.code === 'V2', `同一问题重报应递增为 V2，实际 ${quoteV2.code}`)
    await repair.cancelQuote(albumId, quoteV2.id, opts)
    await repair.sendQuote(albumId, quote.id, opts)
    await repair.sendQuote(albumId, fluidQuote.id, opts)

    // 4. 逐行决定：按名称定位行（Prisma 嵌套返回顺序不保证）
    const linePad = quote.lines.find((l) => l.name === '前刹车片更换') // 500 + 180
    const lineDisc = quote.lines.find((l) => l.name === '刹车盘光盘') // 修复，保留配件费 999
    const lineFluid = fluidQuote.lines.find((l) => l.name === '刹车油检测') // createsWork=false
    assert(
      linePad.plan === '换配件' &&
        linePad.partBrand === '博世' &&
        linePad.partFee === 500 &&
        linePad.laborFee === 180 &&
        linePad.amount === 680,
      '换配件应保存配件费，并自动计算总价=配件费+工时费',
    )
    assert(
      lineDisc.plan === '修复' &&
        lineDisc.partBrand === '泰明顿' &&
        lineDisc.partFee === 999 &&
        lineDisc.laborFee === 300 &&
        lineDisc.amount === 1299,
      '修复应保留配件信息，并自动计算总价=配件费+工时费',
    )
    assert(
      quote.issueId === det1.id && quote.lines.every((l) => l.issueId === det1.id),
      '报价明细应继承整张报价单的问题归属',
    )
    assert(
      fluidQuote.issueId === det2.id && fluidQuote.lines.every((l) => l.issueId === det2.id),
      '另一问题的报价与明细不得混入首个问题',
    )
    await repair.decideLines(
      albumId,
      quote.id,
      [
        { lineId: linePad.id, decision: REPAIR_LINE_DECISION.AGREE },
        { lineId: lineDisc.id, decision: REPAIR_LINE_DECISION.DEFER, note: '下次再做' },
        // lineFluid 保持 pending
      ],
      { ...opts, channel: 'owner' },
    )

    const viewBeforeConfirm = await repair.getRepairView(albumId, opts)
    const issuedQuote = viewBeforeConfirm.quotes.find((q) => q.id === quote.id)
    assert(
      issuedQuote.displayStatus === 'issued' && issuedQuote.displayLabel === '待确认',
      '逐项选择完成后、正式确认前，报价单仍应为待确认',
    )
    assert(
      viewBeforeConfirm.overview.approved === 0 && viewBeforeConfirm.overview.pending === 2099,
      '确认前同意或拒绝不得影响批准金额，全部已发出金额应待确认',
    )
    const quotePageBefore = adapter.toQuotePage(viewBeforeConfirm, quote.id, det1.id)
    assert(
      quotePageBefore.detail.status === '待确认' &&
        quotePageBefore.detail.lines.every((line) => line.state === '待确认'),
      '报价页确认前整单与全部报价项均应显示待确认',
    )
    assert(
      quotePageBefore.approvedValue === 0 && quotePageBefore.pendingValue === 1979,
      '报价页确认前不得把已选同意计入已批准',
    )
    const ownerBeforeConfirm = adapter.toOwner(viewBeforeConfirm)
    assert(
      ownerBeforeConfirm.groups.every((group) => group.rows.every((row) => row.state === '待确认')),
      '车主确认与代车主确认页在正式提交前均应显示待确认',
    )
    const workPageBefore = adapter.toWorkPage(viewBeforeConfirm)
    assert(
      viewBeforeConfirm.work.length === 3 &&
        viewBeforeConfirm.work.every(
          (work) => work.isVirtual && work.status === REPAIR_WORK_STATUS.PENDING_AUTH,
        ),
      '确认前选择同意或暂缓不得生成待施工或已暂缓项目',
    )
    assert(
      workPageBefore.blocked.length === 3 &&
        workPageBefore.blocked.every((work) => work.status === '待确认'),
      '施工页确认前的虚拟项目均应显示待确认',
    )

    // 5. 确认报价 → 仅 line1 生成施工项
    await repair.confirmQuote(albumId, quote.id, { ...opts, channel: 'owner', channelNote: '车主确认' })
    const view1 = await repair.getRepairView(albumId, opts)
    const realWorks = view1.work.filter((w) => !w.isVirtual)
    assert(realWorks.length === 1, `应生成 1 个施工项，实际 ${realWorks.length}`)
    assert(
      realWorks[0].status === REPAIR_WORK_STATUS.PENDING,
      '新施工项应为 pending',
    )
    assert(
      view1.overview.approved === 680,
      `批准金额应为 680，实际 ${view1.overview.approved}`,
    )
    assert(
      view1.overview.pending === 120,
      `待批准金额应为 120，实际 ${view1.overview.pending}`,
    )
    const quotePageAfter = adapter.toQuotePage(view1, quote.id, det1.id)
    assert(
      quotePageAfter.detail.status === '已确认' &&
        quotePageAfter.detail.lines.find((line) => line.id === linePad.id).state === '已同意' &&
        quotePageAfter.detail.lines.find((line) => line.id === lineDisc.id).state === '已暂缓',
      '正式确认后才应显示各项已同意或已暂缓状态',
    )
    assert(
      quotePageAfter.approvedValue === 680 && quotePageAfter.pendingValue === 0,
      '正式确认后报价页才应按各项决定计算批准金额',
    )
    const ownerAfterConfirm = adapter.toOwner(view1)
    const confirmedGroup = ownerAfterConfirm.groups.find((group) => group.id === det1.id)
    assert(
      confirmedGroup.rows.find((row) => row.id === linePad.id).state === '已同意' &&
        confirmedGroup.rows.find((row) => row.id === lineDisc.id).state === '已暂缓',
      '确认页也应在正式提交后才更新各项真实状态',
    )
    // 虚拟施工项：defer/pending 行应出现
    assert(
      view1.work.some((w) => w.isVirtual && w.status === REPAIR_WORK_STATUS.DEFERRED),
      '应有暂缓虚拟项',
    )
    assert(
      view1.work.some((w) => w.isVirtual && w.status === REPAIR_WORK_STATUS.PENDING_AUTH),
      '应有待授权虚拟项',
    )

    // 6. 施工流转：start → complete 即完成（不再有复检环节）
    const workId = realWorks[0].id
    await repair.startWork(albumId, workId, opts)
    await repair.completeWork(albumId, workId, {
      ...opts,
      images: ['https://example.com/work-1.jpg'],
    })
    const view2 = await repair.getRepairView(albumId, opts)
    const w = view2.work.find((x) => x.id === workId)
    assert(w.status === REPAIR_WORK_STATUS.DONE, `完工后应直接为 done，实际 ${w.status}`)
    assert(
      w.images.length === 1 && w.images[0] === 'https://example.com/work-1.jpg',
      '完工留证图应保留',
    )

    // 7. 再开一项走返工：另一问题的 lineFluid（createsWork=false）改 agree 不生成施工项；
    //    本问题的 lineDisc（createsWork=true）改 agree 生成第二个施工项。
    await repair.confirmQuote(albumId, quote.id, {
      ...opts,
      channel: 'owner',
      decisions: [{ lineId: lineDisc.id, decision: REPAIR_LINE_DECISION.AGREE }],
    })
    await repair.confirmQuote(albumId, fluidQuote.id, {
      ...opts,
      channel: 'owner',
      decisions: [{ lineId: lineFluid.id, decision: REPAIR_LINE_DECISION.AGREE }],
    })
    const worksAfter = await prisma.repairWork.findMany({ where: { albumId } })
    assert(worksAfter.length === 2, `重新确认后应有 2 个施工项，实际 ${worksAfter.length}`)
    const newWork = worksAfter.find((x) => x.id !== workId)
    await repair.startWork(albumId, newWork.id, opts)
    await repair.completeWork(albumId, newWork.id, opts)
    const createRes = await repair.createRework(
      albumId,
      { workId: newWork.id, reason: '光盘后仍抖' },
      opts,
    )
    assert(createRes && createRes.id, '完工后应可发起返工')
    const workRework = await prisma.repairWork.findUnique({ where: { id: newWork.id } })
    assert(workRework.status === REPAIR_WORK_STATUS.REWORK, '发起返工后施工项应为 rework')
    const reworkAfter = await prisma.repairRework.findMany({ where: { albumId } })
    assert(reworkAfter.length === 1, '应有 1 条返工')
    await repair.finishRework(albumId, createRes.id, opts)
    const reworkDone = await prisma.repairRework.findUnique({ where: { id: createRes.id } })
    assert(reworkDone.status === 'done', '返工应完成')
    const workBack = await prisma.repairWork.findUnique({ where: { id: newWork.id } })
    assert(workBack.status === REPAIR_WORK_STATUS.DONE, '返工完成后施工项应直接为 done')

    // 8. 报告：generate → deliver → confirm
    await repair.generateReport(albumId, { ...opts, conclusion: '刹车系统恢复正常' })
    await repair.deliverReport(albumId, opts)
    await repair.confirmReport(albumId, opts)
    const report = await prisma.repairReport.findUnique({ where: { orderId: order.id } })
    assert(report.status === 'confirmed', '报告应为 confirmed')
    const orderFinal = await prisma.repairOrder.findUnique({ where: { albumId } })
    assert(orderFinal.status === 'delivered', '确认报告后维修单应为 delivered')

    // 9. 车主单项拒绝但未确认报价时，问题仍为「待确认」，不能提前判为已拒绝
    const rejectIssue = await repair.createIssue(
      albumId,
      { title: '轮胎老化', source: REPAIR_ISSUE_SOURCE.DETECTION },
      opts,
    )
    const rejectQuote = await repair.createQuote(albumId, {
      kind: REPAIR_QUOTE_KIND.FORMAL,
      issueId: rejectIssue.id,
      lines: [
        { name: '更换轮胎', plan: '换配件', partFee: 400, laborFee: 100, createsWork: true },
      ],
    }, opts)
    await repair.sendQuote(albumId, rejectQuote.id, opts)
    await repair.decideLines(
      albumId,
      rejectQuote.id,
      [{ lineId: rejectQuote.lines[0].id, decision: REPAIR_LINE_DECISION.REJECT }],
      { ...opts, channel: 'owner' },
    )
    const viewReject = await repair.getRepairView(albumId, opts)
    const ri = viewReject.issues.find((i) => i.id === rejectIssue.id)
    assert(
      ri && ri.status === 'quoted',
      `单项拒绝但未确认报价时问题应为待确认，实际 ${ri && ri.status}`,
    )

    // 10. 代车主确认只展示、汇总并确认同一问题的最新已发出报价
    await repair.decideLines(
      albumId,
      rejectQuote.id,
      [{ lineId: rejectQuote.lines[0].id, decision: REPAIR_LINE_DECISION.AGREE }],
      { ...opts, channel: 'merchant' },
    )
    const ownerBeforeLatest = adapter.toOwner(await repair.getRepairView(albumId, opts))
    const rejectQuoteV2 = await repair.createQuote(albumId, {
      kind: REPAIR_QUOTE_KIND.FORMAL,
      issueId: rejectIssue.id,
      lines: [
        { name: '更换轮胎', plan: '换配件', partFee: 450, laborFee: 100, createsWork: true },
      ],
    }, opts)
    await repair.sendQuote(albumId, rejectQuoteV2.id, opts)
    const replacedQuote = await prisma.repairQuote.findUnique({ where: { id: rejectQuote.id } })
    assert(
      replacedQuote.status === REPAIR_QUOTE_STATUS.CANCELLED,
      '新版发出后同题旧版必须正式作废，而不是只在页面隐藏',
    )
    await assertRejects(
      repair.decideLines(
        albumId,
        rejectQuote.id,
        [{ lineId: rejectQuote.lines[0].id, decision: REPAIR_LINE_DECISION.REJECT }],
        { ...opts, channel: 'owner' },
      ),
      /作废|替换/,
      '旧版作废后后端必须拒绝继续逐项选择',
    )
    await assertRejects(
      repair.confirmQuote(albumId, rejectQuote.id, { ...opts, channel: 'owner' }),
      /作废|替换/,
      '旧版作废后后端必须拒绝确认及生成施工项',
    )
    const viewLatest = await repair.getRepairView(albumId, opts)
    const ownerLatest = adapter.toOwner(viewLatest)
    const latestGroup = ownerLatest.groups.find((group) => group.id === rejectIssue.id)
    assert(
      latestGroup &&
        latestGroup.rows.length === 1 &&
        latestGroup.rows[0].id === rejectQuoteV2.lines[0].id &&
        latestGroup.rows[0].quoteCode === 'V2',
      '同一问题存在多个已发出报价时，代车主确认页只能展示最新 V2',
    )
    assert(
      ownerLatest.confirmQuoteIds.includes(rejectQuoteV2.id) &&
        !ownerLatest.confirmQuoteIds.includes(rejectQuote.id),
      '代车主确认范围只能包含最新版，不得确认隐藏的旧版',
    )
    assert(
      ownerLatest.approvedValue === ownerBeforeLatest.approvedValue,
      '确认前即使已选同意，新旧版本都不得计入已批准金额',
    )
    assert(
      ownerLatest.pendingValue === ownerBeforeLatest.pendingValue + 50,
      '最新版应替换旧版待确认金额，不得重复汇总',
    )
    assert(
      viewLatest.overview.approved === ownerLatest.approvedValue &&
        viewLatest.overview.pending === ownerLatest.pendingValue,
      '主线与代车主确认页应使用同一套最新版本金额',
    )
    const overviewLatest = adapter.toOverview(viewLatest)
    const overviewLatestIssue = overviewLatest.issues.find((issue) => issue.id === rejectIssue.id)
    assert(
      overviewLatestIssue.projects.length === 1 &&
        overviewLatestIssue.projects[0].quoteCode === 'V2' &&
        overviewLatestIssue.sourceNote === '1 个项目',
      '主线同一问题只能展示最新 V2，不得重复展示旧 V1',
    )
    const unaffectedIssue = overviewLatest.issues.find((issue) => issue.id === det1.id)
    assert(
      unaffectedIssue.projects.length === 2 &&
        unaffectedIssue.projects.every((project) => project.quoteCode === 'V1'),
      '另一问题的 V1 不应受当前问题 V2 影响',
    )
    assert(
      viewLatest.quotes.filter((quote) => quote.issueId === rejectIssue.id).length === 2,
      '主线隐藏旧版时仍应保留报价历史',
    )
    const quotePageLatest = adapter.toQuotePage(viewLatest, rejectQuoteV2.id, rejectIssue.id)
    assert(
      quotePageLatest.versions.length === 2 &&
        quotePageLatest.approvedValue === 0 &&
        quotePageLatest.pendingValue === 550,
      '报价页可切换历史版本，但金额只能使用当前最新版',
    )
    const latestVirtualWorks = viewLatest.work.filter((work) => work.issueId === rejectIssue.id)
    assert(
      latestVirtualWorks.length === 1 &&
        latestVirtualWorks[0].quoteLineId === rejectQuoteV2.lines[0].id &&
        latestVirtualWorks[0].status === REPAIR_WORK_STATUS.PENDING_AUTH,
      '施工页未批准项目只能保留最新版，确认前必须显示待确认',
    )
    const legacyVirtualWork = {
      id: 'legacy_v1_virtual',
      issueId: rejectIssue.id,
      quoteLineId: rejectQuote.lines[0].id,
      quoteCode: 'V1',
      name: rejectQuote.lines[0].name,
      amount: rejectQuote.lines[0].amount,
      status: REPAIR_WORK_STATUS.PENDING,
      isVirtual: true,
      images: [],
    }
    const staleWorkPage = adapter.toWorkPage({
      ...viewLatest,
      work: viewLatest.work
        .map((work) =>
          work.quoteLineId === rejectQuoteV2.lines[0].id
            ? { ...work, status: REPAIR_WORK_STATUS.PENDING }
            : work,
        )
        .concat(legacyVirtualWork),
    })
    assert(
      !staleWorkPage.blocked.some((work) => work.id === legacyVirtualWork.id) &&
        staleWorkPage.blocked.find((work) => work.id === latestVirtualWorks[0].id).status ===
          '待确认',
      '即使响应残留旧版待施工项，页面也应过滤旧版并把确认前最新版校正为待确认',
    )

    await repair.decideLines(
      albumId,
      rejectQuoteV2.id,
      [{ lineId: rejectQuoteV2.lines[0].id, decision: REPAIR_LINE_DECISION.AGREE }],
      { ...opts, channel: 'merchant' },
    )
    await repair.confirmQuote(albumId, rejectQuoteV2.id, { ...opts, channel: 'merchant' })
    const confirmedLatestView = await repair.getRepairView(albumId, opts)
    const latestRealWork = confirmedLatestView.work.find(
      (work) => !work.isVirtual && work.quoteLineId === rejectQuoteV2.lines[0].id,
    )
    assert(latestRealWork, '最新版正式确认后应生成真实施工项')
    await repair.startWork(albumId, latestRealWork.id, opts)
    const workingPage = adapter.toWorkPage(await repair.getRepairView(albumId, opts))
    assert(
      workingPage.work.find((work) => work.id === latestRealWork.id).status === '施工中',
      '开始施工后真实施工项应显示施工中',
    )
    assert(
      !workingPage.blocked.some((work) => work.issueId === rejectIssue.id),
      '最新版生成真实施工项后，旧版不得继续显示在未批准项目中',
    )
    await repair.completeWork(albumId, latestRealWork.id, opts)
    const doneView = await repair.getRepairView(albumId, opts)
    const donePage = adapter.toWorkPage(doneView)
    assert(
      donePage.work.find((work) => work.id === latestRealWork.id).status === '已完成' &&
        !donePage.blocked.some((work) => work.issueId === rejectIssue.id),
      '完成施工后应只显示已完成，不得被旧版待施工项目覆盖',
    )
    const doneWithStalePage = adapter.toWorkPage({
      ...doneView,
      work: doneView.work.concat(legacyVirtualWork),
    })
    assert(
      doneWithStalePage.work.find((work) => work.id === latestRealWork.id).status === '已完成' &&
        !doneWithStalePage.blocked.some((work) => work.id === legacyVirtualWork.id),
      '最新版已完工而响应残留旧版待施工项时，上下状态必须一致且旧版不得渲染',
    )
    const doneOverview = adapter.toOverview(doneView)
    const doneIssue = doneOverview.issues.find((issue) => issue.id === rejectIssue.id)
    assert(
      doneIssue.status === '已完成' &&
        doneIssue.projects.length === 1 &&
        doneIssue.projects[0].quoteCode === 'V2' &&
        doneIssue.projects[0].state === '已完成',
      '最新版完工后主线应显示一个已完成项目，旧版不得再把问题拉回待确认',
    )

    // 11. 新版发出：旧版与未开工准备失效，施工中/完工历史保留
    const historyIssue = await repair.createIssue(
      albumId,
      { title: '施工变更历史', source: REPAIR_ISSUE_SOURCE.DETECTION },
      opts,
    )
    const historyV1 = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: historyIssue.id,
        lines: [
          { name: '历史完工', amount: 100, createsWork: true },
          { name: '历史施工', amount: 200, createsWork: true },
          { name: '历史待施工', amount: 300, createsWork: true },
        ],
      },
      opts,
    )
    await repair.sendQuote(albumId, historyV1.id, opts)
    await repair.confirmQuote(albumId, historyV1.id, {
      ...opts,
      channel: 'owner',
      decisions: historyV1.lines.map((line) => ({
        lineId: line.id,
        decision: REPAIR_LINE_DECISION.AGREE,
      })),
    })
    const historyWorks = await prisma.repairWork.findMany({
      where: { orderId: view1.order.id, issueId: historyIssue.id },
    })
    const historyDone = historyWorks.find((work) => work.name === '历史完工')
    const historyWorking = historyWorks.find((work) => work.name === '历史施工')
    const historyPending = historyWorks.find((work) => work.name === '历史待施工')
    await repair.startWork(albumId, historyDone.id, opts)
    await repair.completeWork(albumId, historyDone.id, opts)
    await repair.startWork(albumId, historyWorking.id, opts)
    const historyDoneBefore = await prisma.repairWork.findUnique({ where: { id: historyDone.id } })

    const historyV2 = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: historyIssue.id,
        lines: [{ name: '未发出的旧草稿', amount: 1, createsWork: true }],
      },
      opts,
    )
    const historyV3 = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: historyIssue.id,
        lines: [{ name: '历史待施工', amount: 350, createsWork: true }],
      },
      opts,
    )
    await assertRejects(
      repair.confirmQuote(albumId, historyV3.id, { ...opts, channel: 'owner' }),
      /仅当前已发出报价可确认/,
      '草稿不得绕过发出事务直接确认',
    )
    await repair.sendQuote(albumId, historyV3.id, opts)
    const replacedHistoryQuotes = await prisma.repairQuote.findMany({
      where: { id: { in: [historyV1.id, historyV2.id] } },
    })
    assert(
      replacedHistoryQuotes.every((quote) => quote.status === REPAIR_QUOTE_STATUS.CANCELLED),
      '新版发出必须同时作废旧已确认报价和旧草稿',
    )
    await assertRejects(
      repair.updateQuoteDraft(albumId, historyV2.id, { scopeText: '不允许修改' }, opts),
      /作废|替换/,
      '旧草稿被新版替换后也必须只读',
    )
    await assertRejects(
      repair.startWork(albumId, historyPending.id, opts),
      /替换/,
      '旧版待施工准备在新报价确认前不得开工',
    )
    const preservedDone = await prisma.repairWork.findUnique({ where: { id: historyDone.id } })
    const preservedWorking = await prisma.repairWork.findUnique({ where: { id: historyWorking.id } })
    const pendingBeforeConfirm = await prisma.repairWork.findUnique({
      where: { id: historyPending.id },
    })
    assert(
      preservedDone.status === REPAIR_WORK_STATUS.DONE &&
        preservedDone.completedAt.getTime() === historyDoneBefore.completedAt.getTime() &&
        preservedWorking.status === REPAIR_WORK_STATUS.WORKING &&
        pendingBeforeConfirm.status === REPAIR_WORK_STATUS.PENDING,
      '替换报价不得改动施工中/完工历史，未开工准备待确认后再处理',
    )
    const confirmedHistoryV3 = await repair.confirmQuote(albumId, historyV3.id, {
      ...opts,
      channel: 'owner',
      decisions: [
        { lineId: historyV3.lines[0].id, decision: REPAIR_LINE_DECISION.AGREE },
      ],
    })
    const invalidatedPendingAfterConfirm = await prisma.repairWork.findUnique({
      where: { id: historyPending.id },
    })
    assert(
      invalidatedPendingAfterConfirm.status === REPAIR_WORK_STATUS.CANCELLED,
      '新版未再承接的旧待施工准备应在确认后失效',
    )
    const replacementLine = await prisma.repairQuoteLine.findUnique({
      where: { id: confirmedHistoryV3.lines[0].id },
    })
    const replacementWorkId = replacementLine.workId
    assert(
      replacementWorkId && replacementWorkId !== historyPending.id,
      '旧版同名待施工准备失效后，新版确认必须能生成自己的施工项',
    )
    const historyView = await repair.getRepairView(albumId, opts)
    const historyRows = historyView.work.filter((work) => work.issueId === historyIssue.id)
    assert(
      historyRows.some(
        (work) => work.id === historyDone.id && work.status === 'done' && work.quoteCode === 'V1',
      ) &&
        historyRows.some(
          (work) =>
            work.id === historyWorking.id && work.status === 'working' && work.quoteCode === 'V1',
        ) &&
        historyRows.some(
          (work) => work.id === replacementWorkId && work.status === 'pending',
        ) &&
        !historyRows.some((work) => work.id === historyPending.id),
      '当前施工列表应保留旧施工历史和新版项目，但排除已失效准备',
    )
    assert(
      historyView.quotes.find((quote) => quote.issueId === det1.id).status === 'confirmed',
      '同题替换不得作废其他问题的报价',
    )
    const replacedHistoryDetail = adapter.toQuotePage(
      historyView,
      historyV1.id,
      historyIssue.id,
    ).detail
    assert(
      replacedHistoryDetail.rawStatus === 'cancelled' &&
        replacedHistoryDetail.lines.every((line) => line.state === '已同意'),
      '已确认旧版作废后仍应保留当时的明细决定，不得回退为待确认',
    )

    // 12. 重新报价按来源行处理：未修改沿用原施工项，修改且已开工/完工追加子施工项，删除只保留原记录
    const repeatIssue = await repair.createIssue(
      albumId,
      { title: '重复报价项目', source: REPAIR_ISSUE_SOURCE.DETECTION },
      opts,
    )
    const repeatV1 = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: repeatIssue.id,
        lines: [{ name: '底板', amount: 2100, createsWork: true }],
      },
      opts,
    )
    await repair.sendQuote(albumId, repeatV1.id, opts)
    await repair.confirmQuote(albumId, repeatV1.id, {
      ...opts,
      channel: 'owner',
      decisions: [{ lineId: repeatV1.lines[0].id, decision: REPAIR_LINE_DECISION.AGREE }],
    })
    const repeatLineV1 = await prisma.repairQuoteLine.findUnique({
      where: { id: repeatV1.lines[0].id },
    })
    await repair.startWork(albumId, repeatLineV1.workId, opts)
    await repair.completeWork(albumId, repeatLineV1.workId, opts)

    // V2：底板未修改（带来源行）+ 新增油箱阀
    const repeatV2 = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: repeatIssue.id,
        lines: [
          {
            name: '底板',
            amount: 2100,
            createsWork: true,
            originLineId: repeatLineV1.id,
          },
          { name: '油箱阀', amount: 20, createsWork: true },
        ],
      },
      opts,
    )
    await repair.sendQuote(albumId, repeatV2.id, opts)
    await repair.confirmQuote(albumId, repeatV2.id, {
      ...opts,
      channel: 'owner',
      decisions: repeatV2.lines.map((line) => ({
        lineId: line.id,
        decision: REPAIR_LINE_DECISION.AGREE,
      })),
    })
    const repeatLinesV2 = await prisma.repairQuoteLine.findMany({
      where: { quoteId: repeatV2.id },
    })
    const boardV2 = repeatLinesV2.find((line) => line.name === '底板')
    const tankV2 = repeatLinesV2.find((line) => line.name === '油箱阀')
    assert(
      boardV2.workId === repeatLineV1.workId && tankV2.workId !== boardV2.workId,
      '未修改的旧项目应沿用原施工项，新项目单独生成',
    )

    // V3：底板涨价（修改，原施工项已完工）+ 油箱阀未修改
    const repeatV3 = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: repeatIssue.id,
        lines: [
          { name: '底板', amount: 2500, createsWork: true, originLineId: boardV2.id },
          { name: '油箱阀', amount: 20, createsWork: true, originLineId: tankV2.id },
        ],
      },
      opts,
    )
    await repair.sendQuote(albumId, repeatV3.id, opts)
    await repair.confirmQuote(albumId, repeatV3.id, {
      ...opts,
      channel: 'owner',
      decisions: repeatV3.lines.map((line) => ({
        lineId: line.id,
        decision: REPAIR_LINE_DECISION.AGREE,
      })),
    })
    const repeatLinesV3 = await prisma.repairQuoteLine.findMany({
      where: { quoteId: repeatV3.id },
    })
    const boardV3 = repeatLinesV3.find((line) => line.name === '底板')
    const tankV3 = repeatLinesV3.find((line) => line.name === '油箱阀')
    const boardChild = await prisma.repairWork.findUnique({ where: { id: boardV3.workId } })
    const boardParent = await prisma.repairWork.findUnique({ where: { id: repeatLineV1.workId } })
    assert(
      boardChild.parentWorkId === boardParent.id &&
        boardChild.status === REPAIR_WORK_STATUS.PENDING &&
        boardChild.amount === 2500 &&
        tankV3.workId === tankV2.workId,
      '已完工项目被修改后应在原施工项下追加子施工项，未修改项目继续沿用',
    )
    const repeatView = await repair.getRepairView(albumId, opts)
    const repeatPage = adapter.toWorkPage(repeatView)
    const boardCard = repeatPage.work.find((card) => card.id === boardParent.id)
    assert(
      boardCard.status === '已完成' &&
        boardCard.children.length === 1 &&
        boardCard.children[0].id === boardChild.id &&
        boardCard.children[0].status === '待施工' &&
        !repeatPage.blocked.some((card) => card.id === boardChild.id),
      '施工页应在原项目图文下追加子施工项，不进入未批准项目',
    )

    // V4：删除油箱阀，底板保持不变
    const repeatV4 = await repair.createQuote(
      albumId,
      {
        kind: REPAIR_QUOTE_KIND.FORMAL,
        issueId: repeatIssue.id,
        lines: [{ name: '底板', amount: 2500, createsWork: true, originLineId: boardV3.id }],
      },
      opts,
    )
    await repair.sendQuote(albumId, repeatV4.id, opts)
    await repair.confirmQuote(albumId, repeatV4.id, {
      ...opts,
      channel: 'owner',
      decisions: [{ lineId: repeatV4.lines[0].id, decision: REPAIR_LINE_DECISION.AGREE }],
    })
    const tankAfterDelete = await prisma.repairWork.findUnique({ where: { id: tankV2.workId } })
    const boardAfterDelete = await prisma.repairWork.findUnique({ where: { id: boardChild.id } })
    assert(
      tankAfterDelete.status === REPAIR_WORK_STATUS.CANCELLED &&
        boardAfterDelete.status === REPAIR_WORK_STATUS.PENDING,
      '被删除的未开工项目准备失效，已存在的施工记录保留',
    )
    const deleteView = await repair.getRepairView(albumId, opts)
    const deleteRows = deleteView.work.filter((work) => work.issueId === repeatIssue.id)
    assert(
      !deleteRows.some((work) => work.id === tankV2.workId) &&
        deleteRows.some((work) => work.id === boardParent.id && work.status === 'done'),
      '当前施工列表只保留原施工记录，不含被删除项目',
    )

    console.log('[PASS] 维修领域端到端校验通过')
    console.log('  金额口径：approved=%d pending=%d', view1.overview.approved, view1.overview.pending)
    console.log('  施工项：%d 条；返工：%d 条', worksAfter.length, reworkAfter.length)
  } finally {
    if (!args.keep && scratch) {
      console.log('[cleanup] 删除临时相册及维修数据', albumId)
      await prisma.repairEvent.deleteMany({ where: { albumId } })
      await prisma.repairReport.deleteMany({ where: { albumId } })
      await prisma.repairRework.deleteMany({ where: { albumId } })
      await prisma.repairWork.deleteMany({ where: { albumId } })
      await prisma.repairQuoteLine.deleteMany({ where: { albumId } })
      await prisma.repairQuote.deleteMany({ where: { albumId } })
      await prisma.repairIssue.deleteMany({ where: { albumId } })
      await prisma.repairOrder.deleteMany({ where: { albumId } })
      await prisma.album.delete({ where: { id: albumId } })
    } else if (args.keep) {
      console.log('[keep] 保留数据，相册', albumId)
    }
    await prisma.$disconnect()
  }
}

main().catch((e) => {
  console.error('[FAIL]', e && e.message)
  console.error(e && e.stack)
  process.exit(1)
})
