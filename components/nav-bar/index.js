Component({
  options: {
    multipleSlots: true
  },

  properties: {
    title: {
      type: String,
      value: ''
    },
    showBack: {
      type: Boolean,
      value: false
    }
  },

  data: {
    statusBarHeight: 20,
    navHeight: 48,
    rightInset: 0,
    titleOverflow: false
  },

  observers: {
    title() {
      if (this._attached) this.scheduleTitleMeasure();
    }
  },

  lifetimes: {
    attached() {
      this._attached = true;
      let statusBarHeight = 20;
      let windowWidth = 375;

      try {
        const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
        statusBarHeight = info.statusBarHeight || 20;
        windowWidth = info.windowWidth || 375;
      } catch (error) {
        // 保持默认值
      }

      let rightInset = 0;
      try {
        const rect = wx.getMenuButtonBoundingClientRect();
        if (rect && rect.width) {
          rightInset = windowWidth - rect.left + 8;
        }
      } catch (error) {
        // 保持默认值
      }

      if (!rightInset) rightInset = 96;

      this.setData({ statusBarHeight, rightInset }, () => this.scheduleTitleMeasure());
    },

    detached() {
      this._attached = false;
      if (this._titleMeasureTimer) clearTimeout(this._titleMeasureTimer);
    }
  },

  methods: {
    scheduleTitleMeasure() {
      if (this._titleMeasureTimer) clearTimeout(this._titleMeasureTimer);
      this._titleMeasureTimer = setTimeout(() => {
        this._titleMeasureTimer = null;
        this.measureTitle();
      }, 60);
    },

    measureTitle() {
      if (typeof wx === 'undefined' || !wx.createSelectorQuery) return;
      const query = this.createSelectorQuery ? this.createSelectorQuery() : wx.createSelectorQuery().in(this);
      query.select('.nav-bar__title').boundingClientRect();
      query.select('.nav-bar__title-text').boundingClientRect();
      query.exec((res) => {
        const box = res && res[0];
        const text = res && res[1];
        const overflow = !!(box && text && text.width > box.width + 1);
        if (overflow !== this.data.titleOverflow) this.setData({ titleOverflow: overflow });
      });
    },

    showFullTitle() {
      if (!this.data.titleOverflow || !this.data.title) return;
      wx.showModal({
        title: '完整名称',
        content: this.data.title,
        showCancel: false,
        confirmText: '知道了'
      });
    },

    onBack() {
      this.triggerEvent('back');
    }
  }
});
