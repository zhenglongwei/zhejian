# 案例公开闭环与测试体验修复 - 实施计划

## Task 1: 案例数据版本、内容汇总与编辑接口
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 扩展 `PublicCase`、`CaseSection` 和公开图片所需的数据结构，记录内容版本、检测状态、发布/下架时间、编辑和公开确认信息；新增 Prisma 迁移并兼容旧草稿。
  - 修正标题、症状、方案、检查发现、项目汇总和金额口径：覆盖全部已同意主报价/增项、全部关键异常，排除未同意、暂缓和拒绝项目。
  - 新增/完善案例详情、编辑保存、公开确认、撤回接口与权限校验；发布必须校验最新检测批次和内容版本。重复发布/撤回保持幂等。
  - 统一商家案例视图，区分草稿、待检测、检测未通过、可公开、已发布、已下架。
- **Acceptance Criteria Addressed**: AC-1, AC-5, AC-6, AC-7
- **Test Requirements**:
  - `rule` TR-1.1: 多项目、多异常、主报价+增项、暂缓/拒绝项目夹具生成的内容和金额正确；证据为服务层测试。
  - `rule` TR-1.2: 编辑后标题/正文/图片版本保存成功且旧检测失效；越权编辑和非法状态转换返回 403/409。
  - `rule` TR-1.3: 重复发布/撤回不产生重复审计，旧版本不能发布；证据为事务/RBAC 测试。
  - `rule` TR-1.4: 既有草稿迁移后仍可读取且默认未检测、不可公开。
- **Completion Evidence**:
  - 新增 `case-publishing.test.js` 7 项；案例/报告/报价相关 43 项测试通过；agent 执行完整 `npm test` 345/345 通过。
  - Prisma schema 与迁移文件已生成（迁移尚未在任何数据库执行）；接口包含编辑、确认、发布、撤回和 offline 别名。
  - 发布闸门要求最新同版 all/passed 批次、公开副本、质量分>=70、门店资质和版本确认；旧 privacyPassed 不能绕过。
  - 真实 HTTP 与预发迁移留待 Task 7；Task 2/3/4 集成点为 CaseReviewBatch、CaseImage.publicKey/publicUrl 和公开投影。
- **Notes**: 本任务独占 `backend/src/services/case-service.js`、`backend/src/domain/view.js` 的案例部分、`backend/src/routes/merchant.js` 案例路由、Prisma schema/迁移和案例测试，避免与其他 agent 冲突。

## Task 2: 文字与图片检测服务
- **Status**: `in_progress`
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 新建独立案例检测模块：本地文字硬规则、语义审核提供方、视觉风险识别提供方和批次结论聚合。
  - 文字覆盖车牌及打码变体、手机号、VIN、身份证、姓名/联系方式、详细地址、完整日期时间、绝对化与功效承诺、事实冲突。
  - 图片覆盖车牌、VIN/铭牌/单据、人脸/人物主体、整车外观、时间水印/日期；输出风险类别、确定/不确定、原因和可选坐标。
  - 外部服务超时、HTTP 失败、空响应、JSON 无法解析或结果不完整时返回“检测未完成/不确定”，不得默认通过；提供可替换的确定性测试提供方。
  - 生成与审核使用独立提示/调用；记录规则与模型版本、批次和逐项结果，不保存敏感原图到外部模型之外的新位置。
- **Acceptance Criteria Addressed**: AC-3, AC-4, AC-7
- **Test Requirements**:
  - `rule` TR-2.1: 每类文本风险均被具体字段和原因拦截，正常文本不误伤；证据为规则单元测试。
  - `rule` TR-2.2: 图片风险、服务超时、无效 JSON、缺字段和低置信结果均不能通过；证据为提供方与聚合测试。
  - `rule` TR-2.3: 内容变化产生新批次，旧批次/旧版本不能用于发布；证据为版本竞争测试。
  - `rule` TR-2.4: 真实预发六类图片样本返回可核对结果，不确定样本保持不可发布；证据为预发检测记录和人工复核。
- **当前实现契约**: `reviewCase({contentVersion,text,images,facts,...})` 返回 `status/outcome=passed|risk|review_incomplete`、`results.items`、`caseUpdate`、`imageUpdates`；`assertBatchUsable(batch,current)` 校验版本、最新批次、完整通过项和图片数量。HTTP 提供方使用 `CASE_REVIEW_VISION_*` 与 `CASE_REVIEW_SEMANTIC_*`，fake provider 仅可用于测试。
- **集成待办**: 商家端新增发起全部检测和读取最新批次入口；批次写 `CaseReviewBatch`，并回写 `PublicCase.reviewStatus/privacyPassed/privacyBlockReasons/latestReviewBatchId/reviewedAt` 与 `CaseImage.reviewStatus/latestReviewBatchId`；发布前除现有批次检查外调用 `assertBatchUsable`。
- **Completion Evidence**:
  - 22 项检测专项通过；本地规则、语义/视觉失败、低置信、超时、无效 JSON、版本与图片数量均有阻断测试。
  - 主 agent 已新增 `case-review-service.js` 持久化批次、回写案例/图片状态，并接入 `POST /cases/:id/review`、`GET /cases/:id/review/latest`；发布闸门复用 `assertBatchUsable`。
  - 真实六类预发样本仍未执行，TR-2.4 由 Task 7 验收，因此本任务仅代码完成，真实环境证据待补。
- **Notes**: 可并行于 Task 3/4；只新增 `backend/src/services/case-review*.js`、配置项和对应测试，不修改案例主服务。真实预发联调另按发布授权执行。

## Task 3: 公开图片选择、打码副本与存储隔离
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 基于工单真实照片建立候选集，仅允许施工、质检、新件/旧件等故障相关阶段；接车、交车、证件、单据和跨单图片不能进入公开集。
  - 使用本地图片处理能力生成裁剪/马赛克/纯色覆盖的新 JPEG/PNG 副本并剥离 EXIF；保留原图，不覆盖、不删除内部证据。
  - 公开副本使用独立 `public-cases/` 前缀和公开读取方式；原图仍走签名地址。校验图片归属、坐标范围、尺寸和重复提交。
  - 提供候选图列表、排除/恢复、保存打码区域和重新生成副本的服务接口。
- **Acceptance Criteria Addressed**: AC-2, AC-3, AC-6
- **Test Requirements**:
  - `rule` TR-3.1: 不允许阶段、跨单、证件和伪造 URL 被拒绝；证据为归属与权限测试。
  - `rule` TR-3.2: 打码后生成新副本且像素区域被覆盖、EXIF 被剥离，原图哈希不变；证据为图片处理测试。
  - `rule` TR-3.3: 坐标越界、空区域、超大图片和重复请求有明确错误或幂等结果。
  - `rule` TR-3.4: 撤回后公开副本匿名地址不可继续读取，内部原件按权限仍可查看。
- **Completion Evidence**:
  - 13 项图片处理/服务测试通过，验证纯色与马赛克、区域外像素不变、EXIF、原图哈希、跨单/跨店/敏感阶段、幂等和撤回拦截。
  - 已接入候选、mask、exclude、restore 商家路由；`sharp@0.33.5` 已加入依赖；真实 OSS 路径仍需 Task 7 预发验证。
- **Notes**: 可并行于 Task 2/4；负责 `backend/src/services/case-image*.js`、`storage-service.js` 的新增公开副本方法和依赖/测试。存储键与 Task 1 的公开图片模型字段对齐。

## Task 4: 匿名公开读取接口与隐私投影
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 新增无需商家登录的公开案例列表/详情路由，只读取已发布、内容版本一致且门店资质有效的案例。
  - 使用严格白名单投影，过滤车主、员工、内部备注、成本、原图键、检测细节和精确维修时间；公开图片只返回脱敏副本 URL。
  - 撤回、下架或资质失效后详情返回 404/410，列表立即移除；提供可供品牌站调用的案例摘要接口。
- **Acceptance Criteria Addressed**: AC-5, AC-6, AC-7
- **Test Requirements**:
  - `rule` TR-4.1: 已发布可见，草稿/检测中/下架/撤回不可见；证据为 HTTP 路由测试。
  - `rule` TR-4.2: 公开 JSON 不含敏感字段、原图键和内部信息，门店资质失效后不可读。
  - `rule` TR-4.3: 公开详情与发布版本一致，列表不返回正文之外的多余内部数据。
- **Completion Evidence**:
  - 9 项公开服务测试通过，覆盖白名单、当前版本、认证状态、撤回/版本漂移、图片读取、HTTP 缓存和历史敏感文本切断。
  - `/api/v1/public/cases`、`/cases/:id`、`/case-images/:imageId`、`/h5/case-shelf` 已挂载；商家 `GET /cases/:id/public-preview` 复用同一投影。
- **Notes**: 可并行于 Task 2/3；负责新增 `backend/src/services/public-case-service.js`、`backend/src/routes/public.js`、`app.js` 挂载和公开投影测试，不修改商家案例服务。

## Task 5: 小程序案例编辑、图片处理、预览与撤回
- **Status**: `completed`（真实闭环已通过；易用性最终评分见 Task 7）
- **Priority**: high
- **Depends On**: Task 1, Task 2, Task 3, Task 4
- **Description**:
  - 将案例详情升级为“内部内容/公开图片/检测状态/公开预览”清晰分区；支持编辑标题、描述和正文，显示每项检测失败原因。
  - 提供候选照片选择、排除、触摸框选打码、撤销/重做或重新生成、保存和检测进度；明确区分内部原图与公开副本。
  - 提供与公开接口一致的最终预览、公开确认、发布结果、撤回和修改后重发；无权限和已发布状态正确只读。
  - 保持现有设计体系、20rpx 字号下限和 320px 窄屏可用；补充 `services/api.js` 案例接口与必要页面注册。
- **Acceptance Criteria Addressed**: AC-1, AC-2, AC-3, AC-5, AC-6, AC-8
- **Test Requirements**:
  - `rule` TR-5.1: 编辑保存、图片选择/框选、重新检测、预览、发布、撤回均调用真实接口，失败时保留输入并显示原因。
  - `rule` TR-5.2: 旧检测未通过/已过期时公开按钮不可提交；师傅无公开入口。
  - `rubric` TR-5.3: 普通店员任务完成度；scale 1-5；anchors 见 AC-8；threshold >= 4；证据为开发者工具真实点击与截图。
  - `rubric` TR-5.4: 320px 窄屏布局；scale 1-5；anchors 1=溢出/遮挡，3=可完成但拥挤，5=清晰无溢出且触摸区域可用；threshold >= 4；证据为截图/节点检查。
- **Notes**: 本任务独占 `pages/case/**`、`pages/cases/**`、`services/api.js` 案例方法和 `app.json` 案例页面注册；不做 Task 6 的施工/质检/交车/导航修改。

## Task 6: AI 占位、长表单和长店名体验修复
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: None
- **Description**:
  - 施工页采用 AI 草稿后识别“待补充/待填写”等占位，自动定位首个必须修改的输入框并给出明确错误；完工校验保留真实规则。
  - 质检、交车等长表单增加当前分组/步骤定位、展开状态保持或等效锚点，减少滚动后找不到操作位置。
  - 顶栏长店名提供完整查看方式，不挤压右侧胶囊和操作区；优先使用导航内单行省略 + 可访问的完整名称展示，不新增冗长说明。
- **Acceptance Criteria Addressed**: AC-9
- **Test Requirements**:
  - `rule` TR-6.1: 含占位的 AI 草稿不能被误当成完整施工说明，采用后可定位并清除；证据为页面逻辑测试和真实点击。
  - `rubric` TR-6.2: 长表单定位；scale 1-5；anchors 见 AC-9；threshold >= 4；证据为质检/交车走查。
  - `rubric` TR-6.3: 长店名与窄屏；scale 1-5；anchors 1=遮挡/无法看全，3=可看全但操作受影响，5=完整名称易查看且操作区稳定；threshold >= 4；证据为长店名测试与截图。
- **Completion Evidence**:
  - 新增 `backend/tests/miniprogram-task6-ux.test.js`，与交车入口/报告、施工简化相关测试合计 18 项全部通过。
  - 开发者工具真实冒烟：临时超长标题正确识别溢出并显示完整名称；已完工施工页只读正常；已交车报告可读取。截图 `174-task6-long-store`、`175-task6-work-readonly`、`176-task6-handover-readonly`。
  - TR-6.1 规则通过；TR-6.2/6.3 暂评 4 分，依据为单元定位与真实页面冒烟，最终滚动偏移、键盘聚焦和 320px 评分在 Task 7 完整工单复核。
- **Notes**: 与 Task 1-5 文件不重叠，可先行并行；负责 `pages/work-evidence/**`、`pages/order/detail/**` 的质检定位、`pages/handover/**`、`components/nav-bar/**` 及对应测试。注意 `pages/order/detail` 不与 Task 5 重叠。

## Task 7: 集成验证、专属测试店真实回归与证据归档
- **Status**: `in_progress`（自动测试、真实视觉/发布闭环、迁移演练、隔离 RBAC、OSS 撤回与静态审计已完成；320px、双微信、真实支付和最终易用性评分待外部条件；手写签名已按新口径取消）
- **Priority**: high
- **Depends On**: Task 1, Task 2, Task 3, Task 4, Task 5, Task 6
- **Description**:
  - 统一检查迁移、接口契约、权限、存储键和小程序页面；运行后端完整测试、语法/模板/字号检查。
  - 在测试店用真实工单完成编辑、图片打码/排除、文字与图片检测、预览、发布、匿名读取、撤回和重发；补充多项目案例与长表单回归。
  - 保存截图、检测结果摘要和测试报告；不把模拟提供方结果当成真实视觉验收。
  - 如需 m0 预发或数据库迁移，先取得用户对提交/发布/备份的明确授权；未获授权时对应真实环境项保持 blocked，不伪报通过。
- **Acceptance Criteria Addressed**: AC-1 至 AC-9
- **Test Requirements**:
  - `rule` TR-7.1: 所有自动测试通过，无诊断错误，数据库迁移可在干净测试库执行。
  - `rule` TR-7.2: 真实预发完成至少六类图片检测样本和一次发布/撤回闭环；证据为请求结果、公开匿名响应和截图。
  - `rubric` TR-7.3: 店员易用性按 AC-8/AC-9 评分均 >= 4，并记录理由和证据。
- **Notes**: 由主 agent 集成，不再并行修改同一模块。真实部署若受授权阻塞，记录 Blocked By 和 Unblock Condition。
- **2026-12-14 续测证据**:
  - 最新全量 426/426（此前 423/423）；并发领取 2/2；诊断/收款/配件/最终确认及 HTTP 兼容入口专项 15/15；隔离 HTTP RBAC 通过（21 项拒绝、18 项进入业务层、2 项跨店隔离）。
  - 预发 MariaDB 干净库全部迁移、案例迁移回滚与重放通过，临时库/账号已清理。
  - v6 经真实页面发布/撤回，OSS 公开图 200/82605 字节，`no-store`；撤回后案例和旧图均 404。最终 withdrawn。
  - 全页面静态审计 27 页/497 事件/786 字号声明通过；明确盒模型隐患已修，剩余 7 条交车弹性行信号待运行时确认。
  - 未完成：320px 真机或可操作设备模拟、双微信真实登录、真实支付/退款、车主最终确认的完整微信真机链接、独立 CDN purge、真实双进程数据库竞争、最终店员易用性评分。
  - 2026-12-14 产品确认取消手写签名：报价/增项仍逐项选择，交车报告改为逐项核对后勾选并最终确认；普通确认接口和旧入口兼容已实现，历史签名图保留。
  - 2026-12-15 经用户授权，审核错误码修正与取消手写签名相关 4 个后端文件已部署 m0 并重启；健康检查、真实确认接口和开发者工具页面通过。无数据库迁移。部署证据 `test-reports/20261212-main-flow/evidence/m0-deploy-r8/deployment.json`。小程序开发版已重新加载，正式体验/线上版本仍需上传发布。

## Task 8: 独立只读审查与问题修复队列
- **Status**: `completed`（R4 代码与规则检查通过；环境/真机缺口由 Task 7 继续跟踪）
- **Priority**: high
- **Depends On**: Task 7
- **Description**:
  - 由全新上下文的独立 agent 按 spec、tasks 和实现证据审查隐私、权限、版本竞争、图片安全、公开投影、迁移和真实测试结论。
  - 所有可执行发现写入 review.md 并物化为修复任务；修复后重新验证，再进行新一轮独立审查。
- **Acceptance Criteria Addressed**: AC-1 至 AC-9
- **Test Requirements**:
  - `rule` TR-8.1: 每条 AC 都有独立审查证据，每个可执行发现都有对应修复任务和回归结果。
  - `rubric` TR-8.2: 审查覆盖隐私泄露、越权、绕过检测和公开撤回四个高风险维度；scale 1-5；anchors 1=未覆盖，3=代码抽查但无验证，5=代码、测试和真实响应交叉验证；threshold >= 4。
- **Notes**: 审查 agent 只读；不得让实现 agent 自审替代独立验收。
- **Completion Evidence**:
  - R1～R3 共发现 I-1～I-7，全部物化为修复任务并完成回归；R4 无新发现，代码与规则检查点 pass。
  - R4 定向 4 文件 57/57；主流程全量 408/408。
  - 真机易用性、双微信号 RBAC、迁移/OSS/并发演练不在本轮 pass 范围，Task 7 保持未完成。

## Issue I-1: 车型与公开项目名纳入完整文字审核
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Discovered By**: Review R1
- **Description**:
  - `reviewTextView` 未包含 `vehicle` 和 `amountSummary.projects[].name`，但二者进入公开投影；需以稳定字段名逐叶子送检并纳入内容指纹，避免个人指向、夸大或不实项目名绕过语义审核。
- **Acceptance Criteria Addressed**: AC-3, AC-7
- **Test Requirements**:
  - `rule` TR-I-1.1: 公开文本叶子均有对应审核字段，项目名与车型变更会改变内容指纹。
  - `rule` TR-I-1.2: 项目名或车型命中语义风险时，确认、发布和匿名读取均被阻断；正常车型与项目名不误伤。
- **Completion Evidence**:
  - `reviewTextView` 以 `vehicle` 和 `fields.amounts.projects.N.name` 送检；指纹随项目名变化。
  - 新增字段/指纹/语义阻断和发布确认/发布闸门测试；专项 55 项通过，全量 405 项通过。

## Issue I-2: 商家预览图使用受门店权限保护的独立读取地址
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Discovered By**: Review R1
- **Description**:
  - 草稿/撤回稿预览不能使用要求 published 的匿名图片 URL；改为短期签名、绑定门店/案例/图片和内容版本的商家预览地址，读取时重新校验归属、版本、入选状态和门店状态，不放宽匿名公开条件。
- **Acceptance Criteria Addressed**: AC-2, AC-5, AC-8
- **Test Requirements**:
  - `rule` TR-I-2.1: 草稿/撤回稿通过商家预览地址可读取当前公开副本；跨店、过期、错误版本、排除图和篡改签名被拒绝。
  - `rule` TR-I-2.2: 匿名公开 URL 的发布/撤回规则保持不变，真实预发草稿预览与发布后匿名图片均可显示。
- **Completion Evidence**:
  - 新增 `/api/v1/merchant/case-preview-images/:imageId`，独立 HMAC 签名绑定门店、案例、版本和图片；读取时校验入选、版本和门店 active。
  - 跨店、错案例、错版本、过期、篡改、排除图和停用门店均在读取存储前拒绝；专项测试通过。
  - m0 撤回稿 v6 真实预览返回 200、82605 字节，截图 `192-withdrawn-preview-image-visible`；原匿名发布/撤回规则未放宽。

## Issue I-3: 非 active 门店立即切断公开内容
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: None
- **Discovered By**: Review R1
- **Description**:
  - 公开查询和内存可见性判断同时要求门店 `status=active`，覆盖列表、详情、货架和图片；恢复 active 后按原发布状态恢复。
- **Acceptance Criteria Addressed**: AC-6, AC-7
- **Test Requirements**:
  - `rule` TR-I-3.1: inactive 但认证 approved 时详情、列表和图片均不可见；恢复 active 后恢复可见。
- **Completion Evidence**:
  - 公开 Prisma 可见性条件和内存复核同时要求 `store.status=active`；列表、详情、货架和图片共用该判断。
  - 新增 inactive/恢复 active 回归，覆盖详情、列表、货架与图片；全量 405 项通过。未在预发实际停用测试店，避免影响其他测试。

## Issue I-4: 公开店名只使用认证名称
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Discovered By**: Review R2
- **Description**:
  - 禁止公开投影回退到可编辑的 `Store.name`，避免门店改名绕过案例内容审核；认证名称缺失时返回空名称。
- **Acceptance Criteria Addressed**: AC-7
- **Test Requirements**:
  - `rule` TR-I-4.1: 修改 `Store.name` 为联系方式后，公开 JSON 不含该名称；认证名称缺失时不回退。
- **Completion Evidence**:
  - `publicStore` 仅读取 `certification.licenseName` 或显式 `store.licenseName`；公开查询补充该字段，回归通过。

## Issue I-5: 费用说明回退值纳入审核
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: None
- **Discovered By**: Review R2
- **Description**:
  - 审核文本同时覆盖 `item.priceNote` 和 `amountSummary.priceNote`，与公开投影回退口径一致。
- **Acceptance Criteria Addressed**: AC-3, AC-7
- **Test Requirements**:
  - `rule` TR-I-5.1: 仅 `amountSummary.priceNote` 含手机号时进入审核字段并改变指纹。
- **Completion Evidence**:
  - 已补字段与指纹测试；全量 407 项通过。

## Issue I-6: 门店状态缺失时拒绝公开并统一旧读取器
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: None
- **Discovered By**: Review R2
- **Description**:
  - `isStoreActive` 不再对缺失状态 fail-open；`case-image-service` 的兼容匿名读取器同样要求 active 和 approved。
- **Acceptance Criteria Addressed**: AC-6, AC-7
- **Test Requirements**:
  - `rule` TR-I-6.1: 缺少 status、inactive 均拒绝公开详情/图片；明确 active 才允许。
- **Completion Evidence**:
  - 公开服务与旧读取器均已收紧，相关测试通过；全量 407 项通过。

## Issue I-7: 公开城市不得从自由编辑地址回退
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: None
- **Discovered By**: Review R3
- **Description**:
  - `publicStore` 原从可编辑 `Store.address` 提取城市，并接受 `publicCity/store.city`，可绕过案例审核；改为只读取未来经认证的 `certification.city`，当前无该字段时返回空，不使用地址、昵称或展示字段回退。
- **Acceptance Criteria Addressed**: AC-7
- **Test Requirements**:
  - `rule` TR-I-7.1: 恶意地址、`store.city`、`publicCity` 均不能进入公开城市；只有显式认证城市可展示。
- **Completion Evidence**:
  - 新增恶意地址与回退回归；相关 48 项通过，全量 408 项通过。
