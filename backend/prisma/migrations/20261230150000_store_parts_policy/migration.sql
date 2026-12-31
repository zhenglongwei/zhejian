-- 门店自选配件选择原则（多选 key 数组），与公开案例配件事实分开展示。
ALTER TABLE `Store`
  ADD COLUMN `partsPolicy` JSON NULL;
