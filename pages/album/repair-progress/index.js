const {
  fetchRepairProgress,
  signRepairDelivery,
  confirmRepairQuote,
  confirmRepairScopeAuthorization,
} = require('../../../services/service-album')
const { uploadImagesBatch } = require('../../../utils/media-upload')

function pad(n) {
  return n < 10 ? `0${n}` : `${n}`
}

function formatDateTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

function formatTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatDateDash(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 授权金额随勾选实时重算：确认额取 amount，上限取 amountMax。 */
function sumAuthAmounts(lines, authorizedIds) {
  let total = 0
  let upper = 0
  ensureArray(lines).forEach((line) => {
    if (!authorizedIds[line.id]) return
    total += Number(line.amount) || 0
    upper += Number(line.amountMax) || Number(line.amount) || 0
  })
  const yuan = (n) => `¥${Math.round(n).toLocaleString('zh-CN')}`
  return { authAmountText: yuan(total), authUpperText: yuan(upper) }
}

function ensureArray(v) {
  return Array.isArray(v) ? v : []
}

function maskPhone(phone) {
  const s = String(phone || '').trim()
  if (!s) return ''
  if (s.length < 7) return s
  return `${s.slice(0, 3)}****${s.slice(-4)}`
}

/** "王先生 · 138****6621（已验证）"；缺姓名时只展示脱敏手机号。 */
function buildOwnerDisplay(name, phone) {
  const masked = maskPhone(phone)
  const n = String(name || '').trim()
  const parts = []
  if (n) parts.push(n)
  if (masked) parts.push(masked)
  let text = parts.join(' · ')
  if (masked) text += '（已验证）'
  return text
}

/** 把 backend 的 checks+roadTest 映射成 O3 自检行 results；若已直接给 results 则透传。 */
function buildInspectionResults(finalInspection) {
  const fi = finalInspection || {}
  if (Array.isArray(fi.results) && fi.results.length) return fi.results
  const checks = fi.checks || {}
  const roadTest = fi.roadTest || {}
  return [
    { label: '扭矩复紧', pass: !!checks.torque, value: checks.torque ? '已复紧' : '未通过' },
    {
      label: '路试',
      pass: !!checks.roadTest,
      // 结论若已自带里程（如“路试 12km…”）就不再重复拼前缀
      value: checks.roadTest
        ? (roadTest.result || `${roadTest.distanceKm || 0}km`)
        : '未通过',
    },
    { label: '车内清洁', pass: !!checks.cleaning, value: checks.cleaning ? '已做' : '未做' },
  ]
}

/** 把 {km, days} 映射成 O5 质保法定+承诺文案。 */
function buildWarrantyText(card) {
  const c = card || {}
  if (c.fullText) return c.fullText
  const km = Number(c.km)
  const days = Number(c.days)
  const legal = '小修 / 专项修理法定不低于 2,000 公里或 10 日；本店承诺 '
  if (Number.isFinite(km) && km > 0 && Number.isFinite(days) && days > 0) {
    return legal + `${km.toLocaleString('zh-CN')} 公里或 ${days} 日`
  }
  return ''
}

/** O4 结算分项的 row__sub 文案。 */
function buildSettlementSubs(settlement) {
  const s = settlement || {}
  const lines = ensureArray(s.completedLines)
  const amounts = s.amounts || {}
  const firstPartType = lines.map((l) => l && l.partType).find(Boolean)
  const n = lines.length
  return {
    materialSub: n ? `${n} 项${firstPartType ? ' · ' + firstPartType : ''}` : '',
    laborSub: n ? `${n} 项` : '',
    processingSub: Number(amounts.processingFee) > 0 ? '含外协加工' : '本单无外协',
  }
}

/** 把后端原始字段归一化成 wxml 直接可用的展示字段（不改动原始业务字段）。 */
function normalizeInfo(raw) {
  const info = raw ? { ...raw } : {}
  const album = info.album ? { ...info.album } : {}
  album.ownerPhoneMasked = maskPhone(album.ownerPhone || album.owner)
  album.ownerDisplay = buildOwnerDisplay(album.ownerName, album.ownerPhone || album.owner)
  info.album = album
  if (info.finalInspection) {
    const results = buildInspectionResults(info.finalInspection)
    info.finalInspection = {
      ...info.finalInspection,
      results,
      passCount: results.filter((r) => r.pass).length,
    }
  }
  if (info.certificate) {
    const cert = { ...info.certificate }
    if (!cert.inspector) cert.inspector = cert.issuedBy || ''
    cert.issuedAtText = formatDateTime(cert.issuedAt)
    info.certificate = cert
  }
  if (info.settlement) {
    info.settlement = { ...info.settlement, ...buildSettlementSubs(info.settlement) }
  }
  if (info.delivery && info.delivery.warrantyCard) {
    const wc = { ...info.delivery.warrantyCard }
    wc.fullText = buildWarrantyText(wc)
    info.delivery = { ...info.delivery, warrantyCard: wc }
  }
  if (info.intake && Array.isArray(info.intake.belongings)) {
    const list = info.intake.belongings
    const present = list.filter((x) => x && x.present).length
    info.intake = {
      ...info.intake,
      belongingsText: list.length
        ? present === list.length
          ? `${list.length} 项齐全`
          : `${present}/${list.length} 项`
        : '',
    }
  }
  // 授权有效期由后端给（原型 7 天窗口），无则按 issuedAt + 7 天兜底。
  if (info.pendingQuote) {
    const auth = info.pendingQuote.authorization || {}
    const from = new Date(auth.validFrom || info.pendingQuote.issuedAt || '')
    if (!Number.isNaN(from.getTime())) {
      const to = new Date(auth.validTo || from.getTime() + 7 * 24 * 60 * 60 * 1000)
      info.pendingQuote = {
        ...info.pendingQuote,
        authValidRange: `${formatDateDash(from)} 至 ${pad(to.getMonth() + 1)}-${pad(to.getDate())}`,
      }
    }
  }
  return info
}

function computeBand(screen, info) {
  const delivery = (info && info.delivery) || {}
  const work = (info && info.work) || {}
  const finalInspection = (info && info.finalInspection) || {}
  const album = (info && info.album) || {}
  const items = work.items || []
  switch (screen) {
    case 'o0':
      return { show: true, title: '', meta: '已进场 · 正在做车辆交接', pill: '待签' }
    case 'o1':
      return { show: false, title: '', meta: '', pill: '' }
    case 'o2': {
      const first = items[0] || {}
      const parts = []
      if (first.assignee) parts.push(first.assignee)
      if (first.stall) parts.push(`工位 ${first.stall}`)
      const meta =
        parts.join(' · ') ||
        (work.total ? `${work.done || 0}/${work.total} 项 · 进行中` : '门店正在施工')
      return { show: true, title: '施工中', meta, pill: '实时' }
    }
    case 'o3':
      return {
        show: true,
        title: '车已完工',
        meta: finalInspection.inspectedAt
          ? `自检通过 · ${formatTime(finalInspection.inspectedAt)}`
          : '自检通过',
        pill: '可验收',
      }
    case 'o4':
      return { show: false, title: '', meta: '', pill: '' }
    case 'o5': {
      const when = delivery.ownerSignedAt || delivery.deliveredAt
      const meta = [album.plate, when ? formatDateDash(when) : ''].filter(Boolean).join(' · ')
      return { show: true, title: '交车报告', meta, pill: delivery.ownerSignedAt ? '已验收' : '待验收' }
    }
    default:
      return { show: true, title: '', meta: '', pill: '' }
  }
}

/** 后端未返回 screen 时的兜底推断。 */
function guessScreen(info) {
  const delivery = info.delivery || {}
  const settlement = info.settlement || {}
  const finalInspection = info.finalInspection || {}
  const work = info.work || {}
  const paid = !!settlement.paidAt
  const inspectionDeclared = !!finalInspection.declared
  if (delivery.delivered || delivery.ownerSignedAt) return 'o5'
  if (paid) return 'o4'
  if (inspectionDeclared) return 'o3'
  const quote = info.pendingQuote || {}
  const auth = quote.authorization || {}
  // 正式报价已发但还没做维修范围授权 → 先停在 O0
  if (quote.lines && quote.lines.length && auth.confirmed === false) return 'o0'
  if (info.quotePending) return 'o1'
  if ((work.items || []).length > 0) return 'o2'
  return 'o0'
}

Page({
  data: {
    albumId: '',
    info: null,
    screen: '',
    band: { show: true, title: '', meta: '', pill: '' },
    loading: true,
    error: '',
    signing: false,
    hasSignature: false,
    submitting: false,
    authorizedLineIds: {},
    authAmountText: '',
    authUpperText: '',
    authSubmitting: false,
    ownerPaidAck: false,
    addonSubmitting: false,
  },

  onLoad(options) {
    this.setData({ albumId: options.albumId || '' })
    if (!this.data.albumId) {
      this.setData({ loading: false, error: '缺少档案参数' })
      return
    }
    this.load()
  },

  onShow() {
    if (this.data.albumId && !this.data.loading) this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    try {
      const raw = await fetchRepairProgress(this.data.albumId)
      const info = normalizeInfo(raw)
      const screen = (raw && raw.screen) || guessScreen(info)
      // O1 报价确认在独立页 quote-confirm（已按原型对齐），直接跳转过去
      if (screen === 'o1') {
        wx.redirectTo({ url: `/pages/album/quote-confirm/index?albumId=${this.data.albumId}` })
        return
      }
      const band = computeBand(screen, info)
      const authorizedLineIds = {}
      if (info.pendingQuote && info.pendingQuote.lines) {
        const auth = info.pendingQuote.authorization || {}
        const saved = {}
        ;(auth.lines || []).forEach((row) => {
          if (row && row.lineId) saved[row.lineId] = row.authorized !== false
        })
        info.pendingQuote.lines.forEach((line) => {
          authorizedLineIds[line.id] = saved[line.id] !== false
        })
      }
      const lines = (info.pendingQuote && info.pendingQuote.lines) || []
      const authAmounts = sumAuthAmounts(lines, authorizedLineIds)
      this.setData({
        info,
        screen,
        band,
        loading: false,
        error: '',
        authorizedLineIds,
        authAmountText: authAmounts.authAmountText,
        authUpperText: authAmounts.authUpperText,
        ownerPaidAck: this.data.ownerPaidAck,
      })
    } catch (err) {
      this.setData({
        loading: false,
        error: (err && err.message) || '加载失败，请稍后重试',
      })
    }
  },

  onPreviewImage(e) {
    const urls = e.currentTarget.dataset.urls || []
    const current = e.currentTarget.dataset.current
    if (!urls.length) return
    wx.previewImage({ urls, current })
  },

  onPreviewSign() {
    const url = this.data.info && this.data.info.delivery && this.data.info.delivery.ownerSignature
    if (!url) return
    wx.previewImage({ urls: [url] })
  },

  // ---- O0 接车确认 ----
  onToggleAuthLine(e) {
    const id = e.currentTarget.dataset.id
    const next = { ...this.data.authorizedLineIds }
    next[id] = !next[id]
    const lines = (this.data.info && this.data.info.pendingQuote && this.data.info.pendingQuote.lines) || []
    const authAmounts = sumAuthAmounts(lines, next)
    this.setData({
      authorizedLineIds: next,
      authAmountText: authAmounts.authAmountText,
      authUpperText: authAmounts.authUpperText,
    })
  },

  goQuoteConfirm() {
    const info = this.data.info
    if (!info || !info.quotePending) {
      wx.showToast({ title: '暂无待确认报价', icon: 'none' })
      return
    }
    // 把 O0 的授权勾选带给 O1（默认全选，O0 点掉的在 O1 保持不选）
    const selected = Object.keys(this.data.authorizedLineIds).filter(
      (id) => this.data.authorizedLineIds[id],
    )
    try {
      wx.setStorageSync(`repairAuthSelection_${this.data.albumId}`, selected)
    } catch (e) {
      // ignore
    }
    const url = `/pages/album/quote-confirm/index?albumId=${this.data.albumId}`
    wx.navigateTo({ url })
  },

  async onConfirmAuth() {
    if (this.data.authSubmitting) return
    const ids = this.data.authorizedLineIds || {}
    const lines = Object.keys(ids).map((lineId) => ({ lineId, authorized: !!ids[lineId] }))
    if (!lines.some((line) => line.authorized)) {
      wx.showToast({ title: '至少授权一项', icon: 'none' })
      return
    }
    this.setData({ authSubmitting: true })
    try {
      await confirmRepairScopeAuthorization(this.data.albumId, { lines })
      // 把授权勾选带给 O1 报价确认页，点掉的项目在 O1 保持不选
      const selected = lines.filter((line) => line.authorized).map((line) => line.lineId)
      wx.setStorageSync(`repairAuthSelection_${this.data.albumId}`, selected)
      await this.load()
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '授权失败', icon: 'none' })
    } finally {
      this.setData({ authSubmitting: false })
    }
  },

  // ---- O2 增项确认 ----
  onAgreeAddon() {
    // 复用报价确认页，让车主逐项确认增项
    this.goQuoteConfirm()
  },

  async onRejectAddon() {
    const info = this.data.info
    const pending = info && info.pendingQuote
    if (!pending) return
    const modal = await new Promise((resolve) => {
      wx.showModal({
        title: '暂不处理这项增项？',
        content: '不做也不影响已确认的项目和金额',
        confirmText: '暂不处理',
        confirmColor: '#999',
        success: resolve,
      })
    })
    if (!modal.confirm) return
    this.setData({ addonSubmitting: true })
    try {
      const decisions = (pending.lines || []).map((line) => ({
        lineId: line.id,
        decision: 'reject',
      }))
      await confirmRepairQuote(this.data.albumId, { decisions, entrustConfirmed: true })
      wx.showToast({ title: '已告知门店暂不处理', icon: 'none' })
      this.load()
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
    } finally {
      this.setData({ addonSubmitting: false })
    }
  },

  // ---- O4 车主付款告知 ----
  onAckPaid() {
    this.setData({ ownerPaidAck: true })
    wx.showToast({ title: '已告知门店，核对后更新状态', icon: 'none' })
  },

  // ---- O5 签字 ----
  onSign() {
    this.setData({ signing: true, hasSignature: false })
  },

  onCloseSign() {
    this.setData({ signing: false })
  },

  onSignMove(e) {
    const { x, y } = e.touches[0]
    const ctx = this.ctx
    if (!this.lastPoint) {
      this.lastPoint = { x, y }
      ctx.beginPath()
      ctx.moveTo(x, y)
    } else {
      ctx.lineTo(x, y)
      ctx.stroke()
      this.lastPoint = { x, y }
    }
    this.setData({ hasSignature: true })
  },

  onSignEnd() {
    this.lastPoint = null
  },

  clearSignature() {
    if (!this.ctx) return
    this.ctx.clearRect(0, 0, 320, 160)
    this.ctx.beginPath()
    this.setData({ hasSignature: false })
  },

  async submitSignature() {
    if (!this.data.hasSignature) {
      wx.showToast({ title: '请先签名', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    try {
      const res = await new Promise((resolve, reject) => {
        wx.canvasToTempFilePath(
          {
            canvasId: 'signCanvas',
            success: resolve,
            fail: reject,
          },
          this,
        )
      })
      const uploaded = await uploadImagesBatch([res.tempFilePath], { skipCompress: true })
      const signature = uploaded && uploaded[0] && uploaded[0].url
      if (!signature) throw new Error('签字上传失败')
      await signRepairDelivery(this.data.albumId, { signature })
      this.setData({ signing: false })
      wx.showToast({ title: '已确认交车', icon: 'success' })
      this.load()
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '提交失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  onReady() {
    this.ctx = wx.createCanvasContext('signCanvas', this)
  },
})
