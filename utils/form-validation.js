const EMPTY = (value) => value === undefined || value === null || String(value).trim() === '';

function valueAt(values, key) {
  if (!values || !key) return undefined;
  if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
  return String(key).split('.').reduce((current, part) => (
    current === undefined || current === null ? undefined : current[part]
  ), values);
}

/**
 * 统一表单校验。
 * rules: [{ key, label, target, message, validate }]
 * target 为页面内可滚动定位的元素 id（不含 #）。
 * 返回 { valid, errors, first }；errors 包含全部缺失/不合法项。
 */
function collectErrors(rules, values) {
  const errors = [];
  (rules || []).forEach((rule) => {
    const value = valueAt(values, rule.key);
    const valid = rule.validate ? rule.validate(value, values) : !EMPTY(value);
    if (!valid) {
      errors.push({
        key: rule.key,
        label: rule.label,
        target: rule.target || `field-${rule.key}`,
        message: rule.message || `请填写${rule.label}`
      });
    }
  });
  return { valid: errors.length === 0, errors, first: errors[0] || null };
}

function toFieldErrors(errors) {
  const map = {};
  (errors || []).forEach((error) => { map[error.key] = error.message; });
  return map;
}

function summarize(errors) {
  if (!errors || !errors.length) return '';
  if (errors.length === 1) return errors[0].message;
  const labels = errors.slice(0, 3).map((error) => error.label).join('、');
  return `还有 ${errors.length} 项未完成：${labels}${errors.length > 3 ? '等' : ''}`;
}

function setFieldError(page, key, message, options = {}) {
  if (!page || !key) return;
  const dataPath = options.path || `fieldErrors.${key}`;
  page.setData({ [dataPath]: message || '' });
}

function clearFieldError(page, key, options = {}) {
  setFieldError(page, key, '', options);
}

/**
 * 显示统一缺失项面板。点击面板条目由 form-error-panel 触发 locateError。
 * 返回 false，便于 submit 中直接 return showErrors(...)。
 */
function showErrors(page, errors, options = {}) {
  if (!page || !errors || !errors.length) return false;
  const first = errors[0];
  const patch = {
    fieldErrors: options.fieldErrors || toFieldErrors(errors),
    formErrors: errors,
    formErrorGroups: options.groups || errors,
    formErrorVisible: true,
    formErrorTitle: options.title || `请先完善 ${errors.length} 项`,
    formErrorSummary: options.summary || summarize(errors)
  };
  if (options.invalidPatch) Object.assign(patch, options.invalidPatch);
  page.setData(patch, () => {
    if (options.locate !== false) locate(page, first, options);
    if (options.toast !== false && typeof wx !== 'undefined' && wx.showToast) {
      wx.showToast({ title: summarize(errors), icon: 'none', duration: 2600 });
    }
    if (typeof options.afterRender === 'function') options.afterRender(first);
  });
  return false;
}

function closeErrors(page) {
  if (!page) return;
  page.setData({ formErrorVisible: false });
}

/** 展开目标所在折叠分组、清除筛选，再滚动到字段并高亮。 */
function locate(page, error, options = {}) {
  if (!page || !error) return;
  const target = error.target || `field-${error.key}`;
  const beforeScroll = options.beforeScroll;
  const scroll = () => {
    if (typeof wx === 'undefined' || !wx.createSelectorQuery) return;
    const query = wx.createSelectorQuery().in(page);
    query.select(`#${target}`).boundingClientRect();
    query.selectViewport().scrollOffset();
    query.exec((res) => {
      const rect = res && res[0];
      const viewport = res && res[1];
      if (rect && viewport) {
        const offset = options.offset || 110;
        const scrollTop = Math.max(viewport.scrollTop + rect.top - offset, 0);
        wx.pageScrollTo({ scrollTop, duration: 240 });
      }
      if (options.highlight !== false && page.setData) {
        page.setData({ formErrorFocus: target });
        if (page.__formErrorFocusTimer) clearTimeout(page.__formErrorFocusTimer);
        page.__formErrorFocusTimer = setTimeout(() => {
          page.setData({ formErrorFocus: '' });
        }, 2200);
      }
      if (typeof options.afterScroll === 'function') options.afterScroll(error);
    });
  };
  if (typeof beforeScroll === 'function') {
    const result = beforeScroll(error);
    if (result && typeof result.then === 'function') result.then(scroll);
    else setTimeout(scroll, options.delay || 80);
  } else {
    setTimeout(scroll, options.delay || 60);
  }
}

/** 在输入事件中清除当前字段错误；调用方需先处理自己的 setData。 */
function clearOnInput(page, event, keys) {
  const field = event && event.currentTarget && event.currentTarget.dataset
    ? event.currentTarget.dataset.field
    : '';
  if (!field || !page) return;
  const key = (keys && keys[field]) || field;
  if (key && page.data && page.data.fieldErrors && page.data.fieldErrors[key]) {
    page.setData({ [`fieldErrors.${key}`]: '' });
  }
}

module.exports = {
  EMPTY,
  collectErrors,
  toFieldErrors,
  summarize,
  showErrors,
  closeErrors,
  locate,
  clearFieldError,
  clearOnInput
};
