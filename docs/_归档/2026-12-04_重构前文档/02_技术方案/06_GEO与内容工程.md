> 状态：生效
> 生效：2026-11-28
> 真源：`backend/src/routes/public-h5.js`、`backend/src/services/geo-*.js`、`h5/**`、`admin-web/src/views/geo*`

# GEO 与内容工程

## 1. 目标

让门店真实维修案例成为搜索引擎与大模型可检索、可引用、可验证的信源。内容真实性优先于产量。

## 2. 公开页面体系

| 页面 | 作用 | 内容来源 |
| --- | --- | --- |
| 案例详情 | 单次维修的完整证据链 | `PublicCase` |
| 门店页 | 门店能力与案例集合 | `Store` + `PublicCase` |
| 服务项目页 | 服务说明、价格区间、案例 | `MerchantServicePlan` + `PublicCase` |
| 城市页 | 城市下门店与服务 | `Store` + `GeoPage` |
| 专题页 | 围绕车主问法的聚合内容 | `GeoPage` |
| 搜索 | 案例/门店/服务/专题 | 公开索引 |

已下线：GEO 体检页、独立车型聚合页。车型内容由专题页与车型种子承载。

## 3. 结构化数据

- `AutoRepair` / `Service` / `FAQPage` / `BreadcrumbList`。
- JSON-LD 必须与页面正文一致，禁止只写结构化数据。
- 案例价格、服务项目、门店地址、营业时间取自数据库，不手写。
- 预发环境 `noindex`。

## 4. 摘要与 FAQ

- 案例摘要：车型 + 服务项目 + 关键施工事实 + 结果，2–4 句。
- FAQ：3–6 条，来自车主真实问法；答案必须能在正文找到依据。
- 禁止编造故障原因、配件品牌、质保承诺。
- FAQ 与摘要随案例更新；文章重新生成不覆盖商家手改内容。

## 5. 索引与 Feed

| 产物 | 规则 |
| --- | --- |
| `sitemap.xml` | 只含已公开且机审通过的页面 |
| `sitemap-:type.xml` | 按案例/门店/服务/专题拆分 |
| `robots.txt` | 预发全站 disallow；生产放开公开页 |
| `llms.txt` | 分组列出已发布内容，附摘要链接 |
| `llms-full.txt` | 全文索引，限制大小 |
| `/v1/*.json` | 结构化 feed，供外部抓取 |
| `/feeds/topics.xml` | 专题 feed |

下架/取消公开必须同步清理以上产物。

## 6. 观测与治理

| 能力 | 数据表/页面 | 说明 |
| --- | --- | --- |
| 提示词探测 | `GeoPromptProbe`、`GeoPromptProbeResult` | 跑批记录模型答案与引用 |
| 收录检查 | `GeoCheckTarget`、`GeoCheckRun`、`GeoCheckAnswer`、`GeoCheckScore` | 页面是否被引用/收录 |
| 爬虫明细 | `CrawlerUrlDaily` | 搜索引擎与 AI 爬虫抓取 |
| Citation Gap | 后台 `/geo/citation-gaps` | 未被引用的内容缺口与选题 |
| 专题健康度 | 后台 `/geo/topic-health` | 覆盖、完整度、内链 |
| 品牌搜索 | `BrandSearchDaily` | 品牌词趋势 |

## 7. 专题规则

- 每个专题必须有明确目标问法、关联服务/城市、可用案例。
- 无案例支撑的专题不得发布。
- 发布前检查：标题/描述唯一、canonical、内链、脱敏、机审。
- 运营可发布/下架/删除；不审核案例本身。

## 8. 指标

- 收录：sitemap 提交数、索引页数、抓取成功率。
- 引用：AI 答案引用次数、引用页面分布、citation gap 数量。
- 内容：案例阅读完成率、门店卡点击、电话点击、小程序码扫码。
- 质量：机审拦截率、举报率、下架率。
