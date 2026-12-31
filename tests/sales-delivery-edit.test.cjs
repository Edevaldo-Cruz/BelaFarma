const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../backend/node_modules/better-sqlite3');

const { atualizarEntregaVenda } = require('../backend/modules/erp/erp-sales.service');

function createTestDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sales (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'CONCLUIDA',
      is_delivery INTEGER DEFAULT 0,
      delivery_neighborhood TEXT DEFAULT '',
      delivery_channel TEXT DEFAULT ''
    );
  `);
  db.prepare(`
    INSERT INTO sales (id, status, is_delivery, delivery_neighborhood, delivery_channel)
    VALUES (?, 'CONCLUIDA', 0, '', '')
  `).run('V-001');
  return db;
}

test('atualizarEntregaVenda altera venda local para entrega com bairro e canal', () => {
  const db = createTestDb();
  const res = atualizarEntregaVenda('V-001', {
    is_delivery: true,
    delivery_neighborhood: '  Centro  ',
    delivery_channel: 'telefone'
  }, { db });

  assert.equal(res.success, true);
  assert.equal(res.sale.is_delivery, true);
  assert.equal(res.sale.delivery_neighborhood, 'Centro');
  assert.equal(res.sale.delivery_channel, 'TELEFONE');

  const row = db.prepare('SELECT is_delivery, delivery_neighborhood, delivery_channel FROM sales WHERE id = ?').get('V-001');
  assert.equal(row.is_delivery, 1);
  assert.equal(row.delivery_neighborhood, 'Centro');
  assert.equal(row.delivery_channel, 'TELEFONE');
});

test('atualizarEntregaVenda exige bairro ao marcar como entrega', () => {
  const db = createTestDb();
  assert.throws(() => {
    atualizarEntregaVenda('V-001', {
      is_delivery: true,
      delivery_neighborhood: '   ',
      delivery_channel: 'WHATSAPP'
    }, { db });
  }, /Informe o bairro/i);
});

test('atualizarEntregaVenda volta para venda local limpando bairro e canal', () => {
  const db = createTestDb();
  atualizarEntregaVenda('V-001', {
    is_delivery: true,
    delivery_neighborhood: 'Vila Nova',
    delivery_channel: 'WHATSAPP'
  }, { db });

  const res = atualizarEntregaVenda('V-001', {
    is_delivery: false,
    delivery_neighborhood: 'Vila Nova',
    delivery_channel: 'WHATSAPP'
  }, { db });

  assert.equal(res.success, true);
  assert.equal(res.sale.is_delivery, false);
  assert.equal(res.sale.delivery_neighborhood, '');
  assert.equal(res.sale.delivery_channel, '');
});

test('atualizarEntregaVenda rejeita vendas apenas do Digifarma (DIGI-*)', () => {
  const db = createTestDb();
  assert.throws(() => {
    atualizarEntregaVenda('DIGI-1234', {
      is_delivery: true,
      delivery_neighborhood: 'Centro'
    }, { db });
  }, /Somente vendas registradas no Belinha PDV/i);
});
