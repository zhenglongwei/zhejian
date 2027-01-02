(function () {
  var TOKEN_KEY = 'zj_ops_token';
  var OPERATOR_KEY = 'zj_ops_operator';
  var STATE_LABELS = { trial: '试用中', active: '使用中', grace: '宽限期', expired: '已到期' };
  var PLAN_LABELS = { monthly: '月付 99 元 / 30 天', yearly: '年付 999 元 / 365 天' };
  var stores = [];
  var ordersByStore = {};

  var loginView = document.getElementById('login-view');
  var mainView = document.getElementById('main-view');
  var logoutBtn = document.getElementById('logout-btn');
  var passwordInput = document.getElementById('password-input');
  var loginBtn = document.getElementById('login-btn');
  var loginError = document.getElementById('login-error');
  var operatorInput = document.getElementById('operator-input');
  var searchInput = document.getElementById('search-input');
  var searchBtn = document.getElementById('search-btn');
  var opsMessage = document.getElementById('ops-message');
  var storeList = document.getElementById('store-list');
  var billingStatus = document.getElementById('billing-status');
  var billingToggle = document.getElementById('billing-toggle');
  var billingSetting = null;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function token() {
    try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (error) { return ''; }
  }

  function setToken(value) {
    try {
      if (value) sessionStorage.setItem(TOKEN_KEY, value);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch (error) { /* 忽略存储异常 */ }
  }

  function fmt(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function api(path, options) {
    var opts = options || {};
    var headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    var current = token();
    if (current && !opts.noAuth) headers.Authorization = 'Bearer ' + current;
    return fetch('/api/v1/ops' + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (response.status === 401 && !opts.noAuth) {
          setToken('');
          showLogin('登录已失效，请重新输入口令');
        }
        if (!response.ok || (body && body.code !== 0)) {
          throw new Error((body && body.message) || '请求失败');
        }
        return body.data;
      });
    });
  }

  function showLogin(message) {
    mainView.classList.add('is-hidden');
    logoutBtn.classList.add('is-hidden');
    loginView.classList.remove('is-hidden');
    loginError.textContent = message || '';
  }

  function showMain() {
    loginView.classList.add('is-hidden');
    mainView.classList.remove('is-hidden');
    logoutBtn.classList.remove('is-hidden');
  }

  function setMessage(text) {
    opsMessage.textContent = text || '';
  }

  function subscriptionLines(sub) {
    if (!sub) return [];
    var lines = [];
    var state = sub.state;
    if (state === 'active') lines.push('已付费，有效期至 ' + fmt(sub.paidThroughAt));
    if (state === 'trial') lines.push('试用至 ' + fmt(sub.periodEndsAt) + '，剩 ' + sub.daysLeft + ' 天');
    if (state === 'grace') lines.push('已到期，宽限期至 ' + fmt(sub.graceEndsAt) + '，剩 ' + sub.daysLeft + ' 天');
    if (state === 'expired') lines.push('已到期（宽限期已于 ' + fmt(sub.graceEndsAt) + ' 结束）');
    return lines;
  }

  function channelText(channel) {
    if (channel === 'offline') return '线下';
    if (channel === 'native') return '微信扫码';
    return '微信';
  }

  function renderOrders(container, storeId) {
    var orders = ordersByStore[storeId];
    container.textContent = '';
    if (!orders) {
      container.appendChild(el('div', 'ops-order ops-order__note', '正在加载收款记录…'));
      return;
    }
    if (!orders.length) {
      container.appendChild(el('div', 'ops-order ops-order__note', '暂无收款记录'));
      return;
    }
    orders.forEach(function (order) {
      var row = el('div', 'ops-order');
      var left = el('span', '', fmt(order.paidAt || order.createdAt) + ' · ' + (order.planName || order.plan) + ' · ' + (order.amount / 100) + ' 元 · ' + channelText(order.channel));
      var right = el('span', 'ops-order__note', order.note || (order.channel === 'offline' ? order.operatorName : '微信支付'));
      row.appendChild(left);
      row.appendChild(right);
      container.appendChild(row);
    });
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', 'readonly');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(area);
        if (ok) resolve();
        else reject(new Error('copy failed'));
      } catch (error) {
        reject(error);
      }
    });
  }

  function loadOrders(storeId, container) {
    container.classList.remove('is-hidden');
    renderOrders(container, storeId);
    api('/stores/' + encodeURIComponent(storeId) + '/orders').then(function (data) {
      ordersByStore[storeId] = data.orders || [];
      renderOrders(container, storeId);
    }).catch(function (error) {
      container.textContent = '';
      container.appendChild(el('div', 'ops-order ops-order__note', error.message || '收款记录加载失败'));
    });
  }

  function getOperator() {
    var value = String(operatorInput.value || '').trim();
    if (value) {
      try { localStorage.setItem(OPERATOR_KEY, value); } catch (error) { /* 忽略存储异常 */ }
    }
    return value;
  }

  function grant(store, plan, noteInput, button) {
    var operator = getOperator();
    if (!operator) {
      setMessage('请先填写经办人');
      operatorInput.focus();
      return;
    }
    var label = PLAN_LABELS[plan] || plan;
    var storeName = store.name || '未命名门店';
    if (!window.confirm('确认已收到「' + storeName + '」的款项：' + label + '（经办人：' + operator + '）并开通？')) return;
    var note = String(noteInput.value || '').trim();
    button.disabled = true;
    api('/stores/' + encodeURIComponent(store.id) + '/grant', {
      method: 'POST',
      body: { plan: plan, note: note, operator: operator }
    })
      .then(function (data) {
        var sub = data.subscription;
        var target = stores.find(function (item) { return item.id === store.id; });
        if (target && sub) target.subscription = sub;
        delete ordersByStore[store.id];
        noteInput.value = '';
        setMessage('已开通：' + storeName + ' · ' + label + '，有效期至 ' + fmt(sub && sub.paidThroughAt));
        renderStores();
      })
      .catch(function (error) {
        setMessage(error.message || '开通失败');
        button.disabled = false;
      });
  }

  function renderStores() {
    storeList.textContent = '';
    if (!stores.length) {
      storeList.appendChild(el('div', 'ops-empty', '没有匹配的门店'));
      return;
    }
    stores.forEach(function (store) {
      var sub = store.subscription || {};
      var card = el('article', 'ops-store');
      var top = el('div', 'ops-store__top');
      var main = el('div', '');
      main.appendChild(el('div', 'ops-store__name', store.name || '未命名门店'));
      main.appendChild(el('div', 'ops-store__meta', (store.phone || '无电话') + ' · ' + store.id));
      main.appendChild(el('div', 'ops-store__meta', '注册于 ' + fmt(store.createdAt)));
      top.appendChild(main);
      top.appendChild(el('span', 'ops-badge ops-badge--' + sub.state, STATE_LABELS[sub.state] || sub.state));
      card.appendChild(top);

      subscriptionLines(sub).forEach(function (line) {
        card.appendChild(el('div', 'ops-store__line', line));
      });

      var noteInput = el('input', 'ops-input ops-note');
      noteInput.type = 'text';
      noteInput.maxLength = 100;
      noteInput.placeholder = '收款备注（选填，如转账尾号 / 对公）';
      card.appendChild(noteInput);

      var actions = el('div', 'ops-store__actions');
      ['monthly', 'yearly'].forEach(function (plan) {
        var button = el('button', 'ops-btn ops-btn--small ops-btn--primary', '线下收款开通 · ' + PLAN_LABELS[plan]);
        button.type = 'button';
        button.addEventListener('click', function () { grant(store, plan, noteInput, button); });
        actions.appendChild(button);
      });
      var orderBtn = el('button', 'ops-btn ops-btn--small', '收款记录');
      orderBtn.type = 'button';
      var ordersBox = el('div', 'ops-orders is-hidden');
      orderBtn.addEventListener('click', function () { loadOrders(store.id, ordersBox); });
      actions.appendChild(orderBtn);
      if (store.payUrl) {
        var linkBtn = el('button', 'ops-btn ops-btn--small', '复制收款链接');
        linkBtn.type = 'button';
        linkBtn.addEventListener('click', function () {
          copyText(store.payUrl).then(function () {
            setMessage('已复制「' + (store.name || store.id) + '」收款链接');
          }).catch(function () {
            window.prompt('复制收款链接发给门店老板：', store.payUrl);
          });
        });
        actions.appendChild(linkBtn);
      }
      card.appendChild(actions);
      card.appendChild(ordersBox);
      storeList.appendChild(card);
    });
  }

  function renderBillingSetting() {
    if (!billingSetting) {
      billingStatus.textContent = '加载失败';
      billingToggle.textContent = '重试';
      billingToggle.disabled = false;
      return;
    }
    var enabled = billingSetting.billingEnabled === true;
    billingStatus.textContent = enabled ? '已开启 · 按套餐收费' : '已关闭 · 全部免费';
    billingToggle.textContent = enabled ? '关闭收费，全部免费' : '开启在线收费';
    billingToggle.className = 'ops-btn ops-btn--small' + (enabled ? '' : ' ops-btn--primary');
    billingToggle.disabled = false;
  }

  function loadBillingSetting() {
    api('/mvp-billing').then(function (data) {
      billingSetting = data;
      renderBillingSetting();
    }).catch(function () {
      billingSetting = null;
      renderBillingSetting();
    });
  }

  function toggleBillingSetting() {
    if (!billingSetting) {
      loadBillingSetting();
      return;
    }
    var next = !billingSetting.billingEnabled;
    var tip = next
      ? '确认开启在线收费？门店生成案例和 AI 可见度将按现有套餐与额度限制执行。'
      : '确认关闭收费？关闭后所有门店的案例文案与 AI 可见度全部免费，不再弹出套餐与支付入口。';
    if (!window.confirm(tip)) return;
    billingToggle.disabled = true;
    api('/mvp-billing', {
      method: 'PUT',
      body: { enabled: next, operator: getOperator() }
    }).then(function (data) {
      billingSetting = data;
      renderBillingSetting();
      setMessage(data.billingEnabled ? '已开启在线收费' : '已关闭收费，全部免费');
    }).catch(function (error) {
      billingToggle.disabled = false;
      setMessage(error.message || '保存失败');
    });
  }

  function loadStores(query) {
    setMessage('加载中…');
    api('/stores' + (query ? '?query=' + encodeURIComponent(query) : '')).then(function (data) {
      stores = data.stores || [];
      setMessage('共 ' + stores.length + ' 家门店');
      renderStores();
    }).catch(function (error) {
      setMessage(error.message || '加载失败');
    });
  }

  function login() {
    var password = passwordInput.value || '';
    if (!password) {
      loginError.textContent = '请输入运营口令';
      return;
    }
    loginBtn.disabled = true;
    loginError.textContent = '';
    api('/login', { method: 'POST', body: { password: password }, noAuth: true }).then(function (data) {
      setToken(data.token);
      passwordInput.value = '';
      showMain();
      loadBillingSetting();
      loadStores('');
    }).catch(function (error) {
      loginError.textContent = error.message || '登录失败';
    }).then(function () {
      loginBtn.disabled = false;
    });
  }

  loginBtn.addEventListener('click', login);
  passwordInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') login();
  });
  logoutBtn.addEventListener('click', function () {
    setToken('');
    showLogin('');
  });
  searchBtn.addEventListener('click', function () { loadStores(searchInput.value.trim()); });
  searchInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') loadStores(searchInput.value.trim());
  });

  try { operatorInput.value = localStorage.getItem(OPERATOR_KEY) || ''; } catch (error) { /* 忽略存储异常 */ }
  operatorInput.addEventListener('change', getOperator);

  if (token()) {
    showMain();
    loadBillingSetting();
    loadStores('');
  } else {
    showLogin('');
  }
  billingToggle.addEventListener('click', toggleBillingSetting);
}());
