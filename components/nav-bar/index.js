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
    rightInset: 0
  },

  lifetimes: {
    attached() {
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

      this.setData({ statusBarHeight, rightInset });
    }
  },

  methods: {
    onBack() {
      this.triggerEvent('back');
    }
  }
});
