/* Gemini API client (REST, no SDK). The key stays on the server. */
'use strict';

var P = require('./prompts.js');
var BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function retryDelay(body) {
  try {
    var d = (body.error.details || []).find(function (x) { return String(x['@type'] || '').indexOf('RetryInfo') > -1; });
    if (d && d.retryDelay) return Math.ceil(parseFloat(d.retryDelay));
  } catch (e) { /* no detail */ }
  return 20;
}

async function post(model, key, body) {
  for (var attempt = 0; attempt < 2; attempt++) {
    var r = await fetch(BASE + encodeURIComponent(model) + ':generateContent', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body)
    });
    var text = await r.text();
    var json = null;
    try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
    if (r.status === 429 || r.status === 503) {
      var wait = r.status === 503 ? 5 : retryDelay(json || {});
      if (attempt === 0 && wait <= 8) { await sleep(wait * 1000); continue; }
      var err = new Error('rate limited'); err.rateLimited = true; err.retryAfter = Math.min(Math.max(wait, 5), 60); throw err;
    }
    if (!r.ok) throw new Error('Gemini ' + r.status + ': ' + (json && json.error ? json.error.message : text.slice(0, 200)));
    return json;
  }
}

function create(key, modelName) {
  var model = modelName || 'gemini-3.6-flash';
  return {
    mode: 'live', name: model,
    generate: async function (o) {
      var json = await post(model, key, {
        systemInstruction: { parts: [{ text: P.SYSTEM }] },
        contents: o.contents, tools: P.TOOLS, toolConfig: { functionCallingConfig: { mode: 'AUTO' } }
      });
      var cand = json.candidates && json.candidates[0];
      if (!cand || !cand.content) throw new Error('model returned no content' + (json.promptFeedback ? ' (' + JSON.stringify(json.promptFeedback) + ')' : ''));
      if (!cand.content.parts) cand.content.parts = [];
      cand.content.role = 'model';
      return { content: cand.content, usage: json.usageMetadata };
    },
    extract: async function (o) {
      var f = o.file;
      var docPart = f.text !== undefined ? { text: 'DOCUMENT "' + o.doc.name + '" (spreadsheet converted to CSV):\n' + String(f.text).slice(0, 60000) }
        : { inlineData: { mimeType: f.mime, data: f.data } };
      var json = await post(model, key, {
        contents: [{ role: 'user', parts: [{ text: P.EXTRACT_PROMPT }, { text: 'File name: ' + o.doc.name }, docPart] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: P.EXTRACT_SCHEMA }
      });
      var cand = json.candidates && json.candidates[0];
      var txt = cand && cand.content && cand.content.parts ? cand.content.parts.filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join('') : '';
      var parsed;
      try { parsed = JSON.parse(txt); } catch (e) { throw new Error('extraction was not valid JSON'); }
      return { extraction: parsed, usage: json.usageMetadata };
    }
  };
}

module.exports = { create: create };
