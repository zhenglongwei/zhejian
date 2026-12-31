// 统一工具协议：每个能力只定义一次（参数、归属节点、是否需确认、执行器），
// 对话内核、确认接口和页面执行器都读同一份注册表。
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,48}$/;

function defineTool(def) {
  if (!def || typeof def !== 'object') throw new Error('工具定义必须是对象');
  const name = String(def.name || '').trim();
  if (!TOOL_NAME_RE.test(name)) throw new Error(`工具名不合法：${name || '(空)'}`);
  if (!String(def.description || '').trim()) throw new Error(`工具 ${name} 缺少说明`);
  if (typeof def.execute !== 'function') throw new Error(`工具 ${name} 缺少执行器`);
  const parameters = def.parameters || { type: 'object', properties: {}, additionalProperties: false };
  if (parameters.type !== 'object') throw new Error(`工具 ${name} 参数根节点必须是对象`);
  return Object.freeze({
    name,
    title: String(def.title || name).trim(),
    node: String(def.node || 'any').trim(),
    description: String(def.description).trim(),
    parameters,
    readOnly: !!def.readOnly,
    requiresConfirmation: !!def.requiresConfirmation,
    confirmWhen: typeof def.confirmWhen === 'function' ? def.confirmWhen : null,
    prepareArgs: typeof def.prepareArgs === 'function' ? def.prepareArgs : null,
    confirmPreview: typeof def.confirmPreview === 'function' ? def.confirmPreview : null,
    // 配套工具：本次对话里必须先有它的成功输出，本工具的确认卡才允许单独成立（如加查建议必须先有诊断分析）。
    companionTool: String(def.companionTool || '').trim(),
    permission: String(def.permission || '').trim(),
    preview: typeof def.preview === 'function' ? def.preview : null,
    execute: def.execute
  });
}

function describePath(path, key) {
  return path ? `${path}.${key}` : key;
}

function isEmptyRequired(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return !value.trim();
  return false;
}

function validateValue(schema, value, path) {
  if (!schema) return '';
  const type = schema.type;
  if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return `${path || '参数'} 必须是对象`;
    }
    const properties = schema.properties || {};
    for (const key of schema.required || []) {
      if (isEmptyRequired(value[key])) return `缺少必填参数 ${describePath(path, key)}`;
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!properties[key]) {
          const allowed = Object.keys(properties);
          return `不支持的参数 ${describePath(path, key)}；可用参数：${allowed.length ? allowed.join('、') : '无'}`;
        }
      }
    }
    for (const key of Object.keys(properties)) {
      if (value[key] === undefined || value[key] === null) continue;
      const error = validateValue(properties[key], value[key], describePath(path, key));
      if (error) return error;
    }
    return '';
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return `${path || '参数'} 必须是数组`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      return `${path || '参数'} 最多 ${schema.maxItems} 项`;
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return `${path || '参数'} 至少 ${schema.minItems} 项`;
    }
    for (let index = 0; index < value.length; index += 1) {
      const error = validateValue(schema.items || {}, value[index], `${path}[${index}]`);
      if (error) return error;
    }
    return '';
  }
  if (type === 'string') {
    if (typeof value !== 'string') return `${path || '参数'} 必须是文字`;
    const text = value.trim();
    if (schema.minLength !== undefined && text.length < schema.minLength) {
      return `${path || '参数'} 至少 ${schema.minLength} 个字`;
    }
    if (schema.maxLength !== undefined && text.length > schema.maxLength) {
      return `${path || '参数'} 最多 ${schema.maxLength} 个字`;
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(text)) {
      return `${path || '参数'} 只能是 ${schema.enum.join('/')}`;
    }
    return '';
  }
  if (type === 'boolean') {
    return typeof value === 'boolean' ? '' : `${path || '参数'} 必须是 true 或 false`;
  }
  if (type === 'integer' || type === 'number') {
    if (typeof value !== 'number' || Number.isNaN(value)) return `${path || '参数'} 必须是数字`;
    if (type === 'integer' && !Number.isInteger(value)) return `${path || '参数'} 必须是整数`;
    return '';
  }
  return '';
}

function validateArguments(tool, args) {
  if (tool.parameters && tool.parameters.type === 'object') {
    return validateValue(tool.parameters, args, '');
  }
  return '';
}

function findTool(tools, name) {
  return (tools || []).find((tool) => tool.name === name) || null;
}

// 跨节点写入桥接统一在节点档案（node-profiles.js）里声明，这里只消费，不再单独维护一份节点名单。
const { resolveNode, bridgeWritesOf } = require('./node-profiles');

// 只决定“发给模型看的默认工具目录”（提效/注意力减负），不代表权限：
// 权限与安全仍由 RBAC、工具权限字段与后端状态机校验决定，内核执行仍认完整注册表。
// 默认只带当前节点写工具 + 全局只读 + 桥接写；options.expandNodes 是跨节点意图路由临时开放的业务域。
function selectToolsForNode(tools, node, options) {
  const current = resolveNode(node || '');
  if (!node || !String(node).trim()) {
    return (tools || []).filter((tool) => !!tool);
  }
  const bridgeWrites = bridgeWritesOf(current);
  const expandNodes = ((options && Array.isArray(options.expandNodes)) ? options.expandNodes : [])
    .map((name) => String(name || '').trim())
    .filter(Boolean);
  return (tools || []).filter((tool) => {
    if (!tool) return false;
    if (tool.node === current || tool.node === 'any' || expandNodes.includes(tool.node)) return true;
    if (bridgeWrites.includes(tool.name)) return true;
    // 跨节点只读桥接保留；预检诊断卡只在预检节点透出，避免在其他页面误生成诊断卡。
    return !!tool.readOnly && tool.name !== 'diagnose_precheck';
  });
}

function toProviderTools(tools) {
  return (tools || []).map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }
  }));
}

function toolCatalog(tools) {
  return (tools || []).map((tool) => ({
    name: tool.name,
    title: tool.title,
    node: tool.node,
    readOnly: tool.readOnly,
    requiresConfirmation: tool.requiresConfirmation,
    permission: tool.permission
  }));
}

module.exports = {
  defineTool,
  validateArguments,
  findTool,
  selectToolsForNode,
  toProviderTools,
  toolCatalog
};
