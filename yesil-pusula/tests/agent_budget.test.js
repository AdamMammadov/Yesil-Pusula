process.env.AGENT_BUDGET_MS = '150';
const test = require('node:test');
const assert = require('node:assert');
const runner = require('../agent/runner.js');
const mock = require('../agent/mock.js');
const GT = require('../agent/samples/ground_truth.json');

test('Yavaş model: bir istek zaman bütçesini aşınca iş yarıda saklanır ve sonraki istekte devam eder', async () => {
  const base = mock.create();
  const slow = Object.assign({}, base, { extract: async (o) => { await new Promise(r => setTimeout(r, 200)); return base.extract(o); } });
  const docs = Object.keys(GT).map((n, i) => ({ id: 'd' + i, name: n, mime: 'x' }));
  const files = {}; docs.forEach(d => { files[d.id] = { mime: 'x', data: 'AA==' }; });
  let body = { documents: docs, files, input: { type: 'start', text: 'go' } };
  let out, yields = 0;
  for (let i = 0; i < 120; i++) {
    out = await runner.step(body, slow);
    if (out.state.inflight) yields++;
    if (out.status === 'done') break;
    body = { state: out.state, history: out.history, files,
      input: out.status === 'need_approval' ? { type: 'approval', decision: 'approve' } : out.status === 'need_input' ? { type: 'answer', text: 'Yes' } : { type: 'continue' } };
  }
  assert.strictEqual(out.status, 'done');
  assert.ok(yields > 0, 'work was split across requests');
  assert.strictEqual(out.state.documents.filter(d => d.status === 'read').length, 10);
  assert.strictEqual(out.state.result.embedded, 0.278);
  const fc = out.history.filter(c => c.role === 'model').reduce((s, c) => s + c.parts.filter(p => p.functionCall).length, 0);
  const frs = out.history.filter(c => c.role === 'user').reduce((s, c) => s + (c.parts || []).filter(p => p.functionResponse).length, 0);
  assert.strictEqual(fc, frs, 'every function call got exactly one response');
});
