/* One agent step per HTTP request: resolve what the user answered or approved, call the model once,
   run the tools it chose, and return. The browser keeps the state and calls again while status is "continue".
   Short steps keep each request well inside serverless time limits and let the interface show progress live. */
'use strict';

var T = require('./agent_tools.js');

var MAX_MODEL_CALLS = 80;
var PAUSING = ['ask_user', 'request_approval'];

function short(o, n) {
  var s = typeof o === 'string' ? o : JSON.stringify(o);
  n = n || 160;
  return s && s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function summarize(name, args, res) {
  if (res && res.error) return 'error: ' + (res.message || res.error) + (res.blocking ? ' (' + res.blocking.join('; ') + ')' : '');
  switch (name) {
    case 'list_documents': return res.documents.length + ' documents, ' + res.documents.filter(function (d) { return d.status === 'unread'; }).length + ' unread';
    case 'read_documents': return res.results.map(function (r) {
      return r.error ? r.document + ': ' + r.error : r.document + ': ' + r.doc_type + ', ' + r.items + (r.items === 1 ? ' value' : ' values') +
        (r.needs_confirmation ? ', ' + r.needs_confirmation + ' to confirm' : '') + (r.duplicate_of ? ', duplicate' : '') + (r.flags && r.flags.length && !r.duplicate_of ? ', flagged' : '');
    }).join(' | ');
    case 'build_monthly_table': return 'year ' + res.year + ': ' + res.blocking.length + ' blocking issue(s)' + (res.blocking.length ? ' - ' + res.blocking.join('; ') : '');
    case 'confirm_value': return res.record + ' ' + res.status + (res.value !== undefined ? ' = ' + res.value + ' ' + res.unit : '');
    case 'acknowledge_anomaly': return res.acknowledged + ' explained: ' + res.explanation;
    case 'calculate_cbam': return res.embedded_tco2e_per_t + ' tCO2e/t (95%: ' + res.ci95.map(function (x) { return x.toFixed(3); }).join(' to ') + '); CBAM cost ' + res.cbam_cost_actual_eur + ' € with actual data vs ' + res.cbam_cost_default_eur + ' € with EU default';
    case 'plan_reduction': return res.top3.map(function (m) { return m.measure; }).join('; ');
    case 'draft_supplier_request': return 'letter to ' + res.to + ' for ' + res.period;
    case 'finish': return 'done';
    default: return short(res);
  }
}

function fr(call, response) {
  var f = { name: call.name, response: response };
  if (call.id) f.id = call.id;
  return { functionResponse: f };
}

/* Each HTTP request may start a model call only while it is inside this budget, so that no request
   comes near the serverless time limit. Unfinished work is kept in state.inflight and resumed next request. */
var BUDGET_MS = Number(process.env.AGENT_BUDGET_MS) || 18000;

async function execute(state, call, files, model, clock) {
  var a = call.args || {};
  switch (call.name) {
    case 'list_documents': return T.listDocuments(state);
    case 'read_documents': {
      var inf = state.inflight;
      var job = inf.read || (inf.read = { ids: (Array.isArray(a.document_ids) ? a.document_ids : []).slice(0, 4), j: 0, results: [] });
      while (job.j < job.ids.length) {
        var id = job.ids[job.j];
        var doc = state.documents.find(function (d) { return d.id === id; });
        if (!doc) { job.results.push({ document: id, error: 'unknown document id' }); job.j++; continue; }
        if (doc.status === 'read') { job.results.push({ document: doc.name, doc_type: doc.extraction.doc_type, items: 0, note: 'already read' }); job.j++; continue; }
        var file = files[doc.id];
        if (!file) { job.results.push({ document: doc.name, error: 'file content not available; ask the user to upload it again' }); job.j++; continue; }
        if (Date.now() - clock.start > BUDGET_MS) return { yield: true };
        try {
          var t0 = Date.now();
          var ex = await model.extract({ doc: doc, file: file, state: state });
          if (ex.usage) addUsage(state, ex.usage);
          var r = T.ingestExtraction(state, doc.id, ex.extraction);
          r.ms = Date.now() - t0;
          job.results.push(r);
          clock.log.push({ kind: 'read', name: 'read ' + doc.name + (ex.model ? ' (' + ex.model + ')' : ''), summary: r.doc_type + ', ' + r.items + (r.items === 1 ? ' value' : ' values') +
            (r.needs_confirmation ? ', ' + r.needs_confirmation + ' to confirm' : '') + (r.duplicate_of ? ', duplicate of ' + r.duplicate_of : '') + (r.precursor ? ', ' + r.precursor : '') + (r.flags && r.flags.length && !r.duplicate_of ? ', flagged: ' + r.flags[0] : ''), ms: r.ms });
        } catch (e) {
          if (e.rateLimited) { state.retry_after = e.retryAfter; clock.log.push({ kind: 'wait', name: 'wait', summary: e.message + '; retrying in ' + e.retryAfter + ' s' }); return { yield: true }; }
          doc.status = 'error';
          job.results.push({ document: doc.name, error: 'could not be read: ' + short(e.message, 120) });
        }
        job.j++;
      }
      delete inf.read;
      return { results: job.results };
    }
    case 'build_monthly_table': return T.buildMonthlyTable(state, a);
    case 'confirm_value': return T.confirmValue(state, a);
    case 'acknowledge_anomaly': return T.acknowledgeAnomaly(state, a);
    case 'set_fact': return T.setFact(state, a);
    case 'calculate_cbam': return T.calculateCbam(state);
    case 'plan_reduction': return T.planReduction(state);
    case 'draft_supplier_request': return T.draftSupplierRequest(state, a);
    case 'finish': return T.finish(state, a);
    default: return { error: 'unknown tool ' + call.name };
  }
}

function addUsage(state, u) {
  state.usage.calls += 1;
  state.usage.input_tokens += u.promptTokenCount || 0;
  state.usage.output_tokens += (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
}

function publicPending(p) {
  if (!p) return null;
  var o = {}; Object.keys(p).forEach(function (k) { if (k !== 'other_responses') o[k] = p[k]; });
  return o;
}

async function step(req, model) {
  var state = req.state || T.newState();
  var history = Array.isArray(req.history) ? req.history : [];
  var files = req.files || {};
  var input = req.input || { type: 'continue' };
  var log = [];
  var messages = [];
  delete state.retry_after;
  if (Array.isArray(req.documents)) T.addDocuments(state, req.documents);

  function pack(status, extra) {
    var out = { status: status, state: state, history: history, log: log, message: messages.join(' ').trim(),
      pending: publicPending(state.pending), mode: model.mode, model: model.name, usage: state.usage };
    if (state.retry_after) out.retry_after = state.retry_after;
    Object.keys(extra || {}).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  /* 1. What the person did since the last step */
  if (state.pending) {
    var p = state.pending, other = p.other_responses || [], res;
    if (p.type === 'question' && input.type === 'answer') {
      res = T.answerQuestion(state, String(input.text || '').slice(0, 600));
      history.push({ role: 'user', parts: other.concat([fr({ name: 'ask_user', id: p.call_id }, res)]) });
      log.push({ kind: 'human', name: 'answer', summary: short(res.answer, 200) });
    } else if (p.type === 'approval' && input.type === 'approval') {
      res = T.applyApproval(state, input.decision === 'approve' ? 'approve' : 'reject', String(input.note || '').slice(0, 300));
      history.push({ role: 'user', parts: other.concat([fr({ name: 'request_approval', id: p.call_id }, res)]) });
      log.push({ kind: 'human', name: res.decision === 'approved' ? 'approved' : 'rejected', summary: p.action + (res.outcome ? ': ' + res.outcome : '') });
    } else {
      return pack(p.type === 'approval' ? 'need_approval' : 'need_input');
    }
  } else if ((input.type === 'message' || input.type === 'start') && input.text) {
    history.push({ role: 'user', parts: [{ text: String(input.text).slice(0, 1500) }] });
    log.push({ kind: 'human', name: 'message', summary: short(input.text, 200) });
  }

  var clock = { start: Date.now(), log: log };

  /* 2. One model call, unless earlier tool work is still in flight */
  if (!state.inflight) {
    var last = history[history.length - 1];
    if (!last || last.role !== 'user') return pack(state.done ? 'done' : 'need_input');
    if (state.usage.calls >= MAX_MODEL_CALLS) return pack('error', { error: 'This session reached its step limit. Start a new session.' });
    var out, t0 = Date.now();
    try {
      out = await model.generate({ contents: history, state: state });
    } catch (e) {
      if (e.rateLimited) { state.retry_after = e.retryAfter; log.push({ kind: 'wait', name: 'wait', summary: e.message + '; retrying in ' + e.retryAfter + ' s' }); return pack('continue'); }
      throw e;
    }
    if (out.usage) addUsage(state, out.usage);
    var content = out.content;
    history.push(content);
    var parts = content.parts || [];
    parts.forEach(function (pt) { if (pt.text && !pt.thought) messages.push(pt.text.trim()); });
    var calls = parts.filter(function (pt) { return pt.functionCall; }).map(function (pt) { return pt.functionCall; });
    log.push({ kind: 'model', name: 'model', summary: (messages.length ? short(messages.join(' '), 200) + ' ' : '') +
      (calls.length ? '-> ' + calls.map(function (c) { return c.name; }).join(', ') : ''), ms: Date.now() - t0 });
    if (!calls.length) return pack(state.done ? 'done' : 'need_input');
    state.inflight = { calls: calls, i: 0, responses: [], pausing: null };
  }

  /* 3. Run the tools it chose (resumable) */
  var inf = state.inflight;
  while (inf.i < inf.calls.length) {
    var c = inf.calls[inf.i];
    if (PAUSING.indexOf(c.name) > -1) {
      if (inf.pausing) inf.responses.push(fr(c, { error: 'only one ask_user or request_approval per turn' }));
      else inf.pausing = c;
      inf.i++;
      continue;
    }
    var t1 = Date.now();
    var r = await execute(state, c, files, model, clock);
    if (r && r.yield) return pack('continue');
    if (c.name !== 'read_documents') log.push({ kind: 'tool', name: c.name, args: short(c.args || {}, 140), summary: summarize(c.name, c.args, r), ms: Date.now() - t1, error: !!(r && r.error) });
    else log.push({ kind: 'tool', name: c.name, summary: summarize(c.name, c.args, r), error: false });
    inf.responses.push(fr(c, r));
    inf.i++;
  }
  var responses = inf.responses, pausing = inf.pausing;
  delete state.inflight;

  if (pausing) {
    var pr = pausing.name === 'ask_user' ? T.askUser(state, pausing.args || {}) : T.requestApproval(state, pausing.args || {});
    if (pr.error) {
      responses.push(fr(pausing, pr));
      log.push({ kind: 'tool', name: pausing.name, args: short(pausing.args || {}, 140), summary: 'error: ' + pr.error, error: true });
    } else {
      state.pending.other_responses = responses;
      state.pending.call_id = pausing.id || null;
      log.push({ kind: pausing.name === 'ask_user' ? 'question' : 'approval', name: pausing.name,
        summary: pausing.name === 'ask_user' ? state.pending.question : state.pending.action + ': ' + state.pending.summary });
      return pack(pausing.name === 'ask_user' ? 'need_input' : 'need_approval');
    }
  }
  history.push({ role: 'user', parts: responses });
  return pack(state.done ? 'done' : 'continue');
}

module.exports = { step: step };
