(function () {
  var params = new URLSearchParams(window.location.search);
  var storeId = params.get('store') || '';
  var sig = params.get('sig') || '';

  var info = null;
  var selectedPlan = '';
  var pollTimer = null;
  var pollOrderId = '';
  var clearing = false;

  var storeLine = document.getElementById('store-line');
  var errorBox = document.getElementById('error-box');
  var errorText = document.getElementById('error-text');
  var payView = document.getElementById('pay-view');
  var stateBadge = document.getElementById('state-badge');
  var statusDetail = document.getElementById('status-detail');
  var plansPanel = document.getElementById('plans-panel');
  var planList = document.getElementById('plan-list');
  var payBtn = document.getElementById('pay-btn');
  var payError = document.getElementById('pay-error');
  var qrPanel = document.getElementById('qr-panel');
  var qrSummary = document.getElementById('qr-summary');
  var qrImg = document.getElementById('qr-img');
  var qrStatus = document.getElementById('qr-status');
  var qrReset = document.getElementById('qr-reset');
  var successPanel = document.getElementById('success-panel');
  var successText = document.getElementById('success-text');
  var successAgain = document.getElementById('success-again');

  var STATE_LABELS = { trial: '试用中', active: '使用中', grace: '宽限期', expired: '已到期' };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function show(elNode) { elNode.classList.remove('is-hidden'); }
  function hide(elNode) { elNode.classList.add('is-hidden'); }

  function fmt(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }

  function yuan(amount) {
    var value = Number(amount || 0) / 100;
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }

  function showError(message) {
    errorText.textContent = message || '页面加载失败';
    show(errorBox);
    hide(payView);
  }

  function readJson(response) {
    return response.json().catch(function () { return {}; }).then(function (body) {
      if (!response.ok || (body && body.code !== 0)) {
        throw new Error((body && body.message) || '请求失败');
      }
      return body.data;
    });
  }

  function renderStatus(sub) {
    var state = sub && sub.state;
    stateBadge.textContent = STATE_LABELS[state] || state || '—';
    stateBadge.className = 'badge badge--' + (state || 'expired');
    var detail = '';
    if (state === 'active') detail = '已付费，有效期至 ' + fmt(sub.paidThroughAt) + '（剩余 ' + sub.daysLeft + ' 天）';
    else if (state === 'trial') detail = '试用至 ' + fmt(sub.periodEndsAt) + '（剩余 ' + sub.daysLeft + ' 天）';
    else if (state === 'grace') detail = '宽限期至 ' + fmt(sub.graceEndsAt) + '（剩余 ' + sub.daysLeft + ' 天）';
    else if (state === 'expired') detail = '服务已到期，续费后立即恢复 AI 助手与新开单';
    statusDetail.textContent = detail;
  }

  function renderPlans() {
    planList.textContent = '';
    var plans = info.plans || [];
    plans.forEach(function (plan) {
      var card = el('button', 'plan-card' + (plan.key === selectedPlan ? ' is-selected' : ''));
      card.type = 'button';
      var titleRow = el('div', 'plan-title-row');
      titleRow.appendChild(el('span', 'plan-name', plan.name));
      if (plan.key === 'yearly') titleRow.appendChild(el('span', 'plan-tag', '推荐'));
      card.appendChild(titleRow);
      card.appendChild(el('div', 'plan-price', plan.priceText || (yuan(plan.amount) + '元')));
      card.appendChild(el('div', 'plan-period', '有效期 ' + (plan.periodText || (plan.days + '天'))));
      card.addEventListener('click', function () {
        selectedPlan = plan.key;
        payError.textContent = '';
        renderPlans();
      });
      planList.appendChild(card);
    });
    payBtn.disabled = !info.payable;
    if (!info.payable) payError.textContent = '微信收款暂未配置，请联系辙见客服';
  }

  function stopPolling() {
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    pollOrderId = '';
  }

  function showQr(order, code) {
    hide(plansPanel);
    hide(successPanel);
    show(qrPanel);
    qrSummary.textContent = (info.store.name || '门店') + ' · ' + order.planName + ' · ¥' + yuan(order.amount);
    qrImg.src = code.qrDataUrl;
    qrStatus.textContent = '等待支付…';
    startPolling(order.id);
  }

  function startPolling(orderId) {
    stopPolling();
    pollOrderId = orderId;
    pollTimer = window.setInterval(function () { checkOrder(orderId); }, 2500);
    checkOrder(orderId);
  }

  function checkOrder(orderId) {
    if (!orderId || clearing) return;
    var url = '/api/v1/public/subscription/orders/' + encodeURIComponent(orderId)
      + '?store=' + encodeURIComponent(storeId) + '&sig=' + encodeURIComponent(sig);
    fetch(url, { headers: { Accept: 'application/json' } })
      .then(readJson)
      .then(function (data) {
        if (orderId !== pollOrderId) return;
        if (data.order && data.order.status === 'paid') {
          stopPolling();
          renderStatus(data.subscription);
          hide(qrPanel);
          hide(plansPanel);
          show(successPanel);
          successText.textContent = '已为「' + (info.store.name || '门店') + '」开通续期，有效期至 ' + fmt(data.subscription.paidThroughAt);
        } else if (data.order && data.order.status === 'failed') {
          stopPolling();
          qrStatus.textContent = '订单已失效，请重新选择套餐';
        }
      })
      .catch(function () {
        // 轮询失败不打断用户，下一轮继续
      });
  }

  function createOrder() {
    if (!selectedPlan || !info || !info.payable) return;
    clearing = true;
    payBtn.disabled = true;
    payBtn.textContent = '生成收款码…';
    payError.textContent = '';
    fetch('/api/v1/public/subscription/native-orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ store: storeId, sig: sig, plan: selectedPlan })
    })
      .then(readJson)
      .then(function (data) {
        clearing = false;
        payBtn.disabled = false;
        payBtn.textContent = '微信扫码支付';
        showQr(data.order, data);
      })
      .catch(function (error) {
        clearing = false;
        payBtn.disabled = false;
        payBtn.textContent = '微信扫码支付';
        payError.textContent = error.message || '下单失败，请稍后重试';
      });
  }

  function backToPlans() {
    stopPolling();
    hide(qrPanel);
    hide(successPanel);
    show(plansPanel);
    payError.textContent = '';
  }

  payBtn.addEventListener('click', createOrder);
  qrReset.addEventListener('click', backToPlans);
  successAgain.addEventListener('click', backToPlans);

  if (!storeId || !sig) {
    showError('收款链接无效，请从辙见运营人员提供的链接打开');
    return;
  }

  var infoUrl = '/api/v1/public/subscription/info?store=' + encodeURIComponent(storeId)
    + '&sig=' + encodeURIComponent(sig);
  fetch(infoUrl, { headers: { Accept: 'application/json' } })
    .then(readJson)
    .then(function (data) {
      info = data;
      storeLine.textContent = (data.store && data.store.name) ? data.store.name : '门店';
      document.title = ((data.store && data.store.name) || '门店') + ' · 门店套餐 · 辙见';
      renderStatus(data.subscription);
      var plans = data.plans || [];
      selectedPlan = plans.length ? plans[plans.length - 1].key : '';
      renderPlans();
      show(payView);
    })
    .catch(function (error) {
      showError(error.message || '收款链接无效');
    });
}());
