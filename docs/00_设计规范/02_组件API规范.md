# 组件 API 规范

> 状态：生效
> 生效：2026-12-04
> 配套：`00_辙见平台设计体系.md`、`01_设计令牌_tokens.md`
> 视觉真源：`prototype/index.html`（组件的实际渲染效果以原型为准）

---

## 1. 通用约定

| 项 | 规范 |
| --- | --- |
| 目录 | `components/<kebab-case>/` |
| 文件 | `index.json` `index.wxml` `index.wxss` `index.ts`（或 `.js`） |
| 样式 | 仅用 token 变量与全局工具类，**禁止硬编码色值** |
| 类名 | BEM：`block__element--modifier` |
| 状态 | 按组件适用考虑 `loading` `disabled` `empty` `error` |
| 阴影 | **禁止使用阴影**，分层靠 1px 描边 |
| 图标 | 必须用 `Icon` 组件或 `ic(name, size)`，**禁止 emoji 与方块字符** |

### 1.1 样式隔离（小程序硬规则）

每个自定义组件必须在 `index.json` 声明：

```json
{ "styleIsolation": "apply-shared" }
```

- **禁止**用 `addGlobalClass: true` 作为新写法（存量保留，逐步迁移）。
- **禁止**同一组件既写 `styleIsolation` 又写 `addGlobalClass`（冲突时 `styleIsolation` 优先）。
- **禁止**写 `"styleIsolation": "isolated"` 又在组件内使用 token 变量或全局工具类。
- 全局工具类只在页面层与非隔离组件内使用。

### 1.2 事件命名

- 用户操作：`bind:tap` → 组件 `triggerEvent('tap')` 或语义名 `change` `submit` `retry`
- 小写驼峰：`bind:change` → `onChange`

### 1.3 属性命名

- 小程序 properties 用 camelCase
- 枚举用 `String`，在文档中列出可选值
- 数组属性必须显式声明（`Array`），默认 `[]` 而非 `undefined`

---

## 2. 基础组件

### 2.1 Button（`components/button`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| type | String | `primary` | `primary` / `secondary` / `ghost` / `danger` |
| size | String | `default` | `default`（46px）/ `sm`（36px）/ `xs`（30px） |
| disabled | Boolean | `false` | |
| loading | Boolean | `false` | |
| block | Boolean | `false` | 通栏宽度 |
| icon | String | — | 图标名，见 `Icon` |
| ext-class | String | — | externalClasses，由引用方定义附加样式 |

| 事件 | 说明 |
| --- | --- |
| tap | 点击（disabled / loading 时不触发） |

**视觉口径（V3.0）：**

| type | 底色 | 文字 | 描边 |
| --- | --- | --- | --- |
| `primary` | `--color-primary` | `#fff` | 无 |
| `secondary` | `#fff` | `--color-primary` | `--color-primary-border` |
| `ghost` | `--color-bg-page` | `--color-text-secondary` | `--color-border` |
| `danger` | `#fff` | `--color-danger` | `--color-danger` |
| `disabled` | `--color-bg-disabled` | `--color-text-disabled` | `--color-border` |

- 圆角 `--radius-md`（6px）；字重 600；高度 `--height-button`。
- **完成态用 `primary`**（墨绿即确认色）；**危险动作用 `danger`**（白底 + 危险色描边 + 危险色文字），不做大面积红底。`ghost` 只用于次要操作。
- `disabled` 用灰底灰字，**不用透明度**。

### 2.2 Pill（`components/pill`）

状态标签。**必须同时有形状 + 文字 + 描边**，不只靠颜色。

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| tone | String | `gray` | `ok` / `warn` / `amber` / `info` / `gray` |
| icon | String | — | 图标名，可选 |
| text | String | — | 标签文字 |

| tone | 底色 | 文字 | 描边 | 语义 |
| --- | --- | --- | --- | --- |
| `ok` | `--color-success-light` | `--color-success` | `#CFE0D6` | 已确认、已完成、可公开 |
| `warn` | `--color-danger-light` | `--color-danger` | `#EFD3C8` | 待确认、风险、逾期 |
| `amber` | `--color-warning-light` | `--color-warning` | `#EADBB8` | 提醒、暂缓、等件 |
| `info` | `--color-primary-light` | `--color-primary` | `--color-primary-border` | 信息、AI 相关 |
| `gray` | `--color-bg-page` | `--color-text-tertiary` | `--color-border` | 中性、兜底 |

- 高度自适应；内边距 `2px 8px`；圆角 `--radius-xs`（3px）；字号 `--font-micro`；字重 600。
- **标签文案不得自造同义词**，见设计体系 §7.2。

### 2.3 Icon（`components/icon`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| name | String | — | 图标名，见下表 |
| size | Number | `16` | 像素尺寸 |
| color | String | `currentColor` | 跟随父级文字色 |

**规格**：24×24 viewBox，线宽 1.5px，圆头圆角，`fill: none`。

| 分类 | 图标名 |
| --- | --- |
| 导航 | `home` `grid` `car` `album` `user` `receipt` |
| 操作 | `plus` `search` `chevL` `chevR` `arrowR` `x` `download` `link` |
| 状态 | `check` `checkCircle` `alert` `clock` `circle` `circleFill` |
| 业务 | `camera` `mic` `phone` `chat` `doc` `wrench` `coin` `pin` `seal` |
| 提示 | `bell` `spark` `bulb` `shield` `eye` |

**硬规则**：禁止用 emoji（🔔 ⏳ ✓）或方块字符（▣ ▤ ▦ ▨）充当图标。新增图标按同一规格绘制，不引入第三方图标库。

### 2.4 Card（`components/card`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| flat | Boolean | `false` | `true` 时用 `--color-bg-muted` 底、无描边 |
| highlight | Boolean | `false` | 强调态（当前最紧急项） |
| tone | String | — | 强调色：`primary` / `warn` / `amber` |

- 白底 + `--radius-md` + **1px `--color-border` 描边，无阴影**。
- 内边距 `--space-lg`（15px）；卡片间垂直间距 `--space-md`（12px）。
- `highlight` 用 1.5px 描边 + 对应浅底，不加阴影。

### 2.5 Cell（`components/cell`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| title | String | — | |
| desc | String | — | 次级说明 |
| value | String | — | 右侧值 |
| arrow | Boolean | `false` | 显示右箭头 |
| icon | String | — | 左侧图标 |

### 2.6 Tabs（`components/tabs`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| list | Array | `[]` | `[{ name, icon }]` |
| current | Number | `0` | 当前索引 |

| 事件 | 说明 |
| --- | --- |
| change | 切换，`detail.index` |

- 底部标签栏高度 `--height-tabbar`（54px）；图标 `--icon-2xl`（20px）；选中态 `--color-primary` + 字重 600。
- 顶部筛选 Tab 等分。

### 2.7 Empty（`components/empty`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| icon | String | — | 图标名 |
| text | String | — | 一句说明 |
| action | String | — | 动作按钮文字 |

**规则**：不留空白；文案只说「现在能做什么」，不解释产品机制。

### 2.8 Skeleton（`components/skeleton`）

首屏必用。列表/卡片骨架，不做闪烁动效（用透明度渐变，不用高光扫过）。

### 2.9 Photo（`components/photo`）· V3.0 新增

**照片是核心资产，不是装饰。**

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| src | String | — | 图片地址 |
| ratio | String | `4:3` | `4:3` / `1:1` |
| size | Number | — | 缩略图边长（`1:1` 时用） |
| caption | String | — | 底部说明文字 |
| badge | String | — | 右上角标记（如「AI 已配文」） |
| alt | String | — | 无障碍描述 |

- 圆角 `--radius-sm`（4px）；`object-fit: cover`。
- 说明条：底部渐变遮罩 `--color-photo-scrim` + 白字 `--font-micro`，最多 2 行，不遮挡主体（底部 30% 以内）。
- `badge` 用 `spark` 图标 + 文字，深色半透明底。
- **禁止用灰色渐变块充当占位**。空态用 `PhotoAdd`（虚线框 + `plus` 图标）。
- **照片满幅出血**到卡片边缘，不内缩。

### 2.10 Stamp（`components/stamp`）· V3.0 新增 · 产品记忆点

**「确认即事实」的视觉化身。**

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| status | String | — | 状态文字（**必填**，如「已确认」） |
| time | String | — | 确认时间（**必填**，如「12-04 09:41」） |
| by | String | — | 确认人（**必填**，如「车主本人」） |
| size | String | `lg` | `lg`（112px）/ `sm`（74px） |

**视觉规格：**

| 项 | 值 |
| --- | --- |
| 形状 | 正圆，双层描边（外 2px，内 1px 透明度 45%） |
| 颜色 | `--color-stamp`（朱砂），底色 `--color-stamp-bg` |
| 倾斜 | `--stamp-rotate`（-8deg） |
| 内容 | 三行：状态（衬线 21px，字距 .16em）/ 时间（等宽 9.5px）/ 确认人（9px） |

**使用规则（硬）：**

1. **只在车主确认完成后出现**。「待确认」态不得盖章。
2. 三要素（状态 + 时间 + 确认人）**缺一不可**，缺任一项不渲染。
3. 必须落在白底或纸白底上，**不放照片上**。
4. 印章是凭证视觉，不是装饰——不得用于营销，不得超过 112px。
5. 出现位置：确认完成页（居中大章）、证据本（列表右上小章）、导出记录页（防篡改区小章）。

### 2.11 Toast / Dialog

| 组件 | 规则 |
| --- | --- |
| `Toast` | 短消息，不阻断操作 |
| `Dialog` | 危险操作二次确认，必须显示具体后果与金额 |

**车主「全部同意」必须走 Dialog 二次确认并显示总金额**（免登录不等于免验证）。

---

## 3. 业务组件

### 3.1 PriceDisplay（`components/price-display`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| type | String | `fixed` | `fixed` / `range` / `appointment` / `accident` |
| amount | Number | — | `fixed` 时必填 |
| min | Number | — | `range` 时必填 |
| max | Number | — | `range` 时必填 |
| size | String | `default` | `default` / `sm` |

| type | 展示 | 视觉 |
| --- | --- | --- |
| `fixed` | `¥380` | 金额加粗，无标签 |
| `range` | `¥300–450` | 金额加粗 + `价格仅供参考` 标签 |
| `appointment` | `到店检测后确定` | 文字，无金额 |
| `accident` | 不显示金额 | `事故车维修` 标签 + 免责文案 |

- 金额用 `tabular-nums`；**不用颜色暗示价格高低**。

### 3.2 StageBar（`components/stage-bar`）· V3.0 新增

**只显示已发生的阶段，跳过的阶段不留空位。**

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| stages | Array | `[]` | 已发生的阶段名数组 |
| current | String | — | 当前阶段名 |

| 场景 | stages |
| --- | --- |
| 划痕直报价 | `['接车','报价','施工','交车']` |
| 标准流程 | `['接车','检测','报价','施工','竣工','交车']` |
| 事故车 | `['接车','拆检授权','报价','施工','竣工','交车']` |

**禁止**固定七段满格进度条——它暗示「你漏了步骤」。

### 3.3 Timeline（`components/timeline`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| items | Array | `[]` | `[{ time, content, highlight }]` |

- 时间用等宽字体 + `tabular-nums`；高亮项圆点用 `--color-primary`。
- 垂直线 1px `--color-border`。

### 3.4 AiSummaryBlock（`components/ai-summary-block`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| label | String | `AI 建议` | 标题 |
| content | String | — | 正文 |
| source | String | — | 来源（如「豆包 · 查询于 12-04 09:41」） |
| disclaimer | String | — | 免责声明 |

- 底色 `--color-primary-soft`，描边 `--color-primary-border`，圆角 `--radius-sm`。
- **必须显示来源与免责声明**（AI 建议不替门店做决定）。
- AI 失败时**静默降级**，不渲染该块，不阻断主流程。

### 3.5 ComplianceNotice（`components/compliance-notice`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| type | String | — | 见下表 |

| type | 标准文案 |
| --- | --- |
| `displayDisclaimer` | 本页内容由门店发布，仅供参考。实际方案与费用请与门店线下确认。 |
| `price` | 到店检测后确定。 |
| `casePrice` | 本案例展示当时方案报价；其余案例价格为参考区间，实际费用以门店检测为准。 |
| `accident` | 事故车维修无法仅凭线上信息准确报价。请预约门店到店检测后确认维修方案。 |
| `history` | 价格仅供参考，不代表本页报价或最终成交价。 |
| `desensitize` | 以下为脱敏预览，公开展示仅使用脱敏图，不含完整车牌、人脸、手机号等信息。请逐张核对后再确认。 |
| `consult` | 你的咨询信息将发送给所选门店，便于门店与你联系。此处不提供线上最终报价，不参与线下维修服务、收款、发票、质保和售后。 |
| `aiSuggestion` | 这是 AI 的建议，不替你做决定。采纳与否由门店与车主确认。 |
| `aiSafety` | AI 不对车辆安全状况下结论。涉及安全的判断请以门店检测为准。 |

**禁止自造文案**，必须用上表标准文案。

### 3.6 PrivacyBanner（`components/privacy-banner`）

| scene | 标准文案 |
| --- | --- |
| `albumPrivate` | 本相册仅你与门店可见。 |
| `casePublic` | 门店可能会把这次维修做成案例发布到网上。发布前会隐去车牌、人脸、手机号等个人信息。 |
| `reportLeak` | 如果你在网上看到包含你个人信息的内容，点这里告诉我们。 |

### 3.7 CaseCard / StoreCard / ServiceCard

列表卡片。**先展示脱敏图 / 关键信息表，再展示说明文案**（P1 证据先于说服）。

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| image | String | 脱敏图地址 |
| title | String | |
| tags | Array | `Pill` 数组，≤3 个 |
| price | Object | 传给 `PriceDisplay` |
| meta | Array | 元信息行 |

### 3.8 KeyInfoTable（`components/key-info-table`）

案例池关键信息表。**AI 可读的关键：必须是纯文本，不能藏在图片、折叠面板或 JS 渲染里。**

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| rows | Array | `[{ label, value, strong }]` |

### 3.9 SealBadge（`components/seal-badge`）· V3.0 新增

凭据编号 + 防篡改哈希。

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| serial | String | 凭据编号（如 `ZJ-20261204-0941`） |
| hash | String | sha256 哈希 |
| generatedAt | String | 生成时间 |

- 哈希用 `--font-mono`，`word-break: break-all`。

### 3.10 ImageUploader（`components/image-uploader`）

| 属性 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| max | Number | `9` | 单批上限 |
| value | Array | `[]` | 已上传图片 |
| readonly | Boolean | `false` | |

| 事件 | 说明 |
| --- | --- |
| change | 图片列表变化 |
| add | 新增图片 |

### 3.11 FixedBottomBar（`components/fixed-bottom-bar`）

- 主操作固定底部，安全区 `env(safe-area-inset-bottom)`。
- 双按钮：左 `ghost` / `secondary`，右 `primary`，比例 1:1 或 1:2。
- 顶部 1px `--color-border-soft` 分隔，**不用阴影**。

---

### 3.12 表单组件（V3.1 补）

> M0 必须实现。接车、报价、检测、施工、交车全是表单；没有这套组件，页面只能复制样式。

| 组件 | 目录 | 关键属性 | 关键事件 | 说明 |
| --- | --- | --- | --- | --- |
| `Input` | `components/input` | `label` `value` `placeholder` `type` `required` `error` `maxlength` `disabled` | `change` `blur` `confirm` | 单行；`type` 支持 `text`/`number`/`plate`/`vin` |
| `Textarea` | `components/textarea` | `label` `value` `placeholder` `required` `error` `maxlength` `autosize` | `change` `blur` | 多行；诉求/备注 |
| `NumberInput` | `components/number-input` | `label` `value` `min` `max` `step` `unit` `precision` | `change` | 金额/里程/工时 |
| `Picker` | `components/picker` | `label` `value` `options` `rangeKey` `required` `error` | `change` | 车型/业务类型/支付方式 |
| `DatePicker` | `components/date-picker` | `label` `value` `mode` `min` `max` `required` | `change` | `mode="month"` 用于公开内容 |
| `Switch` | `components/switch` | `label` `checked` `disabled` `desc` | `change` | 新能源资质等 |
| `Radio` | `components/radio` | `label` `value` `options` `required` | `change` | 旧件去向等 |
| `Checkbox` | `components/checkbox` | `label` `value` `options` `required` | `change` | 擅长品牌等 |
| `Form` | `components/form` | `model` `rules` `labelWidth` | `submit` `validate` | 统一校验、错误汇总 |
| `FormItem` | `components/form-item` | `label` `required` `error` `for` | — | 包裹字段，带 slot |

### 3.13 导航与反馈组件（V3.1 补）

| 组件 | 目录 | 关键属性 | 关键事件 | 说明 |
| --- | --- | --- | --- | --- |
| `NavBar` | `components/nav-bar` | `title` `back` `fixed` `placeholder` `right` | `back` | 状态栏高度自适应 |
| `Sheet` | `components/sheet` | `show` `title` `height` `closeable` | `close` `confirm` | 底部选择/确认 |
| `Popup` | `components/popup` | `show` `position` `round` | `close` | 居中/底部弹层 |
| `ActionSheet` | `components/action-sheet` | `show` `actions` `cancelText` `description` | `select` `cancel` | 作废/拒绝菜单 |
| `Loading` | `components/loading` | `show` `text` `size` | — | 局部加载，不遮全屏 |

### 3.14 相册节点（V3.1 补）

| 组件 | 目录 | 关键属性 | 关键事件 | 说明 |
| --- | --- | --- | --- | --- |
| `AlbumNode` | `components/album-node` | `title` `photos` `editable` `captionStatus` | `add` `remove` `reorder` `preview` | 节点标题 + 图网格 + 说明 |
| `PhotoAdd` | `components/photo-add` | `text` `icon` `disabled` | `add` | 虚线框 + plus，空态/添加入口 |

**表单规则：**

1. 所有字段必须有 `label`，不能只靠 placeholder。
2. 错误提示放在字段下方，不用 toast 代替。
3. 金额用 `NumberInput` + `PriceDisplay`，不要用普通 input。
4. 车牌用 `type="plate"` 自动大写；VIN 用 `type="vin"`，限制 17 位。
5. 公开内容里的日期只用 `DatePicker mode="month"`，不出现完整日期。
6. `Form` 提交前统一校验，错误滚动到第一个字段。
7. `AlbumNode` 的照片必须有 `captionStatus`；`pending` 不能进入下一步。

---

## 4. 已废止组件（勿新建、勿引用）

| 组件 | 原因 |
| --- | --- |
| `OrderCard` / `OrderStatusBadge` | V2.0 删除交易模块 |
| `RatingDimensions` / `ReviewCard` / `ReviewListSection` | V2.0 不做评价 |
| `Reward*`（奖励相关） | V2.0 不做评价奖励、分享领钱 |
| `ShareSheet`（社交媒体分享） | 改为「发布到公开网站」单一入口 |
| `AiFab`（右下角悬浮 AI 按钮） | 闪烁动效违反克制原则；AI 建议改为内嵌 `AiSummaryBlock` |
| `LoginSheet` 中的奖励引导 | V2.0 不做奖励 |

**旧页面可继续使用存量组件，新页面禁止引用。**

---

## 5. 组件与工具类关系

| 场景 | 用什么 |
| --- | --- |
| 页面布局、间距、字号 | `styles/tokens.wxss` 全局工具类 |
| 卡片、按钮、标签、价格 | 对应组件，**不在页面内复制样式** |
| 图标 | `Icon` 组件或 `ic(name, size)` |
| 照片 | `Photo` 组件 |
| 确认凭证 | `Stamp` 组件 |

**硬规则**：新建页面只组合组件，不复制卡片/标签/价格样式。组件或 token 不足时，先说明扩展语义与方案，再同步更新本文件与 token 表。

---

## 6. 版本

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| V3.0 | 2026-12-04 | 视觉口径全表更新（墨绿、6px 圆角、去阴影）；Button 移除 success/danger；Tag 改为 Pill；新增 Icon / Photo / Stamp / StageBar / SealBadge；废止 AiFab、ShareSheet、评价与奖励组件 |
| V2.x | 2026-12-01 | （已归档）维修主线 v3 蓝白视觉 |
