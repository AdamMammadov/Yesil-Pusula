const test = require('node:test');
const assert = require('node:assert');
const runner = require('../agent/runner.js');
const mock = require('../agent/mock.js');
const gemini = require('../agent/gemini.js');
const GT = require('../agent/samples/ground_truth.json');

async function runSession(model, answers) {
  const docs = Object.keys(GT).map((n, i) => ({ id: 'd' + i, name: n, mime: 'application/pdf' }));
  const files = {}; docs.forEach(d => { files[d.id] = { mime: d.mime, data: 'AA==' }; });
  let body = { documents: docs, files, input: { type: 'start', text: 'Prepare the 2026 CBAM package.' } };
  let out, steps = 0, asked = [], approvals = [];
  while (steps++ < 60) {
    out = await runner.step(body, model);
    body = { state: out.state, history: out.history, files, input: { type: 'continue' } };
    if (out.status === 'continue') continue;
    if (out.status === 'need_input' && out.pending) { asked.push(out.pending.question); body.input = { type: 'answer', text: answers.shift() || 'Yes' }; continue; }
    if (out.status === 'need_approval') { approvals.push(out.pending.action); body.input = { type: 'approval', decision: 'approve' }; continue; }
    break;
  }
  return { out, asked, approvals, steps };
}

test('Ajan döngüsü uçtan uca: 2 soru, 2 onay, sonuç ve AB dosyası (senaryolu model)', async () => {
  const { out, asked, approvals } = await runSession(mock.create(), ['Yes, correct', 'Planned maintenance shutdown']);
  assert.strictEqual(out.status, 'done', JSON.stringify(out).slice(0, 400));
  assert.strictEqual(asked.length, 2);
  assert.deepStrictEqual(approvals, ['send_supplier_request', 'finalize_package']);
  assert.strictEqual(out.state.result.embedded, 0.278);
  assert.ok(out.state.artifacts.letter_sent.simulated);
  assert.match(out.state.artifacts.report.sha256, /^[0-9a-f]{64}$/);
});

test('Onay bekleyen işlem cevapsız yeni istekte yürütülmez', async () => {
  const model = mock.create();
  const docs = Object.keys(GT).map((n, i) => ({ id: 'd' + i, name: n, mime: 'x' }));
  const files = {}; docs.forEach(d => { files[d.id] = { mime: 'x', data: 'AA==' }; });
  let body = { documents: docs, files, input: { type: 'start', text: 'go' } };
  let out;
  for (let i = 0; i < 40; i++) {
    out = await runner.step(body, model);
    if (out.status === 'need_approval') break;
    body = { state: out.state, history: out.history, files, input: out.pending ? { type: 'answer', text: 'Yes' } : { type: 'continue' } };
  }
  assert.strictEqual(out.status, 'need_approval');
  const again = await runner.step({ state: out.state, history: out.history, files, input: { type: 'continue' } }, model);
  assert.strictEqual(again.status, 'need_approval');
  assert.ok(!again.state.artifacts.letter_sent);
});

test('Gemini istemcisi: anahtar başlıkta, araç bildirimi ve funcionResponse kimliği doğru gider; 429 bekleme süresi okunur', async () => {
  const sent = [];
  const orig = global.fetch;
  let n = 0;
  global.fetch = async (url, opt) => {
    sent.push({ url, opt, body: JSON.parse(opt.body) });
    n++;
    if (n === 1) return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'list_documents', args: {} }, thoughtSignature: 'sig' }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } }), { status: 200 });
    return new Response(JSON.stringify({ error: { code: 429, message: 'quota', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '31s' }] } }), { status: 429 });
  };
  try {
    const model = gemini.create('test-key', 'gemini-test');
    const out = await runner.step({ documents: [{ id: 'd0', name: 'a.pdf', mime: 'application/pdf' }], input: { type: 'start', text: 'go' } }, model);
    assert.strictEqual(sent[0].opt.headers['x-goog-api-key'], 'test-key');
    assert.ok(!sent[0].url.includes('test-key'));
    assert.ok(sent[0].body.tools[0].functionDeclarations.some(f => f.name === 'calculate_cbam'));
    assert.strictEqual(out.status, 'continue');
    const lastTwo = out.history.slice(-2);
    assert.strictEqual(lastTwo[0].parts[0].thoughtSignature, 'sig', 'model turn kept verbatim');
    assert.strictEqual(lastTwo[1].parts[0].functionResponse.id, 'c1');
    const next = await runner.step({ state: out.state, history: out.history, input: { type: 'continue' } }, model);
    assert.strictEqual(next.status, 'continue');
    assert.strictEqual(next.retry_after, 31);
    assert.strictEqual(next.history.length, out.history.length, 'nothing appended on rate limit');
  } finally { global.fetch = orig; }
});

test('Hızlı akış: 10 belge tek adımda okunur ve tüm görev en fazla 7 model çağrısında biter', async () => {
  const base = mock.create();
  let calls = 0;
  const counted = Object.assign({}, base, { generate: async (o) => { calls++; return base.generate(o); } });
  const { out, asked, approvals } = await runSession(counted, ['Yes, correct', 'Planned maintenance shutdown']);
  assert.strictEqual(out.status, 'done');
  assert.strictEqual(asked.length, 2);
  assert.strictEqual(approvals.length, 2);
  assert.ok(calls <= 7, 'planner calls: ' + calls);
  assert.ok(out.state.roadmap, 'reduction plan comes with the calculation');
});
