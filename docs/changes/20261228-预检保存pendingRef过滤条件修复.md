# 预检页「服务暂时不可用」修复（pendingRef 过滤条件嵌套错误）

日期：2026-12-28
范围：仅 M0 预发后端 `zhejian-api-m0-staging`（端口 3102，库 `zhejian_m0_staging`）。未动生产 `zhejian-api`、旧预发 `zhejian-api-staging`，未做 `git commit / push`。

## 现象

进入 `pages/inspect/index`（预检页）立即弹「服务暂时不可用」，页面数据加载不出来。接口 HTTP 500。

## 根因

`backend/src/services/order-service.js` 的 `updateInspection` 里，清理悬空照片绑定时把 `pendingRef` 写进了 `inspectionItemId` 的子条件：

```js
// 错误写法
inspectionItemId: { not: null, pendingRef: null, ...(keptItemIds.size ? { notIn: [...] } : {}) }
```

`pendingRef` 是 `Photo` 的字段，必须与 `inspectionItemId` 平级。放进字符串过滤器里，Prisma 直接抛 `PrismaClientValidationError: Unknown argument 'pendingRef'`。

它不是 `HttpError`，经 `backend/src/middleware/error.js:12` 的兜底逻辑，任何非 HttpError 的 500 都会被改写成「服务暂时不可用」，所以前端只看到这句笼统文案。

## 触发链

1. `pages/inspect/index.js` `onLoad` → `loadOrder`
2. `loadOrder` 发现 `inspectState` 为 `none/skipped` 且未锁定 → 自动 `api.updateOrder({ inspectState: 'doing' })`
3. 前端 `updateOrder` 非接车字段一律走 `PATCH /merchant/orders/:id/inspection` → `updateInspection` → 命中该行 `photo.updateMany`
4. 接口 500，`loadOrder` 的 try 整段被 catch，只剩 toast，预检数据不再渲染

## 修复

```js
await tx.photo.updateMany({
  where: {
    orderId: order.id,
    // 只清正式照片的悬空绑定；未保存意向照片（pendingRef 有值）不参与本次保存的清理。
    pendingRef: null,
    inspectionItemId: { not: null, ...(keptItemIds.size ? { notIn: [...keptItemIds] } : {}) }
  },
  data: { inspectionItemId: null }
});
```

`backend/src` 下其余 `pendingRef` 用法（`order-service.js` 617/646/831、`evidence-service.js` 78 等）都是顶层写法，只有这一处写错。

## 发布

- 上一版 release：`/var/www/zhejian-m0-staging/releases/20261228012030`
- 新 release：`/var/www/zhejian-m0-staging/releases/20261228021311`（硬链接复制上一版 + 覆盖 `backend/src/services/order-service.js`）
- 无 schema 变更，未执行 `prisma generate / migrate deploy`
- `current` 已原子切换，`pm2 restart zhejian-api-m0-staging --update-env` 后 `online`
- 健康检查：内网 `http://127.0.0.1:3102/api/v1/health` 与公网 `https://staging.zhejian.simplewin.cn/m0-api/api/v1/health` 均 `ok:true`

回滚：

```bash
ln -s /var/www/zhejian-m0-staging/releases/20261228012030 /var/www/zhejian-m0-staging/.current.rollback
mv -Tf /var/www/zhejian-m0-staging/.current.rollback /var/www/zhejian-m0-staging/current
pm2 restart zhejian-api-m0-staging --update-env
```

## 验证

- 后端全量测试 1112 项：1093 通过，19 失败；失败全部是本地库缺列（`Store.profilePhotos`、`showLicense` 等），与本次改动无关，`pending-photo / teardown / miniprogram-inspect-draft-keep / precheck-report` 相关用例 42/42 通过。
- 预发真实请求：对测试单 `o_fd3717a4-9113-4c0a-bb8a-a59d7e7efd02`（浙A·TEST1）发起与前端完全一致的 `PATCH /merchant/orders/:id/inspection`（`{"inspectState":"doing","timelineText":"开始预检"}`）→ **200**，前后对比 29 个检查项、1 张照片、0 张未保存照片均未变化。
- 错误日志历史 7 次 `Unknown argument pendingRef` 全部来自旧 release `20261228012030`，重启后无新增。

## 数据库收尾（同日补做）

本地库：

- 迁移前备份：`C:\Users\longwei\zhejian-db-backups\zhejian_m0-before-migrate-20261228.sql`（约 638 KB）
- `npx prisma migrate deploy` 应用了缺失的 7 个迁移（`20261226120000_photo_pending_ref` → `20261228120000_store_profile_completion`），`migrate status` 显示 54 个迁移全部应用
- `npx prisma generate` 重新生成客户端
- 全量测试：**1112/1112 通过**（此前 19 个失败全部因缺列，已消失）

预发库：

- `zhejian_m0_staging` 迁移状态本就 `Database schema is up to date!`（54 个迁移全应用），无需补迁移
- 关键新增列逐表校验通过：本地 `zhejian_m0` 与预发 `zhejian_m0_staging` 均为 `ALL_COLUMNS_OK (574 columns scanned)`
- 顺带修了预发 `npx prisma` 报 `ENOENT prisma_schema_build_bg.wasm` 的问题：release 目录用 `cp -al` 硬链接复制后，`node_modules/.bin/prisma` 从软链变成普通文件，CLI 按自身目录找 wasm 失败。已重建为软链 `../prisma/build/index.js`，`npx prisma migrate status` 恢复正常

说明：Windows 版 MySQL 默认 `lower_case_table_names=1`，`information_schema` 里表名为小写，跨环境比对列名时需统一转小写，否则本地会误报全部缺失。
