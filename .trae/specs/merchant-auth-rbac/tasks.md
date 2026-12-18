# 门店真实登录与角色权限 - 实施计划

## Task 1: 建立集中权限定义与后端默认拒绝中间件
- **Status**: `completed`
- **Completion Evidence**:
  - 新增 `backend/src/domain/permissions.js` 和 `require-permission.js`，所有商户业务路由已挂接权限。
  - `permissions.test.js` 2/2 通过；`rbac-http.js` 验证师傅禁止项 403、顾问不可管理员工、老板可管理、兼岗并集及降权。
  - 原有 20 组 HTTP 集成在顾问身份下全部通过。
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 新增后端权限域定义，统一角色别名、合法角色、角色到权限映射和 `can()`。
  - 新增 `requirePermission(permission)`，基于 `req.auth.roles` 取并集；未登记权限默认拒绝并返回 403/FORBIDDEN。
  - 在商户路由按操作挂接权限，读取接口统一 `order:read`，上传/OCR/VIN 使用 `precheck:write` 或对应业务写权限。
  - 保持 mock 身份走同一权限计算，不再因 mock 绕过业务授权。
- **Acceptance Criteria Addressed**: AC-1, AC-7
- **Test Requirements**:
  - `rule` TR-1.1: 三种角色及兼岗的权限映射单元测试全部符合规格，未知角色/未知权限默认拒绝。
  - `rule` TR-1.2: 师傅调用报价、结算、员工管理等禁止接口返回 403，且订单数据不发生变化；顾问不能管理员工；老板可进入对应业务服务。
- **Notes**: 路由权限与业务状态校验分离；403 先于具体工单业务校验，避免通过错误差异探测数据。

## Task 2: 员工邀请码数据模型、迁移与绑定链路
- **Status**: `completed`
- **Completion Evidence**:
  - 新增 `EmployeeInvite` 及迁移 `20261207150000_employee_invites`，经用户授权已在本地 MySQL 成功执行，未改动旧员工字段。
  - 专属码规范化后仅存 SHA-256，24 小时有效；事务条件更新保证一次性消费，全局码兼容保留。
  - `employee-service.integration.test.js` 覆盖发码、错误员工、成功绑定、重复使用、审计不泄密；82 项后端测试全部通过。
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 为 `Employee` 增加 `updatedAt`，新增 `EmployeeInvite` 模型及关系：关联员工、码哈希、到期/使用/撤销时间、创建人、时间。
  - 生成向后兼容 SQL 迁移，不删除现有员工、openid 或全局绑定码配置。
  - 重构绑定服务：先验证 bindTicket 和限流，再接受有效专属码或全局码；专属码核对员工编号、门店、有效期、使用状态及员工状态，成功后事务绑定并消费。
  - 并发条件更新保证一个邀请码最多使用一次、一个微信只能绑定一个员工；绑定成功写审计且不记录敏感明文。
- **Acceptance Criteria Addressed**: AC-2, AC-3, AC-7
- **Test Requirements**:
  - `rule` TR-2.1: 专属码成功、重复使用、过期、员工不匹配、停用员工、错误码和全局码兼容测试通过。
  - `rule` TR-2.2: 数据库只保存 SHA-256 码哈希；并发两次消费最多一次成功，绑定审计不含明文码/openid。
  - `rule` TR-2.3: Prisma schema 校验和迁移 SQL 静态检查通过；经用户确认后本地 migrate deploy 成功且旧员工数据保留。

## Task 3: 员工管理服务、老板接口与最后老板保护
- **Status**: `completed`
- **Completion Evidence**:
  - 新增员工列表、创建、更新、解绑、邀请码接口及 Zod 参数校验；响应不含 openid/unionid/codeHash。
  - 实现自我停用/解绑/移除老板保护和最后启用老板约束；所有变更写审计。
  - 集成测试验证角色更新、停用后会话 401、兼岗及多老板场景；RBAC HTTP 验证非老板管理接口 403。
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 新增员工管理 schema/service/routes：列表、创建、更新姓名/角色、启停、解绑、创建/重新生成邀请码。
  - 员工列表不返回敏感字段；手机号仅老板可见，基础名单保留 id/name/roles 供派工。
  - 事务内实现自我保护和最后启用老板约束；停用/解绑不删除历史记录。
  - 员工新增、更新、启停、解绑、发码和绑定成功写审计；重置旧邀请码使其失效。
- **Acceptance Criteria Addressed**: AC-2, AC-4, AC-7
- **Test Requirements**:
  - `rule` TR-3.1: 老板可增改员工、兼岗、启停、解绑和发码；非老板所有员工管理接口 403。
  - `rule` TR-3.2: 自我停用/解绑/移除老板及最后老板降级/停用被拒绝；第二个老板存在时正常操作。
  - `rule` TR-3.3: 角色变更后旧 token 权限立即变化，停用/解绑后旧 token 返回 401，重新登录角色最新。
  - `rule` TR-3.4: 员工管理审计覆盖所有动作，历史工单 actorName 不被改写。

## Task 4: 前端统一权限工具与登录态处理
- **Status**: `completed`
- **Completion Evidence**:
  - 小程序权限常量与后端矩阵一致；`rolesOf` 区分显式空角色和旧缓存，未知/空角色默认拒绝。`miniprogram-permissions.test.js` 覆盖 tech 别名、兼岗、未知角色、空角色及旧缓存兼容。
  - `request-auth.test.js` 2/2 通过：403 仅触发会话权限刷新、不重放写请求且保留 token；401 重新登录并仅重试一次，登录接口自身不循环。
  - devtools 9 项角色回归通过；师傅直接进入报价页/员工管理被拦截，老板保留报价与诊断授权。
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 新增小程序权限常量与 `can/canAny/rolesLabel` 公共方法，兼容 `technician/tech` 和 mock 兼岗。
  - 在 app 登录保存、恢复会话和 mock 切换时规范化 roles；提供刷新最新会话能力，403 不清登录态。
  - 调整请求层：401 才重登，403 抛出 `FORBIDDEN`；统一无权限提示，避免登录接口循环。
  - 各页面在 onShow、订单加载和操作前按最新角色计算权限；直接导航到受限页面时显示无权限状态并阻止写操作。
- **Acceptance Criteria Addressed**: AC-2, AC-5, AC-7
- **Test Requirements**:
  - `rule` TR-4.1: 权限纯函数测试覆盖单角色、多角色、未知角色和 tech 别名。
  - `rule` TR-4.2: devtools 中角色切换后 onShow 权限立即变化；403 不清 token、不跳绑定页；401 仍走重新登录。
  - `rule` TR-4.3: 师傅直接打开报价编辑/结算/员工管理不能提交；顾问直接打开员工管理被拦截。

## Task 5: 按角色收敛小程序业务入口
- **Status**: `completed`
- **Completion Evidence**:
  - 工作台、工单详情、预约、预检、报价、确认、结算、交车、案例和我的页面均已按最新角色计算权限，操作方法内部再次校验。
  - 师傅保留接车、预检、施工、质检和交车；无报价/确认/诊断授权/结算/无费结束/案例公开/员工管理。报价页修复无报价单时 `readOnly=null`，并只读展示已确认报价真实明细；预检无写权限时整体只读。
  - `rbac-verify.cjs` 9/9、`rbac-visual-verify.cjs` 5/5 通过；截图核对报价、确认、结算只读态和交车保留入口。
- **Priority**: high
- **Depends On**: Task 4
- **Description**:
  - 工作台/工单详情按权限显示新建、预检、报价、确认、诊断授权、派工、施工、质检、结算、结束和交车动作。
  - 预检允许三类角色编辑；报价编辑、车主确认、结算、案例公开分别做页面级和按钮级控制。
  - 案例列表/详情对师傅只读；“我的”显示全部角色，员工管理仅老板可见。
  - 保留原有只读查看和历史数据展示，避免无权限用户无法理解施工依据。
- **Acceptance Criteria Addressed**: AC-5, AC-7
- **Test Requirements**:
  - `rule` TR-5.1: 师傅无报价/结算/结束/案例公开入口，但有接车、预检、施工、质检入口；顾问无员工管理；老板保留全部入口。
  - `rule` TR-5.2: 兼岗员工同时获得对应入口，操作仍记录实际员工；现有只读锁定单行为不回归。

## Task 6: 老板员工管理页面与一次性绑定码交互
- **Status**: `completed`
- **Completion Evidence**:
  - 员工页支持列表、新增、角色多选、编辑、启停、解绑、真实邀请码弹窗与复制；非老板仅见无权限空态，方法入口再次校验。
  - `employee-manage-verify.cjs` 6/6 通过：UI 新增兼岗、真实发码并复制、编辑为师傅、UI 解绑、UI 停用、列表截图；响应和弹窗不含 openid/codeHash。
  - **Rubric TR-6.3**: 4/5。理由：信息层级、暖纸/墨绿设计、角色说明、危险确认和一次性凭据提示完整；主要不足是邀请码有效期使用固定“24 小时”文案而未展示精确到期时间，故未给 5 分。证据为 `employee-invite.png`、`employees-list.png` 和实际交互断言。
- **Priority**: medium
- **Depends On**: Task 3, Task 5
- **Description**:
  - 在 `pages/mine` 增加员工管理入口并注册新页面，保持现有暖纸/墨绿设计和自定义导航。
  - 实现员工列表、角色多选、新增/编辑、启停、解绑确认及邀请码弹窗（员工编号、明文码、有效期、复制）。
  - 已绑定员工显示微信已绑定状态；邀请码仅生成后展示一次，重新生成需明确旧码失效。
  - 补充 services/api.js 员工接口和错误提示；未绑定员工可在“我的”继续使用员工编号+专属码绑定。
- **Acceptance Criteria Addressed**: AC-3, AC-5, AC-6
- **Test Requirements**:
  - `rule` TR-6.1: devtools 完成新增师傅、选择角色、生成并复制邀请码、编辑角色、解绑和停用流程；刷新后状态与后端一致。
  - `rule` TR-6.2: 非老板直接进入员工管理页只看到无权限提示且无管理请求成功；邀请码弹窗不展示 openid/哈希。
  - `rubric` TR-6.3: 员工管理可用性与视觉一致性；scale 1-5；anchors 1=无法完成主要流程，3=可用但状态/反馈不完整，5=列表清晰、操作完整、危险确认明确且符合设计；threshold >=4；证据为截图和交互记录。

## Task 7: 全量回归、迁移验证与独立审查
- **Status**: `completed`
- **Completion Evidence**:
  - R4 终审时 `npm test` 100/100 通过（含权限、邀请码并发、会话纪元、请求 403/401、审计与既有业务）；`npm run test:http` 原有 20 组主链路和完整 RBAC HTTP 矩阵全部通过。
  - `precheck-verify.cjs` 36/36 通过；最终 `rbac-verify.cjs` 12/12、`rbac-visual-verify.cjs` 5/5、`employee-manage-verify.cjs` 6/6 通过。18 个关键 JS `node --check`、13 个 WXML 标签配对及关键 JSON 解析通过。
  - `prisma migrate status` 最终显示 9 个迁移均已执行、schema up to date；`prisma validate` 通过。本地旧员工、角色和微信字段未删除，历史 HTTP 订单读取正常。生产禁止 mock、JWT 至少 32 字符的启动约束仍保留。
  - 审计集成测试验证新增/更新/发码/解绑/绑定成功，审计不含明文码/openid；员工响应不含 openid/unionid/codeHash。真实微信凭证、真机与部署不在本任务验收环境内。
- **Priority**: high
- **Depends On**: Task 2, Task 3, Task 5, Task 6
- **Description**:
  - 扩充鉴权、员工服务、权限矩阵和小程序启动测试；更新 devtools 回归以使用明确的老板/顾问/师傅身份。
  - 运行后端单测、HTTP 集成、JS/WXML 检查和原有 36 项以上 devtools 流程。
  - 经用户确认后执行本地迁移；使用真实 MySQL 验证旧数据、邀请码和会话失效。
  - 核对敏感日志、响应字段和审计；独立只读审查另在 Review 阶段执行并闭环。
- **Acceptance Criteria Addressed**: AC-1–AC-7
- **Test Requirements**:
  - `rule` TR-7.1: 全部新增与既有自动化测试通过，HTTP 20 组主链路不回归。
  - `rule` TR-7.2: 迁移后旧员工、角色、微信绑定和历史工单可读取；生产 mock 禁用和 JWT 密钥约束保持有效。
  - `rule` TR-7.3: 员工新增、更新、发码、解绑和绑定成功均有审计；审计、员工响应和邀请码数据不含明文绑定码、openid/unionid 或 codeHash，历史工单 actorName 不由员工资料更新改写。
- **Notes**: 独立审查及其发现闭环由 `review.md` 的 CP-R7、CP-U2 和 Review Issues 跟踪，不作为实现者自测完成条件。

## Issue I-1: 解绑后旧 JWT 立即失效
- **Status**: `completed`
- **Completion Evidence**: `requireMerchant` 与 `currentSession` 在 jwt 模式要求员工存在、启用且 wechatOpenId 非空；mock 身份不受影响。中间件测试验证解绑旧 token 401、重绑恢复，`currentSession` 同步验证；97 项后端测试通过。
- **Priority**: high
- **Depends On**: Task 3
- **Discovered By**: Review R1 / F-01
- **Description**:
  - JWT 模式除员工 active 外，还必须验证当前员工已绑定微信；mock 模式继续使用 x-employee-id，不要求 openid。`currentSession` 使用同一口径。
- **Acceptance Criteria Addressed**: AC-2
- **Test Requirements**:
  - `rule` TR-I-1.1: 真实 JWT 员工解绑后旧 token 调业务接口和 session 均为 401；重新绑定后新 token 恢复，停用/降权原测试不回归。

## Issue I-2: 全局码绑定与审计原子化并补齐失败限流
- **Status**: `completed`
- **Completion Evidence**: 全局码条件更新与审计同事务；测试用 Prisma 中间件强制审计失败并确认 openid 回滚。已绑定微信/员工、停用员工及条件更新失败均计入限流；8 次失败后第 9 次 429，成功路径保持可用。另修复 `conflict(message, code)` 稳定错误码未生效的问题。
- **Priority**: medium
- **Depends On**: Task 2
- **Discovered By**: Review R1 / F-02、F-04
- **Description**:
  - 全局码绑定的条件更新和审计放入同一事务；已绑定微信、员工停用/不存在等失败路径统一计入限流，不泄露员工是否存在。
- **Acceptance Criteria Addressed**: AC-3、AC-7
- **Test Requirements**:
  - `rule` TR-I-2.1: 全局绑定成功写审计；审计失败时员工绑定回滚；连续失败达到阈值返回 429，成功清理计数。

## Issue I-3: 401 仅自动重放安全请求
- **Status**: `completed`
- **Completion Evidence**: 仅 GET/HEAD 或显式 `allowAuthRetry` 可在重登后重试；POST 结算 401 只重登一次、不重放，GET 重试一次，skipAuth 登录请求不循环。`request-auth.test.js` 通过。
- **Priority**: high
- **Depends On**: Task 4
- **Discovered By**: Review R1 / F-03
- **Description**:
  - 只有 GET/HEAD 或显式 `allowAuthRetry` 的请求可在重登后重试；POST/PATCH/DELETE 401 重登后返回原错误，由用户确认后主动重试。
- **Acceptance Criteria Addressed**: AC-5
- **Test Requirements**:
  - `rule` TR-I-3.1: 测试证明 GET 401 重试一次，POST 结算/报价等 401 不重放，登录接口仍不循环。

## Issue I-4: 报价异步回填使用最新角色
- **Status**: `completed`
- **Completion Evidence**: 报价响应返回时重新 `refreshPermissions`，再计算 readOnly/canWrite/canAuthorize。devtools 延迟响应竞态实测：顾问发起请求后降为师傅，响应后仍为只读且无写/授权能力。
- **Priority**: low
- **Depends On**: Task 5
- **Discovered By**: Review R1 / F-05
- **Description**:
  - 报价订单响应返回时重新读取权限，异步期间发生降权不得恢复 `canWrite/canAuthorize`。
- **Acceptance Criteria Addressed**: AC-5
- **Test Requirements**:
  - `rule` TR-I-4.1: 延迟订单响应期间从顾问降为师傅后，最终 readOnly=true、canWrite=false、canAuthorize=false。

## Issue I-5: 上传接入统一 401/403 会话处理
- **Status**: `completed`
- **Completion Evidence**: 上传失败统一经过 403 权限刷新和 401 重登恢复；`_isUpload` 禁止自动重放。请求层测试验证上传 403 不清 token、刷新一次，401 重登但只调用一次 `uploadFile`。
- **Priority**: medium
- **Depends On**: Task 4
- **Discovered By**: Review R1 / F-06
- **Description**:
  - `upload()` 复用 401 重登和 403 会话刷新逻辑；上传请求本身不自动重放，避免重复创建照片或 OCR 写操作。
- **Acceptance Criteria Addressed**: AC-5、AC-7
- **Test Requirements**:
  - `rule` TR-I-5.1: 上传 403 刷新角色且不清 token；401 触发重新登录但不重放 uploadFile，错误信息保持可展示。

## Issue I-6: 补齐角色矩阵与老板保护的自动化证据
- **Status**: `completed`
- **Completion Evidence**: `rbac-http.js` 覆盖师傅全部允许写端点（非 401/403 即进入参数/业务校验）及顾问/老板敏感写端点；顾问公开隐私已通过案例返回 200。老板服务新增事务内当前老板复核与全员工行锁，并发互相降级仅一个成功且始终保留老板，已降权旧请求不能重新提权；自我保护与第二老板场景通过。
- **Priority**: medium
- **Depends On**: Task 1、Task 3
- **Discovered By**: Review R1 / AC-1、AC-4 证据缺口
- **Description**:
  - 扩展 RBAC HTTP：师傅允许的建单/预检/预约/派工/施工/质检/交车路径进入业务校验而非 403；顾问/老板允许项与案例公开成功路径有证据；验证最后“其他老板”降级/停用拒绝及第二老板存在时成功。
- **Acceptance Criteria Addressed**: AC-1、AC-4
- **Test Requirements**:
  - `rule` TR-I-6.1: 矩阵测试区分“已授权进入业务校验”和 403，覆盖所有权限；最后老板保护测试覆盖目标为其他老板的场景。

## Issue I-7: 补齐邀请码失败路径与兼岗前端实测
- **Status**: `completed`
- **Completion Evidence**: 集成测试覆盖停用员工有效旧邀请、已绑定员工邀请拒绝；RBAC devtools 12/12 通过，其中顾问兼岗实际 quoteWrite/casePublish=true、employeeManage=false，老板兼岗 employeeManage/quoteWrite 均为 true。
- **Priority**: low
- **Depends On**: Task 2、Task 5
- **Discovered By**: Review R1 / AC-3、AC-5 证据缺口
- **Description**:
  - 自动化覆盖停用员工码、已绑定微信拒绝、错误码限流；devtools 兼岗不再只检查数组长度，实际验证顾问报价入口与老板员工管理并集。
- **Acceptance Criteria Addressed**: AC-3、AC-5
- **Test Requirements**:
  - `rule` TR-I-7.1: 上述失败路径有断言；兼岗页面实际 `perm.quoteWrite=true`、`perm.employeeManage=false`，切换为老板兼岗后员工管理可见。

## Issue I-8: 用会话纪元彻底撤销历史 JWT
- **Status**: `completed`
- **Completion Evidence**: 新增 `Employee.authEpoch` 与迁移 `20261207170000_employee_auth_epoch`，经用户授权在 zhejian_m0 成功执行并生成 Prisma Client。新 JWT 携带 epoch；解绑、启停和绑定成功递增。中间件测试证明旧 token 解绑后即使重新绑定仍 401，停用/启用后旧 token 同样失效，新 epoch token 正常；99 项后端测试通过。
- **Priority**: high
- **Depends On**: Issue I-1
- **Discovered By**: Review R2 / R2-01
- **Description**:
  - Employee 新增 `authEpoch`（默认 0），JWT 写入并比对该值；解绑、停用、重新启用和重新绑定均轮换 epoch，确保旧 token 在重新绑定后不会复活。mock 不校验 epoch/openid。
- **Acceptance Criteria Addressed**: AC-2
- **Test Requirements**:
  - `rule` TR-I-8.1: 旧 token 解绑后 401；即使重新绑定同一或新微信，旧 token 调业务/session 仍 401，新登录 token 正常；停用/启用同样不复活旧 token。

## Issue I-9: 补齐全局绑定不可用时的失败计数
- **Status**: `completed`
- **Completion Evidence**: 全局码未配置的 503 分支也记录失败；测试连续 8 次 BIND_DISABLED 后第 9 次返回 429，专属码成功路径不受影响。
- **Priority**: low
- **Depends On**: Issue I-2
- **Discovered By**: Review R2 / R2-02
- **Description**:
  - 未配置全局码时，先对已经过票证和限流校验的失败尝试计数，再返回 503；配置不可用与凭据错误的响应语义保持清楚。
- **Acceptance Criteria Addressed**: AC-3
- **Test Requirements**:
  - `rule` TR-I-9.1: 连续错误专属码在全局码未配置时仍累计，达到阈值返回 429；合法专属码成功不受影响。

## Issue I-10: 会话空角色保持默认拒绝
- **Status**: `completed`
- **Completion Evidence**: `sessionView` 直接规范化数据库 roles，空角色返回 `roles: []`、`role: ''`、“未分配角色”；测试明确断言不再回退 advisor。
- **Priority**: low
- **Depends On**: Task 1
- **Discovered By**: Review R2 / R2-03
- **Description**:
  - `sessionView` 不再把空 roles 回退为 advisor；返回空数组、空 role 和无角色文案，由前端默认拒绝。
- **Acceptance Criteria Addressed**: AC-1、AC-2
- **Test Requirements**:
  - `rule` TR-I-10.1: 空角色员工 sessionView.user.roles=[]、role=''，权限判断为 false。

## Issue I-11: 统一 mock 与 jwt 的 session 绑定校验
- **Status**: `completed`
- **Completion Evidence**: `currentSession` 仅 jwt 模式要求 openid；测试 mock 下无 openid 的 u_001 成功，jwt 解绑状态返回 401，epoch 由经过 requireMerchant 的路由统一比对。
- **Priority**: low
- **Depends On**: Issue I-1
- **Discovered By**: Review R2 / R2-04
- **Description**:
  - `currentSession` 仅在 jwt 模式要求 wechatOpenId；mock 仍允许演示员工读取会话，同时继续校验 active 和门店。
- **Acceptance Criteria Addressed**: AC-7
- **Test Requirements**:
  - `rule` TR-I-11.1: mock 下无 openid 的 u_001 session 成功；jwt 下无 openid/epoch 不匹配返回 401。

## Issue I-12: 按数据库真实 ID 执行自我与最后老板保护
- **Status**: `completed`
- **Completion Evidence**: 自我判断统一小写比较，目标和老板计数均使用查得的 `current.id`；当前老板复核同样兼容 ID 大小写变体。测试用老板 ID 全大写验证停用、降权、解绑均拒绝且数据不变；并发最后老板测试继续通过。
- **Priority**: high
- **Depends On**: Issue I-6
- **Discovered By**: Review R3 / R3-01
- **Description**:
  - 修复 MySQL 主键大小写不敏感与 JS 严格比较不一致导致的自我保护绕过。
- **Acceptance Criteria Addressed**: AC-4
- **Test Requirements**:
  - `rule` TR-I-12.1: 自身 ID 任意大小写变体不能停用/降权/解绑；唯一老板不能通过变体把自己计为其他老板。

## Issue I-13: 封闭 /session 二次读取的续签竞态
- **Status**: `completed`
- **Completion Evidence**: `requireMerchant` 将已验证 authEpoch 传入 `currentSession`，二次读取后比对同一纪元和 openid；测试将第二次读取 epoch 递增，确认 401。
- **Priority**: high
- **Depends On**: Issue I-8
- **Discovered By**: Review R3 / R3-02
- **Description**:
  - /session 不得在中间件校验后的两次查询间隙接受已撤销纪元并续签。
- **Acceptance Criteria Addressed**: AC-2
- **Test Requirements**:
  - `rule` TR-I-13.1: 两次查询间 epoch 变化时 /session 401，不签发新 token。

## Issue I-14: 处理 session 员工删除竞态并补历史姓名断言
- **Status**: `completed`
- **Completion Evidence**: `currentSession` 先判空再读 openid，删除竞态返回 401；审计测试创建历史 actorName 后给员工改名，确认历史记录仍为旧姓名。
- **Priority**: low
- **Depends On**: Issue I-13、Task 3
- **Discovered By**: Review R3 / R3-03 与 advisory
- **Description**:
  - 消除空员工 TypeError，并补齐 TR-3.4 的历史操作人姓名证据。
- **Acceptance Criteria Addressed**: AC-2、AC-7
- **Test Requirements**:
  - `rule` TR-I-14.1: 二次读取员工为 null 时 401 而非 500；员工改名后历史审计 actorName 保持不变。
