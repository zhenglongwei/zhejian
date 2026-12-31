'use strict';

const crypto = require('crypto');
const storage = require('./storage-service');
const { badRequest } = require('../lib/http-error');
const { normalizePartPolicies, partPolicyLabel } = require('../../../constants/part-types');

const PHOTO_GROUPS = Object.freeze(['storefront', 'reception', 'workshop', 'bays', 'equipment']);
const QUALIFICATION_IMAGE_IDS = Object.freeze({ photo: 'sq_repair', newEnergyPhoto: 'sq_new_energy' });
const WEEKDAY_LABELS = Object.freeze(['', '一', '二', '三', '四', '五', '六', '日']);

function text(value, max = 200) {
  return String(value || '').trim().slice(0, max);
}

function uniqueList(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map((entry) => text(entry, 80)).filter(Boolean))].slice(0, 30);
}

function normalizeOfficialLinks(value) {
  const list = Array.isArray(value) ? value : [];
  const result = [];
  for (const raw of list) {
    const input = text(raw, 300);
    if (!input) continue;
    let parsed;
    try {
      parsed = new URL(input);
    } catch (error) {
      throw badRequest('官方主页链接格式不正确，请填写 http:// 或 https:// 开头的完整链接');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw badRequest('官方主页链接只支持 http:// 或 https:// 开头的公开链接');
    }
    parsed.hash = '';
    const href = parsed.toString().replace(/\/$/, '');
    if (!result.includes(href)) result.push(href);
  }
  return result.slice(0, 5);
}

function storedOfficialLinks(value) {
  try {
    return normalizeOfficialLinks(value);
  } catch (error) {
    return [];
  }
}

function normalizeStoredKey(value, storeId, verifyOwnership) {
  const raw = text(value, 500);
  if (!raw) return '';
  if (!storage.isManagedKey(raw)) throw badRequest('门店图片地址无效，请重新上传');
  try {
    const key = storage.keyFromUrl(raw);
    if (verifyOwnership) storage.signDownloadUrl(key, storeId);
    return storage.STORAGE_SCHEME + key;
  } catch (error) {
    throw badRequest('门店图片无效或不属于当前门店，请重新上传');
  }
}

function normalizeId(value, prefix, used) {
  const candidate = text(value, 191);
  const valid = candidate.startsWith(prefix) && /^[a-zA-Z0-9_-]+$/.test(candidate) && !used.has(candidate);
  const id = valid ? candidate : `${prefix}${crypto.randomUUID()}`;
  used.add(id);
  return id;
}

function normalizePhotos(input, storeId, verifyOwnership = false) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const used = new Set();
  const result = {};
  for (const group of PHOTO_GROUPS) {
    result[group] = (Array.isArray(source[group]) ? source[group] : []).map((entry) => {
      const photo = entry && typeof entry === 'object' ? entry : {};
      const key = normalizeStoredKey(photo.key || photo.url, storeId, verifyOwnership);
      if (!key) return null;
      return { id: normalizeId(photo.id, 'sp_', used), key };
    }).filter(Boolean);
  }
  return result;
}

function normalizeBusinessHours(input) {
  const value = input && typeof input === 'object' ? input : {};
  return {
    openTime: text(value.openTime, 5),
    closeTime: text(value.closeTime, 5),
    weekdays: [...new Set((Array.isArray(value.weekdays) ? value.weekdays : [])
      .map(Number).filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))].sort((a, b) => a - b),
    note: text(value.note, 80)
  };
}

function weekdayText(days) {
  const ranges = [];
  for (let index = 0; index < days.length;) {
    let end = index;
    while (end + 1 < days.length && days[end + 1] === days[end] + 1) end += 1;
    ranges.push(index === end
      ? `周${WEEKDAY_LABELS[days[index]]}`
      : `周${WEEKDAY_LABELS[days[index]]}至周${WEEKDAY_LABELS[days[end]]}`);
    index = end + 1;
  }
  return ranges.join('、');
}

function formatBusinessHours(input) {
  const value = normalizeBusinessHours(input);
  const parts = [];
  const days = weekdayText(value.weekdays);
  const time = value.openTime && value.closeTime ? `${value.openTime}–${value.closeTime}` : '';
  if (days || time) parts.push([days, time].filter(Boolean).join(' '));
  if (value.note) parts.push(value.note);
  return parts.join('；').slice(0, 120);
}

function normalizeTechnicians(input, storeId, verifyOwnership = false) {
  const used = new Set();
  return (Array.isArray(input) ? input : []).slice(0, 12).map((entry) => {
    const item = entry && typeof entry === 'object' ? entry : {};
    const years = Number(item.years);
    return {
      id: normalizeId(item.id, 'st_', used),
      name: text(item.name, 40),
      years: Number.isInteger(years) && years >= 0 && years <= 60 ? years : 0,
      avatar: normalizeStoredKey(item.avatar, storeId, verifyOwnership)
    };
  }).filter((item) => item.name);
}

function normalizeQualification(input, storeId, verifyOwnership = false) {
  const value = input && typeof input === 'object' ? input : {};
  return {
    type: text(value.type, 80),
    number: text(value.number, 80),
    photo: normalizeStoredKey(value.photo, storeId, verifyOwnership),
    newEnergy: value.newEnergy === true,
    newEnergyNumber: text(value.newEnergyNumber, 80),
    newEnergyPhoto: normalizeStoredKey(value.newEnergyPhoto, storeId, verifyOwnership),
    newEnergyValidTo: text(value.newEnergyValidTo, 10)
  };
}

function normalizeProfileData(payload, storeId) {
  const data = {};
  if (payload.profilePhotos !== undefined) data.profilePhotos = normalizePhotos(payload.profilePhotos, storeId, true);
  if (payload.businessHours !== undefined) {
    data.businessHours = normalizeBusinessHours(payload.businessHours);
    data.openingHours = formatBusinessHours(data.businessHours);
  }
  if (payload.invoiceNote !== undefined) data.invoiceNote = text(payload.invoiceNote, 160);
  if (payload.partsPolicy !== undefined) data.partsPolicy = normalizePartPolicies(payload.partsPolicy);
  if (payload.officialLinks !== undefined) data.officialLinks = normalizeOfficialLinks(payload.officialLinks);
  if (payload.equipmentTags !== undefined) data.equipmentTags = uniqueList(payload.equipmentTags);
  if (payload.technicians !== undefined) data.technicians = normalizeTechnicians(payload.technicians, storeId, true);
  if (payload.qualification !== undefined) data.qualification = normalizeQualification(payload.qualification, storeId, true);
  if (payload.latitude !== undefined) data.latitude = payload.latitude;
  if (payload.longitude !== undefined) data.longitude = payload.longitude;
  if (payload.showLicense !== undefined) data.showLicense = payload.showLicense === true;
  if (payload.showQualification !== undefined) data.showQualification = payload.showQualification === true;
  return data;
}

function signedPhoto(key, storeId) {
  if (!key) return '';
  try {
    return storage.signDownloadUrl(storage.keyFromUrl(key), storeId);
  } catch (error) {
    return '';
  }
}

function completionFor(store, photos, technicians, qualification) {
  const checks = [
    { label: '基础联系信息', done: !!(store.name && store.address && store.contactName && store.phone) },
    { label: '到店位置与营业时间', done: Number.isFinite(store.latitude) && Number.isFinite(store.longitude) && !!store.openingHours },
    { label: '门店环境照片', done: PHOTO_GROUPS.some((group) => photos[group].length > 0) },
    { label: '门店简介', done: !!text(store.intro, 2000) },
    { label: '服务与擅长品牌', done: uniqueList(store.services).length > 0 && uniqueList(store.capabilities).length > 0 },
    { label: '设备能力', done: uniqueList(store.equipmentTags).length > 0 || photos.equipment.length > 0 },
    { label: '技师团队', done: technicians.length > 0 },
    { label: '维修或新能源资质', done: uniqueList(store.certificates).length > 0 || !!qualification.type || qualification.newEnergy }
  ];
  const completed = checks.filter((item) => item.done).length;
  return {
    percent: Math.round(completed / checks.length * 100),
    completed,
    total: checks.length,
    missing: checks.filter((item) => !item.done).map((item) => item.label)
  };
}

function merchantProfileView(store) {
  const storeId = store.id;
  const profilePhotos = normalizePhotos(store.profilePhotos, storeId);
  const technicians = normalizeTechnicians(store.technicians, storeId);
  const qualification = normalizeQualification(store.qualification, storeId);
  const photos = {};
  for (const group of PHOTO_GROUPS) {
    photos[group] = profilePhotos[group].map((photo) => ({
      ...photo,
      previewUrl: signedPhoto(photo.key, storeId)
    }));
  }
  return {
    profilePhotos: photos,
    invoiceNote: text(store.invoiceNote, 160),
    partsPolicy: normalizePartPolicies(store.partsPolicy),
    officialLinks: storedOfficialLinks(store.officialLinks),
    businessHours: normalizeBusinessHours(store.businessHours),
    equipmentTags: uniqueList(store.equipmentTags),
    technicians: technicians.map((item) => ({ ...item, avatarPreviewUrl: signedPhoto(item.avatar, storeId) })),
    qualification: {
      ...qualification,
      photoPreviewUrl: signedPhoto(qualification.photo, storeId),
      newEnergyPhotoPreviewUrl: signedPhoto(qualification.newEnergyPhoto, storeId)
    },
    latitude: Number.isFinite(store.latitude) ? store.latitude : null,
    longitude: Number.isFinite(store.longitude) ? store.longitude : null,
    showLicense: store.showLicense === true,
    showQualification: store.showQualification === true,
    profileCompletion: completionFor(store, profilePhotos, technicians, qualification)
  };
}

function publicProfileView(store, options = {}) {
  const storeId = text(store.id, 191);
  const imageUrl = (id) => typeof options.imageUrlBuilder === 'function' ? options.imageUrlBuilder(id) : '';
  const sourcePhotos = normalizePhotos(store.profilePhotos, storeId);
  const profilePhotos = {};
  for (const group of PHOTO_GROUPS) {
    profilePhotos[group] = sourcePhotos[group].map((photo) => ({ id: photo.id, url: imageUrl(photo.id) }));
  }
  const technicians = normalizeTechnicians(store.technicians, storeId).map((item) => ({
    id: item.id,
    name: item.name,
    years: item.years,
    avatarUrl: item.avatar ? imageUrl(item.id) : ''
  }));
  const sourceQualification = normalizeQualification(store.qualification, storeId);
  const qualification = store.showQualification === true ? {
    type: sourceQualification.type,
    number: sourceQualification.number,
    photoUrl: sourceQualification.photo ? imageUrl(QUALIFICATION_IMAGE_IDS.photo) : '',
    newEnergy: sourceQualification.newEnergy,
    newEnergyNumber: sourceQualification.newEnergy ? sourceQualification.newEnergyNumber : '',
    newEnergyPhotoUrl: sourceQualification.newEnergy && sourceQualification.newEnergyPhoto ? imageUrl(QUALIFICATION_IMAGE_IDS.newEnergyPhoto) : '',
    newEnergyValidTo: sourceQualification.newEnergy ? sourceQualification.newEnergyValidTo : ''
  } : null;
  const certification = store.certification && typeof store.certification === 'object' ? store.certification : {};
  return {
    profilePhotos,
    businessHours: normalizeBusinessHours(store.businessHours),
    partsPolicy: normalizePartPolicies(store.partsPolicy).map((key) => ({ key, label: partPolicyLabel(key) })),
    officialLinks: storedOfficialLinks(store.officialLinks),
    equipmentTags: uniqueList(store.equipmentTags),
    technicians,
    qualification,
    businessLicense: store.showLicense === true && certification.status === 'approved' ? {
      name: text(certification.licenseName, 200),
      creditCode: text(certification.creditCode, 32)
    } : null,
    latitude: Number.isFinite(store.latitude) ? store.latitude : null,
    longitude: Number.isFinite(store.longitude) ? store.longitude : null
  };
}

function findPublicImage(store, imageId) {
  const id = text(imageId, 191);
  const photos = normalizePhotos(store.profilePhotos, store.id);
  for (const group of PHOTO_GROUPS) {
    const photo = photos[group].find((item) => item.id === id);
    if (photo) return photo.key;
  }
  const technician = normalizeTechnicians(store.technicians, store.id)
    .find((item) => item.id === id && item.avatar);
  if (technician) return technician.avatar;
  if (store.showQualification === true) {
    const qualification = normalizeQualification(store.qualification, store.id);
    if (id === QUALIFICATION_IMAGE_IDS.photo && qualification.photo) return qualification.photo;
    if (id === QUALIFICATION_IMAGE_IDS.newEnergyPhoto && qualification.newEnergy && qualification.newEnergyPhoto) return qualification.newEnergyPhoto;
  }
  return '';
}

module.exports = {
  PHOTO_GROUPS,
  QUALIFICATION_IMAGE_IDS,
  normalizeProfileData,
  normalizeBusinessHours,
  formatBusinessHours,
  merchantProfileView,
  publicProfileView,
  findPublicImage
};
