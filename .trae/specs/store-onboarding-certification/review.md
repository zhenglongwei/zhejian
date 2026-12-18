# 门店注册、多店切换与资质认证 - Independent Review

- [x] CP-R1: 有效微信可原子自助注册唯一门店和首个老板；无效票据、参数错误、并发/重试不产生重复数据。
  - **Type**: `rule`
  - **Covers**: AC-1、TR-3.1、TR-3.2
  - **Evidence**: R1 独立审查 pass：事务、jti/DB 幂等、跨店隔离与注册并发未发现绕过。

- [x] CP-R2: 同一微信可关联多店，登录返回有效门店列表；切换签发目标店 token，跨店、停用、解绑、错误身份和旧 epoch 均被隔离或拒绝；第二店邀请与原单店兼容。
  - **Type**: `rule`
  - **Covers**: AC-2、TR-2.1、TR-2.2、TR-6.1
  - **Evidence**: 服务/HTTP、A→B→A 工单隔离、第二店邀请、旧 epoch/跨店拒绝均通过；R2–R5 的登录乱序与首登引导问题已修复，R5 独立确认 AC-2 pass。

- [x] CP-R3: 认证先执照与信用代码占用、后身份证 OCR；占用、不一致、低置信度、无法识别、供应商失败和当前店重试均符合状态与唯一性要求。
  - **Type**: `rule`
  - **Covers**: AC-3、TR-4.1
  - **Evidence**: OCR 15 项、认证服务 6 项及 HTTP 链路通过；R1 F2/F3 已修复，占用先于身份证 OCR、缺失置信度拒绝，R2 确认 fixed。

- [x] CP-R4: 认证不阻断内部生产；未 approved 禁止公开，approved 仍须隐私通过；仅老板可管理证件，响应、预览、日志和审计不泄露内部 key、openid、身份证号或 OCR 原文。
  - **Type**: `rule`
  - **Covers**: AC-4、TR-4.2、TR-5.1、TR-5.2
  - **Evidence**: RBAC/HTTP 公开门禁、内部工单、老板权限、脱敏与专用证件 URL 通过；通用通道隔离经 R1/R2 复核 fixed。

- [x] CP-U1: 注册、多店切换和认证页面路径清晰，状态/错误/重试完整，无跨店缓存残留，符合暖纸墨绿设计。
  - **Type**: `rubric`
  - **Covers**: AC-5、TR-6.2、TR-7.2
  - **Scale**: 1-5
  - **Anchors**: 1 = 无法完成注册/切换/上传；3 = 主流程可完成但状态、错误或缓存反馈不完整；5 = 入驻路径清晰、切换无串扰、认证状态与失败原因明确、上传/重试/隐私提示完整且视觉统一。
  - **Pass Threshold**: >= 4
  - **Evidence**: 门店 devtools 18 项（含资料编辑、非老板只读、三图上传）及 7 张关键截图；首登/重登/乱序由真实 App 启动测试覆盖。R5 独立评分 **4/5**，达到阈值。

- [x] CP-R5: 迁移向后兼容，Prisma 状态正常；后端、HTTP、预检和既有 UI 回归无退化，未验证的真实凭证/真机/部署范围明确。
  - **Type**: `rule`
  - **Covers**: AC-6、TR-1.1、TR-1.2、TR-8.1、TR-8.2
  - **Evidence**: 最终主执行 133/133 单测、HTTP 主链路 20 组/RBAC/入驻 30 项、预检 36、RBAC 12、员工 6 通过；11 个迁移已部署且 validate/status 正常。R5 指定 4 个测试文件 14/14 通过；真实凭证/真机/部署未验证范围已明示。

## Review History

### Review R1
- **Result**: `fail`
- **Evidence**: 全新上下文独立审查只读核对前后端、迁移、测试与截图；语法检查、无副作用测试 21/21、Prisma validate/migrate status 通过。AC-1、AC-6 pass；AC-2/3/4 fail；AC-5 4/5。
- **Findings**:
  - F1 `actionable` / medium：通用图片上传接受 `method=certification`，且通用签名/视图可能给证件 key 签发普通图片 URL，绕过老板专属读取。CP-R4 fail。
  - F2 `actionable` / medium：approved 门店重试时 pending 记录保留信用代码，他店仅把 approved 视为占用，导致占用场景继续身份证 OCR。CP-R3 fail。
  - F3 `actionable` / medium：执照/身份证置信度为 null 时被当作可通过，后续按 1 计算。CP-R3 fail。
  - F4 `actionable` / medium：update schema 的 phone 默认 `''`，只改名称等字段也会清空电话。CP-R1 资料维护回归失败，关联 TR-3.2。
  - F5 `actionable` / medium：FR-10 要求的老板门店资料编辑入口和保存闭环缺失，updateStore 无页面调用。CP-U1 扣分。
  - F6 `actionable` / low：微信变 unbound 时未清旧 user/store/stores；认证慢响应可按最新门店覆盖另一店状态。CP-R2、CP-U1 fail。
- **Recommended Issues**: I-1～I-6，已写入 tasks.md；全部修复并补回归后进入 R2。

### Review R2
- **Result**: `fail`
- **Evidence**: 全新审查员确认 F1–F5 fixed、原 F6 fixed；10 个 JS 语法检查通过，request/session 7/7、通用图片通道 3/3、OCR/权限/视图 21/21。AC-1/3/4/6 pass，AC-2 fail，AC-5 4/5。
- **Finding N1**: `actionable` / medium：两次 force login 缺少响应代际保护，旧 unbound 晚回可清掉新门店，旧 bound 晚回可覆盖新会话。
- **Remediation**: 已 materialize 为 Issue I-6；统一 sessionGeneration 覆盖登录、恢复、注册、邀请、开店和切换，并新增旧 bound/unbound 乱序测试。R3 复核。

### Review R3
- **Result**: `fail`
- **Evidence**: 原始双 force-login 覆盖已 fixed，指定测试 10/10、语法检查通过；审查员以内存 mock 复现两个剩余边界。
- **Finding N2-A**: `actionable` / medium：`app.js` 启动 then/catch 不校验代际，启动 A 的迟到 unbound 可把 B bound 会话改为 unbound 并跳绑定页。
- **Finding N2-B**: `actionable` / medium：token 尚未轮换时，旧 session 401 在新 login pending 期间仍可触发第三次登录，新 unbound 可能清掉 B 会话。
- **Remediation**: 已 materialize 为 Issue I-7；请求记录 authGeneration，启动回调保存 startupGeneration，新增真实 App 启动乱序与延迟 401 测试。R4 复核。

### Review R4
- **Result**: `fail`
- **Evidence**: N2-A/N2-B 原竞态 fixed，指定测试 11/11、附加启动测试 12/12；正常同代际 401 恢复与旧代际 403/upload 拦截验证通过。AC-1/2/3/4/6 pass，AC-5 3/5。
- **Finding N3**: `actionable` / medium：unbound 分支额外推进代际，导致普通首登的 startupGeneration 过期，`authState=unbound` 但不自动进入绑定页。
- **Remediation**: 已 materialize 为 Issue I-8；移除多余推进，新增普通首登 unbound 与 401 后重登 unbound 两条真实 App 回归，并保留 A/B 乱序用例。R5 复核。

### Review R5
- **Result**: `pass`
- **Evidence**: 全新独立终审确认 N3 fixed；普通首登 unbound、401 后重登 unbound、A/B 乱序三者同时成立。指定 4 个测试文件 14/14，app/auth/request/启动测试语法检查通过。
- **Checkpoint Results**: CP-R1 `pass`；CP-R2 `pass`；CP-R3 `pass`；CP-R4 `pass`；CP-U1 `pass`，独立评分 **4/5**；CP-R5 `pass`。
- **Findings**: actionable `none`；advisory `none`。
- **AC**: AC-1～AC-4、AC-6 `pass`；AC-5 `pass`（4/5，达到 >=4）。
- **Remaining Limits**: 真实微信 code2Session、真实阿里云 OCR/OSS、真机、预发/生产部署和 git commit 未验证；最后一次 devtools 因 9420 关闭且 CLI EPERM 未复跑，但此前门店 18、RBAC 12、员工 6、预检 36 已通过，最终会话改动由真实 App 启动/请求测试覆盖。这些均不阻断本轮验收。
