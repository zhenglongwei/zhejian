// 施工留证 AI 辅助口径：门店端与后端共用。
// 照片自动归属、施工说明默认起草、留证缺口主动提醒，三类结论都是 AI 判断：可见、可否决、可留痕。
// 草稿不等于事实：照片匹配已有项目后直接归入待保存分组，范围外照片与说明初稿由店员确认后进入施工记录，写入仍由保存动作完成。

const WORK_ASSIST_STAGE = 'work';
const { workNeedsTorquePhoto } = require('./completion-checks');

const NOTE_KIND = 'work_note';
const PHOTO_KIND = 'work_photo_attribution';
const GAP_KIND_PREFIX = 'work_gap_';

const GAP_TYPES = ['missing_finish', 'missing_new_part', 'missing_old_parts'];

const GAP_LABELS = {
  missing_finish: '缺完工照',
  missing_new_part: '缺新件照',
  missing_old_parts: '缺旧件去向'
};

const GAP_REASONS = {
  missing_finish: '该项目还没有上传完工照，完工确认前必须补齐',
  missing_new_part: '报价写明换件，但还没有拍新件照，无法证明更换事实',
  missing_old_parts: '配件项目还没有选择旧件去向（车主带走 / 门店留存 / 无旧件）'
};

// 照片用途与施工留证保存口径一致。
const PHOTO_KINDS = ['before', 'old_part', 'new_part', 'assembly', 'torque', 'finish'];

const PHOTO_KIND_LABELS = {
  before: '施工前',
  old_part: '旧件',
  new_part: '新件 / 配件身份',
  assembly: '装配过程',
  torque: '扭矩 / 标记',
  finish: '完工效果'
};

// 新件照与旧件照只对含配件的项目有意义。
const PARTS_ONLY_KINDS = ['new_part', 'old_part'];

const REQUIRED_KINDS = {
  service: ['finish'],
  parts: ['finish', 'new_part', 'old_part']
};

const NOTE_MAX = 500;
const REASON_MAX = 500;
const TITLE_MAX = 120;
const DETAIL_MAX = 300;
const TARGET_KEY_MAX = 120;
const HISTORY_LIMIT = 20;
const MAX_GAPS = 40;
const MAX_PHOTOS = 20;
const MAX_PHOTO_JUDGMENTS = 50;
const VISION_BATCH_SIZE = 4;

function gapKind(type) {
  return GAP_KIND_PREFIX + type;
}

function isGapKind(kind) {
  return typeof kind === 'string'
    && kind.startsWith(GAP_KIND_PREFIX)
    && GAP_TYPES.includes(kind.slice(GAP_KIND_PREFIX.length));
}

function gapTypeOf(kind) {
  return isGapKind(kind) ? kind.slice(GAP_KIND_PREFIX.length) : '';
}

function gapLabel(type) {
  return GAP_LABELS[type] || '留证缺口';
}

function gapReason(type) {
  return GAP_REASONS[type] || '';
}

const ASSIST_KINDS = [NOTE_KIND, PHOTO_KIND].concat(GAP_TYPES.map(gapKind));

function isAssistKind(kind) {
  return ASSIST_KINDS.includes(kind);
}

function photoKindLabel(kind) {
  return PHOTO_KIND_LABELS[kind] || kind;
}

function allowedPhotoKinds(supplyType, line) {
  const kinds = supplyType === 'parts'
    ? PHOTO_KINDS.slice()
    : PHOTO_KINDS.filter((kind) => !PARTS_ONLY_KINDS.includes(kind));
  return kinds.filter((kind) => {
    if (kind === 'before') return false;
    if (kind === 'torque' && line && !workNeedsTorquePhoto(line)) return false;
    return true;
  });
}

function requiredPhotoKinds(supplyType) {
  return (REQUIRED_KINDS[supplyType === 'parts' ? 'parts' : 'service'] || []).slice();
}

module.exports = {
  WORK_ASSIST_STAGE,
  NOTE_KIND,
  PHOTO_KIND,
  GAP_KIND_PREFIX,
  GAP_TYPES,
  GAP_LABELS,
  GAP_REASONS,
  PHOTO_KINDS,
  PHOTO_KIND_LABELS,
  PARTS_ONLY_KINDS,
  ASSIST_KINDS,
  NOTE_MAX,
  REASON_MAX,
  TITLE_MAX,
  DETAIL_MAX,
  TARGET_KEY_MAX,
  HISTORY_LIMIT,
  MAX_GAPS,
  MAX_PHOTOS,
  MAX_PHOTO_JUDGMENTS,
  VISION_BATCH_SIZE,
  gapKind,
  isGapKind,
  gapTypeOf,
  gapLabel,
  gapReason,
  isAssistKind,
  photoKindLabel,
  allowedPhotoKinds,
  requiredPhotoKinds
};
