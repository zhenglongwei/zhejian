const {
  buildFindingGroups,
  buildQuoteLinesView,
  stripTotalPrefix,
} = require('../../utils/service-doc-sheet-view')

function agreedTotalText(rows, decisions) {
  const total = (rows || []).reduce((sum, row) => {
    const pick = (decisions || {})[row.key]
    return sum + (pick && pick.decision === 'agree' ? Number(row.amount) || 0 : 0)
  }, 0)
  return `¥${total.toLocaleString('zh-CN')}`
}

Component({
  properties: {
    /** 单据展示对象（与 ownerFlow doc / completedStep 对齐） */
    doc: {
      type: Object,
      value: {},
    },
    /** owner | merchant */
    mode: {
      type: String,
      value: 'owner',
    },
    confirming: {
      type: Boolean,
      value: false,
    },
    /** 是否展示单头（时间线内嵌时可保留） */
    showHeader: {
      type: Boolean,
      value: true,
    },
    storePhone: {
      type: String,
      value: '',
    },
    /** preview | edit — edit 时点图抛出 imageedit，由父页打开打码 */
    imageTapMode: {
      type: String,
      value: 'preview',
    },
    /** 车主检测报告用来判断「需要处理」分段 */
    quoteLines: {
      type: Array,
      value: [],
    },
  },

  data: {
    storeInitial: '店',
    findingGroups: [],
    quoteLineRows: [],
    totalAmountText: '',
    expandedAdvice: {},
    expandedNotes: {},
    /** 逐项授权：key 为行 key，值为 { decision, note } */
    decisions: {},
    selectedTotalText: '',
    reasonPresets: ['价格超出预期', '先观察', '下次再处理', '等配件'],
  },

  observers: {
    'doc, mode, quoteLines': function syncSheet(doc, mode, quoteLines) {
      const nextId = doc && doc.id
      const keepExpand = nextId && nextId === this._sheetDocId
      this._sheetDocId = nextId || ''
      const sourceLines = (doc && doc.lines) || []
      const quoteLineRows = buildQuoteLinesView(sourceLines)
      const nextDecisions = {}
      quoteLineRows.forEach((row, index) => {
        const line = sourceLines[index] || {}
        const saved = ['agree', 'defer', 'reject'].includes(row.decision)
          ? row.decision
          : 'agree'
        nextDecisions[row.key] = {
          decision: saved,
          note: String((line && line.decisionNote) || ''),
        }
      })
      const keepDecision = keepExpand && Object.keys(this.data.decisions || {}).length
      const decisions = keepDecision ? this.data.decisions : nextDecisions
      this.setData({
        storeInitial: String((doc && doc.storeName) || '').trim().charAt(0) || '店',
        findingGroups: buildFindingGroups((doc && doc.findings) || [], {
          groupForOwner: mode === 'owner',
          quoteLines: quoteLines || [],
        }),
        quoteLineRows,
        decisions,
        selectedTotalText: quoteLineRows.length ? agreedTotalText(quoteLineRows, decisions) : '',
        totalAmountText: stripTotalPrefix((doc && doc.totalAmountLabel) || ''),
        expandedAdvice: keepExpand ? this.data.expandedAdvice : {},
        expandedNotes: keepExpand ? this.data.expandedNotes : {},
      })
    },
  },

  methods: {
    onPickDecision(e) {
      const dataset = (e && e.currentTarget && e.currentTarget.dataset) || {}
      const key = String(dataset.key || '').trim()
      const decision = String(dataset.decision || '').trim()
      if (!key || !['agree', 'defer', 'reject'].includes(decision)) return
      const prev = this.data.decisions[key] || {}
      const decisions = {
        ...this.data.decisions,
        [key]: {
          decision,
          note: decision === 'agree' ? '' : String(prev.note || ''),
        },
      }
      this.setData({
        decisions,
        selectedTotalText: agreedTotalText(this.data.quoteLineRows, decisions),
      })
    },

    onPickReason(e) {
      const dataset = (e && e.currentTarget && e.currentTarget.dataset) || {}
      const key = String(dataset.key || '').trim()
      const preset = String(dataset.preset || '').trim()
      if (!key || !preset) return
      const prev = this.data.decisions[key] || {}
      this.setData({
        decisions: {
          ...this.data.decisions,
          [key]: { ...prev, note: prev.note === preset ? '' : preset },
        },
      })
    },

    onDecisionNoteInput(e) {
      const dataset = (e && e.currentTarget && e.currentTarget.dataset) || {}
      const key = String(dataset.key || '').trim()
      if (!key) return
      const prev = this.data.decisions[key] || {}
      this.setData({
        decisions: {
          ...this.data.decisions,
          [key]: { ...prev, note: String((e.detail && e.detail.value) || '') },
        },
      })
    },
    onToggleAdvice(e) {
      const key = e.currentTarget.dataset.key
      if (!key) return
      this.setData({
        [`expandedAdvice.${key}`]: !this.data.expandedAdvice[key],
      })
    },

    onToggleNote(e) {
      const key = e.currentTarget.dataset.key
      if (!key) return
      this.setData({
        [`expandedNotes.${key}`]: !this.data.expandedNotes[key],
      })
    },

    onConfirmTap() {
      const doc = this.data.doc || {}
      if (this.data.confirming || !doc.needsConfirm || !doc.id) return
      const isQuote = doc.kind === 'quote_confirm' || doc.kind === 'addon_quote_confirm'
      const decisions = isQuote
        ? this.data.quoteLineRows.map((row) => {
            const pick = this.data.decisions[row.key] || { decision: 'agree', note: '' }
            return {
              id: row.id,
              name: row.name,
              decision: pick.decision,
              note: pick.note || '',
            }
          })
        : []
      this.triggerEvent('confirm', { nodeId: doc.id, decisions })
    },

    onRejectTap() {
      const doc = this.data.doc || {}
      if (this.data.confirming || !doc.needsConfirm || !doc.id) return
      this.triggerEvent('reject', { nodeId: doc.id, isAddon: Boolean(doc.isAddon) })
    },

    onContactStore() {
      const phone = String(this.data.storePhone || '').trim()
      if (!phone) return
      wx.makePhoneCall({ phoneNumber: phone })
    },

    /** 交车凭证里的「相关报告」入口：交给页面直接打开目标报告 */
    onDocLink(e) {
      const dataset = (e && e.currentTarget && e.currentTarget.dataset) || {}
      const nodeId = String(dataset.nodeId || '').trim()
      if (!nodeId) return
      this.triggerEvent('doclink', {
        nodeId,
        kind: String(dataset.kind || ''),
        title: String(dataset.title || ''),
      })
    },

    onPreviewImage(e) {
      const url = e.currentTarget.dataset.url
      const list = e.currentTarget.dataset.urls
      let urls = []
      if (Array.isArray(list)) {
        urls = list
          .map((row) =>
            typeof row === 'string' ? row : row && (row.url || row.evidenceUrl || row),
          )
          .filter(Boolean)
      }
      if (!url) return
      if (this.data.imageTapMode === 'edit') {
        this.triggerEvent('imageedit', { url, urls: urls.length ? urls : [url] })
        return
      }
      wx.previewImage({
        current: url,
        urls: urls.length ? urls : [url],
      })
    },
  },
})
