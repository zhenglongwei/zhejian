# 测试照片素材（内部原型用）

> 仅用于小程序内部原型、流程演示和联调测试。**不要**随正式案例公开上线。

## 版权与来源

- 图片来自图库（图虫、Adobe、VCG、Freepik、Dreamstime）或车行官网页面，未取得商用授权。
- 部分结果为 AI 生成图，只能做视觉占位，不能当作真实施工证据。
- 正式案例必须使用本店实拍、已脱敏并通过机审的照片，不可直接复用本目录素材。

## 打包目录（assets/photos，会进入小程序包）

以下 8 张已接到 `services/mock.js` 的维修单照片或案例封面，无人物，或仅出现手套/手、工具；公开前仍需人工复核车牌、车窗反射、背景招牌与可识别特征。

| 文件 | 用途 | 阶段 |
| --- | --- | --- |
| intake-door-1.jpg | 深色车门划痕/漆面特写（p_001、案例 c_001 封面） | 接车 |
| intake-door-2.jpg | 白色车门漆面痕迹特写（p_002） | 接车 |
| brake-pads-hand.jpg | 手套手持新旧刹车片对比（p_101、案例 c_002 封面） | 检测 |
| brake-pads-hand-new.jpg | 新手持刹车片对比（p_102） | 检测/施工 |
| engine-bay-clean.jpg | 干净发动机舱空镜（p_201） | 检测 |
| engine-bay-dusty.jpg | 发动机舱灰尘细节（p_301、案例 c_003 封面） | 检测/施工 |
| engine-bay-detail.jpg | 发动机舱零件特写（p_401） | 检测 |
| air-filter-compare.jpg | 新旧空气滤芯对比（p_501） | 保养/施工 |

## 未打包目录（docs/05_评审，被打包规则忽略）

### test-assets-spare/（备用公开候选）

无人物，暂未接入 mock，需要时可复制回 `assets/photos/`：

- intake-door-3.jpg、intake-door-4.jpg、brake-pads-compare.jpg、brake-drum.jpg、chassis-brake.jpg、wheel-suspension.jpg

### test-assets-internal/（不可公开）

含技师全身、面部或人物主体，按隐私规则**不得**进入公开案例，仅用于内部演示“施工中”状态。接入测试数据时应标记为 `publicEligible=false`：

- mechanic-inspect.jpg：技师照灯检查发动机舱（全身/面部）
- spray-booth.jpg：烤漆房喷漆（防护服口罩，人物主体）
- hood-spray.jpg：引擎盖喷漆（防护服口罩+手套）

## 隐私口径（与业务规则一致）

- 肩部以上（头部、面部、颈部）不得入镜。
- 以人物为主体的照片（背影、全身、躯干特写）不得公开。
- 施工中偶然带入的手、脚、工具允许，但不得出现人脸、纹身、工牌等可识别特征。
- 车牌、车窗反射人脸、背景招牌需在公开前二次确认。
