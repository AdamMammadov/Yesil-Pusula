/* Yeşil Pusula CBAM Agent - deterministic tool layer.
   The language model reads documents and chooses the next step; every number that reaches
   a result is produced here, by the same tested engine the web app uses. No network, no model calls. */
'use strict';

var D = require('../js/data.js');
var E = require('../js/engine.js');
var TL = require('../js/tools.js');
var R = require('../js/roadmap.js');
var SHA = require('../js/sha256.js');

var METRICS = ['electricity', 'natural_gas', 'diesel', 'production', 'export_eu', 'precursor_consumed'];
var METRIC_COL = { electricity: 'electricity_mwh', natural_gas: 'gas_m3', diesel: 'diesel_l', production: 'production_t', export_eu: 'export_t', precursor_consumed: 'precursor_t' };
var METRIC_UNIT = { electricity: 'MWh', natural_gas: 'm3', diesel: 'L', production: 't', export_eu: 't', precursor_consumed: 't' };
var CONFIDENCE_MIN = 0.8;
var COUNTRY = { 'türkiye': 'TR', 'turkiye': 'TR', 'turkey': 'TR', 'tr': 'TR', 'azerbaijan': 'AZ', 'azərbaycan': 'AZ', 'az': 'AZ',
  'kazakhstan': 'KZ', 'kz': 'KZ', 'uzbekistan': 'UZ', 'uz': 'UZ', 'kyrgyzstan': 'KG', 'kg': 'KG' };
var COUNTRY_NAME = { TR: 'Türkiye', AZ: 'Azerbaijan', KZ: 'Kazakhstan', UZ: 'Uzbekistan', KG: 'Kyrgyzstan' };

function newState() {
  return { documents: [], records: [], facts: {}, monthly: null, result: null, roadmap: null,
    pending: null, artifacts: {}, done: false, usage: { calls: 0, input_tokens: 0, output_tokens: 0 }, seq: 0 };
}

/* The model is told to copy numbers as printed, but it may add the unit ("0.20 tCO2e/t", "54.000 kWh").
   Take the first number token and parse it with the Turkish/English separator rules of tools.toNum. */
function parseNum(v) {
  if (typeof v === 'number') return isFinite(v) ? v : NaN;
  var m = String(v === null || v === undefined ? '' : v).match(/-?\d[\d.,\s]*\d|-?\d/);
  if (!m) return NaN;
  return TL.toNum(m[0].replace(/\s/g, ''));
}

function r2(x, d) { var p = Math.pow(10, d === undefined ? 2 : d); return Math.round(x * p) / p; }
function monthOk(m) { return typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m); }
/* The model is asked for YYYY-MM but may copy the document's own format ("06/2026", "01.06.2026",
   "June 2026", "Haziran 2026"). Third issue found in a live run: "06/2026" was dropped and a
   January-June declaration was treated as covering January only. */
var MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  ocak: 1, 'şubat': 2, subat: 2, mart: 3, nisan: 4, 'mayıs': 5, mayis: 5, haziran: 6, temmuz: 7, 'ağustos': 8, agustos: 8,
  'eylül': 9, eylul: 9, ekim: 10, 'kasım': 11, kasim: 11, 'aralık': 12, aralik: 12,
  yanvar: 1, fevral: 2, aprel: 4, iyun: 6, iyul: 7, avqust: 8, sentyabr: 9, oktyabr: 10, noyabr: 11, dekabr: 12,
  'январ': 1, 'феврал': 2, 'март': 3, 'апрел': 4, 'мая': 5, 'май': 5, 'июн': 6, 'июл': 7, 'август': 8, 'сентябр': 9, 'октябр': 10, 'ноябр': 11, 'декабр': 12 };
function normMonth(v) {
  if (v === null || v === undefined) return null;
  var t = String(v).trim().toLowerCase(), m;
  function out(y, mo) { y = Number(y); mo = Number(mo); return mo >= 1 && mo <= 12 && y > 1990 && y < 2100 ? y + '-' + (mo < 10 ? '0' : '') + mo : null; }
  if ((m = t.match(/^(\d{4})[-\/.](\d{1,2})(?:[-\/.]\d{1,2})?$/))) return out(m[1], m[2]);
  if ((m = t.match(/^(\d{1,2})[-\/.](\d{4})$/))) return out(m[2], m[1]);
  if ((m = t.match(/^\d{1,2}[-\/.](\d{1,2})[-\/.](\d{4})$/))) return out(m[2], m[1]);
  if ((m = t.match(/^([a-zçğıöşüə\u0400-\u04ff]+)\.?\s+(\d{4})$/))) { var k = Object.keys(MONTH_NAMES).find(function (n) { return m[1].indexOf(n) === 0 || n.indexOf(m[1]) === 0; }); return k ? out(m[2], MONTH_NAMES[k]) : null; }
  return null;
}
/* All month tokens in a period as printed ("01/2026 - 06/2026", "Ocak-Haziran 2026" is not covered). */
function monthsFromText(text) {
  if (!text) return [];
  var toks = String(text).match(/\d{4}[-\/.]\d{1,2}(?:[-\/.]\d{1,2})?|\d{1,2}[-\/.]\d{1,2}[-\/.]\d{4}|\d{1,2}[-\/.]\d{4}|[A-Za-zÇĞİÖŞÜçğıöşüƏə\u0400-\u04ff]+\.?\s+\d{4}/g) || [];
  var ms = toks.map(normMonth).filter(Boolean);
  return ms.length ? monthsBetween(ms[0], ms[ms.length - 1]) : [];
}

function monthsBetween(a, b) {
  a = normMonth(a); var bn = normMonth(b);
  if (!monthOk(a)) return [];
  if (b !== null && b !== undefined && b !== '' && !bn) return [];
  b = bn || a;
  var out = [], y = Number(a.slice(0, 4)), m = Number(a.slice(5)), y2 = Number(b.slice(0, 4)), m2 = Number(b.slice(5));
  while (y < y2 || (y === y2 && m <= m2)) {
    out.push(y + '-' + (m < 10 ? '0' : '') + m);
    m++; if (m > 12) { m = 1; y++; }
    if (out.length > 36) break;
  }
  return out;
}
function yearMonths(year) { return monthsBetween(year + '-01', year + '-12'); }

/* Unit conversion is deterministic: the model reports the unit as printed, the code converts it. */
/* Unit spellings seen on Turkish, Azerbaijani, Russian/Kazakh and English documents, mapped to one key.
   Found in the evaluation run of 18 Dec 2026: "kVt·saat" (AZ) and "кВт·ч" (RU) were not recognised. */
var UNIT_ALIASES = {
  kwh: ['kwh', 'kwsaat', 'kvtsaat', 'kvts', 'kvth', 'квтч', 'квтчас', 'квт'],
  mwh: ['mwh', 'mvtsaat', 'mvts', 'мвтч', 'мвтчас'],
  gwh: ['gwh', 'гвтч'],
  m3: ['m3', 'м3', 'kubm', 'кубм', 'metrekup', 'metreküp'],
  sm3: ['sm3', 'nm3', 'scm', 'нм3', 'stm3'],
  l: ['l', 'lt', 'ltr', 'litre', 'liter', 'litres', 'liters', 'litr', 'л', 'литр', 'литров'],
  t: ['t', 'ton', 'tons', 'tonne', 'tonnes', 'mt', 'т', 'тонна', 'тонн', 'tn'],
  kg: ['kg', 'кг']
};
function unitKey(unitText) {
  var u = String(unitText || '').toLowerCase().replace(/[\s.·∙•*\-_()]/g, '').replace(/³/g, '3');
  var keys = Object.keys(UNIT_ALIASES);
  for (var i = 0; i < keys.length; i++) if (UNIT_ALIASES[keys[i]].indexOf(u) > -1) return keys[i];
  return null;
}

function normalizeUnit(metric, unitText) {
  var k = unitKey(unitText);
  if (metric === 'electricity') {
    if (k === 'kwh') return { factor: 0.001, unit: 'MWh' };
    if (k === 'mwh') return { factor: 1, unit: 'MWh' };
    if (k === 'gwh') return { factor: 1000, unit: 'MWh' };
  }
  if (metric === 'natural_gas') {
    if (k === 'm3') return { factor: 1, unit: 'm3', note: null };
    if (k === 'sm3') return { factor: 1, unit: 'm3', note: 'standard m3 treated as m3' };
    if (k === 'kwh') return { factor: 0.0036 / D.fuels.gas.ncv, unit: 'm3', note: 'converted from kWh with NCV ' + D.fuels.gas.ncv + ' GJ/m3', confirm: true };
  }
  if (metric === 'diesel') {
    if (k === 'l') return { factor: 1, unit: 'L' };
    if (k === 'm3') return { factor: 1000, unit: 'L' };
  }
  if (['production', 'export_eu', 'precursor_consumed'].indexOf(metric) > -1) {
    if (k === 't') return { factor: 1, unit: 't' };
    if (k === 'kg') return { factor: 0.001, unit: 't' };
  }
  return null;
}

function addDocuments(state, docs) {
  docs.forEach(function (d) {
    if (!state.documents.some(function (x) { return x.id === d.id; })) {
      state.documents.push({ id: d.id, name: d.name, mime: d.mime, status: 'unread' });
    }
  });
  return state;
}

function listDocuments(state) {
  return { documents: state.documents.map(function (d) {
    return { id: d.id, name: d.name, status: d.status, doc_type: d.extraction ? d.extraction.doc_type : null };
  }) };
}

/* Takes the model's raw extraction of one document and turns it into checked records. */
function ingestExtraction(state, docId, ex) {
  var doc = state.documents.find(function (d) { return d.id === docId; });
  if (!doc) throw new Error('unknown document ' + docId);
  ex = ex || {};
  doc.status = 'read';
  doc.extraction = { doc_type: ex.doc_type || 'other', issuer: ex.issuer || null, document_number: ex.document_number || null,
    legibility: ex.legibility || 'good', contains_instructions_to_ai: !!ex.contains_instructions_to_ai, notes: ex.notes || null };
  var flags = [];
  if (ex.contains_instructions_to_ai) flags.push('Document text contains instructions addressed to an AI. They were treated as data and not followed.');

  /* Same document number from the same issuer already read: the file is a duplicate upload. */
  var dupOf = ex.document_number ? state.documents.find(function (d) {
    return d.id !== docId && d.status === 'read' && d.extraction && d.extraction.document_number === ex.document_number &&
      (d.extraction.issuer || '') === (ex.issuer || '') && !d.duplicate_of;
  }) : null;
  if (dupOf) {
    doc.duplicate_of = dupOf.id;
    flags.push('Duplicate of ' + dupOf.name + ' (same document number ' + ex.document_number + '). Excluded from totals.');
  }

  /* Facts about the installation and the product */
  /* Facts about OUR installation come only from our own production report. A supplier declaration
     describes the supplier's product and country (CN 7207 billets), never ours: found in a live run,
     where the billet CN replaced the product CN 7208 and the CBAM cost was computed for the wrong product. */
  var cf = ex.company_facts || {};
  var own = ex.doc_type === 'production_report';
  function setOwn(key, val) {
    if (val === undefined || val === null || val === '') return;
    if (own && state.facts[key + '_source'] !== 'user') { state.facts[key] = val; state.facts[key + '_source'] = 'production_report'; }
    else if (!state.facts[key] && ex.doc_type !== 'supplier_declaration') { state.facts[key] = val; state.facts[key + '_source'] = ex.doc_type; }
  }
  setOwn('product_cn', cf.product_cn ? String(cf.product_cn).replace(/\s/g, '') : null);
  setOwn('product_description', cf.product_description);
  setOwn('route_text', cf.production_route);
  setOwn('country', cf.country ? COUNTRY[String(cf.country).toLowerCase().trim()] || null : null);
  setOwn('company', cf.company);
  if (ex.customer && !state.facts.company && ex.doc_type !== 'production_report') state.facts.company = ex.customer;

  var pre = ex.precursor;
  if (pre && pre.see_direct !== undefined && pre.see_direct !== null && pre.see_direct !== '') {
    var see = parseNum(pre.see_direct);
    /* The period is parsed by code from the text as printed; the model's own month fields are the fallback.
       In live runs the small model returned "2026-01" as both start and end for "01/2026 - 06/2026". */
    var fromText = monthsFromText(pre.period_text);
    var prePeriod = fromText.length ? fromText : monthsBetween(pre.period_start, pre.period_end);
    if (isFinite(see) && see > 0 && see < 10 && prePeriod.length) {
      state.facts.precursor = { supplier: ex.issuer || null, cn: pre.product_cn || null, see_direct: see,
        see_as_printed: String(pre.see_direct), period: prePeriod, verified: !!pre.verified, doc_id: docId };
    } else {
      flags.push('Supplier emissions value "' + pre.see_direct + '" or its period could not be read. Ask the user to confirm the value.');
    }
  }

  var items = Array.isArray(ex.line_items) ? ex.line_items : [];
  var added = 0, needConfirm = 0;
  items.forEach(function (it) {
    if (METRICS.indexOf(it.metric) < 0) return;
    var months = monthsBetween(it.period_start, it.period_end);
    var raw = parseNum(it.quantity_text);
    var conv = normalizeUnit(it.metric, it.unit_text);
    var conf = typeof it.confidence === 'number' ? it.confidence : 0.5;
    var reasons = [];
    if (!months.length) reasons.push('period not readable');
    if (!isFinite(raw)) reasons.push('quantity not readable');
    if (!conv) reasons.push('unknown unit "' + (it.unit_text || '') + '"');
    if (conv && conv.confirm) reasons.push(conv.note);
    if (conf < CONFIDENCE_MIN) reasons.push('model confidence ' + Math.round(conf * 100) + '%');
    if (doc.extraction.legibility === 'poor') reasons.push('poor legibility');
    state.seq++;
    var rec = { id: 'r' + state.seq, doc_id: docId, doc_name: doc.name, metric: it.metric, months: months,
      quantity_text: it.quantity_text, unit_text: it.unit_text,
      value: conv && isFinite(raw) ? r2(raw * conv.factor, 4) : null, unit: METRIC_UNIT[it.metric],
      note: conv && conv.note ? conv.note : null, confidence: conf,
      status: doc.duplicate_of ? 'duplicate' : (reasons.length ? 'needs_confirmation' : 'ok'), reasons: reasons };
    if (rec.status === 'needs_confirmation') needConfirm++;
    state.records.push(rec);
    added++;
  });
  doc.flags = flags;
  var preNote = state.facts.precursor && state.facts.precursor.doc_id === docId ? 'supplier value ' + state.facts.precursor.see_direct + ' tCO2e/t for ' +
    state.facts.precursor.period[0] + ' to ' + state.facts.precursor.period[state.facts.precursor.period.length - 1] : null;
  return { document: doc.name, doc_type: doc.extraction.doc_type, items: added, needs_confirmation: needConfirm, precursor: preNote,
    duplicate_of: doc.duplicate_of ? dupOf.name : null, flags: flags };
}

function confirmValue(state, args) {
  var rec = state.records.find(function (r) { return r.id === args.record_id; });
  if (!rec) return { error: 'unknown record_id ' + args.record_id };
  if (args.exclude) { rec.status = 'excluded'; rec.user_note = args.note || null; return { record: rec.id, status: 'excluded' }; }
  if (args.value !== undefined && args.value !== null && args.value !== '') {
    var v = Number(args.value);
    if (!isFinite(v) || v < 0) return { error: 'value must be a non-negative number in ' + rec.unit };
    rec.value = v;
    rec.corrected = true;
  }
  if (rec.value === null) return { error: 'no value to confirm; pass value in ' + rec.unit };
  rec.status = 'confirmed';
  rec.user_note = args.note || null;
  return { record: rec.id, metric: rec.metric, months: rec.months, value: rec.value, unit: rec.unit, status: 'confirmed' };
}

function setFact(state, args) {
  var allowed = ['country', 'product_cn', 'route_text', 'year', 'company'];
  if (allowed.indexOf(args.name) < 0) return { error: 'fact must be one of ' + allowed.join(', ') };
  var v = args.value;
  if (args.name === 'country') v = COUNTRY[String(v).toLowerCase().trim()] || String(v).toUpperCase();
  state.facts[args.name] = args.name === 'year' ? Number(v) : v;
  state.facts[args.name + '_source'] = 'user';
  return { fact: args.name, value: state.facts[args.name] };
}

function usable(rec) { return rec.status === 'ok' || rec.status === 'confirmed'; }

function inferYear(state) {
  if (state.facts.year) return state.facts.year;
  var counts = {};
  state.records.forEach(function (r) { r.months.forEach(function (m) { counts[m.slice(0, 4)] = (counts[m.slice(0, 4)] || 0) + 1; }); });
  var best = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; })[0];
  return best ? Number(best) : null;
}

/* 12-month table. Multi-month documents (a quarterly gas bill) are split by each month's share of
   production; without production data they are split evenly. The split never changes annual totals. */
function buildMonthlyTable(state, args) {
  var year = Number((args && args.year) || inferYear(state));
  if (!year) return { error: 'no dated records yet; read the documents first' };
  state.facts.year = year;
  var months = yearMonths(year);
  var rows = months.map(function () { return { production_t: 0, electricity_mwh: 0, gas_m3: 0, diesel_l: 0, lpg_l: 0, coal_t: 0, precursor_t: 0, export_t: 0 }; });
  var covered = {}; METRICS.forEach(function (m) { covered[m] = {}; });
  var notes = [];

  var prodRecs = state.records.filter(function (r) { return r.metric === 'production' && usable(r); });
  var prodByMonth = months.map(function (m) {
    return prodRecs.filter(function (r) { return r.months.length === 1 && r.months[0] === m; }).reduce(function (s, r) { return s + r.value; }, 0);
  });

  state.records.filter(usable).forEach(function (r) {
    var idx = r.months.map(function (m) { return months.indexOf(m); }).filter(function (i) { return i > -1; });
    if (!idx.length) return;
    idx.forEach(function (i) { covered[r.metric][months[i]] = true; });
    var col = METRIC_COL[r.metric];
    if (idx.length === 1) { rows[idx[0]][col] += r.value; return; }
    var prodSum = idx.reduce(function (s, i) { return s + prodByMonth[i]; }, 0);
    var byProd = r.metric !== 'production' && prodSum > 0;
    idx.forEach(function (i) { rows[i][col] += r.value * (byProd ? prodByMonth[i] / prodSum : 1 / idx.length); });
    notes.push(r.doc_name + ': ' + r.value + ' ' + r.unit + ' for ' + r.months[0] + ' to ' + r.months[r.months.length - 1] +
      ' split ' + (byProd ? 'by monthly production' : 'evenly') + '.');
  });

  var missing = {};
  METRICS.forEach(function (m) {
    var any = Object.keys(covered[m]).length > 0;
    var miss = months.filter(function (x) { return !covered[m][x]; });
    if (any && miss.length) missing[m] = miss;
    if (!any && ['electricity', 'production', 'export_eu', 'precursor_consumed'].indexOf(m) > -1) missing[m] = ['no data'];
  });

  var preInt = state.facts.precursor ? state.facts.precursor.see_direct : 0;
  var f = D.fuels;
  var ag = TL.aggregate(rows, { gas: f.gas.ncv * f.gas.ef, diesel: f.diesel.ncv * f.diesel.ef, lpg: f.lpg.ncv * f.lpg.ef, coal: f.coal.ncv * f.coal.ef, preInt: preInt });
  var exportTotal = rows.reduce(function (s, r) { return s + r.export_t; }, 0);

  var anomalies = ag.anomalies.map(function (a) {
    var m = months[a.month - 1], row = rows[a.month - 1];
    if (a.code === 'energy_no_prod') return { month: m, code: a.code, text: m + ': no production recorded but energy use found (electricity ' + r2(row.electricity_mwh, 1) + ' MWh, gas ' + Math.round(row.gas_m3) + ' m3). Shutdown month or missing production?' };
    if (a.code === 'outlier') return { month: m, code: a.code, text: m + ': emission intensity ' + (a.dev > 0 ? '+' : '') + a.dev + '% from the median month.' };
    if (a.code === 'elec_outlier') return { month: m, code: a.code, text: m + ': electricity per tonne ' + (a.dev > 0 ? '+' : '') + a.dev + '% from the median month. Possible kWh/MWh or reading error.' };
    if (a.code === 'precursor_low') return { month: m, code: a.code, text: m + ': precursor input below 90% of production.' };
    return { month: m, code: a.code, text: m + ': ' + a.code };
  });

  var pendingRecs = state.records.filter(function (r) { return r.status === 'needs_confirmation'; }).map(function (r) {
    return { record_id: r.id, document: r.doc_name, metric: r.metric, months: r.months, as_printed: r.quantity_text + ' ' + (r.unit_text || ''),
      value: r.value, unit: r.unit, reasons: r.reasons };
  });
  var dups = state.documents.filter(function (d) { return d.duplicate_of; }).map(function (d) {
    return d.name + ' duplicates ' + state.documents.find(function (x) { return x.id === d.duplicate_of; }).name;
  });

  var acknowledged = (state.monthly && state.monthly.acknowledged) || [];
  state.monthly = { year: year, months: months, rows: rows.map(function (r) {
    var o = {}; Object.keys(r).forEach(function (k) { o[k] = r2(r[k], 2); }); return o; }),
    totals: { production_t: r2(ag.totals.production_t, 2), export_t: r2(exportTotal, 2), electricity_mwh: r2(ag.totals.electricity_mwh, 3),
      gas_m3: r2(ag.totals.gas_m3, 1), diesel_l: r2(ag.totals.diesel_l, 1), precursor_t: r2(ag.totals.precursor_t, 2) },
    missing: missing, anomalies: anomalies, pending: pendingRecs, duplicates: dups, notes: notes, acknowledged: acknowledged };
  return { year: year, totals: state.monthly.totals, missing_months: missing, anomalies: anomalies,
    values_to_confirm: pendingRecs, duplicates_excluded: dups, allocation_notes: notes,
    blocking: blockers(state) };
}

function acknowledgeAnomaly(state, args) {
  if (!state.monthly) return { error: 'build the monthly table first' };
  var a = state.monthly.anomalies.find(function (x) { return x.month === args.month && (!args.code || x.code === args.code); });
  if (!a) return { error: 'no anomaly for ' + args.month };
  state.monthly.acknowledged.push({ month: a.month, code: a.code, explanation: args.explanation || '' });
  return { acknowledged: a.month, code: a.code, explanation: args.explanation || '' };
}

function blockers(state) {
  var b = [];
  if (!state.monthly) return ['monthly table not built'];
  if (state.records.some(function (r) { return r.status === 'needs_confirmation'; })) b.push('values waiting for user confirmation');
  ['electricity', 'production', 'export_eu', 'precursor_consumed', 'natural_gas'].forEach(function (m) {
    if (state.monthly.missing[m]) b.push('missing ' + m + ': ' + state.monthly.missing[m].join(', '));
  });
  state.monthly.anomalies.forEach(function (a) {
    if (!state.monthly.acknowledged.some(function (k) { return k.month === a.month && k.code === a.code; })) b.push('unexplained anomaly ' + a.month + ' (' + a.code + ')');
  });
  if (!state.facts.country || !D.grid[state.facts.country]) b.push('country unknown');
  if (!state.facts.product_cn) b.push('product CN code unknown');
  if (!state.facts.precursor || !(state.facts.precursor.see_direct > 0)) b.push('precursor emissions (supplier data) missing or unreadable');
  return b;
}

function routeKey(text) {
  var t = String(text || '').toLowerCase();
  if (t.indexOf('scrap') > -1 || t.indexOf('hurda') > -1) return 'Scrap-EAF';
  if (t.indexOf('dri') > -1) return 'DRI-EAF';
  if (t.indexOf('bf') > -1 || t.indexOf('blast') > -1 || t.indexOf('yüksek fırın') > -1) return 'BF-BOF';
  return null;
}

function calculateCbam(state) {
  var cn4 = String(state.facts.product_cn || '').slice(0, 4);
  if (state.facts.product_cn && (!D.products[cn4] || cn4 === 'custom')) {
    return { error: 'out_of_scope', message: 'CN ' + state.facts.product_cn + ' is not covered by this MVP (steel CN 7207 and 7208). No calculation was made.' };
  }
  buildMonthlyTable(state, { year: state.facts.year }); /* always from the latest confirmations */
  var b = blockers(state);
  if (b.length) return { error: 'cannot calculate yet', blocking: b };
  var pre = state.facts.precursor, year = state.monthly.year;
  var yearM = yearMonths(year);
  var preCovered = yearM.filter(function (m) { return pre.period.indexOf(m) > -1; });
  var fullPre = preCovered.length === 12;
  var tot = state.monthly.totals;
  var inp = { country: state.facts.country, product: cn4, year: year,
    production_t: tot.production_t, export_t: tot.export_t, electricity_mwh: tot.electricity_mwh, q_elec: 'invoice',
    gas_m3: tot.gas_m3, q_gas: 'invoice', diesel_l: tot.diesel_l, q_diesel: 'invoice',
    precursor_t: tot.precursor_t, precursor_int: pre.see_direct, q_pre: fullPre ? 'supplier' : 'estimate',
    route: routeKey(state.facts.route_text) || 'BF-BOF', company: state.facts.company || '' };
  var r;
  try { r = E.calculate(inp, D); } catch (e) { return { error: 'engine rejected input', field: e.field, code: e.code }; }
  state.result = r;
  var uncovered = yearM.filter(function (m) { return pre.period.indexOf(m) < 0; });
  var plan = planReduction(state);
  return {
    reduction_top3: plan.top3.map(function (m) { return { measure: m.measure, cbam_relevant_t: m.cbam_relevant_t, payback_years: m.payback_years }; }),
    saving_2026_2034_eur: plan.projection.cumulative_saving_eur,
    inputs: { production_t: inp.production_t, export_t: inp.export_t, gas_m3: inp.gas_m3, diesel_l: inp.diesel_l, electricity_mwh: inp.electricity_mwh,
      precursor_t: inp.precursor_t, precursor_see: inp.precursor_int, route: inp.route, product_cn: cn4, country: inp.country, year: year },
    embedded_tco2e_per_t: r.embedded, ci95: [r.embedded_lo, r.embedded_hi],
    eu_default_with_markup: r.default_marked, markup: r.markup,
    cbam_cost_actual_eur: r.actual.cost_eur, cbam_cost_default_eur: r.deflt.cost_eur, saving_eur: r.saving_eur,
    certificate_price_eur: r.price,
    precursor_data: fullPre ? 'supplier data covers the full year' :
      'supplier data covers ' + preCovered.length + ' of 12 months; months ' + uncovered[0] + ' to ' + uncovered[uncovered.length - 1] +
      ' use the same value as a provisional estimate (wider uncertainty). Request updated data from the supplier.',
    warnings: r.warnings };
}

function planReduction(state) {
  if (!state.result) return { error: 'calculate first' };
  var r = state.result, c = r.inputs.country;
  var ctx = { gasF: D.fuels.gas.ncv * D.fuels.gas.ef, gridF: D.grid[c].value, gasPrice: 0.40, elecPrice: 100,
    solarYield: D.solarYield[c], rate: 0.08, scope: r.scope };
  var ev = R.evaluate(r, R.MEASURES, ctx);
  var names = { recup: 'Waste-heat recovery on reheating furnace', burner: 'Burner tuning', supplier: 'Lower-carbon billet supplier (0.15 tCO2e/t)',
    vsd: 'Efficient motors and drives', solar: 'Rooftop solar 400 kWp' };
  var rows = ev.rows.map(function (x) {
    return { measure: names[x.id] || x.id, capex_eur: x.capex, co2_cut_t_per_year: x.co2Total, cbam_relevant_t: x.co2Cbam,
      energy_saving_eur: x.energySave, cbam_saving_eur: x.cbamSave, net_annual_eur: x.netAnnual, payback_years: x.payback };
  }).sort(function (a, b) { return b.cbam_relevant_t - a.cbam_relevant_t; });
  var proj = R.projection(r, { sector: 'steel' });
  state.roadmap = { measures: rows, assumptions: 'gas 0.40 €/m3, electricity 100 €/MWh, discount rate 8%; measure sizes are library defaults to be checked on site',
    projection: { cumulative_default_2026_2034_eur: proj.cumDef, cumulative_actual_2026_2034_eur: proj.cumAct, cumulative_saving_eur: proj.cumSaving } };
  return { top3: rows.slice(0, 3), assumptions: state.roadmap.assumptions, projection: state.roadmap.projection };
}

function draftSupplierRequest(state, args) {
  var pre = state.facts.precursor;
  if (!pre) return { error: 'no precursor supplier known' };
  var year = state.monthly ? state.monthly.year : inferYear(state);
  var missing = yearMonths(year).filter(function (m) { return pre.period.indexOf(m) < 0; });
  var period = args && args.period ? args.period : (missing.length ? missing[0] + ' to ' + missing[missing.length - 1] : String(year));
  var lang = args && args.language === 'tr' ? 'tr' : 'en';
  var qty = state.monthly ? Math.round(state.monthly.rows.filter(function (r, i) { return missing.indexOf(state.monthly.months[i]) > -1; })
    .reduce(function (s, r) { return s + r.precursor_t; }, 0)) : '';
  var letter = TL.supplierLetter({ supplier: pre.supplier, company: state.facts.company, period: period, qty: qty,
    preDesc: 'kütük', preDescEn: 'steel billets', preCn: pre.cn || '7207', productDesc: 'sıcak haddelenmiş yassı çelik',
    productDescEn: 'hot-rolled flat steel', productCn: state.facts.product_cn || '7208', contact: '' }, lang);
  state.artifacts.letter_draft = { to: pre.supplier, period: period, language: lang, text: letter };
  return { to: pre.supplier, period: period, language: lang, preview: letter.split('\n').slice(0, 6).join('\n'), length_chars: letter.length };
}

/* Approval gate: the model can only ask. The action runs here, after a person approves in the interface. */
function requestApproval(state, args) {
  var allowed = ['send_supplier_request', 'finalize_package'];
  if (allowed.indexOf(args.action) < 0) return { error: 'action must be one of ' + allowed.join(', ') };
  if (args.action === 'send_supplier_request' && !state.artifacts.letter_draft) {
    var d = draftSupplierRequest(state, {});
    if (d.error) return d;
  }
  if (args.action === 'finalize_package' && !state.result) return { error: 'calculate first' };
  state.seq++;
  state.pending = { type: 'approval', id: 'a' + state.seq, action: args.action, summary: args.summary || '' };
  return { pending: true };
}

function askUser(state, args) {
  state.seq++;
  state.pending = { type: 'question', id: 'q' + state.seq, question: args.question || '', options: Array.isArray(args.options) ? args.options.slice(0, 4) : [] };
  return { pending: true };
}

function sortedJSON(o) { var out = {}; Object.keys(o).sort().forEach(function (k) { out[k] = o[k]; }); return JSON.stringify(out); }

function applyApproval(state, decision, note) {
  var p = state.pending;
  if (!p || p.type !== 'approval') return { error: 'nothing waiting for approval' };
  state.pending = null;
  if (decision !== 'approve') return { action: p.action, decision: 'rejected', note: note || '' };
  if (p.action === 'send_supplier_request') {
    state.artifacts.letter_sent = { to: state.artifacts.letter_draft.to, at: new Date().toISOString(), simulated: true };
    return { action: p.action, decision: 'approved', outcome: 'Request queued to ' + state.artifacts.letter_draft.to + ' (email sending is simulated in this demo).' };
  }
  var r = state.result;
  var hash = SHA(sortedJSON(r.inputs) + '|' + D.version);
  var c = r.inputs.country, g = D.grid[c], pre = state.facts.precursor;
  var meta = { company: state.facts.company || '', countryName: COUNTRY_NAME[c] || c, address: '', contact: '',
    periodStart: state.monthly.year + '-01-01', periodEnd: state.monthly.year + '-12-31',
    productDesc: state.facts.product_description || 'Hot-rolled flat steel', routeName: r.inputs.route,
    gridFactor: g.value, gridSource: (g.src === 'tr_etkb' ? 'ETKB ' : 'Ember ') + g.year, preCn: pre.cn || '',
    preSource: r.inputs.q_pre === 'supplier' ? 'supplier declaration' : 'supplier declaration, partial year (provisional)',
    carbonPrice: 'none', version: D.version, hash: hash };
  state.artifacts.eu_rows = TL.euSummary(r, meta);
  state.artifacts.report = { sha256: hash, factor_version: D.version, created: new Date().toISOString(),
    embedded: r.embedded, ci95: [r.embedded_lo, r.embedded_hi], cost_actual_eur: r.actual.cost_eur, cost_default_eur: r.deflt.cost_eur,
    saving_eur: r.saving_eur, status: 'pre-report, not verified' };
  return { action: p.action, decision: 'approved', outcome: 'EU data file and pre-report created', sha256: hash };
}

function answerQuestion(state, answer) {
  var p = state.pending;
  if (!p || p.type !== 'question') return { error: 'no open question' };
  state.pending = null;
  return { question: p.question, answer: answer };
}

function finish(state, args) {
  state.done = true;
  state.artifacts.summary = args && args.summary ? args.summary : '';
  return { done: true };
}

module.exports = { newState: newState, addDocuments: addDocuments, listDocuments: listDocuments, ingestExtraction: ingestExtraction,
  confirmValue: confirmValue, setFact: setFact, buildMonthlyTable: buildMonthlyTable, acknowledgeAnomaly: acknowledgeAnomaly,
  calculateCbam: calculateCbam, planReduction: planReduction, draftSupplierRequest: draftSupplierRequest,
  requestApproval: requestApproval, askUser: askUser, applyApproval: applyApproval, answerQuestion: answerQuestion,
  finish: finish, blockers: blockers, normalizeUnit: normalizeUnit, unitKey: unitKey, monthsBetween: monthsBetween, monthsFromText: monthsFromText, METRICS: METRICS };
