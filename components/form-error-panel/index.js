Component({
  properties: {
    visible: { type: Boolean, value: false },
    errors: { type: Array, value: [] },
    title: { type: String, value: '' },
    summary: { type: String, value: '' }
  },
  data: { hidden: false },
  observers: {
    'visible, errors': function (visible, errors) {
      if (visible && errors && errors.length) this.setData({ hidden: false });
    }
  },
  methods: {
    noop() {},
    close() {
      this.setData({ hidden: true });
      this.triggerEvent('close');
    },
    locateError(event) {
      const error = event.currentTarget.dataset.error;
      if (!error) return;
      // 先收起面板，页面滚动与高亮不被遮罩挡住；页面负责定位目标节点。
      this.setData({ hidden: true });
      this.triggerEvent('locate', error);
    }
  }
});
