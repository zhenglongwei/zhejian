// 悬浮 AI 对话框的落地账本：各节点共用同一套「空白直填、一致只补空白、不一致待选」的口径，
// 页面只负责把内容写进自己的数据结构，这里统一生成对话里的应用结果与待选冲突。
function createApplier(config) {
  const source = config || {};
  const photos = Array.isArray(source.photos) ? source.photos : [];
  const conflicts = [];
  const fields = [];
  const fieldLines = [];
  const items = [];
  const itemLines = [];
  const review = [];
  const evidence = [];
  const skipped = [];
  const nextLines = [];
  const unclear = [];

  // 照片序号从 1 开始，0 表示依据店员文字。
  const photoAt = (sourceIndex) => {
    const index = Number(sourceIndex);
    return index > 0 ? photos[index - 1] || null : null;
  };

  // 新内容的来源写明白：按照片识别，还是按店员在对话框里说的。
  const originOf = (sourceIndex) => (Number(sourceIndex) > 0 ? '按照您上传的照片分析' : '按照您在对话框里说的');

  const addConflict = (entry) => {
    // 与服务端留痕上限一致：最多 30 条待选，超出不静默覆盖，直接截断。
    if (conflicts.length >= 30) return;
    conflicts.push(Object.assign({ id: 'c' + (conflicts.length + 1), status: 'pending' }, entry));
  };

  // 表单字段：空白直接填；已有内容且与 AI 读到的不一致时生成待选，不覆盖。
  const field = (target) => {
    const value = String(target && target.value != null ? target.value : '').trim();
    if (!value) return 'empty';
    const current = String(target.current != null ? target.current : '').trim();
    if (!current) {
      if (target.write) target.write(value);
      fields.push(String(target.label).slice(0, 40));
      fieldLines.push(`${target.label} ${value.slice(0, 60)}`);
      return 'filled';
    }
    const same = target.same ? target.same(current, value) : current === value;
    if (same) return 'same';
    addConflict({
      kind: 'field',
      label: target.label,
      currentText: `原来的${target.label}是「${current}」`.slice(0, 200),
      nextText: `${originOf(target.originIndex)}，${target.label}是「${value}」`.slice(0, 200),
      field: target.key || '',
      name: target.name || '',
      checklistKey: target.checklistKey || '',
      // 待选要写回的值：枚举类字段写回枚举值，展示文案只用来读。
      value: target.conflictValue != null ? String(target.conflictValue) : value
    });
    return 'conflict';
  };

  // 清单项结论：空白直接写；一致只补空白说明；不一致生成待选；锁定或未到关口的只说明原因。
  const item = (target) => {
    if (!target) return 'empty';
    if (target.blocked) {
      skipped.push(`${target.name}（${target.blocked}）`);
      return 'blocked';
    }
    if (target.state === 'conflict') {
      addConflict(Object.assign({
        kind: target.kind || 'item',
        label: target.name,
        currentText: target.currentText,
        nextText: target.nextText,
        checklistKey: target.checklistKey || '',
        name: target.name,
        field: target.field || '',
        result: target.result || '',
        bodyPart: target.bodyPart || '',
        note: target.note || '',
        photoUrl: target.photo && target.photo.url ? target.photo.url : '',
        photoPreviewUrl: target.photo && target.photo.previewUrl ? target.photo.previewUrl : ''
      }, target.extra || {}));
      return 'conflict';
    }
    if (target.state === 'same') {
      if (target.fillBlank) target.fillBlank();
      return 'same';
    }
    if (target.write) target.write();
    items.push(target.name);
    itemLines.push(target.line || target.name);
    if (target.review) review.push(target.review);
    if (target.evidence) evidence.push(target.evidence);
    return 'filled';
  };

  const addSkipped = (text) => {
    if (text) skipped.push(text);
  };

  const addEvidence = (text) => {
    if (text) evidence.push(text);
  };

  const addReview = (text) => {
    if (text) review.push(text);
  };

  // 下一步与结论待明确：直接来自这次草稿，页面上没有落点，只在对话里点名。
  const addNextSteps = (list) => {
    (Array.isArray(list) ? list : []).forEach((step) => {
      if (!step || !step.text) return;
      nextLines.push(step.name ? `「${step.name}」${step.text}` : step.text);
    });
  };

  const addUnclear = (names) => {
    (Array.isArray(names) ? names : []).forEach((name) => {
      if (name) unclear.push(name);
    });
  };

  const summary = (extra) => Object.assign({
    fieldsText: fieldLines.join('、').slice(0, 400),
    itemsText: itemLines.join('、').slice(0, 400),
    // 预检以外的节点不新建清单项，清单外发现只在对话里点名，所以这里没有新增项文案。
    customText: '',
    planText: '',
    nextText: nextLines.join('；').slice(0, 400),
    unclearText: unclear
      .map((name) => `「${name}」只写了需要进一步检测，没写清下一步，请补写`)
      .join('；')
      .slice(0, 400),
    reviewText: [...new Set(review)].join('、').slice(0, 400),
    evidenceText: [...new Set(evidence)].join('、').slice(0, 400),
    skippedText: skipped.join('、').slice(0, 400),
    conflicts
  }, extra || {});

  const result = () => ({
    fields,
    items,
    custom: [],
    conflicts,
    summary: summary()
  });

  return {
    photos,
    photoAt,
    originOf,
    field,
    item,
    addSkipped,
    addEvidence,
    addReview,
    addNextSteps,
    addUnclear,
    summary,
    result
  };
}

// ---------- 应用前快照：改之前把原值记下来，撤回时照原样还原 ----------
function emptyUndo() {
  return { fields: [], items: [], lines: [], extrasAdded: [], extrasRemoved: [], photoUrls: [] };
}

function rememberUndoField(undo, path, value, flag) {
  if (!undo || !path) return;
  if (!Array.isArray(undo.fields)) undo.fields = [];
  if (undo.fields.some((entry) => entry.path === path)) return;
  if (undo.fields.length >= 40) return;
  const entry = {
    path: String(path).slice(0, 40),
    value: String(value == null ? '' : value).slice(0, 2000)
  };
  if (flag) entry.flag = String(flag).slice(0, 20);
  undo.fields.push(entry);
}

function rememberUndoItem(undo, entry) {
  if (!undo || !entry) return;
  if (!Array.isArray(undo.items)) undo.items = [];
  const checklistKey = entry.checklistKey ? String(entry.checklistKey) : '';
  const name = String(entry.name || '').slice(0, 100);
  if (!checklistKey && !name) return;
  const exists = undo.items.some((item) => (checklistKey && item.checklistKey
    ? item.checklistKey === checklistKey
    : String(item.checklistKey || '') === '' && item.name === name));
  if (exists) return;
  if (undo.items.length >= 40) return;
  undo.items.push(Object.assign({}, entry, { checklistKey, name }));
}

// 报价行快照：added=true 表示这一行是这次新建的，撤回时整行删除。
function rememberUndoLine(undo, entry) {
  if (!undo || !entry || !entry.key) return;
  if (!Array.isArray(undo.lines)) undo.lines = [];
  const key = String(entry.key);
  if (undo.lines.some((line) => String(line.key) === key)) return;
  if (undo.lines.length >= 40) return;
  undo.lines.push(Object.assign({}, entry, { key }));
}

function rememberUndoPhoto(undo, url) {
  if (!undo || !url) return;
  if (!Array.isArray(undo.photoUrls)) undo.photoUrls = [];
  const text = String(url).slice(0, 500);
  if (undo.photoUrls.includes(text)) return;
  if (undo.photoUrls.length >= 40) return;
  undo.photoUrls.push(text);
}

function undoHasChanges(undo) {
  if (!undo) return false;
  return ['fields', 'items', 'lines', 'extrasAdded', 'extrasRemoved', 'photoUrls']
    .some((key) => Array.isArray(undo[key]) && undo[key].length > 0);
}

// 只有真的动过页面才挂撤回按钮：空快照不显示。
function attachUndo(summary, undo) {
  const target = summary || {};
  if (undoHasChanges(undo)) {
    target.undoable = true;
    target.undo = undo;
  }
  return target;
}

// 改判回执：改了哪一项、原来是什么、现在是什么，店员照着能核对。
function correctionReceipt(kind, label, currentText, nextText, reason) {
  return {
    kind: kind === 'remove' ? 'remove' : 'correct',
    label: String(label == null ? '' : label).slice(0, 100),
    currentText: String(currentText == null ? '' : currentText).slice(0, 200),
    nextText: String(nextText == null ? '' : nextText).slice(0, 200),
    reason: String(reason == null ? '' : reason).slice(0, 200)
  };
}

// 最近一条还能撤回的回复编号。
function latestUndoable(summaries) {
  if (Array.isArray(summaries)) {
    for (let i = summaries.length - 1; i >= 0; i -= 1) {
      const item = summaries[i];
      if (item && item.undoable && item.id) return item.id;
    }
    return '';
  }
  const map = summaries || {};
  const ids = Object.keys(map).filter((id) => map[id] && map[id].undoable);
  return ids.length ? ids[ids.length - 1] : '';
}

module.exports = {
  createApplier,
  emptyUndo,
  rememberUndoField,
  rememberUndoItem,
  rememberUndoLine,
  rememberUndoPhoto,
  undoHasChanges,
  attachUndo,
  correctionReceipt,
  latestUndoable
};
