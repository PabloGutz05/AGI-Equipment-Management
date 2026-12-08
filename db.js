// db.js — Google Sheets Database Layer for AGI Vehicle Lease Management
const DB_URL = 'https://script.google.com/macros/s/AKfycbzA6ZjiyL83Yt6pWJFQRfGm7QCwNsWFczQPyATIbvdXR2bMf2IyhHZ3viXhuVMnj1D5Ag/exec';
const DB_SECRET = 'AGI_EQP_2026_s3cur3key';

// The Invoice Tracking sheet's header row uses the exact human-readable labels shown in the
// app (spaces and all), unlike every other sheet here which uses short camelCase headers —
// this maps between the two so the rest of the app can keep using normal camelCase fields.
const INVOICE_TRACKING_FIELD_MAP = {
  supplier: 'Supplier',
  lease: 'Lease',
  unitsInDispute: 'Units in Dispute',
  supplierInvoiceDoc: 'Supplier Invoice Doc',
  invoiceAmount: 'Invoice Amount',
  amountInDispute: 'Amount in Dispute',
  amountDue: 'Amount Due',
  wdInvoiceNum: 'WD Invoice Num',
  wdInvoiceDate: 'WD Invoice Date',
  invoiceStatus: 'Invoice Status',
  paymentStatus: 'Payment Status',
  fromDate: 'From Date',
  toDate: 'To Date',
  costCenter: 'Cost Center',
  descriptionOfIssue: 'Description of Issue',
  request: 'Request',
  status: 'Status',
  // New column — auto-created in Sheets on first save (ensureHeaders adds any missing header
  // automatically, same as how "leases"/"unitDetails" were added to the invoices sheet). Holds
  // the per-unit Amount in Dispute/Amount Due breakdown; Invoice Amount/Amount in Dispute/
  // Amount Due on the record itself are just the totals rolled up from this array.
  unitAmountDetails: 'Unit Amount Details',
  // The binnacle — without this the log only ever lives in the in-memory session and is lost
  // on reload.
  log: 'Log',
  // When this invoice was first added to dispute tracking, and which accrual month was open at
  // that moment ("YYYY-MM"). The Accruals Deliverable's "Invoices in Dispute" tab lists entries
  // stamped with the open month as "New Disputes"; once that month closes they fall into the
  // Carried Over list. Records from before these columns existed have them blank and are
  // always treated as carried over.
  disputeAddedDate: 'Dispute Added Date',
  disputeAccrualMonth: 'Dispute Accrual Month'
};

const INVOICE_TRACKING_JSON_FIELDS = ['unitsInDispute', 'lease', 'unitAmountDetails', 'log'];

// Task Tracker fields saved as JSON text (see DB.taskToSheetRow / taskFromSheetRow).
const TASK_JSON_FIELDS = ['relatedInvoices', 'checklist', 'updates'];

// Google Sheets rejects any single cell over 50,000 characters. A registry's per-unit JSON
// columns grow with unit count — a 77-unit quarterly invoice's "periods" alone is ~60,000 — so
// these columns are split across continuation columns ("periods__2", "periods__3", ...) when
// they don't fit, and joined back on read. Anything that fits is written exactly as before
// (one cell, no continuation columns), so smaller invoices are unaffected.
const REGISTRY_SPLIT_FIELDS = ['unitDetails', 'periods'];
const REGISTRY_CELL_CHUNK = 45000;
const REGISTRY_MAX_CHUNKS = 6;

function _invoiceTrackingToSheetRow(record){
  const out = { id: record.id || '' };
  Object.keys(INVOICE_TRACKING_FIELD_MAP).forEach(key => {
    const header = INVOICE_TRACKING_FIELD_MAP[key];
    let v = record[key];
    if(INVOICE_TRACKING_JSON_FIELDS.indexOf(key) !== -1) v = Array.isArray(v) ? JSON.stringify(v) : (v || '[]');
    out[header] = v !== undefined && v !== null ? v : '';
  });
  return out;
}

function _invoiceTrackingFromSheetRow(row){
  const rec = { id: String(row.id || '') };
  Object.keys(INVOICE_TRACKING_FIELD_MAP).forEach(key => {
    const header = INVOICE_TRACKING_FIELD_MAP[key];
    let v = row[header];
    if(INVOICE_TRACKING_JSON_FIELDS.indexOf(key) !== -1){ const parsed = DB.parseField(v); rec[key] = Array.isArray(parsed) ? parsed : []; }
    else rec[key] = v !== undefined && v !== null ? String(v) : '';
  });
  rec.disputeAccrualMonth = _sheetMonthKey(rec.disputeAccrualMonth);
  return rec;
}

// Google Sheets turns text like "2026-10" into a date (Oct 1) when it's written, which then
// reads back as "2026-10-01". Month keys ("YYYY-MM") are normalized on read so either form works.
function _sheetMonthKey(v){
  const s = String(v === undefined || v === null ? '' : v).trim();
  const m = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(s);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}` : s;
}
// Text starting with = + - @ is taken by Sheets as a formula (e.g. "- email supplier" becomes
// #ERROR!). A leading apostrophe stores it as plain text; Sheets returns it without the
// apostrophe. Real numbers ("-200.00") are left alone so they stay numbers.
function _sheetSafeText(v){
  if(typeof v !== 'string' || !/^[=+\-@]/.test(v)) return v;
  return (v.trim() !== '' && !isNaN(Number(v))) ? v : "'" + v;
}
function _sheetSafeRow(row){
  const out = {};
  Object.keys(row).forEach(k => { out[k] = _sheetSafeText(row[k]); });
  return out;
}

const DB = {

  // 60s (was 30s): measured directly against the live backend, a single "Manual Coverage"
  // fetch alone took up to ~34.5s under real contention (every request — read or write, from
  // any operator — serializes through one global Apps Script lock), so 30s was already too
  // tight for the current data volume and was throwing "Request timed out" on ordinary page
  // loads, not just under unusual load. This is the default for every DB.get/DB.post call that
  // doesn't pass its own ms — including loadAll()'s initial fetch — so it's deliberately
  // generous rather than tuned to today's exact worst case, since that sheet keeps growing.
  _fetchWithTimeout(fetchPromise, ms = 60000) {
    return Promise.race([
      fetchPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Request timed out after ' + (ms/1000) + 's — Google Sheets may be unavailable')), ms)
      )
    ]);
  },

  async _parseResponse(res) {
    const text = await res.text();
    if(text.trim().startsWith('<')){
      // Almost always transient: measured against the live backend, the first requests after the
      // spreadsheet has sat idle (typically the first load of the day) take 55-78s and come back
      // as Google's own 404 HTML page, then the very same requests succeed in 2-3s minutes
      // later with nothing redeployed. The old wording here sent operators off to recreate a
      // deployment that was never actually broken.
      throw new Error(
        'Google Sheets devolvió una página de error en lugar de datos.\n\n' +
        'Normalmente es temporal (Google está ocupado o todavía abriendo la hoja de cálculo) — ' +
        'espera un momento y vuelve a intentar.\n\n' +
        'Solo si sigue fallando durante varios minutos: abre el Apps Script → Deploy → Manage ' +
        'deployments y verifica que el deployment esté activo y con acceso "Anyone".'
      );
    }
    let data;
    try { data = JSON.parse(text); }
    catch(e) { throw new Error('Respuesta inválida de Google Sheets: ' + text.slice(0, 120)); }
    if(!data.success) throw new Error(data.error || 'DB error');
    return data.data;
  },

  // timeoutMs lets a caller override the default 30s client-side timeout — the "Manual
  // Coverage"/"Accruals" bulk actions read and rewrite their entire sheet in one pass server
  // side, so as those sheets grow (Manual Coverage stores one row per manually-covered day per
  // unit, so it's the one that grows fastest), that single request genuinely takes longer,
  // even though nothing is actually wrong. Without a longer allowance here, the client gives up
  // and reports a (silent, console-only) failure while Apps Script keeps running in the
  // background and completes the write moments later — which looks exactly like "the delete
  // didn't take" if the operator refreshes in that window, when it actually just hadn't
  // finished yet.
  async post(payload, timeoutMs) {
    const res = await DB._fetchWithTimeout(fetch(DB_URL, {
      method: 'POST',
      body: JSON.stringify({...payload, secret: DB_SECRET}),
      headers: { 'Content-Type': 'text/plain' }
    }), timeoutMs);
    return DB._parseResponse(res);
  },

  // timeoutMs mirrors DB.post's own override param (same reasoning: as a sheet grows, a plain
  // full-sheet read genuinely takes longer even though nothing is wrong) — added specifically
  // because "Manual Coverage" 's getAll measured at ~46s / ~21MB / ~160,000 rows against the live
  // backend (one row per manually-covered DAY per unit), which sits right at — and under any
  // real contention, past — the 60s default below.
  async get(params, timeoutMs) {
    const url = DB_URL + '?' + new URLSearchParams({...params, secret: DB_SECRET}).toString();
    const res = await DB._fetchWithTimeout(fetch(url), timeoutMs);
    return DB._parseResponse(res);
  },

  // Retries a GET once before giving up. Every request this Apps Script backend handles
  // serializes through one global lock (see AppsScript_fixed.gs's handleRequest) — a request
  // that arrives while another is mid-flight either waits up to 30s for that lock or comes back
  // "Server is busy", and either way DB.get() above throws. That's transient, ordinary
  // contention (most likely right after a redeploy sends many open tabs reloading within the
  // same few seconds, or simply several operators active at once) — not a sign the requested
  // sheet is actually empty. Used for "Manual Coverage" specifically: that sheet stores one row
  // per manually-covered day per unit (the fastest-growing sheet in this app), so its getAll
  // keeps getting slower and a lock-busy/timeout hit on it keeps getting more likely over time —
  // and loadAll() below has no prior in-memory data to fall back on for the very first load, so a
  // single failed attempt there was being silently treated as "this unit has no manually-covered
  // days at all", reverting it back into the Accruals missing-periods checklist even though nothing
  // about its actual coverage had changed. timeoutMs is forwarded to DB.get on every attempt —
  // callers with a known-heavy request (Manual Coverage) pass a longer one than the 60s default.
  // onRetry(nextAttempt, attempts), if given, is called right before each re-attempt so the
  // caller can tell the operator what's happening instead of leaving a silent spinner.
  async _getWithRetries(params, attempts = 2, delayMs = 2000, timeoutMs, onRetry) {
    let lastErr;
    for(let i = 0; i < attempts; i++){
      try { return await DB.get(params, timeoutMs); }
      catch(e){
        lastErr = e;
        // These come from our own backend's JSON and will fail identically every time —
        // retrying just delays the real error.
        if(/Sheet not found|Unauthorized|Unknown action/.test(e.message || '')) break;
        if(i < attempts - 1){
          if(onRetry) onRetry(i + 2, attempts);
          await new Promise(r => setTimeout(r, delayMs));
        }
      }
    }
    throw lastErr;
  },

  // Groups parsed Manual Coverage rows by normalized unitId (trimmed, lowercased — the same
  // match the rest of the app uses) in one pass. Filtering the full row list once per unit
  // instead meant ~750 units x ~207,000 rows = ~155 million string comparisons on every load
  // and every auto-refresh cycle that includes this sheet.
  _groupManualCoverageByUnit(rows) {
    const byUnit = new Map();
    rows.forEach(mc => {
      const key = mc.unitId.trim().toLowerCase();
      const list = byUnit.get(key);
      if(list) list.push(mc); else byUnit.set(key, [mc]);
    });
    return byUnit;
  },

  async loadAll() {
    // Set inside the Manual Coverage catch below when even the retried fetch fails — surfaced
    // on the returned state (see the `manualCoverageLoadFailed` field at the bottom of this
    // function) so app.js's loadStateFromDB can warn the operator instead of silently letting
    // them trust an Accruals missing-periods checklist that may be wrong for this load.
    let manualCoverageLoadFailed = false;
    try {
      showLoadingOverlay('Loading your data...');
      // Every request below retries on its own instead of one failure sinking the whole
      // Promise.all. The first load of the day is the case this exists for: measured against
      // the live backend, requests made while the spreadsheet is still "cold" took 55-78s and
      // came back as Google's 404 page even for the 9-row users sheet, then succeeded in 2-3s
      // a few minutes later. Before this, any one of those failing meant an error alert and a
      // manual page refresh that restarted all 9 requests (the ~21MB Manual Coverage one
      // included) from scratch. 90s per attempt (not the 60s default) so a slow-but-working
      // cold request gets to finish rather than being abandoned and re-queued behind itself.
      let highestAttempt = 1;
      const onRetry = (attempt, attempts) => {
        if(attempt <= highestAttempt) return;
        highestAttempt = attempt;
        showLoadingOverlay('Google Sheets is taking longer than usual to respond — retrying automatically (attempt ' + attempt + ' of ' + attempts + '). Please don\'t refresh.');
      };
      const load = params => DB._getWithRetries(params, 4, 3000, 90000, onRetry);
      const [registries, units, leases, users, ccCentersRaw, invoiceTrackingRaw, accrualsRaw, manualCoverageRaw, meta, tasksRaw, accrualAdjustmentsRaw] = await Promise.all([
        load({ action: 'getAll', sheet: 'invoices' }),
        load({ action: 'getAll', sheet: 'units' }),
        load({ action: 'getAll', sheet: 'leases' }),
        load({ action: 'getAll', sheet: 'users' }),
        load({ action: 'getAll', sheet: 'ccControl' }),
        // Guarded separately: this sheet is new, and if its tab name doesn't match exactly
        // (case/spacing) the Apps Script throws "Sheet not found" — that used to fail the
        // whole Promise.all and block the entire app from loading over one optional sheet.
        load({ action: 'getAll', sheet: 'Invoice Tracking' }).catch(e => {
          console.warn('Invoice Tracking sheet failed to load (falling back to empty) — verify the tab is named exactly "Invoice Tracking":', e.message);
          return [];
        }),
        load({ action: 'getAll', sheet: 'Accruals' }).catch(e => {
          console.warn('Accruals sheet failed to load (falling back to empty) — verify the tab is named exactly "Accruals":', e.message);
          return [];
        }),
        // Manual coverage used to be a JSON blob column on the units sheet, saved via the same
        // full-record DB.updateUnit() call every other unit edit (comments, status, etc.) also
        // uses — any of those other calls could silently clobber it with a stale snapshot taken
        // before the manual-coverage edit, which is what was making marks disappear after a
        // refresh. Each date is now its own row here, saved/deleted independently of anything
        // else touching the unit.
        // Retried once (see DB._getWithRetries above) before this catch gives up — a failure
        // here doesn't necessarily mean the sheet is empty, just that this particular request
        // hit Apps Script's single-lock contention, so it's worth one more try before treating
        // every unit's manual coverage as gone. 120s timeout (not the 60s default): measured
        // directly against the live backend at ~46s / ~21MB / ~160,000 rows for this one sheet
        // alone, so the 60s default was already being cut close even with nothing else wrong —
        // add any real lock contention on top and it reliably exceeds 60s, which is what was
        // making this fail (and manual coverage revert to "missing") consistently, not just
        // occasionally, once the sheet grew this large.
        DB._getWithRetries({ action: 'getAll', sheet: 'Manual Coverage' }, 2, 2000, 120000, onRetry).catch(e => {
          console.warn('Manual Coverage sheet failed to load after retry (falling back to empty) — verify the tab is named exactly "Manual Coverage":', e.message);
          manualCoverageLoadFailed = true;
          return [];
        }),
        load({ action: 'getMeta' }),
        // Task Tracker (tasks.js). Guarded like the other newer sheets: if the "Tasks" tab
        // doesn't exist yet the app still loads, just with no tasks.
        load({ action: 'getAll', sheet: 'Tasks' }).catch(e => {
          console.warn('Tasks sheet failed to load (falling back to empty) — verify the tab is named exactly "Tasks":', e.message);
          return [];
        }),
        // Developer-only emergency amount adjustments for the Accruals table/deliverable (see
        // "Emergency accrual adjustments" in app.js). Never read by the coverage/Missing
        // Periods/close-month logic. Guarded: a missing tab just means no adjustments.
        load({ action: 'getAll', sheet: 'Accrual Adjustments' }).catch(e => {
          console.warn('Accrual Adjustments sheet failed to load (falling back to empty) — verify the tab is named exactly "Accrual Adjustments":', e.message);
          return [];
        })
      ]);

      const parsedRegistries = registries.map(r => ({
        ...r,
        id: String(r[' '] || r.id || ''),
        seq: Number(r.seq) || 0,
        wdNumber: String(r.wdNumber || ''),
        docNumber: String(r.docNumber || ''),
        category: String(r.category || ''),
        totalAmount: String(r.totalAmount || ''),
        lease: String(r.lease || ''),
        leases: (()=>{ const v = DB.parseField(r.leases); return Array.isArray(v) ? v : []; })(),
        // This one column on the invoices sheet uses a spaced/title-case header ("Invoice
        // Date") rather than the camelCase convention every other column here follows — read
        // from that exact header; saveRegistry/updateRegistry mirror it back out the same way.
        invoiceDate: String(r['Invoice Date'] || r.invoiceDate || ''),
        periodStart: String(r.periodStart || ''),
        periodEnd: String(r.periodEnd || ''),
        submittedDate: String(r.submittedDate || ''),
        createdAt: String(r.createdAt || ''),
        units: DB.parseField(r.units),
        unitDetails: (()=>{ const v = DB.parseField(DB.joinSplitField(r, 'unitDetails')); return Array.isArray(v) ? v : []; })(),
        // Quarterly leases: any additional periods beyond the registry's own (first) period
        // above, each carrying its own From/To dates and its own per-unit unitDetails.
        periods: (()=>{ const v = DB.parseField(DB.joinSplitField(r, 'periods')); return Array.isArray(v) ? v : []; })(),
        // Invoice-level charges not tied to any unit (e.g. one Freight line for the whole
        // invoice). New column — blank on older registries, read as an empty list.
        generalCharges: (()=>{ const v = DB.parseField(r.generalCharges); return Array.isArray(v) ? v : []; })(),
        comments: DB.parseField(r.comments) || []
      }));

      // Manual Coverage sheet: one row per manually-covered date, {id, unitId, date, createdAt}.
      // Grouped by unitId (case/whitespace-insensitive, matching how the rest of the app looks
      // units up) so each unit gets its own plain date-string array (manualCoverageDates, read
      // everywhere coverage is computed) plus a date->rowId map (manualCoverageRowIds, internal
      // bookkeeping only — lets setManualCoverageDate/persistManualCoverage save or delete
      // exactly the right row later without a full-sheet scan).
      const parsedManualCoverage = (Array.isArray(manualCoverageRaw) ? manualCoverageRaw : []).map(mc => ({
        id: String(mc.id || ''),
        unitId: String(mc.unitId || ''),
        date: String(mc.date || ''),
        createdAt: String(mc.createdAt || '')
      }));

      const coverageByUnit = DB._groupManualCoverageByUnit(parsedManualCoverage);
      const parsedUnits = units.map(u => {
        const uidNorm = String(u.unitId || '').trim().toLowerCase();
        const ownCoverage = coverageByUnit.get(uidNorm) || [];
        return {
          ...u,
          id: String(u.id || ''),
          lease: String(u.lease || ''),
          company: String(u.company || ''),
          costCenter: String(u.costCenter || ''),
          spendCategory: String(u.spendCategory || ''),
          supplier: String(u.supplier || ''),
          arrangement: String(u.arrangement || ''),
          invoicing: String(u.invoicing || ''),
          unitId: String(u.unitId || ''),
          monthly: String(u.monthly || ''),
          description: String(u.description || ''),
          notes: String(u.notes || ''),
          status: String(u.status || ''),
          disabledDate: String(u.disabledDate || ''),
          enabledDate: String(u.enabledDate || ''),
          statusHistory: (()=>{ const v = DB.parseField(u.statusHistory); return Array.isArray(v) ? v : []; })(),
          comments: DB.parseField(u.comments) || [],
          overviewComments: DB.parseField(u.overviewComments) || [],
          changeLog: (()=>{ const v = DB.parseField(u.changeLog); return Array.isArray(v) ? v : []; })(),
          manualCoverageDates: ownCoverage.map(r => r.date),
          manualCoverageRowIds: ownCoverage.reduce((acc, r) => { acc[r.date] = r.id; return acc; }, {}),
          createdAt: String(u.createdAt || '')
        };
      });

      const parsedLeases = leases.map(l => ({
        ...l,
        id: String(l.id || ''),
        leaseNumber: String(l.leaseNumber || ''),
        company: String(l.company || ''),
        supplier: String(l.supplier || ''),
        arrangement: String(l.arrangement || ''),
        invoicing: String(l.invoicing || ''),
        notes: String(l.notes || ''),
        status: String(l.status || ''),
        fromDate: String(l.fromDate || ''),
        toDate: String(l.toDate || '')
      }));

      const parsedUsers = users.map(u => ({
        ...u,
        id: String(u.id || ''),
        username: String(u.username || ''),
        password: String(u.password || ''),
        firstName: String(u.firstName || ''),
        lastName: String(u.lastName || ''),
        role: String(u.role || ''),
        createdAt: String(u.createdAt || '')
      }));

      hideLoadingOverlay();
      // Sanitize meta fields to ensure correct types
      const sanitizedMeta = Object.assign(
        { createdAt: new Date().toISOString(), registrySeq: 0 },
        meta
      );
      const stringFields = ['unitSearch','unitOverviewSearch','leaseSearch','leaseOverviewSearch','registrySearch'];
      stringFields.forEach(f => { sanitizedMeta[f] = String(sanitizedMeta[f] || ''); });
      const numFields = ['unitOverviewMonth','unitOverviewYear','leaseOverviewMonth','leaseOverviewYear','registrySeq'];
      numFields.forEach(f => { sanitizedMeta[f] = Number(sanitizedMeta[f]) || 0; });
      const parsedCCCenters = (Array.isArray(ccCentersRaw) ? ccCentersRaw : []).map(c => ({
        ...c,
        id: String(c.id || ''),
        costCenter: String(c.costCenter || ''),
        referenceId: String(c.referenceId || ''),
        company: String(c.company || ''),
        location: String(c.location || ''),
        address: String(c.address || ''),
        createdAt: String(c.createdAt || '')
      }));

      const parsedInvoiceTracking = (Array.isArray(invoiceTrackingRaw) ? invoiceTrackingRaw : []).map(_invoiceTrackingFromSheetRow);

      // Accruals: a period stays "open" (editable, undoable) while accrualMonth/accrualYear
      // are blank; "Close Month Accruals" stamps both and locks it — see accrueCurrentUnit/
      // closeAccrualsMonth in app.js.
      const parsedAccruals = (Array.isArray(accrualsRaw) ? accrualsRaw : []).map(a => ({
        id: String(a.id || ''),
        unitId: String(a.unitId || ''),
        lease: String(a.lease || ''),
        supplier: String(a.supplier || ''),
        costCenter: String(a.costCenter || ''),
        status: String(a.status || ''),
        periodStart: String(a.periodStart || ''),
        periodEnd: String(a.periodEnd || ''),
        days: Number(a.days) || 0,
        accrualMonth: String(a.accrualMonth || ''),
        accrualYear: String(a.accrualYear || ''),
        notAccruable: String(a.notAccruable || ''),
        // Set when an operator picks a specific historical period via the Charge History
        // chart's "Use Block to Accrue" instead of the automatic closest-prior-period pick —
        // see computeAccrualChargeEstimate in app.js.
        overrideSourceFrom: String(a.overrideSourceFrom || ''),
        overrideSourceTo: String(a.overrideSourceTo || ''),
        // Charge/day this record was closed (declared) with — stamped by closeAccrualsMonth and
        // never recomputed, so a closed month's amounts can't drift when newer invoices arrive.
        // Blank while the record is still open.
        closedChargePerDay: Number(a.closedChargePerDay) > 0 ? Number(a.closedChargePerDay) : '',
        // One entry per month a comment was left for this record — { month, year, text,
        // timestamp }. Which entry counts as "this record's current comment" is resolved by
        // getAccrualCommentMonthYear (app.js): a closed record's own stamped accrualMonth/Year,
        // or whichever month is presently open for accruals otherwise.
        accrualComments: (() => { const v = DB.parseField(a.accrualComments); return Array.isArray(v) ? v : []; })(),
        createdAt: String(a.createdAt || '')
      }));

      const arrayFields = ['devCompanies','devRentals','devSuppliers','devPayments','devArrangements','devOtherCharges','devSpendCategories'];
      arrayFields.forEach(f => {
        const v = sanitizedMeta[f];
        if(Array.isArray(v)){ return; } // already parsed
        if(typeof v === 'string' && v.trim().startsWith('[')){
          try{ sanitizedMeta[f] = JSON.parse(v); }catch(e){ sanitizedMeta[f] = []; }
        } else {
          sanitizedMeta[f] = [];
        }
      });

      return {
        invoices: [],
        registries: parsedRegistries,
        units: parsedUnits,
        leases: parsedLeases,
        users: parsedUsers,
        ccCenters: parsedCCCenters,
        invoiceTracking: parsedInvoiceTracking,
        accruals: parsedAccruals,
        tasks: (Array.isArray(tasksRaw) ? tasksRaw : []).map(DB.taskFromSheetRow).filter(t => t.id),
        accrualAdjustments: (Array.isArray(accrualAdjustmentsRaw) ? accrualAdjustmentsRaw : []).map(DB.accrualAdjustmentFromRow).filter(a => a.id),
        comments: {},
        meta: sanitizedMeta,
        manualCoverageLoadFailed
      };
    } catch (e) {
      hideLoadingOverlay();
      throw e;
    }
  },

  async saveAll(state) {
    try {
      await DB.post({ action: 'saveMeta', data: state.meta });
    } catch(e) {
      console.error('DB saveAll error:', e);
    }
  },

  // Splits one JSON string into cell-sized pieces. Every cut lands right before an object's
  // opening "{" (after the separating comma), so no piece can start with a character Sheets
  // would read as a formula or number ("=", "+", "-", digits).
  _splitForCells(str) {
    const chunks = [];
    let rest = str;
    while (rest.length > REGISTRY_CELL_CHUNK) {
      const at = rest.lastIndexOf(',{', REGISTRY_CELL_CHUNK);
      const cut = at > 0 ? at + 1 : REGISTRY_CELL_CHUNK;
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    chunks.push(rest);
    return chunks;
  },

  // Applies the split to an outgoing registry row. A continuation column the row already has
  // (known from the loaded record carrying that header) but no longer needs is blanked, so a
  // shrunken invoice never leaves a stale piece behind. Each continuation column written is
  // also marked on the in-memory record (empty value — only its presence matters) so a later,
  // smaller save of that same record knows to blank it.
  _applyRegistrySplit(data, record) {
    REGISTRY_SPLIT_FIELDS.forEach(field => {
      const chunks = DB._splitForCells(String(data[field] || '[]'));
      if (chunks.length > REGISTRY_MAX_CHUNKS) {
        throw new Error(`This invoice's ${field} data is too large to store in Google Sheets (${chunks.length} cells needed, max ${REGISTRY_MAX_CHUNKS}).`);
      }
      data[field] = chunks[0];
      for (let i = 2; i <= REGISTRY_MAX_CHUNKS; i++) {
        const key = field + '__' + i;
        if (i <= chunks.length) {
          data[key] = chunks[i - 1];
          if (record && !Object.prototype.hasOwnProperty.call(record, key)) record[key] = '';
        }
        else if (record && Object.prototype.hasOwnProperty.call(record, key)) data[key] = '';
        else delete data[key];
      }
    });
    return data;
  },

  // Joins a split registry column back into its JSON string (see REGISTRY_SPLIT_FIELDS). If a
  // stale continuation piece is still in the sheet, the full join won't parse — the longest
  // prefix of pieces that does parse is the real value (a complete JSON array followed by any
  // extra text is never valid, and a cut-short one never is either).
  joinSplitField(row, field) {
    const parts = [row[field]];
    for (let i = 2; i <= REGISTRY_MAX_CHUNKS; i++) {
      const v = row[field + '__' + i];
      if (v === undefined || v === null || v === '') break;
      parts.push(String(v));
    }
    if (parts.length === 1) return row[field];
    for (let n = parts.length; n >= 1; n--) {
      const joined = parts.slice(0, n).join('');
      try { JSON.parse(joined); return joined; } catch (e) { /* try a shorter join */ }
    }
    return row[field];
  },

  async saveRegistry(record) {
    const data = {
      ...record,
      units: Array.isArray(record.units) ? JSON.stringify(record.units) : record.units,
      leases: Array.isArray(record.leases) ? JSON.stringify(record.leases) : (record.leases || '[]'),
      unitDetails: Array.isArray(record.unitDetails) ? JSON.stringify(record.unitDetails) : (record.unitDetails || '[]'),
      periods: Array.isArray(record.periods) ? JSON.stringify(record.periods) : (record.periods || '[]'),
      generalCharges: Array.isArray(record.generalCharges) ? JSON.stringify(record.generalCharges) : (record.generalCharges || '[]'),
      comments: Array.isArray(record.comments) ? JSON.stringify(record.comments) : (record.comments || '[]')
    };
    DB._applyRegistrySplit(data, record);
    // "Invoice Date" is the one column on this sheet with a spaced/title-case header instead
    // of camelCase — write to that exact header, not a new "invoiceDate" column.
    delete data.invoiceDate;
    data['Invoice Date'] = record.invoiceDate || '';
    return DB.post({ action: 'save', sheet: 'invoices', data });
  },

  async updateRegistry(record) {
    const data = {
      ...record,
      units: Array.isArray(record.units) ? JSON.stringify(record.units) : record.units,
      leases: Array.isArray(record.leases) ? JSON.stringify(record.leases) : (record.leases || '[]'),
      unitDetails: Array.isArray(record.unitDetails) ? JSON.stringify(record.unitDetails) : (record.unitDetails || '[]'),
      periods: Array.isArray(record.periods) ? JSON.stringify(record.periods) : (record.periods || '[]'),
      generalCharges: Array.isArray(record.generalCharges) ? JSON.stringify(record.generalCharges) : (record.generalCharges || '[]'),
      comments: Array.isArray(record.comments) ? JSON.stringify(record.comments) : (record.comments || '[]')
    };
    DB._applyRegistrySplit(data, record);
    delete data.invoiceDate;
    data['Invoice Date'] = record.invoiceDate || '';
    return DB.post({ action: 'update', sheet: 'invoices', id: record.id, data });
  },

  async deleteRegistry(id, fallbackMatch) {
    return DB.post({ action: 'delete', sheet: 'invoices', id, fallbackMatch });
  },

  async saveUnit(record) {
    const data = {
      ...record,
      statusHistory: Array.isArray(record.statusHistory) ? JSON.stringify(record.statusHistory) : (record.statusHistory || '[]'),
      comments: Array.isArray(record.comments) ? JSON.stringify(record.comments) : (record.comments || '[]'),
      overviewComments: Array.isArray(record.overviewComments) ? JSON.stringify(record.overviewComments) : (record.overviewComments || '[]'),
      // Unit change log (see appendUnitChangeLog in app.js).
      changeLog: Array.isArray(record.changeLog) ? JSON.stringify(record.changeLog) : (record.changeLog || '[]')
    };
    // Manual coverage now lives entirely in its own "Manual Coverage" sheet (see
    // bulkSaveManualCoverage/bulkDeleteManualCoverage) — never write it back onto the units row here,
    // both to avoid an array value going straight into a Sheets cell and to keep this the one
    // source of truth (see loadAll's comment on why the old blob-column approach lost data).
    delete data.manualCoverageDates;
    delete data.manualCoverageRowIds;
    return DB.post({ action: 'save', sheet: 'units', data });
  },

  async updateUnit(record) {
    const data = {
      ...record,
      statusHistory: Array.isArray(record.statusHistory) ? JSON.stringify(record.statusHistory) : (record.statusHistory || '[]'),
      comments: Array.isArray(record.comments) ? JSON.stringify(record.comments) : (record.comments || '[]'),
      overviewComments: Array.isArray(record.overviewComments) ? JSON.stringify(record.overviewComments) : (record.overviewComments || '[]'),
      // Unit change log (see appendUnitChangeLog in app.js).
      changeLog: Array.isArray(record.changeLog) ? JSON.stringify(record.changeLog) : (record.changeLog || '[]')
    };
    delete data.manualCoverageDates;
    delete data.manualCoverageRowIds;
    return DB.post({ action: 'update', sheet: 'units', id: record.id, data });
  },

  async deleteUnit(id) {
    return DB.post({ action: 'delete', sheet: 'units', id });
  },

  // A single drag can mark/unmark hundreds of dates at once — one network request per date
  // (the old approach) means a wide drag fires that many near-simultaneous requests against
  // Apps Script's single LockService queue and 30s client timeout, and a random subset would
  // silently fail. These batch everything from one Accept into one request each.
  async bulkSaveManualCoverage(records) {
    if (!records || records.length === 0) return { saved: 0 };
    // 120s: "Manual Coverage" holds one row per manually-covered day per unit, so it's grown
    // into the largest sheet by far — bulkSave/bulkDelete against it can legitimately take
    // longer than the default 30s as it keeps growing (see DB.post's comment).
    return DB.post({ action: 'bulkSave', sheet: 'Manual Coverage', data: records }, 120000);
  },
  async bulkDeleteManualCoverage(ids) {
    if (!ids || ids.length === 0) return { deleted: 0 };
    return DB.post({ action: 'bulkDelete', sheet: 'Manual Coverage', ids }, 120000);
  },

  async saveLease(record) {
    return DB.post({ action: 'save', sheet: 'leases', data: record });
  },

  async updateLease(record) {
    return DB.post({ action: 'update', sheet: 'leases', id: record.id, data: record });
  },

  async deleteLease(id) {
    return DB.post({ action: 'delete', sheet: 'leases', id });
  },

  async saveCCCenter(record) {
    return DB.post({ action: 'save', sheet: 'ccControl', data: record });
  },

  async updateCCCenter(record) {
    return DB.post({ action: 'update', sheet: 'ccControl', id: record.id, data: record });
  },

  async deleteCCCenter(id) {
    return DB.post({ action: 'delete', sheet: 'ccControl', id });
  },

  async saveInvoiceTracking(record) {
    return DB.post({ action: 'save', sheet: 'Invoice Tracking', data: _invoiceTrackingToSheetRow(record) });
  },

  async updateInvoiceTracking(record) {
    return DB.post({ action: 'update', sheet: 'Invoice Tracking', id: record.id, data: _invoiceTrackingToSheetRow(record) });
  },

  async deleteInvoiceTracking(id) {
    return DB.post({ action: 'delete', sheet: 'Invoice Tracking', id });
  },

  // --- Task Tracker ("Tasks" sheet) ---
  // relatedInvoices / checklist / updates are arrays stored as JSON text in one cell each.
  taskToSheetRow(task) {
    const row = Object.assign({}, task);
    TASK_JSON_FIELDS.forEach(f => { row[f] = JSON.stringify(Array.isArray(task[f]) ? task[f] : []); });
    return _sheetSafeRow(row);
  },
  taskFromSheetRow(row) {
    const t = {};
    Object.keys(row || {}).forEach(k => { if(k) t[k] = String(row[k] === undefined || row[k] === null ? '' : row[k]); });
    TASK_JSON_FIELDS.forEach(f => { const v = DB.parseField(row ? row[f] : ''); t[f] = Array.isArray(v) ? v : []; });
    return t;
  },
  async getTasks() {
    const rows = await DB.get({ action: 'getAll', sheet: 'Tasks' });
    return (Array.isArray(rows) ? rows : []).map(DB.taskFromSheetRow).filter(t => t.id);
  },
  async saveTask(task) {
    return DB.post({ action: 'save', sheet: 'Tasks', data: DB.taskToSheetRow(task) });
  },
  async updateTask(task) {
    return DB.post({ action: 'update', sheet: 'Tasks', id: task.id, data: DB.taskToSheetRow(task) });
  },
  async deleteTask(id) {
    return DB.post({ action: 'delete', sheet: 'Tasks', id });
  },

  // --- Emergency accrual adjustments ("Accrual Adjustments" sheet) ---
  // Plain text columns only. Rows are never deleted — a removed adjustment is "voided" so the
  // sheet keeps a full audit trail of every emergency change.
  accrualAdjustmentFromRow(row) {
    const a = {};
    Object.keys(row || {}).forEach(k => { if(k) a[k] = String(row[k] === undefined || row[k] === null ? '' : row[k]); });
    a.month = _sheetMonthKey(a.month);
    return a;
  },
  async saveAccrualAdjustment(adj) {
    return DB.post({ action: 'save', sheet: 'Accrual Adjustments', data: _sheetSafeRow(adj) });
  },
  async updateAccrualAdjustment(adj) {
    return DB.post({ action: 'update', sheet: 'Accrual Adjustments', id: adj.id, data: _sheetSafeRow(adj) });
  },

  async updateAccrual(record) {
    const data = { ...record, accrualComments: Array.isArray(record.accrualComments) ? JSON.stringify(record.accrualComments) : (record.accrualComments || '[]') };
    return DB.post({ action: 'update', sheet: 'Accruals', id: record.id, data });
  },

  async deleteAccrual(id) {
    return DB.post({ action: 'delete', sheet: 'Accruals', id });
  },
  // A single "Accrue Unit"/undo click can touch several records at once (a unit with more than
  // one open missing period) — batched into one request each, same reasoning as
  // bulkSaveManualCoverage/bulkDeleteManualCoverage.
  async bulkSaveAccruals(records) {
    if (!records || records.length === 0) return { saved: 0 };
    const data = records.map(r => ({ ...r, accrualComments: Array.isArray(r.accrualComments) ? JSON.stringify(r.accrualComments) : (r.accrualComments || '[]') }));
    return DB.post({ action: 'bulkSave', sheet: 'Accruals', data }, 120000);
  },
  async bulkDeleteAccruals(ids) {
    if (!ids || ids.length === 0) return { deleted: 0 };
    return DB.post({ action: 'bulkDelete', sheet: 'Accruals', ids }, 120000);
  },

  async saveUser(record) {
    return DB.post({ action: 'save', sheet: 'users', data: record });
  },

  async updateUser(record) {
    return DB.post({ action: 'update', sheet: 'users', id: record.id, data: record });
  },

  async deleteUser(id) {
    return DB.post({ action: 'delete', sheet: 'users', id });
  },

  parseField(val) {
    if (Array.isArray(val)) return val;
    if (typeof val === 'object' && val !== null) return val;
    if (typeof val === 'string' && (val.startsWith('[') || val.startsWith('{'))) {
      try { return JSON.parse(val); } catch(e) { return []; }
    }
    return val;
  }
};

// --- Loading overlay ---
function showLoadingOverlay(msg) {
  let overlay = document.getElementById('dbLoadingOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'dbLoadingOverlay';
    overlay.style.cssText = `
      position:fixed; top:0; left:0; width:100%; height:100%;
      background:rgba(15,23,42,0.85); display:flex; flex-direction:column;
      align-items:center; justify-content:center; z-index:99999;
      font-family:Arial,sans-serif; color:white;
    `;
    overlay.innerHTML = `
      <img src="AGILogo.jpg" style="height:60px;margin-bottom:24px;opacity:0.9" onerror="this.style.display='none'">
      <div style="font-size:22px;font-weight:600;margin-bottom:12px">AGI Vehicle Lease Management</div>
      <div id="dbLoadingMsg" style="font-size:15px;opacity:0.8;margin-bottom:24px">${msg}</div>
      <div style="width:200px;height:4px;background:rgba(255,255,255,0.2);border-radius:2px;overflow:hidden">
        <div id="dbLoadingBar" style="height:100%;width:30%;background:#3b82f6;border-radius:2px;animation:dbSlide 1.2s ease-in-out infinite"></div>
      </div>
      <style>@keyframes dbSlide{0%{transform:translateX(-100%)}100%{transform:translateX(700%)}}</style>
    `;
    document.body.appendChild(overlay);
  } else {
    document.getElementById('dbLoadingMsg').textContent = msg;
    overlay.style.display = 'flex';
  }
}

function hideLoadingOverlay() {
  const overlay = document.getElementById('dbLoadingOverlay');
  if (overlay) overlay.style.display = 'none';
}
