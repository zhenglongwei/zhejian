# 设计令牌（Design Tokens）

> 状态：生效
> 生效：2026-12-04
> 上位文档：`00_辙见平台设计体系.md`
> 取值真源：`prototype/index.html` 的 `:root` 段（原型是唯一事实来源，本表与其一致）
> 适用：门店端小程序、车主端小程序、案例池网站、运营后台

---

## 1. 使用方式

### 1.1 小程序

新工程 M0 时按本表创建 `styles/tokens.wxss`，在 `app.wxss` 全局引入。

> **当前 `styles/tokens.wxss`（1261 行，旧蓝白体系）属于推倒重来前的旧工程，本次不动。** 新工程按本表重建。

### 1.2 Web（案例池 / 运营后台）

在全局 CSS 的 `:root` 声明同名变量，值与本表一致。

### 1.3 硬规则

1. **禁止硬编码色值**。例外仅限 `#fff` / `#000` / `transparent` / `inherit` / `currentColor`。
2. **禁止在组件内重新定义 token**。组件样式用 `var(--token)`，不改值。
3. 新增 token 必须先改本表，再改实现（`docs-before-code`）。
4. token 命名用 `--类别-语义-档位`，如 `--color-danger-light`。

---

## 2. 色彩

### 2.1 品牌 / 确认色（墨绿）

**品牌色即状态色**：墨绿不代表品牌，它代表**事实与确认**。

| Token | 色值 | RGB | 用途 |
| --- | --- | --- | --- |
| `--color-primary` | `#1F4E3D` | 31, 78, 61 | 主按钮、链接、选中态、已确认状态 |
| `--color-primary-light` | `#E7EFEA` | 231, 239, 234 | 主色浅底、标签背景 |
| `--color-primary-soft` | `#F2F6F3` | 242, 246, 243 | 选中/悬停浅底、信息提示条底 |
| `--color-primary-border` | `#C3D6CA` | 195, 214, 202 | 描边型次按钮、选中描边 |
| `--color-success` | `#2F6B4F` | 47, 107, 79 | 勾选、已完成（比品牌色略亮，区分「动作」与「状态」） |
| `--color-success-light` | `#E9F1EC` | 233, 241, 236 | 成功态浅底 |
| `--color-success-border` | `#CFE0D6` | 207, 224, 214 | 成功态描边 |

### 2.2 风险色（朱砂）

| Token | 色值 | RGB | 用途 |
| --- | --- | --- | --- |
| `--color-danger` | `#B5442A` | 181, 68, 42 | 待确认、风险、逾期、**印章** |
| `--color-danger-light` | `#FBEFEA` | 251, 239, 234 | 风险态浅底 |
| `--color-danger-deep` | `#8E3520` | 142, 53, 32 | 浅底上的文字 |
| `--color-danger-border` | `#EFD3C8` | 239, 211, 200 | 风险态描边 |

### 2.3 提醒色（琥珀）

| Token | 色值 | RGB | 用途 |
| --- | --- | --- | --- |
| `--color-warning` | `#9A6B12` | 154, 107, 18 | 提醒、暂缓、等件 |
| `--color-warning-light` | `#FAF2E0` | 250, 242, 224 | 提醒态浅底 |
| `--color-warning-deep` | `#7A5510` | 122, 85, 16 | 浅底上的文字 |
| `--color-warning-border` | `#EADBB8` | 234, 219, 184 | 提醒态描边 |

### 2.4 中性色（暖调）

| Token | 色值 | RGB | 用途 |
| --- | --- | --- | --- |
| `--color-text-primary` | `#1A1D1A` | 26, 29, 26 | 标题、正文主色 |
| `--color-text-secondary` | `#5A5F58` | 90, 95, 88 | 次要说明、元信息 |
| `--color-text-tertiary` | `#8A8F87` | 138, 143, 135 | 占位、辅助时间 |
| `--color-text-disabled` | `#B0B4AC` | 176, 180, 172 | 禁用文字 |
| `--color-border` | `#E6E2D9` | 230, 226, 217 | 卡片描边、输入框描边 |
| `--color-border-soft` | `#EDE9E1` | 237, 233, 225 | 导航栏、底栏分隔 |
| `--color-divider` | `#F2EFE8` | 242, 239, 232 | 行内分隔线 |
| `--color-bg-page` | `#FAF8F4` | 250, 248, 244 | 页面背景（暖纸白） |
| `--color-bg-card` | `#FFFFFF` | 255, 255, 255 | 卡片、模块背景 |
| `--color-bg-muted` | `#F6F4EE` | 246, 244, 238 | 信息条、次级区块底 |
| `--color-bg-disabled` | `#F6F4EE` | 246, 244, 238 | 禁用按钮底 |
| `--color-paper` | `#FFFEFB` | 255, 254, 251 | 值班簿卡片纸面 |
| `--color-paper-warm` | `#FAF7F0` | 250, 247, 240 | 暖纸层次与次级区块 |
| `--color-ink-green` | `#173F32` | 23, 63, 50 | 首页刊头、案例封面、责任单据刊头 |

### 2.5 遮罩

| Token | 值 | 用途 |
| --- | --- | --- |
| `--color-mask` | `rgba(26, 29, 26, .45)` | 底部弹层遮罩 |
| `--color-mask-strong` | `rgba(26, 29, 26, .5)` | 居中对话框遮罩 |
| `--color-photo-scrim` | `linear-gradient(transparent, rgba(20, 22, 20, .78))` | 照片说明条遮罩 |

### 2.6 印章专用

| Token | 值 | 用途 |
| --- | --- | --- |
| `--color-stamp` | `#B5442A` | 印章描边与文字（同 `--color-danger`） |
| `--color-stamp-bg` | `rgba(181, 68, 42, .03)` | 印章底色 |
| `--color-stamp-inner` | `rgba(181, 68, 42, .45)` | 印章内圈描边透明度 |

### 2.7 色彩硬规则

1. **全站只用三种语义色**（墨绿 / 朱砂 / 琥珀），不得新增第四种主语义色。
2. **状态不只靠颜色**：必须同时有形状 + 文字 + 描边。
3. **浅底上不用 main 色当文字**，用 `deep` 档（对比度不足）。
4. **不做彩色渐变头图**；墨绿刊头仅允许同色系的低对比度材质渐变，不得影响文字对比度。
5. 促销不用纯红铺底；危险动作用白底 + 危险色描边。

---

## 3. 字体

### 3.1 字体族

| Token | 值 | 用途 |
| --- | --- | --- |
| `--font-serif` | `Songti SC, STSong, Noto Serif SC, Source Han Serif SC, SimSun, serif` | 页面标题、单据抬头、金额大字、印章 |
| `--font-sans` | `-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif` | 正文、按钮、标签、表单 |
| `--font-mono` | `ui-monospace, SF Mono, Menlo, Consolas, Cascadia Mono, monospace` | 时间、哈希、凭据编号 |

**衬线使用边界**：

- 衬线**只用于标题与档案类页面**（单据标题、案例标题、确认页、印章）。
- **操作密集页正文必须用黑体**（工作台、施工、报价、检测），保证车间强光下可读。
- 原因：衬线在小程序真机上依赖系统字体，iOS 与 Android 各家不完全一致。

### 3.2 字号

级差不小于 2px。2026-12-05 起整体上调一档（内测观感偏小），下表为现行值，`styles/tokens.wxss` 为准。

| Token | 值 | 行高 | 用途 |
| --- | --- | --- | --- |
| `--font-display` | `35px` | 1.2 | 老板日报大数字、收费页月费（衬线） |
| `--font-h1` | `24px` | 1.45 | 页面主标题（衬线） |
| `--font-h2` | `16.5px` | 1.45 | 卡片标题、列表项名 |
| `--font-body` | `15px` | 1.55 | 正文 |
| `--font-body-sm` | `13.5px` | 1.6 | 次级正文、列表说明 |
| `--font-caption` | `13px` | 1.55 | 辅助说明 |
| `--font-label` | `12px` | 1.5 | 分区标题、标签、表单标签 |
| `--font-micro` | `11.5px` | 1.4 | 时间、状态 Pill、元信息 |
| `--font-price` | `22px` | 1.3 | 金额（加粗） |
| `--font-price-sm` | `16px` | 1.3 | 列表内金额 |

### 3.3 字重与字距

| Token | 值 | 用途 |
| --- | --- | --- |
| `--weight-regular` | `400` | 正文 |
| `--weight-medium` | `500` | 次级强调 |
| `--weight-semibold` | `600` | 按钮、标签、列表项名 |
| `--weight-bold` | `700` | 标题、金额 |
| `--tracking-tight` | `-.01em` | 大数字、金额 |
| `--tracking-normal` | `0` | 正文 |
| `--tracking-wide` | `.04em` | 分区标题 |
| `--tracking-wider` | `.12em` | 导航分组标题 |
| `--tracking-stamp` | `.16em` | 印章状态文字 |

### 3.4 数字

| 规则 | 说明 |
| --- | --- |
| `font-variant-numeric: tabular-nums` | **所有数字必用**，保证金额、里程、工时纵向对齐 |
| 金额加粗 | 不用颜色区分金额大小（颜色只表达状态） |
| 大数字用衬线 | `--font-display` 呈现档案感 |

---

## 4. 间距

| Token | 值 | 用途 |
| --- | --- | --- |
| `--space-2xs` | `4px` | 标签内边距、微调 |
| `--space-xs` | `6px` | 图标与文字、照片缩略图间距 |
| `--space-sm` | `8px` | 按钮组间距、元素间距 |
| `--space-md` | `12px` | 卡片间垂直间距、列表项内边距 |
| `--space-lg` | `15px` | 卡片内边距 |
| `--space-xl` | `16px` | 分区上下内边距 |
| `--space-2xl` | `18px` | 页面底部留白 |
| `--space-3xl` | `22px` | 弹层内边距 |

### 页面级间距

| 项 | 值 |
| --- | --- |
| 页面左右边距 | `14px` |
| 分区顶部内边距 | `16px` |
| 分区底部内边距（最后一个） | `18px` |
| 卡片内边距 | `15px` |
| 卡片间垂直间距 | `12px` |
| 底栏内边距 | `10px 14px 14px` |

---

## 5. 圆角

| Token | 值 | 用途 |
| --- | --- | --- |
| `--radius-xs` | `3px` | 状态 Pill、标签 |
| `--radius-sm` | `4px` | 照片、输入框、提示条 |
| `--radius-md` | `6px` | 卡片、按钮、对话框 |
| `--radius-lg` | `12px` | 底部弹层顶部 |
| `--radius-full` | `50%` | 印章、头像、圆形图标底 |

> V3.0 变更：圆角从旧版 13px 收到 6px。档案感需要克制，工具需要精确。

---

## 6. 描边与阴影

### 6.1 描边

| Token | 值 | 用途 |
| --- | --- | --- |
| `--border-width` | `1px` | 卡片、输入框、按钮描边 |
| `--border-width-strong` | `1.5px` | 选中态、选项卡片 |
| `--border-width-stamp` | `2px` | 印章外圈 |
| `--border-style-dashed` | `dashed` | 空态占位、兜底选项 |

### 6.2 阴影

| Token | 值 | 用途 |
| --- | --- | --- |
| `--shadow-none` | `none` | **界面内所有元素** |
| `--shadow-focus` | `0 0 0 3px var(--color-primary-light)` | 输入框聚焦环 |
| `--shadow-prototype` | `0 18px 48px rgba(26, 29, 26, .18)` | **仅原型手机外框**，实现时不得使用 |
| `--shadow-card` | `0 4px 16px rgba(48, 42, 32, .045)` | 值班簿纸卡的极轻分层，真机评审后启用 |

> 2026-12-05 视觉评审更新：界面仍不得使用高耸、浮夸阴影；允许 `--shadow-card` 与刊头极低对比度材质渐变。正文卡片默认保持平面，重点刊头和纸卡才使用轻微层次。

> **现行规则：默认不用阴影。** 需要纸卡层次时仅使用 `--shadow-card`；输入框聚焦仍使用 `--shadow-focus`。

---

## 7. 尺寸

### 7.1 控件高度

| Token | 值 | 用途 |
| --- | --- | --- |
| `--height-button` | `46px` | 主按钮 |
| `--height-button-sm` | `36px` | 次级按钮 |
| `--height-button-xs` | `30px` | 极小按钮 |
| `--height-input` | `44px` | 输入框（单行） |
| `--height-input-area` | `70px` | 多行输入框 |
| `--height-nav` | `48px` | 顶部导航栏 |
| `--height-tabbar` | `54px` | 底部标签栏 |
| `--height-status` | `36px` | 状态栏（原型） |

### 7.2 图标尺寸

| Token | 值 | 用途 |
| --- | --- | --- |
| `--icon-xs` | `10px` | 照片角标、印章内图标 |
| `--icon-sm` | `11px` | 圆形勾选、列表前缀 |
| `--icon-md` | `13px` | 行内图标、提示条 |
| `--icon-lg` | `15px` | 按钮内图标、选项标题 |
| `--icon-xl` | `18px` | 空态占位、大按钮 |
| `--icon-2xl` | `20px` | 底部标签栏、导航返回 |

### 7.3 照片尺寸

| Token | 值 | 用途 |
| --- | --- | --- |
| `--photo-ratio-main` | `4 / 3` | 检测发现、施工留证主图 |
| `--photo-ratio-square` | `1 / 1` | 缩略图 |
| `--photo-size-thumb` | `100px` | 缩略图边长 |
| `--photo-size-thumb-sm` | `52px` | 里程表、油量表 |
| `--photo-size-add` | `100px` | 添加照片占位框 |

### 7.4 印章尺寸

| Token | 值 | 用途 |
| --- | --- | --- |
| `--stamp-size` | `112px` | 大章（确认完成页） |
| `--stamp-size-sm` | `74px` | 小章（证据本、导出记录） |
| `--stamp-rotate` | `-8deg` | 倾斜角度 |
| `--stamp-inset` | `5px` | 内圈描边内缩 |

### 7.5 其他

| Token | 值 | 用途 |
| --- | --- | --- |
| `--width-phone` | `375px` | 原型手机框宽度 |
| `--height-phone` | `760px` | 原型手机框高度 |
| `--width-sidebar` | `252px` | 原型左侧导航宽度 |
| `--z-nav` | `5` | 吸顶导航 |
| `--z-sheet` | `20` | 底部弹层 |
| `--z-dialog` | `25` | 居中对话框 |

---

## 8. 动效

**克制。** 工具要快，不要表演。

| Token | 值 | 用途 |
| --- | --- | --- |
| `--duration-fast` | `120ms` | 按钮按下、状态切换 |
| `--duration-base` | `200ms` | 弹层出现、页面切换 |
| `--ease-out` | `cubic-bezier(.2, .8, .2, 1)` | 进场 |
| `--ease-in-out` | `cubic-bezier(.4, 0, .2, 1)` | 位移 |

**禁止**：飞入、弹跳、粒子、循环闪烁、视差滚动。

---

## 9. 令牌命名规范

```
--{类别}-{语义}-{档位}
```

| 类别 | 说明 | 示例 |
| --- | --- | --- |
| `color` | 颜色 | `--color-primary-light` |
| `font` | 字体族与字号 | `--font-h1` |
| `weight` | 字重 | `--weight-semibold` |
| `tracking` | 字距 | `--tracking-wide` |
| `space` | 间距 | `--space-md` |
| `radius` | 圆角 | `--radius-md` |
| `border` | 描边 | `--border-width-strong` |
| `shadow` | 阴影 | `--shadow-focus` |
| `height` | 控件高度 | `--height-button` |
| `icon` | 图标尺寸 | `--icon-md` |
| `photo` | 照片尺寸 | `--photo-size-thumb` |
| `stamp` | 印章 | `--stamp-size` |
| `z` | 层级 | `--z-sheet` |
| `duration` | 动效时长 | `--duration-base` |

**档位约定**：`light`（浅底）/ `deep`（浅底上的文字）/ `border`（描边）/ `soft`（更浅的底）/ `strong`（加强）。

---

## 10. 与旧体系的对照

新工程按本表建 token；旧工程的 `styles/tokens.wxss` **不动**。

| 旧 token（已弃用） | 旧值 | 新 token | 新值 |
| --- | --- | --- | --- |
| `--color-primary` | `#2f6bff` | `--color-primary` | `#1F4E3D` |
| `--color-primary-light` | `#e8f0ff` | `--color-primary-light` | `#E7EFEA` |
| `--color-primary-dark` | `#1d4ed8` | （移除，用 `--color-primary`） | — |
| `--color-primary-soft` | `#f5f8ff` | `--color-primary-soft` | `#F2F6F3` |
| `--color-primary-border` | `#c9daff` | `--color-primary-border` | `#C3D6CA` |
| `--color-text-primary` | `#1b2433` | `--color-text-primary` | `#1A1D1A` |
| `--color-text-secondary` | `#7c8798` | `--color-text-secondary` | `#5A5F58` |
| `--color-text-tertiary` | `#98a2b3` | `--color-text-tertiary` | `#8A8F87` |
| `--color-border` | `#e7ecf4` | `--color-border` | `#E6E2D9` |
| `--color-border-soft` | `#eef2f8` | `--color-border-soft` | `#EDE9E1` |
| `--color-divider` | `#f3f5f9` | `--color-divider` | `#F2EFE8` |
| `--color-bg-page` | `#eef2f8` | `--color-bg-page` | `#FAF8F4` |
| `--color-bg-muted` | `#f7f9fd` | `--color-bg-muted` | `#F6F4EE` |
| `--color-success` | `#12b76a` | `--color-success` | `#2F6B4F` |
| `--color-warning` | `#f79009` | `--color-warning` | `#9A6B12` |
| `--color-danger` | `#f04438` | `--color-danger` | `#B5442A` |
| `--color-info` | `#14c9c9` | **移除**（信息态用 `--color-primary`） | — |
| `--radius-*`（13px 系） | 13px | `--radius-md` | 6px |
| `--shadow-*`（卡片阴影） | 有 | **移除**（改描边） | — |
| `--color-grad-*`（渐变） | 有 | **移除**（不做渐变头图） | — |

**移除的 token**：`--color-info`、`--color-grad-*`、`--shadow-*`（除 focus）、`--color-mch-*`（旧工程商家端别名）。

---

## 11. 变更记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| V3.0 | 2026-12-04 | 全表重建：墨绿品牌色、暖纸白底、衬线字体栈、圆角收到 6px、移除阴影与渐变、新增印章与照片 token |
| V2.x | 2026-12-01 | （已归档）维修主线 v3 蓝白 token |
