# 辙见门店端 API（M0 纵向切片）

基于 Express 4 + Prisma 5 + MySQL 8。当前实现支撑小程序已有页面与 `services/api.js`，不是完整 46 表版本。

## 已实现

- 门店、员工、车辆与维修单数据模型；所有业务查询按 `storeId` 隔离。
- 接车单创建、读取、列表、今日待办、接车信息及接车照片一起保存，正式报价后锁定。
- 检测状态 `none / doing / done / normal / skipped`；完整保存检查项三态；检测照片与接车照片分区管理。
- 照片说明确认状态；普通报价行可以不关联照片，一旦关联则必须是同单且已确认说明的照片。
- 普通预检免费且可快速完成；油量/电量、随车物品、检查分组及“报价/观察”处置随预检保存，接车照片与预检照片分区管理。
- 深度诊断/拆检费独立事前授权，报价金额和费用条款必须与授权一致；维修项目自由填写或使用 AI 候选建议。
- 主报价与多次增项独立版本；主报价确认后锁定，增项可分别确认或拒绝，未确认不计入结算。
- 简单预约登记、取消、到店幂等转预检工单；员工列表与派工、开工、完工、质检、返工。
- 简版维修结算和仅诊断/拆检结算，记录减免、应收实收、支付方式与差异原因；无费用放弃可结束，诊断未修可复原提车后归档。
- 车主当面确认报价/增项、交车核验、交车记录、案例草稿和全程操作留痕；维修单须质检通过且结清，诊断未修不生成案例。
- 案例公开闸门：`privacyPassed = false` 时后端拒绝公开，不用前端演示代替机审。
- Mock / JWT 两种鉴权模式；生产环境禁止 Mock 鉴权。
- 统一响应、`request_id`、错误格式、Helmet 与 CORS 基础配置。

## 目录

```text
backend/
├── prisma/
│   ├── schema.prisma
│   ├── seed.js
│   └── migrations/20261206120000_unified_quote_intake_photos/migration.sql
├── src/
│   ├── domain/       # 阶段推导、校验、前端视图，纯逻辑优先
│   ├── middleware/   # 鉴权、请求 ID、错误处理
│   ├── routes/       # 参数解析与 HTTP 状态
│   ├── services/     # 数据库写入、事务与操作留痕
│   ├── app.js
│   ├── config.js
│   └── index.js
└── tests/            # Node 内置测试，不依赖真实数据库
```

## 本机启动

1. 创建 MySQL 数据库和独立账号（以下名称与密码均为示例）：

```sql
CREATE DATABASE zhejian_m0 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'zhejian'@'localhost' IDENTIFIED BY '请替换为独立强密码';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP ON zhejian_m0.* TO 'zhejian'@'localhost';
FLUSH PRIVILEGES;
```

2. 编辑 `backend/.env`，填入真实 `DATABASE_URL`。不要提交 `.env`。

```env
DATABASE_URL=mysql://zhejian:请替换为独立强密码@127.0.0.1:3306/zhejian_m0
AUTH_MODE=mock
MOCK_STORE_ID=s_001
MOCK_EMPLOYEE_ID=u_001
```

3. 安装、迁移和写入演示数据：

```powershell
npm install
npm run db:deploy
npm run db:seed
npm run dev
```

健康检查：

```text
GET http://127.0.0.1:3000/api/v1/health
```

已在独立数据库 `zhejian_m0` 完成真实迁移和 seed，并通过 JWT 鉴权的 11 步 HTTP 主链路测试与小程序页面联调。原有 `zhejian` 业务库未修改。

## 小程序接入

根目录 `app.js` 默认仍为：

```js
env: 'mock'
```

本地接口联调时改为：

```js
env: 'api',
authMode: 'mock',
apiBase: 'http://127.0.0.1:3000/api/v1'
```

`utils/request.js` 会自动解包 `{ code, message, data, request_id }`。Mock 鉴权模式下自动带当前演示门店与员工请求头；JWT 模式下读取 `zj:token`。

- 开发者工具可使用本机地址，并按本地开发配置处理非 HTTPS 请求。
- 真机不能使用电脑的 `127.0.0.1`；应改用电脑局域网地址做受控联调，生产必须使用已配置且 HTTPS 校验通过的合法域名。
- 在真实上传完成前，不要切到 API 模式验收拍照链路：当前页面中的临时图片路径不是持久媒体 URL。

## 接口

统一前缀：`/api/v1/merchant`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/orders?filter=all` | 维修单列表；支持 `quote / confirm / progress / done` |
| GET | `/orders/todo` | 今日待办 |
| POST | `/orders` | 新建空白接车单 |
| GET | `/orders/:id` | 维修单详情 |
| PATCH | `/orders/:id/intake` | 保存接车信息 |
| PATCH | `/orders/:id/inspection` | 保存检测状态、检查项三态、照片与说明 |
| GET | `/orders/:id/quote/draft` | 报价草稿：AI 起草的项目、建议、依据与本店历史价格区间；逐项确认后才进入报价单 |
| POST | `/orders/:id/quote/draft` | 生成或复用报价草稿；AI 不可用时手工流程不受影响 |
| POST | `/orders/:id/quote/draft/judgments/:judgmentId/decide` | 逐项确认、否决或改判报价草稿 |
| GET | `/orders/:id/alerts` | 主动预警（只读）：按已保存的单据给出漏项、无依据、缺证、历史冲突、价格异常、政策缺失、里程异常 |
| POST | `/orders/:id/alerts/scan` | 主动扫描并留痕：可带页面正在编辑的报价行与交车里程；AI 不可用时退化为本地比对 |
| GET | `/orders/:id/work-assist` | 施工留证 AI 辅助（只读）：按已保存的单据给出留证缺口与历史判断 |
| POST | `/orders/:id/work-assist/scan` | 主动扫描留证缺口并留痕：可带页面尚未保存的照片与旧件去向 |
| POST | `/orders/:id/work-assist/notes` | 施工说明默认起草；不传 `quoteLineId` 时为本单全部可施工项目起草，AI 不可用时静默降级 |
| POST | `/orders/:id/work-assist/photos` | 照片自动归属：识别画面内容，匹配已有项目时直接归入对应项目的待保存分组；范围外提示可能是识别有误或超出施工范围并给出建议新增项目；未启用视觉服务时不发送图片，由店员手工归入或新建项目 |
| POST | `/orders/:id/work-assist/judgments/:judgmentId/decide` | 确认、否决或改判施工留证的 AI 判断 |
| POST | `/orders/:id/quote` | 发出报价；已发报价重新编辑时新增版本；可带 `pendingPhotos` 关联施工页新建项目的待报价照片 |
| POST | `/orders/:id/confirm` | 车主当面确认报价 |
| POST | `/orders/:id/handover` | 交车并生成案例草稿 |
| GET | `/cases?filter=all` | 案例列表；支持 `draft / published` |
| GET | `/cases/:id` | 案例详情 |
| POST | `/cases/:id/publish` | 公开案例；未通过脱敏机审返回 409 |

成功响应：

```json
{ "code": 0, "message": "success", "data": {}, "request_id": "req_..." }
```

## 关键规则

- 不接受客户端直接写 `stage`；后端根据检测、报价、竣工时间和交车记录推导。
- 报价不再要求先检测；新操作不主动写入 `skipped`，旧状态仅作历史兼容。
- 报价金额只接受「分」单位的正整数；普通维修行可不关联照片，选作依据的照片必须属于同单且说明已确认。
- 检测费为可选收费行；启用时固定首行、数量 1、金额大于 0，并至少保存一项收取约定。
- 车主确认后报价不可直接修改；重新发报价保留历史版本。
- 当前报价确认后才允许交车；重复交车返回状态冲突。
- 交车生成的是案例草稿，不是公开案例，更不默认通过隐私机审。
- 跨门店读取与操作统一按不存在处理。

## 验证

```powershell
npm run prisma:validate
npm test

# 先启动 npm run dev，再运行真实 HTTP 集成测试：
npm run test:http
```

当前 29 个单元测试全部通过，覆盖阶段推导、筛选、检测费约定、可选报价依据、金额、交车前置条件、前端视图和案例隐私闸门。真实 HTTP 集成测试 16 组全部通过，覆盖接车照片同存、检测照片隔离、报价及证据锁定、确认、交车、公开拦截、跨门店隔离和未检测报价。

## 尚未实现

- 微信登录、手机号授权、JWT 签发/刷新和完整角色权限。
- 真实上传、STS/OSS、EXIF 剥离、人物/整车照打码与机审任务。
- AI 配文、检查项生成接口、漏项检查、报价风险提示。
- 拆检授权、施工项目级状态、增项、回访、质保和结算明细。
- 列表游标分页、统一幂等键、Webhook、部署脚本与生产迁移演练。

这些边界不能用 Mock 成功代替真实能力。
