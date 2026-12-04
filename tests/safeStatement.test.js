import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSafeMonthlyStatement, filterSafeEntries } from '../utils/safeStatement.ts';

const sampleEntries = [
  {
    id: '3',
    date: '2026-11-15T14:00:00.000Z',
    description: 'Pagamento Fornecedor Alpha',
    type: 'Saída',
    value: 300,
    userName: 'João Silva',
  },
  {
    id: '1',
    date: '2026-10-05T12:00:00.000Z',
    description: 'Depósito Inicial',
    type: 'Entrada',
    value: 1000,
    userName: 'Maria',
  },
  {
    id: '2',
    date: '2026-10-20T15:00:00.000Z',
    description: 'Sangria Caixa 1',
    type: 'Entrada',
    value: 500,
    userName: 'Edevaldo',
  },
  {
    id: '4',
    date: '2026-11-28T16:00:00.000Z',
    description: 'Depósito Semanal',
    type: 'Entrada',
    value: 200,
    userName: 'Maria',
  },
];

test('filterSafeEntries filters by description and userName ignoring case and accents', () => {
  const byDesc = filterSafeEntries(sampleEntries, 'deposito');
  assert.equal(byDesc.length, 2);

  const byUser = filterSafeEntries(sampleEntries, 'joao');
  assert.equal(byUser.length, 1);
  assert.equal(byUser[0].id, '3');

  const all = filterSafeEntries(sampleEntries, '   ');
  assert.equal(all.length, 4);

  const onlyIn = filterSafeEntries(sampleEntries, '', 'Entrada');
  assert.equal(onlyIn.length, 3);

  const onlyOut = filterSafeEntries(sampleEntries, '', 'Saída');
  assert.equal(onlyOut.length, 1);
  assert.equal(onlyOut[0].id, '3');

  const mariaIn = filterSafeEntries(sampleEntries, 'maria', 'Entrada');
  assert.equal(mariaIn.length, 2);
});

test('buildSafeMonthlyStatement groups chronologically by month with running balances', () => {
  const statement = buildSafeMonthlyStatement(sampleEntries);

  assert.equal(statement.totalCount, 4);
  assert.equal(statement.totalIn, 1700);
  assert.equal(statement.totalOut, 300);
  assert.equal(statement.currentBalance, 1400);
  assert.equal(statement.months.length, 2);

  const oct = statement.months[0];
  assert.equal(oct.monthKey, '2026-10');
  assert.equal(oct.openingBalance, 0);
  assert.equal(oct.totalIn, 1500);
  assert.equal(oct.totalOut, 0);
  assert.equal(oct.netChange, 1500);
  assert.equal(oct.closingBalance, 1500);
  assert.equal(oct.lines.length, 2);
  assert.equal(oct.lines[0].runningBalance, 1000);
  assert.equal(oct.lines[1].runningBalance, 1500);

  const nov = statement.months[1];
  assert.equal(nov.monthKey, '2026-11');
  assert.equal(nov.openingBalance, 1500);
  assert.equal(nov.totalIn, 200);
  assert.equal(nov.totalOut, 300);
  assert.equal(nov.netChange, -100);
  assert.equal(nov.closingBalance, 1400);
  assert.equal(nov.lines.length, 2);
  assert.equal(nov.lines[0].runningBalance, 1200);
  assert.equal(nov.lines[1].runningBalance, 1400);
});
