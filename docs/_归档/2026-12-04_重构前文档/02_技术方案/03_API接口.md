> 状态：生效
> 生效：2026-12-02
> 真源：`backend/src/routes/`、`backend/src/app.js`

# API 接口

## 1. 约定

- 基础路径：`/api/v1`。
- 鉴权：`Authorization: Bearer <JWT>`；公开接口免登录。
- 响应：`{ code, message, data, request_id }`，`code = 0` 为成功。
- 分页：`page`（从 1 开始）、`pageSize`（默认 20，最大 100），返回 `{ items, total, page, pageSize }`。
- 时间：ISO 8601（`YYYY-MM-DDTHH:mm:ss.sssZ`）。
- 金额：整数分或数据库 Decimal 字符串，前端只做展示格式化。
- 状态变更接口必须做服务端状态校验；重复提交返回明确错误，不静默成功。

## 2. 接口分组

| 前缀 | 文件 | 用途 |
| --- | --- | --- |
| `/api/v1/health` | `health.js` | 健康检查 |
| `/api/v1/user/*` | `user-*.js` | 车主账户、车辆、收藏、消息、相册查看/确认、咨询、举报 |
| `/api/v1/merchant/*` | `merchant-*.js` | 商家入驻、门店、员工、服务方案、维修主线、托管、统计、订阅 |
| `/api/v1/admin/*` | `admin.js` | 运营后台 |
| `/api/v1/public/*` | `public-*.js` | H5、公开案例、GEO、网页登录 |
| `/api/v1/media/*` | `media.js` | 上传与签名 URL |
| `/api/v1/desensitize/*` | `desensitize.js` | 打码任务 |
| `/api/v1/track` | `track.js` | 埋点 |

## 3. 维修主线（商家）

前缀：`/api/v1/merchant/service-albums/:albumId/repair`

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `` | 获取维修视图（order/issues/quotes/works/report） |
| PUT | `/order` | 旧流程更新维修单；保护已签交接单与问诊 |
| PUT | `/order/intake` | 保存环车检查、随车物品与双方签名，进入问诊 |
| PUT | `/order/interview` | 保存问诊、初判与 direct / diagnosis 分流 |
| PUT | `/order/authorization` | 发起诊断授权，并生成仅含诊断费的 authorization 报价 |
| POST | `/order/authorization/cancel` | 撤回待车主确认的授权 |
| PUT | `/order/inspection` | 保存拆检项、实测值与故障件照片；未授权返回 40903，已报价返回 40904 |
| POST | `/issues` | 新建行项目 |
| PUT | `/issues/:issueId` | 更新行项目 |
| POST | `/quotes` | 新建报价（authorization/formal/addon） |
| PUT | `/quotes/:quoteId` | 更新草稿报价 |
| POST | `/quotes/:quoteId/send` | 发出报价 |
| POST | `/quotes/:quoteId/confirm` | 代车主确认 |
| POST | `/quotes/:quoteId/cancel` | 作废报价 |
| POST | `/quotes/:quoteId/lines/:lineId/decision` | 行决策（agree/defer/reject） |
| POST | `/works/:workId/start` | 开始施工 |
| POST | `/works/:workId/complete` | 完成施工 |
| POST | `/reworks` | 创建返工 |
| POST | `/reports` | 生成交车报告 |
| POST | `/reports/:reportId/deliver` | 发送报告 |
| POST | `/reports/:reportId/confirm` | 确认交车 |

具体子路径以 `backend/src/routes/merchant-repair.js` 为准；上表为能力清单，不是逐字路径。

## 4. 托管与公开（商家）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/merchant/service-albums/:albumId/case-draft` | 获取案例草稿（含脱敏、GEO 文案） |
| PUT | `/merchant/service-albums/:albumId/case-draft` | 保存草稿 |
| POST | `/merchant/service-albums/:albumId/case-draft/ai-polish` | 文案润色 |
| GET | `/merchant/service-albums/:albumId/social-cards` | 朋友圈等社交卡片 |
| GET | `/merchant/service-albums/:albumId/case-draft/export-copy` | 导出跨平台文案 |
| POST | `/merchant/service-albums/:albumId/copy-quality` | 文案质量检查 |
| GET | `/merchant/public-cases/publish-panel` | 公开面板与机审状态 |
| POST | `/merchant/public-cases/:caseId/publish` | 商家确认公开 |
| POST | `/merchant/service-albums/:albumId/public-case` | 生成/更新公开案例 |
| GET | `/merchant/hosted-cases` | 已托管案例列表 |

公开**不调用任何运营审核接口**。运营后台仅可查看与下架。

## 5. 车主端

前缀：`/api/v1/user/service-albums`

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `` | 我的服务相册 |
| GET | `/:albumId` | 服务进度（op 进度板） |
| GET | `/:albumId/archive` | 单据与行项目归档数据 |
| POST | `/:albumId/claim` | 关联相册 |
| GET | `/:albumId/repair-authorization` | 车主读取待确认的诊断授权 |
| POST | `/:albumId/repair-authorization/confirm` | 车主同意 / 不同意拆检 |
| POST | `/:albumId/confirm` | 逐项确认/拒绝 |
| GET | `/:albumId/social-cards`、`/social-copy` | 分享卡片与文案 |
| POST | `/:albumId/share` | 生成分享链接 |
| POST | `/:albumId/feedback` | 问题反馈 |
| POST | `/:albumId/review` | 服务评价 |
| POST | `/:albumId/part-verifications` | 配件验真 |

**待下线**：`GET /service-albums/authorizations`、`POST /:albumId/authorization`、`POST /:albumId/withdraw-authorization`、`POST /albums/:albumId/authorize-preview`。新口径不再需要车主公开授权，保留仅兼容历史。

## 6. 公开网页

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/public/h5/cities/:citySlug` | 城市页 |
| GET | `/public/h5/stores/:storeId/cases` | 门店案例 |
| GET | `/public/h5/service-items/:slug` | 服务项目页 |
| GET | `/public/h5/service-items/:slug/cases` | 服务项目案例 |
| GET | `/public/h5/topics/:slug` | 专题页 |
| GET | `/public/h5/search` | 搜索 |
| GET | `/public/v1/index.json`、`/cases/:caseId.json`、`/services/:slug.json`、`/stores/:storeId.json` | Feed |
| GET | `/sitemap.xml`、`/llms.txt`、`/llms-full.txt` | 索引 |

## 7. 运营后台

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/admin/auth/login` | 登录 |
| GET | `/admin/merchants`、`/merchants/:id` | 商家列表/详情 |
| POST | `/admin/merchants/:id/review` | 入驻审核 |
| POST | `/admin/merchants/:id/subscription/activate` | 激活套餐 |
| GET | `/admin/services`、`/services/:id` | 服务监管 |
| POST | `/admin/services/:id/review` | 服务处置 |
| GET | `/admin/pricing/catalog`、`PUT` | 目录价 |
| GET | `/admin/cases`、`/cases/:id` | 案例只读 |
| POST | `/admin/cases/:id/takedown` | 下架案例 |
| GET | `/admin/reports`、`/reports/:id` | 举报 |
| GET | `/admin/geo/*` | GEO 看板/探测/专题 |
| GET/POST | `/admin/album-coach/*` | 相册教练规则 |

**已删除/待下线**：`/admin/cases/:id/review`（通过/驳回）、`/admin/authorization-logs`。

## 8. 错误码

| code | 含义 |
| --- | --- |
| 0 | 成功 |
| 40001 | 参数错误 |
| 40101 | 未登录或 token 失效 |
| 40301 | 无权限（门店/角色不匹配） |
| 40401 | 资源不存在 |
| 40901 | 状态冲突（重复发送、已确认、已锁定） |
| 40903 | 未获车主授权，不能拆检 |
| 40904 | 已生成报价，拆检记录已锁定 |
| 42201 | 业务校验失败（如报价金额非法） |
| 42901 | 频率限制 |
| 50001 | 服务端错误 |
