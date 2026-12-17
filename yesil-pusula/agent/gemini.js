/* Gemini API client (REST, no SDK). The key stays on the server.
   Thinking level is kept low: the hard reasoning (numbers, checks) is done by the engine, and Gemini 3
   models default to high thinking, which made a single call take 40-50 s. */
'use strict';

var P = require('./prompts.js');
var BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
var CALL_TIMEOUT_MS = 38000;
var PING_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function retryDelay(body) {
  try {
    var d = (body.error.details || []).find(function (x) { return String(x['@type'] || '').indexOf('RetryInfo') > -1; });
    if (d && d.retryDelay) return Math.ceil(parseFloat(d.retryDelay));
  } catch (e) { /* no detail */ }
  return 20;
}

function softError(msg, wait) { var e = new Error(msg); e.rateLimited = true; e.retryAfter = wait; return e; }

async function post(model, key, body, thinking) {
  var cfg = Object.assign({}, body.generationConfig || {});
  if (thinking && thinking !== 'default') cfg.thinkingConfig = { thinkingLevel: thinking };
  var payload = Object.assign({}, body, Object.keys(cfg).length ? { generationConfig: cfg } : {});
  for (var attempt = 0; attempt < 2; attempt++) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, CALL_TIMEOUT_MS);
    var r, text;
    try {
      r = await fetch(BASE + encodeURIComponent(model) + ':generateContent', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(payload), signal: ctl.signal
      });
      text = await r.text();
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') throw softError('model call took longer than ' + CALL_TIMEOUT_MS / 1000 + ' s', 2);
      throw e;
    }
    clearTimeout(timer);
    var json = null;
    try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
    if (r.status === 429 || r.status === 503) {
      var wait = r.status === 503 ? 5 : retryDelay(json || {});
      if (attempt === 0 && wait <= 4) { await sleep(wait * 1000); continue; }
      throw softError('rate limited', Math.min(Math.max(wait, 2), 60));
    }
    /* A model that does not accept the thinking setting: retry once without it. */
    if (r.status === 400 && payload.generationConfig && payload.generationConfig.thinkingConfig && /thinking/i.test(text)) {
      payload = Object.assign({}, payload); payload.generationConfig = Object.assign({}, payload.generationConfig);
      delete payload.generationConfig.thinkingConfig;
      continue;
    }
    if (!r.ok) throw new Error('Gemini ' + r.status + ': ' + (json && json.error ? json.error.message : text.slice(0, 200)));
    return json;
  }
  throw softError('model busy', 10);
}

function create(key, modelName, thinking, extractName) {
  var model = modelName || 'gemini-3.5-flash-lite';
  var level = thinking || 'low';
  /* Documents are read in parallel by two small models. Free-tier limits are counted per model, so
     spreading the reads (slot 0 -> first reader, slot 1 -> second) halves the waiting; when one model is
     rate-limited the other one is tried. A reader the key cannot use is dropped. */
  var readers = [extractName || 'gemini-3.1-flash-lite', model].filter(function (m, i, a) { return a.indexOf(m) === i; });
  return {
    mode: 'live', name: model, thinking: level, get reader() { return readers.join(' + '); },
    generate: async function (o) {
      var json = await post(model, key, {
        systemInstruction: { parts: [{ text: P.SYSTEM }] },
        contents: o.contents, tools: P.TOOLS, toolConfig: { functionCallingConfig: { mode: 'AUTO' } }
      }, level);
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
      var req = {
        contents: [{ role: 'user', parts: [{ text: P.EXTRACT_PROMPT }, { text: 'File name: ' + o.doc.name }, docPart] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: P.EXTRACT_SCHEMA }
      };
      var first = (o.slot || 0) % readers.length;
      var order = readers.slice(first).concat(readers.slice(0, first));
      var json, used, lastErr;
      for (var i = 0; i < order.length && !json; i++) {
        try { json = await post(order[i], key, req, level); used = order[i]; }
        catch (e) {
          lastErr = e;
          if (!e.rateLimited && /Gemini (400|403|404)/.test(e.message) && order[i] !== model) {
            readers = readers.filter(function (m) { return m !== order[i]; });
            continue;
          }
          if (!e.rateLimited) throw e;
        }
      }
      if (!json) throw lastErr;
      var cand = json.candidates && json.candidates[0];
      var txt = cand && cand.content && cand.content.parts ? cand.content.parts.filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join('') : '';
      var parsed;
      try { parsed = JSON.parse(txt); } catch (e) { throw new Error('extraction was not valid JSON'); }
      return { extraction: parsed, usage: json.usageMetadata, model: used };
    },
    ping: async function (other) {
      var m = PING_MODELS.indexOf(other) > -1 ? other : model;
      var out = { model: m };
      var t0 = Date.now();
      try { await fetch('https://generativelanguage.googleapis.com/', { method: 'GET' }); out.network_ms = Date.now() - t0; } catch (e) { out.network_error = String(e.message); }
      var t1 = Date.now();
      try {
        var json = await post(m, key, { contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }] }, level);
        out.model_ms = Date.now() - t1; out.usage = json.usageMetadata;
      } catch (e) { out.model_ms = Date.now() - t1; out.error = String(e.message); }
      return out;
    }
  };
}

module.exports = { create: create };
