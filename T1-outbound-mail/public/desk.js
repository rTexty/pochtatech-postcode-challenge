const one = id => document.getElementById(id);
const names={accepted:'Приём',redirected:'Досылка',returned:'Возврат',due:'К выемке',certified:'Маршрут подтверждён',placed:'Размещено',held:'Удержано',unknown:'Требуется проверка',duplicate:'Уже учтено',stage_offer:'Временная укладка',storage:'Хранение',label:'Адресный ярлык',form23a:'Накладная ф. 23а',open:'Открыта',closed:'Закрыта',current:'Действует',superseded:'Заменён',bin:'Ёмкость',item:'Отправление',active:'Действует',staged:'На временной полке',dispatch:'К отправке',released:'Передано','closed-in-bin':'Закрыто в ёмкости','excluded-held':'Оставлено по манифесту','not-released':'Не передано','certified-pending':'Подтверждено, ждёт укладки','instruction-pending':'Есть открытое поручение',registered:'Зарегистрировано','scan-or-verify':'Сканируйте или проверьте','resolve-hold':'Разрешите удержание по указанным доказательствам','confirm-or-investigate-placement':'Подтвердите укладку или зафиксируйте расхождение','close-bin-after-inventory':'Выполните независимый пересчёт и закройте ёмкость','verify-documents':'Проверьте ярлык и ф. 23а','archive-or-certificate':'Откройте архив или паспорт приёмки','retain-with-owner':'Оставьте у ответственного по манифесту','resolve-staging':'Завершите временную укладку','verify-custody':'Проверьте фактическое местонахождение','wait-or-review-storage':'Проверьте срок хранения','verify-and-enter-roster':'Проверьте факты и реестр','superseded-by-successor':'Действует новая нога; операции по этой не выполняйте','custody-reconciliation':'Требуется сверка физического места','remove-and-reassess':'Изымите из прежней ёмкости и повторно оцените новую ногу','removal-pending':'Поручение на изъятие выдано','confirm-removal':'Подтвердите изъятие из указанной прежней ёмкости','move-pending':'Поручение на перемещение выдано','confirm-move':'Подтвердите перемещение по указанным токенам','resolve-pending-physical-action':'Завершите или расследуйте открытое физическое действие',
 INDEX_MISSING:'Нет подтверждённого индекса',SOURCE_STALE:'Источник устарел',NO_MATCH:'Нет строки плана',AMBIGUOUS_PAIR:'Несколько направлений',NO_CAPACITY:'Ёмкость заполнена',NO_FIT:'Габариты не подходят',CONFLICT:'Сведения расходятся',UNKNOWN_ID:'Идентификатор не найден'};
export const ru = value => names[value] ?? value ?? '—';

export function setupDesk() {
 const app=one('app');
 const intake=one('intakeTitle').closest('section');intake.id='verification';
 const nav=app.querySelector('nav');
 const link=document.createElement('a');link.href='#verification';link.textContent='Сверка данных';nav.insertBefore(link,nav.children[2]);
 const brand=document.querySelector('.brand');
 const label=document.createElement('span');label.className='postal-bars';label.setAttribute('aria-hidden','true');brand.prepend(label);
 const helper=document.createElement('div');helper.id='deskAssist';helper.className='desk-assist';
 helper.innerHTML='<div class="training-input"><span id="sampleDescription">Учебный ШПИ</span><button id="sampleItem" class="sample-code" type="button" aria-describedby="sampleDescription"></button></div><span class="kbd-hint"><kbd>F2</kbd> К сканеру</span>';
 one('scanForm').after(helper);
 one('sampleItem').onclick=()=>{const el=one('scanInput');el.value=one('sampleItem').textContent;el.focus();};
 const rail=app.querySelector('.recent-rail');
 const bins=document.createElement('div');bins.id='binRail';rail.prepend(bins);
 const group=document.createElement('div');group.className='desk-stats';group.id='deskStats';one('scan').before(group);
 const progress=document.createElement('div');progress.id='shiftProgress';progress.className='shift-progress';one('scan').after(progress);
 function section(){
  const name=decodeURIComponent(location.hash.slice(1))||'scan';
  const displayed=[...app.querySelectorAll(':scope > section')].some(x=>x.id===name)?name:'scan';
  for(const panel of app.querySelectorAll(':scope > section'))panel.hidden=panel.id!==displayed;
  for(const a of nav.querySelectorAll('a')){const selected=a.hash==='#'+displayed;if(selected)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');}
  group.hidden=displayed!=='scan';progress.hidden=displayed!=='scan';
  if(!app.hidden)window.scrollTo({top:0,behavior:'instant'});
 }
 window.addEventListener('hashchange',section);section();
}
export function syncDesk(s, session){
 if(!s)return;
 const c=s.counts;
 const showValues=(el,items)=>{el.replaceChildren(...items.map(([label,value])=>{const block=document.createElement('div');const name=document.createElement('span');name.textContent=label;const large=document.createElement('strong');large.textContent=value;block.append(name,large);return block;}));};
 showValues(one('deskStats'),[['К выемке',c.due],['Уложено',c.placementConfirmations],['На сверке',s.holds.filter(x=>x.status==='open').length]]);
 const rail=one('binRail');rail.replaceChildren();const title=document.createElement('h3');title.textContent='На рабочем месте';rail.append(title);
 for(const bin of s.bins.filter(b=>b.purpose==='dispatch').slice(0,4)){
  const row=document.createElement('a');row.href='#bins';row.className='bin-card';
  const id=document.createElement('b');id.textContent=bin.token.replace(/^BIN-/,'');const lab=document.createElement('span');lab.textContent=bin.location;row.append(id,lab);rail.append(row);
 }
 const order=s.demoOrder || s.due.map(x=>x.identifier);
 one('sampleItem').textContent=order[Math.min(c.firstScans,order.length-1)]||'';
 one('sampleItem').hidden=!order.length;
 const p=one('shiftProgress');p.replaceChildren();
 const cap=document.createElement('strong');cap.textContent='Комплектация смены';const amount=document.createElement('span');amount.textContent=c.placementConfirmations+' из '+c.due;
 const bar=document.createElement('progress');bar.value=c.placementConfirmations;bar.max=c.due||1;bar.setAttribute('aria-label','Комплектация');
 p.append(cap,amount,bar);
 one('datasetLabel').textContent=s.stream.datasetLabel+' · '+(s.stream.scenarioId==='rehearsal'?'учебная приёмка':'основная смена');
 const f=one('handoffForm');if(session?.role==='C')f.elements.registeredName.value=session.displayName;
}
