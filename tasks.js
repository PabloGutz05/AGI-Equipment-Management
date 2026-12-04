// tasks.js — Task Tracker main tab.
//
// Tracks pending work around invoices that happens outside this app: a cost center change, an
// update to make in Workday, an email to send to a supplier, a correction to follow up on…
// Each task has a title, category, priority, status, assignee, due date, related invoices
// (picked with a search box over the registered invoices), a description, a checklist of steps
// and an Updates feed (manual progress notes plus automatic history of status changes/edits).
//
// Storage: one row per task in the "Tasks" Google Sheet (see DB.saveTask/updateTask in db.js);
// relatedInvoices/checklist/updates are JSON text columns. Every write is a whole-row overwrite
// by id, and memory only changes after Sheets confirms the write.
(function(){
  const STATUSES = ['To Do', 'In Progress', 'Waiting', 'Done', 'Cancelled'];
  const CLOSED = ['Done', 'Cancelled'];
  const BOARD_STATUSES = ['To Do', 'In Progress', 'Waiting', 'Done'];
  const PRIORITIES = ['Urgent', 'High', 'Medium', 'Low'];
  const CATEGORIES = ['Cost Center Change', 'Workday Update', 'Email to Send', 'Invoice Correction', 'Follow-up', 'Other'];
  const VIEW_KEY = 'agi.tasks.view';
  // Done/Cancelled tasks are kept this many days after they were closed, then deleted
  // automatically from the "Tasks" sheet (see purgeExpired below).
  const RETENTION_DAYS = 90;

  const $ = sel => document.querySelector(sel);
  const esc = s => escapeHtml(s === undefined || s === null ? '' : s);
  const norm = s => (s || '').toString().trim().toLowerCase();
  const tasks = () => (state.tasks = Array.isArray(state.tasks) ? state.tasks : []);
  const isOpen = t => CLOSED.indexOf(t.status) === -1;
  const cssKey = s => (s || '').replace(/\s+/g, '');

  let view = 'list';
  try{ view = localStorage.getItem(VIEW_KEY) === 'board' ? 'board' : 'list'; }catch(e){}
  let sort = { key: 'due', asc: true };
  let quick = '';            // summary-card quick filter: '', 'overdue', 'week', 'mine', 'done90'
  let lastVisible = [];      // tasks in the order currently shown — Prev/Next walks this

  // ---------- small helpers ----------
  function isoToday(offsetDays){
    const d = new Date(); d.setDate(d.getDate() + (offsetDays || 0));
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  }
  function dueState(t){
    if(!t.dueDate || !isOpen(t)) return '';
    if(t.dueDate < isoToday()) return 'overdue';
    if(t.dueDate <= isoToday(3)) return 'soon';
    return '';
  }
  function me(){ const s = typeof currentSession === 'function' ? currentSession() : null; return s ? s.user : ''; }
  function userLabel(username){
    if(!username) return '';
    if(username === 'Master') return 'Master';
    const u = (state.users || []).find(x => x.username === username);
    if(!u) return username;
    return ((u.firstName || '') + ' ' + (u.lastName || '')).trim() || u.username;
  }
  function fmtStamp(iso){
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function newId(){ return (typeof id === 'function' ? id() : Math.random().toString(36).slice(2, 9)) + Date.now().toString(36).slice(-4); }
  function clone(o){ return JSON.parse(JSON.stringify(o)); }

  // ---------- invoices (registries) ----------
  function regSupplier(r){
    const s = new Set((Array.isArray(r.unitDetails) ? r.unitDetails : []).map(d => (d && d.supplier || '').trim()).filter(Boolean));
    return Array.from(s).join(', ');
  }
  function regLeases(r){
    if(Array.isArray(r.leases) && r.leases.length) return r.leases.join(', ');
    return r.lease || '';
  }
  function regUnits(r){ return Array.isArray(r.units) ? r.units : []; }
  function invoiceRef(r){
    return {
      registryId: r.id || '', wdNumber: r.wdNumber || '', docNumber: r.docNumber || '',
      supplier: regSupplier(r), periodStart: r.periodStart || '', periodEnd: r.periodEnd || '',
      totalAmount: r.totalAmount || ''
    };
  }
  function findRegistry(ref){
    const regs = state.registries || [];
    return regs.find(r => ref.registryId && r.id === ref.registryId) ||
           regs.find(r => ref.wdNumber && norm(r.wdNumber) === norm(ref.wdNumber)) || null;
  }
  function refLabel(ref){ return 'WD ' + (ref.wdNumber || '—') + (ref.docNumber ? ' · ' + ref.docNumber : ''); }
  function refTitle(ref){
    const parts = [];
    if(ref.supplier) parts.push('Supplier: ' + ref.supplier);
    if(ref.periodStart || ref.periodEnd) parts.push('Period: ' + formatDate(ref.periodStart) + ' – ' + formatDate(ref.periodEnd));
    if(ref.totalAmount) parts.push('Total: ' + formatCurrency(ref.totalAmount));
    return parts.join('\n');
  }
  function searchRegistries(q, exclude){
    const terms = norm(q).split(/\s+/).filter(Boolean);
    if(!terms.length) return [];
    const taken = new Set((exclude || []).map(x => x.registryId || ('wd:' + norm(x.wdNumber))));
    const out = [];
    for(const r of (state.registries || [])){
      if(taken.has(r.id) || taken.has('wd:' + norm(r.wdNumber))) continue;
      const hay = [r.wdNumber, r.docNumber, regSupplier(r), regLeases(r), regUnits(r).join(' '), r.category].map(norm).join(' | ');
      if(terms.every(t => hay.includes(t))){ out.push(r); if(out.length >= 12) break; }
    }
    return out;
  }

  // ---------- persistence ----------
  async function persist(task, isNew){
    try{
      if(isNew) await DB.saveTask(task); else await DB.updateTask(task);
      return true;
    }catch(e){
      const msg = (e && e.message) || String(e);
      alert('The task could not be saved to Google Sheets.\n\n' + msg +
        (/Sheet not found/i.test(msg) ? '\n\nCreate a tab named exactly "Tasks" in the Google Sheet (with "id" in cell A1), then try again.' : '\n\nNothing was changed — please try again.'));
      return false;
    }
  }
  function autoEntry(text){ return { id: newId(), text, user: getCurrentUserDisplayName(), timestamp: new Date().toISOString(), type: 'auto' }; }

  // Applies `mutate` to a copy of the stored task, saves it, and only swaps it into memory once
  // Sheets confirms — used by the quick actions (complete from list, drag on board, post update).
  async function updateStored(taskId, mutate){
    const list = tasks();
    const idx = list.findIndex(t => t.id === taskId);
    if(idx === -1) return null;
    const next = clone(list[idx]);
    mutate(next);
    next.updatedAt = new Date().toISOString();
    if(!(await persist(next, false))) return null;
    list[idx] = next;
    afterChange();
    return next;
  }
  function applyStatus(task, status){
    if(task.status === status) return;
    task.updates = Array.isArray(task.updates) ? task.updates : [];
    task.updates.push(autoEntry(`Status: ${task.status || '(none)'} → ${status}`));
    task.status = status;
    task.completedAt = CLOSED.indexOf(status) !== -1 ? new Date().toISOString() : '';
  }
  function afterChange(){
    invalidateInvoiceIndex();
    render();
    if(typeof renderRegistries === 'function'){ try{ renderRegistries(); }catch(e){} }
  }

  // ---------- filtering / sorting ----------
  function filtered(){
    const q = norm(($('#tkSearch') || {}).value);
    const fStatus = ($('#tkFilterStatus') || {}).value || 'open';
    const fPriority = ($('#tkFilterPriority') || {}).value || '';
    const fCategory = ($('#tkFilterCategory') || {}).value || '';
    const fAssignee = ($('#tkFilterAssignee') || {}).value || '';
    const today = isoToday(), week = isoToday(7), retentionStart = isoToday(-RETENTION_DAYS);
    return tasks().filter(t => {
      // Board view always shows every board column, so the open/closed filter is skipped there.
      if(view === 'list' && !quick){
        if(fStatus === 'open' && !isOpen(t)) return false;
        if(fStatus !== 'open' && fStatus !== 'all' && t.status !== fStatus) return false;
      }
      if(view === 'board' && t.status === 'Cancelled' && fStatus !== 'Cancelled' && fStatus !== 'all') return false;
      if(fPriority && t.priority !== fPriority) return false;
      if(fCategory && t.category !== fCategory) return false;
      if(fAssignee === '__me' && t.assignee !== me()) return false;
      if(fAssignee === '__none' && t.assignee) return false;
      if(fAssignee && fAssignee.indexOf('__') !== 0 && t.assignee !== fAssignee) return false;
      if(quick === 'overdue' && dueState(t) !== 'overdue') return false;
      if(quick === 'week' && !(isOpen(t) && t.dueDate && t.dueDate >= today && t.dueDate <= week)) return false;
      if(quick === 'mine' && !(isOpen(t) && t.assignee === me())) return false;
      if(quick === 'done90' && !(t.status === 'Done' && (t.completedAt || '').slice(0, 10) >= retentionStart)) return false;
      if(q){
        const hay = [t.title, t.description, t.category, t.status, t.priority, userLabel(t.assignee),
          (t.relatedInvoices || []).map(r => [r.wdNumber, r.docNumber, r.supplier].join(' ')).join(' '),
          (t.checklist || []).map(c => c.text).join(' '),
          (t.updates || []).map(u => u.text).join(' ')].map(norm).join(' | ');
        if(!q.split(/\s+/).every(term => hay.includes(term))) return false;
      }
      return true;
    });
  }
  const SORTERS = {
    title: t => norm(t.title),
    category: t => norm(t.category),
    priority: t => { const i = PRIORITIES.indexOf(t.priority); return i === -1 ? 99 : i; },
    status: t => STATUSES.indexOf(t.status),
    assignee: t => norm(userLabel(t.assignee)) || '￿',
    due: t => t.dueDate || '9999-99-99',
    updated: t => t.updatedAt || t.createdAt || ''
  };
  function sorted(list){
    const f = SORTERS[sort.key] || SORTERS.due;
    return list.slice().sort((a, b) => {
      const va = f(a), vb = f(b);
      let c = va < vb ? -1 : va > vb ? 1 : 0;
      if(!sort.asc) c = -c;
      // ties: open before closed, then by priority, then newest first
      if(c === 0) c = (isOpen(a) ? 0 : 1) - (isOpen(b) ? 0 : 1);
      if(c === 0) c = SORTERS.priority(a) - SORTERS.priority(b);
      if(c === 0) c = (b.createdAt || '').localeCompare(a.createdAt || '');
      return c;
    });
  }

  // ---------- rendering ----------
  function fillSelect(sel, options, keepFirst){
    const el = $(sel); if(!el) return;
    const prev = el.value;
    const first = Array.from(el.options).slice(0, keepFirst).map(o => o.outerHTML).join('');
    el.innerHTML = first + options.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    if(Array.from(el.options).some(o => o.value === prev)) el.value = prev;
  }
  function userOptions(){
    return (state.users || []).filter(u => u.username)
      .map(u => ({ value: u.username, label: userLabel(u.username) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }
  function populateFilters(){
    fillSelect('#tkFilterStatus', STATUSES.map(s => ({ value: s, label: s })), 2);
    fillSelect('#tkFilterPriority', PRIORITIES.map(s => ({ value: s, label: s })), 1);
    fillSelect('#tkFilterCategory', CATEGORIES.map(s => ({ value: s, label: s })), 1);
    fillSelect('#tkFilterAssignee', [{ value: '__me', label: 'Assigned to me' }, { value: '__none', label: 'Unassigned' }].concat(userOptions()), 1);
  }

  function renderSummary(){
    const all = tasks();
    const open = all.filter(isOpen);
    const today = isoToday(), week = isoToday(7), retentionStart = isoToday(-RETENTION_DAYS);
    const overdue = open.filter(t => dueState(t) === 'overdue').length;
    const cards = [
      { key: '', label: 'Open tasks', n: open.length },
      { key: 'overdue', label: 'Overdue', n: overdue, warn: overdue > 0 },
      { key: 'week', label: 'Due in the next 7 days', n: open.filter(t => t.dueDate && t.dueDate >= today && t.dueDate <= week).length },
      { key: 'mine', label: 'Assigned to me', n: open.filter(t => t.assignee === me()).length },
      { key: 'done90', label: `Completed (last ${RETENTION_DAYS} days)`, n: all.filter(t => t.status === 'Done' && (t.completedAt || '').slice(0, 10) >= retentionStart).length }
    ];
    const wrap = $('#tkSummary');
    if(wrap){
      wrap.innerHTML = cards.map(c => `<button type="button" class="tk-stat${c.warn ? ' warn' : ''}${quick === c.key && (c.key || !quick) ? ' active' : ''}" data-quick="${c.key}">
        <div class="tk-stat-num">${c.n}</div><div class="tk-stat-label">${esc(c.label)}</div></button>`).join('');
      wrap.querySelectorAll('.tk-stat').forEach(b => b.addEventListener('click', () => {
        quick = (quick === b.dataset.quick) ? '' : b.dataset.quick;
        if(quick && view === 'board') setView('list');
        render();
      }));
    }
    const desc = $('#tkTabDesc');
    if(desc) desc.textContent = open.length ? `${open.length} open${overdue ? ' · ' + overdue + ' overdue' : ''}` : 'Pending to-dos';
  }

  function pill(cls, text){ return text ? `<span class="tk-pill ${cls}">${esc(text)}</span>` : ''; }
  function dueHtml(t){
    if(!t.dueDate) return '<span class="small-muted">—</span>';
    const s = dueState(t);
    const label = formatDate(t.dueDate) + (s === 'overdue' ? ' (overdue)' : '');
    return `<span class="${s === 'overdue' ? 'tk-overdue' : s === 'soon' ? 'tk-duesoon' : ''}">${esc(label)}</span>`;
  }
  function checklistText(t){
    const c = t.checklist || [];
    return c.length ? `☑ ${c.filter(x => x.done).length}/${c.length}` : '';
  }

  function renderList(list){
    const wrap = $('#tkListView'); if(!wrap) return;
    if(!list.length){
      wrap.innerHTML = `<div class="tk-empty">${tasks().length ? 'No tasks match the current filters.' : 'No tasks yet — click <b>+ New Task</b> to create the first one.'}</div>`;
      return;
    }
    const cols = [['', ''], ['title', 'Task'], ['category', 'Category'], ['priority', 'Priority'], ['status', 'Status'], ['assignee', 'Assigned To'], ['due', 'Due'], ['', 'Invoices'], ['updated', 'Last Update']];
    const head = cols.map(([k, l]) => `<th data-sort="${k}">${esc(l)}${k && sort.key === k ? (sort.asc ? ' ▲' : ' ▼') : ''}</th>`).join('');
    const rows = list.map(t => {
      const invs = (t.relatedInvoices || []);
      const lastUpd = (t.updates || []).filter(u => u.type !== 'auto').slice(-1)[0];
      return `<tr data-id="${esc(t.id)}" class="${isOpen(t) ? '' : 'tk-done'}">
        <td style="width:34px;">${isOpen(t) ? `<button type="button" class="tk-check-btn" data-complete="${esc(t.id)}" title="Mark as Done">✓</button>` : '✔'}</td>
        <td><div class="tk-title-cell">${esc(t.title)}</div>${t.description ? `<div class="tk-sub">${esc(t.description.length > 110 ? t.description.slice(0, 110) + '…' : t.description)}</div>` : ''}${checklistText(t) ? `<div class="tk-sub">${checklistText(t)}</div>` : ''}</td>
        <td>${esc(t.category)}</td>
        <td>${pill('tk-p-' + cssKey(t.priority), t.priority)}</td>
        <td>${pill('tk-s-' + cssKey(t.status), t.status)}</td>
        <td>${esc(userLabel(t.assignee)) || '<span class="small-muted">Unassigned</span>'}</td>
        <td style="white-space:nowrap;">${dueHtml(t)}</td>
        <td>${invs.length ? invs.slice(0, 3).map(r => `<div style="white-space:nowrap;">${esc(refLabel(r))}</div>`).join('') + (invs.length > 3 ? `<div class="small-muted">+${invs.length - 3} more</div>` : '') : '<span class="small-muted">—</span>'}</td>
        <td>${lastUpd ? `<div class="tk-sub" style="margin:0;color:#374151;">${esc(lastUpd.text.length > 70 ? lastUpd.text.slice(0, 70) + '…' : lastUpd.text)}</div><div class="tk-sub">${esc(fmtStamp(lastUpd.timestamp))}</div>` : `<span class="tk-sub">${esc(fmtStamp(t.updatedAt || t.createdAt))}</span>`}</td>
      </tr>`;
    }).join('');
    wrap.innerHTML = `<div style="overflow:auto;"><table class="tk-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
    wrap.querySelectorAll('th[data-sort]').forEach(th => {
      if(!th.dataset.sort) return;
      th.addEventListener('click', () => {
        if(sort.key === th.dataset.sort) sort.asc = !sort.asc; else sort = { key: th.dataset.sort, asc: true };
        render();
      });
    });
    wrap.querySelectorAll('tbody tr').forEach(tr => tr.addEventListener('click', () => openTask(tr.dataset.id, lastVisible)));
    wrap.querySelectorAll('[data-complete]').forEach(b => b.addEventListener('click', async ev => {
      ev.stopPropagation();
      b.disabled = true;
      const res = await updateStored(b.dataset.complete, t => applyStatus(t, 'Done'));
      if(!res) b.disabled = false;
    }));
  }

  function renderBoard(list){
    const wrap = $('#tkBoardView'); if(!wrap) return;
    const statuses = BOARD_STATUSES.slice();
    const fStatus = ($('#tkFilterStatus') || {}).value;
    if(fStatus === 'Cancelled' || fStatus === 'all') statuses.push('Cancelled');
    wrap.style.gridTemplateColumns = `repeat(${statuses.length}, minmax(200px, 1fr))`;
    wrap.innerHTML = statuses.map(s => {
      const items = list.filter(t => t.status === s);
      return `<div class="tk-col" data-status="${esc(s)}">
        <div class="tk-col-head"><span>${esc(s)}</span><span class="small-muted">${items.length}</span></div>
        ${items.map(t => `<div class="tk-card" draggable="true" data-id="${esc(t.id)}">
          <div style="font-weight:600;">${esc(t.title)}</div>
          <div class="tk-card-meta">${pill('tk-p-' + cssKey(t.priority), t.priority)}${t.category ? `<span>${esc(t.category)}</span>` : ''}</div>
          <div class="tk-card-meta">${t.dueDate ? dueHtml(t) : ''}${t.assignee ? `<span>👤 ${esc(userLabel(t.assignee))}</span>` : ''}${(t.relatedInvoices || []).length ? `<span>🧾 ${(t.relatedInvoices || []).length}</span>` : ''}${checklistText(t) ? `<span>${checklistText(t)}</span>` : ''}</div>
        </div>`).join('')}
      </div>`;
    }).join('');
    wrap.querySelectorAll('.tk-card').forEach(card => {
      card.addEventListener('click', () => openTask(card.dataset.id, lastVisible));
      card.addEventListener('dragstart', e => { card.classList.add('dragging'); e.dataTransfer.setData('text/plain', card.dataset.id); e.dataTransfer.effectAllowed = 'move'; });
      card.addEventListener('dragend', () => card.classList.remove('dragging'));
    });
    wrap.querySelectorAll('.tk-col').forEach(col => {
      col.addEventListener('dragover', e => { e.preventDefault(); col.classList.add('drag-over'); });
      col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
      col.addEventListener('drop', async e => {
        e.preventDefault(); col.classList.remove('drag-over');
        const taskId = e.dataTransfer.getData('text/plain');
        const t = tasks().find(x => x.id === taskId);
        if(t && t.status !== col.dataset.status) await updateStored(taskId, x => applyStatus(x, col.dataset.status));
      });
    });
  }

  function setView(v){
    view = v;
    try{ localStorage.setItem(VIEW_KEY, v); }catch(e){}
    document.querySelectorAll('.tk-view-toggle button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
    const lv = $('#tkListView'), bv = $('#tkBoardView');
    if(lv) lv.style.display = v === 'list' ? '' : 'none';
    if(bv) bv.style.display = v === 'board' ? '' : 'none';
  }

  function render(){
    if(!$('#tasks')) return;
    populateFilters();
    renderSummary();
    setView(view);
    const list = sorted(filtered());
    lastVisible = list;
    if(view === 'board') renderBoard(list); else renderList(list);
    if(!purging && tasks().some(isExpired)) setTimeout(purgeExpired, 0);
  }

  // ---------- automatic cleanup ----------
  // A closed (Done/Cancelled) task whose completedAt is more than RETENTION_DAYS ago is deleted
  // from the sheet. Runs whenever the tab renders with expired tasks in memory (i.e. right after
  // data loads or a Reload). Reopening a task clears completedAt, so it's never purged.
  let purging = false;
  const purgeFailed = new Set();   // ids whose delete failed this session — not retried in a loop
  function isExpired(t){
    if(isOpen(t) || !t.completedAt || purgeFailed.has(t.id)) return false;
    const closed = Date.parse(t.completedAt);
    return !isNaN(closed) && (Date.now() - closed) > RETENTION_DAYS * 86400000;
  }
  async function purgeExpired(){
    if(purging) return;
    purging = true;
    let removed = 0;
    try{
      for(const t of tasks().filter(isExpired)){
        try{
          await DB.deleteTask(t.id);
        }catch(e){
          // Already gone (e.g. another user's browser purged it first) counts as done.
          if(!/Row not found/i.test((e && e.message) || '')){
            purgeFailed.add(t.id);
            console.warn('Task Tracker: could not auto-delete expired task', t.id, e);
            continue;
          }
        }
        state.tasks = tasks().filter(x => x.id !== t.id);
        removed++;
      }
    } finally {
      purging = false;
    }
    if(removed){
      console.info(`Task Tracker: auto-deleted ${removed} task(s) closed more than ${RETENTION_DAYS} days ago.`);
      // If one of them is open in the task window, close it — it no longer exists.
      if(draft && !isNewDraft && !tasks().some(t => t.id === draft.id)) closeModal(true);
      afterChange();
    }
  }

  // ---------- modal ----------
  let draft = null;        // working copy being edited in the modal
  let isNewDraft = false;
  let dirty = false;
  let navList = [];
  let saving = false;

  function modal(){ return $('#taskModal'); }
  function markDirty(){ dirty = true; }

  function blankTask(){
    return {
      id: '', title: '', description: '', category: CATEGORIES[0], priority: 'Medium', status: 'To Do',
      assignee: me() === 'Master' ? '' : me(), dueDate: '', relatedInvoices: [], checklist: [], updates: [],
      createdBy: '', createdAt: '', updatedAt: '', completedAt: ''
    };
  }

  function openNew(prefill){
    if(!confirmDiscard()) return;
    draft = Object.assign(blankTask(), prefill || {});
    isNewDraft = true; dirty = false; navList = [];
    fillModal();
    showModal();
    setTimeout(() => { const t = $('#tkTitle'); if(t) t.focus(); }, 30);
  }

  function openTask(taskId, list){
    if(modal() && modal().style.display !== 'none' && !confirmDiscard()) return;
    const t = tasks().find(x => x.id === taskId);
    if(!t) return;
    draft = clone(t);
    isNewDraft = false; dirty = false;
    navList = Array.isArray(list) && list.some(x => x.id === taskId) ? list.map(x => x.id) : [];
    fillModal();
    showModal();
  }

  function showModal(){ const m = modal(); if(m){ m.style.display = 'flex'; m.setAttribute('aria-hidden', 'false'); } }
  function confirmDiscard(){
    if(!dirty) return true;
    return confirm('You have unsaved changes to this task. Discard them?');
  }
  function closeModal(force){
    if(!force && !confirmDiscard()) return;
    const m = modal(); if(m){ m.style.display = 'none'; m.setAttribute('aria-hidden', 'true'); }
    hideInvoiceResults();
    draft = null; dirty = false;
  }

  function fillModal(){
    const d = draft;
    $('#tkModalTitle').textContent = isNewDraft ? 'New Task' : 'Task';
    $('#tkTitle').value = d.title || '';
    fillSelect('#tkCategory', CATEGORIES.concat(d.category && CATEGORIES.indexOf(d.category) === -1 ? [d.category] : []).map(s => ({ value: s, label: s })), 0);
    fillSelect('#tkPriority', PRIORITIES.map(s => ({ value: s, label: s })), 0);
    fillSelect('#tkStatus', STATUSES.map(s => ({ value: s, label: s })), 0);
    const users = userOptions();
    if(d.assignee && !users.some(u => u.value === d.assignee)) users.push({ value: d.assignee, label: userLabel(d.assignee) });
    fillSelect('#tkAssignee', [{ value: '', label: 'Unassigned' }].concat(users), 0);
    $('#tkCategory').value = d.category || CATEGORIES[0];
    $('#tkPriority').value = d.priority || 'Medium';
    $('#tkStatus').value = d.status || 'To Do';
    $('#tkAssignee').value = d.assignee || '';
    $('#tkDueDate').value = d.dueDate || '';
    $('#tkDescription').value = d.description || '';
    $('#tkInvoiceSearch').value = '';
    $('#tkChecklistInput').value = '';
    $('#tkUpdateInput').value = '';
    $('#tkDeleteBtn').style.display = isNewDraft ? 'none' : '';
    $('#tkSaveBtn').textContent = isNewDraft ? 'Create Task' : 'Save Changes';
    const idx = navList.indexOf(d.id);
    const showNav = !isNewDraft && idx !== -1 && navList.length > 1;
    ['#tkPrevBtn', '#tkNextBtn', '#tkModalNav'].forEach(s => { $(s).style.display = showNav ? '' : 'none'; });
    if(showNav) $('#tkModalNav').textContent = `${idx + 1} of ${navList.length}`;
    const metaParts = [];
    if(d.createdAt) metaParts.push(`Created ${fmtStamp(d.createdAt)}${d.createdBy ? ' by ' + d.createdBy : ''}`);
    if(d.completedAt && !isOpen(d)) metaParts.push(`${d.status} ${fmtStamp(d.completedAt)}`);
    $('#tkMeta').textContent = metaParts.join(' · ');
    renderChips(); renderChecklist(); renderUpdates();
  }

  function renderChips(){
    const wrap = $('#tkInvoiceChips'); if(!wrap) return;
    const list = draft.relatedInvoices || [];
    wrap.innerHTML = list.length ? list.map((r, i) => {
      const missing = !findRegistry(r);
      return `<span class="tk-chip" title="${esc(refTitle(r) + (missing ? '\n(This invoice is no longer in the system)' : ''))}"${missing ? ' style="opacity:.6;"' : ''}>${esc(refLabel(r))}${r.supplier ? ` <span style="font-weight:400;">· ${esc(r.supplier)}</span>` : ''}<button type="button" data-rm="${i}" title="Remove">×</button></span>`;
    }).join('') : '<span class="small-muted" style="font-size:12px;">No invoices linked.</span>';
    wrap.querySelectorAll('[data-rm]').forEach(b => b.addEventListener('click', () => {
      draft.relatedInvoices.splice(Number(b.dataset.rm), 1); markDirty(); renderChips();
    }));
  }

  let resultRegs = [], resultHl = -1;
  function hideInvoiceResults(){ const r = $('#tkInvoiceResults'); if(r) r.style.display = 'none'; resultRegs = []; resultHl = -1; }
  function showInvoiceResults(){
    const box = $('#tkInvoiceResults'); if(!box || !draft) return;
    const q = $('#tkInvoiceSearch').value;
    resultRegs = searchRegistries(q, draft.relatedInvoices);
    resultHl = resultRegs.length ? 0 : -1;
    if(!norm(q)){ hideInvoiceResults(); return; }
    box.innerHTML = resultRegs.length ? resultRegs.map((r, i) => `<div class="tk-invoice-result${i === resultHl ? ' hl' : ''}" data-i="${i}">
        <b>WD ${esc(r.wdNumber || '—')}</b>${r.docNumber ? ' · ' + esc(r.docNumber) : ''} ${regSupplier(r) ? '· ' + esc(regSupplier(r)) : ''}
        <div class="tk-sub">${esc(formatDate(r.periodStart))} – ${esc(formatDate(r.periodEnd))}${regLeases(r) ? ' · Lease ' + esc(regLeases(r)) : ''}${r.totalAmount ? ' · ' + esc(formatCurrency(r.totalAmount)) : ''}</div>
      </div>`).join('') : '<div class="tk-invoice-result" style="cursor:default;color:#6b7280;">No matching invoices.</div>';
    box.style.display = '';
    box.querySelectorAll('[data-i]').forEach(el => el.addEventListener('mousedown', e => { e.preventDefault(); pickInvoice(Number(el.dataset.i)); }));
  }
  function pickInvoice(i){
    const r = resultRegs[i]; if(!r || !draft) return;
    draft.relatedInvoices = draft.relatedInvoices || [];
    draft.relatedInvoices.push(invoiceRef(r));
    markDirty();
    $('#tkInvoiceSearch').value = '';
    hideInvoiceResults();
    renderChips();
    $('#tkInvoiceSearch').focus();
  }

  function renderChecklist(){
    const wrap = $('#tkChecklist'); if(!wrap) return;
    const list = draft.checklist || [];
    const done = list.filter(c => c.done).length;
    $('#tkChecklistProgress').textContent = list.length ? `(${done}/${list.length} done)` : '';
    wrap.innerHTML = list.map((c, i) => `<label class="tk-check-item${c.done ? ' done' : ''}">
      <input type="checkbox" data-ck="${i}"${c.done ? ' checked' : ''}><span>${esc(c.text)}</span>
      <button type="button" data-ckrm="${i}" title="Remove step">×</button></label>`).join('');
    wrap.querySelectorAll('[data-ck]').forEach(cb => cb.addEventListener('change', () => {
      draft.checklist[Number(cb.dataset.ck)].done = cb.checked; markDirty(); renderChecklist();
    }));
    wrap.querySelectorAll('[data-ckrm]').forEach(b => b.addEventListener('click', e => {
      e.preventDefault(); draft.checklist.splice(Number(b.dataset.ckrm), 1); markDirty(); renderChecklist();
    }));
  }
  function addChecklistItem(){
    const inp = $('#tkChecklistInput'); const text = (inp.value || '').trim();
    if(!text) return;
    draft.checklist = draft.checklist || [];
    draft.checklist.push({ id: newId(), text, done: false });
    inp.value = ''; markDirty(); renderChecklist(); inp.focus();
  }

  function renderUpdates(){
    const wrap = $('#tkUpdatesList'); if(!wrap) return;
    const showAuto = $('#tkShowAutoUpdates').checked;
    const list = (draft.updates || []).filter(u => showAuto || u.type !== 'auto').slice().reverse();
    const mine = getCurrentUserDisplayName();
    wrap.innerHTML = list.length ? list.map(u => `<div class="tk-update${u.type === 'auto' ? ' auto' : ''}">
        <div class="tk-update-head"><span><b>${esc(u.user || '')}</b> · ${esc(fmtStamp(u.timestamp))}${u.type === 'auto' ? ' · automatic' : ''}</span>
        ${u.type !== 'auto' && u.user === mine && !isNewDraft ? `<button type="button" data-delupd="${esc(u.id || u.timestamp)}" title="Delete this update">Delete</button>` : ''}</div>
        <div class="tk-update-body">${esc(u.text)}</div></div>`).join('')
      : '<div class="small-muted" style="font-size:12px;">No updates yet.</div>';
    wrap.querySelectorAll('[data-delupd]').forEach(b => b.addEventListener('click', async () => {
      if(!confirm('Delete this update?')) return;
      const key = b.dataset.delupd;
      const match = u => (u.id || u.timestamp) === key;
      const saved = await updateStored(draft.id, t => { t.updates = (t.updates || []).filter(u => !match(u)); });
      if(saved){ draft.updates = (draft.updates || []).filter(u => !match(u)); renderUpdates(); }
    }));
  }
  async function postUpdate(){
    const inp = $('#tkUpdateInput'); const text = (inp.value || '').trim();
    if(!text || !draft) return;
    const entry = { id: newId(), text, user: getCurrentUserDisplayName(), timestamp: new Date().toISOString(), type: 'manual' };
    if(isNewDraft){
      // Saved together with the task when it's created.
      draft.updates.push(entry); markDirty();
    } else {
      const btn = $('#tkUpdateAddBtn'); btn.disabled = true;
      const saved = await updateStored(draft.id, t => { t.updates = (t.updates || []).concat([entry]); });
      btn.disabled = false;
      if(!saved) return;
      draft.updates = (draft.updates || []).concat([entry]);
      draft.updatedAt = saved.updatedAt;
    }
    inp.value = '';
    renderUpdates();
  }

  function readForm(){
    return {
      title: ($('#tkTitle').value || '').trim(),
      category: $('#tkCategory').value,
      priority: $('#tkPriority').value,
      status: $('#tkStatus').value,
      assignee: $('#tkAssignee').value,
      dueDate: $('#tkDueDate').value,
      description: ($('#tkDescription').value || '').trim()
    };
  }

  const FIELD_LABELS = { title: 'Title', category: 'Category', priority: 'Priority', assignee: 'Assigned To', dueDate: 'Due Date', description: 'Description' };
  async function saveModal(){
    if(!draft || saving) return;
    const f = readForm();
    if(!f.title){ alert('Please enter a title for the task.'); $('#tkTitle').focus(); return; }
    // A step typed into the checklist/update boxes but not added yet shouldn't be lost silently.
    if(($('#tkChecklistInput').value || '').trim()) addChecklistItem();
    if(isNewDraft && ($('#tkUpdateInput').value || '').trim()) await postUpdate();

    const now = new Date().toISOString();
    const rec = clone(draft);
    const original = isNewDraft ? null : tasks().find(t => t.id === draft.id);
    if(!isNewDraft && !original){ alert('This task no longer exists (it may have been deleted).'); closeModal(true); return; }

    if(isNewDraft){
      Object.assign(rec, f, { id: newId(), createdAt: now, createdBy: getCurrentUserDisplayName(), updatedAt: now,
        completedAt: CLOSED.indexOf(f.status) !== -1 ? now : '' });
      rec.updates = (rec.updates || []).concat([autoEntry('Task created')]);
    } else {
      // Updates posted while the modal was open were saved straight away — take the stored list.
      rec.updates = clone(original.updates || []);
      const changes = [];
      Object.keys(FIELD_LABELS).forEach(k => {
        const a = original[k] || '', b = f[k] || '';
        if(a === b) return;
        if(k === 'description') changes.push('Description edited');
        else if(k === 'assignee') changes.push(`${FIELD_LABELS[k]}: ${userLabel(a) || '(none)'} → ${userLabel(b) || '(none)'}`);
        else if(k === 'dueDate') changes.push(`${FIELD_LABELS[k]}: ${formatDate(a) || '(none)'} → ${formatDate(b) || '(none)'}`);
        else changes.push(`${FIELD_LABELS[k]}: ${a || '(none)'} → ${b}`);
      });
      const invKey = l => (l || []).map(r => r.registryId || r.wdNumber).join(',');
      if(invKey(original.relatedInvoices) !== invKey(rec.relatedInvoices)) changes.push('Related invoices: ' + ((rec.relatedInvoices || []).map(refLabel).join(', ') || '(none)'));
      const ckKey = l => JSON.stringify((l || []).map(c => [c.text, !!c.done]));
      if(ckKey(original.checklist) !== ckKey(rec.checklist)) changes.push(`Checklist updated (${(rec.checklist || []).filter(c => c.done).length}/${(rec.checklist || []).length} done)`);
      Object.assign(rec, f);
      rec.status = original.status;
      if(changes.length) rec.updates.push(autoEntry('Edited — ' + changes.join('; ')));
      applyStatus(rec, f.status);
      if(!changes.length && rec.status === original.status){ dirty = false; closeModal(true); return; }
      rec.updatedAt = now;
    }

    saving = true;
    const btn = $('#tkSaveBtn'); btn.disabled = true; btn.textContent = 'Saving…';
    const ok = await persist(rec, isNewDraft);
    saving = false; btn.disabled = false; btn.textContent = isNewDraft ? 'Create Task' : 'Save Changes';
    if(!ok) return;
    if(isNewDraft) tasks().push(rec);
    else { const i = tasks().findIndex(t => t.id === rec.id); if(i !== -1) tasks()[i] = rec; }
    dirty = false;
    closeModal(true);
    afterChange();
  }

  async function deleteTask(){
    if(!draft || isNewDraft) return;
    if(!confirm(`Delete the task "${draft.title}"? This cannot be undone.`)) return;
    try{ await DB.deleteTask(draft.id); }
    catch(e){ alert('The task could not be deleted from Google Sheets.\n\n' + ((e && e.message) || e)); return; }
    state.tasks = tasks().filter(t => t.id !== draft.id);
    closeModal(true);
    afterChange();
  }

  function navigate(step){
    if(!draft) return;
    const idx = navList.indexOf(draft.id);
    if(idx === -1 || navList.length < 2) return;
    const nextId = navList[(idx + step + navList.length) % navList.length];
    if(!confirmDiscard()) return;
    dirty = false;
    openTask(nextId, navList.map(x => ({ id: x })));
  }

  // ---------- reload / export ----------
  async function reload(){
    const btn = $('#tkReloadBtn'); if(btn){ btn.disabled = true; btn.textContent = 'Loading…'; }
    try{ state.tasks = await DB.getTasks(); render(); if(typeof renderRegistries === 'function') renderRegistries(); }
    catch(e){
      const msg = (e && e.message) || String(e);
      alert('Could not load tasks from Google Sheets.\n\n' + msg + (/Sheet not found/i.test(msg) ? '\n\nCreate a tab named exactly "Tasks" in the Google Sheet (with "id" in cell A1).' : ''));
    }
    if(btn){ btn.disabled = false; btn.textContent = '↻ Reload'; }
  }

  function exportExcel(){
    if(!(window.XLSX && typeof XLSX === 'object')){ alert('Excel export library not found. Please reload the page.'); return; }
    const list = lastVisible.length ? lastVisible : sorted(filtered());
    if(!list.length){ alert('There are no tasks to export with the current filters.'); return; }
    const font = { name: 'Calibri', sz: 11 };
    const header = { font: Object.assign({}, font, { bold: true, color: { rgb: 'FFFFFF' } }), fill: { fgColor: { rgb: '0B74DE' } }, alignment: { horizontal: 'center', vertical: 'center' } };
    const info = { font, alignment: { vertical: 'top', wrapText: true } };
    const c = (v, s) => ({ v: v === undefined || v === null ? '' : v, t: 's', s });
    const headers = ['Title', 'Category', 'Priority', 'Status', 'Assigned To', 'Due Date', 'Related Invoices', 'Description', 'Checklist', 'Updates', 'Created', 'Created By', 'Completed'];
    const aoa = [[c(`Task Tracker — ${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`, { font: Object.assign({}, font, { bold: true, sz: 16, color: { rgb: '0B74DE' } }) })], headers.map(h => c(h, header))];
    list.forEach(t => aoa.push([
      t.title, t.category, t.priority, t.status, userLabel(t.assignee), formatDate(t.dueDate),
      (t.relatedInvoices || []).map(r => refLabel(r) + (r.supplier ? ' (' + r.supplier + ')' : '')).join('\n'),
      t.description,
      (t.checklist || []).map(x => (x.done ? '☑ ' : '☐ ') + x.text).join('\n'),
      (t.updates || []).filter(u => u.type !== 'auto').map(u => `${fmtStamp(u.timestamp)} — ${u.user}: ${u.text}`).join('\n'),
      fmtStamp(t.createdAt), t.createdBy, t.completedAt ? fmtStamp(t.completedAt) : ''
    ].map(v => c(v, info))));
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [40, 18, 10, 12, 18, 12, 28, 50, 36, 60, 18, 18, 18].map(w => ({ wch: w }));
    ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: headers.length - 1 } }];
    ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 1, c: 0 }, e: { r: 1 + list.length, c: headers.length - 1 } }) };
    ws['!freeze'] = { xSplit: 0, ySplit: 2, topLeftCell: 'A3', activePane: 'bottomLeft' };
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Tasks');
    try{ XLSX.writeFile(wb, `Task_Tracker_${isoToday()}.xlsx`); }catch(e){ alert('Failed to save Excel: ' + ((e && e.message) || e)); }
  }

  // ---------- public API (used by app.js) ----------
  // Invoices tab asks this once per invoice row — an index (by registry id and WD number) is
  // built once and rebuilt only when the task list changes, instead of scanning every task
  // for every invoice.
  let _invIndex = null, _invIndexSrc = null, _invIndexLen = -1;
  function invalidateInvoiceIndex(){ _invIndex = null; }
  function openTasksForRegistry(r){
    if(!r) return [];
    const list = tasks();
    if(!_invIndex || _invIndexSrc !== list || _invIndexLen !== list.length){
      _invIndex = new Map(); _invIndexSrc = list; _invIndexLen = list.length;
      const put = (k, t) => { if(!k) return; if(!_invIndex.has(k)) _invIndex.set(k, []); if(_invIndex.get(k).indexOf(t) === -1) _invIndex.get(k).push(t); };
      list.filter(isOpen).forEach(t => (t.relatedInvoices || []).forEach(ref => { put('id:' + (ref.registryId || ''), t); put('wd:' + norm(ref.wdNumber), t); }));
    }
    const out = (_invIndex.get('id:' + (r.id || '')) || []).slice();
    if(norm(r.wdNumber)) (_invIndex.get('wd:' + norm(r.wdNumber)) || []).forEach(t => { if(out.indexOf(t) === -1) out.push(t); });
    return out;
  }
  function openTaskFromOutside(taskId, list){
    const tab = document.querySelector('.tab[data-tab="tasks"]');
    if(tab) tab.click();
    openTask(taskId, list);
  }
  window.TaskTracker = { render, openTask: openTaskFromOutside, openNew, openTasksForRegistry, reload };

  // ---------- wiring ----------
  function wire(){
    if(!$('#tasks')) return;
    $('#tkNewBtn').addEventListener('click', () => openNew());
    $('#tkReloadBtn').addEventListener('click', reload);
    $('#tkExportBtn').addEventListener('click', exportExcel);
    let searchTimer = null;
    $('#tkSearch').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(render, 150); });
    ['#tkFilterStatus', '#tkFilterPriority', '#tkFilterCategory', '#tkFilterAssignee'].forEach(s => $(s).addEventListener('change', () => { quick = ''; render(); }));
    document.querySelectorAll('.tk-view-toggle button').forEach(b => b.addEventListener('click', () => { setView(b.dataset.view); if(b.dataset.view === 'board') quick = ''; render(); }));
    const tab = document.querySelector('.tab[data-tab="tasks"]');
    if(tab) tab.addEventListener('click', render);

    // modal
    $('#tkCloseBtn').addEventListener('click', () => closeModal());
    $('#tkCancelBtn').addEventListener('click', () => closeModal());
    const backdrop = modal().querySelector('.modal-backdrop');
    if(backdrop) backdrop.addEventListener('click', () => closeModal());
    $('#tkSaveBtn').addEventListener('click', saveModal);
    $('#tkDeleteBtn').addEventListener('click', deleteTask);
    $('#tkPrevBtn').addEventListener('click', () => navigate(-1));
    $('#tkNextBtn').addEventListener('click', () => navigate(1));
    ['#tkTitle', '#tkDescription', '#tkDueDate'].forEach(s => $(s).addEventListener('input', markDirty));
    ['#tkCategory', '#tkPriority', '#tkStatus', '#tkAssignee', '#tkDueDate'].forEach(s => $(s).addEventListener('change', markDirty));
    $('#tkTitle').addEventListener('keydown', e => { if(e.key === 'Enter'){ e.preventDefault(); saveModal(); } });
    $('#tkChecklistAddBtn').addEventListener('click', addChecklistItem);
    $('#tkChecklistInput').addEventListener('keydown', e => { if(e.key === 'Enter'){ e.preventDefault(); addChecklistItem(); } });
    $('#tkUpdateAddBtn').addEventListener('click', postUpdate);
    $('#tkUpdateInput').addEventListener('keydown', e => { if(e.key === 'Enter' && (e.ctrlKey || e.metaKey)){ e.preventDefault(); postUpdate(); } });
    $('#tkShowAutoUpdates').addEventListener('change', renderUpdates);

    const inv = $('#tkInvoiceSearch');
    inv.addEventListener('input', showInvoiceResults);
    inv.addEventListener('focus', showInvoiceResults);
    inv.addEventListener('blur', () => setTimeout(() => { if(document.activeElement !== inv) hideInvoiceResults(); }, 120));
    inv.addEventListener('keydown', e => {
      const box = $('#tkInvoiceResults');
      if(e.key === 'ArrowDown' || e.key === 'ArrowUp'){
        if(!resultRegs.length) return;
        e.preventDefault();
        resultHl = (resultHl + (e.key === 'ArrowDown' ? 1 : -1) + resultRegs.length) % resultRegs.length;
        box.querySelectorAll('[data-i]').forEach(el => el.classList.toggle('hl', Number(el.dataset.i) === resultHl));
      } else if(e.key === 'Enter'){
        e.preventDefault();
        if(resultHl >= 0) pickInvoice(resultHl);
      } else if(e.key === 'Escape'){
        e.stopPropagation(); hideInvoiceResults();
      }
    });

    document.addEventListener('keydown', e => {
      const m = modal();
      if(e.key === 'Escape' && m && m.style.display !== 'none') closeModal();
    });

    setView(view);
    render();
  }
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
})();
