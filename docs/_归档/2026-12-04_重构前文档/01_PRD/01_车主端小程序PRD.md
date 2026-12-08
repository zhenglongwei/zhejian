> 状态：生效
> 生效：2026-11-28
> 真源：`app.json`、`pages/**`、`services/**`、`backend/src/routes/`、`constants/repair-order.js`

# 车主端小程序 PRD

## 1. 定位与边界

车主端是**维修记录查看 + 逐项确认 + 授权/反馈**工具，不是交易平台。

- 承载：门店为车主创建的服务进度、行项目与报价确认、单据查看、分享、咨询、举报、车辆与账户设置。
- 不承载：下单、支付、订单履约、评价奖励、佣金收益。`app.json` 中仍注册的 `pages/order*`、`pages/review/*`、`pages/reward/*`、`pages/mine/earnings` 属于 V1 遗留页面，保留仅为深链兼容，不作为本 PRD 的新增范围。
- 公域内容（案例/门店/服务/专题）主入口是 H5 内容站；小程序内 `pages/case`、`pages/store`、`pages/service`、`pages/geo` 保留承接深链与微信内跳转。

## 2. 角色与首次进入

| 页面 | 路由 | 说明 |
| --- | --- | --- |
| 身份选择 | `pages/role/index` | 「你是？」商家 / 车主；车主进入「我的辙印」 |
| 隐私保护 | `pages/privacy-authorize/index` | 微信隐私授权弹窗，`__usePrivacyCheck__` 开启 |
| 扫码登录确认 | `pages/web-login/index` | H5 内容站扫码唤起小程序确认登录 |

进入车主端后，未绑定手机号时在「我的」顶部提示「绑定手机号后可查看门店为你创建的服务相册」。

## 3. 信息架构

| 一级 | 页面 | 路由 | 作用 |
| --- | --- | --- | --- |
| 我的 | 我的辙印 | `pages/mine/index` | 服务相册卡片、入口集合、车辆里程 |
| 我的 | 服务相册列表 | `pages/album/list/index` | 按状态 tab 查看全部相册 |
| 我的 | 车辆 | `pages/mine/vehicle/index`、`detail`、`edit` | 车辆档案与车辆下的相册 |
| 我的 | 收藏 | `pages/mine/favorite/index` | 收藏的公开内容 |
| 我的 | 消息 | `pages/mine/message/index` | 站内信 |
| 我的 | 设置 | `pages/mine/settings/index` | 资料、手机号、协议、关于、注销 |
| 服务进度 | 服务进度详情 | `pages/album/detail/index` | 本次维修唯一主页面 |
| 关联 | 关联服务相册 | `pages/album/claim/index` | 手机号/车牌匹配门店相册 |
| 查询 | 查询相册 | `pages/search/index/index`、`result` | 输入手机号后四位等查询 |
| 单据 | 配件确认 / 验真 | `pages/album/confirm/index`、`pages/album/part-verify/index` | 配件告知确认与验真反馈 |
| 说明 | 公开案例与隐私说明 | `pages/benefit-sharing/index` | 公开范围与脱敏说明（只读） |
| 分享 | 分享 / 车主分享 / 复制图文 | `pages/album/owner-share/index`、`pages/album/share/index`、`pages/album/article-copy/index` | 分享脱敏相册、复制短图文 |
| 反馈 | 评价与反馈 / 问题反馈 | `pages/album/engage/index`、`pages/album/feedback/index` | 服务评价、问题反馈 |
| 咨询 | 咨询预约 / 我的咨询 / 详情 | `pages/consult/submit`、`pages/consult/index`、`pages/consult/detail` | 线索提交与进度 |
| 举报 | 举报虚假信息 | `pages/report/submit/index`、`result` | 对公开内容举报 |
| 浏览 | 案例/门店/服务/专题 | `pages/case/*`、`pages/store/*`、`pages/service/*`、`pages/geo/detail` | 承接 H5 深链 |
| 脱敏 | 脱敏预览 / 手工打码 | `pages/desensitize/preview`、`mask` | 车主自查与手工遮挡 |

## 4. 核心流程

### 4.1 门店建档 → 车主看到进度

1. 商家在工作台新建维修单，录入车牌、车型、VIN、手机号与接车信息。
2. 车主用同一手机号进入小程序，「我的」自动出现该相册卡片；未匹配时用「关联服务相册」或「查询相册」。
3. 点击卡片进入「服务进度」。

### 4.2 服务进度页结构

页面为单页进度板（`showOwnerFlow` 为真时）：

1. 顶部：返回、车牌。
2. 车辆区：状态 pill、车辆名称、规格、里程/顾问等 meta。
3. 单据横滑：接车、检测、报价、施工、交车等单据卡；未送达的单据显示锁定态。
4. `01 维修项目`：行项目标题 + 状态 + 摘要。
5. `本单说明`：AI 生成的摘要与常见问法（`archiveCopy.summary` / `faq`）。
6. `进度`：按时间线排列的已送达单据，显示序号、标题、状态、摘要。
7. 底部：
   - `电话联系门店`（有门店电话时）
   - `不同意` / `确认`（存在 `ownerBoard.pendingId` 时）
   - `去评价` / `查看评价`（服务结束后）

### 4.3 逐项确认

- 商家发出报价后，车主在服务进度页看到待确认单据。
- 点「确认」→ 调用车主确认接口，记录确认渠道与时间，门店侧行项目进入待施工。
- 点「不同意」→ 填写原因，门店侧行项目进入已拒绝/待沟通。
- 车主只读查看其他单据，不可编辑门店录入的信息。

### 4.4 公开与托管（车主无需授权）

- 案例托管与公开是**商家权利**，车主端不提供公开授权/撤回入口。
- 默认不公开：`Album.authorizationTier = private`，`publicCaseStatus = private`。
- 商家完成脱敏与机器检查后自行确认公开；车主只读查看「本单说明」，不参与公开决策。
- 公开内容只使用脱敏图；接车/交车等敏感单据默认不进公开池（`STAGE_IMAGE_POLICY` 中 `always_private`）。
- 车主对公开内容有异议时，走「问题反馈 / 举报」，不通过授权流程处理。

### 4.5 分享

- 分享相册：生成带 token 的分享页 `pages/album/share`，未授权用户只能看脱敏内容。
- 车主分享：`owner-share` 生成车主视角分享卡片。
- 复制图文：`article-copy` 输出短图文，用于朋友圈/小红书/抖音。

### 4.6 咨询与举报

- 咨询预约：选择门店/服务，填写手机号与诉求，生成 `ConsultLead`，可在「我的咨询」看状态。
- 举报：对公开案例/门店页提交虚假信息举报，生成 `ContentReport`，运营后台处理。

### 4.7 账户与合规

- 协议：`pages/mine/settings/document` 展示隐私政策、用户协议。
- 更换手机号、注销账号：注销前校验无进行中相册与未结事项。
- 隐私授权：首次使用相机、相册、位置、手机号时按微信隐私协议弹窗授权。

## 5. 状态与展示口径

| 对象 | 状态 | 车主侧展示 |
| --- | --- | --- |
| 行项目 | open / quoted / approved / working / rework / done / deferred / rejected | 处理中 / 待确认 / 待施工 / 施工中 / 返工中 / 已完成 / 已暂缓 / 已拒绝 |
| 报价 | draft / issued / confirmed / cancelled | 草稿不展示；待确认 / 已确认 / 已作废 |
| 交车报告 | draft / generated / delivered / confirmed | 未生成不展示；待确认 / 已发出 / 已确认 |
| 相册公开 | private / pending / public / rejected | 车主端不展示公开决策，只在说明页解释公开范围 |

## 6. 权限、隐私与数据

- 仅手机号匹配的车主可看完整进度；分享链接只能看脱敏公开部分。
- 车主可见：车辆信息、单据、行项目与金额、施工留证、交车报告。
- 车主不可见：门店内部备注、成本、其他车主信息、未脱敏原图。
- 公开内容禁止出现：车牌、人脸、手机号、VIN、住址、单据上的个人信息。
- 埋点：进入进度、确认/拒绝、分享、咨询提交、举报提交。

## 7. 验收要点

1. 新手机号首次进入 → 绑定后能看到门店已建相册。
2. 商家发出报价 → 车主端出现待确认，确认/拒绝后门店状态同步。
3. 商家取消公开 → 公开页与索引同步移除，车主端不再展示公开内容。
4. 分享链接在未登录微信中只能看到脱敏内容。
5. 注销账号在有进行中相册时被拦截并给出原因。
6. 遗留订单/评价/奖励页面不出现在任何主入口。

## 8. 已知缺口

- `pages/order*`、`pages/review/*`、`pages/reward/*`、`pages/mine/earnings` 仍注册但无主入口，建议后续统一下线并清理 `app.json`。
- 车主端评价目前走 `album/engage`，与遗留 `pages/review/*` 两套并存，需要收口为一套。
- `pages/album/authorize` 与授权记录在新口径下不再需要，待下线；过渡期只读展示历史记录，不再新增授权。
