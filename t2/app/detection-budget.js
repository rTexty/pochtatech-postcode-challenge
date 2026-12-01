export function detectableChange(cvPercent,baselineMonths,followupMonths){
 if(!Number.isFinite(cvPercent)||cvPercent<=0||![baselineMonths,followupMonths].every(n=>Number.isSafeInteger(n)&&n>0))throw new RangeError('Введите положительную вариативность и целое число независимых периодов');
 // Equal-variance independent period means, two-sided 5% test and 80% power.
 return (1.96+0.8416)*cvPercent*Math.sqrt(1/baselineMonths+1/followupMonths);
}
export function detectionPlanner(main){
 const panel=document.createElement('section');panel.className='card detection-plan';
 panel.innerHTML='<h2>Какой эффект можно обнаружить?</h2><p>Планирование проверки расхода. Предполагаются независимые месяцы и сопоставимые погода, часы работы и нагрузка.</p><form class="finance-fields"><label>Вариативность расхода, %<input name="cv" type="number" step="0.1" min="0.1" value="8" required></label><label>Месяцев до работ<input name="before" type="number" min="1" value="12" required></label><label>Месяцев после работ<input name="after" type="number" min="1" value="12" required></label><button class="btn">Пересчитать</button></form><p role="status"></p><small>Приближение для двух средних. Двусторонний уровень значимости 5%, мощность 80%. Короткий ряд, сезонность и корреляция ухудшают чувствительность.</small>';
 const form=panel.querySelector('form'),out=panel.querySelector('[role=status]');
 const update=()=>{try{const change=detectableChange(Number(form.cv.value),Number(form.before.value),Number(form.after.value));out.textContent='Минимальный обнаружимый эффект при этих условиях — около '+change.toLocaleString('ru-RU',{maximumFractionDigits:1})+'%. Фактическая экономия требует отдельной проверки.';}catch(e){out.textContent=e.message;}};
 form.onsubmit=e=>{e.preventDefault();update();};update();main.append(panel);
}