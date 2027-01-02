Component({
  data: {
    selected: 0,
    badge: 0,
    list: [
      { pagePath: '/pages/workbench/index', text: '工作台', icon: 'grid' },
      { pagePath: '/pages/orders/index', text: '车辆', icon: 'car' },
      { pagePath: '/pages/cases/index', text: '案例', icon: 'album' },
      { pagePath: '/pages/mine/index', text: '我的', icon: 'user' }
    ]
  },

  methods: {
    onTap(event) {
      const index = Number(event.currentTarget.dataset.index);
      const item = this.data.list[index];
      if (!item) return;
      this.setData({ selected: index });
      wx.switchTab({ url: item.pagePath });
    }
  }
});
