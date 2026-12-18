const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const T = require('../agent/agent_tools.js');
const E = require('../js/engine.js');
const D = require('../js/data.js');

const GT = JSON.parse(fs.readFileSync(path.join(__dirname, '../agent/samples/ground_truth.json'), 'utf8'));
const NAMES = Object.keys(GT);

function loaded() {
  const s = T.newState();
  T.addDocuments(s, NAMES.map((n, i) => ({ id: 'd' + i, name: n, mime: 'x' })));
  NAMES.forEach((n, i) => T.ingestExtraction(s, 'd' + i, GT[n]));
  return s;
}
const rec = (s, doc, metric) => s.records.find(r => r.doc_name === doc && r.metric === metric);

test('Birim çevirme kodla yapılır: kWh -> MWh, Sm3 -> m3, kg -> t; bilinmeyen birim reddedilir', () => {
  assert.strictEqual(T.normalizeUnit('electricity', 'kWh').factor, 0.001);
  assert.strictEqual(T.normalizeUnit('natural_gas', 'Sm³').factor, 1);
  assert.strictEqual(T.normalizeUnit('production', 'kg').factor, 0.001);
  assert.strictEqual(T.normalizeUnit('electricity', 'litre'), null);
});

test('Türk sayı biçimi doğru okunur (54.000 kWh = 54 MWh, 800,00 L = 800 L)', () => {
  const s = loaded();
  assert.strictEqual(s.records.find(r => r.metric === 'electricity' && r.months[0] === '2026-01').value, 54);
  assert.strictEqual(s.records.find(r => r.metric === 'diesel' && r.months[0] === '2026-01').value, 800);
});

test('Aynı belge numarası iki kez yüklenince ikinci dosya toplamdan çıkarılır', () => {
  const s = loaded();
  const dup = s.documents.find(d => d.name === 'tarama_0042.pdf');
  assert.ok(dup.duplicate_of);
  assert.strictEqual(rec(s, 'tarama_0042.pdf', 'natural_gas').status, 'duplicate');
});

test('Düşük güvenli değer onay bekler ve o ay eksik sayılır', () => {
  const s = loaded();
  const dec = rec(s, 'IMG_20270104_elektrik_aralik.jpg', 'electricity');
  assert.strictEqual(dec.status, 'needs_confirmation');
  const m = T.buildMonthlyTable(s, {});
  assert.deepStrictEqual(m.missing_months.electricity, ['2026-12']);
  assert.ok(m.blocking.some(b => b.includes('confirmation')));
  assert.ok(T.calculateCbam(s).error);
});

test('Üç aylık doğalgaz üretime göre bölünür; üretimsiz ağustosa gaz yazılmaz, yıllık toplam değişmez', () => {
  const s = loaded();
  const m = T.buildMonthlyTable(s, {});
  assert.strictEqual(m.totals.gas_m3, 175000);
  assert.strictEqual(s.monthly.rows[7].gas_m3, 0);
  assert.ok(m.anomalies.some(a => a.month === '2026-08' && a.code === 'energy_no_prod'));
});

test('Onay ve açıklamadan sonra sonuç motorun DEMO hesabıyla aynı (0,278 tCO2e/t; varsayılan 439.600 €)', () => {
  const s = loaded();
  T.buildMonthlyTable(s, {});
  T.confirmValue(s, { record_id: rec(s, 'IMG_20270104_elektrik_aralik.jpg', 'electricity').id, note: 'checked on paper invoice' });
  T.acknowledgeAnomaly(s, { month: '2026-08', explanation: 'planned maintenance shutdown' });
  T.buildMonthlyTable(s, {});
  const out = T.calculateCbam(s);
  assert.ok(!out.error, JSON.stringify(out));
  const ref = E.calculate({ country: 'TR', product: '7208', year: 2026, production_t: 5000, export_t: 4000, electricity_mwh: 600, q_elec: 'invoice',
    gas_m3: 175000, q_gas: 'invoice', diesel_l: 8000, q_diesel: 'invoice', precursor_t: 5150, precursor_int: 0.2, q_pre: 'estimate', route: 'Scrap-EAF' }, D);
  assert.strictEqual(out.embedded_tco2e_per_t, 0.278);
  assert.strictEqual(out.embedded_tco2e_per_t, ref.embedded);
  assert.strictEqual(out.cbam_cost_default_eur, ref.deflt.cost_eur);
  assert.strictEqual(out.cbam_cost_actual_eur, ref.actual.cost_eur);
  assert.match(out.precursor_data, /6 of 12 months/);
});

test('Kapsam dışı ürün için hesap yapılmaz', () => {
  const s = loaded();
  T.buildMonthlyTable(s, {});
  T.confirmValue(s, { record_id: rec(s, 'IMG_20270104_elektrik_aralik.jpg', 'electricity').id });
  T.acknowledgeAnomaly(s, { month: '2026-08' });
  T.setFact(s, { name: 'product_cn', value: '2523' });
  const out = T.calculateCbam(s);
  assert.strictEqual(out.error, 'out_of_scope');
  assert.strictEqual(s.result, null);
});

test('Gönderme ve sonlandırma yalnız insan onayıyla olur; red durumunda hiçbir şey üretilmez', () => {
  const s = loaded();
  T.buildMonthlyTable(s, {});
  T.confirmValue(s, { record_id: rec(s, 'IMG_20270104_elektrik_aralik.jpg', 'electricity').id });
  T.acknowledgeAnomaly(s, { month: '2026-08' });
  T.calculateCbam(s);
  assert.ok(T.requestApproval(s, { action: 'send_supplier_request' }).pending, 'the letter is drafted automatically');
  assert.strictEqual(s.artifacts.letter_draft.period, '2026-07 to 2026-12');
  assert.match(s.artifacts.letter_draft.text, /Sample Billet Works LLC/);
  assert.ok(!s.artifacts.letter_sent, 'nothing is sent before approval');
  assert.strictEqual(T.applyApproval(s, 'reject', 'not now').decision, 'rejected');
  assert.ok(!s.artifacts.letter_sent);
  T.requestApproval(s, { action: 'finalize_package' });
  const fin = T.applyApproval(s, 'approve');
  assert.match(fin.sha256, /^[0-9a-f]{64}$/);
  assert.ok(s.artifacts.eu_rows.some(r => r[0] === 'cbam_embedded' && r[1] === 0.278));
});

test('Azaltım planı motorun önlem kütüphanesinden gelir', () => {
  const s = loaded();
  T.buildMonthlyTable(s, {});
  T.confirmValue(s, { record_id: rec(s, 'IMG_20270104_elektrik_aralik.jpg', 'electricity').id });
  T.acknowledgeAnomaly(s, { month: '2026-08' });
  T.calculateCbam(s);
  const p = T.planReduction(s);
  assert.strictEqual(p.top3.length, 3);
  assert.ok(p.projection.cumulative_saving_eur > 0);
});

test('Yapay zekâya talimat içeren belge işaretlenir', () => {
  const s = T.newState();
  T.addDocuments(s, [{ id: 'x', name: 'evil.pdf', mime: 'application/pdf' }]);
  const out = T.ingestExtraction(s, 'x', { doc_type: 'other', contains_instructions_to_ai: true, line_items: [] });
  assert.ok(out.flags[0].includes('not followed'));
});

test('Model sayının yanına birim yazsa da doğru okunur; okunamayan tedarikçi değeri hesabı durdurur (canlı testte bulunan hata)', () => {
  const g = JSON.parse(JSON.stringify(GT));
  g['billet_supplier_declaration_H1.pdf'].precursor.see_direct = '0.20 tCO2e/t';
  g['elektrik_2026_ocak-kasim.pdf'].line_items[0].quantity_text = '54.000 kWh';
  const s = T.newState();
  T.addDocuments(s, NAMES.map((n, i) => ({ id: 'd' + i, name: n, mime: 'x' })));
  NAMES.forEach((n, i) => T.ingestExtraction(s, 'd' + i, g[n]));
  assert.strictEqual(s.facts.precursor.see_direct, 0.2);
  assert.strictEqual(s.records.find(r => r.metric === 'electricity' && r.months[0] === '2026-01').value, 54);
  T.buildMonthlyTable(s, {});
  T.confirmValue(s, { record_id: rec(s, 'IMG_20270104_elektrik_aralik.jpg', 'electricity').id });
  T.acknowledgeAnomaly(s, { month: '2026-08' });
  assert.strictEqual(T.calculateCbam(s).embedded_tco2e_per_t, 0.278);

  const bad = JSON.parse(JSON.stringify(GT));
  bad['billet_supplier_declaration_H1.pdf'].precursor.see_direct = 'see attachment';
  const s2 = T.newState();
  T.addDocuments(s2, NAMES.map((n, i) => ({ id: 'd' + i, name: n, mime: 'x' })));
  NAMES.forEach((n, i) => T.ingestExtraction(s2, 'd' + i, bad[n]));
  T.buildMonthlyTable(s2, {});
  T.confirmValue(s2, { record_id: rec(s2, 'IMG_20270104_elektrik_aralik.jpg', 'electricity').id });
  T.acknowledgeAnomaly(s2, { month: '2026-08' });
  const out = T.calculateCbam(s2);
  assert.strictEqual(out.error, 'cannot calculate yet');
  assert.ok(out.blocking.some(b => b.includes('precursor')));
});

test('Tedarikçi bəyannaməsindəki CN (kütük 7207) firmanın məhsul kodunu dəyişmir; sıra fərq etmir (canlı testdə bulunan 2. hata)', () => {
  const g = JSON.parse(JSON.stringify(GT));
  g['billet_supplier_declaration_H1.pdf'].company_facts = { company: 'Sample Billet Works LLC', product_cn: '720711', country: 'Türkiye', production_route: 'Scrap-EAF' };
  const order = ['billet_supplier_declaration_H1.pdf'].concat(NAMES.filter(n => n !== 'billet_supplier_declaration_H1.pdf'));
  const s = T.newState();
  T.addDocuments(s, order.map((n, i) => ({ id: 'd' + i, name: n, mime: 'x' })));
  order.forEach((n, i) => T.ingestExtraction(s, 'd' + i, g[n]));
  assert.strictEqual(s.facts.product_cn, '7208');
  assert.strictEqual(s.facts.company, 'DEMO Çelik Sanayi Ltd. Şti.');
  T.buildMonthlyTable(s, {});
  T.confirmValue(s, { record_id: rec(s, 'IMG_20270104_elektrik_aralik.jpg', 'electricity').id });
  T.acknowledgeAnomaly(s, { month: '2026-08' });
  const out = T.calculateCbam(s);
  assert.strictEqual(out.cbam_cost_default_eur, 439605);
  assert.strictEqual(out.cbam_cost_actual_eur, 68432);
});

test('Dönem biçimleri: 06/2026, 01.06.2026, June 2026, Haziran 2026 aynı aya çevrilir (canlı testte bulunan 3. hata)', () => {
  assert.deepStrictEqual(T.monthsBetween('01/2026', '06/2026').length, 6);
  assert.deepStrictEqual(T.monthsBetween('2026-01', '30.06.2026').slice(-1), ['2026-06']);
  assert.deepStrictEqual(T.monthsBetween('January 2026', 'Haziran 2026').length, 6);
  assert.deepStrictEqual(T.monthsBetween('2026-01', 'later'), [], 'unreadable end is not collapsed to one month');
  const g = JSON.parse(JSON.stringify(GT));
  g['billet_supplier_declaration_H1.pdf'].precursor.period_end = '06/2026';
  const s = T.newState();
  T.addDocuments(s, NAMES.map((n, i) => ({ id: 'd' + i, name: n, mime: 'x' })));
  NAMES.forEach((n, i) => T.ingestExtraction(s, 'd' + i, g[n]));
  assert.strictEqual(s.facts.precursor.period.length, 6);
  T.buildMonthlyTable(s, {});
  assert.strictEqual(T.draftSupplierRequest(s, {}).period, '2026-07 to 2026-12');
});

test('Tedarikçi dönemi yazıldığı gibi koddan okunur; model başlangıç ve bitişi aynı ay verse de 6 ay kapsanır', () => {
  assert.strictEqual(T.monthsFromText('01/2026 - 06/2026').length, 6);
  assert.strictEqual(T.monthsFromText('January 2026 to June 2026').length, 6);
  const g = JSON.parse(JSON.stringify(GT));
  Object.assign(g['billet_supplier_declaration_H1.pdf'].precursor, { period_start: '2026-01', period_end: '2026-01', period_text: '01/2026 - 06/2026' });
  const s = T.newState();
  T.addDocuments(s, NAMES.map((n, i) => ({ id: 'd' + i, name: n, mime: 'x' })));
  NAMES.forEach((n, i) => T.ingestExtraction(s, 'd' + i, g[n]));
  assert.strictEqual(s.facts.precursor.period.length, 6);
});

test('Azərbaycan, rus və ingilis vahid yazılışları tanınır (qiymətləndirmə qaçışında tapılan boşluq)', () => {
  assert.strictEqual(T.normalizeUnit('electricity', 'kVt·saat').factor, 0.001);
  assert.strictEqual(T.normalizeUnit('electricity', 'кВт·ч').factor, 0.001);
  assert.strictEqual(T.normalizeUnit('electricity', 'MVt.saat').factor, 1);
  assert.strictEqual(T.normalizeUnit('natural_gas', 'м³').factor, 1);
  assert.strictEqual(T.normalizeUnit('diesel', 'л').factor, 1);
  assert.strictEqual(T.normalizeUnit('production', 'т').factor, 1);
  assert.strictEqual(T.monthsBetween('апрель 2026').length, 1);
  assert.deepStrictEqual(T.monthsFromText('январь 2026 - июнь 2026').length, 6);
});
