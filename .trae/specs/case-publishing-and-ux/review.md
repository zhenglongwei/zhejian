# 案例公开闭环与体验修复 - Independent Review

- [x] CP-R1: 案例汇总、编辑与版本竞争有完整服务端和回归证据
  - **Type**: `rule`
  - **Covers**: AC-1, AC-5
  - **Evidence**: R1 未发现跨店编辑、旧版本发布或重复发布/撤回问题；I-1 修复后 R2/R4 复核通过；408 项测试与真实 v5/v6 闭环。

- [x] CP-R2: 图片归属、打码、公开副本和撤回切断符合隐私要求
  - **Type**: `rule`
  - **Covers**: AC-2, AC-6
  - **Evidence**: 阶段/归属/坐标/EXIF/公开键测试、预发打码与撤回证据；I-2 签名预览经 R2 验证，R4 无回归。

- [x] CP-R3: 文字、车型、项目名和图片均不能绕过当前版本检测
  - **Type**: `rule`
  - **Covers**: AC-3, AC-7
  - **Evidence**: I-1/I-5 修复后全部公开文本叶子进入审核与指纹；风险、超时、旧批次有阻断测试；真实视觉六类及补测有结果摘要。AC-4 的完整样本包和真实不确定样本另列未覆盖。

- [x] CP-R4: 匿名公开投影、门店资质与状态持续有效
  - **Type**: `rule`
  - **Covers**: AC-6, AC-7
  - **Evidence**: I-3/I-4/I-6/I-7 修复后，active/approved、认证店名、城市白名单和 fail-closed 均有测试；R4 未发现新的公开文本绕过。

- [x] CP-R5: 预览与最终公开内容、图片一致且可核对
  - **Type**: `rule`
  - **Covers**: AC-5, AC-8（功能正确性部分；易用性评分见 CP-U1）
  - **Evidence**: I-2 修复后草稿/撤回稿使用独立签名预览；m0 撤回稿 v6 图片 200、82605 字节；真实发布版本与预览一致。

- [ ] CP-U1: 店员可独立完成案例编辑到撤回，长表单和长店名达到易用性门槛
  - **Type**: `rubric`
  - **Covers**: AC-8, AC-9
  - **Scale**: 1-5
  - **Anchors**: 1 = 无法独立完成或频繁误点；3 = 能完成但需反复寻找；5 = 状态清晰、操作顺畅且窄屏无遮挡
  - **Pass Threshold**: >= 4
  - **Evidence**: 真实主流程已走通；320px、键盘聚焦和真实店员评分未完成，R1 标记 UNVERIFIED。

## Review History

### Review R1
- **Result**: `fail`
- **Evidence**: 全新上下文独立 agent 只读审查；相关 5 个测试文件 60/60 通过，Prisma validate 通过；未修改业务文件、未调用真实写接口。
- **Findings**:
  - `I-1` / P1: 车型和费用项目名未进入完整语义审核与内容指纹，但会在公开响应和项目名白名单中出现。
  - `I-2` / P1: 商家公开预览复用匿名图片 URL；草稿、撤回或版本不一致时图片必然可能 404。
  - `I-3` / P2: 公开可见性只检查认证 approved，未检查门店 `status=active`。
- **Gaps**: 干净 MySQL 迁移/回滚、OSS 缓存、跨进程并发检测、320px 真机、双微信号 RBAC、真实店员评分未完成；这些不作为已证实代码缺陷。

### Review R1 Remediation
- **Result**: `ready-for-rereview`
- **I-1**: 车型与全部公开项目名已纳入审核字段和指纹；语义风险批次阻断确认/发布；专项与发布测试通过。
- **I-2**: 商家预览改用独立短期签名图片地址，校验门店/案例/版本/图片；m0 撤回稿真实图片 200，跨店/篡改/过期等测试通过。
- **I-3**: 公开查询、内存可见性和图片读取均要求门店 active；inactive/恢复场景测试通过。
- **Verification**: 专项 55/55，全量 405/405；证据 `test-reports/20261212-main-flow/evidence/case-publishing/backend-full-test-r3.log`。

### Review R2
- **Result**: `fail`
- **Verified**: I-1 指定的车型/项目名漏点已修复；I-2 预览签名未发现伪造、跨店/跨版本、重放越权或原图读取；I-3 已挂载公开入口均检查 active。
- **Findings**:
  - `I-4` / P1: 公开店名回退到可自由编辑的 `Store.name`，改名可绕过案例审核和版本闸门；应只使用认证名称或纳入独立重审。
  - `I-5` / P2: 审核只取顶层 `priceNote`，未覆盖 `amountSummary.priceNote` 回退值。
  - `I-6` / P2: 缺少 `store.status` 时兼容逻辑 fail-open；`case-image-service` 的旧匿名读取器未检查 active（当前未挂载）。

### Review R2 Remediation
- **Result**: `ready-for-rereview`
- **I-4**: 公开名称仅取 `certification.licenseName`（兼容显式 `store.licenseName`），不再回退可编辑昵称；认证查询补充 licenseName。未认证名称时公开名称为空。
- **I-5**: 审核取 `item.priceNote || amounts.priceNote`，并增加字段和指纹回归。
- **I-6**: `isStoreActive` 对缺失状态一律拒绝；旧图片读取器同样要求 active，并补充 inactive/缺失状态测试。
- **Verification**: 专项 56/56，全量 407/407；证据 `test-reports/20261212-main-flow/evidence/case-publishing/backend-full-test-r4.log`。

### Review R3
- **Result**: `fail`
- **Verified**: I-4/I-5/I-6 均修复；未发现新的 P0/P1；公开案例正文、项目名、费用说明和栏目均有本地隐私扫描及完整语义审核。
- **Finding I-7 / P2**: `store.city` 可从自由编辑地址或未审核展示字段提取，恶意文本可随公开门店城市返回。

### Review R3 Remediation
- **Result**: `ready-for-rereview`
- **I-7**: 公开城市不再从 `Store.address`、`store.city` 或 `publicCity` 回退；仅接受显式 `certification.city`，当前无认证城市字段时为空。新增回归，全量 408/408。

### Review R4
- **Result**: `pass`（代码与规则检查点；CP-U1 与环境证据缺口不包含在本次 pass 内）
- **Evidence**: 全新上下文独立复核确认 I-7 已关闭，其余公开叶子未发现可编辑自由文本绕过，I-1～I-6 未见明显回归；定向 4 文件 57/57 通过，无新发现。
- **Remaining Outside Code Gate**: CP-U1 的 320px/键盘/真实店员评分；AC-4 完整样本包与真实不确定样本；干净 MySQL 迁移/回滚、真实 OSS 缓存与跨进程并发；双微信号 RBAC。上述均为未覆盖验证，不是已证实代码缺陷。
