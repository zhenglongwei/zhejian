// 施工留证门槛放宽口径（门店端与后端共用）。
// 1. 同一工位连续施工的项目可以共用一张完工照：只引用不复制，原图仍归原项目；
// 2. 纯工时项目可免完工照，涉及安全部位的项目除外（见 completion-checks.workRequiresFinishPhoto）。
// 服务端为权威：这里只做口径计算，是否放行由保存与完工校验决定。

const STATION_MAX = 40;

function cleanStation(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return text.replace(/\s+/g, ' ').trim().slice(0, STATION_MAX);
}

function isFinishPhoto(photo) {
  if (!photo || !photo.url) return false;
  const kind = photo.evidenceKind || 'finish';
  return (kind === 'finish' || kind === 'work_result')
    && (photo.stage || 'repair') === 'repair'
    && photo.captionStatus !== 'rejected';
}

function sharedWorks(works) {
  return (works || []).map((work) => ({
    id: work.id,
    name: work.name || '',
    station: work.station || '',
    completedAt: work.completedAt || null,
    sharedFinishPhotoId: work.sharedFinishPhotoId || ''
  }));
}

function ownFinishPhoto(photos, workId) {
  if (!workId) return null;
  return (photos || []).find((photo) => photo.workId === workId && isFinishPhoto(photo)) || null;
}

// 项目实际生效的完工照：自己的优先，其次是共用引用（必须仍是本单其他施工项的有效完工照且同工位）。
function effectiveFinishPhoto(photos, works, work) {
  if (!work || !work.id) return null;
  const own = ownFinishPhoto(photos, work.id);
  if (own) return own;
  const sharedId = work.sharedFinishPhotoId;
  if (!sharedId) return null;
  const photo = (photos || []).find((item) => item.id === sharedId);
  if (!isFinishPhoto(photo) || !photo.workId || photo.workId === work.id) return null;
  const source = (works || []).find((item) => item.id === photo.workId);
  if (!source) return null;
  if (cleanStation(source.station) !== cleanStation(work.station)) return null;
  return photo;
}

// 同工位连续施工：只允许沿用同一工位上最近完工那一项所用的完工照。
function shareableFinishPhoto(photos, works, target) {
  const station = cleanStation(target && target.station);
  if (!station) return null;
  const workId = (target && target.workId) || '';
  const completed = (works || []).filter((work) => work.id !== workId
    && !!work.completedAt && cleanStation(work.station) === station);
  if (!completed.length) return null;
  const latest = completed.reduce((a, b) => {
    return new Date(b.completedAt).getTime() >= new Date(a.completedAt).getTime() ? b : a;
  });
  const photo = effectiveFinishPhoto(photos, works, latest);
  if (!photo) return null;
  return { photo, source: latest };
}

module.exports = {
  STATION_MAX,
  cleanStation,
  isFinishPhoto,
  sharedWorks,
  ownFinishPhoto,
  effectiveFinishPhoto,
  shareableFinishPhoto
};
