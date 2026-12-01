import { riderRows } from './interface-data.js';
const payerLabel={post:'Почта России',landlord:'Арендодатель'};
function esc(value){return String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}
function money(amountK) {
 if (!Number.isSafeInteger(amountK)) return 'Не определено';
 const magnitude=Math.abs(amountK);
 return (amountK<0?'−':'')+Math.floor(magnitude/100).toLocaleString('ru-RU')+','+String(magnitude%100).padStart(2,'0')+' ₽';
}
function field(label,name,value=''){
 const wrap=document.createElement('label');wrap.textContent=label;
 const input=document.createElement('input');input.name=name;input.value=value;input.required=true;wrap.append(input);return wrap;
}
function safeTable(headers,rows){
 const wrap=document.createElement('div');wrap.className='tablewrap';const table=document.createElement('table');wrap.append(table);const head=table.createTHead().insertRow();
 for(const value of headers){const e=document.createElement('th');e.scope='col';e.textContent=value;head.append(e);}
 const body=table.createTBody();for(const row of rows){const tr=body.insertRow();for(const value of row)tr.insertCell().textContent=String(value??'—');}
 return wrap;
}

// The receipt key survives a dropped response and a reload, and is bound to the financial instruction.
export async function pendingFinanceCommand(api, path, payload, version = 0, store = sessionStorage) {
 const wire = JSON.stringify([path, payload]);
 const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(wire)));
 const digest = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
 const operationId = 'finance-' + digest;
 const slot = 'balance.pending.' + digest;
 const stored = store.getItem(slot);
 const expectedVersion = stored === null ? version : Number(stored);
 store.setItem(slot, String(expectedVersion));
 const receipt = await api(path, {method:'POST', body:{operationId, expectedVersion, ...payload}});
 store.removeItem(slot);
 return receipt;
}

export function financialControls({main,session,api,mutate,showError}){
 const has=permission=>session.capabilities?.some(g=>g.capability===permission);
 const summary=main.querySelector('.settlement-card'),result=main.querySelector('#cohortResults');
 if(summary){
  const button=summary.querySelector('#compareAccounts');
  if(!has('finance.packet.read'))summary.hidden=true;
  button.onclick=async()=>{try{
   const packet=await api('/settlement-groups/F2-SHARED');
   const lines=packet.rows.map(r=>[r.kind==='shared_cost'?'Общая проверка':r.accountId,payerLabel[r.payer],money(r.billedShareK),money(r.replayedShareK),money(r.claimK),money(r.settledK),money(r.costK),money(r.netK)]);
   const meta=document.createElement('p');meta.textContent='Лицевых счетов '+packet.totals.accountCount+' · общая проверка '+money(packet.totals.sharedCostK)+' · чистый результат группы '+money(packet.totals.netK);
   const visibleRefs=document.createElement('p');visibleRefs.className='hint';visibleRefs.textContent='Ключевые основания видны сразу: '+packet.rows.slice(0,4).map(r=>r.id+' ← '+String(r.evidence).split('|').slice(0,2).join(' / ')).join(' · ');
   const proof=document.createElement('details');const label=document.createElement('summary');label.textContent='Все основания и первичные записи';proof.append(label,safeTable(['Строка','Документы и проводки'],packet.rows.map(r=>[r.id,r.evidence])));
   result.replaceChildren(meta,visibleRefs,safeTable(['Счёт','Плательщик','Начислено','Пересчёт','Разница','Проведено','Затраты по счёту','После затрат'],lines),proof);
   const rider=riderRows(packet);
   if(rider){
    const section=document.createElement('section');section.className='space-before';
    const title=document.createElement('h3');title.textContent='Условия взыскания · два учебных случая C01';
    const counts=document.createElement('p');counts.textContent='проверено '+rider.reviewedCount+' · право подтверждено '+rider.collectibleCount;
    const totals=document.createElement('p');totals.textContent='Доступно к взысканию '+money(rider.grossK)+' · на проверенный счёт '+money(rider.averagePerReviewedK)+' · на счёт с подтверждённым правом '+money(rider.averagePerCollectibleK);
    const source=document.createElement('p');source.textContent='Источник '+rider.sourceId+' · учебное сравнение условий. В итогах пакета эти суммы не учитываются.';
    section.append(title,counts,safeTable(['Условие','Видимая разница','Доступно к взысканию'],rider.cases.map(r=>[r.label,money(r.apparentK),money(r.collectibleK)])),totals,source);
    result.append(section);
   }
   if(has('finance.packet.export'))for(const f of ['csv','xlsx']){
     const link=document.createElement('button');link.type='button';link.className='btn';link.textContent='Скачать '+(f==='xlsx'?'Excel':'CSV');link.dataset.packetExport=f;
     link.onclick=async()=>{try{const receipt=await mutate('/reports',{kind:'settlement_group',format:f,targetId:packet.group,context:{}});const a=document.createElement('a');a.href='/api/reports/'+encodeURIComponent(receipt.result.reportId)+'/download';a.download='Баланс-сверка.'+f;a.click();}catch(e){showError(e);}};result.append(link);
   }
  }catch(e){showError(e);}};
 }
 const shortcut=main.querySelector('#postF1')?.closest('section');
 if(shortcut&&!has('finance.post'))shortcut.hidden=true;
 const steps=[['finance.propose','Подготовить корректировку','Создать проект'],['finance.approve','Проверить основание','Согласовать'],['finance.post','Провести по документу','Провести корректировку']];
 const step=steps.find(x=>has(x[0]));if(!step)return;
 const card=document.createElement('section');card.className='card ledger-workflow';
 const title=document.createElement('h2');title.textContent=step[1];const desc=document.createElement('p');
 desc.textContent=step[0]==='finance.propose'?'Введите сумму и основание. Согласование выполняет другой сотрудник.':step[0]==='finance.approve'?'Откройте проект по номеру. Сверьте сумму, плательщика и документ до согласования.':'Откройте согласованный проект и подтвердите строку подписанного документа.';
 const form=document.createElement('form');form.className='finance-fields';const out=document.createElement('div');out.setAttribute('role','status');out.id='financeWorkflowResult';
 card.append(title,desc,form,out);main.querySelector('.contextbar')?.after(card);
 const prop=step[0]==='finance.propose',approve=step[0]==='finance.approve';
 if(prop){
  form.append(field('Строка исходного счёта','line','il-P1-energy'));const caseId=field('Связанное дело, если применимо','caseId');caseId.firstElementChild.required=false;form.append(caseId);const payer=document.createElement('label');payer.textContent='Плательщик';const sel=document.createElement('select');sel.name='payer';for(const [v,text] of Object.entries(payerLabel))sel.add(new Option(text,v));payer.append(sel);form.append(payer);
  const amount=field('Сумма корректировки, коп.','amount','-1050');amount.firstElementChild.type='number';amount.firstElementChild.step='1';form.append(amount);
  const orig=field('Сторнируемая проводка, если применимо','original','en-p1-credit');orig.firstElementChild.required=false;form.append(orig,field('Основание решения','reason','Сверка подписанного документа'),field('Документ-основание','evidence','ev-p1-debit'));
 }else{
  const requested=new URLSearchParams(location.search).get('adjustment');const prior=requested||sessionStorage.getItem('balance.lastProposal')||'p1-rev-01';form.append(field('Номер проекта','adjustment',prior));
  form.append(field('Документ-основание','evidence','ev-p1-debit'));if(!approve)form.append(field('Строка документа','lineKey','1'));
  const inspect=document.createElement('button');inspect.className='btn';inspect.type='button';inspect.textContent='Открыть проект';form.append(inspect);
  if(approve){
   const reason=field('Причина спора или возврата','disputeReason');reason.firstElementChild.required=false;
   form.append(reason);
   for (const [action,label] of [['dispute','Зафиксировать спор'],['resume','Вернуть на согласование']]){
    const actionButton=document.createElement('button');actionButton.type='button';actionButton.className='btn';actionButton.textContent=label;
    actionButton.onclick=async()=>{
     actionButton.disabled=true;
     try{
      const note=reason.firstElementChild.value.trim();
      if(!note)throw new Error('Укажите причину.');
      const base='/adjustments/'+encodeURIComponent(form.elements.adjustment.value);
      const current=await api(base);
      const ev=form.elements.evidence.value.trim();
      const receipt=await mutate(base+'/action',{action,reason:note,evidenceIds:ev?[ev]:[]},current.version);
      out.textContent=label+' · '+receipt.entityId+' · версия '+receipt.version+' · '+receipt.eventIds.join(', ');
     }catch(error){showError(error);}finally{actionButton.disabled=false;}
    };
    form.append(actionButton);
   }
  }
  inspect.onclick=async()=>{try{const a=await api('/adjustments/'+encodeURIComponent(form.elements.adjustment.value));const stateRu={approved:'согласован',proposed:'требует согласования',posted:'проведён',disputed:'спор'}[a.state]??a.state;const next=a.state==='proposed'?'согласующий':a.state==='approved'?'сотрудник проведения':a.state==='posted'?'история завершена':'согласующий';const link='/finance?'+new URLSearchParams({adjustment:a.id});out.innerHTML='Проект <code>'+esc(a.id)+'</code> · сумма '+money(a.amount_k??a.amountK)+' · '+esc(payerLabel[a.payer]??a.payer)+' · версия '+esc(a.version)+' · <b>'+esc(stateRu)+'</b><br>Следующий участник: '+esc(next)+' · <a href="'+link+'" data-nav>постоянная ссылка</a> <button type="button" class="btn small" data-copy="'+location.origin+link+'">Копировать ссылку</button>';}catch(e){showError(e);}};
 }
 const send=document.createElement('button');send.className='btn primary';send.textContent=step[2];form.append(send);
 form.onsubmit=async e=>{e.preventDefault();send.disabled=true;try{
  const v=Object.fromEntries(new FormData(form));let receipt;
  if(prop){
   receipt=await pendingFinanceCommand(api,'/adjustments',{invoiceLineId:v.line,payer:v.payer,amountK:Number(v.amount),reversesEntryId:v.original||null,evidenceIds:[v.evidence],reason:v.reason,caseId:v.caseId||null});
   sessionStorage.setItem('balance.lastProposal',receipt.entityId);const link='/finance?'+new URLSearchParams({adjustment:receipt.entityId});out.innerHTML='Проект <code>'+esc(receipt.entityId)+'</code> готов к независимому согласованию. Следующий участник: согласующий. <a href="'+link+'" data-nav>Открыть ссылку проекта</a> <button type="button" class="btn small" data-copy="'+location.origin+link+'">Копировать ссылку</button>';
  }else{
   const endpoint='/adjustments/'+encodeURIComponent(v.adjustment),a=await api(endpoint);
   if(approve)receipt=await pendingFinanceCommand(api,endpoint+'/approve',{evidenceIds:[v.evidence],reason:'Основание и плательщик сверены'},a.version);
   else receipt=await pendingFinanceCommand(api,endpoint+'/post',{approvalId:a.approval?.id,settlementEvidenceId:v.evidence,documentLineKey:v.lineKey},a.version);
   const handoff='/finance?'+new URLSearchParams({adjustment:v.adjustment});
   out.innerHTML=approve
     ?'Согласование записано · проект <code>'+esc(receipt.entityId)+'</code>. Следующий участник: сотрудник проведения. <a href="'+handoff+'" data-nav>Постоянная ссылка</a> <button type="button" class="btn small" data-copy="'+location.origin+handoff+'">Копировать ссылку</button>'
     :'<b>Проведено.</b> Проводка <code>'+esc(receipt.result.entryId)+'</code> · '+money(receipt.result.amountK)+'. История завершена; повторный вызов с тем же operationId вернёт исходную квитанцию. <a href="'+handoff+'" data-nav>Постоянная ссылка</a> <button type="button" class="btn small" data-copy="'+location.origin+handoff+'">Копировать ссылку</button>';
  }
 }catch(err){showError(err);}finally{send.disabled=false;}};
}

if(typeof window!=='undefined'&&!window.__balanceCopyBound){window.__balanceCopyBound=true;document.addEventListener('click',async ev=>{const b=ev.target.closest('[data-copy]');if(!b)return;try{await navigator.clipboard.writeText(b.dataset.copy);b.textContent='Ссылка скопирована';}catch{const x=document.createElement('textarea');x.value=b.dataset.copy;document.body.append(x);x.select();document.execCommand('copy');x.remove();b.textContent='Ссылка скопирована';}})}
