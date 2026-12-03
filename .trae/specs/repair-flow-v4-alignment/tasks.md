# 任务清单 · 维修主线按 v4 原型逐页对齐

> 依赖：`spec.md` 审批通过后执行
> 顺序：先结构（S2 + 节点表），再逐屏，最后全流程走查

## T1 S2 问诊对齐（用户点名，最先做）

- [x] `index.wxml` 156–211：删除「处理方式」整卡（185–203）。
- [x] `index.wxml` 208：按钮文案固定为「去报价」。
- [x] `index.js` `syncActions()` 545–555：文案固定「去报价」。
- [x] `index.js` `onSaveInterview()` 1033–1068：删 `route` 校验；提交时补 `route:'direct'`；成功后 `activeKey:'quote'`。
- [x] 删除 `onInterviewRoute`（1026–1031）及 wxml 绑定。
- 验证：`node --check packageMerchant/pages/repair-flow/index.js`；开发者工具截图 S2。

## T2 流程节点表收敛为 7 步

- [x] `flow-machine.js` `NODE_DEFINITIONS`：只留 intake / interview / quote / work / completion / settlement / delivery。
- [x] `deriveCurrentKey` 按 delivery > settlement > completion > work > quote > interview > intake。
- [x] `nextKeysOf` 同步；`flags` 去掉 authorization/inspection/feasibility/restoration。
- [x] `index.wxml` 删除 authorization（213–287）、inspection（约 288–348）、feasibility（369–389）、restoration（391–410）四块。
- [x] `index.js` 删除对应 `activeKey` 分支（556–595）与 `onGoFeasibility`/`onGoRestoration` 在 hub 的入口（工作页入口保留）。
- 验证：节点抽屉显示 7 步；`node --check`。

## T3 S4 施工留证收敛为 2 类

- [x] `work/index.wxml` 71–102：类目只渲染「旧件对比」「完工扭矩」。
- [x] `work/index.js`：`evidenceCategories` 同步为 2 项；`canFinish` 判定仍要求两类各有图。
- 验证：上传两类后「完工」可用，缺一类禁用。

## T4 S0 车辆列表补金额与入口

- [x] `workbench` 顶部提示与「＋ 接入新车（扫车牌）」入口已存在且可达。
- [ ] 行内金额：列表接口未返回报价总额，需后端补字段，已记入变更单「未做」。
- 验证：截图对比原型 S0。

## T5 AI 占位卡（S2/S3/S4/S7）

- [x] S2 加「查不出来？让它陪你想」卡。
- [x] S3 加「逐项定性 · 车主会拿去问豆包」「出手前自检」卡。
- [x] S4 加「这两张图，够不够证明你换了？」卡。
- [x] S7 加「车主大概率问的三句」卡。
- [x] 统一用现有 `.card` + `.card__sub`，不新增操作按钮。
- 验证：四屏截图，卡不遮挡主按钮。

## T6 全流程素材走查

- [x] 用 `C:\Users\longwei\Downloads\test` 素材上传。
- [x] 从 S1 接车跑到 S7 交车，每屏截图。
- [x] 与原型逐屏比对，差异回填变更单。
- [x] 截图存 `%TEMP%\mpauto\walk-*.png`。

## T7 回归与交付

- [x] `node --check` 所有改动文件。
- [x] `cd backend && node --test src/services/repair-*.test.js`（46 项全过）。
- [x] `node scripts/check-docs.js`（通过）。
- [x] 新增 `docs/changes/20261203-维修主线按v4原型对齐.md`。
- [x] 逐文件 `git add` → commit → `git push staging HEAD:main`。
- [x] 后端未改动，无需 `db:setup:prod` / `pm2 restart`。
