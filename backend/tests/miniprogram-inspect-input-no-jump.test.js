const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

function loadInspectPage() {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.resolve(__dirname, '../../pages/inspect/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setDataKeys = [];
  page.setData = function setData(patch, callback) {
    page.setDataKeys.push(...Object.keys(patch));
    Object.keys(patch).forEach((key) => {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const part = parts[i];
        if (target[part] === undefined || target[part] === null) target[part] = {};
        target = target[part];
      }
      target[parts[parts.length - 1]] = patch[key];
    });
    if (callback) callback();
  };
  page.rememberAgentFocus = () => {};
  page.refreshIntakeVehicleMoreSummary = () => {};
  page.refreshGroupSummaries = () => {};
  page.schedulePersistDraft = () => {};
  page.schedulePlanAfterFindingsChange = () => {};
  page.scheduleAutoPlan = () => {};
  return page;
}

function setup(page) {
  page.data.orderId = 'o1';
  page.data.isVehicleSchemaV2 = true;
  page.data.fieldErrors = {};
  page.data.intake = {
    plate: '', vin: '', brand: '', model: '', modelYear: '',
    engineModel: '', displacement: '', gearbox: '', chassisCode: '',
    mileage: '', demand: ''
  };
  page.data.fuelLevel = '';
  page.data.belongings = '';
  page.data.checklist = [{
    workspace: 'vehicle',
    items: [{ key: 'c_light', name: '远近光灯', result: 'abnormal', handling: 'now', bodyPart: '', note: '', locked: false, aiReview: 'evidence' }]
  }];
  page.data.extras = [];
  page.data.photos = [{
    id: 'p1', itemKey: 'c_light', url: 'u', caption: '', captionStatus: 'pending', captionSource: 'auto', locked: false
  }];
  page.data.unboundPhotos = [{ photosIndex: 0, caption: '', hasCaption: false, captionStatus: 'pending', captionSource: 'auto', locked: false }];
}

test('异常项写部位与现象说明时不在 bindinput 里 setData 回写输入框 value，内容与照片说明仍实时更新', () => {
  const page = loadInspectPage();
  try {
    setup(page);
    page.setDataKeys = [];
    page.onItemBodyPartInput({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } }, detail: { value: '左前大灯' } });
    page.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } }, detail: { value: '近光灯不亮，建议更换灯泡' } });

    const item = page.data.checklist[0].items[0];
    assert.equal(item.bodyPart, '左前大灯');
    assert.equal(item.note, '近光灯不亮，建议更换灯泡');
    assert.equal(item.aiReview, '', '输入后清除待核对标记');
    assert.ok(!page.setDataKeys.includes('checklist[0].items[0].bodyPart'), '不在 setData 回写部位输入框 value');
    assert.ok(!page.setDataKeys.includes('checklist[0].items[0].note'), '不在 setData 回写现象说明输入框 value');
    assert.equal(page.data.photos[0].caption, '左前大灯 · 近光灯不亮，建议更换灯泡', '自动照片说明仍随输入更新');
    assert.equal(page.data.photos[0].captionStatus, 'confirmed');
  } finally {
    delete global.Page;
  }
});

test('信息登记页输入不在 setData 回写受控 value；VIN 用小写输入时返回大写且只回显值', () => {
  const page = loadInspectPage();
  try {
    setup(page);
    page.setDataKeys = [];
    page.onFieldInput({ currentTarget: { dataset: { field: 'intake.plate' } }, detail: { value: '浙A12345' } });
    page.onFieldInput({ currentTarget: { dataset: { field: 'intake.demand' } }, detail: { value: '例行保养' } });
    page.onFieldInput({ currentTarget: { dataset: { field: 'intake.mileage' } }, detail: { value: '42300' } });
    page.onFieldInput({ currentTarget: { dataset: { field: 'fuelLevel' } }, detail: { value: '半箱油' } });
    const vinReplaced = page.onFieldInput({ currentTarget: { dataset: { field: 'intake.vin' } }, detail: { value: 'lvsfd49b8pa123456' } });

    assert.equal(page.data.intake.plate, '浙A12345');
    assert.equal(page.data.intake.demand, '例行保养');
    assert.equal(page.data.intake.mileage, '42300');
    assert.equal(page.data.fuelLevel, '半箱油');
    assert.equal(page.data.intake.vin, 'LVSFD49B8PA123456');
    assert.equal(vinReplaced, 'LVSFD49B8PA123456', 'VIN 规格化通过 bindinput 返回值替换，不靠 setData 回写');
    ['intake.plate', 'intake.demand', 'intake.mileage', 'fuelLevel', 'intake.vin'].forEach((key) => {
      assert.ok(!page.setDataKeys.includes(key), `不在 setData 回写输入框 ${key}`);
    });
  } finally {
    delete global.Page;
  }
});

test('随车物品与照片说明输入直接写 this.data，不在 setData 回写输入框 value', () => {
  const page = loadInspectPage();
  try {
    setup(page);
    page.setDataKeys = [];
    page.onBelongingsInput({ detail: { value: '后备箱一箱工具' } });
    assert.equal(page.data.belongings, '后备箱一箱工具');
    assert.ok(!page.setDataKeys.includes('belongings'), '随车物品输入不回写受控 value');

    page.setDataKeys = [];
    page.onCaptionInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '独立照片说明' } });
    assert.equal(page.data.photos[0].caption, '独立照片说明');
    assert.equal(page.data.photos[0].captionSource, 'manual');
    assert.equal(page.data.photos[0].captionStatus, 'confirmed');
    assert.equal(page.data.unboundPhotos[0].caption, '独立照片说明', '未绑定照片列表同步更新');
    assert.deepEqual(page.setDataKeys, [], '照片说明输入完全不 setData 回写输入框');
  } finally {
    delete global.Page;
  }
});