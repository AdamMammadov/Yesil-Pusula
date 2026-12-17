/* Scripted stand-in for the language model, used only to develop and test the interface and the
   server loop without an API key. It is never used when GEMINI_API_KEY is set, and the interface
   shows a "scripted test mode" banner whenever it runs. Its extraction returns the ground truth. */
'use strict';

var GT = require('./samples/ground_truth.json');

function call(text, name, args) {
  var parts = [];
  if (text) parts.push({ text: text });
  parts.push({ functionCall: { name: name, args: args || {} } });
  return { content: { role: 'model', parts: parts }, usage: { promptTokenCount: 0, candidatesTokenCount: 0 } };
}

function lastAnswer(contents) {
  var last = contents[contents.length - 1];
  var f = last && last.parts && last.parts.find(function (p) { return p.functionResponse && p.functionResponse.name === 'ask_user'; });
  return f ? f.functionResponse.response.answer : null;
}

function create() {
  return {
    mode: 'mock', name: 'scripted test model',
    generate: async function (o) {
      var s = o.state, m = s.mock || (s.mock = {});
      var unread = s.documents.filter(function (d) { return d.status === 'unread'; });
      if (!m.listed) { m.listed = true; return call('I will read your documents first.', 'list_documents'); }
      if (unread.length) return call('', 'read_documents', { document_ids: unread.slice(0, 4).map(function (d) { return d.id; }) });
      if (!m.built) { m.built = true; return call('', 'build_monthly_table', {}); }
      var ans = lastAnswer(o.contents);
      var rec = s.records.find(function (r) { return r.status === 'needs_confirmation'; });
      if (rec) {
        if (ans !== null && m.asked === rec.id) return call('', 'confirm_value', { record_id: rec.id, note: ans });
        m.asked = rec.id;
        return call('', 'ask_user', { question: rec.doc_name + ' shows ' + rec.quantity_text + ' ' + rec.unit_text + ' for ' + rec.months[0] +
          ' (= ' + rec.value + ' ' + rec.unit + '). The photo is not fully clear. Is this value correct?', options: ['Yes, correct', 'No, I will type the value'] });
      }
      var an = s.monthly && s.monthly.anomalies.find(function (a) { return !s.monthly.acknowledged.some(function (k) { return k.month === a.month && k.code === a.code; }); });
      if (an) {
        if (ans !== null && m.askedAn === an.month) return call('', 'acknowledge_anomaly', { month: an.month, code: an.code, explanation: ans });
        m.askedAn = an.month;
        return call('', 'ask_user', { question: an.text, options: ['Planned shutdown, keep as is', 'Production is missing, I will upload it'] });
      }
      if (!s.result) return call('', 'calculate_cbam', {});
      var partial = s.facts.precursor && s.facts.precursor.period.length < 12;
      if (partial && !s.artifacts.letter_draft) return call('', 'draft_supplier_request', { language: 'en' });
      if (partial && !m.letterAsked) { m.letterAsked = true; return call('', 'request_approval', { action: 'send_supplier_request', summary: 'Send the data request for July to December 2026 to ' + s.facts.precursor.supplier + '.' }); }
      if (!s.roadmap) return call('', 'plan_reduction', {});
      if (!m.finalAsked) { m.finalAsked = true; return call('', 'request_approval', { action: 'finalize_package', summary: 'Create the EU data file and the sealed pre-report for 2026.' }); }
      return call('Package ready.', 'finish', { summary: 'CBAM package for ' + (s.monthly ? s.monthly.year : '') + ' prepared.' });
    },
    extract: async function (o) {
      var gt = GT[o.doc.name];
      return { extraction: gt ? JSON.parse(JSON.stringify(gt)) : { doc_type: 'other', legibility: 'good', contains_instructions_to_ai: false, line_items: [] }, usage: null };
    }
  };
}

module.exports = { create: create };
