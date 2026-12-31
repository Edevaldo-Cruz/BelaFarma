const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../backend/node_modules/better-sqlite3');

const { sincronizarVendaDigifarma } = require('../backend/modules/erp/erp-digifarma-sales-sync.service');

function createMockDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sales (
      id TEXT PRIMARY KEY,
      digifarma_sync_status TEXT,
      digifarma_venda_nota_id INTEGER,
      digifarma_caixa_id INTEGER,
      digifarma_sync_error TEXT
    );
    INSERT INTO sales (id, digifarma_sync_status) VALUES ('V-TESTE-1', 'PENDENTE');
  `);
  return db;
}

test('sincronizarVendaDigifarma preserva sale_date e sale_time originais ao gravar CAB_VENDAS', async () => {
  const db = createMockDb();
  let capturedInsertCab = null;

  const mockQuery = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM CAIXA')) return [{ CAIXA_ID: 1183, OPERADOR_ABERTURA: 11 }];
    if (s.includes('GEN_CAB_VENDAS')) return [{ NEW_ID: 999001 }];
    if (s.includes('INSERT INTO CAB_VENDAS (')) {
      capturedInsertCab = { sql: s, params };
      return [];
    }
    if (s.includes('GEN_CAB_VENDAS_FPAGTOS')) return [{ NEW_ID: 1 }];
    if (s.includes('GEN_ITEM_VENDAS')) return [{ NEW_ID: 1 }];
    if (s.includes('FROM PRODUTOS')) return [{ PRODUTO_ID: 100 }];
    return [];
  };

  const res = await sincronizarVendaDigifarma({
    sale_id: 'V-TESTE-1',
    sale_date: '2026-12-29',
    sale_time: '16:45:12',
    items: [{ product_code: '100', product_name: 'PRODUTO TESTE', quantity: 1, unit_price: 20, total_price: 20 }],
    payments: [{ payment_method: 'DINHEIRO', amount: 20, change_amount: 0 }],
    total_items_value: 20,
    discount_value: 0,
    total_value: 20
  }, null, { db, queryDigifarmaFn: mockQuery });

  assert.equal(res.success, true);
  assert.ok(capturedInsertCab);
  assert.equal(capturedInsertCab.params.filter(p => p === '2026-12-29 16:45:12').length, 2);
});
