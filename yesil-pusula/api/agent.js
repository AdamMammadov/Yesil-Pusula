/* Vercel serverless function: POST /api/agent runs one agent step; GET /api/agent reports the mode. */
'use strict';

var runner = require('../agent/runner.js');
var gemini = require('../agent/gemini.js');
var mock = require('../agent/mock.js');

var MAX_BODY_CHARS = 4200000;

function pickModel() {
  if (process.env.GEMINI_API_KEY) return gemini.create(process.env.GEMINI_API_KEY, process.env.GEMINI_MODEL, process.env.GEMINI_THINKING, process.env.GEMINI_EXTRACT_MODEL);
  if (process.env.AGENT_MOCK === '1') return mock.create();
  return null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  var model = pickModel();
  if (req.method === 'GET') {
    var info = { ok: !!model, mode: model ? model.mode : 'unconfigured', model: model ? model.name : null, thinking: model && model.thinking || null, reader: model && model.reader || null };
    /* /api/agent?ping=1 measures one tiny model call, to check latency after a configuration change */
    if (model && model.ping && req.query && req.query.ping) {
      try { info.ping = await model.ping(String(req.query.model || '')); } catch (e) { info.ping = { error: String(e.message || e).slice(0, 200) }; }
    }
    return res.status(200).json(info);
  }
  if (req.method !== 'POST') return res.status(405).json({ status: 'error', error: 'POST only' });
  if (!model) return res.status(503).json({ status: 'error', error: 'The agent is not configured on this server (GEMINI_API_KEY is missing).' });
  var body = req.body;
  try {
    if (typeof body === 'string') {
      if (body.length > MAX_BODY_CHARS) return res.status(413).json({ status: 'error', error: 'Request too large. Upload smaller files.' });
      body = JSON.parse(body);
    }
  } catch (e) { return res.status(400).json({ status: 'error', error: 'Invalid JSON' }); }
  if (!body || typeof body !== 'object') return res.status(400).json({ status: 'error', error: 'Empty request' });
  try {
    var out = await runner.step(body, model);
    return res.status(200).json(out);
  } catch (e) {
    return res.status(500).json({ status: 'error', error: String(e && e.message || e).slice(0, 300) });
  }
};
