# 车主预检报告与诊断费确认优化 - Implementation Plan

## Task 1: 统一三类结论并建立报告理由数据
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 保留 `now/suggest/observe` 存储值，统一前端、后端和历史兼容文案为“现在必须做/可以再等等/暂时不用管”。
  - 为检查项增加车主理由、理由核对状态/来源和必要的报告版本数据；新增预检报告发布记录及内容快照，支持报价对应版本。
  - 编写可重复执行、无删列清数据的 Prisma 迁移。
- **Acceptance Criteria Addressed**: AC-1、AC-2、AC-8
- **Test Requirements**:
  - `rule` TR-1.1: 三种 key 在预检、工单、报告及错误提示中均显示新文案，旧 key 派生关系不变；证据为静态搜索和领域测试。
  - `rule` TR-1.2: 迁移可在现有数据库执行，Prisma validate/generate 通过，历史检查项和授权数量不变；证据为迁移前后计数与测试输出。
- **Notes**: 不批量生成或发布历史报告；历史授权原文不改写。
- **Completion Evidence**:
  - `constants/precheck-report.js` 统一新文案，存储 key 保持 now/suggest/observe；静态搜索有效 pages/components/backend/src/constants/services 无旧结论标签。
  - 本地迁移 `20261209190000_customer_precheck_report` 成功；迁移前后 InspectionItem=1399、RepairQuote=4，授权=0，迁移后 PrecheckReport=0；`prisma validate` 与 `prisma generate` 通过。

## Task 2: 报告理由草稿、发布快照与车主只读接口
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 基于检查项名称、部位、现象、结论和项目类型生成有边界的中文理由草稿；支持店员编辑、确认和实质变更后的复核提示。
  - 实现报告预览数据、发布/更新、版本快照和幂等发送；正式发布才校验异常项理由，草稿保存不阻塞。
  - 实现 owner `precheck` scope 与只读报告接口，输出正常/异常/未检查/不适用分组、车辆诉求、证据照片和门店联系信息。
  - 报价保存时记录当前报告版本，车主报价接口返回该报价对应的报告快照；无报告时返回明确空状态。
- **Acceptance Criteria Addressed**: AC-2、AC-3、AC-4、AC-7、AC-8
- **Test Requirements**:
  - `rule` TR-2.1: 自动草稿不覆盖已编辑/已确认理由；现象、部位或结论变化会要求复核；未确认理由阻止发布但不阻止草稿保存。
  - `rule` TR-2.2: 报告正确覆盖三类异常、正常、未检查、无法举升、不适用和照片；未检查不得归为正常；发布后修改原记录不改变已发快照。
  - `rule` TR-2.3: 无 token、错误 scope、跨店/他单、过期 token 均被拒绝；响应不含 openid、内部员工 ID、成本、存储 key、AI 原文等敏感字段。
  - `rule` TR-2.4: 同一报告重复发布/发送保持幂等；报价保存绑定报告版本，后续报告更新不改变该报价看到的版本。
- **Notes**: 首轮可只做本地规则草稿，不接外部 AI；快照使用 JSON，照片 URL 在读取时限时签名。
- **Completion Evidence**:
  - `node --test tests/precheck-report.test.js`：8/8 通过，覆盖理由复核、发布门槛、正常/未检/NA 分组、报价报告锁定、scope 和敏感字段。
  - 全量 `npm test` 在中间实现状态下 248/248 通过；后续小改动将在 Task 6 再跑全量。
  - 真实 3110 + MySQL HTTP 闭环 9/9 通过：预览、v1 发布、重复发布幂等、precheck 链接、车主只读、跨 scope 403、报价绑定、报价返回同版报告；临时单/员工/车辆已清理。

## Task 3: 门店端理由核对、报告预览和分享入口
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 在异常证据区提供“给车主的理由与建议”编辑/草稿/复核状态，沿用现有权限和锁定规则。
  - 新增门店端检查报告预览页，按车主视角展示分级和证据；提供发布、更新、发送给车主和复制路径。
  - 在预检完成页和工单详情增加入口；无权限、历史缺理由、未发布和已发布新版本均有明确状态。
- **Acceptance Criteria Addressed**: AC-1、AC-2、AC-4、AC-5
- **Test Requirements**:
  - `rule` TR-3.1: 店员可完成草稿生成、修改、确认、发布和分享；缺理由时能定位到具体检查项；报价后不能借报告编辑绕过原记录锁定。
  - `rule` TR-3.2: 分享使用现有 owner-link 面板和微信转发，scope 为 `precheck`，链接只能打开本单报告。
  - `rubric` TR-3.3: 门店录入效率与提示清晰度；scale 1-5；1 = 每项都要长篇填写且状态混乱，3 = 可完成但重复操作较多，5 = 草稿可用、仅需核对关键差异、错误定位明确；阈值 >= 4；证据为页面交互测试和独立评审。
- **Completion Evidence**:
  - 预检异常项已接入草稿生成、300 字编辑、失焦/按钮保存、确认、事实变化复核和保存回写；工单/预检均有报告入口，预览页可定位缺失理由、发布并生成 precheck 分享链接。
  - 前端代理验证 45 个脚本 `node --check`、59 项 `miniprogram-*.test.js` 通过；VS Code 诊断 0。真实微信开发者工具渲染未完成，rubric 留待独立评审/人工截图，不预先打满分。

## Task 4: 车主报告页及“报告 + 报价”同页决策体验
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 新增 `pages/owner/precheck` 车主报告页，形成三级问题、检查概况、正常范围、未检查范围、证据照片、门店联系和免责说明。
  - 在车主报价页展示报价对应报告摘要和完整展开/跳转入口，保持报价逐项决策、费用条款和确认操作不被报告淹没。
  - 完成加载失败、过期链接、无报告、长文本和图片预览适配；配置页面注册与分享标题。
- **Acceptance Criteria Addressed**: AC-3、AC-4、AC-5
- **Test Requirements**:
  - `rule` TR-4.1: 报告和报价两个入口均可访问；报价页无需第二个 token 即可查看对应报告；报告没有同意/拒绝报价或替代施工委托的按钮。
  - `rule` TR-4.2: 页面正确显示三类样式、数量、理由、部位、现象、照片、未检查/不适用和空状态，链接失败可重试。
  - `rubric` TR-4.3: 车主可读性、层级与诚实感；scale 1-5；anchors 同 AC-5；阈值 >= 4；证据为 devtools 截图/渲染和独立评审。
- **Completion Evidence**:
  - 新增车主报告页与共享组件，覆盖三级问题、部位/现象/理由/照片、正常折叠、未检查/不适用、电话和免责声明；报价页可展开报价绑定版本，历史无绑定显示空状态。
  - 报告领域 8/8、小程序关键页面 23/23、全量后端 257/257 通过；页面 JSON 和 JS 语法通过。
  - 自动化 9420 握手失败，未取得模拟器截图；AC-5 与 TR-4.3 尚需独立视觉/人工验收，不记为已完成的视觉评分。

## Task 5: 区分报价内诊断费与先拆检事前授权
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 放宽“首次报价必须已有独立授权”的限制：报价内诊断费可随首次报价直接发出，由车主报价确认；保留金额、首行、条款和仅诊断结算校验。
  - 报价页直接展示完整费用说明，移除“先点记录车主已确认才能填写/显示条款”的路径；已存在匹配的事前授权时可带出。
  - 新增事前告知创建与车主 `diagnosis` owner scope/确认接口，记录范围原因、风险、费用条款、确认时间、渠道和操作人；未确认不能作为有效授权。
  - 店员如实代录线下确认使用 `staff_recorded`，不得伪造“车主本人”；历史记录保留并增加“历史线下记录”说明。
  - 金额/条款/范围变更使旧授权不可用于新报价；已确认报价中的诊断费仍需车主同意，保持不维修时仅结算约定费用。
- **Acceptance Criteria Addressed**: AC-6、AC-7、AC-8
- **Test Requirements**:
  - `rule` TR-5.1: 无预先授权的含诊断费主报价可发出并由车主逐项确认，确认后施工/结算依据正确；缺条款、金额不一致或车主不同意均被阻止。
  - `rule` TR-5.2: 先拆检场景必须存在有效事前授权；`owner_link` 与 `staff_recorded` 的名称、操作人、时间和审计准确，未确认/越权/重放/变更后授权不可用。
  - `rule` TR-5.3: 历史 `face` 数据不被迁移改写且可读取；仅诊断结算、抵扣/免收和公开案例回归通过。
- **Notes**: 不把所有历史 `face` 记录批量改渠道；只调整新记录和展示措辞。
- **Completion Evidence**:
  - `node --test tests/diagnostic-authorization.test.js`：7/7 通过，覆盖无授权报价、报价行结算、pending 不可用、金额条款匹配、owner_link 防重放、staff_recorded 实际操作人和历史 face 文案。
  - 真实 3110 + MySQL HTTP 9/9 通过：报价内诊断费→车主逐项确认→仅诊断结算；事前告知→车主读取→owner_link 确认→重复 409→匹配报价。临时数据已清理。
  - 报价页支持直接填写随单费用；先拆检表单记录范围/风险并生成车主链接，店员代录明确标注；车主 diagnosis 页面已完成并注册。

## Task 6: 全链路回归、发布前检查与验收证据
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1、Task 2、Task 3、Task 4、Task 5
- **Description**:
  - 补充并运行领域、服务、owner API、RBAC、HTTP 主链路和小程序关键页面测试。
  - 检查迁移、锁版本、审计、历史兼容、长文本与权限；整理预发发布所需迁移和配置说明，但不在未获授权时发布。
- **Acceptance Criteria Addressed**: AC-1、AC-2、AC-3、AC-4、AC-5、AC-6、AC-7、AC-8
- **Test Requirements**:
  - `rule` TR-6.1: `npm test`、相关 HTTP/RBAC 测试、Prisma validate、迁移状态、关键 JS 语法和页面 JSON 校验全部通过，无新增诊断错误。
  - `rule` TR-6.2: 从预检草稿→理由确认→报告发布→分享→报价（含/不含诊断费）→车主决策完成一条真实 API 闭环，临时测试数据清理完毕。
  - `rubric` TR-6.3: 关键流程交互和视觉达到 AC-5 阈值，独立复审无阻断问题；证据为测试记录、截图/渲染结果和复审报告。
- **Completion Evidence**:
  - TR-6.1：I-12/I-13 及报价摘要样式完成后最终全量 `npm test` 278/278 通过；`prisma validate` 通过，26 个迁移均为最新，现有库与 schema 的 `migrate diff` 无差异；9 个关键页面/组件 JS 与 JSON 校验通过；VS Code 诊断 0；`git diff --check` 无空白错误（仅既有 CRLF 提示）。全新空库迁移演练因当前 MySQL 账号无 CREATE DATABASE 权限（1044）未能执行，未创建或修改数据库；不能记为通过。
  - TR-6.2：报告链路此前已在真实 3110 + MySQL 完成 9/9；本轮 3111 + MySQL 再完成诊断费 A/B 两条真实 HTTP 链路，含缺 decisions 400、重复确认 409、仅诊断结算及车主凭证来源；临时隔离门店、2 张订单、车辆和审计已清理。
  - TR-6.3：R7 独立查看 10 张模拟器截图后通过，AC-5/TR-4.3、TR-3.3、TR-6.3 均为 4/5。9420 是 IDE HTTP 端口，改用 9421 后 automator 连接成功；覆盖三类异常、长理由、真实照片、未检查/不适用、报价同页展开、逐项决策、门店待核对/理由编辑和诊断告知。证据为 `.trae/screenshots/customer-precheck-clarity/` 下 10 张截图。报告/报价等为明确展示样本，理由编辑为真实工单只读页；真实异常单完整发布转发和真机适配列入发布前检查，不宣称已通过。

## Issue I-1: 车主省略 decisions 不得默认全部同意
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Discovered By**: Review R1 F-01
- **Description**: owner_link 确认缺少 decisions 时，quote-service 将其解释为全部 agree，可能无逐项同意即确认诊断费。
- **Acceptance Criteria Addressed**: AC-6、AC-7
- **Test Requirements**: `rule` TR-I-1.1: 车主链接省略 decisions、缺任一行或重复行均 400；店员历史整单确认兼容路径不变。

## Issue I-2: 仅诊断结算页必须正确选择报价或有效授权
- **Status**: `completed`
- **Priority**: high
- **Depends On**: I-1
- **Discovered By**: Review R1 F-02
- **Description**: 结算页仅从 authorizations 取金额，导致报价内费用为 0、pending 被提交或多选时选错来源。
- **Acceptance Criteria Addressed**: AC-6、AC-8
- **Test Requirements**: `rule` TR-I-2.1: 无授权报价费用、单一/多笔授权、pending 混合场景均显示正确候选和金额；报价来源提交空授权 ID，pending 不可选。

## Issue I-3: 允许只确认诊断费并暂缓/拒绝维修项目
- **Status**: `completed`
- **Priority**: high
- **Depends On**: I-1
- **Discovered By**: Review R1 F-03
- **Description**: 前后端要求至少同意一个施工行，阻断“付诊断费但本次不维修”的真实决策。
- **Acceptance Criteria Addressed**: AC-6
- **Test Requirements**: `rule` TR-I-3.1: 仅 inspection 行或 inspection agree、全部维修 defer/reject 可确认；无 inspection 时原规则不变；诊断费不允许 defer/reject，除非使用有效事前授权。

## Issue I-4: 已确认增项禁止重复发版并重复结算
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Discovered By**: Review R1 F-04
- **Description**: supplement 已确认后仍可创建新版本，旧 confirmed 版本不置 void，confirmedSupplements 重复累加。
- **Acceptance Criteria Addressed**: AC-8
- **Test Requirements**: `rule` TR-I-4.1: 已确认 supplement 再次保存被 409 拒绝且不生成新报价；拒绝后重发和主报价既有规则不回归。

## Issue I-5: 异常但缺 handling 的项目不得从报告消失
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: None
- **Discovered By**: Review R1 F-05
- **Description**: 历史/不一致异常项 result=abnormal、handling 为空时计入 summary 但不进入任何分组。
- **Acceptance Criteria Addressed**: AC-3、AC-8
- **Test Requirements**: `rule` TR-I-5.1: 发布校验要求合法 handling；若允许预览则进入“待核对问题”兜底，不静默丢失。

## Issue I-6: 已发布报告证据必须独立可追溯
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: None
- **Discovered By**: Review R1 F-06
- **Description**: 快照只存 photo id，读取时依赖当前 Photo.url；照片删除/替换会改变旧报告。
- **Acceptance Criteria Addressed**: AC-2、AC-3、AC-4
- **Test Requirements**: `rule` TR-I-6.1: 快照内部固化稳定存储定位，owner 输出剔除 key 并实时签名；当前照片 URL 改变或记录删除后，旧报告仍能按原定位签名展示，不串图。

## Issue I-7: 自定义诊断条款与报价词表统一，授权范围需绑定
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: None
- **Discovered By**: Review R1 F-07
- **Description**: 授权自由文本 feeTerms 被报价固定词表拒绝；授权金额/条款匹配但 scopeReason/risks 未形成绑定。
- **Acceptance Criteria Addressed**: AC-7、AC-8
- **Test Requirements**: `rule` TR-I-7.1: 授权与报价使用同一条款规范化；匹配授权可带出合法自定义条款；范围/风险快照参与一致性校验，变化需重新授权。

## Issue I-8: draftAdvice 不得绕过结束和报告锁定
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: I-6
- **Discovered By**: Review R1 F-08
- **Description**: draftAdvice 可在交车/取消/已报价锁定后补写空理由。
- **Acceptance Criteria Addressed**: AC-4、AC-8
- **Test Requirements**: `rule` TR-I-8.1: 结束、取消和已锁定报告项的 draft 写入被拒绝；未锁定新发现仍可生成草稿。

## Issue I-9: Prisma schema 与授权默认值迁移一致且更安全
- **Status**: `completed`
- **Priority**: low
- **Depends On**: None
- **Discovered By**: Review R1 F-09
- **Description**: 历史 DDL 默认 confirmed/face，schema 已改但本轮未更新数据库默认值；安全默认应为 pending/空名称。
- **Acceptance Criteria Addressed**: AC-7、AC-8
- **Test Requirements**: `rule` TR-I-9.1: 新迁移仅 ALTER 默认值，不更新历史行；migrate deploy 后 information_schema 默认值与 schema 一致，省略渠道不会直接 confirmed。

## Issue I-10: 交车报告和历史授权文案清理
- **Status**: `completed`
- **Priority**: low
- **Depends On**: None
- **Discovered By**: Review R1 F-10 与代理遗留
- **Description**: owner-service/delivery AI 仍输出“遗留观察”；车主接车页 face 记录仍写“门店记录车主当面确认”。
- **Acceptance Criteria Addressed**: AC-1、AC-7、FR-19
- **Test Requirements**: `rule` TR-I-10.1: 有效运行代码无旧处理结论标签；历史 face/proxy 显示“历史线下记录/原始记录待核”，owner_link/staff_recorded 文案真实。
- **Completion Evidence (I-1～I-10)**:
  - I-1/I-3：owner_link 缺 decisions 在事务前拒绝；诊断费明确同意后允许维修行全部 defer/reject；新增入口和决定测试。
  - I-2：结算页统一 quote/authorization 候选，只列 confirmed 授权，按来源提交；无依据禁止提交。
  - I-4：主报价和增项 confirmed 后均禁止再次发版，前端同步锁定；拒绝后重发测试通过。
  - I-5：缺 handling 的异常预览进入“待门店核对”，发布校验拒绝。
  - I-6：快照保存 stableKey，读取时重新签名并剔除内部字段；当前照片替换不影响旧报告的测试通过。
  - I-7：匹配授权的自定义条款可用于报价；QuoteLine 保存授权范围/风险/金额/条款 scopeHash，migration 20261209203000 已在本地执行。
  - I-8：draftAdvice 增加结束/取消/报价报告锁定校验。
  - I-9：安全默认值迁移将 confirmedByName 默认空、confirmChannel 默认 pending；不更新历史行。
  - I-10：交车报告及 AI 事实统一“暂时不用管”；接车授权使用 channelLabel，历史 face/proxy 标待核。
  - 最终全量 `npm test`：267/267 通过；报告+诊断专项 20/20 通过；Prisma generate/migrate deploy 成功，24 个迁移最新。

## Issue I-11: 未报价但已有事前授权时缺少仅诊断结算入口
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: I-2、I-3
- **Discovered By**: Review R4 F-01
- **Description**: `quote_ready` 状态下已有 confirmed 事前授权时，`canDiagnosisEnd` 被状态白名单隐藏；车主在正式报价前放弃维修，无法从详情页进入后端已支持的仅诊断费结算。
- **Acceptance Criteria Addressed**: AC-6、AC-8、FR-18
- **Test Requirements**: `rule` TR-I-11.1: `quote_ready + confirmed 授权 + 未开工/未完工/未质检` 显示入口；pending 授权不显示；已开工、已完工或质检通过不显示。
- **Completion Evidence**:
  - `pages/order/detail/index.js` 将 `quote_ready` 纳入可达状态，并显式校验未开工、未完工、未质检，与后端仅诊断结算限制一致。
  - `backend/tests/miniprogram-owner-quote-entry.test.js` 覆盖 quote_ready 可进入、pending 不可进入，以及 startedAt/repairCompletedAt/qualityStatus=passed 三种禁止状态；该文件 12/12 通过。

## Issue I-12: 已派工未开工仍隐藏仅诊断结算入口
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: I-11
- **Discovered By**: Review R5-F01
- **Description**: I-11 仅补 `quote_ready`，`ready_to_start` 等未开工状态仍被状态白名单排除；已派工但未开工的车主放弃维修时无法进入后端允许的仅诊断结算。
- **Acceptance Criteria Addressed**: AC-6、AC-8、FR-18
- **Test Requirements**: `rule` TR-I-12.1: 所有未开工、未完工、未质检、未交付/结束/结清且有有效费用依据的状态均可显示入口；开工、完工、质检通过、交付、取消和已结清不显示。
- **Completion Evidence**:
  - 已移除报价流程状态白名单，仅保留与后端一致的施工/质检边界及终态/结清限制，避免后续新增状态再次漏放入口。
  - 页面矩阵覆盖 quote_ready、ready_to_start、supplement_pending、startedAt、repairCompletedAt、qualityStatus=passed；`miniprogram-owner-quote-entry.test.js` 14/14 通过。

## Issue I-13: 仅诊断结算缺少放弃维修与复原说明的前端必填提示
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: I-11
- **Discovered By**: Review R5-F02
- **Description**: 无任何报价决策或已确认主报价时，后端要求填写放弃维修及车辆复原说明；结算页仅显示普通备注，空提交要等接口 400，且新路径用户难以预知。
- **Acceptance Criteria Addressed**: AC-6、AC-8、FR-18
- **Test Requirements**: `rule` TR-I-13.1: 无报价和已确认主报价时说明必填并在提交前拦截；已发出/拒绝未确认时非必填；填写后原文提交。
- **Completion Evidence**:
  - 结算页按主报价状态计算必填规则，显示对应原因提示与必填标签；提交前拦截空说明，`note` 去空格后原文提交。
  - 测试覆盖无报价空/填、sent 空说明可提交、confirmed 空说明拦截及填写后提交；`miniprogram-owner-quote-entry.test.js` 14/14 通过。

### R3 M1～M6 补充修复证据
- 车主报价提交过滤 `preauthorized` 行，避免空 decision 触发缺行；维修行全部 defer/reject 时，有效事前授权或明确同意的诊断费仍允许确认。
- 结算页无 `mode=diagnosis` 时按 `settlement.kind` 恢复；历史空备注字段统一兜底为空字符串。
- 详情页 `canDiagnosisEnd` 覆盖已确认报价内诊断费；车主结算凭证按保存的 `diagnosisQuoteId/diagnosisQuoteLineId` 选择报价行。
- 费用条款统一通过 `detectionTermsState` 回填；锁定授权的自由文本按完整原文提交，不再只提交固定勾选项。
- `pages/quote/edit/index.wxss` 文件尾多余空行已清理。
- 新增 5 项页面/凭证回归；R4 独立复核确认上述 R3 点未复现。
- I-12/I-13 及报价摘要样式完成后最终全量 `npm test`：278/278 通过；`prisma validate`、26 个迁移状态、现有库 diff 和 VS Code 诊断均通过；R7 独立验收 pass、视觉 4/5。
- 真实 3111 + MySQL HTTP 两链路通过：报价内诊断费逐项确认→维修暂缓→quote/line 结算；事前告知→owner_link 确认→报价不重复选择→authorization 结算；缺 decisions 400、重复确认 409；临时门店及 2 张临时单清理完毕。
