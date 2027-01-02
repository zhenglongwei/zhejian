const test = require('node:test');
const assert = require('node:assert/strict');
const customer = require('../src/services/mvp-customer-service');
const chat = require('../src/services/mvp-chat-service');

const NOW = new Date('2027-01-02T04:00:00.000Z');
const AUTH = { storeId: 's_001', employeeId: 'e_001', actorName: '王店长', roles: ['owner'] };

function addDays(base, days) {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

test('聊天字段清洗与日期归一化', () => {
  const fields = chat.normalizeFields({
    plate: ' 浙A12345 ', vin: 'lsv-ab1234567890 12', brand: '大众', model: '朗逸', modelYear: '2019',
    mileage: '约 5.2 万公里', ownerPhone: '13800001111',
    maintenanceDueAt: '2027年2月1日', insuranceDueAt: '2027/03/08', inspectionDueAt: '明年三月', summary: '保养', notDone: ' 建议下次换雨刮，车主暂缓 '
  });
  assert.equal(fields.vin, 'LSVAB123456789012');
  assert.equal(fields.mileage, 52000);
  assert.equal(chat.parseChatMileage('6万公里'), 60000);
  assert.equal(chat.parseChatMileage('60120'), 60120);
  assert.equal(fields.maintenanceDueAt, '2027-02-01');
  assert.equal(fields.insuranceDueAt, '2027-03-08');
  assert.equal(fields.inspectionDueAt, '');
  assert.equal(fields.vehicle, '大众 朗逸 2019款');
  assert.equal(fields.notDone, '建议下次换雨刮，车主暂缓');
  assert.equal(chat.normalizeDate('2027-02-31'), '');
  assert.equal(chat.normalizeDate('2026年12月5日'), '2026-12-05');
  assert.equal(customer.displayVehicle({ brand: '丰田', model: '雷凌 2014款', modelYear: '2014' }), '丰田 雷凌 2014款');
  assert.equal(customer.displayVehicle({ brand: '奥迪', model: '奥迪A6L 2017款', modelYear: '2017' }), '奥迪A6L 2017款');
  assert.equal(customer.displayVehicle({ brand: '大众', model: '朗逸', modelYear: '2019' }), '大众 朗逸 2019款');
});

test('analyzeChat：文字与截图一起交给视觉模型并解析 JSON', async () => {
  const calls = [];
  const storageMock = {
    signDownloadUrl(key) { return 'https://signed/' + key; },
    async readImageBuffer(key) { return { buffer: Buffer.from('fake-image-' + key), contentType: 'image/jpeg' }; }
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: '```json\n{"plate":"浙A12345","brand":"宝马","model":"3系","modelYear":"2020","mileage":"约6万公里","symptom":"车主说保养灯亮，顺便检查刹车","inspection":"检查刹车片还剩 3mm","repair":"更换前刹车片","notDone":"建议下次更换刹车油，车主暂缓","result":"已交车","costNote":"刹车片 680 元","warranty":"质保 1 年","insuranceDueAt":"2027-06-01","summary":"保养并换刹车片"}\n```'
            }
          }]
        };
      }
    };
  };
  const result = await chat.analyzeChat(AUTH, {
    text: '车主：我的宝马3系保养灯亮了，保险到明年6月',
    images: [{ key: 's_001/mvp_chat/a.jpg' }]
  }, {
    config: { chatImport: { apiKey: 'k', baseUrl: 'https://ai.test/v1', model: 'qwen-vision' } },
    storage: storageMock,
    fetchImpl
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ai.test/v1/chat/completions');
  assert.equal(calls[0].body.model, 'qwen-vision');
  assert.match(calls[0].body.messages[0].content, /车主：我的宝马3系保养灯亮了/);
  const imagePart = calls[0].body.messages[1].content.find((item) => item.type === 'image_url');
  assert.ok(imagePart && imagePart.image_url.url.startsWith('data:image/jpeg;base64,'));
  assert.equal(result.imageCount, 1);
  assert.equal(result.fields.plate, '浙A12345');
  assert.equal(result.fields.mileage, 60000);
  assert.equal(result.fields.symptom, '车主说保养灯亮，顺便检查刹车');
  assert.equal(result.fields.repair, '更换前刹车片');
  assert.equal(result.fields.notDone, '建议下次更换刹车油，车主暂缓');
  assert.equal(result.fields.insuranceDueAt, '2027-06-01');
});

test('analyzeChat：空内容拒绝，模型异常转为可读错误', async () => {
  await assert.rejects(() => chat.analyzeChat(AUTH, { text: '  ', images: [] }, {}), (error) => error.status === 400);
  await assert.rejects(
    () => chat.analyzeChat(AUTH, { text: '聊天文字' }, {
      config: { chatImport: { apiKey: 'k', baseUrl: 'https://ai.test/v1', model: 'm' } },
      fetchImpl: async () => ({ ok: false, status: 500, async json() { return {}; } })
    }),
    (error) => error.status === 502 && error.code === 'MVP_CHAT_AI_FAILED'
  );
  await assert.rejects(
    () => chat.analyzeChat(AUTH, { text: '聊天文字' }, { config: {} }),
    (error) => error.status === 503 && error.code === 'MVP_CHAT_AI_NOT_CONFIGURED'
  );
});

test('transcribeAudio：录音送 qwen3-asr-flash 转文字', async () => {
  let captured = null;
  const result = await chat.transcribeAudio({
    buffer: Buffer.from('fake-mp3'),
    mimetype: 'audio/mpeg',
    originalname: 'tmp.mp3'
  }, {
    config: { photoCaption: { apiKey: 'k', baseUrl: 'https://ai.test/v1', model: 'qwen3.6-plus' } },
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(init.body) };
      return { ok: true, async json() { return { choices: [{ message: { content: ' 车主说变速箱顿挫，想保养 ' } }] }; } };
    }
  });
  assert.equal(captured.url, 'https://ai.test/v1/chat/completions');
  assert.equal(captured.body.model, 'qwen3-asr-flash');
  assert.equal(captured.body.messages[0].content[0].type, 'input_audio');
  assert.ok(captured.body.messages[0].content[0].input_audio.data.startsWith('data:audio/mpeg;base64,'));
  assert.equal(result.text, '车主说变速箱顿挫，想保养');

  await assert.rejects(
    () => chat.transcribeAudio({ buffer: Buffer.from('x'), mimetype: 'audio/mpeg', originalname: 'a.mp3' }, {
      config: { photoCaption: { apiKey: 'k', baseUrl: 'https://ai.test/v1' } },
      fetchImpl: async () => ({ ok: true, async json() { return { choices: [{ message: { content: '' } }] }; } })
    }),
    (error) => error.status === 422 && error.code === 'MVP_CHAT_ASR_EMPTY'
  );
});

function fakeCustomerDb() {
  const state = {
    vehicles: [
      {
        id: 'v1', storeId: 's_001', plateNumber: '浙A·12345', vin: 'LSVAB123456789012', brand: '大众', model: '朗逸',
        modelYear: '2019', ownerName: '', ownerPhone: '', updatedAt: new Date('2027-01-01T00:00:00Z')
      },
      {
        id: 'v2', storeId: 's_001', plateNumber: '浙B·67890', vin: '', brand: '宝马', model: '3系',
        modelYear: '2020', ownerName: '李女士', ownerPhone: '13900002222', updatedAt: new Date('2026-12-01T00:00:00Z')
      }
    ],
    orders: [
      {
        id: 'o1', storeId: 's_001', vehicleId: 'v1', plateNumber: '浙A·12345', ownerName: '张先生', ownerPhone: '13800001111',
        intakeMileage: 52000, ownerRequest: '常规保养，检查刹车', createdAt: new Date('2027-01-01T00:00:00Z'), deliveredAt: new Date('2027-01-02T00:00:00Z'), cancelledAt: null
      }
    ],
    reminders: [
      {
        id: 'r_maint', storeId: 's_001', vehicleId: 'v1', plateNumber: '浙A·12345', type: 'maintenance', title: '下次保养',
        dueAt: addDays(NOW, 5), dueMileage: 57000, notifyBefore: [7], status: 'pending', note: '', resultNote: '', source: 'delivery'
      },
      {
        id: 'r_ins', storeId: 's_001', vehicleId: 'v1', plateNumber: '浙A·12345', type: 'insurance', title: '保险到期',
        dueAt: addDays(NOW, 30), dueMileage: null, notifyBefore: [15], status: 'pending', note: '', resultNote: '', source: 'manual'
      },
      {
        id: 'r_done', storeId: 's_001', vehicleId: 'v1', plateNumber: '浙A·12345', type: 'insurance', title: '旧保险',
        dueAt: addDays(NOW, -300), status: 'done', notifyBefore: [15], note: ''
      }
    ]
  };
  const db = {
    state,
    vehicle: {
      async findMany({ where }) { return state.vehicles.filter((item) => item.storeId === where.storeId).slice(); },
      async findFirst({ where }) {
        return state.vehicles.find((item) => item.id !== undefined
          && (!where.storeId || item.storeId === where.storeId)
          && (!where.id || item.id === where.id)
          && (!where.vin || item.vin === where.vin)
          && (!where.plateNumber || (Array.isArray(where.plateNumber.in) ? where.plateNumber.in.includes(item.plateNumber) : item.plateNumber === where.plateNumber))) || null;
      },
      async create({ data }) {
        const created = Object.assign({ id: `v_${state.vehicles.length + 1}`, updatedAt: NOW }, data);
        state.vehicles.push(created);
        return created;
      },
      async update({ where, data }) {
        const target = state.vehicles.find((item) => item.id === where.id);
        Object.assign(target, data);
        return target;
      }
    },
    repairOrder: {
      async findMany({ where, take }) {
        return state.orders
          .filter((item) => item.storeId === where.storeId && item.cancelledAt === null
            && (Array.isArray(where.vehicleId.in) ? where.vehicleId.in.includes(item.vehicleId) : item.vehicleId === where.vehicleId))
          .slice(0, take || 100);
      },
      async findFirst({ where }) {
        return state.orders.find((item) => item.id === where.id && item.storeId === where.storeId) || null;
      },
      async create({ data }) {
        const created = Object.assign({ id: data.id, createdAt: NOW, deliveredAt: null, cancelledAt: null }, data);
        state.orders.push(created);
        return created;
      },
      async update({ where, data }) {
        const target = state.orders.find((item) => item.id === where.id);
        Object.assign(target, data);
        return target;
      }
    },
    reminder: {
      async findMany({ where }) {
        return state.reminders.filter((item) => item.storeId === where.storeId
          && (Array.isArray(where.vehicleId.in) ? where.vehicleId.in.includes(item.vehicleId) : item.vehicleId === where.vehicleId)
          && (!where.status || (Array.isArray(where.status.in) ? where.status.in.includes(item.status) : item.status === where.status)));
      },
      async findFirst({ where }) {
        return state.reminders.find((item) => item.storeId === where.storeId && item.vehicleId === where.vehicleId
          && item.type === where.type && (!where.status || where.status.in.includes(item.status))) || null;
      },
      async create({ data }) {
        state.reminders.push(data);
        return data;
      },
      async update({ where, data }) {
        const target = state.reminders.find((item) => item.id === where.id);
        Object.assign(target, data);
        return target;
      }
    },
    auditTrail: {
      async create({ data }) { state.audit = data; return data; }
    }
  };
  db.$transaction = async (fn) => fn(db);
  return db;
}

test('客户列表与车辆档案：按车带出历次工单、保养/保险到期和提前天数', async () => {
  const db = fakeCustomerDb();
  const list = await customer.listCustomers(AUTH, {}, { db, now: NOW });
  assert.equal(list.total, 2);
  const v1 = list.items.find((item) => item.id === 'v1');
  assert.equal(v1.plate, '浙A·12345');
  assert.equal(v1.ownerName, '张先生');
  assert.equal(v1.ownerPhone, '13800001111');
  assert.equal(v1.orderCount, 1);
  assert.equal(v1.lastMileage, 52000);
  assert.equal(v1.due.maintenance.id, 'r_maint');
  assert.equal(v1.due.maintenance.daysLeft, 5);
  assert.deepEqual(v1.due.maintenance.notifyBefore, [7]);
  assert.equal(v1.due.insurance.id, 'r_ins');
  assert.equal(v1.due.insurance.daysLeft, 30);
  assert.equal(v1.due.inspection, null);

  const searched = await customer.listCustomers(AUTH, { q: '宝马' }, { db, now: NOW });
  assert.equal(searched.total, 1);
  assert.equal(searched.items[0].id, 'v2');

  db.state.reminders.push({
    id: 'r_newer', storeId: 's_001', vehicleId: 'v1', plateNumber: '浙A·12345', type: 'insurance', title: '保险续保',
    dueAt: addDays(NOW, 10), dueMileage: null, notifyBefore: [5], status: 'pending', createdAt: new Date('2027-01-02T00:00:00Z')
  });
  const detail = await customer.getCustomerDetail(AUTH, 'v1', { db, now: NOW });
  assert.equal(detail.summary.orderCount, 1);
  assert.equal(detail.orders.length, 1);
  assert.equal(detail.orders[0].demand, '常规保养，检查刹车');
  assert.equal(detail.orders[0].statusLabel, '已交车');
  assert.equal(detail.orders[0].mileage, 52000);
  assert.equal(detail.due.insurance.id, 'r_newer');
  assert.equal(detail.due.insurance.daysLeft, 10);
  await assert.rejects(() => customer.getCustomerDetail(AUTH, 'v_missing', { db, now: NOW }), (error) => error.status === 404);
});

test('扫行驶证建档：已有车带出档案并补全车主，新车直接建档', async () => {
  const db = fakeCustomerDb();
  const existing = await customer.scanVehicle(AUTH, { plate: '浙A12345', ownerName: '张先生', ownerPhone: '13800001111' }, { db });
  assert.equal(existing.existed, true);
  assert.equal(existing.vehicleId, 'v1');
  const updated = db.state.vehicles.find((item) => item.id === 'v1');
  assert.equal(updated.ownerName, '张先生');
  assert.equal(updated.ownerPhone, '13800001111');

  const fresh = await customer.scanVehicle(AUTH, { plate: '浙C00001', vin: 'LSVAB123456789099', ownerName: '赵先生' }, { db });
  assert.equal(fresh.existed, false);
  const created = db.state.vehicles.find((item) => item.id === fresh.vehicleId);
  assert.equal(created.plateNumber, '浙C·00001');
  assert.equal(created.ownerName, '赵先生');
  await assert.rejects(() => customer.scanVehicle(AUTH, { plate: '' }, { db }), (error) => error.status === 400 && error.code === 'PLATE_REQUIRED');
});

test('聊天确认后生成工单并返回案例预填；未带车牌时生成待登记占位车辆', async () => {
  const db = fakeCustomerDb();
  const result = await customer.createChatWorkOrder(AUTH, {
    plate: '浙B67890', vehicle: '宝马3系 2020款', mileage: '60000', ownerName: '李女士', ownerPhone: '13900002222',
    symptom: '车主反映刹车异响', inspection: '拆检发现前刹车片磨损', repair: '更换前刹车片', result: '异响消失',
    costNote: '刹车片 680 元', warranty: '质保一年'
  }, { db, now: NOW });
  assert.equal(result.vehicleId, 'v2');
  assert.match(result.orderId, /^o_/);
  const order = db.state.orders.find((item) => item.id === result.orderId);
  assert.equal(order.ownerRequest, '车主反映刹车异响');
  assert.equal(order.intakeMileage, 60000);
  assert.equal(order.ownerName, '李女士');
  assert.equal(db.state.audit.text, '微信聊天识别创建工单');
  assert.equal(result.prefill.vehicle, '宝马3系 2020款');
  assert.equal(result.prefill.mileage, '60000');
  assert.equal(result.prefill.answers.symptom, '车主反映刹车异响');
  assert.equal(result.prefill.answers.warranty, '质保一年');

  const placeholder = await customer.createChatWorkOrder(AUTH, { vehicle: '奥迪A4L', symptom: '底盘异响' }, { db, now: NOW });
  const createdVehicle = db.state.vehicles.find((item) => item.id === placeholder.vehicleId);
  assert.ok(createdVehicle.plateNumber.startsWith('PENDING_'));
  const placeholderOrder = db.state.orders.find((item) => item.id === placeholder.orderId);
  assert.equal(placeholderOrder.plateNumber, '待登记');
  await assert.rejects(() => customer.createChatWorkOrder(AUTH, { symptom: '没有任何车辆信息' }, { db, now: NOW }), (error) => error.status === 400 && error.code === 'VEHICLE_REQUIRED');
});

test('生成案例时自动保存完整工单记录到客户管理，重复生成更新同一张工单', async () => {
  const db = fakeCustomerDb();
  const article = {
    title: '宝马3系刹车异响', vehicle: '宝马3系 2020款', summary: '更换前刹车片后异响消失',
    symptom: '刹车异响', inspection: '前刹车片磨损', repair: '更换前刹车片', result: '异响消失', costNote: '刹车片 680 元', warranty: '质保一年'
  };
  const input = {
    vin: '',
    vehicle: '宝马3系 2020款',
    vehicleDetails: { brand: '宝马', model: '3系', modelYear: '2020' },
    mileage: '60000',
    answers: {
      symptom: '车主反映刹车异响',
      inspection: '拆检发现前刹车片磨损',
      repair: '更换前刹车片',
      result: '异响消失',
      costNote: '刹车片 680 元',
      warranty: '质保一年'
    },
    images: {},
    workOrder: { plate: '浙B67890', ownerName: '李女士', ownerPhone: '13900002222', source: 'chat' }
  };
  const saved = await customer.saveGeneratedWorkOrder(AUTH, input, article, { db, now: NOW });
  assert.equal(saved.vehicleId, 'v2');
  assert.equal(saved.created, true);
  assert.equal(saved.pending, false);
  assert.equal(saved.plateText, '浙B·67890');
  const order = db.state.orders.find((item) => item.id === saved.orderId);
  assert.equal(order.ownerRequest, '车主反映刹车异响');
  assert.equal(order.ownerName, '李女士');
  assert.equal(order.intakeMileage, 60000);
  assert.equal(order.mvpRecord.symptom, '车主反映刹车异响');
  assert.equal(order.mvpRecord.inspection, '拆检发现前刹车片磨损');
  assert.equal(order.mvpRecord.repair, '更换前刹车片');
  assert.equal(order.mvpRecord.costNote, '刹车片 680 元');
  assert.equal(order.mvpRecord.warranty, '质保一年');
  assert.equal(order.mvpRecord.source, 'chat');
  assert.equal(db.state.audit.text, '案例录入生成工单');

  const detail = await customer.getCustomerDetail(AUTH, 'v2', { db, now: NOW });
  assert.equal(detail.orders.length, 1);
  assert.equal(detail.orders[0].record.inspection, '拆检发现前刹车片磨损');
  assert.equal(detail.orders[0].record.repair, '更换前刹车片');
  assert.equal(detail.orders[0].record.costNote, '刹车片 680 元');

  const again = await customer.saveGeneratedWorkOrder(AUTH, Object.assign({}, input, {
    answers: Object.assign({}, input.answers, { result: '路试正常', costNote: '刹车片 680 元，工时 100 元' }),
    workOrder: Object.assign({}, input.workOrder, { orderId: saved.orderId, source: 'chat' })
  }), article, { db, now: NOW });
  assert.equal(again.orderId, saved.orderId);
  assert.equal(again.created, false);
  assert.equal(db.state.orders.filter((item) => item.storeId === 's_001').length, 2);
  const updated = db.state.orders.find((item) => item.id === saved.orderId);
  assert.equal(updated.mvpRecord.result, '路试正常');
  assert.equal(updated.mvpRecord.costNote, '刹车片 680 元，工时 100 元');
});

test('生成案例未带车牌/VIN 时先保存为待登记车辆与工单，客户管理可见', async () => {
  const db = fakeCustomerDb();
  const manual = await customer.saveGeneratedWorkOrder(AUTH, {
    vin: '',
    vehicle: '奥迪A4L',
    vehicleDetails: {},
    mileage: '',
    answers: {
      symptom: '底盘异响',
      inspection: '举升检查摆臂胶套开裂',
      repair: '更换前摆臂',
      result: '异响消失',
      costNote: '摆臂 900 元'
    },
    images: {},
    workOrder: { source: 'manual' }
  }, { title: '奥迪A4L底盘异响' }, { db, now: NOW });
  assert.equal(manual.pending, true);
  assert.equal(manual.plateText, '待登记');
  const vehicle = db.state.vehicles.find((item) => item.id === manual.vehicleId);
  assert.ok(vehicle.plateNumber.startsWith('PENDING_'));
  assert.equal(vehicle.model, '奥迪A4L');
  const order = db.state.orders.find((item) => item.id === manual.orderId);
  assert.equal(order.plateNumber, '待登记');
  assert.equal(order.mvpRecord.symptom, '底盘异响');
  assert.equal(order.mvpRecord.repair, '更换前摆臂');

  const list = await customer.listCustomers(AUTH, {}, { db, now: NOW });
  const pending = list.items.find((item) => item.id === manual.vehicleId);
  assert.ok(pending);
  assert.equal(pending.plate, '');
  assert.equal(pending.displayModel, '奥迪A4L');
  assert.equal(pending.orderCount, 1);

  const bare = await customer.saveGeneratedWorkOrder(AUTH, {
    vin: '',
    vehicle: '',
    vehicleDetails: {},
    answers: { symptom: '车主说仪表报警' },
    images: { intake: [{ key: 'a.jpg' }] },
    workOrder: { source: 'photo' }
  }, { title: '仪表报警' }, { db, now: NOW });
  assert.equal(bare.pending, true);
  const bareVehicle = db.state.vehicles.find((item) => item.id === bare.vehicleId);
  assert.ok(bareVehicle.plateNumber.startsWith('PENDING_'));
  assert.equal(bareVehicle.model, '');
  const bareOrder = db.state.orders.find((item) => item.id === bare.orderId);
  assert.equal(bareOrder.mvpRecord.symptom, '车主说仪表报警');
  assert.equal(bareOrder.mvpRecord.source, 'photo');
});

test('结果页编辑案例/工单文字和图片后保存回同一张工单，刷新可读回', async () => {
  const db = fakeCustomerDb();
  const saved = await customer.saveGeneratedWorkOrder(AUTH, {
    vin: '',
    vehicle: '奥迪A4L',
    vehicleDetails: {},
    mileage: '',
    answers: { symptom: '底盘异响', inspection: '摆臂胶套开裂', repair: '更换前摆臂', result: '异响消失', costNote: '900 元', warranty: '1 年' },
    images: { intake: [{ key: 'old-intake.jpg' }] },
    workOrder: { source: 'manual' }
  }, { title: '奥迪A4L底盘异响' }, { db, now: NOW });
  assert.equal(saved.pending, true);

  const updated = await customer.updateGeneratedWorkOrder(AUTH, saved.orderId, {
    article: {
      title: '奥迪A4L底盘异响（车主版）',
      vehicle: '奥迪A4L 2020款',
      serviceName: '更换前摆臂',
      summary: '更换前摆臂后过减速带不再异响',
      symptom: '过减速带底盘咯噔响',
      inspection: '摆臂胶套老化开裂',
      repair: '更换左右前摆臂并路试',
      result: '异响消失',
      costNote: '前摆臂 1400 元，工时 400 元',
      warranty: '质保 1 年'
    },
    record: {
      symptom: '过减速带底盘咯噔响',
      inspection: '举升检查左右前摆臂胶套开裂',
      repair: '更换左右前摆臂总成',
      result: '路试异响消失',
      costNote: '合计 1800 元',
      warranty: '质保 1 年'
    },
    workOrder: {
      plate: '浙B67890',
      vin: '',
      brand: '宝马',
      model: '3系',
      modelYear: '2020',
      ownerName: '李女士',
      ownerPhone: '13900002222',
      mileage: '61000'
    },
    images: {
      inspection: [{ key: 'k-inspect-1.jpg' }, { key: 'k-inspect-1.jpg' }],
      chat: [{ key: 'k-chat-1.jpg' }]
    }
  }, { db, now: NOW });

  assert.equal(updated.orderId, saved.orderId);
  assert.equal(updated.vehicleId, 'v2');
  assert.equal(updated.vehicle.plateText, '浙B·67890');
  assert.equal(updated.article.title, '奥迪A4L底盘异响（车主版）');
  assert.equal(updated.record.inspection, '举升检查左右前摆臂胶套开裂');
  assert.equal(updated.images.inspection.length, 1);
  assert.equal(updated.images.inspection[0].key, 'k-inspect-1.jpg');
  assert.equal(updated.images.chat[0].key, 'k-chat-1.jpg');
  assert.ok(updated.geo && Array.isArray(updated.geo.checks));

  const order = db.state.orders.find((item) => item.id === saved.orderId);
  assert.equal(order.vehicleId, 'v2');
  assert.equal(order.plateNumber, '浙B·67890');
  assert.equal(order.intakeMileage, 61000);
  assert.equal(order.mvpRecord.recordVersion, undefined);
  assert.equal(order.mvpRecord.article.title, '奥迪A4L底盘异响（车主版）');
  assert.equal(order.mvpRecord.images.inspection.length, 1);
  assert.equal(order.mvpRecord.images.intake, undefined);

  const loaded = await customer.getWorkOrderRecord(AUTH, saved.orderId, { db, now: NOW });
  assert.equal(loaded.article.title, '奥迪A4L底盘异响（车主版）');
  assert.equal(loaded.record.costNote, '合计 1800 元');
  assert.equal(loaded.vehicle.ownerName, '李女士');
  assert.equal(loaded.vehicle.mileage, 61000);

  const second = await customer.updateGeneratedWorkOrder(AUTH, saved.orderId, {
    record: { result: '再次路试正常' }
  }, { db, now: NOW });
  assert.equal(second.record.result, '再次路试正常');
  assert.equal(second.record.symptom, '过减速带底盘咯噔响');
  assert.equal(second.article.title, '奥迪A4L底盘异响（车主版）');
});

test('工单模板回填没做什么，上次工单重点随列表/详情/扫码查询带出', async () => {
  const db = fakeCustomerDb();
  const saved = await customer.saveGeneratedWorkOrder(AUTH, {
    vin: '',
    vehicle: '宝马3系',
    vehicleDetails: { brand: '宝马', model: '3系', modelYear: '2020' },
    mileage: '62000',
    answers: { symptom: '刹车异响', inspection: '前片磨损', repair: '更换前刹车片', result: '异响消失', warranty: '1 年' },
    images: { chat: [{ key: 'chat-1.jpg' }] },
    workOrder: { plate: '浙B67890', ownerName: '李女士', ownerPhone: '13900002222', source: 'chat+photo' }
  }, { title: '宝马3系刹车异响' }, {
    db,
    now: NOW,
    record: {
      symptom: '刹车异响',
      inspection: '前片磨损',
      repair: '更换前刹车片',
      notDone: '建议下次更换后刹车片，车主暂缓',
      result: '异响消失',
      warranty: '1 年或 2 万公里'
    }
  });
  const order = db.state.orders.find((item) => item.id === saved.orderId);
  assert.equal(order.mvpRecord.notDone, '建议下次更换后刹车片，车主暂缓');
  assert.equal(order.mvpRecord.warranty, '1 年或 2 万公里');

  const detail = await customer.getCustomerDetail(AUTH, saved.vehicleId, { db, now: NOW });
  assert.equal(detail.orders[0].record.notDone, '建议下次更换后刹车片，车主暂缓');
  assert.equal(detail.lastWorkOrder.demand, '刹车异响');
  assert.equal(detail.lastWorkOrder.done, '更换前刹车片');
  assert.equal(detail.lastWorkOrder.notDone, '建议下次更换后刹车片，车主暂缓');
  assert.equal(detail.lastWorkOrder.warranty, '1 年或 2 万公里');
  assert.ok(detail.orders[0].images.chat.length >= 0);

  const list = await customer.listCustomers(AUTH, {}, { db, now: NOW });
  const card = list.items.find((item) => item.id === saved.vehicleId);
  assert.equal(card.lastWorkOrder.notDone, '建议下次更换后刹车片，车主暂缓');

  const lookup = await customer.lookupCustomerVehicle(AUTH, { vin: 'LSVAB123456789012' }, { db, now: NOW });
  assert.equal(lookup.found, true);
  const byPlate = await customer.lookupCustomerVehicle(AUTH, { plate: '浙B67890' }, { db, now: NOW });
  assert.equal(byPlate.found, true);
  assert.equal(byPlate.vehicleId, saved.vehicleId);
  assert.equal(byPlate.customer.lastWorkOrder.warranty, '1 年或 2 万公里');
  assert.equal(byPlate.customer.due.maintenance, null);
  assert.equal((await customer.lookupCustomerVehicle(AUTH, { plate: '浙Z99999' }, { db, now: NOW })).found, false);

  const edited = await customer.updateGeneratedWorkOrder(AUTH, saved.orderId, {
    record: { notDone: '后刹车片留待下次' }
  }, { db, now: NOW });
  assert.equal(edited.record.notDone, '后刹车片留待下次');
  assert.equal(edited.record.repair, '更换前刹车片');
});
