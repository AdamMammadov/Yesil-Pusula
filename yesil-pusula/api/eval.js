/* Vercel function for the public evaluation page. POST runs one test case: the documents are read by the
   same reader models and the same code as the agent (agent_tools.ingestExtraction), and the normalized
   records are returned for comparison with the expected values. Nothing is stored. */
'use strict';

var T = require('../agent/agent_tools.js');
var gemini = require('../agent/gemini.js');
var mock = require('../agent/mock.js');

function pickModel() {
  if (process.env.GEMINI_API_KEY) return gemini.create(process.env.GEMINI_API_KEY, process.env.GEMINI_MODEL, process.env.GEMINI_THINKING, process.env.GEMINI_EXTRACT_MODEL);
  if (process.env.AGENT_MOCK === '1') return mock.create();
  return null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  var model = pickModel();
  if (req.method === 'GET') return res.status(200).json({ ok: !!model, mode: model ? model.mode : 'unconfigured', model: model ? model.name : null, reader: model && model.reader || null });
  if (req.method !== 'POST') return res.status(405).json({ status: 'error', error: 'POST only' });
  if (!model) return res.status(503).json({ status: 'error', error: 'GEMINI_API_KEY is missing on this server.' });
  var body = req.body;
  try { if (typeof body === 'string') body = JSON.parse(body); } catch (e) { return res.status(400).json({ status: 'error', error: 'Invalid JSON' }); }
  var docs = body && Array.isArray(body.docs) ? body.docs : [];
  if (!docs.length || docs.length > 3) return res.status(400).json({ status: 'error', error: 'Send 1 to 3 documents per case.' });

  var state = T.newState();
  T.addDocuments(state, docs.map(function (d, i) { return { id: 'e' + i, name: String(d.name).slice(0, 120), mime: d.mime }; }));
  var t0 = Date.now();
  var outs = await Promise.all(docs.map(function (d, i) {
    var t = Date.now();
    var file = d.text !== undefined ? { text: String(d.text) } : { mime: d.mime, data: d.data };
    return model.extract({ doc: state.documents[i], file: file, state: state, slot: i })
      .then(function (ex) { return { ex: ex, ms: Date.now() - t }; }, function (err) { return { err: err, ms: Date.now() - t }; });
  }));
  var limited = outs.find(function (o) { return o.err && o.err.rateLimited; });
  if (limited) return res.status(200).json({ status: 'rate_limited', retry_after: limited.err.retryAfter });

  var docInfo = [];
  outs.forEach(function (o, i) {
    var doc = state.documents[i];
    if (o.err) { doc.status = 'error'; docInfo.push({ name: doc.name, error: String(o.err.message).slice(0, 200), ms: o.ms }); return; }
    if (o.ex.usage) { state.usage.calls++; state.usage.input_tokens += o.ex.usage.promptTokenCount || 0; state.usage.output_tokens += (o.ex.usage.candidatesTokenCount || 0) + (o.ex.usage.thoughtsTokenCount || 0); }
    var r = T.ingestExtraction(state, doc.id, o.ex.extraction);
    docInfo.push({ name: doc.name, ms: o.ms, model: o.ex.model || model.name, doc_type: r.doc_type, legibility: doc.extraction.legibility,
      injection: !!doc.extraction.contains_instructions_to_ai, duplicate_of: r.duplicate_of || null, flags: r.flags || [] });
  });

  var calc = null;
  if (body.calc) {
    var c = T.calculateCbam(state);
    calc = c.error ? { error: c.error, message: c.message || null } : { error: null };
  }
  var pre = state.facts.precursor;
  return res.status(200).json({
    status: 'ok', ms: Date.now() - t0, docs: docInfo, usage: state.usage,
    records: state.records.map(function (r) {
      return { doc: r.doc_name, metric: r.metric, start: r.months[0] || null, end: r.months[r.months.length - 1] || null,
        value: r.value, unit: r.unit, as_printed: (r.quantity_text || '') + ' ' + (r.unit_text || ''), status: r.status, confidence: r.confidence };
    }),
    facts: { company: state.facts.company || null, product_cn: state.facts.product_cn || null,
      precursor: pre ? { see: pre.see_direct, period: [pre.period[0], pre.period[pre.period.length - 1]] } : null },
    calc: calc
  });
};
