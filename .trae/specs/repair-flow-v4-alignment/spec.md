# 维修主线按 v4 原型逐页对齐

> 状态：待审批
> 日期：2026-12-03
> 真源：`.trae/prototypes/repair-flow-v4.html`（门店 S0–S7 / 车主 O0–O5）
> 冲突口径：原型优先；与业务规则冲突时改业务规则、后端配合原型（用户明确要求）
> 上游：`docs/changes/20261203-维修主线v4业务与后端口径.md`

## 1. 目标

1. 门店端 8 屏（S0 车辆列表、S1 接车、S2 问诊、S3 报价、S4 施工、S5 竣工、S6 结算、S7 交车）逐屏与原型一致：结构、字段、按钮、状态、文案。
2. 车主端 6 屏（O0 接车确认、O1 报价确认、O2 进度、O3 完工、O4 结算、O5 交车）同源核对。
3. 用 `C:\Users\longwei\Downloads\test` 的 33 张实拍素材，在微信开发者工具里从 S0 建档开始跑完整流程，逐屏截图比对后再修。

## 2. 现状差异（已核实）

### 2.1 S2 问诊（用户点名）

- 现状：[index.wxml](file:///c:/Users/longwei/WeChatProjects/zhejian/packageMerchant/pages/repair-flow/index.wxml#L185-L203) 有「处理方式：可直接报价 / 需要拆检确认」二选一，`onSaveInterview` 强制校验收 `route`（[index.js](file:///c:/Users/longwei/WeChatProjects/zhejian/packageMerchant/pages/repair-flow/index.js#L1044-L1047)）。
- 原型：S2 没有分流选择，只有「去报价」一个出口（原型 562–611 行）；拆检授权在 S3 报价单的「授权委托书」里按单发起。
- 结论：删除该卡与 `route` 校验，保存后固定进 `quote`。前端仍向接口传 `route:'direct'` 以满足后端既有校验，不改后端。

### 2.2 流程节点表

- 现状：`flow-machine.js` 有 11 个节点（含 authorization / inspection / feasibility / restoration），节点抽屉显示「11 步」。
- 原型：门店只有 7 个阶段（S1–S7）；变更单明确写「去掉独立的诊断授权屏，它变成报价单第一行的检测费」（原型 359 行）。
- 结论：`NODE_DEFINITIONS` 收敛为 intake / interview / quote / work / completion / settlement / delivery；`deriveCurrentKey`、`nextKeysOf`、`flags` 同步简化。

### 2.3 遗留屏

- 现状：`index.wxml` 仍保留 authorization（213–287）、inspection（约 288–348）、feasibility（369–389）、restoration（391–410）四块；节点抽屉可见。
- 结论：节点表收敛后这四块不可达，随本 spec 一并删除；`onGoFeasibility` / `onGoRestoration` 保留给「修不了 → 复原交付」链路。对应 JS 里 authorization/inspection 表单态暂保留不删（避免一次改动面过大），仅保证无入口。

### 2.4 S4 施工留证

- 现状：`work/index.wxml` 每个施工项 6 类留证（before / oldPart / newPart / assembly / torque / finish）。
- 原型：每个活 2 张（旧件对比 + 完工扭矩），技师拍（原型 794–824 行）。
- 结论：留证类目收敛为 2 类，保留既有后端 `evidence` 结构下的 `oldPart`、`torque` 两个 key，其余类目不再渲染。

### 2.5 AI 卡片缺失

- 原型 S2「查不出来？让它陪你想」、S3「逐项定性」「出手前自检」、S4「这两张图够不够证明你换了」、S7「车主大概率问的三句」均未实现。
- 结论：本轮只做结构与文案对齐，AI 卡片先按原型放置静态占位（不接模型），避免阻塞主流程验收；接入模型单开 spec。

### 2.6 S0 车辆列表

- 原型每行有：车牌 / 车型 + 里程 / 「卡在谁那里」状态 / 金额 四要素，另有「＋ 接入新车（扫车牌）」。
- 现状：缺金额列；接入新车入口待核（截图未露出）。
- 结论：补齐金额与入口的显隐规则，文案按原型。

## 3. 目标结构

门店节点：`intake → interview → quote → work → completion → settlement → delivery`。
- 复原：从 `work` 页「修不了 → 复原交付」进入 `feasibility`/`restoration` 子页，完成后直接到 `delivery`，不占主节点。
- 诊断授权：不再有独立节点，只存在于 S3 报价页「授权委托书」卡。

## 4. 逐页改造

| 屏 | 文件 | 改动 |
| --- | --- | --- |
| S0 | `packageMerchant/pages/workbench/*` | 行内补金额；接入新车入口按原型；顶部提示改「今天在修 N 台。每行告诉你卡在谁那里，不用记。」 |
| S1 | `repair-flow/index.wxml` intake 段 | 与原型 475–560 对齐：5 张连拍、随车物品默认全在、委托书单入口、AI 开关；已完成态只读 |
| S2 | `index.wxml` interview 段、`index.js` | 删「处理方式」卡；删 `onInterviewRoute` 与 route 校验；按钮「去报价」；补「查不出来？让它陪你想」占位卡 |
| S3 | `repair-flow/quote/index.wxml` | 已有三档价格 + 授权委托书；补「逐项定性」「出手前自检」两张占位卡；按钮文案对齐「推送报价单给车主」 |
| S4 | `repair-flow/work/index.wxml` | 留证 2 类；补「留证体检」占位卡；派工单字段与原型一致 |
| S5 | `repair-flow/final/index.*` | 3 个必勾 + 路试 + 合格证有/无声明 |
| S6 | `repair-flow/final` 或 settlement 段 | 材料/工时/加工/诊断四分项；门店收款 |
| S7 | `repair-flow/delivery/index.*` | 一次签字合并四件事；质保、旧件、未修清单 |
| O0–O5 | `pages/album/repair-progress/index` | 第二轮同源核对 |

## 5. 状态矩阵自检（交付前必填）

每屏列出：输入框 disabled/可输入、按钮显示/隐藏/禁用、上传与删除入口、同一信息渲染点数量。S2 至少覆盖：未保存 / 已保存 / 锁定 / 已有下游记录 四态。

## 6. 测试与验证

1. 素材：`C:\Users\longwei\Downloads\test`（机油、新机油、机油液位、滤芯、底盘 1-2、悬挂、定位、灯光、雨刮、喷漆效果、文风等）。
2. 工具：微信开发者工具自动化端口 9420；`%TEMP%\mpauto` 下 `nav.js` / `act.js` / `scroll2.js`；上传用 `mini.mockWxMethod('chooseMedia'|'chooseImage', …)` 指向本地素材。
3. 路线：S0 新建工单 → S1 连拍 5 张（外观 4 + 仪表盘 1）+ 委托书 → S2 填问诊 → S3 建三档报价 + 授权 → S4 每项 2 张留证 + 完工 → S5 三项自检 → S6 收款 → S7 交车。
4. 每屏截图与原型对照，差异写回本 spec 的差异表；改完再截一次。
5. 回归：`node --check`；`cd backend && node --test src/services/repair-*.test.js`；`node scripts/check-docs.js`。

## 7. 本轮不做

- AI 卡片接模型（先占位）。
- 案例托管（S7 后）与公开页。
- 车主端 6 屏的深度改造（第二轮）。

## 8. 审批点

- 是否同意「删掉问诊分流 + 节点表收敛为 7 步」这一结构性改动。
- 是否同意 AI 卡片本轮只放占位、不接模型。
- 是否同意施工留证从 6 类收敛为 2 类。
