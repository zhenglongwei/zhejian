function pad2(value) {
  return value < 10 ? '0' + value : String(value);
}

function formatReportDateTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return [
    date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()),
    pad2(date.getHours()) + ':' + pad2(date.getMinutes())
  ].join(' ');
}

function formatMileage(value) {
  const mileage = Number(value);
  if (!Number.isFinite(mileage) || mileage <= 0) return '未记录';
  return String(Math.round(mileage)).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' km';
}

function decorateIssue(item) {
  return Object.assign({}, item, {
    bodyPart: item.bodyPart || '',
    note: item.note || '',
    advice: item.advice || '',
    photos: (item.photos || []).filter((photo) => photo && photo.url)
  });
}

function decorateReport(snapshot) {
  if (!snapshot) return null;
  const groups = (snapshot.groups || []).map((group) => Object.assign({}, group, {
    items: (group.items || []).map(decorateIssue)
  }));
  const issues = [];
  groups.forEach((group) => {
    group.items.forEach((item) => {
      issues.push(Object.assign({}, item, {
        groupKey: group.key,
        groupTitle: group.title,
        groupTone: group.tone
      }));
    });
  });
  const summary = Object.assign({
    total: 0,
    checked: 0,
    abnormal: issues.length,
    now: 0,
    suggest: 0,
    observe: 0,
    normal: (snapshot.normal || []).length,
    unchecked: (snapshot.unchecked || []).length
  }, snapshot.summary || {});
  const vehicle = snapshot.vehicle || {};
  const store = snapshot.store || {};
  const photoUrls = [];
  issues.forEach((item) => item.photos.forEach((photo) => {
    if (photo.url) photoUrls.push(photo.url);
  }));
  return Object.assign({}, snapshot, {
    store,
    vehicle,
    summary,
    groups,
    issues,
    previewIssues: issues.slice(0, 2),
    normal: snapshot.normal || [],
    unchecked: snapshot.unchecked || [],
    vehicleName: [vehicle.brand, vehicle.model].filter(Boolean).join(' ') || '车型未记录',
    mileageText: formatMileage(vehicle.mileage),
    inspectedAtText: formatReportDateTime(snapshot.inspectedAt),
    publishedAtText: formatReportDateTime(snapshot.publishedAt),
    photoUrls
  });
}

module.exports = { decorateReport, formatReportDateTime, formatMileage };
