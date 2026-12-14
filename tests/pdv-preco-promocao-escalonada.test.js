/**
 * tests/pdv-preco-promocao-escalonada.test.js
 *
 * Issue #41 — edição de preço no PDV + CRUD de promoção escalonada.
 * 100% offline: SQLite em memória e mock do Firebird/Digifarma.
 * Nenhum dado real é lido ou alterado.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const promotions = require('../backend/modules/erp/erp-promotions.service.js');
const products = require('../backend/modules/erp/erp-products.service.js');
const expressProduct = require('../backend/modules/erp/erp-express-product.service.js');

let Database = null;
try {
  Database = require('../backend/node_modules/better-sqlite3');
} catch (_) {
  try {
    Database = require('better-sqlite3');
  } catch (_) {
    Database = null;
  }
}

function dateOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function criarBanco() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE products (
      code TEXT PRIMARY KEY,
      barcode TEXT,
      name TEXT NOT NULL,
      sale_price REAL NOT NULL DEFAULT 0,
      promo_price REAL DEFAULT 0,
      cost_price REAL DEFAULT 0,
      stock_qty REAL NOT NULL DEFAULT 0,
      crediario_price REAL DEFAULT 0,
      promo_vista TEXT DEFAULT 'N',
      promo_convenio TEXT DEFAULT 'N',
      psicotropico TEXT DEFAULT 'N',
      antimicrobiano TEXT DEFAULT 'N',
      recipe_type TEXT,
      registro_ms TEXT DEFAULT '',
      updated_at TEXT
    );
    CREATE TABLE digifarma_products_cache (
      produto_id TEXT,
      codigo_barras TEXT,
      descricao TEXT,
      preco_venda REAL,
      preco_promocao REAL,
      preco_normal REAL,
      atualizado_em TEXT
    );
    CREATE TABLE tiered_pricing (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      digifarma_id INTEGER UNIQUE,
      product_id INTEGER NOT NULL,
      product_code TEXT,
      barcode TEXT,
      product_name TEXT,
      quantity INTEGER NOT NULL,
      package_price REAL NOT NULL,
      unit_effective_price REAL NOT NULL,
      active INTEGER DEFAULT 1,
      start_date TEXT,
      end_date TEXT,
      is_permanent INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      synced_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
  `);
  db.prepare(`
    INSERT INTO products (code, barcode, name, sale_price, promo_price, cost_price, stock_qty)
    VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)
  `).run(
    '101', '7890000000101', 'PRODUTO TESTE A', 10, 0, 6, 20,
    '202', '7890000000202', 'PRODUTO TESTE B', 20, 18, 12, 15
  );
  db.prepare(`
    INSERT INTO digifarma_products_cache
      (produto_id, codigo_barras, descricao, preco_venda, preco_promocao, preco_normal)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('101', '7890000000101', 'PRODUTO TESTE A', 10, 0, 10);
  return db;
}

function criarMockDigifarma({ offline = false } = {}) {
  const desconto = new Map();
  const calls = [];
  let nextId = 500;

  const queryDigifarmaFn = async (sql, params = []) => {
    calls.push({ sql: String(sql), params: [...params] });
    if (offline) throw new Error('Firebird offline (mock)');
    const normalized = String(sql).replace(/\s+/g, ' ').trim().toUpperCase();

    if (normalized.startsWith('SELECT FIRST 1 PRODUTO_ID FROM PRODUTOS')) {
      return [{ PRODUTO_ID: Number(params[1]) }];
    }
    if (normalized.startsWith('SELECT FIRST 1 DESCONTO_ESCALONADO_ID')) {
      const found = [...desconto.values()].find(
        row => row.PRODUTO_ID === Number(params[0]) && row.QUANTIDADE === Number(params[1])
      );
      return found ? [{ DESCONTO_ESCALONADO_ID: found.DESCONTO_ESCALONADO_ID }] : [];
    }
    if (normalized.startsWith('SELECT MAX(DESCONTO_ESCALONADO_ID)')) {
      return [{ MAX_ID: desconto.size ? Math.max(...desconto.keys()) : null }];
    }
    if (normalized.startsWith('INSERT INTO DESCONTO_ESCALONADO')) {
      const [id, productId, quantity, packagePrice] = params;
      desconto.set(Number(id), {
        DESCONTO_ESCALONADO_ID: Number(id),
        PRODUTO_ID: Number(productId),
        QUANTIDADE: Number(quantity),
        VALOR_PACOTE: Number(packagePrice)
      });
      nextId = Math.max(nextId, Number(id) + 1);
      return [];
    }
    if (normalized.startsWith('UPDATE DESCONTO_ESCALONADO')) {
      const [productId, quantity, packagePrice, id] = params;
      const row = desconto.get(Number(id));
      if (row) {
        row.PRODUTO_ID = Number(productId);
        row.QUANTIDADE = Number(quantity);
        row.VALOR_PACOTE = Number(packagePrice);
      }
      return [];
    }
    if (normalized.startsWith('DELETE FROM DESCONTO_ESCALONADO')) {
      desconto.delete(Number(params[0]));
      return [];
    }
    if (normalized.includes('FROM DESCONTO_ESCALONADO D')) {
      return [...desconto.values()].map(row => ({
        ...row,
        PRODUTO: row.PRODUTO_ID === 101 ? 'PRODUTO TESTE A' : 'PRODUTO TESTE B',
        COD_BARRAS: row.PRODUTO_ID === 101 ? '7890000000101' : '7890000000202'
      }));
    }
    if (normalized.includes('PROMOCAO_PAGUE')) return [];
    return [];
  };

  return { desconto, calls, queryDigifarmaFn, get nextId() { return nextId; } };
}

const skipSemSqlite = (t) => {
  if (!Database) {
    t.skip('better-sqlite3 não resolvido neste ambiente (procure em backend/node_modules).');
    return true;
  }
  return false;
};

describe('Issue #41 — CRUD de promoção escalonada', () => {
  it('cria, lista com filtros/busca e carrega regra vigente para o PDV', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();
    const deps = { db, queryDigifarmaFn: mock.queryDigifarmaFn };

    const created = await promotions.salvarPromocaoEscalonada({
      product_code: '101',
      quantity: 3,
      package_price: '24,90',
      start_date: dateOffset(-1),
      end_date: dateOffset(10),
      is_permanent: false,
      active: 1
    }, deps);

    assert.equal(created.success, true);
    assert.equal(created.created, true);
    assert.equal(created.quantity, 3);
    assert.equal(created.package_price, 24.9);
    assert.equal(created.unit_effective_price, 8.3);
    assert.equal(created.digifarma_sync, true);
    assert.equal(mock.desconto.size, 1);

    const listed = promotions.listarPromocoesEscalonadas({ busca: 'teste a' }, deps);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, created.id);
    assert.equal(listed[0].is_vigente, true);

    const activeOnly = promotions.listarPromocoesEscalonadas({ apenasAtivas: true }, deps);
    assert.equal(activeOnly.length, 1);

    const pdvRules = expressProduct.obterPrecosEscalonados({
      db,
      hoje: dateOffset(0),
      autoSync: false,
      seed: false
    });
    assert.equal(pdvRules.length, 1);
    assert.equal(pdvRules[0].package_price, 24.9);
  });

  it('edita pelo id quantidade, pacote, validade e pausa sem duplicar', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();
    const deps = { db, queryDigifarmaFn: mock.queryDigifarmaFn };

    const created = await promotions.salvarPromocaoEscalonada({
      product_code: '101', quantity: 3, package_price: 24.9,
      start_date: dateOffset(-1), end_date: dateOffset(5), is_permanent: false
    }, deps);

    const updated = await promotions.salvarPromocaoEscalonada({
      id: created.id,
      product_code: '101',
      quantity: 4,
      package_price: 31.6,
      start_date: dateOffset(0),
      end_date: dateOffset(20),
      is_permanent: 'false',
      active: '0'
    }, deps);

    assert.equal(updated.id, created.id);
    assert.equal(updated.created, false);
    assert.equal(updated.quantity, 4);
    assert.equal(updated.package_price, 31.6);
    assert.equal(updated.active, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM tiered_pricing').get().total, 1);
    assert.equal([...mock.desconto.values()][0].QUANTIDADE, 4);
    assert.equal([...mock.desconto.values()][0].VALOR_PACOTE, 31.6);

    const listed = promotions.listarPromocoesEscalonadas({}, deps);
    assert.equal(listed[0].status, 'PAUSADA');
    assert.equal(promotions.listarPromocoesEscalonadas({ apenasAtivas: true }, deps).length, 0);
    assert.equal(expressProduct.obterPrecosEscalonados({
      db, hoje: dateOffset(0), autoSync: false, seed: false
    }).length, 0);
  });

  it('update com id inexistente falha em vez de retornar sucesso sem gravar', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();

    await assert.rejects(
      promotions.salvarPromocaoEscalonada({
        id: 9999, product_code: '101', quantity: 3, package_price: 24.9
      }, { db, queryDigifarmaFn: mock.queryDigifarmaFn }),
      /não encontrada/
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM tiered_pricing').get().total, 0);
  });

  it('salvar sem id produto+quantidade existente atualiza a mesma regra', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();
    const deps = { db, queryDigifarmaFn: mock.queryDigifarmaFn };

    const first = await promotions.salvarPromocaoEscalonada({
      product_code: '101', quantity: 3, package_price: 24.9, is_permanent: true
    }, deps);
    const second = await promotions.salvarPromocaoEscalonada({
      product_code: '7890000000101', quantity: 3, package_price: 22.5, is_permanent: true
    }, deps);

    assert.equal(second.id, first.id);
    assert.equal(second.package_price, 22.5);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM tiered_pricing').get().total, 1);
    assert.equal(mock.desconto.size, 1);
  });

  it('recusa conflito ao editar para quantidade já usada por outra regra', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();
    const deps = { db, queryDigifarmaFn: mock.queryDigifarmaFn };

    const a = await promotions.salvarPromocaoEscalonada({
      product_code: '101', quantity: 3, package_price: 24.9, is_permanent: true
    }, deps);
    await promotions.salvarPromocaoEscalonada({
      product_code: '101', quantity: 4, package_price: 31.6, is_permanent: true
    }, deps);

    await assert.rejects(
      promotions.salvarPromocaoEscalonada({
        id: a.id, product_code: '101', quantity: 4, package_price: 30, is_permanent: true
      }, deps),
      /Já existe outra promoção/
    );
  });

  it('valida quantidade, pacote, produto e datas', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();
    const deps = { db, queryDigifarmaFn: mock.queryDigifarmaFn };

    await assert.rejects(
      promotions.salvarPromocaoEscalonada({ product_code: '101', quantity: 1, package_price: 10 }, deps),
      /mínimo 2/
    );
    await assert.rejects(
      promotions.salvarPromocaoEscalonada({ product_code: '101', quantity: 2.5, package_price: 10 }, deps),
      /inteiro/
    );
    await assert.rejects(
      promotions.salvarPromocaoEscalonada({ product_code: '101', quantity: 3, package_price: 0 }, deps),
      /maior que zero/
    );
    await assert.rejects(
      promotions.salvarPromocaoEscalonada({ product_code: '999', quantity: 3, package_price: 10 }, deps),
      /não encontrado/
    );
    await assert.rejects(
      promotions.salvarPromocaoEscalonada({
        product_code: '101', quantity: 3, package_price: 10,
        start_date: dateOffset(5), end_date: dateOffset(1), is_permanent: false
      }, deps),
      /término não pode ser anterior/
    );
  });

  it('exclui local e no Digifarma; excluir de novo falha', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();
    const deps = { db, queryDigifarmaFn: mock.queryDigifarmaFn };

    const created = await promotions.salvarPromocaoEscalonada({
      product_code: '101', quantity: 3, package_price: 24.9, is_permanent: true
    }, deps);
    const removed = await promotions.removerPromocaoEscalonada(created.id, deps);

    assert.equal(removed.success, true);
    assert.equal(removed.digifarma_sync, true);
    assert.equal(promotions.listarPromocoesEscalonadas({}, deps).length, 0);
    assert.equal(mock.desconto.size, 0);
    await assert.rejects(promotions.removerPromocaoEscalonada(created.id, deps), /não encontrada/);
  });

  it('sincronização do Digifarma preserva id, validade e pausa locais', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();
    const deps = { db, queryDigifarmaFn: mock.queryDigifarmaFn };

    const created = await promotions.salvarPromocaoEscalonada({
      product_code: '101', quantity: 3, package_price: 24.9,
      start_date: dateOffset(-1), end_date: dateOffset(9), is_permanent: false, active: 0
    }, deps);

    const result = await expressProduct.sincronizarPrecosEscalonadosDigifarma(deps);
    assert.equal(result.success, true);
    assert.equal(result.total_regras, 1);

    const row = db.prepare('SELECT * FROM tiered_pricing WHERE id = ?').get(created.id);
    assert.equal(row.id, created.id);
    assert.equal(row.active, 0);
    assert.equal(row.start_date, dateOffset(-1));
    assert.equal(row.end_date, dateOffset(9));
    assert.equal(row.is_permanent, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM tiered_pricing').get().total, 1);
  });

  it('sincronização adota regra local sem digifarma_id em vez de duplicar', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const mock = criarMockDigifarma();
    mock.desconto.set(777, {
      DESCONTO_ESCALONADO_ID: 777,
      PRODUTO_ID: 101,
      QUANTIDADE: 3,
      VALOR_PACOTE: 23.7
    });
    db.prepare(`
      INSERT INTO tiered_pricing
        (digifarma_id, product_id, product_code, barcode, product_name, quantity,
         package_price, unit_effective_price, active, start_date, end_date, is_permanent)
      VALUES (NULL, 101, '101', '7890000000101', 'PRODUTO TESTE A', 3, 24.9, 8.3, 1, ?, ?, 0)
    `).run(dateOffset(-1), dateOffset(7));
    const localId = db.prepare('SELECT id FROM tiered_pricing').get().id;

    await expressProduct.sincronizarPrecosEscalonadosDigifarma({
      db,
      queryDigifarmaFn: mock.queryDigifarmaFn
    });

    const rows = db.prepare('SELECT * FROM tiered_pricing').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, localId);
    assert.equal(rows[0].digifarma_id, 777);
    assert.equal(rows[0].package_price, 23.7);
    assert.equal(rows[0].end_date, dateOffset(7));
  });

  it('PDV só carrega regras vigentes (expirada/futura/pausada ficam fora)', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const insert = db.prepare(`
      INSERT INTO tiered_pricing
        (digifarma_id, product_id, product_code, barcode, product_name, quantity,
         package_price, unit_effective_price, active, start_date, end_date, is_permanent)
      VALUES (?, 101, '101', '7890000000101', 'PRODUTO TESTE A', ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(1, 3, 24.9, 8.3, 1, dateOffset(-10), dateOffset(-1), 0); // expirada
    insert.run(2, 4, 31.6, 7.9, 1, dateOffset(2), dateOffset(9), 0); // futura
    insert.run(3, 5, 39.5, 7.9, 0, dateOffset(-1), dateOffset(9), 0); // pausada
    insert.run(4, 6, 47.4, 7.9, 1, null, null, 1); // permanente

    const rules = expressProduct.obterPrecosEscalonados({
      db, hoje: dateOffset(0), autoSync: false, seed: false
    });
    assert.deepEqual(rules.map(r => r.quantity), [6]);
  });
});

describe('Issue #41 — edição de preço no PDV', () => {
  it('atualiza products, cache e espelha venda/promoção no Digifarma', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const priceCalls = [];
    const queryCalls = [];

    const updated = await products.atualizarPrecoEEstoque('101', {
      sale_price: 12.5,
      promo_price: 10.9
    }, {
      db,
      atualizarPrecoVendaDigifarmaFn: async (id, price, previous) => {
        priceCalls.push({ id, price, previous });
        return { success: true, produto_id: id, novo_preco: price };
      },
      queryDigifarmaFn: async (sql, params) => {
        queryCalls.push({ sql: String(sql), params });
        return [];
      }
    });

    assert.equal(updated.sale_price, 12.5);
    assert.equal(updated.promo_price, 10.9);
    assert.equal(updated.digifarma_sync, true);
    assert.equal(updated.digifarma_error, null);
    assert.deepEqual(priceCalls, [{ id: 101, price: 12.5, previous: 10 }]);
    assert.equal(queryCalls.length, 1);
    assert.match(queryCalls[0].sql, /PROD_PRPROMOCAO/);
    assert.equal(queryCalls[0].params[0], 10.9);

    const cache = db.prepare('SELECT * FROM digifarma_products_cache WHERE produto_id = ?').get('101');
    assert.equal(cache.preco_normal, 12.5);
    assert.equal(cache.preco_promocao, 10.9);
    assert.equal(cache.preco_venda, 10.9);
  });

  it('Firebird offline mantém gravação local e informa digifarma_sync=false', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();

    const updated = await products.atualizarPrecoEEstoque('101', {
      sale_price: 11.25,
      promo_price: 0
    }, {
      db,
      atualizarPrecoVendaDigifarmaFn: async () => ({ success: false, error: 'Firebird offline (mock)' }),
      queryDigifarmaFn: async () => { throw new Error('Firebird offline (mock)'); }
    });

    assert.equal(updated.sale_price, 11.25);
    assert.equal(updated.digifarma_sync, false);
    assert.match(updated.digifarma_error, /offline/);
    assert.equal(db.prepare('SELECT sale_price FROM products WHERE code = ?').get('101').sale_price, 11.25);
    assert.equal(
      db.prepare('SELECT preco_normal FROM digifarma_products_cache WHERE produto_id = ?').get('101').preco_normal,
      11.25
    );
  });

  it('valida preço e produto inexistente sem chamar o Digifarma', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    let calls = 0;
    const deps = {
      db,
      atualizarPrecoVendaDigifarmaFn: async () => { calls++; return { success: true }; },
      queryDigifarmaFn: async () => { calls++; return []; }
    };

    await assert.rejects(products.atualizarPrecoEEstoque('101', { sale_price: 0 }, deps), /maior que zero/);
    await assert.rejects(products.atualizarPrecoEEstoque('101', { sale_price: Number.NaN }, deps), /maior que zero/);
    await assert.rejects(
      products.atualizarPrecoEEstoque('101', { sale_price: 10, promo_price: 11 }, deps),
      /não pode ser maior/
    );
    await assert.rejects(products.atualizarPrecoEEstoque('999', { sale_price: 10 }, deps), /não encontrado/);
    assert.equal(calls, 0);
    assert.equal(db.prepare('SELECT sale_price FROM products WHERE code = ?').get('101').sale_price, 10);
  });

  it('retorno do produto não expõe regra escalonada expirada/pausada', async (t) => {
    if (skipSemSqlite(t)) return;
    const db = criarBanco();
    const insert = db.prepare(`
      INSERT INTO tiered_pricing
        (digifarma_id, product_id, product_code, barcode, product_name, quantity,
         package_price, unit_effective_price, active, start_date, end_date, is_permanent)
      VALUES (?, 101, '101', '7890000000101', 'PRODUTO TESTE A', ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(11, 3, 24.9, 8.3, 1, dateOffset(-10), dateOffset(-1), 0);
    insert.run(12, 4, 31.6, 7.9, 0, dateOffset(-1), dateOffset(9), 0);
    insert.run(13, 5, 39.5, 7.9, 1, dateOffset(-1), dateOffset(9), 0);

    const updated = await products.atualizarPrecoEEstoque('101', { sale_price: 10.5 }, {
      db,
      atualizarPrecoVendaDigifarmaFn: async () => ({ success: true }),
      queryDigifarmaFn: async () => []
    });

    assert.deepEqual(updated.tiered_rules.map(r => r.quantity), [5]);
  });
});
