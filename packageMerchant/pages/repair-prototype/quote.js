const api = require('../../../services/merchant-repair')
const {
  QUOTE_STAGE_LABEL,
  QUOTE_LINE_TYPE_LABEL,
  money,
} = require('../../../constants/repair-order')

const STAGE_OPTIONS = Object.keys(QUOTE_STAGE_LABEL).map((value) => ({
  value,
  label: QUOTE_STAGE_LABEL[value],
}))
const LINE_TYPE_OPTIONS = ['labor', 'part', 'material', 'fee'].map((value) => ({
  value,
  label: QUOTE_LINE_TYPE_LABEL[value],
}))
const COMMON_ITEMS = [
  { name: '拆装工时', source: '工时', lineType: 'labor', plan: '修复' },
  { name: '前刹车片（配件）', source: '配件', lineType: 'part', plan: '换配件' },
  { name: '刹车油更换', source: '配件', lineType: 'part', plan: '换配件' },
  { name: '四轮定位', source: '工时', lineType: 'labor', plan: '修复' },
  { name: '拆检费', source: '费用', lineType: 'fee', plan: '', isDismantleFee: true },
]

function versionNoOf(quote) {
  if (!quote) return 0
  const matched = /^[VS](\d+)$/.exec(quote.code || '')
  return Number(quote.versionNo) || (matched ? Number(matched[1]) : 0)
}

/** 处理意见是动作句，报价子项名只保留被更换/维修的对象 */
function lineNameFromIssue(issue) {
  const advice = String((issue && issue.plan) || '').trim()
  const source = /补拍|补检|补充检测/.test(advice)
    ? (issue && issue.title) || ''
    : advice || (issue && issue.title) || ''
  const cleaned = String(source)
    .replace(/^建议\s*/, '')
    .replace(/^(?:需处理|需要处理|暂不处理|无需处理|需补充检测|需补检)\s*[:：]?\s*/, '')
    .replace(/^(?:更换|维修|修复|拆装|拆卸|清洗|调整|紧固|加注|补充|处理|校正|打磨)/, '')
    .replace(/[。；;，,\s]+$/, '')
    .trim()
  return cleaned || String(source).trim()
}

function emptyLine(issue, useIssue) {
  const advice = (issue && issue.plan) || ''
  const name = useIssue ? lineNameFromIssue(issue) : ''
  const isPart = /更换|配件/.test(advice || name)
  return {
    id: '',
    originLineId: '',
    sourceIssueId: useIssue && issue ? issue.id : '',
    name,
    plan: name ? (isPart ? '换配件' : '修复') : '修复',
    partBrand: '',
    amount: '',
    lineType: isPart ? 'part' : 'labor',
    lineTypeLabel: QUOTE_LINE_TYPE_LABEL[isPart ? 'part' : 'labor'],
    isFree: false,
    isDismantleFee: false,
    createsWork: true,
    hasSplitFees: false,
    partFee: 0,
    laborFee: 0,
  }
}

function toFormLine(line, copy) {
  const amount = Number(line.amount) || 0
  return {
    id: copy ? '' : line.id || '',
    originLineId: copy ? line.id || '' : line.originLineId || '',
    sourceIssueId: line.sourceIssueId || line.issueId || '',
    name: line.name || '',
    plan: line.plan || '',
    partBrand: line.partBrand || '',
    amount: line.isFree ? '0' : String(amount),
    lineType: line.lineType || 'repair',
    lineTypeLabel: QUOTE_LINE_TYPE_LABEL[line.lineType] || QUOTE_LINE_TYPE_LABEL.repair,
    isFree: !!line.isFree,
    isDismantleFee: !!line.isDismantleFee,
    createsWork: line.createsWork !== false,
    hasSplitFees: !!(Number(line.partFee) || Number(line.laborFee)),
    partFee: Number(line.partFee) || 0,
    laborFee: Number(line.laborFee) || 0,
  }
}

function totalOf(lines) {
  return (lines || []).reduce((sum, line) => sum + (line.isFree ? 0 : Number(line.amount) || 0), 0)
}

function statusOf(quote, editing) {
  if (editing) return { label: '草稿', tone: 'orange' }
  if (!quote) return { label: '待报价', tone: 'orange' }
  if (quote.status === 'confirmed') return { label: '已确认', tone: 'green' }
  if (quote.status === 'issued') return { label: '待车主确认', tone: 'orange' }
  return { label: '待报价', tone: 'orange' }
}

function nextStage(quote) {
  if (!quote) return 'prequote'
  if (quote.stage === 'prequote') return 'disassembly'
  return quote.stage || 'prequote'
}

Page({
  data: {
    ready: false,
    albumId: '',
    prefillIssueId: '',
    activeQuoteId: '',
    plate: '',
    model: '',
    groups: [],
    pendingCount: 0,
    saving: false,
    dirty: false,
    activeQuick: null,
    stageOptions: STAGE_OPTIONS,
    lineTypeOptions: LINE_TYPE_OPTIONS,
  },

  onLoad(options) {
    const opts = options || {}
    wx.setNavigationBarTitle({ title: '报价' })
    this.setData({
      albumId: opts.albumId || '',
      prefillIssueId: opts.issueId || '',
      activeQuoteId: opts.quoteId || '',
    })
  },

  onShow() {
    if (this.data.albumId) this.refresh()
  },

  buildGroups(view) {
    const quotes = view.quotes || []
    const requestedQuote = quotes.find((q) => q.id === this.data.activeQuoteId)
    const focusIssueId = this.data.prefillIssueId || (requestedQuote && requestedQuote.issueId) || ''
    const groups = (view.issues || []).map((issue) => {
      const chain = quotes.filter((q) => (q.issueId || '') === issue.id)
      const current = [...chain].reverse().find((q) => q.status !== 'cancelled') || null
      const shouldCopy = !!current && ['issued', 'confirmed'].includes(current.status) && current.id === (requestedQuote && requestedQuote.id)
      const focused = focusIssueId === issue.id
      const editing = !current || current.status === 'draft' || shouldCopy || (focused && ['issued', 'confirmed'].includes(current.status))
      const copying = editing && current && current.status !== 'draft'
      const mode = !current ? 'new' : current.status === 'draft' ? 'draft' : copying ? 'copy' : 'view'
      const nextVersion = chain.reduce(
        (max, quote) => (/^V\d+$/.test(quote.code || '') ? Math.max(max, versionNoOf(quote)) : max),
        0,
      ) + 1
      const status = statusOf(current, editing)
      const lines = current
        ? (current.lines || []).map((line) => toFormLine(line, copying))
        : [emptyLine(issue, true)]
      const stage = copying ? nextStage(current) : (current && current.stage) || 'prequote'
      const code = copying || !current ? `V${nextVersion}` : current.code
      const stageLabel = QUOTE_STAGE_LABEL[stage]
      return {
        id: issue.id,
        issueId: issue.id,
        title: issue.title,
        summary: issue.diagnosis || issue.summary || '',
        currentId: current ? current.id : '',
        quoteId: current && current.status === 'draft' ? current.id : '',
        baseVersionId: copying ? current.id : (current && current.baseVersionId) || '',
        mode,
        editing,
        lines,
        totalText: money(totalOf(lines)),
        versionNo: copying || !current ? nextVersion : versionNoOf(current),
        nextVersionNo: nextVersion,
        code,
        metaLine: editing ? code : `${code} · ${stageLabel}`,
        versionCount: chain.length,
        stage,
        stageLabel,
        statusLabel: status.label,
        statusTone: status.tone,
        canCancel: mode === 'draft',
      }
    })
    return {
      groups,
      pendingCount: groups.filter((group) => group.editing).length,
    }
  },

  async refresh() {
    if (!this.data.albumId) return
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      this._view = view
      const page = this.buildGroups(view)
      this.setData({
        ready: true,
        plate: (view.album && (view.album.plate || view.album.albumNo)) || '',
        model: (view.album && view.album.modelLine) || '',
        groups: page.groups,
        pendingCount: page.pendingCount,
        activeQuick: null,
        prefillIssueId: '',
        activeQuoteId: '',
      })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  markDirty() {
    if (this.data.dirty) return
    this.setData({ dirty: true })
    if (wx.enableAlertBeforeUnload) {
      try {
        wx.enableAlertBeforeUnload({ message: '修改尚未保存，离开将丢失' })
      } catch (e) {}
    }
  },

  clearDirty() {
    if (!this.data.dirty) return
    this.setData({ dirty: false })
    if (wx.disableAlertBeforeUnload) {
      try {
        wx.disableAlertBeforeUnload()
      } catch (e) {}
    }
  },

  onStageChange(e) {
    const g = Number(e.currentTarget.dataset.g)
    const option = STAGE_OPTIONS[Number(e.detail.value)]
    const group = this.data.groups[g]
    if (!group || !option) return
    this.setData({
      [`groups[${g}].stage`]: option.value,
      [`groups[${g}].stageLabel`]: option.label,
    })
    this.markDirty()
  },

  onEditGroup(e) {
    const g = Number(e.currentTarget.dataset.g)
    const group = this.data.groups[g]
    const current = ((this._view && this._view.quotes) || []).find((q) => q.id === group.currentId)
    if (!group || !current || group.editing) return
    const versionNo = group.nextVersionNo
    const stage = nextStage(current)
    const lines = (current.lines || []).map((line) => toFormLine(line, true))
    this.setData({
      [`groups[${g}]`]: {
        ...group,
        mode: 'copy',
        editing: true,
        quoteId: '',
        baseVersionId: current.id,
        lines,
        totalText: money(totalOf(lines)),
        versionNo,
        code: `V${versionNo}`,
        metaLine: `V${versionNo}`,
        stage,
        stageLabel: QUOTE_STAGE_LABEL[stage],
        statusLabel: '草稿',
        statusTone: 'orange',
        canCancel: false,
      },
      pendingCount: this.data.pendingCount + 1,
    })
    this.markDirty()
  },

  onAddLine(e) {
    const g = Number(e.currentTarget.dataset.g)
    const group = this.data.groups[g]
    if (!group || !group.editing) return
    const lines = group.lines.concat(emptyLine(null, false))
    this.setData({
      [`groups[${g}].lines`]: lines,
      activeQuick: null,
    })
    this.markDirty()
  },

  onRemoveLine(e) {
    const g = Number(e.currentTarget.dataset.g)
    const index = Number(e.currentTarget.dataset.i)
    const group = this.data.groups[g]
    if (!group || !group.editing) return
    const lines = group.lines.slice()
    lines.splice(index, 1)
    this.setData({
      [`groups[${g}].lines`]: lines,
      [`groups[${g}].totalText`]: money(totalOf(lines)),
      activeQuick: null,
    })
    this.markDirty()
  },

  onLineTypeChange(e) {
    const g = Number(e.currentTarget.dataset.g)
    const index = Number(e.currentTarget.dataset.i)
    const option = LINE_TYPE_OPTIONS[Number(e.detail.value)]
    const line = this.data.groups[g] && this.data.groups[g].lines[index]
    if (!line || !option) return
    this.setData({
      [`groups[${g}].lines[${index}].lineType`]: option.value,
      [`groups[${g}].lines[${index}].lineTypeLabel`]: option.label,
      [`groups[${g}].lines[${index}].plan`]: option.value === 'part' ? '换配件' : option.value === 'fee' ? '' : '修复',
      [`groups[${g}].lines[${index}].isDismantleFee`]: false,
      [`groups[${g}].lines[${index}].createsWork`]: option.value !== 'fee',
      activeQuick: null,
    })
    this.markDirty()
  },

  onLineInput(e) {
    const g = Number(e.currentTarget.dataset.g)
    const index = Number(e.currentTarget.dataset.i)
    const field = e.currentTarget.dataset.field
    const group = this.data.groups[g]
    const line = group && group.lines[index]
    if (!line || !field) return
    const value = e.detail.value
    const next = { ...line, [field]: value }
    if (field === 'name') next.sourceIssueId = ''
    if (field === 'amount' && next.hasSplitFees) {
      const amount = Number(value) || 0
      next.partFee = Math.min(next.partFee, amount)
      next.laborFee = amount - next.partFee
    }
    const lines = group.lines.slice()
    lines[index] = next
    const patch = {
      [`groups[${g}].lines[${index}]`]: next,
      [`groups[${g}].totalText`]: money(totalOf(lines)),
    }
    if (field === 'name') patch.activeQuick = this.quickFor(g, index, value)
    this.setData(patch)
    this.markDirty()
  },

  onNameFocus(e) {
    const g = Number(e.currentTarget.dataset.g)
    const index = Number(e.currentTarget.dataset.i)
    if (!this.data.groups[g] || !this.data.groups[g].editing) return
    this.setData({ activeQuick: this.quickFor(g, index, '') })
  },

  onNameBlur(e) {
    const g = Number(e.currentTarget.dataset.g)
    const index = Number(e.currentTarget.dataset.i)
    setTimeout(() => {
      const active = this.data.activeQuick
      if (active && active.g === g && active.i === index) this.setData({ activeQuick: null })
    }, 200)
  },

  onOtherFocus() {
    if (this.data.activeQuick) this.setData({ activeQuick: null })
  },

  quickFor(g, lineIndex, query) {
    const keyword = String(query || '').trim().toLowerCase()
    const groups = this.data.groups || []
    const currentLines = (groups[g] && groups[g].lines) || []
    const usedSources = new Set()
    groups.forEach((group, groupIndex) => {
      ;(group.lines || []).forEach((line, index) => {
        if (groupIndex === g && index === lineIndex) return
        if (line.sourceIssueId) usedSources.add(line.sourceIssueId)
      })
    })
    const discoveries = (this._view && this._view.issues) || []
    const discoveryItems = discoveries
      .map((issue) => ({
        key: `issue_${issue.id}`,
        name: issue.plan || issue.title,
        source: issue.title,
        sourceIssueId: issue.id,
        lineType: /更换|配件/.test(issue.plan || '') ? 'part' : 'labor',
        plan: /更换|配件/.test(issue.plan || '') ? '换配件' : '修复',
        disabled: usedSources.has(issue.id),
      }))
      .filter((item) => item.name && (!keyword || `${item.name}${item.source}`.toLowerCase().includes(keyword)))
      .map((item) => ({ ...item, meta: item.disabled ? '已在本单' : item.source }))
    const commonItems = COMMON_ITEMS.map((item, index) => {
      const disabled = currentLines.some(
        (line, indexOfLine) => indexOfLine !== lineIndex && line.name === item.name,
      )
      return {
        ...item,
        key: `common_${index}`,
        sourceIssueId: '',
        isDismantleFee: !!item.isDismantleFee,
        disabled,
        meta: disabled ? '已在本单' : item.source,
      }
    }).filter((item) => !keyword || `${item.name}${item.source}`.toLowerCase().includes(keyword))
    const quickGroups = []
    if (discoveryItems.length) quickGroups.push({ title: '检测发现', items: discoveryItems })
    if (commonItems.length) quickGroups.push({ title: '常用项目', items: commonItems })
    return { g, i: lineIndex, groups: quickGroups }
  },

  onQuickSelect(e) {
    const item = e.currentTarget.dataset.item
    const g = Number(e.currentTarget.dataset.g)
    const index = Number(e.currentTarget.dataset.i)
    const group = this.data.groups[g]
    const line = group && group.lines[index]
    if (!item || item.disabled || !line) return
    const next = {
      ...line,
      name: item.name,
      sourceIssueId: item.sourceIssueId || '',
      lineType: item.lineType || 'labor',
      lineTypeLabel: QUOTE_LINE_TYPE_LABEL[item.lineType] || QUOTE_LINE_TYPE_LABEL.labor,
      plan: item.plan || '',
      isDismantleFee: !!item.isDismantleFee,
      createsWork: item.lineType !== 'fee',
    }
    this.setData({
      [`groups[${g}].lines[${index}]`]: next,
      activeQuick: null,
    })
    this.markDirty()
  },

  onToggleFree(e) {
    const g = Number(e.currentTarget.dataset.g)
    const index = Number(e.currentTarget.dataset.i)
    const group = this.data.groups[g]
    const line = group && group.lines[index]
    if (!line || !group.editing) return
    const isFree = !line.isFree
    const lines = group.lines.slice()
    lines[index] = { ...line, isFree, amount: isFree ? '0' : '' }
    this.setData({
      [`groups[${g}].lines[${index}]`]: lines[index],
      [`groups[${g}].totalText`]: money(totalOf(lines)),
      activeQuick: null,
    })
    this.markDirty()
  },

  onCancelDraft(e) {
    const g = Number(e.currentTarget.dataset.g)
    const group = this.data.groups[g]
    if (!group || !group.quoteId) return
    wx.showModal({
      title: `作废 ${group.code}`,
      content: this.data.dirty ? '本页未保存修改将同时丢失。' : '作废后可重新创建报价。',
      success: async (res) => {
        if (!res.confirm) return
        try {
          await api.cancelRepairQuote(this.data.albumId, group.quoteId)
          this.clearDirty()
          await this.refresh()
          wx.showToast({ title: '草稿已作废', icon: 'none' })
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
        }
      },
    })
  },

  validate(groups) {
    const targets = groups.filter((group) => group.editing && (group.mode !== 'new' || group.lines.length))
    for (const group of targets) {
      if (!group.lines.length) {
        wx.showToast({ title: `${group.title}至少添加一个子项`, icon: 'none' })
        return null
      }
      if (group.lines.some((line) => !(line.name || '').trim())) {
        wx.showToast({ title: '请填写子项名称', icon: 'none' })
        return null
      }
      if (group.lines.some((line) => !line.isFree && !(Number(line.amount) > 0))) {
        wx.showToast({ title: '请填写价格，或标记为免费', icon: 'none' })
        return null
      }
    }
    return targets
  },

  async onSend() {
    if (this.data.saving) return
    const targets = this.validate(this.data.groups)
    if (!targets) return
    if (!targets.length) {
      wx.showToast({ title: '没有待发送的报价', icon: 'none' })
      return
    }
    this.setData({ saving: true, activeQuick: null })
    try {
      const quoteIds = []
      for (const group of targets) {
        const lines = group.lines.map((line) => {
          const payload = {
            name: (line.name || '').trim(),
            amount: line.isFree ? 0 : Number(line.amount) || 0,
            plan: line.plan || '',
            partBrand: (line.partBrand || '').trim(),
            lineType: line.lineType || 'repair',
            sourceIssueId: line.sourceIssueId || '',
            originLineId: line.originLineId || '',
            isFree: !!line.isFree,
            isDismantleFee: !!line.isDismantleFee,
            createsWork: line.createsWork !== false,
          }
          if (line.hasSplitFees) {
            payload.partFee = line.isFree ? 0 : Number(line.partFee) || 0
            payload.laborFee = line.isFree ? 0 : Number(line.laborFee) || 0
          }
          return payload
        })
        let quote
        if (group.mode === 'draft' && group.quoteId) {
          quote = await api.updateRepairQuoteDraft(this.data.albumId, group.quoteId, {
            stage: group.stage,
            lines,
          })
        } else {
          quote = await api.createRepairQuote(this.data.albumId, {
            kind: 'formal',
            issueId: group.issueId,
            stage: group.stage,
            baseVersionId: group.baseVersionId || '',
            lines,
          })
        }
        quoteIds.push(quote.id)
      }
      const result = await api.batchIssueRepairQuote(this.data.albumId, quoteIds)
      this.clearDirty()
      await this.refresh()
      const sent = (result && result.sent) || []
      const skipped = (result && result.skipped) || []
      wx.showToast({
        title: skipped.length ? `已发 ${sent.length} 项，${skipped.length} 项未发出` : '已发给车主',
        icon: 'none',
      })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '发送失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },

  onInspection() {
    wx.navigateBack()
  },
})
