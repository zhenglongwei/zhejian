const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const { mergePhotos } = require('../../utils/pending-photos');
const validation = require('../../utils/form-validation');
const { nonEmptyFields, sameAgentFields, joinLines } = require('../../utils/agent-scene');
const { formatMoney } = require('../../utils/format');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const {
  TEARDOWN_RESULTS,
  TEARDOWN_RESULT_LABELS,
  hasOpenEndedFeeTerms
} = require('../../constants/teardown');
const { confidenceLabel } = require('../../constants/ai-judgment');
const {
  createApplier,
  emptyUndo,
  rememberUndoItem,
  rememberUndoPhoto,
  undoHasChanges,
  attachUndo,
  correctionReceipt,
  latestUndoable
} = require('../../utils/assistant-draft');

function teardownRecordText(status, note) {
  if (!status) return '未记录';
  const label = TEARDOWN_RESULT_LABELS[status] || status;
  const text = String(note || '').trim();
  return status === 'normal' || !text ? label : `${label}：${text}`;
}

const RESULT_OPTIONS = TEARDOWN_RESULTS.map((value) => ({ value, label: TEARDOWN_RESULT_LABELS[value] }));
const FREE_AUTH_TERMS = '本次免费拆检，不收取拆检费用';

function authorizationStatusLabel(status) {
  if (status === 'confirmed') return '车主已同意';
  if (status === 'pending') return '待车主确认';
  return '未授权';
}

function confirmChannelText(channel) {
  if (channel === 'owner_link') return '车主通过专属链接确认';
  if (channel === 'staff_recorded') return '店员已核对线下确认';
  return '';
}

function decorateAuthorizations(authorizations) {
  return (authorizations || []).map((row) => Object.assign({}, row, {
    amountText: formatMoney(row.amount || 0),
    partsText: (row.parts && row.parts.length) ? row.parts.join('、') : (row.scopeReason || ''),
    statusLabel: authorizationStatusLabel(row.status)
  }));
}

function decorateItems(items) {
  return (items || []).map((item) => ({
    id: item.id,
    part: item.part,
    reason: item.reason,
    inspectTarget: item.inspectTarget,
    source: item.source,
    sourceLabel: item.sourceLabel,
    sourceItemName: item.sourceItemName,
    sourceText: item.sourceItemName ? `${item.sourceLabel} · ${item.sourceItemName}` : item.sourceLabel,
    result: item.result,
    resultLabel: item.resultLabel,
    resultText: item.result ? (item.resultLabel || TEARDOWN_RESULT_LABELS[item.result] || item.result) : '待记录',
    resultStateClass: item.result === 'abnormal' ? 'pill--warning' : (item.result === 'normal' ? 'pill--success' : 'pill--gray'),
    finding: item.finding,
    photos: item.photos || [],
    authorizationId: item.authorizationId,
    authorizationStatus: item.authorizationStatus,
    authorizationStatusLabel: item.authorizationStatusLabel || (item.authorizationId
      ? authorizationStatusLabel(item.authorizationStatus)
      : (item.inConfirmedQuote ? '车主已同意（报价）' : '未授权')),
    authorizationAmountText: formatMoney(item.authorizationAmount || 0),
    authorizationFeeTerms: item.authorizationFeeTerms || '',
    authorizationRisks: item.authorizationRisks || '',
    authorizationChannelText: confirmChannelText(item.authorizationConfirmChannel),
    nonTeardownBasis: item.nonTeardownBasis || null,
    editable: !!item.editable,
    recordable: !!item.recordable
  }));
}

Page({
  data: {
    orderId: '',
    loading: true,
    error: '',
    view: null,
    steps: [],
    step: 0,
    finished: false,
    precheckCompleted: false,
    canEditItems: false,
    canPublish: false,
    activeTab: 'auth',
    tabs: [],
    hero: {
      authorizedCount: 0, recordedCount: 0, missingCount: 0, pendingAuthCount: 0,
      progressText: '', emptyText: '', actionLabel: '', actionTab: 'auth'
    },
    counts: { total: 0, unbound: 0, authorized: 0, pending: 0, missingResult: 0 },
    missingResultParts: [],
    missingResultText: '',
    abnormalItems: [],
    items: [],
    candidateRows: [],
    authRows: [],
    recordRows: [],
    authorizations: [],
    reports: [],
    latestReport: null,
    reportFindings: [],
    highlightItemId: '',
    resultOptions: RESULT_OPTIONS,
    itemForm: { visible: false, id: '', part: '', reason: '', inspectTarget: '', source: 'manual', sourceItemName: '', basisReasonCode: '', basisCheckIds: [] },
    authForm: { amountYuan: '', feeTerms: '', risks: '' },
    authorizing: false,
    savingItems: false,
    savingResults: false,
    publishing: false,
    ownerLink: null,
    sharePath: '',
    shareTitle: '',
    perm: {},
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    assistantContext: { items: [] },
    assistantApplied: null,
    assistantSuggestions: [],
    abnormalResultItems: [],
    agentScene: { node: 'teardown', focusItem: '', focusField: '', summary: '', ready: false }
  },

  onLoad(options = {}) {
    this.setData({ orderId: options.id || '' }, () => {
      this.draft = orderDraft.create(this, {
        node: 'teardown',
        getOrder: () => this.data.view || null,
        isLocked: () => !this.data.view || !!this.data.finished,
        customSnapshot: () => this.serializeTeardownDraft(),
        isSnapshotEmpty: (snap) => !snap || !Array.isArray(snap.rows) || !snap.rows.length
      });
    });
  },

  onUnload() {
    if (this.draft) this.draft.flush();
  },

  // 只缓存拆检页未保存的结果选择、发现描述和草稿照片；保存成功后清掉对应草稿，再输入会重新生成。
  serializeTeardownDraft() {
    if (this.data.finished || !Array.isArray(this.data.recordRows)) return { rows: [] };
    const rows = [];
    this.data.recordRows.forEach((row) => {
      if (!row || !row.id) return;
      const baseResult = row.result || '';
      const baseFinding = row.finding || '';
      const baseUrls = new Set((row.photos || []).map((photo) => photo && photo.url).filter(Boolean));
      const draftPhotos = (row.draftPhotos || []).filter((photo) => photo && (photo.url || photo.previewUrl));
      const photoDirty = draftPhotos.some((photo) => photo.url && !baseUrls.has(photo.url));
      const dirty = String(row.draftResult || '') !== baseResult
        || String(row.draftFinding || '') !== baseFinding
        || photoDirty;
      if (!dirty) return;
      rows.push({
        id: row.id,
        draftResult: row.draftResult || '',
        draftFinding: row.draftFinding || '',
        draftPhotos: draftPhotos.map((photo) => ({
          id: photo.id || '',
          photoId: photo.photoId || '',
          url: photo.url || '',
          previewUrl: photo.previewUrl || photo.url || '',
          caption: photo.caption || ''
        }))
      });
    });
    return { rows };
  },

  restoreTeardownDraft() {
    if (!this.draft || this.data.finished) return false;
    const draft = this.draft.read();
    const rows = draft && draft.payload && Array.isArray(draft.payload.rows) ? draft.payload.rows : [];
    if (!rows.length) return false;
    const byId = new Map(rows.map((row) => [row.id, row]));
    let changed = false;
    const recordRows = this.data.recordRows.map((row) => {
      const saved = byId.get(row && row.id);
      if (!saved) return row;
      changed = true;
      const next = Object.assign({}, row);
      if (saved.draftResult !== undefined) next.draftResult = saved.draftResult;
      if (saved.draftFinding !== undefined) next.draftFinding = saved.draftFinding;
      if (Array.isArray(saved.draftPhotos)) next.draftPhotos = mergePhotos(next.draftPhotos || [], saved.draftPhotos);
      return next;
    });
    if (!changed) return false;
    this.setData({ recordRows }, () => {
      if (this.draft) this.draft.markApplied();
    });
    return true;
  },

  scheduleTeardownDraft() {
    if (this.draft) this.draft.schedule();
  },

  onShow() {
    refreshPermissions(this);
    if (this.data.orderId) this.load();
    else this.setData({ loading: false, error: '缺少工单编号' });
  },

  onBack() {
    const chat = this.selectComponent('#agent-chat') || this.selectComponent('#order-agent-chat');
    if (chat && chat.data.open) {
      chat.close();
      return;
    }
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.redirectTo({ url: '/pages/order/detail/index?id=' + this.data.orderId });
  },

  onRetry() {
    this.load();
  },

  load() {
    if (!this.data.orderId) return;
    this.setData({ loading: true, error: '' });
    api.getTeardown(this.data.orderId).then((view) => {
      this.applyView(view);
      this.setData({ loading: false });
    }).catch((error) => {
      this.setData({ loading: false, error: error.message || '拆检记录加载失败' });
    });
  },

  applyView(view, options = {}) {
    // 上方“车主已同意拆检项”只认后端按已确认报价（多份并集）与已确认授权算出的 agreedItems；
    // 未授权候选单独走 candidateRows 供发起授权/报价选部位，避免孤儿草稿冒充拆检项。
    const agreedSource = Array.isArray(view.agreedItems) ? view.agreedItems : (view.items || []);
    const candidateSource = Array.isArray(view.candidateItems)
      ? view.candidateItems
      : (view.items || []).filter((item) => !item.authorizationId);
    const items = decorateItems(agreedSource);
    const candidateRows = decorateItems(candidateSource);
    const oldRows = {};
    if (options.preserveResultDrafts) {
      (this.data.recordRows || []).forEach((row) => { oldRows[row.id] = row; });
    }
    const suggestions = (this.data.assistantSuggestions || [])
      .filter((suggestion) => !items.concat(candidateRows).some((item) => item.part === suggestion.part));
    const authorizations = decorateAuthorizations(view.authorizations);
    const latestReport = view.latestReport || null;
    const missingResultParts = view.missingResultParts || [];
    const reportOrder = { abnormal: 0, normal: 1, unchecked: 2 };
    const reportFindings = items
      .filter((item) => item.result)
      .map((item) => Object.assign({}, item, {
        reportDetailLabel: item.result === 'abnormal' ? '拆检发现' : (item.result === 'unchecked' ? '未拆检原因' : '')
      }))
      .sort((a, b) => (reportOrder[a.result] ?? 3) - (reportOrder[b.result] ?? 3));
    const recordRows = items.filter((item) => item.recordable).map((item) => {
      const old = oldRows[item.id];
      const savedIds = new Set((item.photos || []).map((photo) => photo.id));
      const serverDrafts = (view.pendingPhotos || [])
        .filter((photo) => photo.pendingRef === item.id)
        .map((photo) => ({
          id: 'draft_' + photo.id,
          photoId: photo.id,
          url: photo.url,
          previewUrl: photo.previewUrl || photo.url,
          caption: photo.caption || ''
        }));
      const localDrafts = old
        ? (old.draftPhotos || []).filter((photo) => !photo.photoId || !savedIds.has(photo.photoId))
        : [];
      return Object.assign({}, item, {
        draftResult: old ? (old.draftResult || '') : (item.result || ''),
        draftFinding: old ? (old.draftFinding || '') : (item.finding || ''),
        draftPhotos: mergePhotos(serverDrafts, localDrafts)
      });
    });
    const pendingAuthCount = authorizations.filter((row) => row.status === 'pending').length;
    const allResultsRecorded = recordRows.length > 0 && recordRows.every((row) => !!row.result) && missingResultParts.length === 0;
    const hasAbnormalResult = items.some((item) => item.result === 'abnormal');
    const hero = this.buildHero(items, {
      missingCount: missingResultParts.length,
      pendingAuthCount,
      latestReport,
      hasAbnormalResult,
      hasConfirmedRepairItems: !!view.hasConfirmedRepairItems
    });
    const tabs = [
      { key: 'auth', label: '授权', badge: pendingAuthCount ? String(pendingAuthCount) : '' },
      { key: 'record', label: '拆检', badge: (items.length && missingResultParts.length) ? String(missingResultParts.length) : '' },
      { key: 'report', label: '报告', badge: latestReport ? '已生成' : '' }
    ];
    let activeTab = this.data.activeTab || 'auth';
    if (!this._tabInitialized && !options.keepTab) {
      if (recordRows.length) activeTab = (latestReport && !missingResultParts.length) ? 'report' : 'record';
      else if (latestReport) activeTab = 'report';
      else activeTab = 'auth';
      this._tabInitialized = true;
    }
    this.setData({
      view: Object.assign({}, view, { items }),
      steps: view.steps || [],
      step: view.step || 0,
      finished: !!view.finished,
      precheckCompleted: !!view.precheckCompleted,
      canEditItems: !!view.canEditItems,
      canPublish: !!view.canPublish,
      quoteAuthorized: !!view.quoteAuthorized,
      activeTab,
      tabs,
      hero,
      counts: view.counts || { total: 0, unbound: 0, authorized: 0, pending: 0, missingResult: 0 },
      allResultsRecorded,
      hasAbnormalResult,
      hasConfirmedRepairItems: !!view.hasConfirmedRepairItems,
      missingResultParts,
      missingResultText: missingResultParts.join('、'),
      abnormalItems: view.abnormalItems || [],
      items,
      candidateRows,
      // 只有未授权的部位可以进入新的授权；已授权部位要改范围必须重新登记并重新授权。
      authRows: candidateRows.filter((item) => item.editable).map((item) => Object.assign({}, item, { selected: true })),
      // 只有挂在车主已同意授权下的部位才能记录拆检结果。
      recordRows,
      assistantSuggestions: suggestions,
      abnormalResultItems: items.filter((item) => item.result === 'abnormal').map((item) => ({
        id: item.id,
        part: item.part,
        finding: item.finding,
        resultLabel: item.resultLabel || TEARDOWN_RESULT_LABELS.abnormal
      })),
      authorizations,
      reports: view.reports || [],
      latestReport,
      reportFindings,
      highlightItemId: ''
    }, () => {
      if (options.skipDraftRestore) return;
      if (view.finished) {
        if (this.draft) this.draft.clear();
        return;
      }
      this.restoreTeardownDraft();
    });
    this.syncAgentScene(Object.assign({}, view, { items }));
  },

  buildHero(items, meta) {
    const authorizedCount = items.length;
    const recordedCount = items.filter((item) => item.result).length;
    const pendingAuthCount = meta.pendingAuthCount || 0;
    const missingCount = meta.missingCount || 0;
    const abnormalCount = items.filter((item) => item.result === 'abnormal').length;
    let actionLabel = '去发起授权';
    let actionTab = 'auth';
    let actionKind = 'tab';
    if (authorizedCount) {
      if (missingCount > 0 || recordedCount === 0) {
        actionLabel = recordedCount === 0 ? '进入拆检记录' : '继续记录拆检';
        actionTab = 'record';
      } else if (meta.hasAbnormalResult || abnormalCount > 0) {
        // 拆检发现异常：报告随补充报价一起发车主确认。
        actionLabel = '去报价';
        actionTab = 'record';
        actionKind = 'quote';
      } else if (meta.hasConfirmedRepairItems) {
        // 拆检未见异常且已确认报价里有施工项目：直接去工单安排施工。
        actionLabel = '去工单安排施工';
        actionTab = 'record';
        actionKind = 'order';
      } else {
        // 拆检未见异常且此前只有拆检项：去报价页新增项目重新报价。
        actionLabel = '去报价';
        actionTab = 'record';
        actionKind = 'quote';
      }
    } else if (pendingAuthCount) {
      actionLabel = '查看授权记录';
      actionTab = 'auth';
    }
    let progressText = '';
    if (authorizedCount) {
      progressText = missingCount > 0 || recordedCount < authorizedCount
        ? `已记录 ${recordedCount}/${authorizedCount} 项`
        : (abnormalCount > 0
            ? `已记录 ${recordedCount}/${authorizedCount} 项 · 发现异常 ${abnormalCount} 项`
            : `已记录 ${recordedCount}/${authorizedCount} 项 · 未见异常`);
    }
    const emptyText = pendingAuthCount
      ? `有 ${pendingAuthCount} 项拆检授权等待车主确认`
      : '车主同意报价中的拆检费或拆检授权后，会显示在这里';
    return {
      authorizedCount,
      recordedCount,
      missingCount,
      pendingAuthCount,
      progressText,
      emptyText,
      actionLabel,
      actionTab,
      actionKind
    };
  },

  switchTab(event) {
    const tab = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.tab;
    if (!tab || tab === this.data.activeTab) return;
    this.setData({ activeTab: tab });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  heroAction() {
    const hero = this.data.hero || {};
    if (hero.actionKind === 'quote') {
      this.goSupplementQuote();
      return;
    }
    if (hero.actionKind === 'order') {
      this.goOrder();
      return;
    }
    const tab = hero.actionTab || 'auth';
    if (tab !== this.data.activeTab) this.setData({ activeTab: tab });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  buildAgentScene(view) {
    const source = view || this.data.view || {};
    const items = source.items || [];
    const counts = source.counts || {};
    const names = items.slice(0, 4).map((item) => item.part || '').filter(Boolean).join('、');
    const summary = [
      items.length ? `车主已同意 ${items.length} 个拆检部位（${names}${items.length > 4 ? '等' : ''}）` : '暂无车主已同意的拆检部位',
      `已授权 ${counts.authorized || 0}，待车主确认 ${counts.pending || 0}，缺结果 ${(source.missingResultParts || []).length}`,
      source.latestReport ? '拆检报告已生成' : '拆检报告未生成',
      this.data.allResultsRecorded
        ? (this.data.hasAbnormalResult
            ? '拆检已完成，发现异常，可去报价'
            : (this.data.hasConfirmedRepairItems ? '拆检已完成且未见异常，已有确认施工项目可直接安排施工' : '拆检已完成且未见异常，只有拆检项，需去报价重新报价'))
        : '',
      this.data.finished ? '工单已结束' : ''
    ].filter(Boolean).join('；');
    const statusLabel = (s) => ({ confirmed: '已授权', sent: '待车主确认', pending: '待车主确认', draft: '草稿', rejected: '已拒绝', expired: '已失效' })[s] || s || '未关联授权';
    const itemsDetail = joinLines(items.map((it) => `${it.part || it.name || ''}：${statusLabel(it.authorizationStatus)}${it.result ? `，结果：${TEARDOWN_RESULT_LABELS[it.result] || it.result}` : ''}${it.finding ? `，检查发现：${it.finding}` : ''}${it.reason ? `，原因：${it.reason}` : ''}${it.inspectTarget ? `，检查目标：${it.inspectTarget}` : ''}`));
    const abnormalText = joinLines((this.data.abnormalItems || []).map((it) => `${it.name || it.part || ''}${it.note ? `：${it.note}` : ''}`));
    const activeTabMeta = (this.data.tabs || []).find((tab) => tab && tab.key === this.data.activeTab);
    const fields = nonEmptyFields({
      '拆检当前页签': activeTabMeta ? activeTabMeta.label : ({ auth: '授权', record: '拆检', report: '报告' }[this.data.activeTab] || ''),
      '拆检部位明细（全部，非仅前 4 项）': itemsDetail,
      '预检异常项明细': abnormalText,
      '缺结果的已授权部位': (source.missingResultParts || []).join('、')
    });
    if (this.data.itemForm && this.data.itemForm.visible) {
      fields['页面新部位表单未保存输入'] = `部位：${this.data.itemForm.part || '未填'}，为什么拆与拆完看什么：${this.data.itemForm.reason || '未填'}`;
    }
    if (this.data.authForm) {
      fields['当前授权书费用表单填写值'] = `金额：${this.data.authForm.amountYuan || '未填'}，费用约定：${this.data.authForm.feeTerms || '未填'}，风险说明：${this.data.authForm.risks || '未填'}`;
    }
    return {
      node: 'teardown',
      focusItem: '',
      focusField: '',
      summary,
      fields,
      ready: !!source.orderId && !this.data.loading && !this.data.error && !this.data.finished
    };
  },

  syncAgentScene(view) {
    if (!this.data.orderId) return;
    const scene = this.buildAgentScene(view);
    const last = this.data.agentScene || {};
    if (last.summary === scene.summary && last.ready === scene.ready && last.focusItem === scene.focusItem
      && sameAgentFields(last.fields, scene.fields)) return;
    this.setData({ agentScene: scene });
  },

  onAgentActions(event) {
    const results = (event && event.detail && event.detail.results) || [];
    const okResults = results.filter((result) => result && result.ok);
    if (!okResults.length) {
      const failed = results.find((result) => result && result.error);
      if (failed) wx.showToast({ title: failed.error, icon: 'none' });
      return;
    }
    const orderId = this.data.orderId;
    if (!orderId) return;
    const linkResult = okResults.find((result) => result.data && result.data.ownerLink && result.data.ownerLink.path);
    return api.getTeardown(orderId).then((view) => {
      this.applyView(view);
      if (linkResult) {
        const link = linkResult.data.ownerLink;
        const isPackage = link.scope === 'package';
        this.setData({
          ownerLink: Object.assign({}, link),
          sharePath: link.path,
          shareTitle: isPackage ? '检查报告与拆检方案' : '拆检报告'
        });
      }
    }).catch(() => {});
  },

  // ---------- 清单：未授权项可增删改 ----------
  openItemForm(event) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    const id = (event && event.currentTarget && event.currentTarget.dataset.id) || '';
    const pool = (this.data.items || []).concat(this.data.candidateRows || []);
    const item = id ? pool.find((row) => row.id === id) : null;
    const basisIds = (item && item.nonTeardownBasis && item.nonTeardownBasis.checks || [])
      .filter((c) => c.status === 'done').map((c) => c.inspectionItemId);
    const notDoneCheck = item && item.nonTeardownBasis && item.nonTeardownBasis.checks
      ? item.nonTeardownBasis.checks.find((c) => c.status === 'not_done') : null;
    const reasonParts = item
      ? [item.reason, item.inspectTarget].filter((text, index, list) => text && list.indexOf(text) === index)
      : [];
    this.setData({
      itemForm: {
        visible: true,
        id: item ? item.id : '',
        part: item ? item.part : '',
        reason: reasonParts.join('\n').slice(0, 300),
        inspectTarget: '',
        source: item ? item.source : 'manual',
        sourceItemName: item ? item.sourceItemName : '',
        basisReasonCode: (notDoneCheck && notDoneCheck.reasonCode) || '',
        basisCheckIds: basisIds
      }
    }, () => {
      if (wx && typeof wx.pageScrollTo === 'function') {
        wx.pageScrollTo({ selector: '#teardown-item-form', duration: 200 });
      }
    });
  },

  closeItemForm() {
    this.setData({ 'itemForm.visible': false });
  },

  onItemInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    this.setData({ [`itemForm.${field}`]: event.detail.value });
    validation.clearFieldError(this, field);
  },

  submitItemForm() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.savingItems) return;
    const form = this.data.itemForm;
    const combined = String(form.reason || '').trim();
    const errors = validation.collectErrors([
      { key: 'part', label: '拆检部位', target: 'teardown-item-part', message: '请填写拆检部位' },
      { key: 'reason', label: '为什么拆、拆完看什么', target: 'teardown-item-reason', message: '请写明为什么拆、拆完看什么' }
    ], { part: form.part, reason: combined }).errors;
    if (errors.length) {
      return validation.showErrors(this, errors, { title: '登记还差几项', toast: false });
    }
    this.setData({ savingItems: true });
    const formChecks = (form.basisCheckIds || []).map((id) => ({ status: 'done', inspectionItemId: id }));
    if (form.basisReasonCode) formChecks.push({ status: 'not_done', reasonCode: form.basisReasonCode });
    api.saveTeardownItems(this.data.orderId, {
      items: [{
        id: form.id,
        part: form.part,
        reason: combined,
        inspectTarget: combined,
        source: form.source || 'manual',
        sourceItemName: form.sourceItemName || '',
        nonTeardownBasis: {
          doubt: `${String(form.part).trim()}：${combined}`.slice(0, 200),
          checks: formChecks
        }
      }]
    }).then((view) => {
      const savedPart = String(form.part || '').trim();
      const saved = (view.candidateItems || view.items || [])
        .find((item) => (form.id && item.id === form.id) || String(item.part || '').trim() === savedPart);
      const highlightItemId = saved ? saved.id : (form.id || '');
      this.applyView(view);
      this.setData({ 'itemForm.visible': false, highlightItemId }, () => {
        if (wx && typeof wx.pageScrollTo === 'function') {
          wx.pageScrollTo({ selector: '#teardown-auth-items', duration: 200 });
        }
      });
      wx.showToast({ title: '已保存到待授权清单', icon: 'success' });
    }).catch((error) => {
      wx.showToast({ title: error.message || '清单保存失败', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ savingItems: false }));
  },

  removeItem(event) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    const id = event.currentTarget.dataset.id;
    if (!id || this.data.savingItems) return;
    this.setData({ savingItems: true });
    api.saveTeardownItems(this.data.orderId, { removeIds: [id] }).then((view) => {
      this.applyView(view);
    }).catch((error) => {
      wx.showToast({ title: error.message || '删除失败', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ savingItems: false }));
  },

  // ---------- 授权：确定一定要拆才发起，金额必须明确 ----------
  toggleAuthItem(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || !this.data.authRows[index]) return;
    this.setData({ [`authRows[${index}].selected`]: !this.data.authRows[index].selected });
  },

  onAuthInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    const patch = { [`authForm.${field}`]: event.detail.value };
    if (field === 'amountYuan' && Number(event.detail.value) === 0 && String(event.detail.value).trim() !== ''
      && !String(this.data.authForm.feeTerms || '').trim()) {
      patch['authForm.feeTerms'] = FREE_AUTH_TERMS;
    }
    this.setData(patch);
    validation.clearFieldError(this, field);
  },

  applyFreeAuthPreset() {
    this.setData({ 'authForm.amountYuan': '0', 'authForm.feeTerms': FREE_AUTH_TERMS });
  },

  createAuthorization() {
    if (!ensurePermission(this, PERMISSIONS.DIAGNOSTIC_AUTHORIZE)) return;
    if (this.data.authorizing) return;
    const form = this.data.authForm;
    const itemIds = this.data.authRows.filter((row) => row.selected).map((row) => row.id);
    const amountCents = Math.round((Number(form.amountYuan) || 0) * 100);
    const errors = [];
    if (!itemIds.length) {
      errors.push({ key: 'itemIds', label: '拆检部位', target: 'teardown-auth-items', message: '请先登记并勾选本次要拆的部位' });
    }
    const rawAmount = String(form.amountYuan == null ? '' : form.amountYuan).trim();
    if (rawAmount === '' || !Number.isInteger(amountCents) || amountCents < 0) {
      errors.push({ key: 'amountYuan', label: '拆检费用', target: 'teardown-auth-amount', message: '请填写明确的拆检费用；免费拆检请填 0' });
    }
    const feeTerms = String(form.feeTerms || '').trim()
      || (amountCents === 0 ? FREE_AUTH_TERMS : '');
    if (!feeTerms) {
      errors.push({ key: 'feeTerms', label: '费用约定', target: 'teardown-auth-terms', message: '请填写费用约定' });
    } else if (hasOpenEndedFeeTerms(feeTerms)) {
      errors.push({ key: 'feeTerms', label: '费用约定', target: 'teardown-auth-terms', message: '拆检授权必须写明明确费用，不做上限授权，也不做按实结算' });
    }
    if (!String(form.risks || '').trim()) {
      errors.push({ key: 'risks', label: '可预见风险', target: 'teardown-auth-risks', message: '请填写可预见风险，没有可填“无”' });
    }
    if (errors.length) {
      return validation.showErrors(this, errors, { title: '发起授权前还差几项', toast: false });
    }
    this.setData({ authorizing: true });
    const payload = {
      amount: amountCents,
      feeTerms,
      risks: String(form.risks).trim(),
      itemIds,
      confirmChannel: 'pending'
    };
    return api.createTeardownAuthorization(this.data.orderId, payload)
      .then((view) => {
        this.applyView(view);
        this.setData({ authForm: { amountYuan: '', feeTerms: '', risks: '' } }, () => {
          if (wx && typeof wx.pageScrollTo === 'function') {
            wx.pageScrollTo({ selector: '#teardown-auth-records', duration: 200 });
          }
        });
        wx.showToast({ title: '已发起，等待车主确认', icon: 'success' });
      })
      .catch((error) => {
        wx.showToast({ title: (error && error.message) || '授权发起失败', icon: 'none', duration: 2800 });
      })
      .finally(() => this.setData({ authorizing: false }));
  },

  // 合并发送：预检报告、拆检方案、拆检报价一个链接发给车主，一次确认。
  sendAuthorizationLink(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.showLoading({ title: '生成确认入口', mask: true });
    api.createOwnerLink(this.data.orderId, 'package', '', id).then((link) => {
      const sharePath = link.token
        ? `/pages/owner/package/index?token=${encodeURIComponent(link.token)}`
        : (link.path || '');
      this.setData({
        ownerLink: Object.assign({}, link, { path: sharePath }),
        sharePath,
        shareTitle: '检查报告与拆检方案'
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '暂时无法生成确认入口', icon: 'none', duration: 2600 });
    }).finally(() => wx.hideLoading());
  },

  // ---------- 拆检结果：只记录车主已同意授权的部位 ----------
  setDraftResult(event) {
    const index = Number(event.currentTarget.dataset.index);
    const result = event.currentTarget.dataset.result;
    if (!Number.isInteger(index) || !this.data.recordRows[index] || !result) return;
    this.setData({ [`recordRows[${index}].draftResult`]: result }, () => this.scheduleTeardownDraft());
  },

  onFindingInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || !this.data.recordRows[index]) return;
    this.setData({ [`recordRows[${index}].draftFinding`]: event.detail.value }, () => this.scheduleTeardownDraft());
  },

  choosePhoto(event) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const row = this.data.recordRows[index];
    if (!row) return;
    const rowId = row.id;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (result) => {
        const file = result.tempFiles && result.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        this.setData({ [`recordRows[${index}].uploading`]: true });
        api.uploadImage(file.tempFilePath, 'teardown', {
          orderId: this.data.orderId,
          stage: 'teardown',
          pendingRef: rowId
        }).then((uploaded) => {
          const liveIndex = this.data.recordRows.findIndex((entry) => entry.id === rowId);
          if (liveIndex < 0) return;
          const photos = (this.data.recordRows[liveIndex].draftPhotos || []).concat([{
            id: 'draft_' + (uploaded.id || Date.now()),
            photoId: uploaded.id || '',
            url: uploaded.url,
            previewUrl: uploaded.previewUrl || uploaded.url,
            caption: ''
          }]);
          this.setData({ [`recordRows[${liveIndex}].draftPhotos`]: photos }, () => this.scheduleTeardownDraft());
        }).catch((error) => {
          wx.showToast({ title: error.message || '照片上传失败', icon: 'none' });
        }).finally(() => {
          const liveIndex = this.data.recordRows.findIndex((entry) => entry.id === rowId);
          if (liveIndex >= 0) this.setData({ [`recordRows[${liveIndex}].uploading`]: false });
        });
      }
    });
  },

  removeDraftPhoto(event) {
    const index = Number(event.currentTarget.dataset.index);
    const photoIndex = Number(event.currentTarget.dataset.photoIndex);
    const row = this.data.recordRows[index];
    if (!row || !Number.isInteger(photoIndex)) return;
    const target = (row.draftPhotos || [])[photoIndex];
    const removeLocal = () => {
      const liveRow = this.data.recordRows.find((entry) => entry.id === row.id);
      if (!liveRow) return;
      const liveIndex = this.data.recordRows.indexOf(liveRow);
      const photos = (liveRow.draftPhotos || []).filter((item) => item !== target && !(target && target.url && item.url === target.url));
      this.setData({ [`recordRows[${liveIndex}].draftPhotos`]: photos }, () => this.scheduleTeardownDraft());
    };
    if (target && target.photoId) {
      api.deletePendingPhoto(this.data.orderId, target.photoId)
        .then(removeLocal)
        .catch((error) => wx.showToast({ title: error.message || '删除照片失败', icon: 'none' }));
      return;
    }
    removeLocal();
  },

  previewPhoto(event) {
    const url = event.currentTarget.dataset.url;
    if (!url) return;
    const fromRows = this.data.recordRows.reduce((list, row) => {
      return list.concat((row.photos || []).map((photo) => photo.url), (row.draftPhotos || []).map((photo) => photo.previewUrl));
    }, []);
    const fromReport = (this.data.reportFindings || []).reduce((list, item) => {
      return list.concat((item.photos || []).map((photo) => photo.url));
    }, []);
    const urls = fromRows.concat(fromReport).filter(Boolean);
    wx.previewImage({ current: url, urls: urls.length ? urls : [url] });
  },

  saveResults() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return Promise.resolve(false);
    if (this.data.savingResults) return Promise.resolve(false);
    const errors = [];
    const payload = [];
    this.data.recordRows.forEach((row, index) => {
      if (!row.draftResult) return;
      if (row.draftResult === 'abnormal') {
        if (!String(row.draftFinding || '').trim()) {
          errors.push({ key: `finding-${row.id}`, label: row.part, target: `teardown-finding-${index}`, message: `「${row.part}」发现异常请写明现象` });
        }
        if (!(row.photos || []).length && !(row.draftPhotos || []).length) {
          errors.push({ key: `photo-${row.id}`, label: row.part, target: `teardown-photo-${index}`, message: `「${row.part}」发现异常请至少拍一张现场照片` });
        }
      }
      if (row.draftResult === 'unchecked' && !String(row.draftFinding || '').trim()) {
        errors.push({ key: `unchecked-${row.id}`, label: row.part, target: `teardown-finding-${index}`, message: `「${row.part}」本次未拆检请写明原因` });
      }
      payload.push({
        id: row.id,
        result: row.draftResult,
        finding: row.draftResult === 'normal' ? '' : String(row.draftFinding || '').trim(),
        photos: (row.draftPhotos || []).map((photo) => Object.assign({
          url: photo.url,
          caption: photo.caption || ''
        }, photo.photoId ? { id: photo.photoId } : {}))
      });
    });
    if (!payload.length) {
      validation.showErrors(this, [{
        key: 'results',
        label: '拆检结果',
        target: 'teardown-results',
        message: '请先选择要记录的拆检结果'
      }], { title: '还没有可保存的结果', toast: false });
      return Promise.resolve(false);
    }
    if (errors.length) {
      validation.showErrors(this, errors, { title: '保存结果前还差几项', toast: false });
      return Promise.resolve(false);
    }
    this.setData({ savingResults: true });
    return api.saveTeardownResults(this.data.orderId, { items: payload }).then((view) => {
      if (this.draft) this.draft.clear();
      this.applyView(view);
      wx.showToast({ title: '拆检结果已保存', icon: 'success' });
      return true;
    }).catch((error) => {
      wx.showToast({ title: error.message || '结果保存失败', icon: 'none', duration: 2800 });
      return false;
    }).finally(() => this.setData({ savingResults: false }));
  },

  // ---------- 报告 ----------
  publishReport() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return Promise.resolve(false);
    if (this.data.publishing) return Promise.resolve(false);
    this.setData({ publishing: true });
    return api.publishTeardownReport(this.data.orderId).then((result) => {
      this.applyView(result);
      wx.showToast({ title: '拆检报告已发布', icon: 'success' });
      return true;
    }).catch((error) => {
      wx.showToast({ title: error.message || '发布失败，请稍后重试', icon: 'none', duration: 2800 });
      return false;
    }).finally(() => this.setData({ publishing: false }));
  },

  shareReport() {
    if (!this.data.latestReport) {
      wx.showToast({ title: '请先发布拆检报告', icon: 'none' });
      return;
    }
    wx.showLoading({ title: '生成分享入口', mask: true });
    api.createOwnerLink(this.data.orderId, 'teardown').then((link) => {
      const sharePath = link.token
        ? `/pages/owner/teardown/index?token=${encodeURIComponent(link.token)}`
        : (link.path || '');
      this.setData({
        ownerLink: Object.assign({}, link, { path: sharePath }),
        sharePath,
        shareTitle: '拆检报告'
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '暂时无法生成分享入口', icon: 'none' });
    }).finally(() => wx.hideLoading());
  },

  copyPath() {
    if (!this.data.sharePath) return;
    wx.setClipboardData({
      data: this.data.sharePath,
      success: () => wx.showToast({ title: '页面路径已复制', icon: 'none' })
    });
  },

  closeShare() {
    this.setData({ ownerLink: null, sharePath: '', shareTitle: '' });
  },

  noop() {},

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    validation.closeErrors(this);
    validation.locate(this, error);
  },

  goInspect() {
    wx.navigateTo({ url: '/pages/inspect/index?id=' + this.data.orderId });
  },

  goOrder() {
    wx.redirectTo({ url: '/pages/order/detail/index?id=' + this.data.orderId });
  },

  // ---------- 悬浮 AI 对话框：拆检记录 ----------
  onAssistantOpen() {
    this.setData({ assistantContext: this.buildAssistantContext() });
  },

  // 对话加载完成后把每条回复的应用结果接回来：重新进入页面仍能处理待选择的冲突与撤回。
  onAssistantLoaded(event) {
    const messages = ((event && event.detail) || {}).messages || [];
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    messages.forEach((message) => {
      if (!message || !message.id || !message.applied) return;
      this.assistantSummaries[message.id] = message.applied;
      this.assistantConflicts[message.id] = message.applied.conflicts || [];
      if (message.applied.undo) this.assistantUndo[message.id] = message.applied.undo;
    });
  },

  // 拆检清单连同当前草稿一起给模型：哪些已授权可记录、哪些还是草稿都照实给。
  buildAssistantContext() {
    const view = this.data.view || {};
    const rowsById = {};
    (this.data.recordRows || []).forEach((row) => { rowsById[row.id] = row; });
    return {
      plate: view.plate || '',
      items: (this.data.items || []).map((item) => {
        const row = rowsById[item.id];
        const status = row ? (row.draftResult || '') : (item.result || '');
        const rawFinding = row ? String(row.draftFinding || '') : String(item.finding || '');
        const finding = status === 'normal' ? '' : rawFinding;
        return {
          checklistKey: item.id,
          name: item.part,
          status,
          result: status,
          note: finding,
          finding,
          reason: item.reason || '',
          inspectTarget: item.inspectTarget || '',
          source: item.source || '',
          sourceItemName: item.sourceItemName || '',
          authorizationId: item.authorizationId || '',
          authorizationStatus: item.authorizationStatus || '',
          editable: !!item.editable,
          recordable: !!item.recordable
        };
      })
    };
  },

  async onAssistantApply(event) {
    if (this.data.finished) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const result = detail.result || {};
    if (result.intent === 'undo') {
      const targetId = this.latestUndoableMessage();
      if (!targetId) {
        this.pushAssistantApplied(messageId, { skippedText: '这次没有需要撤回的改动' });
        return;
      }
      const outcome = await this.undoAssistantApply(targetId);
      this.pushAssistantApplied(messageId, {
        undoneText: outcome.done
          ? `已撤回上一次改动：${outcome.names.join('、') || '相关拆检结果已恢复原样'}`
          : outcome.reason
      }, outcome.done ? 'undo' : undefined);
      return;
    }
    const applied = await this.applyAssistantDraft(result, Array.isArray(detail.photos) ? detail.photos : [], messageId);

    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({ seq: this.assistantSeq, messageId }, applied.summary);
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    this.assistantSummaries[messageId] = summary;
    this.assistantConflicts[messageId] = applied.conflicts;
    if (summary.undo) this.assistantUndo[messageId] = summary.undo;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      fields: applied.fields,
      items: applied.items,
      custom: applied.custom,
      summary
    }).catch(() => {});
  },

  // 店员对「与原来不一致」的拆检结果做出选择：采用新结果才写回草稿，保留原结果只更新状态。
  async onAssistantResolve(event) {
    if (this.data.finished) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const list = (this.assistantConflicts || {})[messageId] || [];
    const conflict = list.find((entry) => entry.id === detail.conflictId);
    if (!conflict || conflict.status !== 'pending') return;

    if (detail.decision === 'accept') {
      const blocked = this.applyAssistantConflict(conflict, messageId);
      if (blocked) {
        wx.showToast({ title: blocked, icon: 'none' });
        return;
      }
      conflict.status = 'accepted';
    } else {
      conflict.status = 'kept';
    }

    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({}, (this.assistantSummaries || {})[messageId] || {}, {
      seq: this.assistantSeq,
      messageId,
      conflicts: list
    });
    const undo = this.assistantUndoOf(messageId);
    if (detail.decision === 'accept' && undoHasChanges(undo)) {
      summary.undoable = true;
      summary.undo = undo;
    }
    const progress = this.assistantProgress();
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      event: 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
  },

  // 采用新结果：写回对应拆检部位的草稿结果；写不回去时返回原因。
  applyAssistantConflict(conflict, messageId) {
    if (this.data.finished) return '当前工单已结束，不能修改拆检记录';
    const rows = (this.data.recordRows || []).map((row) => Object.assign({}, row, {
      draftPhotos: (row.draftPhotos || []).slice()
    }));
    const index = rows.findIndex((row) => (conflict.checklistKey && row.id === conflict.checklistKey)
      || (conflict.name && row.part === conflict.name));
    if (index < 0) return '这一项不在可记录结果的部位里';
    const row = rows[index];
    const rawStatus = String(conflict.result || '').trim();
    if (!TEARDOWN_RESULTS.includes(rawStatus)) return '这条内容已失效';
    const rawNote = String(conflict.note || '').trim();
    const nextNote = rawStatus === 'normal' ? '' : rawNote;
    if (rawStatus !== 'normal' && !nextNote) return '缺少异常现象或未拆检原因，这条内容已失效';
    rememberUndoItem(this.assistantUndoOf(messageId || ''), {
      checklistKey: row.id,
      name: row.part,
      result: row.draftResult || '',
      note: String(row.draftFinding || '').trim()
    });
    row.draftResult = rawStatus;
    row.draftFinding = nextNote;
    const photoUrl = String(conflict.photoUrl || '').trim();
    if (photoUrl && rawStatus !== 'unchecked') {
      const previewUrl = String(conflict.photoPreviewUrl || '').trim() || photoUrl;
      const exists = (row.photos || []).some((photo) => photo.url === photoUrl)
        || (row.draftPhotos || []).some((photo) => photo.url === photoUrl);
      if (!exists) {
        row.draftPhotos.push({ url: photoUrl, previewUrl, caption: '' });
        rememberUndoPhoto(this.assistantUndoOf(messageId || ''), photoUrl);
      }
    }
    this.setData({ recordRows: rows });
    return '';
  },

  // ---------- 对话框进度盘点：这次记录了什么、还缺什么、下一步去哪 ----------
  // 缺口口径与页面「保存拆检结果」的校验一致。
  assistantGaps() {
    const gaps = [];
    const items = this.data.items || [];
    if (!items.length) {
      gaps.push({ blocking: true, text: '还没有拆检清单：先在页面确认新部位建议或手工登记部位，再发起车主授权' });
      return gaps;
    }
    const rows = this.data.recordRows || [];
    if (!rows.length) {
      gaps.push({ blocking: true, text: '还没有车主已同意的拆检授权，暂不能记录拆检结果' });
      return gaps;
    }
    const names = (list) => list.slice(0, 5).join('、') + (list.length > 5 ? ' 等' : '');
    const missingResult = [];
    const missingFinding = [];
    const missingPhoto = [];
    const missingReason = [];
    rows.forEach((row) => {
      const status = row.draftResult || '';
      const note = String(row.draftFinding || '').trim();
      if (!status) {
        missingResult.push(row.part);
        return;
      }
      if (status === 'abnormal') {
        if (!note) missingFinding.push(row.part);
        if (!(row.photos || []).length && !(row.draftPhotos || []).length) missingPhoto.push(row.part);
      }
      if (status === 'unchecked' && !note) missingReason.push(row.part);
    });
    if (missingResult.length) {
      gaps.push({ blocking: true, text: `未记录拆检结果 ${missingResult.length} 项（${names(missingResult)}）` });
    }
    if (missingFinding.length) {
      gaps.push({ blocking: true, text: `「${names(missingFinding)}」发现异常请写明现象` });
    }
    if (missingPhoto.length) {
      gaps.push({ blocking: true, text: `「${names(missingPhoto)}」发现异常请至少拍一张现场照片` });
    }
    if (missingReason.length) {
      gaps.push({ blocking: true, text: `「${names(missingReason)}」本次未拆检请写明原因` });
    }
    return gaps;
  },

  unsavedRows() {
    return (this.data.recordRows || []).filter((row) => {
      const status = row.draftResult || '';
      const finding = String(row.draftFinding || '').trim();
      const savedFinding = String(row.finding || '').trim();
      if (status !== String(row.result || '')) return true;
      if ((status === 'normal' ? '' : finding) !== (String(row.result || '') === 'normal' ? '' : savedFinding)) return true;
      return !!(row.draftPhotos || []).length;
    });
  },

  // 进度说明与推进按钮：满足条件时主动提醒保存、带出异常或发布报告。
  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const blocking = gaps.filter((gap) => gap.blocking);
    const items = this.data.items || [];
    const rows = this.data.recordRows || [];
    const unsaved = this.unsavedRows();
    const savedAbnormal = items.filter((item) => item.result === 'abnormal');
    const doneParts = [];
    if (done.items) doneParts.push(`填写 ${done.items} 项拆检结果`);
    if (done.custom) doneParts.push(`提出 ${done.custom} 个新拆检部位建议（待逐项确认）`);
    if (done.photos) doneParts.push(`附上 ${done.photos} 张拆检照片`);
    const parts = [];
    if (counts) parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入的内容');
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    let advance;
    if (blocking.length) {
      parts.push(`还不能保存拆检结果：${blocking.map((gap) => gap.text).join('；')}`);
      advance = {
        status: 'blocked',
        choices: ['continue'],
        hint: '拆检结果还没填齐：补齐上面列出的缺口后再保存'
      };
    } else if (unsaved.length) {
      parts.push('拆检结果草稿已填好：请在页面点「保存拆检结果」保存');
      advance = {
        status: 'ready',
        choices: ['next'],
        nextLabel: '保存拆检结果',
        hint: '拆检结果已填好：先保存，再把异常项带到报价页'
      };
    } else if (savedAbnormal.length) {
      parts.push(`拆检结果已保存，有 ${savedAbnormal.length} 个异常项可以带到报价页作为检测发现`);
      advance = {
        status: 'ready',
        choices: ['next'],
        nextLabel: '去报价',
        hint: '拆检结果已保存：异常项会带到报价页作检测发现，逐项确认后再报价'
      };
    } else if (rows.length) {
      const hasConfirmedRepair = !!this.data.hasConfirmedRepairItems;
      parts.push(hasConfirmedRepair
        ? '拆检结果已全部保存且未见异常，可以直接安排施工'
        : '拆检结果已全部保存且未见异常，可以到报价页新增项目重新报价');
      advance = {
        status: 'ready',
        choices: ['next'],
        nextLabel: hasConfirmedRepair ? '去工单安排施工' : '去报价',
        hint: hasConfirmedRepair
          ? '拆检未见异常，已有车主确认的施工项目，可直接回工单安排施工'
          : '拆检未见异常，此前只有拆检项，到报价页新增项目后重新发给车主确认'
      };
    } else {
      advance = { status: 'blocked', choices: ['continue'], hint: '先补齐拆检清单并拿到车主授权' };
    }
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking,
      advance
    };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  supplementQuoteUrl() {
    return '/pages/quote/edit/index?id=' + encodeURIComponent(this.data.orderId) + '&kind=supplement';
  },

  goSupplementQuote() {
    if (this.data.finished) return;
    wx.navigateTo({ url: this.supplementQuoteUrl() });
  },

  goOrder() {
    if (!this.data.orderId) return;
    wx.navigateTo({ url: '/pages/order/detail/index?id=' + encodeURIComponent(this.data.orderId) });
  },

  // 店员在对话框里点推进：按当前盘点先保存草稿，再带异常去报价或发布报告。
  async onAssistantAdvance(event) {
    if (this.data.finished) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      wx.showToast({ title: '继续补齐拆检结果：按上面列出的缺口处理后再保存', icon: 'none' });
      return;
    }
    if (action !== 'next') return;
    if (this._assistantAdvancing) return;
    this._assistantAdvancing = true;
    try {
      if (this.assistantGaps().some((gap) => gap.blocking)) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: { status: 'blocked', choices: ['continue'], hint: '拆检结果还没填齐：补齐上面列出的缺口后再保存' }
        });
        return;
      }
      if (this.unsavedRows().length) {
        const saved = await this.saveResults();
        const progress = this.assistantProgress();
        this.pushAssistantApplied(messageId, {
          progressText: progress.text,
          advance: saved && !this.unsavedRows().length
            ? progress.advance
            : { status: 'blocked', choices: ['continue'], hint: '保存没成功：请按页面提示处理后重试' }
        });
        return;
      }
      const savedAbnormal = (this.data.items || []).filter((item) => item.result === 'abnormal');
      if (savedAbnormal.length) {
        this.pushAssistantApplied(messageId, {
          progressText: `拆检结果已保存，有 ${savedAbnormal.length} 个异常项可以带到报价页作为检测发现`,
          advance: {
            status: 'done',
            choices: [],
            hint: '已打开报价页：把拆检异常带出为增项，逐项确认后再报价',
            nextUrl: this.supplementQuoteUrl(),
            nextUrlLabel: '去报价'
          }
        });
        this.goSupplementQuote();
        return;
      }
      if (this.data.hasConfirmedRepairItems) {
        this.pushAssistantApplied(messageId, {
          progressText: '拆检结果已保存且未见异常，可以直接安排施工',
          advance: {
            status: 'done',
            choices: [],
            hint: '已打开工单：按车主已确认的施工项目安排派工施工',
            nextUrl: '/pages/order/detail/index?id=' + encodeURIComponent(this.data.orderId),
            nextUrlLabel: '去工单安排施工'
          }
        });
        this.goOrder();
        return;
      }
      this.pushAssistantApplied(messageId, {
        progressText: '拆检结果已保存且未见异常，可以到报价页新增项目重新报价',
        advance: {
          status: 'done',
          choices: [],
          hint: '已打开报价页：新增项目后重新发给车主确认',
          nextUrl: this.supplementQuoteUrl(),
          nextUrlLabel: '去报价'
        }
      });
      this.goSupplementQuote();
    } finally {
      this._assistantAdvancing = false;
    }
  },

  // 应用结果回到对话框并存回服务端这条回复：按钮状态随之刷新。
  pushAssistantApplied(messageId, patch, event) {
    this.assistantSeq = (this.assistantSeq || 0) + 1;
    this.assistantSummaries = this.assistantSummaries || {};
    const summary = Object.assign({}, this.assistantSummaries[messageId] || {}, patch, {
      seq: this.assistantSeq,
      messageId
    });
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      event: event || 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
    return summary;
  },

  // ---------- 撤回：只恢复尚未保存的页面草稿，已保存到工单的内容不能再撤回 ----------
  assistantUndoOf(messageId) {
    this.assistantUndo = this.assistantUndo || {};
    if (!this.assistantUndo[messageId]) this.assistantUndo[messageId] = emptyUndo();
    return this.assistantUndo[messageId];
  },

  latestUndoableMessage() {
    return latestUndoable(this.assistantSummaries || {});
  },

  async undoAssistantApply(messageId) {
    const summary = (this.assistantSummaries || {})[messageId] || {};
    const snapshot = (this.assistantUndo || {})[messageId] || summary.undo || null;
    if (!snapshot) return { done: false, reason: '这条回复没有可撤回的改动', names: [] };
    if (summary.undoable === false && summary.undoneText) {
      return { done: false, reason: '这次改动已经撤回过了', names: [] };
    }
    if (this.data.finished) {
      return { done: false, reason: '当前不能修改拆检记录，不能撤回', names: [] };
    }
    const savedById = {};
    (this.data.items || []).forEach((item) => { savedById[item.id] = item; });
    const persistedItem = (snapshot.items || []).some((entry) => {
      const saved = savedById[entry.checklistKey || ''];
      if (!saved) return false;
      return String(saved.result || '') !== String(entry.result || '')
        || String(saved.finding || '') !== String(entry.note || '');
    });
    const savedPhotoUrls = [];
    (this.data.items || []).forEach((item) => (item.photos || []).forEach((photo) => savedPhotoUrls.push(photo.url)));
    const persistedPhoto = (snapshot.photoUrls || []).some((url) => savedPhotoUrls.includes(url));
    if (persistedItem || persistedPhoto) {
      return {
        done: false,
        reason: '这次改动已保存到工单，不能通过对话撤回；请在页面直接修改后重新保存',
        names: []
      };
    }

    const rows = (this.data.recordRows || []).map((row) => Object.assign({}, row, {
      draftPhotos: (row.draftPhotos || []).slice()
    }));
    const names = [];
    let changed = false;
    (snapshot.items || []).forEach((entry) => {
      if (!entry || (!entry.checklistKey && !entry.name)) return;
      const index = rows.findIndex((row) => (entry.checklistKey && row.id === entry.checklistKey)
        || (entry.name && row.part === entry.name));
      if (index < 0) return;
      rows[index].draftResult = String(entry.result || '');
      rows[index].draftFinding = String(entry.note || '');
      names.push(rows[index].part);
      changed = true;
    });
    const addedPhotos = snapshot.photoUrls || [];
    if (addedPhotos.length) {
      rows.forEach((row) => {
        const kept = (row.draftPhotos || []).filter((photo) => !addedPhotos.includes(photo.url));
        if (kept.length !== (row.draftPhotos || []).length) {
          row.draftPhotos = kept;
          changed = true;
        }
      });
    }
    if (changed) {
      await new Promise((resolve) => this.setData({ recordRows: rows }, resolve));
    }
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.length ? names.join('、') : '相关拆检结果已恢复原样'}`
    }, 'undo');
    return { done: true, names };
  },

  async onAssistantUndo(event) {
    const messageId = ((event && event.detail) || {}).messageId || '';
    if (!messageId || this.data.finished) return;
    const outcome = await this.undoAssistantApply(messageId);
    wx.showToast({
      title: outcome.done ? '已撤回这次改动' : outcome.reason,
      icon: 'none'
    });
  },

  // 把对话框草稿落到拆检页：结果与照片只写本地草稿，仍由页面「保存拆检结果」统一校验保存。
  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const rows = (this.data.recordRows || []).map((row) => Object.assign({}, row, {
      draftPhotos: (row.draftPhotos || []).slice()
    }));
    const suggestions = (this.data.assistantSuggestions || []).slice();
    const receipts = [];
    const addedNames = [];
    let photosUsed = 0;

    const rowIndexOf = (entry) => {
      const key = String((entry && (entry.checklistKey || entry.key || entry.id)) || '').trim();
      if (key) {
        const byKey = rows.findIndex((row) => row.id === key);
        if (byKey >= 0) return byKey;
      }
      const name = String((entry && entry.name) || '').trim();
      return name ? rows.findIndex((row) => row.part === name) : -1;
    };
    const itemIndexOf = (entry) => {
      const key = String((entry && entry.checklistKey) || '').trim();
      if (key) {
        const byKey = (this.data.items || []).findIndex((item) => item.id === key);
        if (byKey >= 0) return byKey;
      }
      const name = String((entry && entry.name) || '').trim();
      return name ? (this.data.items || []).findIndex((item) => item.part === name) : -1;
    };
    const attachPhoto = (rowIndex, photo) => {
      if (!photo || !photo.url) return false;
      const row = rows[rowIndex];
      if (!row) return false;
      const url = photo.url;
      if ((row.photos || []).some((item) => item.url === url)) return false;
      if ((row.draftPhotos || []).some((item) => item.url === url)) return false;
      row.draftPhotos.push({
        url,
        previewUrl: photo.previewUrl || url,
        caption: ''
      });
      rememberUndoPhoto(undo, url);
      photosUsed += 1;
      return true;
    };

    const matchedPhotoByRow = {};
    (result.photos || []).forEach((entry) => {
      if (!entry) return;
      if (entry.kind && entry.kind !== 'teardown') return;
      const photo = applier.photoAt(entry.sourceIndex);
      if (!photo || !photo.url) return;
      const rowIndex = rowIndexOf(entry);
      if (rowIndex < 0) return;
      if (!matchedPhotoByRow[rowIndex]) matchedPhotoByRow[rowIndex] = photo;
    });

    (result.items || []).forEach((draft) => {
      if (!draft) return;
      const rowIndex = rowIndexOf(draft);
      if (rowIndex < 0) {
        const itemIndex = itemIndexOf(draft);
        if (itemIndex >= 0) {
          const item = this.data.items[itemIndex];
          const pending = item.authorizationStatus === 'pending';
          applier.addSkipped(`${item.part}（${pending ? '待车主确认授权' : '还没有车主授权'}，不能记录结果）`);
        } else {
          applier.addReview(`${String(draft.name || '').trim() || '这一项'}（不在拆检清单里，未记录结果）`);
        }
        return;
      }
      const row = rows[rowIndex];
      const rawStatus = String(draft.status || draft.result || '').trim();
      const status = TEARDOWN_RESULTS.includes(rawStatus) ? rawStatus : '';
      if (!status) return;
      const rawNote = String(draft.note || draft.finding || (status === 'unchecked' ? draft.reason : '') || '').trim();
      if (status !== 'normal' && !rawNote) {
        applier.addSkipped(`${row.part}（${status === 'abnormal' ? '发现异常要写明现象' : '本次未拆检要写明原因'}，未记录结果）`);
        return;
      }
      const note = status === 'normal' ? '' : rawNote;
      const currentStatus = row.draftResult || '';
      const currentNode = String(row.draftFinding || '').trim();
      const matchedPhoto = matchedPhotoByRow[rowIndex] || null;

      if (currentStatus === status && (status === 'normal' || currentNode === note)) {
        if (matchedPhoto && currentStatus !== 'unchecked') attachPhoto(rowIndex, matchedPhoto);
        applier.item({ state: 'same', name: row.part, checklistKey: row.id });
        return;
      }
      if (!currentStatus) {
        rememberUndoItem(undo, {
          checklistKey: row.id,
          name: row.part,
          result: currentStatus,
          note: currentNode
        });
        row.draftResult = status;
        row.draftFinding = note;
        if (matchedPhoto && status !== 'unchecked') attachPhoto(rowIndex, matchedPhoto);
        applier.item({
          name: row.part,
          checklistKey: row.id,
          line: `${row.part}：${teardownRecordText(status, note)}`,
          evidence: status === 'abnormal' ? '发现异常，保存结果后可在报价页带出增项' : ''
        });
        return;
      }
      applier.item({
        state: 'conflict',
        name: row.part,
        checklistKey: row.id,
        currentText: `当前草稿：${teardownRecordText(currentStatus, currentNode)}`,
        nextText: `AI 建议：${teardownRecordText(status, note)}`,
        result: status,
        note,
        photo: matchedPhoto
      });
    });

    (result.corrections || []).forEach((fix) => {
      if (!fix || fix.kind === 'field') return;
      const rowIndex = rowIndexOf(fix);
      if (rowIndex < 0) {
        const itemIndex = itemIndexOf(fix);
        if (itemIndex >= 0) {
          applier.addSkipped(`${this.data.items[itemIndex].part}（还不能记录结果，未改判）`);
        } else {
          applier.addSkipped(`${String(fix.name || '').trim() || '拆检部位'}（不在拆检清单里，未改判）`);
        }
        return;
      }
      const row = rows[rowIndex];
      const rawStatus = String(fix.status || fix.result || '').trim();
      const nextStatus = TEARDOWN_RESULTS.includes(rawStatus) ? rawStatus : (row.draftResult || '');
      if (!nextStatus) {
        applier.addSkipped(`${row.part}（没有写清新结果，未改判）`);
        return;
      }
      const prevStatus = row.draftResult || '';
      const prevNote = String(row.draftFinding || '').trim();
      const rawNote = String(fix.note || fix.finding || (nextStatus === 'unchecked' ? fix.reason : '') || '').trim();
      const nextNote = nextStatus === 'normal' ? '' : (rawNote || (nextStatus === prevStatus ? prevNote : ''));
      if (nextStatus !== 'normal' && !nextNote) {
        applier.addSkipped(`${row.part}（${nextStatus === 'abnormal' ? '发现异常要写明现象' : '本次未拆检要写明原因'}，未改判）`);
        return;
      }
      if (nextStatus === prevStatus && (nextStatus === 'normal' || nextNote === prevNote)) {
        applier.addSkipped(`${row.part}（与当前拆检结果一致，未改动）`);
        return;
      }
      rememberUndoItem(undo, {
        checklistKey: row.id,
        name: row.part,
        result: prevStatus,
        note: prevNote
      });
      row.draftResult = nextStatus;
      row.draftFinding = nextNote;
      const matchedPhoto = matchedPhotoByRow[rowIndex] || null;
      if (matchedPhoto && nextStatus !== 'unchecked') attachPhoto(rowIndex, matchedPhoto);
      receipts.push(correctionReceipt(
        'correct',
        row.part,
        teardownRecordText(prevStatus, prevNote),
        teardownRecordText(nextStatus, nextNote),
        fix.reason
      ));
    });

    (result.removals || []).forEach((entry) => {
      if (!entry || entry.kind === 'field') return;
      const name = String(entry.name || '').trim() || '拆检部位';
      applier.addSkipped(`${name}（拆检结果不能删除，请在记录区直接改判）`);
    });

    (result.custom || []).forEach((entry, index) => {
      if (!entry) return;
      const name = String(entry.name || '').trim();
      const reason = String(entry.reason || entry.why || '').trim();
      const inspectTarget = String(entry.inspectTarget || entry.lookFor || '').trim();
      const note = String(entry.note || entry.text || '').trim();
      if (!name || !reason || !inspectTarget) {
        applier.addReview(`${name || '新增拆检部位'}（拆检三要素不完整，请手工登记）`);
        return;
      }
      const alreadyItem = (this.data.items || []).some((item) => item.part === name);
      const alreadySuggestion = suggestions.some((item) => item.part === name);
      if (alreadyItem || alreadySuggestion) {
        applier.addSkipped(`${name}（已在拆检清单或建议里）`);
        return;
      }
      suggestions.push({
        id: 'as_' + Date.now() + '_' + (index + 1),
        part: name.slice(0, 60),
        reason: reason.slice(0, 300),
        inspectTarget: inspectTarget.slice(0, 300),
        note: note.slice(0, 500),
        sourceItemName: String(entry.sourceItemName || entry.sourceItem || '').trim().slice(0, 100),
        confidenceLabel: confidenceLabel(entry.confidence),
        requiresIndividualReview: true
      });
      addedNames.push(name);
    });

    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);
    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    outcome.summary.customText = addedNames.length
      ? `新增拆检部位建议 ${addedNames.length} 项（${addedNames.join('、')}），请在页面逐项确认后记入清单`
      : '';
    await new Promise((resolve) => this.setData({ recordRows: rows, assistantSuggestions: suggestions }, resolve));
    const counts = {
      items: outcome.items.length,
      custom: addedNames.length,
      photos: photosUsed
    };
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: addedNames,
      conflicts: outcome.conflicts,
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  // ---------- 对话建议的新拆检部位：逐项确认才进清单，进清单后仍要单独发起授权 ----------
  async confirmAssistantSuggestion(event) {
    if (this.data.finished) return;
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.savingItems) return;
    const id = ((event && event.currentTarget && event.currentTarget.dataset) || {}).id;
    const suggestion = (this.data.assistantSuggestions || []).find((item) => item.id === id);
    if (!suggestion) return;
    if ((this.data.items || []).some((item) => item.part === suggestion.part)) {
      wx.showToast({ title: '这一项已在拆检清单里', icon: 'none' });
      return;
    }
    this.setData({ savingItems: true });
    try {
      const view = await api.saveTeardownItems(this.data.orderId, {
        items: [{
          id: '',
          part: suggestion.part,
          reason: suggestion.reason,
          inspectTarget: suggestion.inspectTarget,
          source: 'manual',
          sourceItemName: suggestion.sourceItemName || ''
        }]
      });
      await new Promise((resolve) => {
        this.applyView(view, { preserveResultDrafts: true });
        this.setData({ assistantContext: this.buildAssistantContext() }, resolve);
      });
      wx.showToast({ title: '已记入拆检清单，需单独发起授权', icon: 'success' });
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '登记失败，请重试', icon: 'none', duration: 2800 });
    } finally {
      this.setData({ savingItems: false });
    }
  },

  dismissAssistantSuggestion(event) {
    const id = ((event && event.currentTarget && event.currentTarget.dataset) || {}).id;
    if (!id) return;
    this.setData({
      assistantSuggestions: (this.data.assistantSuggestions || []).filter((item) => item.id !== id)
    });
  },

  onShareAppMessage() {
    const path = this.data.sharePath
      || (this.data.ownerLink && this.data.ownerLink.path)
      || '/pages/workbench/index';
    return {
      title: `${this.data.shareTitle || '拆检'} · ${this.data.view && this.data.view.plate ? this.data.view.plate : '辙见'}`,
      path
    };
  }
});
