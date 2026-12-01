const bucketNames = {
  physical: 'Изменение расходов, связанное с объёмом',
  price: 'Изменение цены',
  reading_error: 'Исправление показания',
  other_payer: 'Доля другого плательщика',
  unresolved: 'Требует подтверждения'
};

function rubles(kopecks) {
  const absolute = Math.abs(kopecks);
  const whole = Math.floor(absolute / 100).toLocaleString('ru-RU');
  return (kopecks < 0 ? '−' : '') + whole + ',' + String(absolute % 100).padStart(2,'0') + ' ₽';
}

export function addAccountingFacts(container, facts) {
  if (!container || !Number.isSafeInteger(facts.deltaK) || !Array.isArray(facts.buckets)) return;
  const block = document.createElement('section');
  const title = document.createElement('strong');
  title.textContent = 'Изменение начислений за период — ' + rubles(facts.deltaK);
  block.append(title);
  const list = document.createElement('ul');
  for (const bucket of facts.buckets) {
    if (!bucketNames[bucket.key] || !Number.isSafeInteger(bucket.amountK) || bucket.amountK === 0) continue;
    const row = document.createElement('li');
    row.textContent = bucketNames[bucket.key] + ' — ' + rubles(bucket.amountK);
    list.append(row);
  }
  if (list.children.length) block.append(list);
  const uncertain = facts.buckets.some(row => row.key==='unresolved' && Number.isSafeInteger(row.amountK) && row.amountK !== 0);
  if (uncertain && facts.candidates?.length) {
    const heading = document.createElement('p');
    heading.textContent = 'Возможные объяснения. Для выбора требуется дополнительная проверка.';
    block.append(heading);
    const alternatives = document.createElement('ul');
    for (const candidate of facts.candidates) {
      const ids = (candidate.sourceRefs || []).map(source => source.id).filter(Boolean);
      const row = document.createElement('li');
      row.textContent = candidate.label + (ids.length ? ' · ' + ids.join(', ') : '');
      alternatives.append(row);
    }
    block.append(alternatives);
  }
  container.append(block);
}
