const api = require('../../services/api');
const storage = require('../../utils/storage');
const orderDraft = require('../../utils/order-draft');
const tempFiles = require('../../utils/temp-files');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');
const { buildProjectCheckDefinitions } = require('../../constants/completion-checks');
const { createApplier, emptyUndo, rememberUndoField, rememberUndoItem, rememberUndoPhoto, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../utils/assistant-draft');

const NO_ROAD_TEST_REASON = '本次未安排道路试验';
const CERT_NOTE_KEY = 'completion_cert_note';

const CHECK_DEFS = [
  { key: 'torque', label: '扭矩复紧', hint: '按维修要求复紧，扭矩/防松标记已核对' },
  { key: 'roadTest', label: '路试', hint: '按实际路试情况填写里程与结论；未路试不能勾选' },
  { key: 'cleaning', label: '车内清洁', hint: '车内已清洁，工具和随车物品无遗留' }
];

Page({
  data: {
    orderId: '',
    order: null,
    loading: true,
    canWrite: false,
    readOnly: false,
    declared: false,
    checkMode: 'standard',
    checks: CHECK_DEFS.map((item) => ({ ...item, checked: false })),
    projectChecks: [],
    confirmedProjectCount: 0,
    roadTestChecked: false,
    noRoadTest: false,
    cleaningChecked: false,
    roadTestDistance: '',
    roadTestResult: '',
    inspector: '',
    certificateMode: '',
    certificateNo: '',
    certificateNote: '',
    certificateNoteDefault: '',
    certificateNoteSource: '',
    certificatePhoto: null,
    uploading: false,
    submitting: false,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    assistantContext: { items: [] },
    assistantApplied: null
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canWrite: perm.qualityWrite });
  },

  onLoad(options) {
    this.setData({ orderId: options.id });
    this.draft = orderDraft.create(this, {
      node: 'completion',
      keys: ['checks', 'projectChecks', 'roadTestChecked', 'noRoadTest', 'cleaningChecked', 'roadTestDistance', 'roadTestResult', 'inspector', 'certificateMode', 'certificateNo', 'certificateNote', 'certificatePhoto'],
      getOrder: () => this.data.order,
      isLocked: () => this.data.readOnly
    });
    this.load();
    this.loadStoreCertificateNote();
  },

  // 门店级默认值：老板在门店资料里维护，竣工页选择「本店未签发」时自动带出。
  loadStoreCertificateNote() {
    api.getStore().then((result) => {
      const store = (result && result.store) || {};
      const note = String(store.certificateNoteDefault || '').trim();
      this.setData({ certificateNoteDefault: note });
      if (!note) return;
      if (this.data.readOnly || this.data.certificateMode !== 'no') return;
      if (this.data.certificateNoteSource === 'local') {
        // 门店默认值优先于本机上次留档的说明。
        this.setData({ certificateNote: note, certificateNoteSource: 'store' });
        validation.clearFieldError(this, 'certificateNote');
        if (this.draft) this.draft.schedule();
        return;
      }
      this.prefillCertificateNote();
    }).catch(() => {});
  },

  onUnload() {
    if (this.draft) this.draft.flush();
  },

  onBack() {
    wx.navigateBack();
  },

  load() {
    api.getOrder(this.data.orderId).then((order) => {
      const inspection = order.finalInspection || {};
      const declared = !!inspection.declared;
      const savedChecks = inspection.checks || {};
      const checks = CHECK_DEFS.map((item) => ({ ...item, checked: !!savedChecks[item.key] }));
      const repairLines = (order.quotes || [])
        .filter((quote) => quote.status === 'confirmed')
        .reduce((lines, quote) => lines.concat(quote.lines || []), []);
      const definitions = buildProjectCheckDefinitions(repairLines);
      const savedProjects = Array.isArray(savedChecks.projects) ? savedChecks.projects : [];
      const qualityResults = order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
        ? order.qualityChecks.projectResults : [];
      const hasQualityResults = qualityResults.length > 0;
      const projectChecks = definitions.map((project) => {
        const saved = savedProjects.find((item) => item.quoteLineId === project.quoteLineId);
        const quality = qualityResults.find((item) => item.quoteLineId === project.quoteLineId);
        return {
          ...project,
          checked: hasQualityResults
            ? !!(quality && quality.result === 'passed')
            : (declared ? !!saved && saved.checked : false),
          result: quality ? quality.result : '',
          note: quality ? quality.note || '' : '',
          fromQuality: hasQualityResults
        };
      });
      const checkMode = projectChecks.length ? 'projects' : 'standard';
      const roadTestChecked = checkMode === 'projects'
        ? !!savedChecks.roadTest
        : checks.some((item) => item.key === 'roadTest' && item.checked);
      const cleaningChecked = checkMode === 'projects'
        ? !!savedChecks.cleaning
        : checks.some((item) => item.key === 'cleaning' && item.checked);
      const certIssued = inspection.certificateIssued;
      const distanceText = inspection.roadTestDistanceKm === null || inspection.roadTestDistanceKm === undefined
        ? '' : String(inspection.roadTestDistanceKm);
      this.setData({
        order,
        declared,
        readOnly: declared || order.deliveredAt,
        checkMode,
        checks,
        projectChecks,
        confirmedProjectCount: projectChecks.filter((item) => item.checked).length,
        roadTestChecked,
        noRoadTest: !roadTestChecked && distanceText !== '' && Number(distanceText) === 0,
        cleaningChecked,
        roadTestDistance: distanceText,
        roadTestResult: inspection.roadTestResult || '',
        inspector: inspection.inspector || order.assignedToName || '',
        certificateMode: certIssued === true ? 'yes' : (certIssued === false ? 'no' : ''),
        certificateNo: inspection.certificateNo || '',
        certificateNote: inspection.certificateNote || '',
        certificatePhoto: inspection.certificatePhotoUrl ? {
          id: '',
          url: inspection.certificatePhotoUrl,
          previewUrl: inspection.certificatePhotoUrl,
          saved: true
        } : null,
        loading: false
      }, () => {
        if (this.draft && this.draft.apply()) {
          wx.showToast({ title: '已恢复上次未保存的竣工内容', icon: 'none', duration: 2000 });
          this.resumeCertificatePhoto();
        }
        this.prefillCertificateNote();
        if (hasQualityResults) {
          // 本地草稿不能覆盖服务端已保存的项目复验结论。
          this.setData({
            projectChecks,
            confirmedProjectCount: projectChecks.filter((item) => item.checked).length
          });
        }
      });
    }).catch((error) => {
      this.setData({ loading: false });
      wx.showToast({ title: error.message || '竣工记录加载失败', icon: 'none' });
    });
  },

  toggleCheck(event) {
    if (this.data.readOnly || !this.data.canWrite) return;
    const index = Number(event.currentTarget.dataset.index);
    const key = this.data.checks[index] && this.data.checks[index].key;
    if (!key) return;
    const checked = !this.data.checks[index].checked;
    const patch = { [`checks[${index}].checked`]: checked };
    if (key === 'roadTest') {
      patch.roadTestChecked = checked;
      if (checked) patch.noRoadTest = false;
    }
    if (key === 'cleaning') patch.cleaningChecked = checked;
    this.setData(patch);
    if (checked) validation.clearFieldError(this, key);
    if (this.draft) this.draft.schedule();
  },

  toggleProjectCheck(event) {
    if (this.data.readOnly || !this.data.canWrite) return;
    const index = Number(event.currentTarget.dataset.index);
    const project = this.data.projectChecks[index];
    if (!project || project.fromQuality) return;
    const checked = !project.checked;
    this.setData({
      [`projectChecks[${index}].checked`]: checked,
      confirmedProjectCount: this.data.projectChecks.filter((item, itemIndex) => (
        itemIndex === index ? checked : item.checked
      )).length
    });
    if (checked) validation.clearFieldError(this, 'project_' + project.quoteLineId);
    if (this.draft) this.draft.schedule();
  },

  toggleRoadTest() {
    if (this.data.readOnly || !this.data.canWrite) return;
    const checked = !this.data.roadTestChecked;
    if (checked && Number(this.data.roadTestDistance) === 0) {
      wx.showToast({ title: '请先填写大于 0 的真实路试里程', icon: 'none' });
      return;
    }
    this.setData({ roadTestChecked: checked, ...(checked ? { noRoadTest: false } : {}) });
    if (checked) validation.clearFieldError(this, 'roadTest');
    if (this.draft) this.draft.schedule();
  },

  // 本次未路试：自动记里程 0 并带出原因，里程输入框锁定；取消时清空自动填入的内容
  toggleNoRoadTest() {
    if (this.data.readOnly || !this.data.canWrite) return;
    const next = !this.data.noRoadTest;
    const patch = { noRoadTest: next };
    if (next) {
      const index = this.data.checks.findIndex((item) => item.key === 'roadTest');
      patch.roadTestChecked = false;
      if (index >= 0) patch[`checks[${index}].checked`] = false;
      patch.roadTestDistance = '0';
      if (!String(this.data.roadTestResult || '').trim()) patch.roadTestResult = NO_ROAD_TEST_REASON;
    } else {
      if (String(this.data.roadTestDistance) === '0') patch.roadTestDistance = '';
      if (this.data.roadTestResult === NO_ROAD_TEST_REASON) patch.roadTestResult = '';
    }
    this.setData(patch);
    ['roadTestDistance', 'roadTestResult', 'roadTest'].forEach((key) => validation.clearFieldError(this, key));
    if (this.draft) this.draft.schedule();
  },

  toggleCleaning() {
    if (this.data.readOnly || !this.data.canWrite) return;
    const cleaningChecked = !this.data.cleaningChecked;
    const index = this.data.checks.findIndex((item) => item.key === 'cleaning');
    const patch = { cleaningChecked };
    if (index >= 0) patch[`checks[${index}].checked`] = cleaningChecked;
    this.setData(patch);
    if (cleaningChecked) validation.clearFieldError(this, 'cleaning');
    if (this.draft) this.draft.schedule();
  },

  onInput(event) {
    if (this.data.readOnly) return;
    const field = event.currentTarget.dataset.field;
    if (!['roadTestDistance', 'roadTestResult', 'inspector', 'certificateNo', 'certificateNote'].includes(field)) return;
    this.setData({ [field]: event.detail.value });
    if (field === 'certificateNote') this.setData({ certificateNoteSource: '' });
    validation.clearOnInput(this, event);
    if (this.draft) this.draft.schedule();
  },

  selectCertificateMode(event) {
    if (this.data.readOnly || !this.data.canWrite) return;
    const mode = event.currentTarget.dataset.value;
    if (!['yes', 'no'].includes(mode)) return;
    this.setData({ certificateMode: mode });
    validation.clearFieldError(this, 'certificateMode');
    if (mode === 'no') this.prefillCertificateNote();
    if (this.draft) this.draft.schedule();
  },

  // 未签发说明为空时先带出门店级默认值，门店没配再带出本机上次留档的说明；店员可修改
  prefillCertificateNote() {
    if (this.data.readOnly || this.data.certificateMode !== 'no') return;
    if (String(this.data.certificateNote || '').trim()) return;
    const storeNote = String(this.data.certificateNoteDefault || '').trim();
    const remembered = String(storage.get(CERT_NOTE_KEY, '') || '').trim();
    const note = storeNote || remembered;
    if (!note) return;
    this.setData({ certificateNote: note, certificateNoteSource: storeNote ? 'store' : 'local' });
    validation.clearFieldError(this, 'certificateNote');
    if (this.draft) this.draft.schedule();
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  chooseCertificatePhoto() {
    if (this.data.readOnly || this.data.uploading || !this.data.canWrite) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (result) => {
        const file = result.tempFiles && result.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        // 先把本地临时路径写进页面数据：草稿会保留它，下次进来能重新排队上传。
        this.setData({
          uploading: true,
          certificatePhoto: {
            id: '',
            url: '',
            previewUrl: file.tempFilePath,
            localPath: file.tempFilePath,
            saved: false,
            uploading: true
          }
        });
        if (this.draft) this.draft.schedule();
        api.uploadImage(file.tempFilePath, 'completion').then((uploaded) => {
          this.setData({
            certificatePhoto: {
              id: '',
              url: uploaded.url,
              previewUrl: uploaded.previewUrl || uploaded.url,
              localPath: file.tempFilePath,
              saved: false,
              uploading: false
            }
          });
          if (this.draft) this.draft.schedule();
        }).catch((error) => {
          this.setData({ certificatePhoto: Object.assign({}, this.data.certificatePhoto, { uploading: false, uploadError: true }) });
          wx.showToast({ title: error.message || '照片上传失败', icon: 'none' });
        }).finally(() => this.setData({ uploading: false }));
      }
    });
  },

  // 草稿恢复后：合格证照片如果只有本地路径（上次没上传完），重新上传一次。
  resumeCertificatePhoto() {
    const photo = this.data.certificatePhoto;
    if (!photo || !photo.localPath || photo.url || photo.uploading) return;
    if (!tempFiles.exists(photo.localPath)) {
      this.setData({ certificatePhoto: null });
      wx.showToast({ title: '合格证照片没能恢复，请重新拍摄', icon: 'none', duration: 2600 });
      return;
    }
    this.setData({ uploading: true, certificatePhoto: Object.assign({}, photo, { uploading: true, uploadError: false }) });
    api.uploadImage(photo.localPath, 'completion').then((uploaded) => {
      this.setData({
        certificatePhoto: Object.assign({}, this.data.certificatePhoto, {
          url: uploaded.url,
          previewUrl: uploaded.previewUrl || uploaded.url,
          uploading: false,
          uploadError: false
        })
      });
      if (this.draft) this.draft.schedule();
    }).catch((error) => {
      this.setData({ certificatePhoto: Object.assign({}, this.data.certificatePhoto, { uploading: false, uploadError: true }) });
      wx.showToast({ title: error.message || '照片上传失败', icon: 'none' });
    }).finally(() => this.setData({ uploading: false }));
  },

  previewCertificatePhoto() {
    const photo = this.data.certificatePhoto;
    if (photo && (photo.previewUrl || photo.url)) {
      wx.previewImage({ current: photo.previewUrl || photo.url, urls: [photo.previewUrl || photo.url] });
    }
  },

  removeCertificatePhoto() {
    if (this.data.readOnly) return;
    this.setData({ certificatePhoto: null });
    if (this.draft) this.draft.schedule();
  },

  // ---------- 悬浮 AI 对话框：竣工核验 ----------
  onAssistantOpen() {
    this.setData({ assistantContext: this.buildAssistantContext() });
  },

  onAssistantLoaded(event) {
    const messages = ((event && event.detail) || {}).messages || [];
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    messages.forEach((message) => {
      if (!message || !message.id || !message.applied) return;
      this.assistantSummaries[message.id] = message.applied;
      this.assistantConflicts[message.id] = message.applied.conflicts || [];
      // 撤回快照随回复存回来：重新进入页面后「撤回这次改动」仍然可用。
      if (message.applied.undo) this.assistantUndo[message.id] = message.applied.undo;
    });
  },

  // 固定三项核验与逐项目核验一起给模型：已勾选的项目也要照实给，不一致由页面处理。
  buildAssistantContext() {
    const standard = (this.data.checks || []).map((check) => ({
      name: check.label,
      checklistKey: check.key,
      status: check.checked ? 'pass' : ''
    }));
    const projects = (this.data.projectChecks || []).map((project) => ({
      name: project.name,
      checklistKey: project.quoteLineId,
      status: project.checked ? 'pass' : '',
      note: String(project.note || '').slice(0, 200)
    }));
    return {
      plate: (this.data.order || {}).plateNumber || '',
      items: standard.concat(projects),
      fields: this.completionFieldKeys().map((key) => ({
        key,
        label: this.completionFieldLabel(key),
        // 当前值照实给：改判时模型要知道页面上已经填了什么。
        value: this.completionFieldRaw(key)
      }))
    };
  },

  async onAssistantApply(event) {
    if (this.data.readOnly || !this.data.canWrite) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const result = detail.result || {};
    // 店员要求撤回上一次的改动：按那次的快照恢复，本次回复只说明撤回结果。
    if (result.intent === 'undo') {
      const targetId = this.latestUndoableMessage();
      if (!targetId) {
        this.pushAssistantApplied(messageId, { skippedText: '这次没有需要撤回的改动' });
        return;
      }
      const outcome = await this.undoAssistantApply(targetId);
      this.pushAssistantApplied(messageId, {
        undoneText: outcome.done
          ? `已撤回上一次改动：${outcome.names.join('、') || '相关记录已恢复原样'}`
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

  async onAssistantResolve(event) {
    if (this.data.readOnly || !this.data.canWrite) return;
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
    // 采用新结论也记进这条回复的撤回快照：撤回后回到原来的内容。
    const undo = this.assistantUndoOf(messageId);
    if (detail.decision === 'accept' && undoHasChanges(undo)) {
      summary.undoable = true;
      summary.undo = undo;
    }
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

  // 采用新结论：写回字段或勾选/取消对应核验项；项目已找不到时返回原因。
  applyAssistantConflict(conflict, messageId) {
    const undo = this.assistantUndoOf(messageId || '');
    const patch = {};
    if (conflict.kind === 'field') {
      const key = String(conflict.field || conflict.key || '');
      const value = String(conflict.value || '').trim();
      if (!this.completionFieldKeys().includes(key) || !value) return '这条内容已失效';
      this.rememberCompletionField(undo, key);
      this.writeCompletionAssistantField(patch, key, value);
      this.setData(patch, () => {
        if (this.draft) this.draft.schedule();
      });
      return '';
    }
    const standardIndex = (this.data.checks || []).findIndex((check) => check.key === conflict.checklistKey
      || (conflict.name && check.label === conflict.name));
    if (standardIndex >= 0) {
      const check = this.data.checks[standardIndex];
      const passed = conflict.result === 'pass';
      rememberUndoItem(undo, this.completionUndoCheck(check));
      if (check.key === 'roadTest') {
        rememberUndoField(undo, 'roadTestChecked', String(!!this.data.roadTestChecked));
        rememberUndoField(undo, 'noRoadTest', String(!!this.data.noRoadTest));
      }
      if (check.key === 'cleaning') rememberUndoField(undo, 'cleaningChecked', String(!!this.data.cleaningChecked));
      patch[`checks[${standardIndex}].checked`] = passed;
      if (check.key === 'roadTest') {
        patch.roadTestChecked = passed;
        if (passed) patch.noRoadTest = false;
      }
      if (check.key === 'cleaning') patch.cleaningChecked = passed;
      this.setData(patch, () => {
        if (this.draft) this.draft.schedule();
      });
      return '';
    }
    const index = this.completionProjectIndex(conflict);
    if (index < 0) return '核验项目已不在清单里';
    rememberUndoItem(undo, this.completionUndoProject(this.data.projectChecks[index]));
    this.setData({ [`projectChecks[${index}].checked`]: conflict.result === 'pass' }, () => this.refreshConfirmedCount());
    return '';
  },

  completionFieldKeys() {
    return ['roadTestDistance', 'roadTestResult', 'inspector', 'certificateMode', 'certificateNo', 'certificateNote'];
  },

  completionFieldLabel(key) {
    return {
      roadTestDistance: '路试里程',
      roadTestResult: '路试结论',
      inspector: '核验人',
      certificateMode: '合格证声明',
      certificateNo: '合格证编号',
      certificateNote: '未签发说明'
    }[key] || '';
  },

  completionFieldRaw(key) {
    const value = this.data[key];
    return value == null ? '' : String(value);
  },

  completionFieldDisplay(key, value) {
    if (key === 'certificateMode') return value === 'yes' ? '已签发' : (value === 'no' ? '本店未签发' : '');
    return String(value == null ? '' : value);
  },

  // 改动前先记原值：字段连同联动状态一起记，撤回才能回到原样。
  rememberCompletionField(undo, key) {
    const snapshotField = (path) => {
      const raw = this.data[path];
      rememberUndoField(undo, path, typeof raw === 'boolean' ? String(raw) : (raw == null ? '' : String(raw)));
    };
    snapshotField(key);
    if (key === 'roadTestDistance') {
      snapshotField('roadTestChecked');
      snapshotField('noRoadTest');
    }
    if (key === 'certificateNote') snapshotField('certificateNoteSource');
  },

  // 把表单字段的新值写进 patch：同时处理联动状态与校验错误清理。
  writeCompletionAssistantField(patch, key, value) {
    if (key === 'roadTestDistance') {
      patch.roadTestDistance = value;
      if (Number(value) > 0) {
        patch.roadTestChecked = true;
        patch.noRoadTest = false;
      }
      validation.clearFieldError(this, 'roadTestDistance');
      validation.clearFieldError(this, 'roadTest');
    } else if (key === 'roadTestResult') {
      patch.roadTestResult = value;
      validation.clearFieldError(this, 'roadTestResult');
    } else if (key === 'inspector') {
      patch.inspector = value;
      validation.clearFieldError(this, 'inspector');
    } else if (key === 'certificateMode') {
      patch.certificateMode = value;
      validation.clearFieldError(this, 'certificateMode');
    } else if (key === 'certificateNo') {
      patch.certificateNo = value;
      validation.clearFieldError(this, 'certificateNo');
    } else if (key === 'certificateNote') {
      patch.certificateNote = value;
      patch.certificateNoteSource = 'manual';
      validation.clearFieldError(this, 'certificateNote');
    }
  },

  completionUndoCheck(check) {
    return {
      checklistKey: check.key,
      name: check.label,
      result: check.checked ? 'pass' : '',
      note: ''
    };
  },

  completionUndoProject(project) {
    return {
      checklistKey: project.quoteLineId || '',
      name: project.name,
      result: project.checked ? 'pass' : '',
      note: String(project.note || '')
    };
  },

  completionCheckRecord(check) {
    return { result: check.checked ? 'pass' : '', note: '' };
  },

  completionCheckText(entry) {
    if (!entry.result) return '未确认';
    return entry.result === 'pass' ? '已确认通过' : '未通过';
  },

  completionProjectIndex(target) {
    // 草稿条目用 key，冲突记录用 checklistKey，两种来源都要认。
    const key = String((target && (target.checklistKey || target.key)) || '');
    if (key) {
      const byKey = this.data.projectChecks.findIndex((item) => item.quoteLineId === key);
      if (byKey >= 0) return byKey;
    }
    const name = String((target && target.name) || '').trim();
    return name ? this.data.projectChecks.findIndex((item) => item.name === name) : -1;
  },

  refreshConfirmedCount() {
    this.setData({ confirmedProjectCount: this.data.projectChecks.filter((item) => item.checked).length });
    if (this.draft) this.draft.schedule();
  },

  // 把对话框草稿落到竣工页：路试/合格证字段先填，核验结论再挂，改判与删除只动被点名项，照片只接合格证。
  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const patch = {};
    const receipts = [];

    (result.fields || []).forEach((draft) => {
      const key = String(draft.key || '');
      const value = String(draft.value == null ? '' : draft.value);
      if (!this.completionFieldKeys().includes(key) || !value) return;
      if (key === 'certificateMode' && value !== 'yes' && value !== 'no') return;
      const display = this.completionFieldDisplay(key, value);
      applier.field({
        label: this.completionFieldLabel(key),
        key,
        value: display,
        current: this.completionFieldDisplay(key, this.data[key]),
        originIndex: draft.sourceIndex,
        conflictValue: key === 'certificateMode' ? value : undefined,
        write: () => {
          this.rememberCompletionField(undo, key);
          this.writeCompletionAssistantField(patch, key, value);
        }
      });
    });

    (result.items || []).forEach((draft) => {
      // 固定三项（扭矩/路试/清洁）与项目核验都允许多种匹配：编号优先，名称兜底。
      const draftKey = String(draft.checklistKey || draft.key || '');
      const standardIndex = (this.data.checks || []).findIndex((check) => check.key === draftKey
        || (draft.name && check.label === draft.name));
      const target = standardIndex >= 0 ? this.data.checks[standardIndex] : null;
      const projectIndex = standardIndex >= 0 ? -1 : this.completionProjectIndex(draft);
      if (!target && projectIndex < 0) {
        applier.addReview(`${draft.name}（不在本次竣工核验项里，需另行确认）`);
        return;
      }
      const existing = target ? !!target.checked : !!this.data.projectChecks[projectIndex].checked;
      const next = draft.status === 'pass';
      const label = target ? target.label : this.data.projectChecks[projectIndex].name;
      const nextLabel = next ? '核验通过' : '未通过';
      applier.item({
        name: label,
        checklistKey: target ? target.key : this.data.projectChecks[projectIndex].quoteLineId,
        state: !existing ? 'blank' : (existing === next ? 'same' : 'conflict'),
        result: next ? 'pass' : 'fail',
        note: String(draft.note || '').slice(0, 300),
        currentText: `原来的核验结论是「${existing ? '已确认' : '未确认'}」`.slice(0, 200),
        nextText: `${applier.originOf(draft.sourceIndex)}，结论是「${nextLabel}」${draft.note ? `，说明「${draft.note}」` : ''}`.slice(0, 200),
        line: `${label}（${nextLabel}${draft.note ? `，${draft.note}` : ''}）`,
        review: !next ? `${label}（未通过，请核对）` : (draft.requiresReview ? `${label}（AI 结论，请过目）` : ''),
        write: () => {
          if (target) {
            rememberUndoItem(undo, this.completionUndoCheck(target));
            if (target.key === 'roadTest') {
              rememberUndoField(undo, 'roadTestChecked', String(!!this.data.roadTestChecked));
              rememberUndoField(undo, 'noRoadTest', String(!!this.data.noRoadTest));
            }
            if (target.key === 'cleaning') rememberUndoField(undo, 'cleaningChecked', String(!!this.data.cleaningChecked));
            patch[`checks[${standardIndex}].checked`] = next;
            if (target.key === 'roadTest') {
              patch.roadTestChecked = next;
              if (next) patch.noRoadTest = false;
            }
            if (target.key === 'cleaning') patch.cleaningChecked = next;
            return;
          }
          rememberUndoItem(undo, this.completionUndoProject(this.data.projectChecks[projectIndex]));
          patch[`projectChecks[${projectIndex}].checked`] = next;
          if (draft.note) patch[`projectChecks[${projectIndex}].note`] = String(draft.note).slice(0, 300);
          patch.confirmedProjectCount = true;
        }
      });
    });

    // 改判：只动被点名的那一项（表单字段或核验项目），其余保持原样。
    (result.corrections || []).forEach((fix) => {
      if (!fix) return;
      if (fix.kind === 'field') {
        const key = String(fix.key || fix.field || '');
        if (!this.completionFieldKeys().includes(key)) {
          applier.addSkipped(`${fix.label || key || '字段'}（竣工页没有这个字段，未改判）`);
          return;
        }
        const value = String(fix.value == null ? '' : fix.value).trim();
        const current = this.completionFieldRaw(key);
        if (!value || value === current) {
          applier.addSkipped(`${this.completionFieldLabel(key)}（与页面记录一致，未改动）`);
          return;
        }
        this.rememberCompletionField(undo, key);
        this.writeCompletionAssistantField(patch, key, value);
        receipts.push(correctionReceipt(
          'correct',
          this.completionFieldLabel(key),
          current ? `原来是「${this.completionFieldDisplay(key, current)}」` : '原来未填',
          `现在是「${this.completionFieldDisplay(key, value)}」`,
          fix.reason
        ));
        return;
      }
      const draftKey = String(fix.checklistKey || fix.key || '');
      const standardIndex = (this.data.checks || []).findIndex((check) => check.key === draftKey
        || (fix.name && check.label === fix.name));
      if (standardIndex >= 0) {
        const check = this.data.checks[standardIndex];
        const next = String(fix.status || fix.result || '') === 'pass';
        if (!!check.checked === next) {
          applier.addSkipped(`${check.label}（与页面记录一致，未改动）`);
          return;
        }
        rememberUndoItem(undo, this.completionUndoCheck(check));
        if (check.key === 'roadTest') {
          rememberUndoField(undo, 'roadTestChecked', String(!!this.data.roadTestChecked));
          rememberUndoField(undo, 'noRoadTest', String(!!this.data.noRoadTest));
        }
        if (check.key === 'cleaning') rememberUndoField(undo, 'cleaningChecked', String(!!this.data.cleaningChecked));
        patch[`checks[${standardIndex}].checked`] = next;
        if (check.key === 'roadTest') {
          patch.roadTestChecked = next;
          if (next) patch.noRoadTest = false;
        }
        if (check.key === 'cleaning') patch.cleaningChecked = next;
        receipts.push(correctionReceipt(
          'correct',
          check.label,
          `原来的核验结论是「${check.checked ? '已确认' : '未确认'}」`,
          `现在改判为「${next ? '核验通过' : '未通过'}」${fix.note ? `，说明「${fix.note}」` : ''}`,
          fix.reason
        ));
        return;
      }
      const index = this.completionProjectIndex(fix);
      if (index < 0) {
        applier.addSkipped(`${fix.name || '核验项目'}（不在本次竣工核验项里，未改判）`);
        return;
      }
      const project = this.data.projectChecks[index];
      const next = String(fix.status || fix.result || '') === 'pass';
      const beforeNote = String(project.note || '');
      const nextNote = fix.note != null ? String(fix.note).slice(0, 300) : beforeNote;
      if (!!project.checked === next && nextNote === beforeNote) {
        applier.addSkipped(`${project.name}（与页面记录一致，未改动）`);
        return;
      }
      rememberUndoItem(undo, this.completionUndoProject(project));
      patch[`projectChecks[${index}].checked`] = next;
      patch[`projectChecks[${index}].note`] = nextNote;
      patch.confirmedProjectCount = true;
      receipts.push(correctionReceipt(
        'correct',
        project.name,
        `原来的核验结论是「${project.checked ? '已确认' : '未确认'}」${beforeNote ? `，说明「${beforeNote}」` : ''}`,
        `现在改判为「${next ? '核验通过' : '未通过'}」${nextNote ? `，说明「${nextNote}」` : ''}`,
        fix.reason
      ));
    });

    // 删除：清空被点名的字段内容或取消对应核验项的确认。
    (result.removals || []).forEach((entry) => {
      if (!entry) return;
      if (entry.kind === 'field') {
        const key = String(entry.key || entry.field || '');
        if (!this.completionFieldKeys().includes(key)) {
          applier.addSkipped(`${entry.label || key || '字段'}（竣工页没有这个字段）`);
          return;
        }
        const current = this.completionFieldRaw(key);
        if (!current) {
          applier.addSkipped(`${this.completionFieldLabel(key)}（页面本来就没有内容）`);
          return;
        }
        this.rememberCompletionField(undo, key);
        this.writeCompletionAssistantField(patch, key, '');
        receipts.push(correctionReceipt(
          'remove',
          this.completionFieldLabel(key),
          `原来是「${this.completionFieldDisplay(key, current)}」`,
          '已清空',
          entry.reason
        ));
        return;
      }
      const draftKey = String(entry.checklistKey || entry.key || '');
      const standardIndex = (this.data.checks || []).findIndex((check) => check.key === draftKey
        || (entry.name && check.label === entry.name));
      if (standardIndex >= 0) {
        const check = this.data.checks[standardIndex];
        if (!check.checked) {
          applier.addSkipped(`${check.label}（页面本来就没有确认）`);
          return;
        }
        rememberUndoItem(undo, this.completionUndoCheck(check));
        if (check.key === 'roadTest') {
          rememberUndoField(undo, 'roadTestChecked', String(!!this.data.roadTestChecked));
          rememberUndoField(undo, 'noRoadTest', String(!!this.data.noRoadTest));
        }
        if (check.key === 'cleaning') rememberUndoField(undo, 'cleaningChecked', String(!!this.data.cleaningChecked));
        patch[`checks[${standardIndex}].checked`] = false;
        if (check.key === 'roadTest') patch.roadTestChecked = false;
        if (check.key === 'cleaning') patch.cleaningChecked = false;
        receipts.push(correctionReceipt('remove', check.label, `原来的核验结论是「已确认」`, '已取消这一项的确认', entry.reason));
        return;
      }
      const index = this.completionProjectIndex(entry);
      if (index < 0) {
        applier.addSkipped(`${entry.name || '核验项目'}（不在本次竣工核验项里）`);
        return;
      }
      const project = this.data.projectChecks[index];
      const beforeNote = String(project.note || '');
      if (!project.checked && !beforeNote) {
        applier.addSkipped(`${project.name}（页面本来就没有确认）`);
        return;
      }
      rememberUndoItem(undo, this.completionUndoProject(project));
      patch[`projectChecks[${index}].checked`] = false;
      patch[`projectChecks[${index}].note`] = '';
      patch.confirmedProjectCount = true;
      receipts.push(correctionReceipt(
        'remove',
        project.name,
        `原来的核验结论是「${project.checked ? '已确认' : '未确认'}」${beforeNote ? `，说明「${beforeNote}」` : ''}`,
        '已取消这一项的确认',
        entry.reason
      ));
    });

    // 竣工页只有合格证一张照片位：已签发时把这次的证件照接上，其余照片在对话里说明未接入。
    if (!this.data.certificatePhoto && (result.fields || []).some((entry) => entry.key === 'certificateMode' && entry.value === 'yes')) {
      const photo = (photos || []).find((entry) => entry && entry.url);
      if (photo) {
        patch.certificatePhoto = {
          clientId: 'ai_' + Date.now(),
          url: photo.url,
          previewUrl: photo.previewUrl || photo.url,
          isNew: true,
          saved: false
        };
        rememberUndoPhoto(undo, photo.url);
        applier.addEvidence('合格证照片');
      }
    }
    if ((photos || []).length && !patch.certificatePhoto) {
      applier.addSkipped('竣工页没有照片位，本次照片未留在页面');
    }

    (result.custom || []).forEach((entry) => {
      applier.addReview(`${entry.name}${entry.note ? `（${entry.note}）` : ''}（清单外发现，需另行确认）`);
    });

    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);
    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    if (patch.confirmedProjectCount === true) {
      delete patch.confirmedProjectCount;
      patch.confirmedProjectCount = this.data.projectChecks.filter((item, index) => (
        patch[`projectChecks[${index}].checked`] === undefined ? item.checked : patch[`projectChecks[${index}].checked`]
      )).length;
    }
    const counts = { fields: outcome.fields.length, items: outcome.items.length, custom: outcome.custom.length, photos: (photos || []).length };
    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, () => {
        if (this.draft) this.draft.schedule();
        resolve();
      }));
    }
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: outcome.custom,
      conflicts: outcome.conflicts,
      // 进度盘点按落地之后的状态算：这次做了什么、还缺什么、为什么还不能提交竣工。
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  // ---------- 对话框进度盘点：这次做了什么、还缺什么、为什么还不能提交竣工 ----------
  // 缺口口径与「竣工记录留档」提交时的校验一致，只是不改页面状态、不弹面板。
  assistantGaps() {
    const gaps = [];
    const order = this.data.order || {};
    if (this.data.declared) return gaps;
    if (order.qualityStatus !== 'passed') {
      gaps.push({ blocking: true, text: '质检还没合格：质检合格后才能填写竣工声明' });
      return gaps;
    }
    const distance = Number(this.data.roadTestDistance);
    const projectMode = this.data.checkMode === 'projects';
    const names = (list) => list.slice(0, 5).join('、') + (list.length > 5 ? ' 等' : '');
    const unchecked = [];
    const fromQuality = [];
    if (projectMode) {
      (this.data.projectChecks || []).forEach((item) => {
        if (item.checked) return;
        (item.fromQuality ? fromQuality : unchecked).push(item.name);
      });
    } else {
      (this.data.checks || []).forEach((check) => {
        // 未路试是合法状态：不勾选时由下面里程与结论共同约束。
        if (check.key === 'roadTest' || check.checked) return;
        unchecked.push(check.label);
      });
    }
    if (fromQuality.length) {
      gaps.push({ blocking: true, text: `「${names(fromQuality)}」尚无质检合格结果，请回质检确认` });
    }
    if (unchecked.length) {
      gaps.push({ blocking: true, text: `核验项未确认 ${unchecked.length} 项（${names(unchecked)}）` });
    }
    if (projectMode && !this.data.cleaningChecked) gaps.push({ blocking: true, text: '车容与物品还没确认' });
    if (this.data.roadTestDistance === '' || !Number.isFinite(distance) || distance < 0 || distance > 1000) {
      gaps.push({ blocking: true, text: '路试里程未填或不真实（0–1000 公里）' });
    }
    const roadTestResult = String(this.data.roadTestResult || '').trim();
    if (!roadTestResult) {
      gaps.push({ blocking: true, text: '路试结论未填：未路试也要写明原因' });
    } else if ((distance > 0 || !this.data.roadTestChecked) && roadTestResult.length < 5) {
      gaps.push({ blocking: true, text: '路试结论太短，请写清实际路试情况或未路试原因' });
    }
    if (distance > 0 && !this.data.roadTestChecked) {
      gaps.push({ blocking: true, text: '有路试里程但没勾选「已路试」：未路试请把里程填 0' });
    }
    if (!this.data.certificateMode) {
      gaps.push({ blocking: true, text: '合格证声明还没选（已签发 / 本店未签发）' });
    }
    if (this.data.certificateMode === 'yes') {
      if (!String(this.data.certificateNo || '').trim()) gaps.push({ blocking: true, text: '合格证证号未填' });
      if (!String(this.data.inspector || '').trim()) gaps.push({ blocking: true, text: '质检员姓名未填' });
    }
    if (this.data.certificateMode === 'no' && !String(this.data.certificateNote || '').trim()) {
      gaps.push({ blocking: true, text: '本店未签发合格证，未签发说明未填' });
    }
    return gaps;
  },

  // 进度说明与进入交车的按钮状态：满足竣工条件时主动提醒提交并进入交车。
  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const blocking = gaps.filter((gap) => gap.blocking);
    const doneParts = [];
    if (done.fields) doneParts.push(`填入 ${done.fields} 项竣工内容`);
    if (done.items) doneParts.push(`确认 ${done.items} 项核验`);
    if (done.custom) doneParts.push(`点名 ${done.custom} 项清单外发现`);
    if (done.photos) doneParts.push(`留存 ${done.photos} 张照片`);
    const parts = [];
    if (counts) parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入的内容');
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    // 竣工之后是先结算、再交车：交车必须结清，所以这里指向结算页。
    if (this.data.declared) parts.push('竣工记录已留档，可以进入结算；结算收款后才能交车');
    else if (blocking.length) parts.push(`还不能提交竣工：${blocking.map((gap) => gap.text).join('；')}`);
    else parts.push('竣工已满足提交条件，可以提交并进入结算');
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking,
      advance: Object.assign({
        status: this.data.declared ? 'done' : (blocking.length ? 'blocked' : 'ready'),
        choices: this.data.declared ? [] : (blocking.length ? ['continue'] : ['next']),
        nextLabel: '提交竣工进入结算',
        hint: this.data.declared
          ? '竣工已完成，可以进入结算；结算收款后才能交车'
          : (blocking.length
            ? '竣工还没满足提交条件：补齐上面列出的缺口后再提交'
            : '竣工已满足提交条件，可以提交并进入结算')
      }, this.data.declared ? {
        nextUrl: '/pages/settlement/index?id=' + this.data.orderId,
        nextUrlLabel: '去结算'
      } : {})
    };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里要求进入下一步：先按本页校验盘点，再交由页面原有的提交执行。
  async onAssistantAdvance(event) {
    if (this.data.readOnly || !this.data.canWrite) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      // 只提示，不改状态：缺口仍按盘点结果留在对话框里。
      wx.showToast({ title: '继续补齐竣工资料：补齐上面列出的缺口后再提交', icon: 'none' });
      return;
    }
    if (action !== 'next') return;
    if (this._assistantAdvancing) return;
    this._assistantAdvancing = true;
    try {
      if (this.data.declared) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: {
            status: 'done',
            choices: [],
            hint: '竣工已完成，可以进入结算；结算收款后才能交车',
            nextUrl: '/pages/settlement/index?id=' + this.data.orderId,
            nextUrlLabel: '去结算'
          }
        });
        return;
      }
      if (this.assistantGaps().some((gap) => gap.blocking)) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: {
            status: 'blocked',
            choices: ['continue'],
            hint: '竣工还没满足提交条件：补齐上面列出的缺口后再提交'
          }
        });
        return;
      }
      // 提交仍走页面原有的「提交」：校验、留档与状态推进都不变。
      this.submit();
      // 页面校验没过时不会进入提交中状态，据此如实回报是否推进成功。
      const started = this.data.submitting === true || this.data.declared === true;
      this.pushAssistantApplied(messageId, {
        progressText: this.assistantProgress().text,
        advance: started
          ? {
            status: 'done',
            choices: [],
            hint: '竣工已完成，可以进入结算；结算收款后才能交车',
            nextUrl: '/pages/settlement/index?id=' + this.data.orderId,
            nextUrlLabel: '去结算'
          }
          : { status: 'blocked', choices: ['continue'], hint: '提交没成功：请按页面提示处理后重试' }
      });
    } finally {
      this._assistantAdvancing = false;
    }
  },

  assistantUndoOf(messageId) {
    this.assistantUndo = this.assistantUndo || {};
    const key = messageId || '';
    if (!this.assistantUndo[key]) this.assistantUndo[key] = emptyUndo();
    return this.assistantUndo[key];
  },

  latestUndoableMessage() {
    return latestUndoable(this.assistantSummaries || {});
  },

  // 撤回最近一次应用：按应用前快照恢复字段与核验项，并移除这次带进来的合格证照。
  async undoAssistantApply(messageId) {
    if (this.data.readOnly || !this.data.canWrite) {
      return { done: false, reason: '当前不能修改竣工记录，不能撤回' };
    }
    const summary = (this.assistantSummaries || {})[messageId] || {};
    if (summary.undoable === false && summary.undoneText) {
      return { done: false, reason: '这次改动已经撤回过了' };
    }
    const undo = (this.assistantUndo || {})[messageId] || summary.undo || {};
    if (!undoHasChanges(undo)) {
      return { done: false, reason: '这次改动没有可撤回的内容' };
    }
    const patch = {};
    const names = [];
    const boolPaths = { roadTestChecked: true, noRoadTest: true, cleaningChecked: true };
    (undo.fields || []).forEach((entry) => {
      const path = String((entry && entry.path) || '');
      if (!path) return;
      const raw = String(entry.value == null ? '' : entry.value);
      if (boolPaths[path]) {
        patch[path] = raw === 'true';
      } else if (path === 'certificateNote' && entry.flag) {
        patch.certificateNote = raw;
        patch.certificateNoteSource = entry.flag;
      } else {
        patch[path] = raw;
      }
    });
    if (Object.keys(patch).length) names.push('路试/合格证信息');

    const standardFixes = {};
    const projectFixes = {};
    (undo.items || []).forEach((entry) => {
      if (!entry) return;
      const key = String(entry.checklistKey || '');
      const index = (this.data.checks || []).findIndex((check) => check.key === key
        || (entry.name && check.label === entry.name));
      if (index >= 0) {
        standardFixes[index] = entry.result === 'pass';
        names.push(this.data.checks[index].label);
        return;
      }
      const projectIndex = this.completionProjectIndex(entry);
      if (projectIndex < 0) return;
      projectFixes[projectIndex] = { checked: entry.result === 'pass', note: String(entry.note || '').slice(0, 300) };
      names.push(this.data.projectChecks[projectIndex].name);
    });
    Object.keys(standardFixes).forEach((rawIndex) => {
      const index = Number(rawIndex);
      const check = this.data.checks[index];
      const next = standardFixes[rawIndex];
      patch[`checks[${index}].checked`] = next;
      if (check.key === 'roadTest') {
        patch.roadTestChecked = next;
        if (next) patch.noRoadTest = false;
      }
      if (check.key === 'cleaning') patch.cleaningChecked = next;
    });
    Object.keys(projectFixes).forEach((rawIndex) => {
      const index = Number(rawIndex);
      patch[`projectChecks[${index}].checked`] = projectFixes[rawIndex].checked;
      patch[`projectChecks[${index}].note`] = projectFixes[rawIndex].note;
    });
    if (Object.keys(projectFixes).length) {
      patch.confirmedProjectCount = this.data.projectChecks.filter((item, index) => (
        patch[`projectChecks[${index}].checked`] === undefined ? item.checked : patch[`projectChecks[${index}].checked`]
      )).length;
    }

    const addedPhotos = undo.photoUrls || [];
    const currentPhoto = this.data.certificatePhoto;
    if (addedPhotos.length && currentPhoto && currentPhoto.isNew && addedPhotos.includes(currentPhoto.url)) {
      patch.certificatePhoto = null;
      names.push('合格证照片');
    }

    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, () => {
        if (this.draft) this.draft.schedule();
        resolve();
      }));
    }
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.length ? names.join('、') : '相关记录已恢复原样'}`
    }, 'undo');
    return { done: true, names };
  },

  onAssistantUndo(event) {
    if (this.data.readOnly || !this.data.canWrite) {
      wx.showToast({ title: '当前不能修改竣工记录', icon: 'none' });
      return;
    }
    const messageId = (event && event.detail && event.detail.messageId) || '';
    this.undoAssistantApply(messageId).then((outcome) => {
      if (outcome && outcome.done) {
        wx.showToast({ title: '已撤回这次改动', icon: 'none' });
      } else if (outcome && outcome.reason) {
        wx.showToast({ title: outcome.reason, icon: 'none' });
      }
    });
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

  submit() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    if (this.data.submitting || this.data.readOnly) return;
    if (!this.data.order || this.data.order.qualityStatus !== 'passed') {
      wx.showToast({ title: '质检合格后才能填写竣工声明', icon: 'none' });
      return;
    }
    const distance = Number(this.data.roadTestDistance);
    const values = this.data;
    const projectMode = this.data.checkMode === 'projects';
    const rules = projectMode ? this.data.projectChecks.map((item) => ({
      key: 'project_' + item.quoteLineId,
      label: item.name,
      validate: () => item.checked,
      message: item.fromQuality ? `「${item.name}」尚无质检合格结果，请返回质检确认` : `请逐项确认「${item.name}」的核验结果`,
      target: 'completion-project-' + item.quoteLineId
    })) : this.data.checks.map((item) => ({
      key: item.key,
      label: item.label,
      // 未路试是合法状态：不勾选时由下方里程=0和未路试原因共同约束。
      validate: () => item.key === 'roadTest' || item.checked,
      message: `请确认「${item.label}」`,
      target: 'completion-check-' + item.key
    }));
    if (projectMode) {
      rules.push({
        key: 'cleaning', label: '车容与物品', target: 'completion-cleaning',
        validate: () => values.cleaningChecked,
        message: '请确认车辆清洁、工具和随车物品无遗留'
      });
    }
    rules.push(
      {
        key: 'roadTestDistance', label: '路试里程', target: 'completion-distance',
        validate: (value) => value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 1000,
        message: '请填写真实路试里程（0–1000 公里）'
      },
      {
        key: 'roadTestResult', label: '路试结论', target: 'completion-road-result',
        validate: (value) => String(value || '').trim().length > 0
          && (Number(values.roadTestDistance) > 0 || !values.roadTestChecked
            ? String(value).trim().length >= 5
            : true),
        message: '请填写真实路试结论；未路试时请说明原因'
      },
      {
        key: 'roadTest', label: '路试里程与勾选一致性', target: 'completion-road-test',
        validate: () => !(Number(values.roadTestDistance) > 0) || !!values.roadTestChecked,
        message: '有路试里程时请勾选「已路试」；未路试请将里程填 0'
      },
      {
        key: 'certificateMode', label: '合格证声明', target: 'completion-certificate-mode',
        message: '请选择“已签发”或“未签发”'
      }
    );
    if (values.certificateMode === 'yes') {
      rules.push(
        { key: 'certificateNo', label: '合格证证号', target: 'completion-certificate-no' },
        { key: 'inspector', label: '质检员姓名', target: 'completion-inspector' }
      );
      // 照片还在上传（或上次没上传完）时不能提交，否则合格证照片会被悄悄丢掉。
      const pending = this.data.certificatePhoto;
      if (pending && pending.localPath && !pending.url) {
        wx.showToast({ title: '合格证照片还没上传完成，请稍候或重新拍摄', icon: 'none', duration: 2600 });
        return;
      }
    }
    if (values.certificateMode === 'no') {
      rules.push({ key: 'certificateNote', label: '未签发说明', target: 'completion-certificate-note' });
    }
    const result = validation.collectErrors(rules, values);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '竣工记录待完善' });
    }
    const photo = this.data.certificatePhoto;
    this.setData({ submitting: true });
    const checks = this.data.checks.reduce((result, item) => {
      result[item.key] = item.checked;
      return result;
    }, {});
    if (projectMode) {
      checks.projects = this.data.projectChecks.reduce((result, item) => {
        result[item.quoteLineId] = item.checked;
        return result;
      }, {});
      checks.roadTest = this.data.roadTestChecked;
      checks.cleaning = this.data.cleaningChecked;
    }
    api.saveCompletion(this.data.orderId, {
      checks,
      roadTestDistanceKm: distance,
      roadTestResult: this.data.roadTestResult.trim(),
      inspector: this.data.inspector.trim(),
      certificateIssued: this.data.certificateMode === 'yes',
      certificateNo: this.data.certificateNo.trim(),
      certificateNote: this.data.certificateNote.trim(),
      certificatePhoto: this.data.certificateMode === 'yes' && photo && photo.url ? {
        id: photo.saved ? (photo.id || '') : '',
        url: photo.url,
        caption: '竣工出厂合格证留档'
      } : null
    }).then((order) => {
      if (this.draft) this.draft.clear();
      if (this.data.certificateMode === 'no' && this.data.certificateNote.trim()) {
        storage.set(CERT_NOTE_KEY, this.data.certificateNote.trim());
      }
      this.setData({
        submitting: false,
        declared: true,
        readOnly: true,
        order: order || this.data.order
      });
      wx.showToast({ title: '竣工记录已留档', icon: 'success' });
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '保存失败', icon: 'none', duration: 2600 });
    });
  },

  goSettlement() {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    wx.navigateTo({ url: '/pages/settlement/index?id=' + this.data.orderId });
  }
});
