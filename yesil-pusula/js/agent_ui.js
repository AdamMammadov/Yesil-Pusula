/* Yeşil Pusula CBAM Agent - browser side. Keeps the session state, sends one step at a time to
   /api/agent and renders the conversation, the approval cards, the log and the result. */
(function () {
  'use strict';

  var API = 'api/agent';
  var SAMPLES = ['elektrik_2026_ocak-kasim.pdf', 'IMG_20270104_elektrik_aralik.jpg', 'dogalgaz_2026_Q1.pdf', 'dogalgaz_2026_Q2.pdf',
    'dogalgaz_2026_Q3.pdf', 'dogalgaz_2026_Q4.pdf', 'tarama_0042.pdf', 'motorin_filo_karti_2026.pdf',
    'billet_supplier_declaration_H1.pdf', 'production_export_2026.xlsx'];
  var MAX_FILE_B64 = 2600000;

  var S;
  function fresh() { S = { state: null, history: [], docs: [], files: {}, log: [], busy: false, runMs: 0, mode: S ? S.mode : null, model: S ? S.model : null, started: false }; }
  fresh();

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }
  function fmt(n, d) { return Number(n).toLocaleString('en-US', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }); }
  function eur(n) { return '€' + fmt(n, 0); }
  function f3(n) { return Number(n).toFixed(3); }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* ---------- files ---------- */
  function mimeOf(name) {
    var x = name.toLowerCase().split('.').pop();
    return { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', xlsx: 'sheet', xls: 'sheet', csv: 'text/csv' }[x] || 'application/octet-stream';
  }
  function b64(blob) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(String(fr.result).split(',')[1]); };
      fr.onerror = rej;
      fr.readAsDataURL(blob);
    });
  }
  function shrinkImage(blob) {
    return new Promise(function (res) {
      var img = new Image(), url = URL.createObjectURL(blob);
      img.onload = function () {
        var k = Math.min(1, 1600 / Math.max(img.width, img.height));
        if (k === 1 && blob.size < 1200000) { URL.revokeObjectURL(url); return res(blob); }
        var c = document.createElement('canvas');
        c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        c.toBlob(function (b) { URL.revokeObjectURL(url); res(b || blob); }, 'image/jpeg', 0.85);
      };
      img.onerror = function () { URL.revokeObjectURL(url); res(blob); };
      img.src = url;
    });
  }
  async function toPayload(name, blob) {
    var m = mimeOf(name);
    if (m === 'sheet') {
      var wb = XLSX.read(await blob.arrayBuffer(), { type: 'array' });
      var text = wb.SheetNames.map(function (n) { return '# sheet: ' + n + '\n' + XLSX.utils.sheet_to_csv(wb.Sheets[n]); }).join('\n');
      return { mime: 'text/csv', text: text };
    }
    if (m === 'text/csv') return { mime: m, text: await blob.text() };
    if (m.indexOf('image/') === 0) { blob = await shrinkImage(blob); m = blob.type || m; }
    var data = await b64(blob);
    if (data.length > MAX_FILE_B64) throw new Error(name + ' is too large for this demo (max about 2 MB).');
    return { mime: m, data: data };
  }
  async function addFile(name, blob, url) {
    var id = 'd' + S.docs.length;
    var payload = await toPayload(name, blob);
    S.docs.push({ id: id, name: name, mime: payload.mime, url: url || URL.createObjectURL(blob), size: blob.size });
    S.files[id] = payload;
  }
  function pendingFiles() {
    var out = {};
    S.docs.forEach(function (d) {
      var sd = S.state && S.state.documents.find(function (x) { return x.id === d.id; });
      if (!sd || sd.status === 'unread') out[d.id] = S.files[d.id];
    });
    return out;
  }

  /* ---------- server ---------- */
  async function post(body) {
    var payload = JSON.stringify(body);
    for (var attempt = 0; ; attempt++) {
      var r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload });
      var j = null;
      try { j = await r.json(); } catch (e) { /* not JSON */ }
      /* A timed-out step changed nothing on the server, so the same request can be sent again. */
      if ((r.status === 502 || r.status === 504) && attempt < 2) { pushLog({ kind: 'wait', name: 'retry', summary: 'server step timed out, retrying' }); renderLog(); await sleep(1500); continue; }
      if (!r.ok || !j) throw new Error(j && j.error ? j.error : 'server error ' + r.status);
      return j;
    }
  }

  async function run(input) {
    if (S.busy) return;
    setBusy(true);
    var body = { state: S.state, history: S.history, input: input, files: pendingFiles(),
      documents: S.docs.map(function (d) { return { id: d.id, name: d.name, mime: d.mime }; }) };
    try {
      for (var guard = 0; guard < 80; guard++) {
        S.reqStart = Date.now();
        var out = await post(body);
        S.runMs += Date.now() - S.reqStart;
        S.reqStart = null;
        absorb(out);
        if (out.status !== 'continue') break;
        if (out.retry_after) await countdown(out.retry_after);
        body = { state: S.state, history: S.history, input: { type: 'continue' }, files: pendingFiles() };
      }
    } catch (e) {
      addSys('Error: ' + e.message);
      pushLog({ kind: 'err', name: 'error', summary: e.message });
    }
    setBusy(false);
    renderAll();
  }

  async function countdown(sec) {
    var w = working('The model provider asked us to wait ' + sec + ' s (free tier limit)...');
    for (var i = sec; i > 0; i--) { w.lastChild.textContent = 'The model provider asked us to wait ' + i + ' s (free tier limit)...'; await sleep(1000); }
    w.remove();
  }

  function absorb(out) {
    S.state = out.state;
    S.history = out.history;
    (out.log || []).forEach(pushLog);
    if (out.message) addAgent(out.message);
    if (out.status === 'need_input' && out.pending) addQuestion(out.pending);
    if (out.status === 'need_approval' && out.pending) addApproval(out.pending);
    if (out.status === 'done') {
      /* The closing line is built from the engine's result, not from the model's free text,
         so that no number on screen comes from the language model. */
      var rs = S.state.result, a = S.state.artifacts, line = 'Agent finished the task.';
      if (rs) line += ' CBAM cost ' + eur(rs.actual.cost_eur) + ' with actual data vs ' + eur(rs.deflt.cost_eur) + ' with the EU default.';
      if (a.letter_sent) line += ' Supplier data request approved (sending simulated).';
      if (a.report) line += ' EU data file ready to download.';
      addSys(line);
    }
    if (out.status === 'error') addSys('Error: ' + (out.error || 'unknown'));
    $('sayBox').classList.toggle('hidden', !S.started);
    renderAll();
  }

  /* ---------- chat ---------- */
  function chat() { var c = $('chat'); var e = c.querySelector('.empty'); if (e) e.remove(); return c; }
  function scrollChat(node) { node.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
  function addUser(t) { var m = el('div', 'msg user'); m.appendChild(el('span', 'who', 'You')); m.appendChild(document.createTextNode(t)); chat().appendChild(m); scrollChat(m); }
  function addAgent(t) { var m = el('div', 'msg agent'); m.appendChild(el('span', 'who', 'Agent')); m.appendChild(document.createTextNode(t)); chat().appendChild(m); scrollChat(m); }
  function addSys(t) { var m = el('div', 'msg sys', t); chat().appendChild(m); scrollChat(m); }
  var workNode = null;
  function working(t) { var w = el('div', 'working'); w.appendChild(el('span', 'spin')); w.appendChild(el('span', null, t)); chat().appendChild(w); return w; }
  function setBusy(b) {
    S.busy = b;
    if (b && !workNode) workNode = working('Agent is working...');
    if (!b && workNode) { workNode.remove(); workNode = null; }
    ['startBtn', 'sampleBtn', 'demoBtn', 'sayBtn', 'resetBtn'].forEach(function (id) { $(id).disabled = b || ((id === 'startBtn' || id === 'demoBtn' || id === 'sampleBtn') && S.started) || (id === 'startBtn' && !S.docs.length) || ((id === 'startBtn' || id === 'demoBtn') && S.mode === 'unconfigured'); });
    $('fileIn').disabled = b;
  }

  function closeCard(card, label) {
    card.classList.add('done');
    card.querySelectorAll('button, input').forEach(function (b) { b.disabled = true; });
    if (label) card.appendChild(el('div', 'who', label));
  }

  function addQuestion(p) {
    var c = el('div', 'ask');
    c.appendChild(el('span', 'who', 'Agent asks you'));
    c.appendChild(el('div', 'q', p.question));
    var row = el('div', 'row');
    (p.options || []).forEach(function (o) {
      var b = el('button', 'btn sm', o);
      b.type = 'button';
      b.onclick = function () { closeCard(c); addUser(o); run({ type: 'answer', text: o }); };
      row.appendChild(b);
    });
    c.appendChild(row);
    var f = el('div', 'free'), inp = el('input'), sb = el('button', 'btn sm', 'Reply');
    inp.placeholder = 'Or type your answer'; sb.type = 'button';
    function send() { var v = inp.value.trim(); if (!v) return; closeCard(c); addUser(v); run({ type: 'answer', text: v }); }
    sb.onclick = send; inp.onkeydown = function (e) { if (e.key === 'Enter') send(); };
    f.appendChild(inp); f.appendChild(sb); c.appendChild(f);
    chat().appendChild(c); scrollChat(c);
  }

  function addApproval(p) {
    var c = el('div', 'ask approval');
    c.appendChild(el('span', 'who', 'Approval needed'));
    var title = p.action === 'send_supplier_request' ? 'Send this data request to the supplier?' : 'Create the EU data file and the sealed pre-report?';
    c.appendChild(el('div', 'q', title));
    if (p.summary) c.appendChild(el('p', null, p.summary));
    var a = S.state.artifacts;
    if (p.action === 'send_supplier_request' && a.letter_draft) {
      c.appendChild(el('div', 'who', 'To: ' + a.letter_draft.to + ' (sending is simulated in this demo)'));
      c.appendChild(el('pre', null, a.letter_draft.text));
    }
    if (p.action === 'finalize_package' && S.state.result) {
      var r = S.state.result;
      c.appendChild(el('pre', null, 'Embedded emissions: ' + f3(r.embedded) + ' tCO2e/t (95%: ' + f3(r.embedded_lo) + ' to ' + f3(r.embedded_hi) + ')\n' +
        'CBAM cost with actual data: ' + eur(r.actual.cost_eur) + '\nCBAM cost with EU default: ' + eur(r.deflt.cost_eur) + '\nFactor library: see Method page'));
    }
    var row = el('div', 'row');
    var ok = el('button', 'btn primary sm', p.action === 'send_supplier_request' ? 'Approve and send' : 'Approve and create files');
    var no = el('button', 'btn danger sm', 'Reject');
    ok.type = no.type = 'button';
    ok.onclick = function () { closeCard(c, 'You approved'); run({ type: 'approval', decision: 'approve' }); };
    no.onclick = function () { closeCard(c, 'You rejected'); run({ type: 'approval', decision: 'reject', note: 'rejected by user' }); };
    row.appendChild(ok); row.appendChild(no); c.appendChild(row);
    chat().appendChild(c); scrollChat(c);
  }

  /* ---------- log ---------- */
  function pushLog(e) { e.at = new Date().toISOString(); S.log.push(e); }
  function renderLog() {
    var ol = $('log');
    ol.innerHTML = '';
    if (!S.log.length) { var x = el('li', 'empty', 'Nothing yet.'); x.style.border = '0'; x.style.padding = '0'; ol.appendChild(x); }
    S.log.forEach(function (e) {
      var li = el('li', e.error || e.kind === 'err' ? 'err' : e.kind);
      var h = el('div', 'h');
      h.appendChild(el('b', null, e.kind === 'tool' ? e.name + '()' : e.kind === 'model' ? 'model (' + (S.model || 'LLM') + ')' : e.name));
      if (e.ms) h.appendChild(el('span', 'ms', (e.ms / 1000).toFixed(1) + ' s'));
      li.appendChild(h);
      if (e.summary) li.appendChild(el('div', 'sm', e.summary));
      ol.appendChild(li);
    });
    ol.scrollTop = ol.scrollHeight;
    var u = S.state ? S.state.usage : { calls: 0, input_tokens: 0, output_tokens: 0 };
    $('mCalls').textContent = u.calls;
    $('mTok').textContent = fmt(u.input_tokens) + ' / ' + fmt(u.output_tokens);
    $('logBtn').disabled = !S.log.length;
  }

  /* ---------- documents ---------- */
  function docStatus(d) {
    var sd = S.state && S.state.documents.find(function (x) { return x.id === d.id; });
    if (!sd) return { t: S.started ? 'waiting' : 'ready', c: '' };
    if (sd.status === 'error') return { t: 'could not read', c: 'bad' };
    if (sd.status === 'unread') return { t: 'waiting', c: '' };
    if (sd.duplicate_of) return { t: 'duplicate', c: 'warn' };
    if (sd.flags && sd.flags.length) return { t: 'flagged', c: 'bad' };
    var recs = S.state.records.filter(function (r) { return r.doc_id === d.id; });
    if (recs.some(function (r) { return r.status === 'needs_confirmation'; })) return { t: 'to confirm', c: 'warn' };
    if (recs.some(function (r) { return r.status === 'confirmed'; })) return { t: 'confirmed', c: 'read' };
    return { t: 'read', c: 'read' };
  }
  function renderDocs() {
    var ul = $('docList');
    ul.innerHTML = '';
    S.docs.forEach(function (d) {
      var li = el('li');
      var ext = d.name.split('.').pop().toUpperCase().slice(0, 4);
      li.appendChild(el('span', 'ic', ext));
      var nm = el('div', 'nm');
      var a = el('a', null, d.name); a.href = d.url; a.target = '_blank'; a.rel = 'noopener';
      nm.appendChild(a);
      var sd = S.state && S.state.documents.find(function (x) { return x.id === d.id; });
      var n = S.state ? S.state.records.filter(function (r) { return r.doc_id === d.id; }).length : 0;
      nm.appendChild(el('small', null, sd && sd.extraction ? sd.extraction.doc_type.replace(/_/g, ' ') + (n ? ' · ' + plural(n, 'value') : '') : fmt(d.size / 1024) + ' KB'));
      li.appendChild(nm);
      var st = docStatus(d);
      li.appendChild(el('span', 'st ' + st.c, st.t));
      ul.appendChild(li);
    });
    $('startBtn').disabled = S.busy || S.started || !S.docs.length || S.mode === 'unconfigured';
  }

  /* ---------- result ---------- */
  function kpi(cls, label, value, sub) {
    var k = el('div', 'kpi ' + cls);
    k.appendChild(el('div', 'l', label)); k.appendChild(el('div', 'v', value)); if (sub) k.appendChild(el('div', 's', sub));
    return k;
  }
  function renderResult() {
    var st = S.state, box = $('res');
    $('resCard').classList.toggle('hidden', !(st && (st.result || st.monthly)));
    if (!st) return;
    box.innerHTML = '';
    var r = st.result;
    if (r) {
      var k = el('div', 'kpis');
      k.appendChild(kpi('', 'Embedded emissions', r.embedded + ' t/t', '95% range ' + f3(r.embedded_lo) + ' to ' + f3(r.embedded_hi) + ' tCO2e/t'));
      k.appendChild(kpi('act', 'CBAM cost, actual data', eur(r.actual.cost_eur), fmt(r.inputs.export_t) + ' t exported, ' + r.inputs.year));
      k.appendChild(kpi('def', 'CBAM cost, EU default', eur(r.deflt.cost_eur), 'default ' + r.default_value + ' + ' + Math.round(r.markup * 100) + '% mark-up'));
      k.appendChild(kpi('sav', 'Saving with actual data', eur(r.saving_eur), Math.round(r.saving_eur / r.deflt.cost_eur * 100) + '% lower than default'));
      box.appendChild(k);
      var bars = el('div', 'bars'), max = Math.max(r.deflt.cost_eur, r.actual.cost_eur, 1);
      [['With EU default values', r.deflt.cost_eur, 'var(--def)'], ['With actual data (agent)', r.actual.cost_eur, 'var(--act)']].forEach(function (b) {
        var row = el('div', 'bar'), tr = el('div', 'tr'), fl = el('div', 'fl');
        fl.style.width = Math.max(1, b[1] / max * 100) + '%'; fl.style.background = b[2];
        tr.appendChild(fl);
        row.appendChild(el('span', null, b[0])); row.appendChild(tr); row.appendChild(el('span', 'num', eur(b[1])));
        bars.appendChild(row);
      });
      box.appendChild(bars);
      if (r.inputs.q_pre === 'estimate') box.appendChild(el('div', 'cav', 'Supplier emissions data covers only part of the year. The other months use the same value as a provisional estimate, so the uncertainty range is wider until the supplier replies.'));
    }
    if (st.monthly) {
      box.appendChild(el('h3', null, 'Monthly data ' + st.monthly.year + ' (from the documents, after checks)'));
      var wrap = el('div', 'scroll'), t = el('table', 'm');
      var head = el('tr');
      ['Month', 'Production t', 'Export EU t', 'Electricity MWh', 'Gas m³', 'Diesel L', 'Billets t'].forEach(function (h) { head.appendChild(el('th', null, h)); });
      t.appendChild(head);
      var flagged = st.monthly.anomalies.map(function (a) { return a.month; });
      st.monthly.rows.forEach(function (row, i) {
        var m = st.monthly.months[i], tr = el('tr', flagged.indexOf(m) > -1 ? 'flag' : '');
        [m, fmt(row.production_t, 1), fmt(row.export_t, 1), fmt(row.electricity_mwh, 1), fmt(row.gas_m3), fmt(row.diesel_l), fmt(row.precursor_t, 1)].forEach(function (v) { tr.appendChild(el('td', null, v)); });
        t.appendChild(tr);
      });
      var tt = st.monthly.totals, tot = el('tr');
      ['Total', fmt(tt.production_t, 1), fmt(tt.export_t, 1), fmt(tt.electricity_mwh, 1), fmt(tt.gas_m3), fmt(tt.diesel_l), fmt(tt.precursor_t, 1)].forEach(function (v) { var td = el('td', null, v); td.style.fontWeight = '700'; tot.appendChild(td); });
      t.appendChild(tot);
      wrap.appendChild(t); box.appendChild(wrap);
      if (st.monthly.notes.length) box.appendChild(el('p', 'sub', 'Multi-month bills are split across months by production; annual totals are unchanged.'));
    }
    if (st.roadmap) {
      box.appendChild(el('h3', null, 'Reduction options (engine library, first-year figures)'));
      var ul = el('ul', 'measures');
      st.roadmap.measures.slice(0, 3).forEach(function (m) {
        var li = el('li');
        var left = el('div'); left.appendChild(el('div', null, m.measure)); left.appendChild(el('small', null, 'CBAM-relevant cut ' + fmt(m.cbam_relevant_t, 1) + ' tCO2e/yr'));
        var right = el('div'); right.style.textAlign = 'right';
        right.appendChild(el('div', null, m.payback_years === null ? 'no payback' : (m.payback_years === 0 ? 'no investment' : m.payback_years + ' yr payback')));
        right.appendChild(el('small', null, 'capex ' + eur(m.capex_eur)));
        li.appendChild(left); li.appendChild(right); ul.appendChild(li);
      });
      box.appendChild(ul);
      box.appendChild(el('p', 'sub', 'Using actual data instead of EU defaults saves about ' + eur(st.roadmap.projection.cumulative_saving_eur) + ' over 2026-2034 at today\'s certificate price. Assumptions: ' + st.roadmap.assumptions + '.'));
    }
    var a = st.artifacts, dl = el('div', 'row');
    dl.style.marginTop = '14px';
    if (a.eu_rows) { var b1 = el('button', 'btn primary sm', 'Download EU data file (.xlsx)'); b1.type = 'button'; b1.onclick = downloadXlsx; dl.appendChild(b1); }
    if (a.letter_draft) { var b2 = el('button', 'btn sm', 'Download supplier letter (.txt)'); b2.type = 'button'; b2.onclick = function () { save(a.letter_draft.text, 'supplier_data_request.txt', 'text/plain'); }; dl.appendChild(b2); }
    if (dl.childNodes.length) box.appendChild(dl);
    if (a.report) box.appendChild(el('p', 'sub', 'Pre-report sealed with SHA-256 ' + a.report.sha256.slice(0, 16) + '... · factor library ' + a.report.factor_version + ' · status: ' + a.report.status + '.'));
    else if (r) box.appendChild(el('p', 'sub', 'The EU data file is created only after you approve it.'));
  }

  function save(text, name, type) {
    var url = URL.createObjectURL(new Blob([text], { type: type }));
    var a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function downloadXlsx() {
    var st = S.state, wb = XLSX.utils.book_new();
    var rows = [['field', 'value']].concat(st.artifacts.eu_rows.map(function (r) { return [r[0], Array.isArray(r[1]) ? r[1].join(' - ') : r[1]]; }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Summary');
    var mon = [['month', 'production_t', 'export_eu_t', 'electricity_mwh', 'gas_m3', 'diesel_l', 'precursor_t']].concat(st.monthly.rows.map(function (r, i) {
      return [st.monthly.months[i], r.production_t, r.export_t, r.electricity_mwh, r.gas_m3, r.diesel_l, r.precursor_t]; }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(mon), 'Monthly');
    var src = [['document', 'type', 'status']].concat(st.documents.map(function (d) {
      return [d.name, d.extraction ? d.extraction.doc_type : '', d.duplicate_of ? 'duplicate, excluded' : d.status]; }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(src), 'Sources');
    XLSX.writeFile(wb, 'CBAM_data_' + st.monthly.year + '.xlsx');
  }

  function secs() { return ((S.runMs + (S.reqStart ? Date.now() - S.reqStart : 0)) / 1000).toFixed(1) + ' s'; }
  function renderClock() {
    $('clock').textContent = S.started ? secs() : '';
    $('mTime').textContent = secs();
  }
  setInterval(function () { if (S.busy) renderClock(); }, 200);

  function renderSteps() {
    var ol = $('steps'), st = S.state;
    ol.innerHTML = '';
    ol.classList.toggle('hidden', !S.started);
    if (!S.started) return;
    var docs = st ? st.documents : [], read = docs.filter(function (d) { return d.status !== 'unread'; }).length;
    var allRead = docs.length > 0 && read === docs.length;
    var blockers = st && st.monthly ? st.monthly.anomalies.filter(function (a) { return !st.monthly.acknowledged.some(function (k) { return k.month === a.month && k.code === a.code; }); }).length +
      st.records.filter(function (r) { return r.status === 'needs_confirmation'; }).length : 0;
    var p = st && st.pending, a = st ? st.artifacts : {};
    var items = [
      ['Read documents', docs.length ? read + ' / ' + docs.length : '', allRead ? 'done' : 'active'],
      ['Check data', st && st.monthly ? (blockers ? blockers + ' to resolve' : 'no open issues') : '', st && st.monthly ? 'done' : (allRead ? 'active' : '')],
      ['Your answers', p && p.type === 'question' ? 'waiting for you' : '', st && st.result ? 'done' : (p && p.type === 'question' ? 'wait' : '')],
      ['Calculate', st && st.result ? st.result.embedded + ' tCO2e/t' : '', st && st.result ? 'done' : (st && st.monthly && !blockers ? 'active' : '')],
      ['Your approvals', p && p.type === 'approval' ? 'waiting for you' : '', a.report ? 'done' : (p && p.type === 'approval' ? 'wait' : '')],
      ['Package ready', a.report ? 'EU file ready' : '', st && st.done ? 'done' : '']
    ];
    items.forEach(function (it) {
      var li = el('li', it[2]);
      li.appendChild(el('b', null, it[0]));
      li.appendChild(el('span', null, it[1] || ' '));
      ol.appendChild(li);
    });
  }

  function renderAll() { renderDocs(); renderLog(); renderResult(); renderSteps(); renderClock(); }

  /* ---------- wiring ---------- */
  async function loadSamples() {
    for (var i = 0; i < SAMPLES.length; i++) {
      if (S.docs.some(function (d) { return d.name === SAMPLES[i]; })) continue;
      var url = 'agent/samples/' + encodeURIComponent(SAMPLES[i]);
      var r = await fetch(url);
      if (!r.ok) throw new Error('could not load ' + SAMPLES[i]);
      await addFile(SAMPLES[i], await r.blob(), url);
    }
  }
  $('sampleBtn').onclick = async function () {
    if (S.started) return;
    setBusy(true);
    try { await loadSamples(); } catch (e) { addSys('Error: ' + e.message); }
    setBusy(false);
    renderDocs();
  };
  $('demoBtn').onclick = async function () {
    if (S.started) return;
    setBusy(true);
    try { await loadSamples(); } catch (e) { addSys('Error: ' + e.message); setBusy(false); return; }
    setBusy(false);
    renderDocs();
    startAgent();
  };
  $('fileIn').onchange = async function (e) {
    if (S.started) { addSys('Start a new session to add files.'); return; }
    setBusy(true);
    var fl = Array.prototype.slice.call(e.target.files || []);
    for (var i = 0; i < fl.length; i++) {
      try { await addFile(fl[i].name, fl[i]); } catch (err) { addSys('Error: ' + err.message); }
    }
    e.target.value = '';
    setBusy(false);
    renderDocs();
  };
  function startAgent() {
    var g = $('goalIn').value.trim() || 'Prepare our CBAM data package.';
    S.started = true;
    addUser(g);
    renderAll();
    $('chatCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    run({ type: 'start', text: g });
  }
  $('startBtn').onclick = startAgent;
  function say() {
    var v = $('sayIn').value.trim();
    if (!v || S.busy) return;
    $('sayIn').value = '';
    addUser(v);
    var p = S.state && S.state.pending;
    if (p && p.type === 'approval') { addSys('Please use the Approve or Reject buttons above.'); return; }
    document.querySelectorAll('.ask:not(.done)').forEach(function (c) { closeCard(c); });
    run(p && p.type === 'question' ? { type: 'answer', text: v } : { type: 'message', text: v });
  }
  $('sayBtn').onclick = say;
  $('sayIn').onkeydown = function (e) { if (e.key === 'Enter') say(); };
  $('resetBtn').onclick = function () {
    fresh();
    $('chat').innerHTML = '<p class="empty">The conversation with the agent appears here.</p>';
    $('sayBox').classList.add('hidden');
    renderAll();
    checkMode();
  };
  $('logBtn').onclick = function () {
    var st = S.state || {};
    save(JSON.stringify({ created: new Date().toISOString(), mode: S.mode, model: S.model, usage: st.usage, run_seconds: Math.round(S.runMs / 1000),
      documents: (st.documents || []).map(function (d) { return { name: d.name, status: d.status, type: d.extraction && d.extraction.doc_type, duplicate_of: d.duplicate_of || null, flags: d.flags || [] }; }),
      records: st.records, log: S.log, result: st.result ? { embedded: st.result.embedded, ci95: [st.result.embedded_lo, st.result.embedded_hi],
        cost_actual_eur: st.result.actual.cost_eur, cost_default_eur: st.result.deflt.cost_eur } : null,
      report: st.artifacts ? st.artifacts.report : null }, null, 2), 'agent_log.json', 'application/json');
  };

  async function checkMode() {
    var chip = $('modeChip');
    try {
      var r = await fetch(API, { cache: 'no-store' });
      var j = await r.json();
      S.mode = j.mode; S.model = j.model;
    } catch (e) { S.mode = 'unconfigured'; }
    chip.className = 'chip ' + (S.mode === 'live' ? 'live' : S.mode === 'mock' ? 'mock' : 'off');
    $('modeTxt').textContent = S.mode === 'live' ? 'Live · ' + S.model : S.mode === 'mock' ? 'Scripted test mode' : 'Agent offline';
    $('mockNote').classList.toggle('hidden', S.mode !== 'mock');
    renderDocs();
  }

  renderAll();
  checkMode();
})();
