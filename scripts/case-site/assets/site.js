const statusEl = document.getElementById('status');
const listEl = document.getElementById('cases');
(async () => {
  try {
    const data = await window.caseApi('/cases');
    const items = data.items || data.cases || data || [];
    if (!items.length) { statusEl.textContent = '暂无已发布的预发案例。'; return; }
    statusEl.textContent = `共 ${items.length} 条，仅显示当前已发布版本。`;
    listEl.innerHTML = items.map((item) => {
      const amount = item.amountSummary || {};
      return `<a class="case-card" href="./${encodeURIComponent(item.id)}.html">
        <h2>${window.escapeHtml(item.title)}</h2>
        <p>${window.escapeHtml(item.vehicle)} · ${window.escapeHtml(item.store && item.store.name)}</p>
        <p class="case-meta">费用口径：${(Number(amount.totalCents || 0) / 100).toFixed(2)} 元 · 发布日期 ${window.escapeHtml(item.publishedAt)}</p>
      </a>`;
    }).join('');
  } catch (error) {
    statusEl.className = 'error';
    statusEl.textContent = error.message;
  }
})();
