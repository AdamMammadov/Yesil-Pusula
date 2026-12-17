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

async function execute(state, call, files, model, log) {
  var a = call.args || {};
  switch (call.name) {
    case 'list_documents': return T.listDocuments(state);
    case 'read_documents': {
      var ids = (Array.isArray(a.document_ids) ? a.document_ids : []).slice(0, 4);
      var results = [];
      for (var i = 0; i < ids.length; i++) {
        var doc = state.documents.find(function (d) { return d.id === ids[i]; });
        if (!doc) { results.push({ document: ids[i], error: 'unknown document id' }); continue; }
        if (doc.status === 'read') { results.push({ document: doc.name, doc_type: doc.extraction.doc_type, items: 0, note: 'already read' }); continue; }
        var file = files[doc.id];
        if (!file) { results.push({ document: doc.name, error: 'file content not available; ask the user to upload it again' }); continue; }
        try {
          var t0 = Date.now();
          var ex = await model.extract({ doc: doc, file: file, state: state });
          if (ex.usage) addUsage(state, ex.usage);
          var r = T.ingestExtraction(state, doc.id, ex.extraction);
          r.ms = Date.now() - t0;
          results.push(r);
        } catch (e) {
          if (e.rateLimited) {
            results.push({ document: doc.name, error: 'rate limited by the model provider; call read_documents again for this document' });
            state.retry_after = e.retryAfter;
          } else {
            doc.status = 'error';
            results.push({ document: doc.name, error: 'could not be read: ' + short(e.message, 120) });
          }
        }
      }
      return { results: results };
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

  var last = history[history.length - 1];
  if (!last || last.role !== 'user') return pack(state.done ? 'done' : 'need_input');
  if (state.usage.calls >= MAX_MODEL_CALLS) return pack('error', { error: 'This session reached its step limit. Start a new session.' });

  /* 2. One model call */
  var out, t0 = Date.now();
  try {
    out = await model.generate({ contents: history, state: state });
  } catch (e) {
    if (e.rateLimited) { state.retry_after = e.retryAfter; log.push({ kind: 'wait', name: 'rate limit', summary: 'model provider asked to wait ' + e.retryAfter + ' s' }); return pack('continue'); }
    throw e;
  }
  if (out.usage) addUsage(state, out.usage);
  var content = out.content;
  history.push(content);
  var parts = content.parts || [];
  parts.forEach(function (pt) { if (pt.text && !pt.thought) messages.push(pt.text.trim()); });
  if (messages.length) log.push({ kind: 'model', name: 'message', summary: short(messages.join(' '), 240), ms: Date.now() - t0 });

  var calls = parts.filter(function (pt) { return pt.functionCall; }).map(function (pt) { return pt.functionCall; });
  if (!calls.length) return pack(state.done ? 'done' : 'need_input');

  /* 3. Run the tools it chose */
  var responses = [], pausing = null;
  for (var i = 0; i < calls.length; i++) {
    var c = calls[i];
    if (PAUSING.indexOf(c.name) > -1) {
      if (pausing) responses.push(fr(c, { error: 'only one ask_user or request_approval per turn' }));
      else pausing = c;
      continue;
    }
    var t1 = Date.now();
    var r = await execute(state, c, files, model, log);
    log.push({ kind: 'tool', name: c.name, args: short(c.args || {}, 140), summary: summarize(c.name, c.args, r), ms: Date.now() - t1, error: !!(r && r.error) });
    responses.push(fr(c, r));
  }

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
