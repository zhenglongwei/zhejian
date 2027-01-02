# 辙见案例文案（极简版）

只做两件事：一是把门店的聊天记录/资料变成维修案例文案并发布，二是管理客户车辆、历次工单和保养/保险到期提醒。

## 页面

- 底部三个标签：**首页**（`pages/home/index`）、**案例**（`pages/index/index`）与 **我的**（`pages/mine/index`）。
- `pages/home/index`：默认落地页 / 工作台。深绿品牌区先说明“把修车过程变成 AI 愿意引用的案例”和「微信聊天 → 自动整理 → 案例 + 工单」流程；有未完成结果时顶部出现「继续上次处理」；主卡片「写一篇案例」进入案例 Tab，右侧「先看示例」打开 `pages/sample/index` 静态示例案例；下方「门店经营」两张卡分别显示客户台数/30 天内到期提醒数与 AI 可见度本周状态，点击进入客户管理或数据看板。未绑定用户也可先看首页与示例，点写案例/经营卡再进入绑定页；已绑定用户从首页点写案例直接切到案例 Tab。AI 可见度卡片用 `GET /merchant/ai-visibility?autoStart=0` 只读预览，避免打开首页自动发起本周监测。
- `pages/index/index`：案例页（底部「案例」Tab）。顶部为门店名与额度胶囊；下方为「写案例 / 历史案例」分段切换（吸顶），历史案例列表展示标题、车型/服务、发布日期与「复制链接」入口。写案例最上方合并「微信聊天」区：粘贴文字或读取剪贴板、小程序内录音转文字，点「识别并填入」由 AI 整理聊天文字，直接填入下方车型/里程/故障/检测/施工/结果/费用/质保字段，并可自动建工单；聊天截图（最多 9 张，单独作为 `images.chat` 档案分组）负责补充案例档案照片，生成文案时与原有照片组一起作为参考。工作台入口在首页与「我的」页。
  - 车辆信息：车架号（手填或拍照识别，17 位 VIN 自动解析带出车型、发动机型号、排量、变速箱等配置，并在车型下方展示）、车型（自动带出后可手改）、里程（手填或拍照读取）。
  - 必填信息项各一个卡片，卡片右上角有「手填 / 传照片」切换，二者选一，不要求同时填写和上传；只提交当前选中方式的内容：
    - 故障现象：手填，或传接车单/报价单/手写稿等照片（最多 4 张，`intake`）。
    - 检测过程：手填，或传检测照片（最多 9 张，`inspection`）。
    - 施工方案与结果：手填施工方案、维修结果两段，或传施工照片（新旧配件/过程图，最多 9 张，`work`）。
    - 价格费用：手填，或传报价单/费用草稿（最多 4 张，`quote`）。
  - 选填「质保」：手填质保说明，或传质保凭证/质保说明照片（最多 4 张，`warranty`）。
  - 常见问答不再由门店填写：由 AI 根据案例事实和门店特色自动生成 2–3 条问答，答案体现店铺品格或特色（如只用原厂件、能修不换、按车主需求推荐最具性价比方案）；门店特色在企业信息页填写（存入门店 `intro`）。
  - 五类照片合计最多 18 张，每次最多选 9 张，上传 3 张并发。
  - 生成文案、文章 GEO 诊断（仅针对文章内容）、缺项补录、复制全文、下载 Word、发布到案例站、复制案例链接。
- `pages/chat-import/index`（旧独立聊天识别页，已从 `app.json` 移除，功能合并进 `pages/index/index`）：保留用于历史参考，不再有入口。
- `pages/sample/index`：静态案例示例页（丰田雷凌底盘异响检修），展示公开案例的完整结构：客户需求、处理思路、检测/报价/施工过程、修后结果、费用与质保、常见问题；底部固定「用微信聊天写一篇案例」按钮，未绑定先进入绑定页、绑定后直接切到案例 Tab。无需登录即可查看。
- `pages/mine/index`：我的页。门店名卡片 +「数据看板 / 客户管理 / 企业信息」三个入口。
- `pages/customers/index`：客户管理，按车展示（按最近更新倒序）：车牌、车型、车主/电话、进店次数与最近进店、保养/保险到期；支持按车牌/车主/手机号搜索。顶部「扫行驶证」用 `wx.chooseMedia` + `/merchant/vehicle/ocr`（type=plate）识别车牌/VIN/车主，再调 `POST /merchant/mvp/customers/scan`：已有车直接带出档案，没有则建档，随后进入车辆档案。
- `pages/customer-detail/index`：车辆档案页：车主与进店/里程摘要；保养到期、保险到期、年检到期、质保到期四行，可设置/修改到期日并多选提前 3/5/7/15/30 天提醒（复用 `/merchant/reminders` 与 PATCH）；下方为历次工单（需求、施工项、里程、金额、进行中/已交车）。提醒仍走现有员工每日微信订阅消息汇总（不是直接发给车主）。
- `pages/dashboard/index`：独立的数据看板页，从「我的 → 数据看板」进入。AI 可见度已接入真实监测：AI 根据门店特色生成默认 10 个监测问题（上限 20 个），店主可编辑/增删/标记特色后确认再跑首轮；采样覆盖通义千问、DeepSeek、Kimi、豆包四个平台（豆包走方舟 Responses API 的 web_search 联网搜索），展示提及率、特色问题提及率、被引用次数、各平台表现、每条问题的平台回答摘要与可见度变化趋势。收费开启时 AI 可见度为付费功能（100 元/月），未开通展示开通入口；每个自然周（北京时间周一 00:00 起）最多监测 1 轮，已开通或全站免费且本周未监测时打开看板自动启动一轮，失败轮次不占周配额可手动重试。案例浏览与点击区块因暂无真实数据已隐藏；GEO 改进建议暂为占位骨架。
- `pages/subscribe/index`：服务开通页。收费关闭（当前默认）时全站全部免费：首页额度胶囊显示「全部免费」，订阅页只展示案例文案「不限次数生成」与 AI 可见度免费卡，不显示价格、支付按钮或“在线支付暂未开通”，案例生成不消耗体验/月额度，AI 可见度免开通但仍保留每周最多 1 轮的成本护栏。收费开启时恢复原套餐：案例文案 3 次免费体验后 10 元/月 20 个、20 元/月 50 个（历史案例不删），AI 可见度 100 元/月；在线收费通道按优先级自动选择微信小程序虚拟支付 2.0 → 微信支付 APIv3 JSAPI → 预发/本地 `MVP_PAY_MOCK=true` 模拟支付。
- `pages/bind/index`：未登录/未绑定门店时的最小入口，支持创建门店或员工绑定。
- `pages/company/index`：完整门店资料页（沿用原主小程序门店资料体系，排除平台营业执照认证），从「我的 → 企业信息」进入；发布前企业信息不完整时也会引导进入填写。包含：基础信息（名称、联系人、电话、城市、门店简介与特色、开票说明、官方主页链接）、地址与地图选点（`wx.chooseLocation`）、营业时间（星期 + 起止时间 + 说明）、五类门店实景照片（门头 3 / 接待区 9 / 车间 9 / 工位 9 / 设备 9）、服务与设备能力（擅长服务、擅长品牌/车型、设备与专项能力、配件选择原则）、技师团队（最多 12 位，头像 + 姓名 + 从业年限）、维修与新能源资质（类型/编号/图片、新能源能力/编号/图片/有效期、其他证书）、公开设置（公开门店与案例、公开维修/新能源资质）以及公开效果预览与资料完整度/推荐力体检。不包含平台认证与「公开营业执照主体信息」开关。门店特色写入 `store.intro`，并与其他门店资料一起用于 AI 生成常见问答及公开案例站门店档案。

## 打开方式

用微信开发者工具直接打开 `mvp-miniprogram` 目录（appid 与原项目一致：`wx54cc6c18cc01b815`）。环境开关在 `config/env.js`：预发联调用 `staging`（`https://staging.zhejian.simplewin.cn/m0-api/api/v1`），线上发布用 `production`（`https://zhejian.simplewin.cn/api/v1`）；截至 2027-01-02 已同步生产并切到 `production`。未明确要求时不要执行 cli upload 上传体验版。

## 依赖接口（预发）

- `POST /merchant/uploads/images`：复用现有通用图片上传。
- `POST /merchant/vehicle/ocr`：VIN 照片识别（`type=vin`）、里程表照片识别（`type=odometer`，`fields=mileage`），仅用于自动回填输入框，照片本身不进入生成请求。
- `POST /merchant/vehicle/vin-decode`：VIN 解析带出品牌、车系、年款等车型信息。
- `POST /merchant/mvp/generate`：请求体为 `{ vin, vehicle, vehicleDetails, mileage, images: { intake, inspection, work, quote, warranty }, answers }`；`vehicleDetails` 携带 VIN 解析出的品牌、车系、年款、发动机型号、排量、变速箱、底盘代号、能源类型；`answers` 存放门店以手填方式填写的故障现象、检测过程、施工方案、维修结果、费用、质保（前端只提交当前为「手填」模式的字段和当前为「传照片」模式的图片分组）。`promptVersion: mvp-case-v7`。后端按信息项标注图片，但图片分类仅表示上传位置，任一图片中的可见事实可用于其他字段：报价单/费用资料不仅识别费用，也可识别故障现象和维修方案；门店未手填故障现象时，模型可根据报价单、接车单或施工照片中的维修项目/配件名称概括本车问题（不编造车主原话或具体症状）；质保资料照片用于识别质保范围与期限。生成案例文案、缺项诊断和文章 GEO 诊断；车型文字中已有排量/手动自动也会自动识别并并入 `vehicle`；门店填写的文字会作为模型依据，模型漏写时后端用原文兜底。`promptVersion: mvp-case-v8`，门店资料会注入提示词：名称、所在城市、营业时间、简介特色、擅长服务、擅长品牌/车型、设备与专项能力、配件选择原则、维修/新能源资质与证书、技师团队、开票说明（仅引用真实填写内容）。费用说明为必填项。检测照片会额外做一次聚焦识图提取可见发现（部位、读数、现象），再由后端用本地标准规则表按品牌 + 部位匹配厂家标准 / 国家标准 / 行业标准 / 经验判定，命中时把「检测依据」写入检测过程并随 `standards` 返回；未命中或照片看不出异常不编造标准，`待核` 规则保留待核标注。GEO 共 10 项：车型年款、车辆配置（发动机型号/排量/变速箱至少一项）、故障现象、检测依据、施工方案、结果验证、费用信息、质保信息、常见问答、标题检索词。常见问答由 AI 自动生成 2–3 条，结合门店简介特色、配件选择原则、服务/设备/技师/资质等真实资料体现店铺品格；门店未填写具体承诺时不得编造「全部原厂件」等说法。缺项诊断不再包含常见问答。
- `POST /merchant/mvp/docx`：返回 base64 Word 文件，小程序写入本地后调用 `wx.openDocument` 打开/转发。
- `POST /merchant/mvp/publish`：生成新版公开案例并发布到案例站；发布前校验企业信息（企业名称、企业地址、联系人、联系电话）完整，不校验资质认证；缺失时返回 `409 ENTERPRISE_INFO_REQUIRED` 及缺失字段。
- `GET /merchant/mvp/cases`：返回本店已发布的极简案例列表与汇总统计 `{ items, total, stats: { published, views, clicks } }`；每条含 `id/title/vehicle/serviceName/publishedAt/viewCount/clickCount/url`。浏览数在公开案例详情页每次渲染时累加（`PublicCase.viewCount`），点击数为公开案例页电话/微信/地图联系动作点击次数（`PublicCase.clickCount`），门店页联系动作不归属具体案例。
- `GET /merchant/mvp/billing`：读取门店计费状态 `{ case, visibility, plans, payChannel, payable, freeMode, billingEnabled, orders }`。全站免费时 `freeMode=true`、`billingEnabled=false`、`plans=[]`、`payChannel=''`、`payable=false`，`case.state='free'`、`case.quotaText='全部免费'`，`visibility.active=true` 且按自然周返回 `remaining` 与 `免费 · 本周可监测/已监测`。收费开启时返回原套餐字段：案例 `trialUsed/trialLimit=3/remaining/monthlyUsed/monthlyLimit/resetAt`，可见度 `active/weeklyUsed/weeklyLimit=1/remaining/paidThrough`。`POST /merchant/mvp/generate` 前收费模式校验案例额度、免费模式直接放行且不写入 `MvpCaseGeneration`；AI 可见度免费模式跳过付费校验但仍限制每周 1 轮（超限 `429 MVP_VISIBILITY_WEEKLY_LIMIT`）。
- `POST/GET /merchant/mvp/chat-import/*`：`images` 上传聊天截图（字段名 `image`，method=mvp_chat）；`transcribe` 上传录音（字段名 `audio`，MP3/M4A/AAC/WAV，≤10MB，返回 `{ text }`）；`analyze` 接收 `{ text, images }`（页面文案区只传聊天文字，返回提取后的 `fields`；接口仍兼容带图）；`apply` 接收 `{ fields }`，建立/复用车辆与维修工单并返回 `{ orderId, vehicleId, plate, prefill, reminders }`。案例生成 `POST /merchant/mvp/generate` 的 `images` 新增 `chat` 分组（最多 9 张聊天截图，与其它分组合计最多 18 张）。
- `GET /merchant/mvp/customers?q=`、`GET /merchant/mvp/customers/:vehicleId`、`POST /merchant/mvp/customers/scan`：客户管理列表/车辆档案/扫行驶证建档（scan 接收 `{ plate, vin?, ownerName?, ownerPhone? }`，返回 `{ vehicleId, existed }`）。到期提醒读写复用现有 `POST /merchant/reminders` 与 `PATCH /merchant/reminders/:id`。
- `GET/PUT /api/v1/ops/mvp-billing`：运营后台收费总开关（需运营 token）。`GET` 返回 `{ billingEnabled, freeMode, updatedAt, updatedByName }`；`PUT` 请求体 `{ enabled: boolean, operator? }`，立即生效并记录操作人（空则记「运营」），非布尔返回 `400 INVALID_BILLING_SWITCH`。关闭收费后 `POST /merchant/mvp/orders`（及模拟支付）返回 `403 MVP_BILLING_DISABLED`；已支付订单回调仍可正常开通。数据库无记录或无该表时默认关闭收费（全部免费）。
- `POST /merchant/mvp/orders`：创建充值/续费订单，请求体 `{ planKey: 'case20' | 'case50' | 'visibility', code? }`。`payChannel=jsapi`（优先复用已验证的 `WXPAY_*` 商户配置）时需传 `wx.login()` 的 `code`，后端用 `jscode2session` 换 openid 后调微信支付 APIv3 JSAPI 下单，返回 `wx.requestPayment` 所需 `appId/timeStamp/nonceStr/package/signType/paySign`；`payChannel=virtual` 时用 `session_key` 计算 `signData/paySig/signature/mode` 返回给 `wx.requestVirtualPayment`；`payChannel=mock` 时返回 `{ order, mock: true }`，再调 `POST /merchant/mvp/orders/:id/mock-pay` 模拟支付成功。`GET /merchant/mvp/orders/:id` 查询订单状态（JSAPI 待支付订单会节流主动查单兜底并开通），前端轮询至 `paid`。
- `POST /api/v1/public/mvp-pay/wxpay-notify`：普通微信支付 APIv3 JSAPI 回调（验证 `Wechatpay-Signature`、解密资源、校验商户号/AppID/金额一致后幂等开通并延长 30 天有效期）；回调地址由 `PUBLIC_BASE_URL` 派生为 `${PUBLIC_BASE_URL}/api/v1/public/mvp-pay/wxpay-notify`（预发 `https://staging.zhejian.simplewin.cn/m0-api/api/v1/public/mvp-pay/wxpay-notify`）。
- `POST /api/v1/public/mvp-pay/notify`：微信小程序虚拟支付发货通知（`xpay_goods_deliver_notify`），支持 JSON/XML、明文 Token 签名、安全模式 AES 解密与 `PayEventSig` 验签；校验 `GoodsInfo.ActualPrice` 与订单金额一致后幂等开通并延长 30 天有效期。
- 线上收费环境变量：JSAPI 通道复用 `WXPAY_MCH_ID`、`WXPAY_MCH_SERIAL_NO`、`WXPAY_API_V3_KEY`、`WXPAY_PRIVATE_KEY_PATH`、`WXPAY_PLATFORM_PUBLIC_KEY_PATH`、`WXPAY_PLATFORM_SERIAL_NO`（与主站生产同一套已验证配置）；虚拟支付通道（可选、配置后优先）：`WX_VIRTUAL_PAY_OFFER_ID`、`WX_VIRTUAL_PAY_APP_KEY`、`WX_VIRTUAL_PAY_SANDBOX_APP_KEY`、`WX_VIRTUAL_PAY_ENV=0/1`、道具 ID `WX_VIRTUAL_PAY_PRODUCT_CASE20/CASE50/VISIBILITY`、消息推送 `WX_VIRTUAL_PAY_NOTIFY_TOKEN` 与 `WX_VIRTUAL_PAY_ENCODING_AES_KEY`；生产环境禁止设置 `MVP_PAY_MOCK`。
- `GET /merchant/store`：读取完整门店资料与公开案例/资料完整度（含 `profileCompletion` 与推荐力体检 `readiness`）。
- `PATCH /merchant/mvp/enterprise`：极简案例企业信息/完整门店资料更新（基础信息、地址地图坐标、营业时间、五类实景照片、服务与设备能力、配件选择原则、技师团队、维修与新能源资质、公开设置）；按 `CASE_PUBLISH` 权限放行，普通员工也可代填。平台认证相关 `showLicense` 不开放（即使提交也会被忽略）。门店图片上传走 `POST /merchant/uploads/images` 且 `method=mvp_store`（同样按 `CASE_PUBLISH` 放行，`method=certification` 继续拒绝）。

## 发布说明

- 复制全文、下载 Word 不做企业信息或认证限制，生成后可随时使用。
- 发布到辙见案例站前必须填写完整企业信息（企业名称、企业地址、联系人、联系电话）；不要求营业执照/主体资质认证，认证栏目在极简案例公开页不再展示。
- 企业信息页保留注册/补充入口：创建门店页仍保留名称、地址、老板姓名、电话；已绑定门店可通过「企业信息」页补充或修改。
