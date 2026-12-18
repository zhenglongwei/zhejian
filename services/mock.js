const now = Date.now();
const HOUR = 60 * 60 * 1000;

const store = {
  id: 's_001',
  name: '杭州临平 · 辙见示范店',
  address: '浙江省杭州市临平区南苑街道',
  phone: '0571-8888 8888',
  owner: '周老板'
};

const orders = [
  {
    id: 'o_001',
    plate: '浙A·88888',
    brand: '大众',
    model: '朗逸 1.5L',
    mileage: '42,300 km',
    stage: 'quote',
    inspectState: 'skipped',
    precheckCompletedAt: now - 2.5 * HOUR,
    demand: '左后门被蹭了一道，想补漆，不想换门',
    ownerName: '王先生',
    ownerPhone: '13800008888',
    intakeAt: now - 3 * HOUR,
    expectedDeliveryAt: now + 20 * HOUR,
    deliveredAt: null,
    intakeLocked: false,
    photos: [
      { id: 'p_001', url: '/assets/photos/intake-door-1.jpg', caption: '左后门划痕，长约 8cm', stage: 'intake' },
      { id: 'p_002', url: '/assets/photos/intake-door-2.jpg', caption: '右前翼子板补漆痕迹', stage: 'intake' }
    ],
    findings: [],
    mainQuote: {
      kind: 'main',
      version: 1,
      id: 'q_001',
      type: 'formal',
      status: 'sent',
      lines: [
        { id: 'l_001', name: '左后门钣金修复', qty: 1, price: 48000, evidence: { photoId: 'p_001', note: '左后门划痕，长约 8cm' } },
        { id: 'l_002', name: '左后门补漆（国产漆）', qty: 1, price: 60000, evidence: { photoId: 'p_001', note: '划痕补漆范围以实车为准' } },
        { id: 'l_003', name: '右前翼子板抛光处理', qty: 1, price: 20000, evidence: { photoId: 'p_002', note: '右前翼子板旧补漆色差，抛光处理' } }
      ],
      total: 128000,
      risk: null,
      sentAt: now - 2 * HOUR
    },
    report: null,
    caseDraftId: null,
    timeline: [
      { at: now - 3 * HOUR, text: '接车，登记车主诉求', operator: '陈师傅' },
      { at: now - 2 * HOUR, text: '拍照 2 张，AI 已配文', operator: '陈师傅' },
      { at: now - 2 * HOUR, text: '报价已发出，等待车主确认', operator: '陈师傅' }
    ]
  },
  {
    id: 'o_002',
    plate: '浙A·66666',
    brand: '丰田',
    model: '卡罗拉 1.2T',
    mileage: '68,100 km',
    stage: 'done',
    inspectState: 'done',
    precheckCompletedAt: now - 24 * HOUR,
    repairCompletedAt: now - 4 * HOUR,
    qualityStatus: 'passed',
    demand: '刹车有异响，冷车明显，顺便做个保养',
    ownerName: '李女士',
    ownerPhone: '13900006666',
    pickupNote: '车主 17:00 来取',
    intakeAt: now - 26 * HOUR,
    expectedDeliveryAt: now + 2 * HOUR,
    deliveredAt: null,
    intakeLocked: true,
    photos: [
      { id: 'p_101', url: '/assets/photos/brake-pads-hand.jpg', caption: '刹车片磨损到报警线', stage: 'inspect' },
      { id: 'p_102', url: '/assets/photos/brake-pads-hand-new.jpg', caption: '更换后的新刹车片', stage: 'repair' }
    ],
    findings: [
      { id: 'f_101', title: '前刹车片磨损', severity: 'major', advice: '建议立即更换' }
    ],
    mainQuote: {
      kind: 'main',
      version: 1,
      id: 'q_101',
      type: 'formal',
      status: 'confirmed',
      lines: [
        { id: 'l_101', name: '前刹车片更换（含工时）', qty: 1, price: 68000 }
      ],
      total: 68000,
      risk: null
    },
    report: null,
    caseDraftId: null,
    timeline: [
      { at: now - 26 * HOUR, text: '接车，车主反映刹车异响', operator: '陈师傅' },
      { at: now - 24 * HOUR, text: '报价已发出', operator: '陈师傅' },
      { at: now - 20 * HOUR, text: '车主确认报价', operator: '李女士' },
      { at: now - 4 * HOUR, text: '施工完成，等待交车', operator: '王师傅' }
    ]
  },
  {
    id: 'o_003',
    plate: '浙A·12345',
    brand: '宝马',
    model: '325Li',
    mileage: '31,800 km',
    stage: 'inspect',
    inspectState: 'doing',
    demand: '怠速抖动，故障灯亮过一次',
    ownerName: '赵先生',
    ownerPhone: '13700001234',
    intakeAt: now - 1 * HOUR,
    expectedDeliveryAt: now + 44 * HOUR,
    deliveredAt: null,
    intakeLocked: false,
    photos: [
      { id: 'p_201', url: '/assets/photos/engine-bay-clean.jpg', caption: '怠速抖动，故障码 P0300', stage: 'inspect' }
    ],
    findings: [],
    mainQuote: null,
    report: null,
    caseDraftId: null,
    timeline: [
      { at: now - 1 * HOUR, text: '接车，车主反映怠速抖动', operator: '陈师傅' }
    ]
  },
  {
    id: 'o_004',
    plate: '浙A·77777',
    brand: '吉利',
    model: '帝豪',
    mileage: '55,000 km',
    stage: 'delivery',
    inspectState: 'done',
    precheckCompletedAt: now - 7 * HOUR,
    repairCompletedAt: now - 3 * HOUR,
    qualityStatus: 'passed',
    demand: '打不着火，车抖得厉害',
    ownerName: '孙先生',
    ownerPhone: '13600007777',
    intakeAt: now - 8 * HOUR,
    expectedDeliveryAt: now - 25 * 60000,
    deliveredAt: now - 25 * 60000,
    intakeLocked: true,
    photos: [
      { id: 'p_301', url: '/assets/photos/engine-bay-dusty.jpg', caption: '更换点火线圈', stage: 'repair' }
    ],
    findings: [
      { id: 'f_301', title: '点火线圈失效', severity: 'major', advice: '更换点火线圈' }
    ],
    mainQuote: {
      kind: 'main',
      version: 1,
      id: 'q_301',
      type: 'formal',
      status: 'confirmed',
      lines: [
        { id: 'l_301', name: '点火线圈更换', qty: 1, price: 240000 }
      ],
      total: 240000,
      risk: null
    },
    report: {
      id: 'r_301',
      oldParts: 'take',
      cleaned: true,
      settled: true,
      note: '更换点火线圈后试车正常，怠速平稳。'
    },
    caseDraftId: 'c_003',
    timeline: [
      { at: now - 8 * HOUR, text: '接车', operator: '陈师傅' },
      { at: now - 25 * 60000, text: '交车完成', operator: '孙先生' }
    ]
  },
  {
    id: 'o_005',
    plate: '浙A·11111',
    brand: '本田',
    model: '雅阁',
    mileage: '72,400 km',
    stage: 'repair',
    inspectState: 'done',
    precheckCompletedAt: now - 27 * HOUR,
    assignedToId: 'u_chen',
    startedAt: now - 20 * HOUR,
    demand: '空调不制冷，出风是热的',
    ownerName: '陈先生',
    ownerPhone: '13500001111',
    intakeAt: now - 30 * HOUR,
    expectedDeliveryAt: now + 48 * HOUR,
    deliveredAt: null,
    intakeLocked: true,
    note: '施工中：更换空调压缩机',
    photos: [
      { id: 'p_401', url: '/assets/photos/engine-bay-detail.jpg', caption: '空调压缩机异响', stage: 'inspect' }
    ],
    findings: [
      { id: 'f_401', title: '空调压缩机异响', severity: 'major', advice: '建议更换压缩机' }
    ],
    mainQuote: {
      kind: 'main',
      version: 1,
      id: 'q_401',
      type: 'formal',
      status: 'confirmed',
      lines: [
        { id: 'l_401', name: '空调压缩机更换', qty: 1, price: 180000 }
      ],
      total: 180000,
      risk: null
    },
    report: null,
    caseDraftId: null,
    timeline: [
      { at: now - 30 * HOUR, text: '接车，车主反映空调不制冷', operator: '陈师傅' },
      { at: now - 26 * HOUR, text: '报价已发出', operator: '陈师傅' },
      { at: now - 24 * HOUR, text: '车主确认报价', operator: '车主本人' },
      { at: now - 20 * HOUR, text: '开始更换空调压缩机', operator: '王师傅' }
    ]
  },
  {
    id: 'o_006',
    plate: '浙A·22222',
    brand: '别克',
    model: '君威',
    mileage: '51,000 km',
    stage: 'delivery',
    inspectState: 'done',
    precheckCompletedAt: now - 9 * HOUR,
    repairCompletedAt: now - 2 * HOUR,
    qualityStatus: 'passed',
    demand: '常规保养，换机油机滤',
    ownerName: '林女士',
    ownerPhone: '13300002222',
    intakeAt: now - 10 * HOUR,
    expectedDeliveryAt: now - 55 * 60000,
    deliveredAt: now - 55 * 60000,
    intakeLocked: true,
    photos: [
      { id: 'p_501', url: '/assets/photos/air-filter-compare.jpg', caption: '更换空气滤芯', stage: 'repair' }
    ],
    findings: [
      { id: 'f_501', title: '空气滤芯脏污', severity: 'minor', advice: '建议更换' }
    ],
    mainQuote: {
      kind: 'main',
      version: 1,
      id: 'q_501',
      type: 'formal',
      status: 'confirmed',
      lines: [
        { id: 'l_501', name: '空气滤芯更换', qty: 1, price: 98000 }
      ],
      total: 98000,
      risk: null
    },
    report: {
      id: 'r_501',
      oldParts: 'take',
      cleaned: true,
      settled: true,
      note: '更换空气滤芯，路试正常。'
    },
    caseDraftId: null,
    timeline: [
      { at: now - 10 * HOUR, text: '接车', operator: '陈师傅' },
      { at: now - 55 * 60000, text: '交车完成', operator: '林女士' }
    ]
  }
];

const cases = [
  {
    id: 'c_001',
    orderId: 'o_001',
    title: '朗逸左后门划痕：钣金修复和补漆的边界',
    vehicle: '大众 朗逸 1.5L',
    symptom: '左后门划痕，长约 8cm，未伤到筋膜层。',
    solution: '钣金修复后补漆，色差控制在可接受范围。',
    price: 128000,
    status: 'draft',
    qualityScore: 82,
    publishedAt: null,
    cover: '/assets/photos/intake-door-1.jpg',
    sections: [
      { key: 'intake', title: '车主原话', body: '车主希望修复左后门划痕，不希望更换车门。' },
      { key: 'finding', title: '检查发现', body: '划痕长约 8cm，未伤到筋膜层，右前翼子板有旧补漆色差。' },
      { key: 'quote', title: '报价', body: '钣金修复 480 元，补漆 600 元，抛光 200 元，合计 1,280 元。' },
      { key: 'repair', title: '施工', body: '钣金修复后补漆，抛光处理旧补漆痕迹。' },
      { key: 'delivery', title: '交车', body: '车主验收通过，旧件无，车辆已清洁。' }
    ]
  },
  {
    id: 'c_002',
    orderId: 'o_002',
    title: '卡罗拉刹车片异响：不是所有响声都要换片',
    vehicle: '丰田 卡罗拉 1.2T',
    symptom: '低速刹车时出现金属摩擦声。',
    solution: '检查确认刹车片磨损到报警线，更换前刹车片后异响消失。',
    price: 68000,
    status: 'draft',
    qualityScore: 76,
    publishedAt: null,
    cover: '/assets/photos/brake-pads-hand.jpg',
    sections: [
      { key: 'intake', title: '车主原话', body: '车主反映刹车时有异响，担心刹车失灵。' },
      { key: 'finding', title: '检查发现', body: '前刹车片磨损到报警线，刹车盘表面正常。' },
      { key: 'quote', title: '报价', body: '前刹车片更换（含工时）680 元。' },
      { key: 'repair', title: '施工', body: '更换前刹车片，路试确认异响消失。' },
      { key: 'delivery', title: '交车', body: '车主确认交车，建议 3 万公里后复查。' }
    ]
  },
  {
    id: 'c_003',
    orderId: 'o_004',
    title: '帝豪怠速抖动：一个点火线圈引发的误判',
    vehicle: '吉利 帝豪',
    symptom: '怠速抖动，加速无力，故障码 P0300。',
    solution: '更换失效点火线圈，清洗节气门，怠速恢复平稳。',
    price: 240000,
    status: 'published',
    qualityScore: 91,
    publishedAt: now - 3 * 24 * HOUR,
    cover: '/assets/photos/engine-bay-dusty.jpg',
    sections: [
      { key: 'intake', title: '车主原话', body: '车主反映怠速抖动，担心发动机大修。' },
      { key: 'finding', title: '检查发现', body: '读取故障码 P0300，检查发现 2 缸点火线圈失效。' },
      { key: 'quote', title: '报价', body: '点火线圈更换 2,400 元。' },
      { key: 'repair', title: '施工', body: '更换点火线圈，清洗节气门，路试正常。' },
      { key: 'delivery', title: '交车', body: '车主确认交车，故障灯熄灭，怠速平稳。' }
    ]
  }
];

orders.forEach((order) => {
  order.quotes = order.mainQuote ? [order.mainQuote] : [];
  order.supplements = [];
  order.diagnosticAuthorizations = [];
  order.amounts = {
    quoteTotal: order.mainQuote ? order.mainQuote.total : 0,
    supplementTotal: 0,
    inspectionDiscount: 0,
    otherDiscount: 0,
    due: order.mainQuote ? order.mainQuote.total : 0,
    paid: order.deliveredAt && order.mainQuote ? order.mainQuote.total : 0,
    settled: !!order.deliveredAt
  };
});

module.exports = { store, orders, cases };
