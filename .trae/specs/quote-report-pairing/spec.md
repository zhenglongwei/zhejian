# 报告范围与报价配对 - 产品需求文档

## Overview
- **Summary**: 给车主检查报告增加「范围」语义（预检 / 深度诊断 / 增项），报告按范围并列存在、同时有效，不再用 v1/v2 暗示替换；报价发给车主时必须附带一份对应范围的已发布检查报告，由店员确认配对，杜绝「只发报价、不发报告」。
- **Purpose**: 修复报价可脱离检查报告单独发送的漏洞；消除版本号对车主和店员的「旧报告被替换」误导，让不同检查范围的报告各自成立、与对应报价配对。
- **Target Users**: 服务顾问 / 老板（门店端）、车主（车主端）。

## Goals
- `PrecheckReport` 新增 `scope` 字段，取值 `precheck` / `diagnosis` / `supplement`，对应「预检报告」「深度诊断报告（拆检报告）」「增项检查报告」。
- 报告发布时由店员确认范围（系统按当前阶段智能默认），范围固化在报告上；不同范围的报告同时有效，互不替换。
- 所有面向店员和车主的报告标识使用范围标签，不再出现「v1/v2」「新版本」作为报告身份。
- 生成报价车主链接前必须存在至少一份已发布报告；生成时店员可确认/切换附带的报告（默认匹配报价阶段的范围），报告 ID 钉在报价上，车主报价页展示该范围报告。
- 历史 `precheckReportId` 为空的报价，车主查看时回退取「发布时间不晚于报价发出时间」的最近一份已发布报告，不默认取最新，避免替换暗示。
- 保持现有施工、增项、结算、交车边界与权限体系不变。

## Non-Goals
- 不重做报告内容结构、照片证据或处理结论三类文案。
- 不改变报价自身的版本语义（报价确实存在作废旧版，本轮不动报价 V1/V2 文案）。
- 不做报告多版本对比 UI，不做公开案例。
- 不批量回填历史报告的范围（迁移默认 `precheck`，可由重新发布纠正）。
- 不发布生产、不做真机微信转发验证（延续既有约束）。

## Background & Context
- 现有 `PrecheckReport` 只有 `version`，`publish()` 靠内容 diff 递增版本，审计写「报告 vN 已发布」，骨子里暗示新版本替换旧版本。
- `quote.precheckReportId` 已能把一份报告钉在报价上，但创建报价时若无报告则为 `null`；`POST /orders/:id/owner-link` 的 `quote` scope 只校验有无报价，未校验报告是否已发布 → 报价可脱离报告单独发给车主，车主打开报价页看不到任何检查依据。
- 业务实际分阶段：预检 → 预检报告 → 首份报价；深度诊断（含拆检或仪器诊断）→ 深度诊断报告 → 正式报价；增项 → 增项检查报告 → 增项报价。不同范围的报告同时有效。
- 既有 spec `customer-precheck-clarity` 的 FR-11 / AC-4 已确立「报价页展示对应报告」，本次补齐范围语义与强制配对。

## Functional Requirements

### 一、报告范围
- **FR-1**: `PrecheckReport` 新增 `scope` 字段（`precheck` / `diagnosis` / `supplement`），迁移默认 `precheck`，不删除历史数据。
- **FR-2**: 发布报告时可指定 `scope`；缺省按工单阶段推导——尚无报告 → `precheck`；已存在主报价且存在已确认深度诊断/拆检授权 → `diagnosis`；增项上下文 → `supplement`。店员在发布前可见并可修改，最终以发布时选定值为准。
- **FR-3**: 报告快照与对外输出包含 `scope` 及范围中文标签（`scopeLabel`）；不把内部 `version` 作为车主可见的报告身份。
- **FR-4**: 范围随新版本生效；内容未变重新发布时复用最新版及其范围，不产生仅范围不同的空版本。需要纠正范围时，可对最新、尚未被已发出报价钉住的报告更新范围。

### 二、报价与报告强制配对
- **FR-5**: 生成 `quote` scope 车主链接前，工单必须存在至少一份已发布报告，否则拒绝并提示「请先发布车辆检查报告，再将报价发给车主」。`diagnosis`（事前告知）等其他 scope 不强制报告。
- **FR-6**: 生成 `quote` 链接时可传 `reportId` 确认附带报告；缺省取与报价阶段匹配的范围——主报价优先 `diagnosis`、其次 `precheck`；增项报价取 `supplement`，其次主报价对应范围——并将该报告 ID 钉到 `quote.precheckReportId`。传入的 `reportId` 必须属于本工单且已发布，否则拒绝。
- **FR-7**: 车主查看报价时返回配对报告（含范围标签）；历史 `precheckReportId` 为空时回退取「`publishedAt ≤ quote.issuedAt`」的最近一份已发布报告。
- **FR-8**: 门店报价发送区无报告时拦截并引导去预检报告页；有报告时展示「将附带：{范围报告}」供店员确认/切换。

### 三、文案去版本化
- **FR-9**: 门店报告页、报价发送卡片、车主报价页、车主报告页的报告标题与状态均展示范围标签，不展示「v1/v2」「新版本」「已发布 V{n}」等报告版本措辞（报价自身版本与内部草稿版本不在此列）。
- **FR-10**: 后端审计与错误提示使用范围标签（如「车主预检报告已发布」「该理由已随发给车主的报告锁定，新发现请追加检查项并形成新的检查报告」），避免「新版本替换」暗示。

## Non-Functional Requirements
- **NFR-1**: 迁移为 `ALTER TABLE ADD COLUMN ... DEFAULT`，可在现有 MySQL 执行；不破坏既有 278 项测试。
- **NFR-2**: 车主输出不暴露 `version`、内部 `scope` 原始 key 以外的敏感字段；`scope` 仅以中文标签展示。
- **NFR-3**: 幂等：重复生成链接不复制报告或重复计费；已发出报价钉住的报告范围不被后续发布静默改写。
- **NFR-4**: 空状态有明确反馈——门店无报告时引导发布；车主侧历史空报告显示「检查报告即将发布，请联系门店或稍后查看」。

## Constraints
- **Technical**: 原生微信小程序 + Express + Prisma/MySQL；`scope` 文案常量放在前后端共用的 `constants/precheck-report.js`。复用现有 `owner-access-service`、权限与存储签名。
- **Business**: 普通预检免费；深度诊断/拆检不等于普通预检。报告不替代报价确认，不变成维修合同。
- **Dependencies**: 迁移需在现有开发库 apply（此前全新空库 `CREATE DATABASE` 遇 1044，现有库 `ALTER` 预计可行，以执行为准）。

## Assumptions
- `version` 保留用于内部排序与 `@@unique([orderId, version])`，但不再对用户展示为报告身份。
- 同一范围可能存在多次发布（内容更新），配对取该范围最新；跨范围取匹配范围优先。
- 历史报告范围默认 `precheck`；确属深度诊断/增项的历史报告可由门店重新发布纠正，不做批量推断。

## Acceptance Criteria

### AC-1: 无报告不能发报价链接
- **Type**: `rule`
- **Given**: 工单已完成预检但未发布任何检查报告，存在可分享的报价
- **When**: 调用 `POST /orders/:id/owner-link` 生成 `quote` scope 链接
- **Then**: 后端拒绝并返回明确错误（「请先发布车辆检查报告，再将报价发给车主」）；有已发布报告时正常生成
- **Pass Condition**: 无报告 400、有报告 200 均有自动化测试；前端发送区无报告时拦截并引导
- **Evidence**: owner-link HTTP 测试、前端交互测试

### AC-2: 报告范围正确持久化与默认推导
- **Type**: `rule`
- **Given**: 不同阶段工单（首份报告 / 主报价已确认且有诊断授权 / 增项）
- **When**: 发布报告（带或不带显式 scope）
- **Then**: 报告 `scope` 按显式值或推导规则持久化；快照与输出含 `scopeLabel`；店员可覆盖默认值
- **Pass Condition**: 三种推导分支与显式覆盖均有测试；非法 scope 被拒绝
- **Evidence**: precheck-report-service 单测、publish HTTP 测试

### AC-3: 报价链接附带并钉住匹配报告
- **Type**: `rule`
- **Given**: 工单有多份不同范围已发布报告，店员生成报价链接
- **When**: 不传 reportId（默认）或传入 reportId
- **Then**: 默认钉住与报价阶段匹配范围的报告；传入 reportId 时校验归属后钉住；`quote.precheckReportId` 持久化更新
- **Pass Condition**: 默认匹配、显式指定、越权 reportId 拒绝三类均有测试
- **Evidence**: owner-link 与 quote-service 测试

### AC-4: 车主查看报价拿到配对报告与范围标签
- **Type**: `rule`
- **Given**: 报价钉住某份报告；或历史报价 reportId 为空但工单有多份报告（含报价发出后新发布的）
- **When**: 车主打开报价链接
- **Then**: 返回配对报告且含 `scopeLabel`；空 reportId 回退取 `publishedAt ≤ issuedAt` 的最近报告，而非全局最新
- **Pass Condition**: 配对返回、空值回退不取最新均有测试；输出无内部 version 作为身份
- **Evidence**: owner quote API 测试

### AC-5: 全端报告标识去版本化
- **Type**: `rule`
- **Given**: 已发布报告，店员查看报告页/报价发送卡片，车主查看报价页/报告页
- **When**: 渲染报告标题、状态、提示与审计文案
- **Then**: 展示范围标签（预检报告 / 深度诊断报告（拆检报告）/ 增项检查报告），不出现「v1/v2」「新版本」「已发布 V{n}」「报价对应 V{n}」等报告版本措辞
- **Pass Condition**: 静态搜索 pages 与 backend/src 报告相关文案无上述措辞（排除报价版本与内部草稿 version）；相关测试断言同步更新
- **Evidence**: 静态搜索、前端页面测试、后端审计断言

### AC-6: 范围语义不误导
- **Type**: `rubric`
- **Dimension**: 报告并列有效性与措辞诚实感
- **Scale**: 1-5
- **Anchors**: 1 = 仍用 v1/v2 或暗示旧报告被替换，多份报告关系不清；3 = 有范围标签但默认取最新仍暗含替换，或文案残留「版本」；5 = 每份报告有明确范围身份、同时有效，报价与对应范围报告配对清晰，全程无替换暗示
- **Pass Threshold**: >= 4
- **Evidence**: 关键页面截图（报告页、报价发送卡片、车主报价页）+ 独立评审

### AC-7: 迁移与全量回归不破坏既有功能
- **Type**: `rule`
- **Given**: 现有开发库与 278 项测试基线
- **When**: 应用迁移并运行全量测试
- **Then**: 迁移 apply 成功（scope 列存在、历史行默认 precheck）；全量后端测试通过，无回归
- **Pass Condition**: `prisma migrate status` 干净；`npm test` 全绿（含新增用例）
- **Evidence**: 迁移输出、测试输出

## Open Questions
- 无阻塞项：范围取值（预检 / 深度诊断 / 增项）与建模方式（加 scope 字段）已与用户确认。
