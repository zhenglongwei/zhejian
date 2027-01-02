const api = require('../../services/api');
const auth = require('../../services/auth');
const { PART_POLICY_OPTIONS } = require('../../constants/part-types');

const PHOTO_GROUPS = [
  { key: 'storefront', label: '门头照片', hint: '清楚展示店名与沿街入口，最多 3 张', max: 3 },
  { key: 'reception', label: '接待区', hint: '展示车主接待与休息环境', max: 9 },
  { key: 'workshop', label: '车间环境', hint: '展示真实施工区域与整洁度', max: 9 },
  { key: 'bays', label: '维修工位', hint: '展示举升机、工位与作业条件', max: 9 },
  { key: 'equipment', label: '维修设备', hint: '展示诊断、定位、新能源等设备', max: 9 }
];
const WEEKDAYS = [
  { value: 1, label: '周一' }, { value: 2, label: '周二' },
  { value: 3, label: '周三' }, { value: 4, label: '周四' },
  { value: 5, label: '周五' }, { value: 6, label: '周六' },
  { value: 7, label: '周日' }
];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeCompletion(source) {
  const result = Object.assign({ percent: 0, completed: 0, total: 8, missing: [] }, source);
  const percent = Math.max(0, Math.min(100, Number(result.percent) || 0));
  result.percent = percent;
  result.style = `width: ${percent}%`;
  return result;
}

function normalizeReadiness(source) {
  const items = source && Array.isArray(source.items) ? source.items : [];
  const missing = items.filter((item) => !item.done);
  return {
    readyCount: Number(source && source.readyCount) || items.length - missing.length,
    total: items.length,
    missing
  };
}

function splitList(value) {
  return [...new Set(String(value || '').split(/[、,，\n]/)
    .map((item) => item.trim()).filter(Boolean))].slice(0, 30);
}

function splitLinks(value) {
  return [...new Set(String(value || '').split(/\n+/)
    .map((item) => item.trim()).filter(Boolean))].slice(0, 5);
}

function weekdayText(days) {
  const labels = ['', '一', '二', '三', '四', '五', '六', '日'];
  const ranges = [];
  for (let index = 0; index < days.length;) {
    let end = index;
    while (end + 1 < days.length && days[end + 1] === days[end] + 1) end += 1;
    ranges.push(index === end ? `周${labels[days[index]]}` : `周${labels[days[index]]}至周${labels[days[end]]}`);
    index = end + 1;
  }
  return ranges.join('、');
}

function openingHoursText(hours) {
  const days = weekdayText(hours.weekdays || []);
  const time = hours.openTime && hours.closeTime ? `${hours.openTime}–${hours.closeTime}` : '';
  return [[days, time].filter(Boolean).join(' '), hours.note || ''].filter(Boolean).join('；');
}

function emptyQualification() {
  return {
    type: '', number: '', photo: '', photoPreviewUrl: '', photoLocalPath: '',
    newEnergy: false, newEnergyNumber: '', newEnergyPhoto: '',
    newEnergyPhotoPreviewUrl: '', newEnergyPhotoLocalPath: '', newEnergyValidTo: ''
  };
}

Page({
  data: {
    loading: true,
    saving: false,
    error: '',
    previewMode: false,
    store: {},
    completion: { percent: 0, completed: 0, total: 8, missing: [], style: 'width: 0%' },
    readiness: { readyCount: 0, total: 0, missing: [] },
    form: {},
    businessHours: {},
    weekOptions: [],
    photoGroups: [],
    technicians: [],
    qualification: emptyQualification(),
    preview: {},
    locationLabel: '',
    partPolicyOptions: PART_POLICY_OPTIONS.map((option) => Object.assign({}, option, { selected: false }))
  },

  async onLoad() {
    const app = getApp();
    if (app && app.globalData.store) this.applyStore(app.globalData.store);
    try {
      if (app && app.globalData.ready) await app.globalData.ready;
    } catch (error) {
      // ready 已兜底
    }
    await this.load();
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const result = await api.getStore();
      this.applyStore(result && result.store ? result.store : {});
      this.setData({ readiness: normalizeReadiness(result && result.readiness) });
    } catch (error) {
      this.setData({ error: error.message || '门店资料加载失败，请稍后重试' });
    } finally {
      this.setData({ loading: false });
    }
  },

  applyStore(store) {
    const source = store || {};
    const hours = source.businessHours || {};
    const businessHours = {
      openTime: hours.openTime || '',
      closeTime: hours.closeTime || '',
      weekdays: Array.isArray(hours.weekdays) ? hours.weekdays : [],
      note: hours.note || (!hours.openTime && !hours.closeTime ? source.openingHours || '' : '')
    };
    const sourcePhotos = source.profilePhotos || {};
    const photoGroups = PHOTO_GROUPS.map((group) => Object.assign({}, group, {
      items: (sourcePhotos[group.key] || []).map((photo) => ({
        id: photo.id || '', key: photo.key || '', previewUrl: photo.previewUrl || '', localPath: ''
      }))
    }));
    const qualification = Object.assign(emptyQualification(), source.qualification || {}, {
      photoLocalPath: '', newEnergyPhotoLocalPath: ''
    });
    const technicians = (source.technicians || []).map((item) => ({
      id: item.id || '', name: item.name || '', years: String(item.years || ''),
      avatar: item.avatar || '', avatarPreviewUrl: item.avatarPreviewUrl || '', avatarLocalPath: ''
    }));
    const partsPolicy = Array.isArray(source.partsPolicy) ? source.partsPolicy : [];
    const latitude = source.latitude === undefined ? null : source.latitude;
    const longitude = source.longitude === undefined ? null : source.longitude;
    this.setData({
      store: source,
      completion: normalizeCompletion(source.profileCompletion),
      form: {
        name: source.name || '',
        address: source.address || '',
        contactName: source.contactName || '',
        phone: source.phone || '',
        city: source.city || '',
        intro: source.intro || '',
        invoiceNote: source.invoiceNote || '',
        partsPolicy,
        officialLinksText: (Array.isArray(source.officialLinks) ? source.officialLinks : []).join('\n'),
        servicesText: (source.services || []).join('、'),
        capabilitiesText: (source.capabilities || []).join('、'),
        certificatesText: (source.certificates || []).join('、'),
        equipmentText: (source.equipmentTags || []).join('、'),
        latitude,
        longitude,
        publicProfile: source.publicProfile !== false,
        showQualification: source.showQualification === true
      },
      businessHours,
      weekOptions: this.weekOptions(businessHours.weekdays),
      photoGroups,
      technicians,
      qualification,
      partPolicyOptions: PART_POLICY_OPTIONS.map((option) => Object.assign({}, option, {
        selected: partsPolicy.includes(option.value)
      })),
      locationLabel: source.address || '尚未选择地图位置'
    });
  },

  weekOptions(selected) {
    return WEEKDAYS.map((item) => Object.assign({}, item, { selected: selected.includes(item.value) }));
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`form.${field}`]: event.detail.value, error: '' });
  },

  onSwitch(event) {
    this.setData({ [`form.${event.currentTarget.dataset.field}`]: event.detail.value, error: '' });
  },

  togglePartPolicy(event) {
    const value = event.currentTarget.dataset.value;
    const current = Array.isArray(this.data.form.partsPolicy) ? this.data.form.partsPolicy : [];
    const partsPolicy = current.includes(value) ? current.filter((entry) => entry !== value) : current.concat(value);
    this.setData({
      'form.partsPolicy': partsPolicy,
      partPolicyOptions: PART_POLICY_OPTIONS.map((option) => Object.assign({}, option, {
        selected: partsPolicy.includes(option.value)
      }))
    });
  },

  jumpReadiness(event) {
    const dataset = event.currentTarget.dataset || {};
    if (dataset.page) {
      wx.navigateTo({ url: '/pages/index/index' });
      return;
    }
    if (dataset.anchor) wx.pageScrollTo({ selector: dataset.anchor, duration: 250 });
  },

  onHoursInput(event) {
    this.setData({ 'businessHours.note': event.detail.value });
  },

  onTimeChange(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`businessHours.${field}`]: event.detail.value });
  },

  toggleWeekday(event) {
    const value = Number(event.currentTarget.dataset.value);
    const current = this.data.businessHours.weekdays || [];
    const weekdays = current.includes(value) ? current.filter((day) => day !== value) : current.concat(value);
    weekdays.sort((a, b) => a - b);
    this.setData({
      'businessHours.weekdays': weekdays,
      weekOptions: this.weekOptions(weekdays)
    });
  },

  chooseLocation() {
    this._choosing = true;
    wx.chooseLocation({
      success: (result) => {
        const address = result.address || result.name || this.data.form.address;
        this.setData({
          'form.address': address,
          'form.latitude': result.latitude,
          'form.longitude': result.longitude,
          locationLabel: result.name || address || '已选择位置'
        });
      },
      fail: (error) => {
        if (error.errMsg && !/cancel/.test(error.errMsg)) {
          wx.showToast({ title: '未能获取位置，请检查定位权限', icon: 'none' });
        }
      },
      complete: () => setTimeout(() => { this._choosing = false; }, 200)
    });
  },

  clearLocation() {
    this.setData({
      'form.latitude': null,
      'form.longitude': null,
      locationLabel: '仅保留文字地址，未设置地图坐标'
    });
  },

  choosePhotos(event) {
    const groupIndex = Number(event.currentTarget.dataset.index);
    const group = this.data.photoGroups[groupIndex];
    const count = group.max - group.items.length;
    if (count <= 0) return wx.showToast({ title: `${group.label}最多 ${group.max} 张`, icon: 'none' });
    this._choosing = true;
    wx.chooseMedia({
      count,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (result) => {
        const additions = (result.tempFiles || []).map((file, index) => ({
          id: '', key: '', previewUrl: file.tempFilePath, localPath: file.tempFilePath,
          clientId: `${Date.now()}_${index}`
        }));
        this.setData({ [`photoGroups[${groupIndex}].items`]: group.items.concat(additions) });
      },
      complete: () => setTimeout(() => { this._choosing = false; }, 200)
    });
  },

  removePhoto(event) {
    const groupIndex = Number(event.currentTarget.dataset.group);
    const index = Number(event.currentTarget.dataset.index);
    const items = this.data.photoGroups[groupIndex].items.slice();
    items.splice(index, 1);
    this.setData({ [`photoGroups[${groupIndex}].items`]: items });
  },

  previewPhoto(event) {
    const group = this.data.photoGroups[Number(event.currentTarget.dataset.group)];
    const current = Number(event.currentTarget.dataset.index);
    const urls = group.items.map((item) => item.previewUrl || item.localPath).filter(Boolean);
    if (urls.length) wx.previewImage({ urls, current: urls[current] });
  },

  addTechnician() {
    if (this.data.technicians.length >= 12) return wx.showToast({ title: '最多展示 12 位技师', icon: 'none' });
    this.setData({
      technicians: this.data.technicians.concat({
        id: '', name: '', years: '', avatar: '', avatarPreviewUrl: '', avatarLocalPath: ''
      })
    });
  },

  onTechnicianInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const field = event.currentTarget.dataset.field;
    this.setData({ [`technicians[${index}].${field}`]: event.detail.value });
  },

  removeTechnician(event) {
    const technicians = this.data.technicians.slice();
    technicians.splice(Number(event.currentTarget.dataset.index), 1);
    this.setData({ technicians });
  },

  chooseTechnicianAvatar(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.chooseSingleImage((path) => {
      this.setData({
        [`technicians[${index}].avatarPreviewUrl`]: path,
        [`technicians[${index}].avatarLocalPath`]: path
      });
    });
  },

  clearTechnicianAvatar(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({
      [`technicians[${index}].avatar`]: '',
      [`technicians[${index}].avatarPreviewUrl`]: '',
      [`technicians[${index}].avatarLocalPath`]: ''
    });
  },

  onQualificationInput(event) {
    this.setData({ [`qualification.${event.currentTarget.dataset.field}`]: event.detail.value });
  },

  onQualificationSwitch(event) {
    this.setData({ 'qualification.newEnergy': event.detail.value });
  },

  chooseQualificationPhoto(event) {
    const field = event.currentTarget.dataset.field;
    this.chooseSingleImage((path) => {
      this.setData({
        [`qualification.${field}PreviewUrl`]: path,
        [`qualification.${field}LocalPath`]: path
      });
    });
  },

  clearQualificationPhoto(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({
      [`qualification.${field}`]: '',
      [`qualification.${field}PreviewUrl`]: '',
      [`qualification.${field}LocalPath`]: ''
    });
  },

  chooseSingleImage(done) {
    this._choosing = true;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (result) => {
        const file = result.tempFiles && result.tempFiles[0];
        if (file && file.tempFilePath) done(file.tempFilePath);
      },
      complete: () => setTimeout(() => { this._choosing = false; }, 200)
    });
  },

  togglePreview() {
    if (this.data.previewMode) {
      this.setData({ previewMode: false, error: '' });
      return;
    }
    const form = this.data.form;
    const qualification = clone(this.data.qualification);
    this.setData({
      previewMode: true,
      error: '',
      preview: {
        name: form.name || '门店公开档案',
        city: form.city,
        address: form.address,
        phone: form.phone,
        openingHours: openingHoursText(this.data.businessHours),
        intro: form.intro,
        services: splitList(form.servicesText),
        capabilities: splitList(form.capabilitiesText),
        certificates: splitList(form.certificatesText),
        equipmentTags: splitList(form.equipmentText),
        technicians: this.data.technicians.filter((item) => String(item.name || '').trim()),
        qualification: form.showQualification ? qualification : null
      }
    });
  },

  validate() {
    const form = this.data.form;
    const hours = this.data.businessHours;
    if (String(form.name || '').trim().length < 2) return '请填写企业名称';
    if (String(form.address || '').trim().length < 2) return '请填写企业地址';
    if (!String(form.contactName || '').trim()) return '请填写联系人';
    if (!!hours.openTime !== !!hours.closeTime) return '请同时选择开始和结束营业时间';
    if (hours.openTime && !(hours.weekdays || []).length) return '请选择营业星期';
    return '';
  },

  async uploadPendingImages() {
    const photoGroups = clone(this.data.photoGroups);
    const technicians = clone(this.data.technicians);
    const qualification = clone(this.data.qualification);
    const tasks = [];
    const upload = (localPath, done) => {
      if (!localPath) return;
      tasks.push(api.uploadStoreImage(localPath).then(done));
    };
    photoGroups.forEach((group) => group.items.forEach((photo) => upload(photo.localPath, (uploaded) => {
      photo.key = uploaded.url;
      photo.previewUrl = uploaded.previewUrl || uploaded.url;
      photo.localPath = '';
    })));
    technicians.forEach((item) => upload(item.avatarLocalPath, (uploaded) => {
      item.avatar = uploaded.url;
      item.avatarPreviewUrl = uploaded.previewUrl || uploaded.url;
      item.avatarLocalPath = '';
    }));
    ['photo', 'newEnergyPhoto'].forEach((field) => upload(qualification[`${field}LocalPath`], (uploaded) => {
      qualification[field] = uploaded.url;
      qualification[`${field}PreviewUrl`] = uploaded.previewUrl || uploaded.url;
      qualification[`${field}LocalPath`] = '';
    }));
    await Promise.all(tasks);
    return { photoGroups, technicians, qualification };
  },

  async save() {
    if (this.data.saving) return;
    if (this.data.previewMode) this.setData({ previewMode: false });
    const message = this.validate();
    if (message) {
      this.setData({ error: message });
      wx.showToast({ title: message, icon: 'none' });
      return;
    }
    this.setData({ saving: true, error: '' });
    wx.showLoading({ title: '保存中', mask: true });
    try {
      const uploaded = await this.uploadPendingImages();
      const form = this.data.form;
      const profilePhotos = {};
      uploaded.photoGroups.forEach((group) => {
        profilePhotos[group.key] = group.items.map((photo) => ({
          id: /^sp_/.test(photo.id || '') ? photo.id : '', key: photo.key || ''
        })).filter((photo) => photo.key);
      });
      const payload = {
        name: form.name.trim(),
        address: form.address.trim(),
        contactName: form.contactName.trim(),
        phone: String(form.phone || '').trim(),
        city: String(form.city || '').trim(),
        intro: String(form.intro || '').trim(),
        invoiceNote: String(form.invoiceNote || '').trim(),
        partsPolicy: Array.isArray(form.partsPolicy) ? form.partsPolicy : [],
        officialLinks: splitLinks(form.officialLinksText),
        services: splitList(form.servicesText),
        capabilities: splitList(form.capabilitiesText),
        certificates: splitList(form.certificatesText),
        equipmentTags: splitList(form.equipmentText),
        businessHours: this.data.businessHours,
        profilePhotos,
        technicians: uploaded.technicians
          .filter((item) => String(item.name || '').trim())
          .map((item) => ({
            id: /^st_/.test(item.id || '') ? item.id : '',
            name: String(item.name || '').trim(),
            years: Math.max(0, Math.min(60, Number(item.years) || 0)),
            avatar: item.avatar || ''
          })),
        qualification: {
          type: uploaded.qualification.type || '',
          number: uploaded.qualification.number || '',
          photo: uploaded.qualification.photo || '',
          newEnergy: uploaded.qualification.newEnergy === true,
          newEnergyNumber: uploaded.qualification.newEnergyNumber || '',
          newEnergyPhoto: uploaded.qualification.newEnergyPhoto || '',
          newEnergyValidTo: uploaded.qualification.newEnergyValidTo || ''
        },
        latitude: form.latitude === '' || form.latitude === undefined ? null : form.latitude,
        longitude: form.longitude === '' || form.longitude === undefined ? null : form.longitude,
        publicProfile: form.publicProfile === true,
        showQualification: form.showQualification === true
      };
      const result = await api.updateEnterpriseInfo(payload);
      const updated = Object.assign({}, this.data.store, result && result.store ? result.store : {});
      auth.updateCachedStore(updated);
      this.applyStore(updated);
      wx.showToast({ title: '门店信息已保存', icon: 'success' });
      const channel = this.getOpenerEventChannel && this.getOpenerEventChannel();
      if (channel && channel.emit) channel.emit('saved', updated);
      try {
        const refreshed = await api.getStore();
        if (refreshed && refreshed.store) {
          this.applyStore(refreshed.store);
          auth.updateCachedStore(refreshed.store);
        }
        this.setData({ readiness: normalizeReadiness(refreshed && refreshed.readiness) });
      } catch (error) {
        // 保存已成功；体检结果下次进入时刷新。
      }
    } catch (error) {
      const text = error.message || '保存失败，请稍后重试';
      this.setData({ error: text });
      wx.showModal({ title: '保存失败', content: text, showCancel: false });
    } finally {
      wx.hideLoading();
      this.setData({ saving: false });
    }
  }
});
