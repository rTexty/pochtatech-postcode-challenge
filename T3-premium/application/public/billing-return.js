(async () => {
  const content = document.getElementById('content');
  const err = document.getElementById('error');
  const esc = (value) => String(value ?? '').replace(/[&<>'"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch]));
  const money = (k) => `${(Number(k || 0) / 100).toFixed(2)} ₽`;
  function cls(p) {
    if (p.verifiedAt) return ['ok', 'подтверждено сервером'];
    if (p.provider === 'offline' || p.offlineSimulation) return ['', 'offline-симуляция, ожидает исход'];
    return ['', 'sandbox/провайдер: не подтверждено'];
  }
  async function load() {
    err.textContent = '';
    try {
      const r = await fetch('/api/v2/billing/payments', { credentials: 'same-origin' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error?.message || 'Нужно войти в учебный кабинет');
      const rows = (j.data.rows || []).slice(0, 5);
      content.innerHTML = rows.length ? rows.map((p) => {
        const c = cls(p);
        return `<hr><p><span class="badge ${c[0]}">${c[1]}</span></p><dl><dt>Платёж</dt><dd class="mono">${esc(p.paymentId)}</dd><dt>Статус</dt><dd>${esc(p.status)}</dd><dt>Сумма</dt><dd>${money(p.amountKop)}</dd><dt>Проверен</dt><dd>${esc(p.verifiedAt || 'нет')}</dd><dt>Активирован</dt><dd>${esc(p.activatedAt || 'нет')}</dd></dl>`;
      }).join('') : '<p>Платёжных намерений пока нет.</p>';
    } catch (e) {
      content.innerHTML = '';
      err.textContent = e.message;
    }
  }
  document.getElementById('refresh').addEventListener('click', load);
  await load();
})();
