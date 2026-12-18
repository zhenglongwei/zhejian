# 门店真实登录与角色权限 - Independent Review

- [x] CP-R1: 后端角色矩阵与默认拒绝在所有商户写接口上生效
  - **Type**: `rule`
  - **Covers**: AC-1；TR-1.1、TR-1.2
  - **Evidence**: R4 独立核对全部商户路由权限；100/100 单测及完整 RBAC HTTP 矩阵通过，未知角色/权限默认拒绝，兼岗取并集。

- [x] CP-R2: 旧会话随员工状态/角色变化，专属邀请码安全且一次性消费
  - **Type**: `rule`
  - **Covers**: AC-2、AC-3；TR-2.1、TR-2.2、TR-3.3
  - **Evidence**: authEpoch 撤销、/session 二次校验、解绑/停用/重绑/重启用、邀请码并发消费与全分支限流均有集成测试；R4 确认旧 token 不复活。

- [x] CP-R3: 员工管理授权、最后老板/自我保护及审计完整
  - **Type**: `rule`
  - **Covers**: AC-4、AC-7；TR-3.1、TR-3.2、TR-3.4、TR-6.1、TR-6.2、TR-7.3
  - **Evidence**: 大小写 ID 自我保护、并发最后老板、当前老板事务内复核、审计原子性及历史 actorName 快照均通过；员工 UI 6/6。

- [x] CP-R4: 前端会话处理、直接导航和角色入口收敛一致
  - **Type**: `rule`
  - **Covers**: AC-5；TR-4.1、TR-4.2、TR-4.3、TR-5.1、TR-5.2
  - **Evidence**: RBAC devtools 12/12、视觉交互 5/5；请求层 403 刷新、401 安全重放、上传不重放及报价竞态测试通过。

- [x] CP-U1: 老板员工开通与维护闭环可用且视觉一致
  - **Type**: `rubric`
  - **Covers**: AC-6；TR-6.3
  - **Scale**: 1-5
  - **Anchors**: 1 = 无法完成新增/发码/编辑；3 = 能完成主要操作但状态或反馈不完整；5 = 列表状态清楚，新增、兼岗选择、发码复制、启停和解绑反馈完整，危险确认明确且符合现有设计
  - **Pass Threshold**: >= 4
  - **Evidence**: R4 评分 4/5。真实发码/复制、新增兼岗、编辑、解绑、停用及截图复核通过；仅未展示精确到期时刻，未影响主要流程与视觉一致性。

- [x] CP-R5: 迁移、历史数据、敏感信息和既有主流程无回归
  - **Type**: `rule`
  - **Covers**: AC-7；TR-2.3、TR-7.1、TR-7.2
  - **Evidence**: 9 个迁移已执行且 Prisma 校验通过；100/100 后端、20 组 HTTP、预检 36/36 通过；旧员工/openid 字段保留，响应、日志和审计无明文码/openid/哈希。

- [x] CP-U2: 权限默认拒绝与失败路径形成端到端闭环
  - **Type**: `rubric`
  - **Covers**: TR-7.4
  - **Scale**: 1-5
  - **Anchors**: 1 = 存在越权；3 = 主路径安全但有遗漏；5 = 路由、服务、会话、前端和测试形成一致闭环
  - **Pass Threshold**: >= 4
  - **Evidence**: R4 评分 5/5。路由、服务、会话纪元、请求恢复、前端默认拒绝和自动化测试形成一致闭环，无 actionable finding。

## Review History

### Review R1
- **Result**: `fail`
- **Evidence**: 独立审查者只读核对全部商户路由、鉴权/绑定/员工服务、前端请求与页面，并运行 91 项后端测试、20 组 HTTP、Prisma 校验和迁移状态。CP-R1、CP-R5 通过；CP-U1 为 4/5 通过；CP-R2、CP-R3、CP-R4、CP-U2 未通过。
- **Findings**:
  - F-01 `actionable` high：解绑只清 openid，旧 JWT 在员工仍 active 时继续有效；违反 AC-2/FR-4。
  - F-02 `actionable` medium：全局码绑定的员工条件更新与审计不在同一事务；违反 AC-7。
  - F-03 `actionable` medium：401 后所有方法均自动重放一次，可能重放非幂等写请求；应收窄为 GET/HEAD 或显式安全请求。
  - F-04 `actionable` low：停用员工、微信已绑定等绑定失败分支未计入失败限流。
  - F-05 `actionable` low：报价异步加载使用 onLoad 时旧权限，响应回填可能短暂恢复可写状态。
  - F-06 `actionable` medium：`upload()` 绕过统一 401/403 会话处理，不刷新登录或角色。
  - AC 证据缺口：AC-1 允许矩阵、AC-3 部分失败路径、AC-4 最后其他老板保护、AC-5 兼岗实际权限尚无完整自动化证据。
- **Recommended Issues**: I-1 至 I-7 已写入 `tasks.md`，全部修复后以全新审查者执行 R2。

### Review R2
- **Result**: `fail`
- **Evidence**: 全新审查者运行 97 项后端测试，并在 3100 端口当前源码实例运行 20 组 HTTP + RBAC 矩阵；Prisma 校验/迁移状态、devtools RBAC 12/12、员工 UI 6/6 均通过。CP-R1、R3、R4、U1 通过，CP-R2、U2 未通过；AC-1、4、5、6、7 通过，AC-2、3 未完全通过。
- **Findings**:
  - R2-01 `actionable` high：只检查 openid 非空，员工重新绑定后旧 JWT 复活，`/session` 可续签；需要会话版本/凭据纪元。
  - R2-02 `actionable` low：全局绑定码未配置时直接 503，未计入失败限流，专属码猜测可绕过计数。
  - R2-03 `actionable` low：`sessionView` 将空角色回退为 advisor，与会话默认拒绝不一致。
  - R2-04 `actionable` low：`currentSession` 在 mock 模式也强制 openid，和中间件口径不一致。
- **Recommended Issues**: I-8 至 I-11 写入 `tasks.md`；authEpoch 本地迁移已经用户明确授权。

### Review R3
- **Result**: `fail`
- **Evidence**: 全新审查者亲自运行 99 项后端测试、20 组 HTTP + RBAC、Prisma 校验/9 个迁移状态、RBAC devtools 12/12。CP-R1、R4、R5、U1 通过，CP-R2、R3、U2 未通过；AC-1、3、5、6、7 通过，AC-2、4 失败。
- **Findings**:
  - R3-01 `actionable` high：MySQL 主键大小写不敏感，自我保护使用严格字符串比较；自身 ID 大写变体可停用/降权/解绑，最后老板计数也可能把自己算作他人。
  - R3-02 `actionable` high：`/session` 在中间件后第二次查库并直接签发，未复用已验证 epoch；两次查询间 epoch 轮换可续签。
  - R3-03 `actionable` low：`currentSession` 空员工时先读取 `wechatOpenId`，删除竞态会产生 TypeError/500。
  - Advisory：历史审计 actorName 不变缺少专门断言。
- **Recommended Issues**: I-12 至 I-14 及审计补证写入 `tasks.md`，修复后由全新审查者执行 R4。

### Review R4
- **Result**: `pass`
- **Evidence**: 全新审查者亲自运行 100/100 后端测试、20 组 HTTP + RBAC 矩阵、Prisma validate 与 9 个迁移状态、RBAC devtools 12/12；核对员工 UI、预检、视觉回归记录与截图。R3 三项发现均真实关闭。
- **Checkpoint Results**: CP-R1 `pass`；CP-R2 `pass`；CP-R3 `pass`；CP-R4 `pass`；CP-R5 `pass`；CP-U1 `pass` 4/5；CP-U2 `pass` 5/5。
- **Findings**: 无 actionable finding。仅有非阻塞措辞说明：I-13 的“比对 openid”实际为校验非空；应用内解绑/启停/重绑均递增 epoch，未发现可利用的换绑绕过。
- **Final Acceptance**: AC-1～AC-5、AC-7 均有通过的规则证据；AC-6 为 4/5，达到阈值。真实微信凭证、真机和部署按规格不属于本次验收环境。
