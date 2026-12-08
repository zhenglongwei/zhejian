# 辙见 · 门店端小程序（M0 骨架）

## 当前状态

- 2026-12-05：M0 前端骨架已跑通微信开发者工具预览，包体约 **124.8 KB**。
- 首页采用已确认的「车间值班簿」视觉；全站共享暖纸、字阶和状态色，车辆、工单、案例、报价与交车页按各自任务采用不同构图。
- 视觉经验已沉淀为可复用 Skill：`miniapp-ledger-design`，包含真机验收、全站差异化扩展和本次遮挡修复案例。
- M0 后端纵向切片已建立：`backend/`，Express 4 + Prisma 5 + MySQL 8，覆盖维修单、检测、报价、确认、交车与案例草稿。独立数据库 `zhejian_m0` 已完成真实迁移和 seed；Prisma、10 个领域测试、11 步 JWT HTTP 主链路及小程序真实 API 页面联调均通过。
- 流程按 PRD 4.1「阶段可跳过、路径由动作决定」实现：详情页不预设路径，给「去检测 / 直接报价」两个出口；检测页有「直接报价 / 标记无异常」两个出口；没检测就报价会轻确认并记时间轴；阶段条只显示真实发生过的阶段。
- 默认使用本地 mock（`services/mock.js`）。`services/api.js` 已补齐真实接口分支；在 `app.js` 将 `env` 改为 `api` 才访问后端，不影响默认演示。
- 旧工程已整体备份到 `C:\Users\longwei\WeChatProjects\zhejian_backup_2026-12-05`，根目录不再有旧小程序、旧后端、旧后台。

## 如何打开

1. 微信开发者工具 → 导入项目。
2. 目录选择 `C:\Users\longwei\WeChatProjects\zhejian`。**根目录就是小程序项目目录。**
3. AppID 使用 `wx54cc6c18cc01b815`（旧 AppID，可沿用；换新 AppID 时改 `project.config.json`）。
4. 编译 / 预览。

`project.config.json` 的 `packOptions.ignore` 已排除 `backend/`、`case-pool/`、`admin-web/`、`brand-web/`、`docs/`、`prototype/`、`scripts/`、`node_modules/` 等非小程序目录，避免触发 2MB 主包限制。

## 已完成页面

| 页面 | 路径 | 说明 |
| --- | --- | --- |
| 工作台 | `pages/workbench/index` | 店名 + 铃铛、今日概览、待确认重点卡、今日待办、接车 |
| 车辆 / 维修单列表 | `pages/orders/index` | 底栏第二项；全部 / 待报价 / 待确认 / 进行中 / 已交车 |
| 维修单详情 | `pages/order/detail/index` | 阶段条、下一步两个出口、车主诉求、照片留证、检测发现、报价、交车、时间轴 |
| 检测 | `pages/inspect/index` | 按诉求生成清单、三态判定、拍照配文、直接报价 / 标记无异常 |
| 报价编辑 | `pages/quote/edit/index` | 多行报价、数量、单价、合计 |
| 车主确认 | `pages/confirm/index` | 当面确认 / 车主确认，确认后盖章 |
| 交车 | `pages/handover/index` | 旧件去向、车辆清洁、结算、交车说明 |
| 案例列表 | `pages/cases/index` | 草稿 / 已公开 / 全部 |
| 案例详情 | `pages/case/detail/index` | 案例段落、质量分、公开 |
| 我的 | `pages/mine/index` | 演示身份、门店信息 |

组件：`components/nav-bar`（自定义导航栏）、`custom-tab-bar`（自定义底栏）、`components/photo-add`、`components/stamp`、`components/empty-state`。

## 目录

```text
zhejian/
├── app.json / app.js / app.wxss / project.config.json / sitemap.json
├── backend/               Express + Prisma + MySQL，含迁移、seed 和测试
├── pages/                 小程序页面
├── components/            小程序组件
├── custom-tab-bar/        自定义底栏（工作台 / 车辆 / 案例 / 我的）
├── services/              api.js + mock.js
├── utils/                 request / storage / format
├── constants/             enums（阶段 / 检测状态）+ inspect（检查清单）
├── styles/                tokens.wxss + global.wxss
├── docs/                  产品 / 设计 / 技术 / 测试文档
├── prototype/             可点击原型（不进生产）
├── brand-web/             盈简官网（独立部署）
└── scripts/               构建与部署脚本
```

## M0 未完成（下一步）

- 后端纵向切片和独立数据库联调已完成；微信登录、JWT 签发/刷新接口、生产鉴权和完整权限仍待完成。
- 媒体：上传、OSS 三层（raw / masked / thumb）、EXIF 剥离。
- 脱敏：整车照 / 人物 / 精确时间检测，`clean` / `masked` / `failed` 三态。
- 案例池静态站 `case-pool/`。
- 运营后台 `admin-web/`。
- 真实登录、真实上传、真实机审。
- AI 配文：现在检测页是手写说明，AI 识别 + 批量确认（PRD 4.3.3）未接。
- 拆检授权页（事故车路径）未做，当前只有「检测 / 直接报价」。

## 公开内容口径

公开的是**门店维修经验**，不是车主资料。整车照、人物、精确时间等与车主相关的信息全部去掉，只保留故障直接相关内容。

人物范围：肩部以上人物（头部、面部、颈部）不得入镜；以人物为主体的照片（背影、全身、躯干特写）不得公开；施工中偶然带入的手、脚、工具允许，但不得出现人脸、纹身、工牌等可识别特征。
