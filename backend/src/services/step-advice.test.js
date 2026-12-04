const test = require('node:test')
const assert = require('node:assert/strict')
const {
  parseWorkAdvice,
  parseDeliveryAdvice,
  parseInspectionAdvice,
  inspectStepsFromRaw,
  contextOf,
  workInstruction,
  inspectionInstruction,
} = require('./step-advice.service')

test('施工对不上时优先用模型写的实质意见', () => {
  const got = parseWorkAdvice({
    gaps: [
      { kind: 'missing', title: '下摆臂', body: '报价有这项，施工还没有照片。补上这一项的施工图。' },
      { kind: 'extra', title: '平衡杆', body: '施工做了，报价没有。若要向车主另收，先走补充报价。' },
      { kind: 'photo', title: '轮胎', body: '报价有这项，施工没有说明。补一句做成了什么。' },
      { kind: 'nope', title: '丢掉', body: '丢掉。' },
    ],
    items: [],
  }, [])
  assert.equal(got.scope, 'process')
  assert.equal(got.gaps.length, 2)
  assert.equal(got.gaps[0].kind, 'missing')
  assert.equal(got.gaps[0].body, '报价有这项，施工还没有照片。补上这一项的施工图。')
  assert.equal(got.gaps[1].kind, 'extra')
  assert.match(got.gaps[1].body, /补充报价|没有/)
})

test('拆分建议按已有施工项归组，可拆成多张', () => {
  const slots = [
    { slot: 1, url: 'https://cdn.example/a.jpg', partName: '钣喷', findingId: 'a' },
    { slot: 2, url: 'https://cdn.example/b.jpg', partName: '钣喷', findingId: 'a' },
  ]
  const got = parseWorkAdvice({
    gaps: [],
    items: [],
    拆分建议: [
      { 项目: '维修发动机', 图片: ['图1'], 描述: '这张是发动机。' },
      { 项目: '钣喷', 图片: ['图2'], 描述: '这张是钣喷。' },
      { 项目: '不存在的项', 图片: ['图1'], 描述: '忽略。' },
    ],
  }, [
    { id: 'a', name: '钣喷', note: '', photos: 2 },
    { id: 'b', name: '维修发动机', note: '', photos: 0 },
  ], slots)
  assert.equal(got.groups.length, 1)
  assert.equal(got.groups[0].findingId, 'a')
  assert.equal(got.groups[0].groups.length, 2)
  assert.equal(got.groups[0].groups[0].partName, '维修发动机')
  assert.equal(got.groups[0].groups[1].partName, '钣喷')
  assert.equal(got.groups[0].canApply, true)
})

test('空说明才给车主向的描述，看图复述和已写说明都不出', () => {
  const got = parseWorkAdvice({
    gaps: [],
    items: [
      { id: 'a', body: '语句已经改顺了。', supplement: '照片里旧胶套已经拆下。' },
      { id: 'b', body: '更换了已经开裂的下摆臂胶套。', supplement: '不要这句' },
      { id: 'c', body: '施工第1张可见技师整理套筒扳手。', supplement: '' },
      { id: 'd', body: '编一段没拍到的。', supplement: '' },
    ],
  }, [
    { id: 'a', name: '下摆臂', note: '胶套开裂已换', photos: 1 },
    { id: 'b', name: '下摆臂胶套', note: '', photos: 2 },
    { id: 'c', name: '底盘', note: '', photos: 4 },
    { id: 'd', name: '平衡杆', note: '', photos: 0 },
  ])
  assert.equal(got.items.length, 1)
  assert.equal(got.items[0].partName, '下摆臂胶套')
  assert.equal(got.items[0].body, '更换了已经开裂的下摆臂胶套。')
  assert.equal(got.items[0].display, '下摆臂胶套建议描述为：更换了已经开裂的下摆臂胶套。')
  assert.equal(got.gaps.length, 0)
})

test('报价里没有的施工项，提醒之外仍保留施工描述', () => {
  const got = parseWorkAdvice({
    gaps: [{ kind: 'extra', title: '平衡杆', body: '施工做了平衡杆，报价表里没有这一行。' }],
    items: [
      { id: 'a', body: '更换了已经松动的平衡杆。' },
      { id: 'b', body: '更换了开裂的下摆臂胶套。' },
    ],
  }, [
    { id: 'a', name: '平衡杆', note: '', photos: 2 },
    { id: 'b', name: '下摆臂胶套', note: '', photos: 1 },
  ])
  assert.equal(got.gaps.length, 1)
  assert.match(got.gaps[0].body, /报价/)
  assert.equal(got.items.length, 2)
  assert.equal(got.items[0].partName, '平衡杆')
  assert.equal(got.items[0].display, '平衡杆建议描述为：更换了已经松动的平衡杆。')
  assert.equal(got.items[1].display, '下摆臂胶套建议描述为：更换了开裂的下摆臂胶套。')
})

function inspectSplitGroups(raw, photos) {
  const slots = photos.map((url, i) => ({
    slot: i + 1,
    url,
    findingId: 'pile',
  }))
  return parseInspectionAdvice(
    { 故障分析: '异响。', 检测顺序: [], 拆分建议: raw },
    [{ id: 'pile', name: '', note: '', photos: photos.length }],
    photos,
    slots,
  ).edits.find((row) => row.findingId === 'pile')
}

test('拆分建议图片写成嵌套数组时仍能对上多张图', () => {
  const got = parseInspectionAdvice(
    {
      故障分析: '底盘衬套异响。',
      检测顺序: [],
      拆分建议: [
        { 检测项目: '维修过程记录', 图片: [['图1']], 描述: '工位记录。', 处理意见: '仅记录' },
        {
          检测项目: '底盘检测',
          图片: [['图2', '图3', '图4', '图5', '图6']],
          描述: '衬套破裂，需更换。',
          处理意见: '需处理',
        },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 6 }],
    [],
    [
      { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
      { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
      { slot: 3, url: 'https://a/3.jpg', findingId: 'pile' },
      { slot: 4, url: 'https://a/4.jpg', findingId: 'pile' },
      { slot: 5, url: 'https://a/5.jpg', findingId: 'pile' },
      { slot: 6, url: 'https://a/6.jpg', findingId: 'pile' },
    ],
  )
  const split = got.edits.find((row) => row.findingId === 'pile')
  assert.equal(split.groups.length, 2)
  assert.equal(split.groups[0].partName, '维修过程记录')
  assert.equal(split.groups[0].images.length, 1)
  assert.equal(split.groups[1].partName, '底盘检测')
  assert.equal(split.groups[1].images.length, 5)
  assert.equal(split.groups[1].imageLabel, '图2、图3、图4、图5、图6')
  assert.equal(split.groups[1].result, '需处理')
  assert.equal(split.canApply, true)
})

test('图片一张一个小数组时仍按组收齐', () => {
  const split = inspectSplitGroups(
    [{ 检测项目: '底盘检测', 图片: [['图1'], ['图2'], ['图4'], ['图5']], 描述: '底盘件。', 处理意见: '需处理' }],
    ['https://a/1.jpg', 'https://a/2.jpg', 'https://a/3.jpg', 'https://a/4.jpg', 'https://a/5.jpg'],
  )
  assert.equal(split.groups.length, 1)
  assert.equal(split.groups[0].imageLabel, '图1、图2、图4、图5')
})

test('图片写成一段才按顿号逗号切开', () => {
  const split = inspectSplitGroups(
    [{ 检测项目: '底盘检测', 图片: '图2、图3,图4', 描述: '衬套。', 处理意见: '需处理' }],
    ['https://a/1.jpg', 'https://a/2.jpg', 'https://a/3.jpg', 'https://a/4.jpg'],
  )
  assert.equal(split.groups.length, 1)
  assert.equal(split.groups[0].imageLabel, '图2、图3、图4')
})

test('图片写成对象或再深一层时丢掉这一组', () => {
  const photos = ['https://a/1.jpg', 'https://a/2.jpg']
  assert.equal(inspectSplitGroups(
    [{ 检测项目: '底盘检测', 图片: { slot: 1 }, 描述: '对象不当图号。', 处理意见: '需处理' }],
    photos,
  ), undefined)
  assert.equal(inspectSplitGroups(
    [{ 检测项目: '底盘检测', 图片: [[['图2']]], 描述: '再深一层丢掉。', 处理意见: '需处理' }],
    photos,
  ), undefined)
})

test('图片写成说明句子时不把句中数字当成图号', () => {
  const split = inspectSplitGroups(
    [{ 检测项目: '底盘检测', 图片: '衬套开裂，建议更换。', 描述: '不能当图。', 处理意见: '需处理' }],
    ['https://a/1.jpg', 'https://a/2.jpg'],
  )
  assert.equal(split, undefined)
})

test('检测意见按关键字整理：同条里划痕并组、底盘另组', () => {
  const got = parseInspectionAdvice(
    {
      故障诊断: '左后门有划痕，底盘有锈。',
      检测顺序: ['先按诉求看异响', '再看左后门漆面是否露底'],
      拆分建议: [
        { 检测项目: '划痕检测', 图片: ['图1', '图2'], 描述: '两张都是左后门下沿漆面划痕，建议核对是否露底。' },
        { 检测项目: '底盘检修', 图片: ['图3'], 描述: '排气管附近有锈斑，建议再看悬挂。' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 3 }],
    ['https://a/1.jpg', 'https://a/2.jpg', 'https://a/3.jpg'],
    [
      { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
      { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
      { slot: 3, url: 'https://a/3.jpg', findingId: 'pile' },
    ],
  )
  assert.match(got.faultAnalysis, /划痕/)
  assert.equal(got.inspectOrder.length, 2)
  assert.equal(got.partHints.length, 0)
  const split = got.edits.find((row) => row.findingId === 'pile')
  assert.ok(split)
  assert.equal(split.groups.length, 2)
  assert.equal(split.groups[0].partName, '划痕检测')
  assert.equal(split.groups[0].images.length, 2)
  assert.equal(split.groups[0].imageLabel, '图1、图2')
  assert.match(split.groups[0].advice, /露底/)
  assert.equal(split.groups[1].partName, '底盘检修')
  assert.equal(split.groups[1].images[0].url, 'https://a/3.jpg')
  assert.equal(got.edits.some((row) => row.kind === 'photo'), false)
})

test('检测顺序写成整段时仍能展示，不并进拆分', () => {
  const got = parseInspectionAdvice(
    {
      故障诊断: '左后门漆面剥落。',
      检测顺序: '1. 先按异响查底盘悬挂\n2. 再查制动踏板行程',
      拆分建议: [],
    },
    [{ id: 'a', name: '', note: '', photos: 1 }],
    ['https://a/1.jpg'],
    [{ slot: 1, url: 'https://a/1.jpg', findingId: 'a' }],
  )
  assert.equal(got.inspectOrder.length, 2)
  assert.match(got.inspectOrder[0], /悬挂/)
  assert.equal(got.edits.filter((row) => row.groups && row.groups.length >= 2).length, 0)
})

test('同一项目名的图收成一组，字面不同的名称不合并', () => {
  const slots = [
    { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
    { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
    { slot: 3, url: 'https://a/3.jpg', findingId: 'pile' },
  ]
  const merged = parseInspectionAdvice(
    {
      故障诊断: '划痕和底盘。',
      检测顺序: ['先看漆面'],
      拆分建议: [
        { 检测项目: '划痕检测', 图片: ['图1'], 描述: '左侧划痕。' },
        { 检测项目: '划痕检测', 图片: ['图2'], 描述: '同一处另一角度。' },
        { 检测项目: '底盘检修', 图片: ['图3'], 描述: '底盘有锈。' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 3 }],
    [],
    slots,
  )
  const split = merged.edits.find((row) => row.findingId === 'pile')
  assert.equal(split.groups.length, 2)
  assert.equal(split.groups[0].images.length, 2)

  const distinct = parseInspectionAdvice(
    {
      故障诊断: '两处漆面。',
      检测顺序: ['先看漆面'],
      拆分建议: [
        { 检测项目: '划痕', 图片: ['图1'], 描述: '短名。' },
        { 检测项目: '划痕检测', 图片: ['图2'], 描述: '全名。' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 2 }],
    [],
    slots.slice(0, 2),
  )
  const names = distinct.edits.find((row) => row.findingId === 'pile').groups.map((g) => g.partName)
  assert.deepEqual(names, ['划痕', '划痕检测'])
})

test('处理意见只收四档，同名组合时留下更需要动手的一档', () => {
  const slots = [
    { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
    { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
    { slot: 3, url: 'https://a/3.jpg', findingId: 'pile' },
  ]
  const got = parseInspectionAdvice(
    {
      故障分析: '漆面、底盘、制动盘。',
      检测顺序: [],
      拆分建议: [
        { 检测项目: '划痕检测', 图片: ['图1'], 描述: '漆面已露底。', 处理意见: '需处理' },
        { 检测项目: '底盘检测', 图片: ['图2'], 描述: '连接正常。', 处理意见: '状态良好' },
        { 检测项目: '制动盘检查', 图片: ['图3'], 描述: '只看到外观。', 处理意见: '建议更换' },
        { 检测项目: '划痕检测', 图片: ['图1'], 描述: '另一句。', 处理意见: '需关注' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 3 }],
    [],
    slots,
  )
  const groups = got.edits[0].groups
  const byName = Object.fromEntries(groups.map((row) => [row.partName, row.result]))
  assert.equal(byName['划痕检测'], '需处理')
  assert.equal(byName['底盘检测'], '状态良好')
  assert.equal(byName['制动盘检查'], '')
})

test('只有一组时仍展示拆分建议，但不能应用', () => {
  const got = parseInspectionAdvice(
    {
      故障诊断: '三张都是左后门划痕。',
      检测顺序: ['先核对漆面是否露底'],
      拆分建议: [
        { 检测项目: '划痕检测', 图片: ['图1', '图2', '图3'], 描述: '同一处划痕。' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 3 }],
    [],
    [
      { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
      { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
      { slot: 3, url: 'https://a/3.jpg', findingId: 'pile' },
    ],
  )
  assert.match(got.faultAnalysis, /划痕/)
  assert.equal(got.inspectOrder.length, 1)
  assert.equal(got.edits.length, 1)
  assert.equal(got.edits[0].canApply, false)
  assert.equal(got.edits[0].groups.length, 1)
  assert.equal(got.edits[0].groups[0].partName, '划痕检测')
})

test('建议补充检测主键可读，旧键检测顺序仍兼容', () => {
  const got = parseInspectionAdvice(
    {
      故障分析: '1. 机油机滤到期。\n2. 底盘异响。',
      建议补充检测: ['机油机滤尚未拍照'],
      拆分建议: [],
    },
    [],
    [],
    [],
  )
  assert.deepEqual(got.inspectOrder, ['机油机滤尚未拍照'])
  const legacy = parseInspectionAdvice(
    { 故障分析: '异响。', 检测顺序: ['先查底盘'], 拆分建议: [] },
    [],
    [],
    [],
  )
  assert.deepEqual(legacy.inspectOrder, ['先查底盘'])
})

test('故障分析键可读，检测顺序为空则不保留', () => {
  const got = parseInspectionAdvice(
    {
      故障分析: '1. 漆面损伤。\n2. 底盘锈蚀。',
      检测顺序: [],
      拆分建议: [
        { 检测项目: '划痕检测', 图片: ['图1'], 描述: '漆面划痕。' },
        { 检测项目: '底盘检测', 图片: ['图2'], 描述: '底盘锈迹。' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 2 }],
    [],
    [
      { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
      { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
    ],
  )
  assert.match(got.faultAnalysis, /漆面损伤/)
  assert.match(got.faultAnalysis, /\n/)
  assert.equal(got.inspectOrder.length, 0)
  assert.equal(got.edits.length, 1)
  assert.equal(got.edits[0].canApply, true)
  assert.equal(got.edits[0].groups.length, 2)
})

test('逐张看图和逐张归类只进步骤日志，不参与拆分', () => {
  const raw = {
    故障分析: '1. 漆面受损。',
    逐张看图: [
      { 图: '图1', 内容: '车门漆面。' },
      { 图: '图2', 内容: '底盘。' },
    ],
    逐张归类: [
      { 图: '图1', 检测项目: '划痕检测' },
      { 图: '图2', 检测项目: '底盘检测' },
    ],
    拆分建议: [{ 检测项目: '划痕检测', 图片: ['图1'], 描述: '漆面划痕。' }],
    检测顺序: ['底盘这次没有对应照片'],
  }
  const got = parseInspectionAdvice(
    raw,
    [{ id: 'pile', name: '', note: '', photos: 2 }],
    [],
    [
      { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
      { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
    ],
  )
  assert.equal(got.edits.length, 1)
  assert.equal(got.edits[0].groups.length, 1)
  assert.equal(got.edits[0].groups[0].partName, '划痕检测')
  assert.equal(JSON.stringify(got).includes('逐张看图'), false)

  const steps = inspectStepsFromRaw(raw)
  assert.match(steps.步骤1_故障分析, /漆面受损/)
  assert.equal(steps.步骤2_逐张看图.length, 2)
  assert.equal(steps.步骤2_逐张看图[1].内容, '底盘。')
  assert.equal(steps.步骤3_逐张归类[1].检测项目, '底盘检测')
  assert.equal(steps.步骤4_拆分建议[0].检测项目, '划痕检测')
  assert.deepEqual(steps.步骤5_建议补充检测, ['底盘这次没有对应照片'])
})

test('图注和空壳不能变成拆分建议', () => {
  const slots = [
    { slot: 1, url: 'https://cdn/a.jpg', findingId: 'pile' },
    { slot: 2, url: 'https://cdn/b.jpg', findingId: 'pile' },
  ]
  const fromNotes = parseInspectionAdvice(
    {
      faultAnalysis: '1.漆面 2.制动',
      inspectOrder: ['先看漆面', '再测制动'],
      edits: [],
      imageNotes: [
        { slot: 1, partName: '车身漆面', note: '漆面剥落' },
        { slot: 2, partName: '制动盘', note: '盘面磨损' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 2 }],
    ['https://cdn/a.jpg', 'https://cdn/b.jpg'],
    slots,
  )
  assert.equal(fromNotes.edits.length, 0)
  assert.match(fromNotes.faultAnalysis, /漆面/)

  const emptyShell = parseInspectionAdvice(
    {
      故障诊断: '漆面和制动都要看。',
      检测顺序: ['先看漆面'],
      拆分建议: [{}, {}],
      edits: [
        {
          kind: 'item',
          findingId: 'pile',
          groups: [
            { partName: '车身漆面', advice: '擦伤', imageSlots: [1] },
            { partName: '制动系统', advice: '磨损', imageSlots: [2] },
          ],
        },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 2 }],
    [],
    slots,
  )
  assert.equal(emptyShell.edits.length, 0)
})

test('没有中文拆分键时，仍收下旧的分组字段', () => {
  const got = parseInspectionAdvice(
    {
      faultAnalysis: '两项损伤。',
      inspectOrder: ['先看漆面', '再测制动'],
      edits: [
        {
          kind: 'item',
          findingId: 'pile',
          groups: [
            { partName: '左后门下沿钣喷', advice: '漆面剥落需钣喷', imageNames: ['图1'] },
            { partName: '前制动盘磨损评估', advice: '盘面磨损需测厚', imageName: '图2' },
          ],
        },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 2 }],
    ['https://a/1.jpg', 'https://a/2.jpg'],
    [
      { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
      { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
    ],
  )
  const split = got.edits.find((row) => row.findingId === 'pile')
  assert.equal(split.groups.length, 2)
  assert.equal(split.groups[0].imageLabel, '图1')
  assert.equal(split.groups[1].images[0].url, 'https://a/2.jpg')
})

test('图号按槽位对照片，不跟本次附图下标走', () => {
  const got = parseInspectionAdvice(
    {
      故障诊断: '一处划痕，两处底盘锈蚀。',
      检测顺序: ['先看漆面划痕', '再查底盘锈蚀'],
      拆分建议: [
        { 检测项目: '划痕检测', 图片: ['图1'], 描述: '漆面擦伤' },
        { 检测项目: '底盘检修', 图片: [2, 3], 描述: '排气管与悬挂有锈' },
      ],
    },
    [{ id: 'mixed', name: '', note: '', photos: 3 }],
    ['https://cdn/chassis-a.jpg', 'https://cdn/chassis-b.jpg'],
    [
      { slot: 1, url: 'https://cdn/scratch.jpg', findingId: 'mixed' },
      { slot: 2, url: 'https://cdn/chassis-a.jpg', findingId: 'mixed' },
      { slot: 3, url: 'https://cdn/chassis-b.jpg', findingId: 'mixed' },
    ],
  )
  const split = got.edits.find((row) => row.findingId === 'mixed')
  assert.equal(split.groups[0].images[0].url, 'https://cdn/scratch.jpg')
  assert.equal(split.groups[1].images.length, 2)
  assert.equal(split.groups[1].images[0].url, 'https://cdn/chassis-a.jpg')
})

test('写错的项编号不影响，照片落在哪一条就归哪一条', () => {
  const got = parseInspectionAdvice(
    {
      faultAnalysis: '漆面和制动。',
      inspectOrder: ['先看漆面'],
      edits: [
        {
          kind: 'item',
          findingId: 'pile',
          groups: [
            { partName: '车身漆面', advice: '漆面剥落', imageSlots: [1] },
            { partName: '制动系统', advice: '盘面有沟', imageSlots: [2] },
          ],
        },
      ],
    },
    [{ id: 'fid_real', name: '', note: '', photos: 2 }],
    ['https://cdn/a.jpg', 'https://cdn/b.jpg'],
    [
      { slot: 1, url: 'https://cdn/a.jpg', findingId: 'fid_real' },
      { slot: 2, url: 'https://cdn/b.jpg', findingId: 'fid_real' },
    ],
  )
  const split = got.edits.find((row) => row.findingId === 'fid_real')
  assert.ok(split)
  assert.equal(split.groups.length, 2)
  assert.equal(got.edits.some((row) => row.findingId === 'pile'), false)
})

test('故障分析写成多条时仍是分行，不拼成逗号', () => {
  const got = parseInspectionAdvice(
    {
      故障诊断: ['1. 车门下沿漆面剥落。', '2. 制动盘表面磨损。'],
      检测顺序: ['先看漆面', '再测刹车盘'],
      拆分建议: [],
    },
    [{ id: 'fid_a', name: '', note: '', photos: 2 }],
    [],
    [
      { slot: 1, url: 'https://cdn/a.jpg', findingId: 'fid_a' },
      { slot: 2, url: 'https://cdn/b.jpg', findingId: 'fid_a' },
    ],
  )
  assert.match(got.faultAnalysis, /车门下沿/)
  assert.match(got.faultAnalysis, /制动盘/)
  assert.equal(/,2\./.test(got.faultAnalysis), false)
})

test('档位词不留在描述里', () => {
  const got = parseInspectionAdvice(
    {
      故障诊断: '底盘有锈，状态良好的部位不写。',
      检测顺序: ['先看锈蚀，需处理的先查'],
      拆分建议: [
        { 检测项目: '底盘检修', 图片: ['图1'], 描述: '锈斑需处理，放着会继续扩。' },
        { 检测项目: '划痕检测', 图片: ['图2'], 描述: '漆面有划痕。' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 2 }],
    [],
    [
      { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
      { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
    ],
  )
  assert.equal(/需处理|状态良好/.test(got.faultAnalysis), false)
  assert.equal(got.inspectOrder.some((line) => /需处理/.test(line)), false)
  assert.equal(/需处理/.test(got.edits[0].groups[0].advice), false)
  assert.match(got.edits[0].groups[0].advice, /锈斑/)
})

test('跨条的图不并成一条拆分', () => {
  const got = parseInspectionAdvice(
    {
      故障诊断: '两条都有照片。',
      检测顺序: ['先看漆面'],
      拆分建议: [
        { 检测项目: '划痕检测', 图片: ['图1', '图3'], 描述: '两张划痕不在同一条里。' },
        { 检测项目: '底盘检修', 图片: ['图2'], 描述: '底盘。' },
      ],
    },
    [
      { id: 'fid_a', name: '', note: '', photos: 2 },
      { id: 'fid_b', name: '', note: '', photos: 2 },
    ],
    [],
    [
      { slot: 1, url: 'https://cdn/a1.jpg', findingId: 'fid_a' },
      { slot: 2, url: 'https://cdn/a2.jpg', findingId: 'fid_a' },
      { slot: 3, url: 'https://cdn/b1.jpg', findingId: 'fid_b' },
      { slot: 4, url: 'https://cdn/b2.jpg', findingId: 'fid_b' },
    ],
  )
  const onA = got.edits.find((row) => row.findingId === 'fid_a')
  const onB = got.edits.find((row) => row.findingId === 'fid_b')
  assert.ok(onA)
  assert.equal(onA.groups.length, 2)
  assert.equal(onA.groups[0].images.length, 1)
  assert.equal(onA.groups.some((g) => g.images.some((img) => String(img.url).includes('b1'))), false)
  assert.ok(onB)
  assert.equal(onB.canApply, false)
  assert.equal(onB.groups.length, 1)
  assert.equal(onB.groups[0].images[0].url, 'https://cdn/b1.jpg')
})

test('故障诊断按看见的问题分行，换行保留', () => {
  const got = parseInspectionAdvice(
    {
      故障诊断: '1. 左后门下沿漆面剥落露底。\n2. 底盘悬挂与排气管有锈迹。',
      检测顺序: ['先看漆面', '再看底盘'],
      拆分建议: [
        { 检测项目: '划痕检测', 图片: ['图1', '图2'], 描述: '两张都是车门下沿漆面。' },
        { 检测项目: '底盘检修', 图片: ['图3'], 描述: '底盘与悬挂。' },
        { 检测项目: '制动盘检查', 图片: ['图4'], 描述: '制动盘盘面。' },
      ],
    },
    [{ id: 'pile', name: '', note: '', photos: 4 }],
    [],
    [
      { slot: 1, url: 'https://a/1.jpg', findingId: 'pile' },
      { slot: 2, url: 'https://a/2.jpg', findingId: 'pile' },
      { slot: 3, url: 'https://a/3.jpg', findingId: 'pile' },
      { slot: 4, url: 'https://a/4.jpg', findingId: 'pile' },
    ],
  )
  assert.match(got.faultAnalysis, /漆面剥落/)
  assert.match(got.faultAnalysis, /底盘悬挂/)
  assert.match(got.faultAnalysis, /\n/)
  const split = got.edits.find((row) => row.findingId === 'pile')
  assert.equal(split.groups.length, 3)
  assert.equal(split.groups[0].images.length, 2)
  assert.equal(split.groups[2].partName, '制动盘检查')
})

test('施工意见认统一中文信封：提醒、填写建议、拆分建议', () => {
  const slots = [
    { slot: 1, url: 'https://cdn.example/a.jpg', partName: '钣喷', findingId: 'a' },
    { slot: 2, url: 'https://cdn.example/b.jpg', partName: '钣喷', findingId: 'a' },
  ]
  const got = parseWorkAdvice({
    提醒: [
      { 类型: '缺项', 标题: '下摆臂', 正文: '报价有这项，施工还没有照片。' },
      { 类型: '留证', 标题: '旧件', 正文: '再拍一张拆下的旧件。' },
    ],
    填写建议: [{ 项目: '下摆臂胶套', 描述: '更换了已经开裂的下摆臂胶套。' }],
    拆分建议: [{ 项目: '维修发动机', 图片: ['图1'], 描述: '这张更像这一项。' }],
  }, [
    { id: 'a', name: '钣喷', note: '', photos: 2 },
    { id: 'b', name: '维修发动机', note: '', photos: 0 },
    { id: 'c', name: '下摆臂胶套', note: '', photos: 2 },
  ], slots)
  assert.equal(got.gaps.length, 1)
  assert.equal(got.gaps[0].kind, 'missing')
  assert.equal(got.photoPlan.length, 1)
  assert.match(got.photoPlan[0].body, /旧件/)
  assert.equal(got.items.length, 1)
  assert.equal(got.items[0].partName, '下摆臂胶套')
  assert.equal(got.groups.length, 1)
  assert.equal(got.groups[0].findingId, 'a')
  assert.equal(got.groups[0].groups[0].partName, '维修发动机')
  assert.equal(got.groups[0].groups[0].images[0].url, 'https://cdn.example/a.jpg')
})

test('施工项五种状态：工单/新增 × 证据充分/不足，报价项缺失', () => {
  const slots = [
    { slot: 1, url: 'https://a/1.jpg', findingId: 'a', partName: '划痕修复' },
    { slot: 2, url: 'https://a/2.jpg', findingId: 'b', partName: '平衡杆' },
  ]
  const got = parseWorkAdvice({
    证据: [
      { 项目: '划痕修复', 判定: '待确认', 依据: '只有旧件图', 缺少: '补新旧件对比' },
      { 项目: '平衡杆', 判定: '已完成', 依据: '图1 新件安装到位' },
    ],
    填写建议: [
      { 项目: '划痕修复', 建议描述: '打磨后补漆。' },
      { 项目: '平衡杆', 建议描述: '', 修改建议: '已更换平衡杆，旧件已拍照留档。' },
    ],
  }, [
    { id: 'a', name: '划痕修复', note: '', photos: 1, quoteLineId: 'ql1' },
    { id: 'b', name: '平衡杆', note: '已换新', photos: 1 },
  ], slots, {
    quoteLines: [
      { id: 'ql1', name: '划痕修复', amount: '800' },
      { id: 'ql2', name: '底盘检查', amount: '0' },
    ],
  })
  assert.equal(got.schema, 9)
  const scratch = got.workItems.find((row) => row.name === '划痕修复')
  assert.equal(scratch.origin, 'quote')
  assert.equal(scratch.quoteLineId, 'ql1')
  assert.equal(scratch.evidence, 'pending')
  assert.equal(scratch.completionBasis, '只有旧件图')
  assert.equal(scratch.evidenceGap, '补新旧件对比')
  assert.equal(scratch.action, 'fill')
  assert.equal(scratch.advice.body, '打磨后补漆。')
  const bar = got.workItems.find((row) => row.name === '平衡杆')
  assert.equal(bar.origin, 'extra')
  assert.equal(bar.evidence, 'done')
  assert.equal(bar.completionBasis, '图1 新件安装到位')
  assert.equal(bar.advice.polish, '已更换平衡杆，旧件已拍照留档。')
  assert.equal(got.quoteOnlyItems.length, 1)
  assert.equal(got.quoteOnlyItems[0].name, '底盘检查')
  assert.equal(got.quoteOnlyItems[0].kind, 'unstarted')
  assert.equal(got.quoteOnlyItems[0].amount, '0')
  assert.equal(got.photoPlan[0].title, '划痕修复')
})

test('适配核对只挂到能对上预设名的工单项，且不改完成判定', () => {
  const slots = [{ slot: 1, url: 'https://a/1.jpg', findingId: 'a', partName: '刹车片更换' }]
  const got = parseWorkAdvice({
    证据: [{ 项目: '刹车片更换', 判定: '已完成', 依据: '图1 新件已装到位' }],
    适配核对: [
      { 项目: '刹车片更换', 图片: ['图1'], 读到: 'WVA 25304', 判断: '疑似不符', 提醒: '标签适用车型与登记车系不符，装车前核对配件号' },
      { 项目: '不存在的项目', 读到: 'ABC123', 判断: '疑似不符', 提醒: '没有预设名就不出' },
    ],
  }, [
    { id: 'a', name: '刹车片更换', note: '已换新', photos: 1 },
    { id: 'b', name: '刹车盘检查', note: '', photos: 0 },
  ], slots)
  const pad = got.workItems.find((row) => row.name === '刹车片更换')
  assert.equal(pad.evidence, 'done')
  assert.match(pad.fitment, /^疑似不符｜标签适用车型/)
  assert.match(pad.fitment, /读到 WVA 25304/)
  assert.equal(got.workItems.find((row) => row.name === '刹车盘检查').fitment, '')
})

test('需核对只带读到的型号，被「已核对一致」压住时不出声', () => {
  const got = parseWorkAdvice({
    适配核对: [
      { 项目: '电瓶更换', 读到: 'S95 70Ah', 判断: '需核对' },
      { 项目: '雨刮更换', 读到: 'AER9049', 判断: '已核对一致' },
      { 项目: '轮胎更换', 判断: '需核对' },
    ],
  }, [
    { id: 'a', name: '电瓶更换', note: '已换', photos: 1 },
    { id: 'b', name: '雨刮更换', note: '已换', photos: 1 },
    { id: 'c', name: '轮胎更换', note: '已换', photos: 2 },
  ], [])
  assert.equal(got.workItems[0].fitment, '需核对｜S95 70Ah')
  assert.equal(got.workItems[1].fitment, '')
  assert.equal(got.workItems[2].fitment, '')
})

test('逐图归类先工单、再报价、最后新增', () => {
  const slots = [
    { slot: 1, url: 'https://a/1.jpg', findingId: 'a', partName: '下摆臂胶套更换' },
    { slot: 2, url: 'https://a/2.jpg', findingId: 'x', partName: '' },
    { slot: 3, url: 'https://a/3.jpg', findingId: 'x', partName: '' },
  ]
  const got = parseWorkAdvice({
    逐图归类: [
      { 图: '图1', 内容: '旧胶套开裂。', 归属: '下摆臂胶套更换' },
      { 图: '图2', 内容: '门边划痕。', 归属: '划痕修复' },
      { 图: '图3', 内容: '减震器漏油。', 归属: '新增' },
    ],
    新增项: [{ 项目: '', 图片: ['图3'], 描述: '减震器漏油。' }],
  }, [
    { id: 'a', name: '下摆臂胶套更换', note: '', photos: 1, quoteLineId: 'ql1' },
  ], slots, {
    quoteLines: [
      { id: 'ql1', name: '下摆臂胶套更换' },
      { id: 'ql2', name: '划痕修复' },
    ],
  })
  assert.equal(got.workItems.length, 1)
  assert.equal(got.workItems[0].quoteName, '下摆臂胶套更换')
  assert.equal(got.quoteOnlyItems.length, 1)
  assert.equal(got.quoteOnlyItems[0].name, '划痕修复')
  assert.equal(got.quoteOnlyItems[0].kind, 'work_missing')
  assert.deepEqual(got.quoteOnlyItems[0].photos.map((row) => row.slot), [2])
  assert.equal(got.newItems.length, 1)
  assert.equal(got.newItems[0].description, '减震器漏油。')
})

test('同一项目按预设名归并，字面不同的报价项不合并', () => {
  const got = parseWorkAdvice({
    填写建议: [
      { 项目: '划痕修复', 建议描述: '右后门底部划痕已打磨补漆。' },
      { 项目: '划痕检测', 建议描述: '另一项检测结论。' },
    ],
  }, [
    { id: 'a', name: '划痕修复', note: '', photos: 2, quoteLineId: 'q1' },
  ], [], {
    quoteLines: [
      { id: 'q1', name: '划痕修复' },
      { id: 'q2', name: '划痕检测' },
    ],
  })
  const scratch = got.workItems.find((row) => row.name === '划痕修复')
  assert.equal(scratch.quoteName, '划痕修复')
  assert.equal(scratch.advice.body, '右后门底部划痕已打磨补漆。')
  assert.equal(got.quoteOnlyItems.length, 1)
  assert.equal(got.quoteOnlyItems[0].name, '划痕检测')
  assert.equal(got.quoteOnlyItems[0].kind, 'unstarted')
})

test('模型写成报价项的短叫法时归到预设报价项，不新建', () => {
  const got = parseWorkAdvice({
    逐图归类: [{ 图: '图1', 内容: '门边划痕。', 归属: '划痕修复' }],
  }, [], [
    { slot: 1, url: 'https://a/1.jpg', findingId: 'x', partName: '' },
  ], {
    quoteLines: [{ id: 'q1', name: '右后门划痕修复' }],
  })
  assert.equal(got.quoteOnlyItems.length, 1)
  assert.equal(got.quoteOnlyItems[0].name, '右后门划痕修复')
  assert.equal(got.quoteOnlyItems[0].kind, 'work_missing')
  assert.equal(got.newItems.length, 0)
})

test('交车出提醒', () => {
  const got = parseDeliveryAdvice({
    tips: [{ title: '交车照', body: '还缺整车外观。' }],
  })
  assert.equal(got.tips.length, 1)
})

test('交车认统一中文信封：提醒', () => {
  const got = parseDeliveryAdvice({
    提醒: [{ 标题: '交车照', 正文: '还缺整车外观。' }],
  })
  assert.equal(got.tips.length, 1)
})

test('交车不再出验收建议，只出质保与交付文案', () => {
  const got = parseDeliveryAdvice({
    简述: '换了下摆臂胶套并做过路试。',
    验收: [
      { 项目: '下摆臂胶套更换', 标准: '安装到位无渗油', 怎么验: '举升目视', 建议结果: '合格', 依据: '图1' },
      { 项目: '路试', 标准: '无异响', 怎么验: '路试', 建议结果: '瞎写', 依据: '' },
    ],
    拆分建议: [{ 项目: '外观', 图片: ['图1'], 描述: '这张是整车外观。' }],
    质保: '12 个月或 2 万公里',
    问答: [{ 问: '多久复查？', 答: '500 公里后。' }],
    提醒: [{ 标题: '交付前绕车检查', 正文: '确认外观与物品。' }],
  })
  // 验收已前移到施工节点：交车 AI 结果里的验收/拆分建议一律忽略
  assert.equal(got.acceptance, null)
  assert.deepEqual(got.groups, [])
  assert.equal(got.warranty.body, '12 个月或 2 万公里')
  assert.equal(got.tips.length, 1)
})

test('AI 上下文从节点 content 读主诉、检测项和图', () => {
  const got = contextOf({
    contentPackageJson: {
      flowNodes: [
        {
          kind: 'intake',
          sortOrder: 1,
          content: { chiefComplaint: '过坎异响', pendingImages: [] },
        },
        {
          kind: 'inspection',
          sortOrder: 2,
          content: {
            findings: [
              {
                id: 'f1',
                partName: '下摆臂',
                advice: '胶套开裂',
                images: [{ url: 'https://cdn.example/inspect.jpg' }],
              },
            ],
          },
        },
      ],
    },
  })
  assert.equal(got.complaint, '过坎异响')
  assert.equal(got.inspectItems.length, 1)
  assert.equal(got.inspectItems[0].name, '下摆臂')
  assert.equal(got.inspectPhotoSlots.length, 1)
  assert.match(got.inspectPhotoSlots[0].url, /inspect\.jpg/)
})

test('检测 AI 使用问诊描述、症状和店员判断，店员判断不作为检测结论', () => {
  const album = {
    contentPackageJson: {
      flowNodes: [
        { kind: 'intake', sortOrder: 1, content: { chiefComplaint: '旧接车描述' } },
        {
          kind: 'inquiry',
          sortOrder: 2,
          content: {
            chiefComplaint: '转向时有异响',
            symptoms: ['转向异响', '怠速抖动'],
            assessment: '先核对转向拉杆',
          },
        },
        { kind: 'inspection', sortOrder: 3, content: { findings: [] } },
      ],
    },
  }
  const ctx = contextOf(album)
  assert.equal(ctx.complaint, '转向时有异响')
  assert.deepEqual(ctx.symptoms, ['转向异响', '怠速抖动'])
  assert.equal(ctx.assessment, '先核对转向拉杆')
  const prompt = inspectionInstruction(ctx)
  assert.match(prompt, /"常见症状":\["转向异响","怠速抖动"\]/)
  assert.match(prompt, /"店员初步判断":"先核对转向拉杆"/)
  assert.match(prompt, /初步判断只是参考，不当作检测结论/)
})

test('施工上下文带相册登记的车型，车牌与 VIN 不进上下文', () => {
  const got = contextOf({
    vehicleJson: {
      brand: '宝马',
      series: '3系',
      modelYear: '2021',
      modelName: '宝马3系 325Li',
      displacement: '2.0T',
      gearbox: '8AT',
      mileage: 68420,
      plate: '粤B7K52M',
      vin: 'WBA8E91050J979246',
    },
    contentPackageJson: {
      flowNodes: [
        { kind: 'intake', sortOrder: 1, content: { chiefComplaint: '过坎异响' } },
      ],
    },
  })
  assert.equal(got.vehicle.brand, '宝马')
  assert.equal(got.vehicle.year, '2021')
  assert.equal(got.vehicle.modelName, '宝马3系 325Li')
  assert.equal(got.vehicle.gearbox, '8AT')
  assert.equal(got.vehicle.mileage, '68420km')
  const sent = JSON.stringify(got.vehicle)
  assert.equal(sent.includes('粤B7K52M'), false)
  assert.equal(sent.includes('WBA8E91050'), false)
})

test('施工提示词带车型做适配核对，且不把车牌与 VIN 送模', () => {
  const ctx = contextOf({
    vehicleJson: {
      brand: '宝马',
      series: '3系',
      modelYear: '2021',
      gearbox: '8AT',
      plate: '粤B7K52M',
      vin: 'WBA8E91050J979246',
    },
    contentPackageJson: {
      flowNodes: [
        {
          kind: 'work',
          id: 'work_1',
          sortOrder: 5,
          content: {
            findings: [
              {
                id: 'a',
                partName: '变速箱油更换',
                caption: '已换油',
                images: [{ url: 'https://cdn.example/gear.jpg' }],
              },
            ],
          },
        },
      ],
    },
  }, {}, { nodeId: 'work_1' })
  const text = workInstruction(ctx, ctx.workPhotoSlots)
  assert.match(text, /"车辆":\{"品牌":"宝马","车系":"3系","年款":"2021"/)
  assert.match(text, /"变速箱":"8AT"/)
  assert.match(text, /7\. 适配核对/)
  assert.match(text, /"适配核对":\[\{/)
  assert.match(text, /9\. 「车辆」还用来收窄其它各步/)
  assert.match(text, /收窄只做删除/)
  assert.match(text, /按下面七步思考/)
  assert.equal(text.includes('粤B7K52M'), false)
  assert.equal(text.includes('WBA8E91050'), false)
})

function inspectAlbum(withPhoto) {
  return {
    vehicleJson: {
      brand: '宝马',
      series: '3系',
      modelYear: '2021',
      gearbox: '8AT',
      plate: '粤B7K52M',
      vin: 'WBA8E91050J979246',
    },
    contentPackageJson: {
      flowNodes: [
        { kind: 'intake', sortOrder: 1, content: { chiefComplaint: '换挡顿挫' } },
        {
          kind: 'inspection',
          sortOrder: 2,
          content: {
            findings: [
              {
                id: 'f1',
                partName: '变速箱',
                advice: '油底壳渗油',
                images: withPhoto ? [{ url: 'https://cdn.example/gear.jpg' }] : [],
              },
            ],
          },
        },
      ],
    },
  }
}

test('检测提示词带车型，只用来排除不相干的原因与检查项', () => {
  const text = inspectionInstruction(contextOf(inspectAlbum(true)))
  assert.match(text, /"车辆":\{"品牌":"宝马","车系":"3系","年款":"2021"/)
  assert.match(text, /"变速箱":"8AT"/)
  assert.match(text, /「车辆」只用来排除与这台车不相干的可能和检查项/)
  assert.match(text, /参考材料只给第1步用/)
  assert.equal(text.includes('粤B7K52M'), false)
  assert.equal(text.includes('WBA8E91050'), false)
})

test('没有检测图时检测提示词同样带车型', () => {
  const text = inspectionInstruction(contextOf(inspectAlbum(false)))
  assert.match(text, /"变速箱":"8AT"/)
  assert.match(text, /「车辆」只用来排除与这台车不相干的可能和检查项/)
})

test('相册没登记车系时不出车型，避免模型按车型瞎猜', () => {
  const album = inspectAlbum(true)
  delete album.vehicleJson
  const text = inspectionInstruction(contextOf(album))
  assert.match(text, /"车辆":null/)
})

test('AI 上下文从节点 content 读报价行（确认后 payload 只剩信封）', () => {
  const got = contextOf({
    contentPackageJson: {
      flowNodes: [
        {
          kind: 'quote_confirm',
          sortOrder: 3,
          document: { status: 'confirmed', payload: {} },
          content: {
            lines: [
              { id: 'ql_1', name: '划痕检测补漆', amount: '800' },
              { id: 'ql_2', name: '外观修复', amount: '500' },
            ],
          },
        },
        {
          kind: 'work',
          sortOrder: 4,
          content: {
            findings: [{ id: 'w1', partName: '划痕检测补漆', caption: '已修复' }],
          },
        },
      ],
    },
  })
  assert.deepEqual(
    got.quoteLines.map((row) => row.name),
    ['划痕检测补漆', '外观修复']
  )
  assert.deepEqual(got.workItems.map((row) => row.name), ['划痕检测补漆'])
})

test('补充施工 AI 只结合自己的补充报价单与本节点施工项', () => {
  const album = {
    contentPackageJson: {
      flowNodes: [
        {
          id: 'q0',
          kind: 'quote_confirm',
          sortOrder: 1,
          document: { status: 'confirmed', payload: {} },
          content: { lines: [{ id: 'ql_1', name: '首次报价项目', amount: '100' }] },
        },
        {
          id: 'w1',
          kind: 'work',
          sortOrder: 2,
          content: { findings: [{ id: 'wf1', partName: '首次报价项目', caption: '已处理' }] },
        },
        {
          id: 'q1',
          kind: 'quote_confirm',
          insertedReason: 'addon',
          sortOrder: 3,
          document: { status: 'confirmed', payload: {} },
          content: { lines: [{ id: 'ql_2', name: '补充报价项目', amount: '200' }] },
        },
        {
          id: 'w2',
          kind: 'work',
          insertedReason: 'addon',
          parentNodeId: 'q1',
          sortOrder: 4,
          content: { findings: [{ id: 'wf2', partName: '补充报价项目', caption: '处理中' }] },
        },
        {
          id: 'w3',
          kind: 'work',
          insertedReason: 'rework',
          parentNodeId: 'w1',
          sortOrder: 5,
          content: { findings: [{ id: 'wf3', partName: '返工项目', caption: '返工中' }] },
        },
      ],
    },
  }

  const addon = contextOf(album, {}, { nodeId: 'w2' })
  assert.deepEqual(addon.quoteLines.map((row) => row.name), ['补充报价项目'])
  assert.deepEqual(addon.workItems.map((row) => row.name), ['补充报价项目'])

  const rework = contextOf(album, {}, { nodeId: 'w3' })
  assert.equal(rework.quoteLines.length, 0)
  assert.deepEqual(rework.workItems.map((row) => row.name), ['返工项目'])
})

