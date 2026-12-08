> 状态：生效
> 生效：2026-11-28
> 真源：`h5/**`、`brand-web/**`、`backend/src/routes/public-h5.js`、`backend/src/services/h5-*.js`、`backend/src/constants/case-article-status.js`

# 公开网页端 PRD（H5 内容站 + 官网）

## 1. 定位与边界

公开网页端承担两件事：

1. **H5 内容站**：把门店真实的维修过程沉淀为可被搜索引擎与 AI 引用的公开案例、门店页、服务项目页、城市页与专题页。
2. **官网**：品牌介绍与入口，不承载案例数据。

明确不做：

- 门店列表页（已删除，`/store/`、`/store/index.html` 301 到首页）。
- GEO 体检页（2026-11-20 下线，能力保留为内部脚本）。
- 独立车型聚合页（车型内容由专题页承载）。
- 在线交易、支付、下单。

## 2. 页面清单

### 2.1 H5 内容站

| 页面 | 文件 | 典型 URL | 说明 |
| --- | --- | --- | --- |
| 内容站首页 | `h5/index.html` | `/` | 城市入口、案例精选、服务入口、搜索 |
| 案例列表 | `h5/case/index.html` | `/cases/` | 公开案例流 |
| 案例详情 | `h5/case/view.html` | `/cases/:caseId` | 正文、流程节点、图片、FAQ、门店卡 |
| 案例样例 | `h5/case/case_001.html`、`case_003.html` | — | 静态样例/降级 |
| 城市页 | `h5/city/index.html` | `/:city` | 城市下门店与服务 |
| 门店页 | `h5/store/view.html` | `/stores/:storeId` | 门店信息、能力、案例 |
| 门店案例 | `h5/store/cases.html` | `/stores/:storeId/cases` | 该店案例列表 |
| 服务项目页 | `h5/service/view.html` | `/services/:slug` | 服务说明、价格区间、案例 |
| 服务项目案例 | `h5/service/cases.html` | `/services/:slug/cases` | 按服务聚合案例 |
| 专题页 | `h5/topic/index.html` | `/topics/:slug` | GEO 意图专题 |
| 搜索 | `h5/search/index.html` | `/search` | 全站搜索与联想 |
| 我的/资料库 | `h5/library/index.html` | `/library` | 收藏、浏览记录、扫码登录 |
| 相册分享 | `h5/album/share.html` | `/a/:token` | 脱敏相册分享页 |
| 隐私政策 | `h5/privacy/index.html` | `/privacy` | 与小程序协议同源 |
| 用户协议 | `h5/terms/index.html` | `/terms` | 与小程序协议同源 |

### 2.2 官网

| 页面 | 文件 | 说明 |
| --- | --- | --- |
| 首页 | `brand-web/index.html` | 品牌定位、产品介绍、联系入口 |
| 品牌页 | `brand-web/zhejian.html` | 辙见产品说明 |
| 404 | `brand-web/404.html` | 统一错误页 |

## 3. 内容生产与发布链路

```
门店维修单/相册
  → 商家托管（生成案例草稿、AI 摘要与 FAQ、跨平台文案）
  → 自动脱敏（车牌/人脸/手机号/VIN/单据信息）
  → 机器检查（敏感词、绝对化用语、医疗/功效宣称、个人信息残留）
  → 商家确认公开（不经平台人工审核）
  → 公开案例 PublicCase
  → H5 页面 + sitemap + feed + llms.txt
```

内容发布**不经过运营后台人工审核**。平台只在机器检查不通过时拦截，并在事后通过举报与抽查处置。

### 3.1 状态

| 对象 | 状态 |
| --- | --- |
| Album 公开 | `private` → 机审中 → `public`；机审不通过保持 `private` |
| PublicCase 展示 | 未公开 → 已公开 `published` / 已下架 `offline`；无人工审核态 |
| 文章 | `pending` → `draft` → `ready` → `published_h5` → `published_wechat` |

说明：代码中仍存在 `pending_review`、`review_passed` 等历史审核态（`PUBLIC_CASE_STATUS`）。按本 PRD 新口径，这些状态待下线；过渡期内运营后台只做查看与下架，不做“通过/驳回”。

### 3.2 公开底线

- 仅公开已脱敏图片；接车/交车等敏感单据图默认不进入公开池。
- 公开案例必须保留门店、服务项目、价格区间（或明码金额）、施工说明与验证结果。
- 公开由商家自行决定并承担真实性责任；车主端不提供公开授权入口。
- 商家可随时取消公开；下架后公开页、sitemap、feed、llms.txt 与搜索索引同步移除。
- 未完成机器检查或商家未确认公开的内容，不得出现在 sitemap、feed、llms.txt 与搜索索引。

## 4. 页面规则

### 4.1 案例详情

- 标题：`车型 + 服务项目 + 门店/城市`，不超过 60 字。
- 首屏：封面图、标题、门店、服务项目、价格、施工时间。
- 正文结构：车主诉求 → 检测发现 → 报价与确认 → 施工过程 → 交车结果 → 常见问法。
- 图片按流程节点分组，缺图节点不占位。
- 常见问法 3–6 条，答案可被 AI 直接引用。
- 门店卡：名称、地址、电话、其他案例入口。
- 结构化数据：`AutoRepair` / `Service` / `FAQPage` / `BreadcrumbList`。

### 4.2 门店页

- 门店基本信息、能力项、服务项目、公开案例、地址与营业时间。
- 只展示已公开案例；无案例时展示服务项目与空状态。

### 4.3 服务项目页

- 服务说明、适用车型、价格区间、施工时长、该服务下的公开案例。
- 价格展示与公开案例金额口径一致。

### 4.4 城市页 / 专题页

- 城市页：城市下门店与服务入口，禁止出现「最便宜/第一」等绝对化表述。
- 专题页：围绕车主真实问法组织内容，可引用案例片段；专题状态由运营后台控制发布。

### 4.5 搜索

- 支持案例、门店、服务、专题四类结果。
- 提供联想词与空结果兜底；不展示未公开内容。

## 5. 接口

| 接口 | 用途 |
| --- | --- |
| `GET /h5/cities/:citySlug` | 城市页数据 |
| `GET /h5/stores/:storeId/cases` | 门店案例 |
| `GET /h5/service-items/:slug` | 服务项目页 |
| `GET /h5/service-items/:slug/cases` | 服务项目案例 |
| `GET /h5/topics/:slug` | 专题页 |
| `GET /h5/search/config`、`/h5/search/suggest`、`/h5/search` | 搜索配置、联想、结果 |
| `GET /h5/case-shelf` | 案例货架状态 |
| `GET /h5/miniprogram-code?entry=` | 小程序码 |
| `GET /v1/index.json` | 内容索引 feed |
| `GET /v1/cases/:caseId.json` | 单案例 feed |
| `GET /v1/services/:slug.json` | 服务 feed |
| `GET /v1/stores/:storeId.json` | 门店 feed |
| `GET /sitemap.xml`、`/sitemap-:type.xml` | 站点地图 |
| `GET /robots.txt` | 爬虫规则 |
| `GET /llms.txt`、`/llms-full.txt` | AI 可读索引 |
| `GET /feeds/topics.xml` | 专题 feed |

## 6. SEO / GEO 要求

- 每个公开页必须有唯一 `title`、`description`、`canonical`。
- 预发环境统一 `X-Robots-Tag: noindex, nofollow`。
- 已下线/无内容页面返回 404 或 301，不进入 sitemap。
- 结构化数据与页面正文一致，不得只写在 JSON-LD 里。
- `llms.txt` 只列已发布内容，按案例/服务/专题分组。
- 爬虫访问时去脚本，保留可读正文。

## 7. 埋点与指标

- 页面：PV/UV、来源（搜索/直接/分享/小程序码）。
- 内容：案例阅读完成率、门店卡点击、电话点击、小程序码扫码。
- GEO：AI 引用观测（`GeoPromptProbeResult`）、citation gap、专题健康度。

## 8. 验收要点

1. 未完成机审或商家未确认公开的案例，不出现在任何公开页面、sitemap、feed、llms.txt。
2. 商家取消公开后，案例从公开页与索引中同步移除。
3. 案例详情结构化数据通过校验，FAQ 与正文一致。
4. 预发环境所有页面 `noindex`。
5. 已删除的门店列表页与体检页无残留入口。
6. 分享页只能看到脱敏内容。
