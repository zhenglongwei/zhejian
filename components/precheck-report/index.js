Component({
  properties: {
    report: {
      type: Object,
      value: null
    },
    showVehicle: {
      type: Boolean,
      value: false
    },
    showCall: {
      type: Boolean,
      value: false
    },
    compact: {
      type: Boolean,
      value: false
    },
    showNotice: {
      type: Boolean,
      value: true
    }
  },

  data: {
    open: {}
  },

  methods: {
    toggleFold(event) {
      const key = event.currentTarget.dataset.key;
      if (!key) return;
      const patch = {};
      patch['open.' + key] = !this.data.open[key];
      this.setData(patch);
    },

    previewPhoto(event) {
      const current = event.currentTarget.dataset.url;
      const report = this.data.report || {};
      const collected = [];
      const pushPhotos = (photos) => (photos || []).forEach((photo) => { if (photo && photo.url) collected.push(photo.url); });
      (report.groups || []).forEach((group) => (group.items || []).forEach((item) => pushPhotos(item.photos)));
      (report.normalItems || []).forEach((item) => pushPhotos(item.photos));
      const urls = collected.length ? collected : (report.photoUrls || []);
      if (!current) return;
      wx.previewImage({ current, urls: urls.length ? urls : [current] });
    },

    callStore() {
      const phone = this.data.report && this.data.report.store && this.data.report.store.phone;
      if (!phone) {
        wx.showToast({ title: '门店暂未登记联系电话', icon: 'none' });
        return;
      }
      wx.makePhoneCall({ phoneNumber: String(phone) });
    }
  }
});
