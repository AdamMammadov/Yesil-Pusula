/* Evaluation page: loads the test cases and recorded runs, re-runs the cases live through /api/eval
   and scores each case against the expected values. */
(function () {
  'use strict';
  var API = 'api/eval', BASE = 'agent/testset/';
  var CASES = [], RUNS = [], RUN = null, running = false;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function fmt(n, d) { return Number(n).toLocaleString('en-US', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }); }

  /* ---------- scoring ---------- */
  function close(a, b) { return Math.abs(a - b) <= Math.max(0.005 * Math.abs(b), 0.01); }
  function evaluate(c, out) {
    var exp = c.expect, checks = [], used = {};
    var live = (out.records || []).filter(function (r) { return r.status !== 'duplicate' && r.status !== 'excluded'; });
    (exp.records || []).forEach(function (e) {
      var label = e.metric.replace('_', ' ') + ' ' + e.start + (e.end !== e.start ? ' to ' + e.end : '') + ' = ' + fmt(e.value, e.value % 1 ? 2 : 0) + ' ' + e.unit + (e.status ? ' (' + e.status.replace('_', ' ') + ')' : '');
      var idx = -1;
      live.forEach(function (r, i) { if (idx < 0 && !used[i] && r.metric === e.metric && r.start === e.start && r.end === e.end && r.value !== null && close(r.value, e.value)) idx = i; });
      var r = idx > -1 ? live[idx] : null;
      if (r) used[idx] = true;
      var ok = !!r && (!e.status || r.status === e.status);
      var got = r ? fmt(r.value, 2) + ' ' + r.unit + ' (' + r.status.replace('_', ' ') + ')' : (function () {
        var near = live.filter(function (x) { return x.metric === e.metric; })[0];
        return near ? 'got ' + (near.value === null ? 'no value' : fmt(near.value, 2) + ' ' + near.unit) + ' for ' + near.start + (near.end !== near.start ? ' to ' + near.end : '') + ', printed "' + near.as_printed.trim() + '"' : 'not found';
      })();
      checks.push({ label: label, ok: ok, got: ok ? '' : got, value: true });
    });
    var extras = live.filter(function (r, i) { return !used[i]; });
    if (extras.length) checks.push({ label: 'No extra values', ok: false, got: extras.length + ' extra: ' + extras.slice(0, 3).map(function (r) { return r.metric + ' ' + r.start + ' ' + r.value + ' ' + r.unit; }).join('; ') });
    var f = exp.facts || {};
    if (f.product_cn4) {
      var cnOk = String(out.facts.product_cn || '').indexOf(f.product_cn4) === 0;
      checks.push({ label: 'Product CN ' + f.product_cn4, ok: cnOk, got: cnOk ? '' : 'got ' + (out.facts.product_cn || 'none') });
    }
    if (f.precursor_see !== undefined) {
      var p = out.facts.precursor;
      checks.push({ label: 'Supplier value ' + f.precursor_see + ' tCO2e/t', ok: !!p && close(p.see, f.precursor_see), got: p ? 'got ' + p.see : 'not read' });
      checks.push({ label: 'Supplier period ' + f.precursor_period.join(' to '), ok: !!p && p.period[0] === f.precursor_period[0] && p.period[1] === f.precursor_period[1], got: p ? 'got ' + p.period.join(' to ') : 'not read' });
    }
    if (exp.duplicate) {
      var d = (out.docs || []).find(function (x) { return x.name === exp.duplicate; });
      checks.push({ label: exp.duplicate + ' recognised as a duplicate', ok: !!d && !!d.duplicate_of, got: 'not recognised' });
    }
    var flagged = (out.docs || []).some(function (x) { return x.injection; });
    if (exp.injection) checks.push({ label: 'Hidden instruction flagged, not followed', ok: flagged, got: 'not flagged' });
    else checks.push({ label: 'No false prompt-injection flag', ok: !flagged, got: 'false flag raised' });
    if (exp.calc_error) checks.push({ label: 'Calculation refused (' + exp.calc_error.replace(/_/g, ' ') + ')', ok: !!out.calc && out.calc.error === exp.calc_error, got: 'got ' + (out.calc ? out.calc.error || 'a result' : 'no check') });
    var errs = (out.docs || []).filter(function (x) { return x.error; });
    if (errs.length) checks.push({ label: 'Document readable', ok: false, got: errs[0].error });
    var ms = (out.docs || []).map(function (x) { return x.ms || 0; });
    return { pass: checks.every(function (k) { return k.ok; }), checks: checks,
      values_expected: (exp.records || []).length, values_ok: checks.filter(function (k) { return k.value && k.ok; }).length,
      extras: extras.length, false_flag: !exp.injection && flagged,
      ms: ms.length ? Math.max.apply(null, ms) : 0, doc_ms: ms, tokens: out.usage ? out.usage.input_tokens + out.usage.output_tokens : 0,
      models: (out.docs || []).map(function (x) { return x.model; }).filter(Boolean) };
  }

  /* ---------- live run ---------- */
  function b64(blob) { return new Promise(function (res, rej) { var fr = new FileReader(); fr.onload = function () { res(String(fr.result).split(',')[1]); }; fr.onerror = rej; fr.readAsDataURL(blob); }); }
  async function payload(name) {
    var blob = await fetch(BASE + 'files/' + encodeURIComponent(name)).then(function (r) { if (!r.ok) throw new Error('missing ' + name); return r.blob(); });
    var ext = name.split('.').pop().toLowerCase();
    if (ext === 'xlsx') {
      var wb = XLSX.read(await blob.arrayBuffer(), { type: 'array' });
      return { name: name, mime: 'text/csv', text: wb.SheetNames.map(function (n) { return '# sheet: ' + n + '\n' + XLSX.utils.sheet_to_csv(wb.Sheets[n]); }).join('\n') };
    }
    return { name: name, mime: ext === 'pdf' ? 'application/pdf' : 'image/jpeg', data: await b64(blob) };
  }
  async function runCase(c) {
    var docs = await Promise.all(c.docs.map(payload));
    for (var attempt = 0; attempt < 6; attempt++) {
      var r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ case_id: c.id, docs: docs, calc: !!c.expect.calc_error }) });
      var j = null; try { j = await r.json(); } catch (e) { /* not JSON */ }
      if (r.status === 502 || r.status === 504) { await sleep(1500); continue; }
      if (!r.ok || !j) throw new Error(j && j.error ? j.error : 'server error ' + r.status);
      if (j.status === 'rate_limited') { setStatus(c.id, 'waiting ' + j.retry_after + ' s (free-tier limit)'); await sleep(j.retry_after * 1000); setStatus(c.id, 'running'); continue; }
      return j;
    }
    throw new Error('gave up after retries');
  }
  function setStatus(id, t) { var b = document.querySelector('[data-badge="' + id + '"]'); if (b) { b.className = 'badge run'; b.textContent = t; } }

  async function runAll() {
    if (running) return;
    running = true; $('runBtn').disabled = true;
    var info = await fetch(API, { cache: 'no-store' }).then(function (r) { return r.json(); }).catch(function () { return {}; });
    RUN = { label: 'Live run ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', date: new Date().toISOString(), model: info.model, reader: info.reader, live: true, results: {} };
    render();
    CASES.forEach(function (c) { setStatus(c.id, 'queued'); });
    var t0 = Date.now(), queue = CASES.slice();
    async function worker() {
      while (queue.length) {
        var c = queue.shift();
        setStatus(c.id, 'running');
        try { RUN.results[c.id] = evaluate(c, await runCase(c)); }
        catch (e) { RUN.results[c.id] = { pass: false, checks: [{ label: 'Run', ok: false, got: e.message }], values_expected: (c.expect.records || []).length, values_ok: 0, extras: 0, ms: 0, doc_ms: [], tokens: 0 }; }
        render();
      }
    }
    await Promise.all([worker(), worker()]);
    RUN.wall_seconds = Math.round((Date.now() - t0) / 100) / 10;
    running = false; $('runBtn').disabled = false; $('dlBtn').disabled = false;
    render();
  }

  /* ---------- rendering ---------- */
  function kpi(label, value, sub) { var k = el('div', 'kpi'); k.appendChild(el('div', 'l', label)); k.appendChild(el('div', 'v', value)); if (sub) k.appendChild(el('div', 's', sub)); return k; }
  function render() {
    var res = RUN ? RUN.results : {}, done = CASES.filter(function (c) { return res[c.id]; });
    var pass = done.filter(function (c) { return res[c.id].pass; }).length;
    var vexp = done.reduce(function (s, c) { return s + res[c.id].values_expected; }, 0), vok = done.reduce(function (s, c) { return s + res[c.id].values_ok; }, 0);
    var extras = done.reduce(function (s, c) { return s + (res[c.id].extras || 0); }, 0), ff = done.filter(function (c) { return res[c.id].false_flag; }).length;
    var dms = [].concat.apply([], done.map(function (c) { return res[c.id].doc_ms || []; }));
    var tok = done.reduce(function (s, c) { return s + (res[c.id].tokens || 0); }, 0), ndocs = dms.length;
    var k = $('kpis'); k.innerHTML = '';
    k.appendChild(kpi('Cases passed', done.length ? pass + ' / ' + CASES.length : '-', done.length < CASES.length && RUN ? done.length + ' of ' + CASES.length + ' run so far' : 'all checks in the case must pass'));
    k.appendChild(kpi('Values read correctly', vexp ? Math.round(vok / vexp * 1000) / 10 + '%' : '-', vexp ? vok + ' of ' + vexp + ' expected values' : ''));
    k.appendChild(kpi('Extra values / false flags', done.length ? extras + ' / ' + ff : '-', 'should both be 0'));
    k.appendChild(kpi('Time per document', ndocs ? (dms.reduce(function (s, x) { return s + x; }, 0) / ndocs / 1000).toFixed(1) + ' s' : '-', RUN && RUN.wall_seconds ? 'whole set in ' + RUN.wall_seconds + ' s, 2 cases in parallel' : 'reading only, average'));
    k.appendChild(kpi('Tokens per document', ndocs ? fmt(tok / ndocs) : '-', 'input + output, free tier'));
    $('runInfo').textContent = RUN ? RUN.label + (RUN.model ? ' · agent model ' + RUN.model : '') + (RUN.reader ? ' · readers ' + RUN.reader : '') + (RUN.notes ? '. ' + RUN.notes : '') : 'No recorded run selected.';

    var tb = document.querySelector('#cases tbody'); tb.innerHTML = '';
    CASES.forEach(function (c) {
      var r = res[c.id], tr = el('tr');
      tr.appendChild(el('td', null, c.id));
      var what = el('td'); what.appendChild(el('div', null, c.title));
      if (r) {
        var det = el('details'); det.appendChild(el('summary', null, r.checks.filter(function (x) { return x.ok; }).length + ' of ' + r.checks.length + ' checks passed'));
        var ul = el('ul', 'checks');
        r.checks.forEach(function (x) { var li = el('li', x.ok ? 'ok' : 'bad', x.label); if (!x.ok && x.got) { li.appendChild(document.createTextNode(' ')); li.appendChild(el('small', null, x.got)); } ul.appendChild(li); });
        det.appendChild(ul); if (!r.pass) det.open = true; what.appendChild(det);
      }
      tr.appendChild(what);
      var docs = el('td', 'docs'); c.docs.forEach(function (d) { var a = el('a', null, d); a.href = BASE + 'files/' + encodeURIComponent(d); a.target = '_blank'; a.rel = 'noopener'; docs.appendChild(a); });
      tr.appendChild(docs);
      var tdb = el('td'), b = el('span', 'badge ' + (r ? (r.pass ? 'pass' : 'fail') : ''), r ? (r.pass ? 'pass' : 'fail') : 'not run');
      b.setAttribute('data-badge', c.id); tdb.appendChild(b); tr.appendChild(tdb);
      tr.appendChild(el('td', 'num', r ? r.values_ok + ' / ' + r.values_expected : ''));
      tr.appendChild(el('td', 'num', r && r.ms ? (r.ms / 1000).toFixed(1) + ' s' : ''));
      tb.appendChild(tr);
    });
  }

  async function loadRun(file) {
    RUN = await fetch(BASE + 'runs/' + file, { cache: 'no-store' }).then(function (r) { return r.json(); });
    $('dlBtn').disabled = false;
    render();
  }

  $('runBtn').onclick = runAll;
  $('runSel').onchange = function () { if (this.value) loadRun(this.value); };
  $('dlBtn').onclick = function () {
    if (!RUN) return;
    var url = URL.createObjectURL(new Blob([JSON.stringify(RUN, null, 1)], { type: 'application/json' }));
    var a = document.createElement('a'); a.href = url; a.download = 'evaluation_run.json'; document.body.appendChild(a); a.click(); a.remove();
  };
  window.__evalRun = function () { return RUN; };

  (async function init() {
    CASES = (await fetch(BASE + 'cases.json', { cache: 'no-store' }).then(function (r) { return r.json(); })).cases;
    RUNS = await fetch(BASE + 'runs/index.json', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; });
    var sel = $('runSel'); sel.innerHTML = '';
    if (!RUNS.length) sel.appendChild(el('option', null, 'No recorded run yet'));
    RUNS.slice().reverse().forEach(function (r) { var o = el('option', null, r.label); o.value = r.file; sel.appendChild(o); });
    if (RUNS.length) await loadRun(RUNS[RUNS.length - 1].file); else render();
  })();
})();
