// 预设工单模板：接车 → 检测 → 施工 → 交车，四段固定不缺项。
// 聊天截图识别、门店上传照片、手填内容与 AI 文案都按这套字段回填。
const WORK_ORDER_STAGES = [
  {
    key: 'intake',
    label: '接车',
    hint: '车辆与车主',
    fields: [
      {
        key: 'symptom',
        label: '诉求',
        max: 2000,
        placeholder: '车主报修时的症状、场景或送修需求'
      }
    ]
  },
  {
    key: 'inspection',
    label: '检测',
    hint: '检查与判断',
    fields: [
      {
        key: 'inspection',
        label: '检测记录',
        max: 2500,
        placeholder: '检查部位、读数、现象和判断依据'
      }
    ]
  },
  {
    key: 'work',
    label: '施工',
    hint: '做了什么、没做什么、报价',
    fields: [
      {
        key: 'repair',
        label: '做了什么',
        max: 3000,
        placeholder: '施工项目、更换配件和具体过程'
      },
      {
        key: 'notDone',
        label: '没做什么',
        max: 1000,
        placeholder: '车主暂缓、建议下次做或本次未做的项目及原因'
      },
      {
        key: 'costNote',
        label: '报价 / 费用',
        max: 1000,
        placeholder: '报价项目、配件、价格和车主确认情况'
      }
    ]
  },
  {
    key: 'delivery',
    label: '交车',
    hint: '结果与质保',
    fields: [
      {
        key: 'result',
        label: '修后结果',
        max: 2000,
        placeholder: '修完后的验证结果或交车状态'
      },
      {
        key: 'warranty',
        label: '质保',
        max: 800,
        placeholder: '质保范围与期限'
      }
    ]
  }
];

const WORK_ORDER_FIELDS = WORK_ORDER_STAGES.reduce((list, stage) => list.concat(stage.fields), []);
const WORK_ORDER_KEYS = WORK_ORDER_FIELDS.map((field) => field.key);
const WORK_ORDER_MAX = WORK_ORDER_FIELDS.reduce((map, field) => {
  map[field.key] = field.max;
  return map;
}, {});

// 客户列表/扫码带出的“上次工单”重点，一眼看到这四个字段。
const HIGHLIGHT_FIELDS = [
  { key: 'demand', label: '诉求' },
  { key: 'done', label: '做了什么' },
  { key: 'notDone', label: '没做什么' },
  { key: 'warranty', label: '质保' }
];

module.exports = {
  WORK_ORDER_STAGES,
  WORK_ORDER_FIELDS,
  WORK_ORDER_KEYS,
  WORK_ORDER_MAX,
  HIGHLIGHT_FIELDS
};
