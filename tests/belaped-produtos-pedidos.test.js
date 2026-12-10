import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('../backend/node_modules/better-sqlite3');
const { buscarProdutosPedidos } = require('../backend/services/belaped-produtos-pedidos.service.js');

function criarDbTeste() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE belaped_pedidos (
      id TEXT PRIMARY KEY,
      distribuidora TEXT NOT NULL,
      status TEXT NOT NULL,
      total REAL DEFAULT 0,
      prazo_previsto TEXT,
      nf TEXT,
      observacoes TEXT,
      numero_pedido_portal TEXT,
      comprovante_url TEXT,
      prazo_escolhido TEXT,
      created_at TEXT
    );
    CREATE TABLE belaped_pedidos_itens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pedido_id TEXT NOT NULL,
      ean TEXT,
      descricao TEXT,
      qtd_pedida REAL DEFAULT 0,
      preco_cotado REAL DEFAULT 0,
      qtd_faturada REAL,
      preco_cobrado REAL
    );
    CREATE TABLE invoices (
      id TEXT PRIMARY KEY,
      invoice_number TEXT,
      supplier_name TEXT,
      issue_date TEXT,
      status TEXT DEFAULT 'Confirmada',
      created_at TEXT
    );
    CREATE TABLE invoice_items (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL,
      barcode TEXT,
      product_name TEXT,
      quantity REAL,
      unit_cost REAL,
      total_cost REAL
    );
    CREATE TABLE compras_estoque_cache (
      produto_id INTEGER PRIMARY KEY,
      ean TEXT,
      saldo REAL
    );
    CREATE TABLE belaped_cotacoes_reais (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ean TEXT NOT NULL,
      fornecedor TEXT NOT NULL,
      preco REAL,
      disponivel INTEGER DEFAULT 1,
      updated_at TEXT
    );
    CREATE TABLE products (
      code TEXT PRIMARY KEY,
      barcode TEXT,
      principio_ativo TEXT,
      stock_qty REAL
    );
  `);

  // Pedido finalizado com corte (20 -> 12)
  db.prepare(`
    INSERT INTO belaped_pedidos (id, distribuidora, status, total, prazo_previsto, nf, numero_pedido_portal, comprovante_url, prazo_escolhido, created_at)
    VALUES ('ped-1', 'DPC', 'FINALIZADO_PELO_ROBO', 180, '2026-12-12', NULL, '998811', '/uploads/comp1.png', '28 DDL', '2026-12-08 14:00:00')
  `).run();
  db.prepare(`
    INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida, preco_cotado, qtd_faturada, preco_cobrado)
    VALUES ('ped-1', '7891111111111', 'TADALAFILA 20MG C/4 COMP EMS', 20, 9.00, 12, 9.00)
  `).run();

  // Carrinho aberto (marca comercial vinculada ao princípio ativo TADALAFILA)
  db.prepare(`
    INSERT INTO belaped_pedidos (id, distribuidora, status, total, created_at)
    VALUES ('ped-2', 'PROFARMA', 'CARRINHO_GERADO', 150, '2026-12-09 18:00:00')
  `).run();
  db.prepare(`
    INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida, preco_cotado)
    VALUES ('ped-2', '7892222222222', 'CIALIS 20MG C/4 COMP LILLY', 3, 50.00)
  `).run();

  // NF antiga (45 dias atrás)
  db.prepare(`
    INSERT INTO invoices (id, invoice_number, supplier_name, issue_date, status, created_at)
    VALUES ('inv-1', '45120', 'DIVIMED', '2026-10-25', 'Confirmada', '2026-10-25 10:00:00')
  `).run();
  db.prepare(`
    INSERT INTO invoice_items (id, invoice_id, barcode, product_name, quantity, unit_cost, total_cost)
    VALUES ('ii-1', 'inv-1', '7891111111111', 'TADALAFILA 20MG C/4 COMP EMS', 10, 9.50, 95.00)
  `).run();

  // Estoque e princípio ativo
  db.prepare(`INSERT INTO compras_estoque_cache (produto_id, ean, saldo) VALUES (1, '7891111111111', 2)`).run();
  db.prepare(`INSERT INTO products (code, barcode, principio_ativo, stock_qty) VALUES ('P2', '7892222222222', 'TADALAFILA', 0)`).run();

  // Cotações (1º vs 2º lugar)
  db.prepare(`INSERT INTO belaped_cotacoes_reais (ean, fornecedor, preco, disponivel) VALUES ('7891111111111', 'DPC', 9.00, 1)`).run();
  db.prepare(`INSERT INTO belaped_cotacoes_reais (ean, fornecedor, preco, disponivel) VALUES ('7891111111111', 'ORIENTE', 10.00, 1)`).run();

  return db;
}

describe('belaped-produtos-pedidos.service', () => {
  const agoraMs = Date.parse('2026-12-10T12:00:00Z');

  it('busca por nome e princípio ativo encontra genérico e marca comercial nos últimos 30 dias', () => {
    const db = criarDbTeste();
    const res = buscarProdutosPedidos(db, { q: 'tadalafila', dias: 30, status: 'todos', agoraMs });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.resumo.total_encontrados, 2);
    assert.strictEqual(res.resumo.em_transito, 1);
    assert.strictEqual(res.resumo.em_carrinho, 1);
    assert.strictEqual(res.resumo.com_corte, 1);

    // Mais recente primeiro (ped-2 de 09/12, depois ped-1 de 08/12)
    assert.strictEqual(res.itens[0].distribuidora, 'PROFARMA');
    assert.strictEqual(res.itens[0].origem, 'CARRINHO');
    assert.strictEqual(res.itens[0].estoque_atual, 0);

    const ped1 = res.itens[1];
    assert.strictEqual(ped1.distribuidora, 'DPC');
    assert.strictEqual(ped1.teve_corte, true);
    assert.strictEqual(ped1.qtd_cortada, 8);
    assert.strictEqual(ped1.estoque_atual, 2);
    assert.strictEqual(ped1.ja_pedido_em_transito, true);
    assert.strictEqual(ped1.numero_pedido_portal, '998811');
    assert.strictEqual(ped1.cotacao_comparativo.primeiro.fornecedor, 'DPC');
    assert.strictEqual(ped1.cotacao_comparativo.segundo.fornecedor, 'ORIENTE');
    assert.strictEqual(ped1.cotacao_comparativo.economia_unit, 1);
    assert.strictEqual(ped1.cotacao_comparativo.economia_pct, 10);
  });

  it('período 60d/all inclui a NF recebida de 45 dias atrás e mantém flag ja_pedido_em_transito', () => {
    const db = criarDbTeste();
    const res = buscarProdutosPedidos(db, { q: '7891111111111', dias: 60, status: 'todos', agoraMs });
    assert.strictEqual(res.resumo.total_encontrados, 2);
    assert.strictEqual(res.resumo.recebidos, 1);
    const nf = res.itens.find((i) => i.origem === 'NF_RECEBIDA');
    assert.ok(nf);
    assert.strictEqual(nf.nf, '45120');
    assert.strictEqual(nf.distribuidora, 'DIVIMED');
    assert.strictEqual(nf.ja_pedido_em_transito, true);
  });

  it('filtro status=abertos retorna apenas pedidos em trânsito e carrinhos (exclui NFs recebidas)', () => {
    const db = criarDbTeste();
    const res = buscarProdutosPedidos(db, { q: 'tadalafila', dias: 'all', status: 'abertos', agoraMs });
    assert.strictEqual(res.resumo.total_encontrados, 2);
    assert.ok(res.itens.every((i) => i.origem !== 'NF_RECEBIDA'));
  });
});
