const article = document.getElementById('article');
function renderSection(section) {
  if (section.key === 'faq') {
    const faqs = [];
    const blocks = String(section.body || '').split(/\n{2,}/);
    for (const block of blocks) {
      const match = block.trim().match(/^问[:：]\s*([\s\S]*?)\n答[:：]\s*([\s\S]*)$/);
      if (match) faqs.push(match);
    }
    return `<section class="section"><h2>${window.escapeHtml(section.title)}</h2>${faqs.length
      ? faqs.map((match) => `<div class="faq-item"><div class="faq-q">问：${window.escapeHtml(match[1])}</div><div class="faq-a">答：${window.escapeHtml(match[2])}</div></div>`).join('')
      : `<div>${window.escapeHtml(section.body)}</div>`}</section>`;
  }
  return `<section class="section"><h2>${window.escapeHtml(section.title)}</h2><div>${window.escapeHtml(section.body)}</div></section>`;
}
(async () => {
  const id = new URLSearchParams(location.search).get('id')
    || decodeURIComponent(location.pathname.match(/([^/]+)\.html$/)?.[1] || '');
  try {
    const item = await window.caseApi(`/cases/${encodeURIComponent(id)}`);
    document.title = `${item.title} · 预发案例`;
    const amount = item.amountSummary || {};
    article.innerHTML = `
      <h1>${window.escapeHtml(item.title)}</h1>
      <p class="muted">${window.escapeHtml(item.vehicle)} · ${window.escapeHtml(item.store && item.store.name)} · ${window.escapeHtml(item.publishedAt)}</p>
      <p class="notice">预发验收案例，禁止转载或作为真实报价依据。本单费用 ${(Number(amount.totalCents || 0) / 100).toFixed(2)} 元，不代表同类故障通用价格。</p>
      <div class="case-images">${(item.images || []).map((image) => `<img src="${window.escapeHtml(image.publicUrl)}" alt="已脱敏的维修公开图片" loading="lazy">`).join('')}</div>
      <section class="section"><h2>故障描述</h2><div>${window.escapeHtml(item.symptom)}</div></section>
      <section class="section"><h2>处理方式</h2><div>${window.escapeHtml(item.solution)}</div></section>
      ${(item.sections || []).map(renderSection).join('')}
      <p class="muted">页面数据来自 M0 公开接口，每次访问实时校验发布状态；撤回后不可继续访问。</p>`;
  } catch (error) {
    article.innerHTML = `<div class="error"><h1>案例不可见</h1><p>${window.escapeHtml(error.message)}</p><p><a href="./case/">返回案例库</a></p></div>`;
    if (error.status === 404) {
      const meta = document.createElement('meta');
      meta.name = 'robots'; meta.content = 'noindex,nofollow,noarchive';
      document.head.appendChild(meta);
    }
  }
})();
