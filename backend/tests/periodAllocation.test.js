const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { computePeriodDistribution } = require('../services/period-allocation.service');
const { calcularProlaboreEInss } = require('../services/prolabore-inss.service');

test('period-allocation: 31 dias cheios em 2027-01', () => {
  const entries = Array.from({ length: 31 }, (_, i) => ({
    date: `2027-01-${String(i + 1).padStart(2, '0')}`,
    sales: 2500
  }));

  const res = computePeriodDistribution(entries, '2027-01');
  assert.equal(res.applied, true);
  assert.ok(res.summary.totalVal <= 69 * 100);
  assert.ok(res.summary.totalVal > 68 * 100);
  assert.equal(
    Math.round((res.summary.totalS1 + res.summary.totalS2) * 100),
    Math.round(res.summary.totalVal * 100)
  );

  let sumPctVal = 0;
  let minDay = Infinity;
  let maxDay = 0;
  for (const e of entries) {
    const d = res.byDate[e.date];
    assert.ok(d.valTotal > 0);
    assert.ok(d.pctTotal > 0);
    assert.equal(Math.round((d.val1 + d.val2) * 100), Math.round(d.valTotal * 100));
    const checkVal = e.sales * (d.pctTotal / 100);
    assert.ok(checkVal <= d.valTotal + 0.01);
    sumPctVal += checkVal;
    if (d.valTotal < minDay) minDay = d.valTotal;
    if (d.valTotal > maxDay) maxDay = d.valTotal;
  }
  assert.ok(sumPctVal <= 69 * 100 + 0.01);
  assert.ok(maxDay - minDay < 5);
});

test('period-allocation: 26 dias uteis em 2027-01', () => {
  const entries = [];
  for (let day = 1; day <= 31; day++) {
    const dt = new Date(2027, 0, day);
    if (dt.getDay() === 0) continue;
    entries.push({
      date: `2027-01-${String(day).padStart(2, '0')}`,
      sales: 3200
    });
  }
  const res = computePeriodDistribution(entries, '2027-01');
  assert.equal(res.applied, true);
  assert.ok(res.summary.totalVal <= 69 * 100);
  assert.ok(res.summary.totalVal > 50 * 100);
  for (const e of entries) {
    assert.ok(res.byDate[e.date].valTotal > 0);
  }
});

test('period-allocation: movimento baixo preserva percentual integral', () => {
  const entries = [
    { date: '2027-01-01', sales: 1000 },
    { date: '2027-01-02', sales: 1000 }
  ];
  const res = computePeriodDistribution(entries, '2027-01');
  assert.equal(res.applied, true);
  assert.equal(res.byDate['2027-01-01'].valTotal, 120);
  assert.equal(res.byDate['2027-01-02'].valTotal, 120);
  assert.equal(res.byDate['2027-01-01'].pctTotal, 12);
});

test('period-allocation: outros meses permanecem inalterados', () => {
  const sample = [{ date: '2026-12-15', sales: 5000 }];
  assert.equal(computePeriodDistribution(sample, '2026-12').applied, false);
  assert.equal(computePeriodDistribution([{ date: '2027-02-15', sales: 5000 }], '2027-02').applied, false);
});

test('period-allocation: integracao com calcularProlaboreEInss em SQLite', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE cash_closings (
      id TEXT PRIMARY KEY,
      date TEXT,
      totalSales REAL,
      totalCrediario REAL
    );
    CREATE TABLE system_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  const ins = db.prepare('INSERT INTO cash_closings (id, date, totalSales, totalCrediario) VALUES (?, ?, ?, ?)');
  for (let d = 1; d <= 31; d++) {
    ins.run(`c1_${d}`, `2027-01-${String(d).padStart(2, '0')}`, 2800, 0);
    if (d <= 28) {
      ins.run(`c2_${d}`, `2027-02-${String(d).padStart(2, '0')}`, 2800, 0);
    }
  }

  const jan = calcularProlaboreEInss(db, '2027-01');
  assert.ok(jan.prolabore.total <= 69 * 100);
  assert.equal(
    Math.round((jan.prolabore.socio1.valor + jan.prolabore.socio2.valor) * 100),
    Math.round(jan.prolabore.total * 100)
  );

  const fev = calcularProlaboreEInss(db, '2027-02');
  assert.equal(fev.prolabore.total, Math.round(28 * 2800 * 0.12 * 100) / 100);
  assert.equal(fev.taxasAplicadas.prolaborePct, 12);

  db.close();
});

test('period-allocation: helper de exibicao do seletor de periodo', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'utils', 'periodAllocation.ts'), 'utf8');
  assert.ok(src.includes('ACTIVE_YEAR = 2027'));
  assert.ok(src.includes('ACTIVE_MONTH_INDEX = 0'));
  assert.ok(src.includes('shouldShowPeriodControls'));
});
