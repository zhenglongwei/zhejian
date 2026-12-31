// 统一照片引用 schema：所有 AI 写工具绑定工单照片/本轮对话照片时共用同一套字段名、说明和长度限制，
// 避免各节点工具各自发明图片字段导致模型归位错误。
const PHOTO_ID_PROP = {
  type: 'string',
  maxLength: 80,
  description: '工单已有正式照片编号或未保存照片编号（pendingPhotos id）；照抄只读工具返回的 id，禁止编造'
};
const PHOTO_URL_PROP = {
  type: 'string',
  minLength: 1,
  maxLength: 2000,
  description: '照片地址（storage://...）；只能照抄本轮附带照片地址或只读工具 pendingPhotos 返回的 url'
};
const PHOTO_CAPTION_PROP = {
  type: 'string',
  maxLength: 500,
  description: '照片说明：写清画面实际反映的部位/问题，不能填“待配文”'
};

// 单张照片引用属性（用于按 photoId 或本轮 photoUrl+photoCaption 二选一绑定的写工具）。
function photoRefProperties(extra) {
  return Object.assign({
    photoId: PHOTO_ID_PROP,
    photoUrl: PHOTO_URL_PROP,
    photoCaption: PHOTO_CAPTION_PROP
  }, extra || {});
}

// 照片数组参数（施工留证/预检项/竣工检验/交车交接等一次传多张照片的写工具共用）。
function photoArraySchema(options = {}) {
  const properties = {
    id: {
      type: 'string',
      maxLength: 80,
      description: '未保存照片编号（照抄只读工具 pendingPhotos 或本轮附图标注的 id）；传入后按原照片记录就地转正绑定，不新建第二条。本轮对话框新图不填'
    },
    url: {
      type: 'string',
      minLength: 1,
      maxLength: 2000,
      description: '照片地址（storage://...）：对话框照片照抄本轮附带地址，未保存照片照抄 pendingPhotos 或附图标注的 url'
    },
    caption: {
      type: 'string',
      maxLength: Number(options.captionMax) || 200,
      description: '照片说明，写画面实际反映的情况，不要填“待配文”'
    }
  };
  const evidenceKinds = Array.isArray(options.evidenceKinds) ? options.evidenceKinds : [];
  if (evidenceKinds.length) {
    properties.evidenceKind = {
      type: 'string',
      enum: evidenceKinds,
      description: '照片用途（旧件/新件/装配过程/扭矩/完工）'
    };
  }
  Object.assign(properties, options.extraProperties || {});
  const required = Array.isArray(options.required)
    ? options.required.slice()
    : ['url', ...(evidenceKinds.length ? ['evidenceKind'] : [])];
  return {
    type: 'array',
    maxItems: Number(options.max) || 20,
    description: options.description || '',
    items: {
      type: 'object',
      properties,
      required,
      additionalProperties: false
    }
  };
}

module.exports = {
  PHOTO_ID_PROP,
  PHOTO_URL_PROP,
  PHOTO_CAPTION_PROP,
  photoRefProperties,
  photoArraySchema
};
