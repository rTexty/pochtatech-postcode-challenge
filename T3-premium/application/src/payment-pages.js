function esc(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch]));
}

function shell(title, body, scriptSrc) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><link rel="stylesheet" href="/offline-checkout.css"></head><body><main>${body}</main><script src="${esc(scriptSrc)}" defer></script></body></html>`;
}

export function offlineCheckoutPage(payment) {
  const done = ['succeeded', 'failed', 'canceled', 'refunded'].includes(payment.status);
  const returnUrl = payment.returnUrl || '/billing/return';
  const body = `<section class="card" data-payment-id="${esc(payment.id)}" data-return-url="${esc(returnUrl)}"><span class="badge">Явная офлайн-симуляция — не банк и не настоящие деньги</span>
<h1>Учебная страница подтверждения оплаты</h1>
<p>Эта локальная страница заменяет hosted checkout только для демонстрационного offline-адаптера. Она не активирует права сама: сервер активирует их только после явного серверного результата симуляции.</p>
<dl><dt>Сумма</dt><dd id="amount">${(payment.amountKop / 100).toFixed(2)} ₽</dd><dt>Назначение</dt><dd>${esc(payment.description)}</dd><dt>Платёж</dt><dd class="mono">${esc(payment.id)}</dd><dt>Статус сервера</dt><dd><span id="status" class="badge">${esc(payment.status)}</span></dd></dl>
<div class="actions">${done ? '<a class="button" href="/billing/return">Открыть страницу возврата</a>' : '<button id="success">Подтвердить учебный успех</button><button id="failure" class="secondary">Зафиксировать учебный отказ</button>'}<a class="button secondary" href="${esc(returnUrl)}">Вернуться без подтверждения</a></div>
<div id="message" class="note">Возврат на сайт без подтверждения не создаёт прав и не считается оплатой.</div><div id="error" class="error" role="alert"></div></section>`;
  return shell('Учебное подтверждение оплаты', body, '/offline-checkout.js');
}

export function billingReturnPage() {
  const body = `<section class="card"><span class="badge">Возврат после платёжной страницы</span><h1>Проверка результата на сервере</h1><p>Сам факт возврата ничего не активирует. Ниже показано только состояние, уже записанное сервером после проверки или явной offline-симуляции.</p><div id="content"><p>Загружаем серверный журнал…</p></div><div class="actions"><button id="refresh">Обновить серверный статус</button><a class="button secondary" href="/ecosystem/index.html#/checkout">Вернуться в интерфейс</a></div><div id="error" class="error" role="alert"></div><p class="note">Если статус остаётся pending, права ещё не активированы. Для YooKassa требуется серверная сверка; для offline-симуляции нужен явный учебный исход на странице подтверждения.</p></section>`;
  return shell('Возврат после оплаты', body, '/billing-return.js');
}
