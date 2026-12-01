(function(){
  'use strict';
  var booted=false;
  var recoveryRendered=false;
  var recoverySession=null;
  var initialSession=null;
  var dueReadings=[];
  var reminders=[];
  var demoNow=null;
  function byId(id){return document.getElementById(id);}
  function esc(value){return String(value==null?'':value).replace(/[&<>"']/g,function(ch){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch];});}
  function money(kopecks){
    if(typeof kopecks!=='number'||!isFinite(kopecks))return 'н/д';
    var sign=kopecks<0?'−':'';
    var value=Math.abs(kopecks);
    return sign+Math.floor(value/100).toLocaleString('ru-RU')+','+String(value%100).padStart(2,'0')+' ₽';
  }
  function status(text,failed){var el=byId('boot-status');if(el){el.textContent=text;if(failed)el.classList.add('error');}}
  function diagnostics(text){var el=byId('boot-diagnostics');if(el)el.textContent=text;}
  function form(){return byId('boot-login');}
  function showLoginForm(){var initialBootForm=form();if(initialBootForm)initialBootForm.removeAttribute('hidden');}
  function operationId(prefix){return prefix+'-'+Date.now()+'-'+Math.floor(Math.random()*1000000000);}
  function api(path,options){
    options=options||{};
    var headers=options.headers||{};
    if(options.body!==undefined)headers['content-type']='application/json';
    if(recoverySession&&recoverySession.csrfToken)headers['x-csrf-token']=recoverySession.csrfToken;
    return fetch('/api'+path,{method:options.method||'GET',headers:headers,credentials:'same-origin',body:options.body===undefined?undefined:JSON.stringify(options.body)}).then(function(res){
      return res.json().then(function(payload){
        if(!res.ok){
          var message=payload&&payload.error&&payload.error.message?payload.error.message:'HTTP '+res.status;
          throw new Error(message);
        }
        return payload.data;
      });
    });
  }
  function resourceName(resource){return {electricity:'Электричество',water:'Вода',heat:'Тепло',gas:'Газ'}[resource]||resource;}
  function unitName(unit){return {m3:'м³',kWh:'кВт·ч',Gcal:'Гкал'}[unit]||unit;}
  function readingState(state){return {accepted:'принято',held:'удержано',corrected:'исправлено'}[state]||state;}
  function workState(state){return {planned:'запланировано',acknowledged:'получение подтверждено',completed:'выполнено',reviewed:'проверено'}[state]||state;}
  function setRecoveryMessage(text,failed){
    var el=byId('recovery-message');
    if(el){el.textContent=text;el.className=failed?'error':'success';}
  }
  function recoveryErrorMessage(err){
    var message=err&&err.message?err.message:'неизвестная ошибка';
    if(/observedAt: a different live value already exists at this instant/.test(message))return 'На это время уже сохранено другое значение для этого счётчика. Проверьте его в разделе сохранённых показаний и не отправляйте форму повторно; исправление выполняется через замену существующей записи в обычном интерфейсе.';
    return message;
  }
  function readingBody(formEl){
    var row=dueReadings[Number(formEl.elements.meter.value)];
    return {row:row,body:{
      operationId:operationId('recovery-reading'),
      expectedVersion:row.meterVersion,
      register:row.register,
      observedAt:demoNow,
      value:formEl.elements.value.value,
      unit:row.unit,
      source:'manual',
      evidenceIds:[],
      supersedesId:null
    }};
  }
  function renderPreview(target,preview){
    var estimate=preview.costEstimate||{};
    var text=preview.valid?'Расчёт возможен':'Запись будет удержана: '+(preview.holdCode||'проверка не пройдена');
    text+=' · предыдущее значение '+esc(preview.priorValue==null?'н/д':preview.priorValue)+' · разница '+esc(preview.delta==null?'н/д':preview.delta)+' '+esc(preview.unit||'');
    if(estimate.status==='priced')text+=' · расчётная стоимость '+money(preview.projectedCostK)+' · тарифная версия '+esc(estimate.termsId)+'/'+esc(estimate.termsVersion)+' · действует с '+esc(estimate.effectiveFrom);
    else text+=' · цена не определена: '+esc(estimate.reason||'недостаточно данных');
    target.textContent=text;
  }
  function bindRecovery(){
    var readingForm=byId('recovery-reading');
    var out=byId('recovery-reading-out');
    if(readingForm){
      byId('recovery-preview').addEventListener('click',function(){
        var prepared=readingBody(readingForm);
        api('/meters/'+encodeURIComponent(prepared.row.meterId)+'/preview',{method:'POST',body:prepared.body}).then(function(preview){
          renderPreview(out,preview);
        }).catch(function(err){out.textContent='Проверка не выполнена: '+err.message;});
      });
      readingForm.addEventListener('submit',function(ev){
        ev.preventDefault();
        var prepared=readingBody(readingForm);
        var submitButton=readingForm.querySelector('button[type=submit]');
        var previewButton=byId('recovery-preview');
        submitButton.disabled=true;
        if(previewButton)previewButton.disabled=true;
        out.textContent='Запись отправляется…';
        api('/meters/'+encodeURIComponent(prepared.row.meterId)+'/readings',{method:'POST',body:prepared.body}).then(function(receipt){
          var message='Показание записано: '+receipt.result.readingId+' · состояние '+esc(readingState(receipt.result.status))+' · значение '+esc(prepared.body.value)+' '+esc(unitName(prepared.body.unit))+' · расчётная стоимость '+money(receipt.result.projectedCostK)+' · операция '+esc(prepared.body.operationId)+'. Обновите аварийное рабочее место или вернитесь в обычный браузер.';
          return loadRecoveryData(true).then(function(){setRecoveryMessage(message,false);}).catch(function(err){setRecoveryMessage('Показание записано, но обновление списка не выполнено: '+err.message+'. Операция '+prepared.body.operationId,true);});
        }).catch(function(err){
          out.textContent='Запись не выполнена: '+recoveryErrorMessage(err);
          setRecoveryMessage('Запись не выполнена: '+recoveryErrorMessage(err),true);
          submitButton.disabled=false;
          if(previewButton)previewButton.disabled=false;
        });
      });
    }
    var list=byId('recovery-reminders');
    if(list)list.addEventListener('click',function(ev){
      var button=ev.target.closest('[data-ack-index]');
      if(!button)return;
      var item=reminders[Number(button.getAttribute('data-ack-index'))];
      button.disabled=true;
      var ackOperation=operationId('recovery-work');
      api('/work/'+encodeURIComponent(item.workId)+'/action',{method:'POST',body:{operationId:ackOperation,expectedVersion:item.version,action:'acknowledge',reason:'Получено в аварийном режиме',evidenceIds:[]}}).then(function(){
        return loadRecoveryData(true).then(function(){setRecoveryMessage('Получение подтверждено: '+item.workId+' · операция '+ackOperation,false);});
      }).catch(function(err){setRecoveryMessage('Подтверждение не выполнено: '+err.message,true);button.disabled=false;});
    });
  }
  function renderRecoveryData(data){
    dueReadings=data.dueReadings||[];
    reminders=data.reminders||[];
    demoNow=data.now;
    var target=byId('recovery-content');
    if(!target)return;
    var readingHtml;
    if(!dueReadings.length){
      readingHtml='<div class="empty">По этой учебной роли нет доступных счётчиков. Это ограничение доступа, а не отсутствие отделений вне вашей области.</div>';
    }else{
      var options=dueReadings.map(function(row,index){
        return '<option value="'+index+'">'+esc(resourceName(row.resource))+' · '+esc(row.meterId)+' · '+esc(row.facilityId)+' · предыдущее '+esc(row.previousValue==null?'н/д':row.previousValue)+' '+esc(unitName(row.unit))+'</option>';
      }).join('');
      readingHtml='<form id="recovery-reading"><h2>Запись показания</h2><label>Доступный счётчик<select name="meter">'+options+'</select></label><label>Новое показание<input name="value" type="number" step="any" required></label><div class="actions"><button class="btn" type="button" id="recovery-preview">Проверить расчёт</button><button class="btn primary" type="submit">Записать показание</button></div><p class="hint">Момент записи: '+esc(demoNow)+'. Используется серверная версия счётчика и защита от повторной операции.</p><div id="recovery-reading-out" role="status" aria-live="polite" aria-atomic="true"></div></form>';
    }
    var reminderHtml=reminders.length?'<ul>'+reminders.map(function(item,index){
      var canAck=(item.allowedActions||[]).indexOf('acknowledge')!==-1;
      var assignment=item.mine?'назначено вам':(item.assigneeId?'назначено '+item.assigneeId:'исполнитель не назначен');
      var action=canAck?' <button class="btn small" type="button" data-ack-index="'+index+'">Подтвердить получение</button>':' <span class="muted">· подтверждение недоступно для этой учётной записи</span>';
      return '<li>'+esc(item.workId)+' · срок '+esc(item.dueAt)+' · '+esc(workState(item.state))+(item.mandatory?' · обязательная работа':'')+' · '+esc(assignment)+action+'</li>';
    }).join('')+'</ul>':'<div class="empty">Открытых напоминаний нет.</div>';
    var historyRows=[];
    (data.readingHistory||[]).forEach(function(page){(page.items||[]).forEach(function(row){historyRows.push(row);});});
    historyRows=historyRows.sort(function(a,b){return String(b.observedAt).localeCompare(String(a.observedAt))||String(b.id).localeCompare(String(a.id));}).slice(0,5);
    var historyHtml=historyRows.length?'<table><thead><tr><th>Показание</th><th>Время</th><th>Значение</th><th>Состояние</th><th>Сотрудник</th><th>Операция</th></tr></thead><tbody>'+historyRows.map(function(row){
      return '<tr><td>'+esc(row.id)+'</td><td>'+esc(row.observedAt)+'</td><td>'+esc(row.value)+' '+esc(unitName(row.unit))+'</td><td>'+esc(readingState(row.status))+'</td><td>'+esc(row.actorId||'—')+'</td><td>'+esc(row.operationId||'учебное начальное значение')+'</td></tr>';
    }).join('')+'</tbody></table>':'<div class="empty">Сохранённых показаний в доступной области пока нет.</div>';
    target.innerHTML='<div class="grid two"><section class="card">'+readingHtml+'</section><section class="card"><h2>Напоминания</h2><p>Подтверждение получения доступно. Завершение с фотографией выполняется в обычном интерфейсе после восстановления модулей.</p><div id="recovery-reminders">'+reminderHtml+'</div></section></div><section class="card space-before" id="recovery-history"><h2>Сохранённые показания в вашей области</h2><p>Это авторитетный серверный журнал. После перезагрузки найдите ID показания и операции здесь; не вводите то же показание повторно.</p>'+historyHtml+'</section>';
    bindRecovery();
  }
  function loadRecoveryData(quiet){
    if(!quiet)setRecoveryMessage('Загружаются доступные счётчики, сохранённые показания и напоминания…',false);
    return api('/today').then(function(data){
      var meters=data.dueReadings||[];
      return Promise.all(meters.map(function(row){
        return api('/meters/'+encodeURIComponent(row.meterId)+'/readings').catch(function(){return {items:[]};});
      })).then(function(history){
        data.readingHistory=history;
        renderRecoveryData(data);
        if(!quiet)setRecoveryMessage('Аварийное рабочее место готово. Сохранённые показания ниже получены с сервера и позволяют проверить операцию без повторной записи.',false);
      });
    }).catch(function(err){
      setRecoveryMessage('Не удалось загрузить аварийные данные: '+err.message,true);
    });
  }
  function renderRecovery(session){
    if(recoveryRendered||!session)return;
    recoveryRendered=true;
    recoverySession=session;
    var main=byId('main');
    if(!main)return;
    main.innerHTML='<section class="login-card recovery-shell"><p class="module-tag">Баланс / аварийный режим</p><h1>Аварийное рабочее место</h1><p>ES-модуль не запустился, поэтому доступен только отдельный немодульный контур: вход, запись показания и подтверждение напоминания. Финансовые и сетевые решения в этом режиме не принимаются.</p><div id="recovery-message" role="status" aria-live="polite" aria-atomic="true"></div><div id="recovery-content"></div></section>';
    loadRecoveryData(false);
  }
  window.addEventListener('balance-app-booted',function(){booted=true;status('Интерактивное рабочее место загружено.',false);});
  document.addEventListener('submit',function(ev){
    var f=form();if(!f||ev.target!==f)return;
    ev.preventDefault();
    var data=new FormData(f);
    status('Проверяется локальный вход…',false);
    fetch('/api/session',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:JSON.stringify({login:String(data.get('login')||''),password:String(data.get('password')||'')})}).then(function(res){
      if(!res.ok)throw new Error('вход не выполнен: HTTP '+res.status);
      return res.json();
    }).then(function(payload){
      if(booted||window.__balanceModuleStarted){location.reload();return;}
      status('Вход выполнен. Открывается независимое аварийное рабочее место.',false);
      diagnostics('Сервер принял учебную учётную запись, но /app.js не выполнился. Это не ошибка учётных данных. Аварийный контур использует только fetch и немодульный сценарий.');
      renderRecovery(payload.data);
    }).catch(function(err){
      status('Не удалось войти через локальный API.',true);
      diagnostics('Проверьте, что сервер запущен на этом же адресе и /api/session отвечает. '+err.message);
    });
  },true);
  fetch('/api/session',{credentials:'same-origin'}).then(function(res){
    if(res.ok)return res.json().then(function(payload){initialSession=payload.data;});
    if(res.status===401){showLoginForm();return null;}
    throw new Error('HTTP '+res.status);
  }).then(function(){
    if(!booted&&!window.__balanceModuleStarted)diagnostics('Локальный API отвечает. Если модуль не запускается, причина в загрузке или выполнении /app.js, а не в первичном запросе.');
  }).catch(function(err){
    if(!booted&&!window.__balanceModuleStarted){status('Первичный запрос к локальному API не выполнен.',true);diagnostics('Не удалось обратиться к /api/session: '+err.message+'. Это не обычный вход: форма скрыта, чтобы не создавать ложное впечатление доступности сервера. Проверьте, что сервер запущен и порт совпадает с адресом страницы, затем используйте кнопку «Повторить запуск».');}
  });
  window.setTimeout(function(){
    if(booted||window.__balanceModuleStarted)return;
    if(initialSession){
      status('Интерактивный модуль не запустился; открыто аварийное рабочее место.',true);
      diagnostics('/app.js не выполнился за 6 секунд. Немодульный контур загружен независимо; после восстановления модулей обновите страницу для полного интерфейса.');
      renderRecovery(initialSession);
      return;
    }
    status('Интерактивный модуль не запустился.',true);
    diagnostics('Сервер вернул рабочую страницу, но /app.js не выполнился за 6 секунд. Проверьте блокировку ES-модулей, консоль браузера и доступность /app.js и /api/session. Форма выше использует отдельный немодульный сценарий входа; после успешного входа откроется ограниченное аварийное рабочее место.');
  },6000);
}());
