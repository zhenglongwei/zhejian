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
    }
  },

  data: {
    normalExpanded: false
  },

  methods: {
    toggleNormal() {
      this.setData({ normalExpanded: !this.data.normalExpanded });
    },

    previewPhoto(event) {
      const current = event.currentTarget.dataset.url;
      const urls = (this.data.report && this.data.report.photoUrls) || [];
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
