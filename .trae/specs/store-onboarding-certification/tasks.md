# 门店注册、多店切换与资质认证 - 实施计划

## Task 1: 多店数据模型与兼容迁移
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 将 `Employee.wechatOpenId @unique` 调整为 `@@unique([storeId, wechatOpenId])`，保留 openid 字段和现有数据。
  - 新增门店联系/资料字段与 `StoreCertification`：状态、三张证件存储键、OCR 主体/法人/信用代码/姓名/置信度、失败原因、提交/通过时间和审计时间。
  - 增加信用代码唯一约束或经事务验证的占用机制；确认迁移前无重复 openid/信用代码。
- **Acceptance Criteria Addressed**: AC-2、AC-3、AC-6
- **Test Requirements**:
  - `rule` TR-1.1: Prisma validate 通过；迁移 SQL 不删除员工/openid/工单，本地执行前后 `s_001`、员工数、openid 数、订单与审计数一致。
  - `rule` TR-1.2: 同一 openid 可存在于不同 store，但同店重复 openid 被数据库拒绝；认证信用代码跨店唯一、当前店可重试。
- **Completion Evidence**: 迁移前基线 1 店/6 员工/0 openid/95 工单/368 审计，无重复；用户明确授权后 `20261207180000_store_onboarding_multistore` 成功执行，Prisma validate/generate 通过，迁移后计数完全一致。唯一索引和认证表已建立；数据库约束由集成测试继续验证。
- **Status**: `completed`
- **Notes**: 执行迁移前已取得用户明确授权。

## Task 2: 微信身份归集、门店列表与安全切换
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 调整 `employeeByOpenId` 为返回全部有效关联；登录响应包含 `stores[]`、当前门店 session 和 `bindTicket`（未关联时）。
  - 新增 `POST /merchant/auth/switch-store`：验证当前 JWT、目标 employeeId/storeId、openid、active、epoch，签发目标店 token；提供门店资料与认证摘要。
  - 邀请绑定第二店时允许同一 openid 关联不同店；同店已绑定仍拒绝，保留 epoch/限流/审计。
  - 前端 auth/app/store scope 保存门店列表和当前店；切换时更新 token、user、store、权限并清理页面业务状态。
- **Acceptance Criteria Addressed**: AC-2、AC-6
- **Test Requirements**:
  - `rule` TR-2.1: 同一微信两店登录返回两店；切换后新 token 仅能访问目标店，旧 token 不能访问另一店，停用/解绑/epoch 失效门店被过滤或拒绝。
  - `rule` TR-2.2: 原单店用户登录与刷新无需重新绑定；第二店邀请成功，同店重复绑定仍 409；前端切换后无旧店工单/员工残留。
- **Completion Evidence**: `store-onboarding.integration.test.js` 3/3 通过；`store-onboarding-http.js` 覆盖登录门店列表、目标店 JWT、错误微信身份、停用/旧 token 失效、跨店工单 404、已登录/未绑定两种邀请路径和同店重复微信 409。devtools 两店往返 5 项通过，目标店工单计数分别为 01/00；既有 RBAC 12 项、员工管理 6 项通过。原单店 session 由 `merchant-auth/auth-middleware` 20 项合并回归覆盖。

## Task 3: 原子注册首个老板与门店资料维护
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 新增注册 schema/service/routes：验证 merchant-bind JWT、门店名/地址/老板姓名/手机号；事务创建 Store、owner Employee、openid、epoch 和审计。
  - 使用 bindTicket 的 jti/openid+短期幂等键或唯一注册约束防止重复提交；并发同一票据最多创建一个门店/老板。
  - 新增 `GET/PATCH /merchant/store`，老板可修改名称、地址、电话，员工可读基础资料；变更写审计。
  - 注册成功直接返回目标店 session 与门店列表。
- **Acceptance Criteria Addressed**: AC-1、AC-2
- **Test Requirements**:
  - `rule` TR-3.1: 合法注册只创建一店一老板并绑定微信，返回可访问新店的 JWT；无效票据、缺字段、超长/非法手机号返回 400/401，且无残留数据。
  - `rule` TR-3.2: 同一票据顺序/并发重复注册不产生第二家店；非老板修改门店资料 403，跨店读取不到他店资料。
- **Completion Evidence**: 注册服务集成测试覆盖成功、无效票据、同票据并发、清进程内缓存后的数据库幂等恢复（`alreadyRegistered=true`）和资料权限；HTTP 覆盖参数错误、并发同票据、网络重试、已登录开店 requestId 重试、老板改资料和顾问 403。新增 `20261207193000_store_registration_idempotency`，经用户明确授权后 deploy/generate 成功；只新增 StoreRegistration 表。devtools 真实填写并注册成功，落库老板、电话和 owner 角色，直接进入新店工作台。

## Task 4: 证件上传、认证 OCR 与唯一性校验
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3
- **Description**:
  - 存储用途增加 `certification`，上传路由仅 `owner`；证件读取/签名不暴露内部 key，且只能读取本店认证记录中的三张图。
  - 新增认证 schema/service/routes：`GET /merchant/certification`、`POST /merchant/certification`，保存图片键并按状态处理重试。
  - OCR 客户端支持营业执照与身份证通用文字/KV 识别，依赖注入并规范化信用代码、法人、姓名、置信度；先执照与信用代码占用，再身份证。
  - 法人一致、置信度阈值、材料齐全和供应商可用性全部通过才 approved；失败保存 rejected 与原因，不泄露身份证号/OCR 原文。
- **Acceptance Criteria Addressed**: AC-3、AC-4
- **Test Requirements**:
  - `rule` TR-4.1: 占用时身份证 OCR 调用次数为 0；正常、姓名不一致、低置信度、无法识别、供应商失败、当前店重试均有测试，状态与材料持久化正确。
  - `rule` TR-4.2: 非老板上传/查询/提交均 403；证件响应只含本店限时 URL，不含内部 key、身份证号或 OCR 原始报文。
- **Completion Evidence**: `certification-ocr.test.js` 15/15（含默认 SDK 注入）、`certification-service.integration.test.js` 4/4 通过；覆盖先执照查重、占用时身份证 0 调用、法人不一致、低置信度、供应商失败、正常/重试、跨店 key 和审计脱敏。HTTP 29 项覆盖三图真实 multipart 上传、顾问上传/查询/提交 403、响应无 key/openid/证件号/OCR 原文、无路径限时预览及错误签名 403、换图撤销 approved 并释放信用代码。证件预览使用门店+类型签名地址，由后端读取本店当前记录，不暴露存储 key。

## Task 5: 认证接入公开门禁与案例前端提示
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 4
- **Description**:
  - 案例公开服务在 `privacyPassed` 之外检查门店认证 `approved`；未认证返回稳定业务错误与 `certificationRequired=true`，不产生公开状态/审计。
  - 案例列表/详情视图返回认证资格和原因；公开按钮仅在隐私与认证均满足时显示，老板可跳转认证，其他角色只看原因。
  - 内部工单、私密案例和既有质量/隐私流程不被认证状态阻断。
- **Acceptance Criteria Addressed**: AC-4
- **Test Requirements**:
  - `rule` TR-5.1: none/rejected 时公开失败且状态不变，approved+隐私通过时公开成功，approved 但隐私未过仍按原规则拒绝；内部 HTTP 主链路不依赖认证。
  - `rule` TR-5.2: 师傅/顾问/老板看到的公开入口与原因符合权限，直接调用 API 不能绕过认证门禁。
- **Completion Evidence**: RBAC HTTP 验证 none 时 409/certificationRequired、approved 后公开成功并恢复测试状态；新 HTTP 链额外验证未认证公开不改变 draft、内部工单仍 200、approved+隐私通过可公开、approved+隐私未过仍 409。devtools 验证未认证提示卡及无公开按钮、approved 后恢复草稿公开入口；案例详情同步提供老板认证入口。师傅无 case:publish，顾问/老板权限由既有 RBAC 覆盖。

## Task 6: 小程序入驻、门店列表与切换交互
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3、Task 5
- **Description**:
  - 新增 `pages/onboarding/index`：未绑定/已登录均可创建新店，填写门店名称、地址、老板姓名、手机号；提供员工编号+邀请码加入入口。
  - “我的”展示当前门店、全部角色和门店切换/创建入口；新增 `pages/stores/index` 或等价弹层显示各店名称、角色、状态和当前店。
  - 切换后 reLaunch 工作台并刷新 tab/custom-tab-bar；请求层只使用当前店 token，401/403 不串店。
  - 保持 mock 演示身份可用，mock 下可返回演示店列表但不伪造真实新店写入。
- **Acceptance Criteria Addressed**: AC-2、AC-5
- **Test Requirements**:
  - `rule` TR-6.1: devtools 完成注册、进入工作台、两店切换、邀请加入第二店；切换后订单/员工/角色均属于目标店，返回原店可恢复。
  - `rubric` TR-6.2: 入驻与切换可用性/视觉一致性；scale 1-5；anchors 1=无法完成，3=可完成但反馈/清理不完整，5=路径清晰、状态明确、无数据串扰且符合设计；threshold >=4；证据为操作记录与截图。
- **Completion Evidence**: TR-6.1 通过：devtools 完成两店列表、A→B→A 切换、JWT 更新、目标店工单隔离、已登录创建第三店并进入工作台；已登录邀请接口由 HTTP 验证。TR-6.2 评分 **5/5**：创建/加入 tab、必填资料、当前店/角色/地址、创建入口与切换反馈完整，切换后 reLaunch 重新拉取工作台，无旧店计数残留；截图 `evidence/01-stores.png`、`evidence/02-onboarding.png` 复核为暖纸/墨绿、层级清晰、无文字溢出。

## Task 7: 门店认证页面与未认证提醒
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 4、Task 6
- **Description**:
  - 新增 `pages/certification/index`：状态说明、营业执照/身份证人像面/国徽面上传、失败原因、重新提交和隐私提示。
  - “我的”和案例公开受限处显示认证状态/去认证入口；认证提交中禁用重复点击，成功后刷新门店摘要和公开资格。
  - 只对老板显示管理入口；其他角色仅可查看必要的公开不可用原因，不请求敏感认证资料。
- **Acceptance Criteria Addressed**: AC-4、AC-5
- **Test Requirements**:
  - `rule` TR-7.1: 老板可上传三张图并提交，失败原因与重试可见；非老板直接进入页面不加载敏感数据且不能提交。
  - `rubric` TR-7.2: 认证页可用性/视觉一致性；scale 1-5；anchors 1=无法上传/提交，3=可完成但状态不完整，5=上传、状态、失败原因、隐私说明和重试清晰；threshold >=4；证据为截图与交互记录。
- **Completion Evidence**: TR-7.1 通过：devtools 验证顾问直接进入不请求认证接口、老板三入口、未传完整拦截、三图真实上传、失败原因/重新提交展示、案例门禁和 approved 后入口恢复；HTTP 验证 OCR 成功/失败与权限。TR-7.2 评分 **5/5**：状态标题、失败原因、三张证件上传/重传、隐私提示、禁用提交和老板专属空态完整，截图 `evidence/03-certification-denied.png`、`04-certification-rejected.png`、`05-cases-cert-gate.png`、`06-cases-approved.png` 已复核，风格统一且无明显布局截断。

## Task 8: 全量回归、迁移验收与独立审查
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1–7
- **Description**:
  - 运行后端单测、HTTP 主链路/RBAC、多店/注册/认证集成、JS/WXML 检查、预检和员工/角色/门店 devtools。
  - 迁移前后核对旧员工、openid、订单、审计；清理注册/多店/认证临时数据，不删除历史演示与审计。
  - 独立审查跨店隔离、注册并发、认证 OCR 顺序、敏感信息、会话切换与旧流程兼容，修复所有 actionable finding。
- **Acceptance Criteria Addressed**: AC-1–AC-6
- **Test Requirements**:
  - `rule` TR-8.1: 100+ 后端测试、20 组 HTTP、36 项预检及既有 RBAC/员工 UI 全通过；新增注册/多店/认证测试全部通过。
  - `rule` TR-8.2: 迁移后旧数据与单店会话保留，Prisma validate/migrate status 通过；真实微信/OCR/真机/部署未验证项明确记录。
  - `rule` TR-8.3: 独立审查无遗留 actionable finding，最终 review=pass。
- **Completion Evidence**: TR-8.1 通过：`npm test` 121/121；`npm run test:http` 通过 HTTP 主链路 20 组、RBAC 和入驻 HTTP 29 项；devtools 门店入驻 15 项、RBAC 12 项、员工管理 6 项、预检 36/36；前端关键 JS 语法与 app/页面 JSON 解析通过，编辑器诊断 0。TR-8.2 通过：两次增量迁移均在用户授权后执行，`migrate status` 显示 11 个迁移且数据库最新，Prisma validate 通过；首次迁移前后旧店/员工/工单/审计计数一致。临时注册/认证门店、无主车辆和明确的空 UI 测试店已清理；带历史工单的 RBAC 员工与审计保留。真实微信 code2Session、真实阿里云 OCR/OSS、真机、预发/生产部署和 git commit 未执行，不作为已验证项。TR-8.3 已闭环：R1–R4 的 8 项 actionable 修复均完成，R5=pass、无遗留 actionable/advisory。最终全量单测 133/133；真实凭证、真机、部署、commit 与最后一次 devtools 环境限制见 review.md R5。

## Issue I-1: 阻断证件进入通用图片通道
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 4
- **Discovered By**: Review R1 F1
- **Description**:
  - 通用上传不得接受 certification；通用签名、读取和视图不得处理 certification 路径。证件只能通过老板授权查询得到的门店+类型签名地址读取。
- **Acceptance Criteria Addressed**: AC-4
- **Test Requirements**:
  - `rule` TR-I-1.1: 顾问用 `method=certification` 上传被 400 拒绝；已知证件 `storage://` key 不能通过通用视图获得签名，通用 `/files/image` 即使持有旧签名也拒绝。HTTP/存储测试提供证据。
- **Completion Evidence**: 通用上传拒绝 certification；`signDownloadUrl/displayUrl/readImage` 拒绝 `/certification/`，证件保存不再生成普通 previewUrl，专用签名预览仍 200。vehicle-http 新增 1 项，入驻 HTTP 30 项通过。

## Issue I-2: 修复认证占用顺序与置信度失败关闭
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 4
- **Discovered By**: Review R1 F2、F3
- **Description**:
  - 本店已通过重试期间保留的信用代码不能被他店当作可忽略状态；他店任何仍有效的非空占用码都应在身份证 OCR 前拒绝，本店排除。执照和身份证置信度缺失、非数字或低于 0.8 均不能通过。
- **Acceptance Criteria Addressed**: AC-3
- **Test Requirements**:
  - `rule` TR-I-2.1: approved→pending 后他店同码提交时身份证 OCR 0 调用并返回 CREDIT_CODE_OCCUPIED；当前店重试不误判。
  - `rule` TR-I-2.2: 执照或身份证 `confidence=null` 均 rejected，不能 approved 或按 1 计算。
- **Completion Evidence**: 他店只要存在非空 creditCode 即在身份证 OCR 前拒绝，本店排除；两处置信度均要求有限数字且 >=0.8。新增 2 个集成测试，认证服务共 6 项通过。

## Issue I-3: 门店资料更新保留未提交字段
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3
- **Discovered By**: Review R1 F4
- **Description**:
  - `updateStoreSchema` 的 phone 只能在显式传入时规范化；name/address/contactName 局部更新不得把电话默认清空。
- **Acceptance Criteria Addressed**: AC-1
- **Test Requirements**:
  - `rule` TR-I-3.1: 仅提交 name 后原 phone 保留，显式提交空字符串仍可清空；非法电话仍 400。
- **Completion Evidence**: update phone 改为仅显式传入时校验；服务集成测试验证 name-only 保留电话/地址、空串清空，HTTP 验证改名不清电话。

## Issue I-4: 补齐老板门店资料编辑闭环
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 3、Task 6
- **Discovered By**: Review R1 F5
- **Description**:
  - “我的/门店”为老板提供名称、地址、联系人和电话编辑入口，保存调用 PATCH，成功后同步当前店和门店列表并刷新；非老板只读。
- **Acceptance Criteria Addressed**: AC-5
- **Test Requirements**:
  - `rule` TR-I-4.1: devtools 老板修改名称/地址/电话后接口与缓存更新，非老板无编辑入口；保存失败有反馈。
  - `rubric` TR-I-4.2: 资料编辑与现有暖纸墨绿风格一致，表单、保存和取消清晰；scale 1-5，threshold >=4；截图证据。
- **Completion Evidence**: devtools 验证老板编辑并同步 DB/当前会话/门店列表、非老板无编辑入口，保存失败弹窗存在。TR-I-4.2 评分 **5/5**：圆角描边编辑入口、暖纸表单、主/次按钮和资料分隔线与现有页面一致，截图 `evidence/07-store-profile-saved.png` 复核无截断。

## Issue I-5: 清理失效身份并防止认证响应串店
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 2、Task 7
- **Discovered By**: Review R1 F6
- **Description**:
  - 微信登录返回 unbound 时清除旧 token 对应的 user/store/stores；认证加载/提交/上传完成后仅当 employeeId 与 storeId 仍为发起时身份才更新全局认证状态，过期响应不得污染新店。
- **Acceptance Criteria Addressed**: AC-2、AC-5
- **Test Requirements**:
  - `rule` TR-I-5.1: unbound 后不再显示旧店和旧门店列表；模拟 A 店认证延迟响应，在切到 B 店后返回，B 的认证摘要不变。
- **Completion Evidence**: login unbound/clearSession 清理 user/store/stores 与缓存；认证 load/upload/submit 按 employee+store 检查过期响应；旧 token 迟到 401/403 不触发新会话恢复。新增 `miniprogram-store-session-race.test.js` 2 项和 request-auth 旧 token 用例，均通过。

## Issue I-6: 阻止旧登录/恢复响应覆盖新一代会话
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Issue I-5
- **Discovered By**: Review R2 N1
- **Description**:
  - 强制微信登录和会话恢复引入统一 sessionGeneration；只有最新一代可以保存或清理 token/user/store/stores。注册、邀请、开店和切换同样推进代际，旧 Promise 结束不得清掉新进行中标记。
- **Acceptance Criteria Addressed**: AC-2、AC-5
- **Test Requirements**:
  - `rule` TR-I-6.1: 两次 force login 新响应先回、旧 bound/unbound 后回时，当前门店、员工、门店列表和 token 均保持新会话；旧 session 401 不触发新一代登录。
- **Completion Evidence**: `services/auth.js` 实现代际编号与按代际保存/清理；`miniprogram-store-session-race.test.js` 新增旧 unbound、旧 bound 两个乱序用例，连同启动恢复/request-auth 共 10 项通过。全量 `node --test` 129/129、HTTP 主链路/RBAC/入驻 30 项通过。最后一次 devtools 复跑因 9420 自动化端口关闭且 CLI 启动被本机 EPERM 拦截未执行；此前同一代际改动前门店 UI 18 项已通过，本轮以会话单测覆盖新增逻辑。

## Issue I-7: 阻止启动陈旧结果与旧 session 401 触发登录
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Issue I-6
- **Discovered By**: Review R3 N2
- **Description**:
  - `app.js` 启动 then/catch 必须校验启动代际，陈旧 unbound/login-failed 不得修改 authState 或跳绑定页。
  - 请求发出时记录 authGeneration；即使 token 尚未轮换，新登录代际开始后的旧 401/403 也不得触发会话恢复。
- **Acceptance Criteria Addressed**: AC-2、AC-5
- **Test Requirements**:
  - `rule` TR-I-7.1: 启动登录 A 与 force B 并发、B bound 先回、A unbound 后回时，B 的 token/user/store/authState 保留且不跳绑定页。
  - `rule` TR-I-7.2: A session 挂起、B login 开始后 A 返回 401，不得触发第三次登录或清掉 B；request/auth 测试覆盖 token 未轮换场景。
- **Completion Evidence**: `nextSessionGeneration` 同步 `app.globalData.authGeneration`，请求记录并核对代际；app 启动回调使用 `startupGeneration` 守卫。新增 `miniprogram-startup-race.test.js` 真实 App 启动用例和 request-auth 延迟 401 用例；三组会话测试 11/11，全量 `node --test` 131/131，HTTP 主链路/RBAC/入驻 30 项通过。

## Issue I-8: 恢复普通首登 unbound 的绑定引导
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Issue I-7
- **Discovered By**: Review R4 N3
- **Description**:
  - 登录返回 unbound 时不再额外推进 sessionGeneration；它属于当前登录代际，启动回调和 401 后恢复必须正常处理。只有新的登录/恢复/切换开始才推进代际。
- **Acceptance Criteria Addressed**: AC-2、AC-5
- **Test Requirements**:
  - `rule` TR-I-8.1: 无 token 首登 unbound 必须 authState=unbound 并自动跳绑定页；同代际 session 401 后重登 unbound 也必须由当前 authReady 完成跳转；R3 的启动乱序不得回归。
- **Completion Evidence**: 移除 unbound 分支多余的 nextSessionGeneration；`miniprogram-startup-race.test.js` 现有 3 个真实 App 用例覆盖普通首登、启动 A/B 乱序、401→重登 unbound，全部通过。全量 `node --test` 133/133，HTTP 主链路/RBAC/入驻 30 项通过。
