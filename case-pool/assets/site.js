'use strict';

/* 渐进增强：不加载正文、不请求接口；禁用 JS 后电话、图片与举报链接仍可用。 */
(function () {
  var apiBase = '';
  var apiMeta = document.querySelector('meta[name="zhejian-public-api-base"]');
  if (apiMeta) apiBase = apiMeta.getAttribute('content') || '';
  apiBase = apiBase.replace(/\/+$/, '');
  function apiUrl(path) {
    if (/^https?:\/\//i.test(path)) return path;
    if (!apiBase) return path;
    return apiBase + path.replace(/^\/api\/v1\/public/, '');
  }

  document.addEventListener('click', function (event) {
    var link = event.target.closest('[data-lead-action]');
    if (!link) return;
    var payload = {
      action: link.getAttribute('data-lead-action') || '',
      storeId: link.getAttribute('data-store-id') || '',
      caseId: link.getAttribute('data-case-id') || '',
      path: window.location.pathname
    };
    if (!payload.storeId) return;
    fetch(apiUrl('/api/v1/public/leads'), {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true
    }).catch(function () {});
  });
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var field = document.createElement('textarea');
      field.value = text;
      field.setAttribute('readonly', '');
      field.style.position = 'fixed';
      field.style.left = '-9999px';
      document.body.appendChild(field);
      field.select();
      try {
        if (document.execCommand('copy')) resolve();
        else reject(new Error('copy unavailable'));
      } catch (error) {
        reject(error);
      } finally {
        field.remove();
      }
    });
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-copy-value]');
    if (!button) return;
    var value = button.getAttribute('data-copy-value') || '';
    var status = button.parentElement && button.parentElement.querySelector('.copy-status');
    copyText(value).then(function () {
      if (status) status.textContent = '已复制';
    }).catch(function () {
      if (status) status.textContent = '请长按号码复制';
    });
  });

  document.querySelectorAll('[data-copy-value]').forEach(function (button) {
    button.hidden = false;
  });

  var reportForm = document.querySelector('[data-report-form]');
  if (reportForm) {
    reportForm.hidden = false;
    var hash = window.location.hash || '';
    var queryIndex = hash.indexOf('?');
    var params = new URLSearchParams(queryIndex >= 0 ? hash.slice(queryIndex + 1) : window.location.search);
    var caseInput = reportForm.elements.namedItem('caseId');
    var storeInput = reportForm.elements.namedItem('storeId');
    var pathInput = reportForm.elements.namedItem('path');
    var submitButton = reportForm.querySelector('button[type="submit"]');
    var reportStatus = reportForm.querySelector('[data-report-status]');
    var caseId = (params.get('case') || '').slice(0, 191);
    var storeId = (params.get('store') || '').slice(0, 191);
    if (caseInput) caseInput.value = caseId;
    if (storeInput) storeInput.value = storeId;
    if (pathInput) pathInput.value = window.location.pathname + hash;
    if (hash.indexOf('#report') === 0) {
      var reportSection = document.getElementById('report');
      if (reportSection) reportSection.scrollIntoView();
    }

    reportForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var payload = {};
      new FormData(reportForm).forEach(function (value, key) { payload[key] = String(value); });
      if (submitButton) submitButton.disabled = true;
      if (reportStatus) {
        reportStatus.className = 'info-note';
        reportStatus.textContent = '正在提交…';
      }
      fetch(apiUrl(reportForm.action), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (response) {
        return response.json().catch(function () { return null; }).then(function (body) {
          if (!response.ok || !body || body.code !== 0) {
            throw new Error(body && body.message ? body.message : '提交未成功');
          }
        });
      }).then(function () {
        if (reportStatus) {
          reportStatus.className = 'report-success';
          reportStatus.textContent = '已收到反馈，平台会核实处理。';
        }
        reportForm.reset();
        if (caseInput) caseInput.value = caseId;
        if (storeInput) storeInput.value = storeId;
        if (pathInput) pathInput.value = window.location.pathname + hash;
      }).catch(function (error) {
        if (reportStatus) {
          reportStatus.className = 'info-note';
          reportStatus.textContent = (error && error.message ? error.message : '提交未成功') + '。请稍后重试，或通过页面中的邮箱反馈。';
        }
      }).finally(function () {
        if (submitButton) submitButton.disabled = false;
      });
    });
  }

  var zoomLink = document.querySelector('[data-image-zoom]');
  if (!zoomLink || typeof HTMLDialogElement === 'undefined') return;

  var dialog = document.createElement('dialog');
  dialog.className = 'zoom-dialog';
  var inner = document.createElement('div');
  inner.className = 'zoom-dialog-inner';
  var close = document.createElement('button');
  close.type = 'button';
  close.className = 'zoom-close';
  close.textContent = '关闭图片';
  var image = document.createElement('img');
  var caption = document.createElement('figcaption');
  inner.appendChild(close);
  inner.appendChild(image);
  inner.appendChild(caption);
  dialog.appendChild(inner);
  document.body.appendChild(dialog);

  function closeZoom() {
    if (dialog.open) dialog.close();
  }

  close.addEventListener('click', closeZoom);
  dialog.addEventListener('click', function (event) {
    if (event.target === dialog) closeZoom();
  });
  dialog.addEventListener('close', function () {
    image.removeAttribute('src');
  });

  document.addEventListener('click', function (event) {
    var link = event.target.closest('[data-image-zoom]');
    if (!link || !dialog) return;
    var source = link.querySelector('img');
    if (!source) return;
    event.preventDefault();
    image.src = link.href;
    image.alt = source.alt || '案例图片';
    var figure = link.closest('figure');
    var figcaption = figure && figure.querySelector('figcaption');
    caption.textContent = figcaption ? figcaption.textContent : '';
    caption.hidden = !caption.textContent;
    dialog.showModal();
  });
})();
