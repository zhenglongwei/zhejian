Component({
  properties: {
    label: {
      type: String,
      value: '拍照'
    },
    purposes: {
      type: Array,
      value: []
    },
    compact: {
      type: Boolean,
      value: false
    }
  },

  methods: {
    chooseMedia(purpose) {
      wx.chooseMedia({
        count: 6,
        mediaType: ['image'],
        sourceType: ['camera', 'album'],
        sizeType: ['compressed'],
        success: (res) => {
          this.triggerEvent('add', { tempFiles: res.tempFiles, purpose: purpose || '' });
        }
      });
    },

    onTap() {
      const purposes = this.data.purposes || [];
      if (purposes.length === 0) {
        this.chooseMedia('');
        return;
      }
      if (purposes.length === 1) {
        this.chooseMedia(purposes[0].value);
        return;
      }
      wx.showActionSheet({
        itemList: purposes.map((item) => item.label),
        success: (res) => {
          const purpose = purposes[res.tapIndex];
          if (purpose) this.chooseMedia(purpose.value);
        }
      });
    }
  }
});
