function syncTabBar(index) {
  const pages = getCurrentPages();
  const page = pages[pages.length - 1];
  if (page && typeof page.getTabBar === 'function') {
    const tabBar = page.getTabBar();
    if (tabBar) {
      tabBar.setData({ selected: index });
    }
  }
}

module.exports = { syncTabBar };
