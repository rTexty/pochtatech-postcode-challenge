import { inspectionFacts, paperDisposition, paperHistory, paperObservation } from './operator-controls.js';

const locations = { attached: 'на ёмкости', pickup: 'на приёмке', tray: 'в лотке', damaged: 'повреждена' };
const dispositions = { effective: 'действующая', unaccounted: 'не учтена', voided: 'погашена',
  removed: 'изъята', archive: 'архив', escalated: 'эскалация' };
const attemptStates = { requested: 'запрошена', claimed: 'выдана', accounted: 'учтена',
  cancelled: 'отменена', escalated: 'требует учёта' };

export function setupPaperDesk({ $, api, cmd, runSafe, toast, roleCan }) {
  const panel = $('#paperPanel');
  const selector = $('#paperAttempt');
  const forms = $('#paperForms');
  const observation = $('#paperObsForm');
  const disposition = $('#paperDispForm');
  const copies = $('#paperCopies');
  let details;
  let events = [];
  let loading = 0;
  let saving = false;

  function addCopy() {
    const row = $('#paperCopyTemplate').content.firstElementChild.cloneNode(true);
    row.querySelector('legend').textContent = `Копия ${copies.children.length + 1}`;
    const location = row.querySelector('[name=location]');
    const token = row.querySelector('[name=binToken]');
    row.querySelector('[name=observedAttemptId]').onkeydown = event => {
      if (event.key === 'Enter') event.preventDefault();
    };
    location.onchange = () => {
      token.disabled = location.value !== 'attached';
      if (token.disabled) token.value = '';
    };
    copies.append(row);
  }

  function adjustCopies() {
    const count = observation.elements.copyCount.value;
    const minimum = count === 'many' ? 2 : count === 'one' ? 1 : 0;
    $('#paperZeroHint').hidden = count !== 'zero';
    $('#paperCopyActions').hidden = count !== 'many';
    if (count !== 'many') {
      while (copies.children.length > minimum) copies.lastElementChild.remove();
    }
    while (copies.children.length < minimum) addCopy();
    $('#removePaperCopy').disabled = copies.children.length <= 2;
  }

  const selectedAttempt = () => details?.attempts.find(row => row.attemptId === selector.value);

  function renderAttempt(keepSelection = false) {
    const attempt = selectedAttempt();
    const selected = keepSelection ? new FormData(disposition).getAll('observationId') : [];
    const previousCopy = keepSelection ? disposition.elements.copyId.value : '';
    forms.hidden = !attempt;
    disposition.hidden = !roleCan(['S']);
    $('#paperStatus').textContent = attempt
      ? `Ревизия запрошенного документа ${details.document.revision} · попытка ${attemptStates[attempt.state] ?? attempt.state}`
      : 'Выберите попытку печати текущей смены.';
    if (!attempt) return;
    const history = paperHistory(events, attempt.attemptId, attempt.claimedAt);
    $('#paperWitnesses').replaceChildren(...history.map(({ id, evidence, actorId }) => {
      const row = document.createElement('label');
      row.className = 'check';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.name = 'observationId';
      check.value = id;
      check.checked = selected.includes(id);
      const summary = document.createElement('span');
      const facts = inspectionFacts.map(([key, label]) => {
        const value = evidence[key];
        return `${label} — ${value === true ? 'да' : value === false ? 'нет' : 'нет записи'}`;
      });
      summary.textContent = [id, actorId, `Копий: ${evidence.copies.length}`, ...facts, evidence.basis].filter(Boolean).join(' · ');
      row.append(check, summary);
      return row;
    }));
    if (!history.length) $('#paperWitnesses').textContent = 'По этой попытке осмотров ещё нет.';
    const choices = details.copies.filter(copy => copy.attemptId === attempt.attemptId);
    disposition.elements.copyId.replaceChildren(new Option('Выберите учтённую в журнале копию', ''), ...choices.map(copy =>
      new Option([copy.copyId, copy.observedAttemptId || 'отметка не указана',
        copy.observedDocId, copy.observedRevision && `рев. ${copy.observedRevision}`, `стр. ${copy.pageNumbers.join(', ')}`,
        locations[copy.location], copy.binToken, dispositions[copy.disposition]].filter(Boolean).join(' · '), copy.copyId)));
    disposition.elements.copyId.value = previousCopy;
    syncDisposition();
  }

  function syncDisposition() {
    const action = disposition.elements.disposition.value;
    const copy = disposition.elements.copyId;
    copy.disabled = action === 'no_output';
    copy.required = Boolean(action) && !['no_output', 'escalated'].includes(action);
    $('#paperCopyChoice').hidden = copy.disabled;
  }

  async function open(docId, requestedAttempt = '', keepSelection = false) {
    const request = ++loading;
    const [doc, audit] = await Promise.all([api('/doc/' + encodeURIComponent(docId)), api('/audit')]);
    if (request !== loading) return;
    const currentAttempts = new Set(audit.events.filter(event => event.type === 'PRINT_REQUESTED')
      .map(event => event.payload.result.attemptId));
    details = { ...doc, attempts: doc.attempts.filter(attempt => currentAttempts.has(attempt.attemptId)) };
    events = audit.events;
    selector.replaceChildren(new Option('Выберите попытку', ''), ...details.attempts.map(attempt =>
      new Option(`${attempt.attemptId} · ${attemptStates[attempt.state] ?? attempt.state}`, attempt.attemptId)));
    selector.value = requestedAttempt || (details.attempts.length === 1 ? details.attempts[0].attemptId : '');
    $('#paperTitle').textContent = `Осмотр и учёт бумаги · ${docId}`;
    panel.hidden = false;
    if (!keepSelection) resetForms();
    renderAttempt(keepSelection);
    if (!keepSelection) selector.focus();
  }

  function resetForms() {
    observation.reset();
    disposition.reset();
    adjustCopies();
  }

  async function record(form, handler) {
    const attempt = selectedAttempt();
    if (!attempt || saving || !form.reportValidity()) return;
    const { docId, revision } = details.document;
    saving = true;
    selector.disabled = true;
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      await runSafe(async () => {
        await handler(attempt.attemptId, revision);
        await open(docId, attempt.attemptId, true);
      });
    } finally {
      saving = false;
      selector.disabled = false;
      submit.disabled = false;
    }
  }

  selector.onchange = () => { resetForms(); renderAttempt(); };
  observation.elements.copyCount.onchange = adjustCopies;
  disposition.elements.disposition.onchange = syncDisposition;
  $('#addPaperCopy').onclick = () => {
    addCopy();
    $('#removePaperCopy').disabled = false;
    copies.lastElementChild.querySelector('input').focus();
  };
  $('#removePaperCopy').onclick = () => {
    if (copies.children.length > 2) copies.lastElementChild.remove();
    $('#removePaperCopy').disabled = copies.children.length <= 2;
  };
  $('#paperFacts').innerHTML = inspectionFacts.map(([name, label]) =>
    `<label>${label}<select name="${name}" required><option value="">Выберите ответ</option><option value="true">Да</option><option value="false">Нет</option></select></label>`).join('');
  observation.onsubmit = event => {
    event.preventDefault();
    void record(observation, async (attemptId, revision) => {
      const rows = [...copies.children].map(row => {
        const fields = new FormData();
        for (const input of row.querySelectorAll('[name]:enabled')) fields.set(input.name, input.value);
        return fields;
      });
      const out = await cmd('observe', paperObservation(attemptId, new FormData(observation), rows), { docRevision: revision });
      observation.reset();
      adjustCopies();
      toast(`Осмотр записан: ${out.result.observationId}`);
    });
  };
  disposition.onsubmit = event => {
    event.preventDefault();
    void record(disposition, async (attemptId, revision) => {
      const out = await cmd('paperDisposition', paperDisposition(attemptId, new FormData(disposition)), { docRevision: revision });
      toast(out.result.inspectionStatus === 'accounted' ? 'Учёт попытки завершён' : 'Попытка ещё требует учёта');
    });
  };
  return (docId, attemptId) => saving ? undefined : open(docId, attemptId);
}
