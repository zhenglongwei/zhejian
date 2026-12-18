# 车主预检报告与诊断费确认优化 - Independent Review

- [x] CP-R1: 三类处理结论在全端使用新直白文案，存储 key、历史映射和报价派生不变。R1 fail：F-10 交车报告仍有旧文案。
  - **Type**: `rule`
  - **Covers**: AC-1、TR-1.1
  - **Evidence**: R7 独立静态复核 pass；新文案覆盖门店、车主、组件及后端有效代码，存储 key 与派生不变。

- [x] CP-R2: 理由自动草稿不覆盖人工内容；事实变化需复核；未确认理由阻止发布但不阻止草稿；迁移保留历史数据。
  - **Type**: `rule`
  - **Covers**: AC-2、AC-8、TR-1.2、TR-2.1
  - **Evidence**: R7 pass；草稿保护、事实哈希复核、发布门槛及迁移均有实现与测试。

- [x] CP-R3: 报告完整覆盖车辆诉求、三类异常、正常、未检查/不适用和证据，不泄露敏感字段；owner token scope、跨单/跨店和链接路径有效。R1 fail：F-05 空 handling 异常消失、F-06 历史照片依赖当前记录。
  - **Type**: `rule`
  - **Covers**: AC-3、TR-2.2、TR-2.3、TR-3.2、TR-4.1、TR-4.2
  - **Evidence**: R7 pass；分组、稳定照片定位、敏感字段剔除及 scope 测试通过。

- [x] CP-R4: 报告可独立分享；报价绑定发出时版本，后续报告更新不改变旧报价；历史无绑定报价显示空状态；发布幂等且报告不替代报价决策。R1 fail：F-06 快照照片不可独立追溯、F-08 draftAdvice 绕过锁定。
  - **Type**: `rule`
  - **Covers**: AC-4、TR-2.4、TR-3.1
  - **Evidence**: R7 pass；独立 precheck scope、报价绑定、历史空状态和报告无施工确认动作均通过复核。

- [x] CP-R5: 无独立授权的报价内诊断费可随报价由车主确认；仅已确认且同意的费用可结算，金额/条款校验和历史兼容不回归。R1 fail：F-01 省略 decisions 默认全同意、F-02 结算页来源错误、F-03 仅诊断报价被前端/后端拒绝。
  - **Type**: `rule`
  - **Covers**: AC-6、AC-8、TR-5.1、TR-5.3
  - **Evidence**: R6/R7 pass；真实 HTTP A/B 链路、decisions 缺行拒绝、结算来源和金额/条款校验通过。

- [x] CP-R6: 先拆检事前告知必须真实有效；owner_link、staff_recorded、历史 face 渠道如实区分；pending、重复确认、越权和不匹配授权均被拒绝。
  - **Type**: `rule`
  - **Covers**: AC-7、TR-5.2
  - **Evidence**: R7 pass；渠道、审计、重放和范围变化处理符合要求。

- [x] CP-U1: 车主报告语言、层级、证据和移动端排版达到可信、易懂、克制的要求；门店理由核对流程清晰且不过度增加负担。
  - **Type**: `rubric`
  - **Covers**: AC-5、TR-3.3、TR-4.3、TR-6.3
  - **Scale**: 1-5
  - **Anchors**: 1 = 内部术语堆叠、只给结论、像恐吓营销或卡片混乱；3 = 能看懂主要问题，但理由笼统、层级或长文本处理一般；5 = 普通车主无需解释即可理解“查了什么/发现什么/为何急/下一步”，三级层次清晰，证据真实，措辞克制，移动端易读；门店草稿可用、错误定位明确。
  - **Pass Threshold**: >= 4
  - **Evidence**: R7 逐张查看 10 张模拟器截图后评分：AC-5/TR-4.3 = 4，TR-3.3 = 4，TR-6.3 = 4，均达阈值。截图位于 `.trae/screenshots/customer-precheck-clarity/`。报告/报价等使用明确展示样本，理由编辑页为真实工单只读渲染；未宣称真实发布转发或真机通过。

- [x] CP-R7: 全量自动化测试、Prisma 校验、关键脚本/页面 JSON 和既有 HTTP/RBAC 无新增回归；临时数据清理。R1 fail：F-04 已确认增项可重复发版、F-09 schema/迁移默认值漂移；独立全量和干净库迁移待修复后执行。
  - **Type**: `rule`
  - **Covers**: AC-8、TR-6.1、TR-6.2
  - **Evidence**: 最终全量 278/278；R7 定向 44/44 + 15/15；Prisma validate、26 迁移 status、现有库 diff 无差异；诊断 0；真实 HTTP 与临时数据清理完成。全新空库迁移因账号无 CREATE DATABASE 权限未演练，列为发布前环境检查，不记为已验证。

## Review History

### Review R1
- **Result**: `fail`
- **Evidence**: 独立审查复读最终代码，纯单元测试 44/44、小程序测试 59/59 通过，但发现 F-01～F-10；CP-U1 因无渲染证据 blocked。详细复现见审查报告与 tasks.md Issue I-1～I-10。
- **Blocked By**: CP-U1 缺少微信开发者工具/真机截图（环境证据限制），不替代功能缺陷修复。

### Review R2
- **Result**: `fail`
- **Evidence**: 发现 N1～N9；主代理已完成修复并由 R3 复核。历史逐条报告未写入本文件，修复证据见 tasks.md I-1～I-10 与 R3 M1～M6 补充记录。

### Review R3
- **Result**: `fail`
- **Evidence**: 发现 M1～M6，涉及事前授权行提交、仅诊断结算恢复与凭证、诊断费入口、自由文本条款和样式文件尾。主代理已修复并补页面级回归；R4 确认这些点均未复现。

### Review R4
- **Result**: `fail`
- **Evidence**: 全新只读代理确认 CP-R1/R2/R3/R4/R6 pass，CP-R7 采信 276/276 全量及迁移证据；发现 F-01：`quote_ready + confirmed 事前授权` 时仅诊断结算入口被状态白名单隐藏。A-01 多笔授权缺少显式切换为 advisory。CP-U1 无本轮真实微信渲染或可靠截图，保持 blocked，不打分。
- **Remediation**: I-11 已修复，`quote_ready` 纳入入口并校验未开工、未完工、未质检；`miniprogram-owner-quote-entry.test.js` 12/12 通过。待 R5 独立复核。
- **Blocked By**: CP-U1 缺少微信开发者工具/真机截图；9420 实为 IDE HTTP 端口而非自动化端口，现有二维码图片不能作为视觉证据。

### Review R5
- **Result**: `fail`
- **Evidence**: 全新只读代理确认 I-11 的 quote_ready 路径已修复且权限未放宽，CP-R1/R2/R3/R4/R6 pass、CP-R7 pass；新发现 R5-F01：`ready_to_start` 等未开工状态仍被入口白名单隐藏；R5-F02：无报价或已确认主报价时，放弃维修/复原说明为后端必填但前端未提示和校验。
- **Remediation**: I-12 移除报价状态白名单，仅保留施工/质检/终态/结清边界；I-13 按主报价状态显示并执行说明必填。`miniprogram-owner-quote-entry.test.js` 14/14 通过。待 R6 独立复核。
- **CP-U1 Update**: 已确认 9420 是 IDE HTTP 服务端口；改用 9421 后 automator 连接和截图成功。数据库无已发布报告，后续视觉证据需明确区分展示数据渲染与真实业务数据验收。

### Review R6
- **Result**: `pass`（功能检查点）；CP-U1 `blocked`（当次审查时无有效视觉证据）
- **Evidence**: 全新只读代理确认 I-12/I-13 与后端规则一致，未开放施工后、增项、结清、取消/交付、越权或无费用依据路径；`miniprogram-owner-quote-entry` 14/14，相关六个定向文件 60/60，额外页面矩阵 12/12。
- **Advisory**: 无诊断费的 `ready_to_start`、`supplement_pending` 仍缺普通“放弃/结束”入口，属于既有相邻 UX；本轮不扩大修改，记录为后续观察。
- **Visual Follow-up**: 主代理随后取得 10 张模拟器截图，包括真实只读预检理由编辑页；报价摘要数量换行已优化。R7 独立查看截图并评分，U1 以 R7 结论为准。

### Review R7
- **Result**: `pass`（本范围代码及模拟器视觉验收）
- **Evidence**: 全新独立审查逐张查看 10 张截图并复核实现；CP-R1～R7 全部 pass，CP-U1 = 4/5（车主报告 4、门店核对 4、报价/诊断体验 4），无新增 actionable。定向测试 44/44 + 15/15，关键 JS 语法与诊断通过。
- **Advisory**: 展示样本的概况计数与可见列表仅用于布局，不作为真实计数证据；真实计数由同一检查项集合计算且有领域测试。无诊断费的未开工/增项普通放弃入口为既有相邻观察项。
- **Release Checklist**: 真实异常单完整“草稿→确认→发布→微信转发”、真机适配、干净预发库迁移演练仍需在发布前完成；未执行部署、git commit 或生产发布。

### 真实异常单端到端验证（R7 Release Checklist 项）
- **日期**: 2026-12-10
- **工单**: `o_ce74198c-65c0-4ec8-be81-6f4fa33cfc35`｜门店 `s_001`｜车牌 浙A·9T3S77（大众 帕萨特）
- **异常项**: 远近光（现象：近光不亮，怀疑灯泡烧了）
- **执行链路**:
  1. 预检页筛选异常 → 生成理由草稿 → 人工核对发现草稿偏泛（提到仪表报警/电瓶/无法启动，与「近光不亮」不符），**未发布**。
  2. 人工改写为事实一致说明（见下）→ 点「确认理由」→ 报告页 `missingAdvice: []`、`canPublish: true`。
  3. 点「确认并发布报告」→ 报告 v1 发布成功（publishedAt `2026-12-10T03:42:59.981Z`，车主侧展示发布于 2026-12-10 11:42）。
  4. 生成车主分享 token（scope `precheck`，expiresIn 2592000）→ 验证车主只读接口 `GET /api/v1/owner/precheck` 成功（version 1，abnormal 1，advice 长度 110，内部 `stableKey` 已从 owner 输出剔除）。
  5. 模拟器打开车主报告页 → 报告正确加载 → 打开微信分享弹窗 → 用户手动点「发送」→ 弹窗关闭，automator 重连确认回到 `pages/owner/precheck/index`（页面栈单层，无错误）。自动化 `mini.native().shareConfirm()` 本次未生效，改人工点击。
- **改写后理由文本**:
  > 本次检查发现左前大灯近光不亮，夜间行驶时会影响前方照明和车辆被识别。目前只确认近光不亮，还需进一步检查灯泡、线路或开关才能确定原因。建议本次先排查并修复；若暂不处理，夜间或能见度差时用车存在照明不足风险，请尽快安排检查。
- **截图证据**（`.trae/screenshots/customer-precheck-clarity/real-order-flow/`）: `01-advice-draft` / `02-advice-confirmed` / `03-report-before-publish` / `04-report-published-v1` / `05-owner-report-open` / `06-wechat-share-confirm` / `07-wechat-sent`。
- **数据质量观察（记录，未修改）**: 该工单 `ownerRequest`（车主诉求）为历史自动验证文本「自动验证：刹车异响，冷车明显」，与本次异常项「近光不亮」不一致。保留原样，建议后续清洗历史自动验证数据。
- **Release Checklist 更新**: ✅ 真实异常单「草稿→确认→发布→微信转发」完整链路已走通；⏳ 真机适配、⏳ 干净预发库迁移演练仍待发布前完成。未执行部署、git commit 或生产发布。
