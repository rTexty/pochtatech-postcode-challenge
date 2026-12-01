(async () => {
  const root = document.querySelector('[data-payment-id]');
  if (!root) return;
  const paymentId = root.dataset.paymentId;
  const returnUrl = root.dataset.returnUrl || '/billing/return';
  const msg = document.getElementById('message');
  const err = document.getElementById('error');
  async function session() {
    const r = await fetch('/api/session', { credentials: 'same-origin' });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error?.message || 'session failed');
    return j.data;
  }
  async function post(outcome) {
    err.textContent = '';
    for (const b of document.querySelectorAll('button')) b.disabled = true;
    try {
      const s = await session();
      const key = `offline-page-${paymentId}-${outcome}`;
      const r = await fetch(`/api/v2/billing/payments/${encodeURIComponent(paymentId)}/simulate`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': s.csrfToken, 'idempotency-key': key },
        body: JSON.stringify({ outcome })
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error?.message || 'simulation failed');
      const payment = j.data.payment || j.data;
      document.getElementById('status').textContent = payment.status;
      msg.textContent = outcome === 'succeeded'
        ? 'Сервер проверил и зафиксировал учебный успех. Теперь можно перейти на страницу возврата.'
        : 'Сервер зафиксировал неуспешный исход. Права не активированы.';
      const cont = document.createElement('a');
      cont.className = 'button';
      cont.href = returnUrl;
      cont.textContent = 'Перейти на страницу возврата';
      document.querySelector('.actions').prepend(cont);
      for (const b of document.querySelectorAll('button')) b.remove();
    } catch (e) {
      err.textContent = e.message;
      for (const b of document.querySelectorAll('button')) b.disabled = false;
    }
  }
  document.getElementById('success')?.addEventListener('click', () => post('succeeded'));
  document.getElementById('failure')?.addEventListener('click', () => post('failed'));
})();
