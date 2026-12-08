import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
const Database = backendRequire('better-sqlite3');
const { getLiveClosingData } = require('../backend/services/cash-closing-live.service.js');

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sales (id TEXT PRIMARY KEY, sale_date TEXT NOT NULL, sale_time TEXT NOT NULL,
      total_value REAL NOT NULL DEFAULT 0, returned_value REAL DEFAULT 0, customer_id TEXT,
      customer_name TEXT, status TEXT NOT NULL DEFAULT 'CONCLUIDA',
      digifarma_sync_status TEXT DEFAULT 'PENDENTE', digifarma_venda_id INTEGER);
    CREATE TABLE sale_payments (id TEXT PRIMARY KEY, sale_id TEXT NOT NULL,
      payment_method TEXT NOT NULL, amount REAL NOT NULL, change_amount REAL DEFAULT 0, card_brand TEXT);
    CREATE TABLE digifarma_vendas_hoje_cache (venda_nota_id INTEGER PRIMARY KEY,
      data_hora TEXT NOT NULL, valor_total REAL NOT NULL, cancelado TEXT DEFAULT 'N',
      formas_pagamento TEXT, atualizado_em TEXT DEFAULT (datetime('now', 'localtime')));
    CREATE TABLE belafarma_cards (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_name TEXT NOT NULL);
    CREATE TABLE card_payments (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL,
      amount REAL NOT NULL, payment_method TEXT NOT NULL DEFAULT 'DINHEIRO',
      paid_at TEXT NOT NULL, notes TEXT, digifarma_contrec_id INTEGER);
  `);
  return db;
}

// Mock mínimo do Firebird: só as queries que getLiveClosingData faz no modo online.
// Reflete o comportamento real do Digifarma: FICHARIO_DATACOMPRA é gravado
// sempre às 00:00:00 (sem hora); a hora real da venda vem de
// CAB_VENDAS.VENDA_DATA_HORA, via FICHARIO.VENDA_NOTA_ID.
function mockQuery({ cabVendas, fpagtos, fichario, clientes = [] }) {
  return async (sql, params = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim().toUpperCase();
    if (norm.includes('FROM CAB_VENDAS_FPAGTOS FP JOIN CAB_VENDAS V')) {
      const [startDt, endDt] = params;
      return fpagtos
        .filter((fp) => {
          const cab = cabVendas.find((c) => c.VENDA_NOTA_ID === fp.VENDA_NOTA_ID);
          return cab && cab.CANCELADO !== 'S' && cab.VENDA_DATA_HORA >= startDt && cab.VENDA_DATA_HORA < endDt;
        })
        .map((fp) => {
          const cab = cabVendas.find((c) => c.VENDA_NOTA_ID === fp.VENDA_NOTA_ID);
          return { VENDA_NOTA_ID: fp.VENDA_NOTA_ID, TIPO_PAGAMENTO_ID: fp.TIPO_PAGAMENTO_ID, BANDEIRA: fp.BANDEIRA, VALOR: fp.VALOR, VALOR_CANCELADO: 0, VALOR_DEVOLUCAO: cab.VALOR_DEVOLUCAO || 0 };
        });
    }
    if (norm.includes('FROM CAIXA')) return [{ VALOR_ABERTURA: 200 }];
    if (norm.includes('FROM FICHARIO C')) {
      // A query real faz LEFT JOIN CAB_VENDAS e aplica a janela 03:00-03:00
      // sobre VENDA_DATA_HORA; só usa CAST(FICHARIO_DATACOMPRA AS DATE)
      // quando não há venda vinculada (VENDA_DATA_HORA IS NULL).
      const [startDt, endDt, startDate, endDate] = params;
      return fichario
        .filter((f) => {
          const cab = f.VENDA_NOTA_ID != null
            ? cabVendas.find((c) => c.VENDA_NOTA_ID === f.VENDA_NOTA_ID)
            : undefined;
          if (cab && cab.VENDA_DATA_HORA != null) {
            return cab.CANCELADO !== 'S' && cab.VENDA_DATA_HORA >= startDt && cab.VENDA_DATA_HORA < endDt;
          }
          const dateOnly = String(f.FICHARIO_DATACOMPRA).slice(0, 10);
          return dateOnly >= startDate && dateOnly < endDate;
        })
        .map((f) => {
          const cli = clientes.find((c) => c.CLIENTE_ID === f.CLIENTE_ID);
          return { ID: f.FICHARIO_ID, CLIENTNAME: cli?.CLIENTE || 'Cliente', AMOUNT: f.FICHARIO_VALOR, PURCHASEDATE: f.FICHARIO_DATACOMPRA };
        });
    }
    if (norm.includes('FROM CONTAS_RECEBIDAS CR')) return [];
    return [];
  };
}

describe('Bug janela FICHARIO: lista de crediário deve usar o dia comercial 03:00-03:00, com a hora vindo de CAB_VENDAS', () => {
  it('Venda de crediário às 01:00 do dia 26/11 pertence ao dia comercial 25/11; às 01:00 do dia 25/11 pertence ao dia 24/11; cancelada fica fora', async () => {
    const db = createDb();
    const now = new Date(2026, 10, 25, 18, 0, 0); // dia comercial 25/11, 03:00 -> 26/11 03:00
    const queryDigifarmaFn = mockQuery({
      clientes: [{ CLIENTE_ID: 1, CLIENTE: 'CLIENTE A' }],
      cabVendas: [
        { VENDA_NOTA_ID: 100, VENDA_DATA_HORA: '2026-11-25 01:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 },
        { VENDA_NOTA_ID: 101, VENDA_DATA_HORA: '2026-11-25 10:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 },
        { VENDA_NOTA_ID: 102, VENDA_DATA_HORA: '2026-11-26 01:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 },
        { VENDA_NOTA_ID: 103, VENDA_DATA_HORA: '2026-11-25 12:00:00', CANCELADO: 'S', VALOR_DEVOLUCAO: 0 },
      ],
      fpagtos: [
        { VENDA_NOTA_ID: 100, TIPO_PAGAMENTO_ID: 5, BANDEIRA: null, VALOR: 50 },
        { VENDA_NOTA_ID: 101, TIPO_PAGAMENTO_ID: 5, BANDEIRA: null, VALOR: 120 },
        { VENDA_NOTA_ID: 101, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 100 },
        { VENDA_NOTA_ID: 102, TIPO_PAGAMENTO_ID: 5, BANDEIRA: null, VALOR: 80 },
        { VENDA_NOTA_ID: 103, TIPO_PAGAMENTO_ID: 5, BANDEIRA: null, VALOR: 999 },
      ],
      fichario: [
        // No Digifarma real, FICHARIO_DATACOMPRA é sempre 00:00:00; a hora vem da venda.
        { FICHARIO_ID: 900, VENDA_NOTA_ID: 100, CLIENTE_ID: 1, FICHARIO_VALOR: 50, FICHARIO_DATACOMPRA: '2026-11-25 00:00:00' },
        { FICHARIO_ID: 901, VENDA_NOTA_ID: 101, CLIENTE_ID: 1, FICHARIO_VALOR: 120, FICHARIO_DATACOMPRA: '2026-11-25 00:00:00' },
        { FICHARIO_ID: 902, VENDA_NOTA_ID: 102, CLIENTE_ID: 1, FICHARIO_VALOR: 80, FICHARIO_DATACOMPRA: '2026-11-26 00:00:00' },
        { FICHARIO_ID: 903, VENDA_NOTA_ID: 103, CLIENTE_ID: 1, FICHARIO_VALOR: 999, FICHARIO_DATACOMPRA: '2026-11-25 00:00:00' },
      ],
    });

    const res = await getLiveClosingData({ db, queryDigifarmaFn, now });

    // Bucket de crediário (FPAGTOS, janela 03:00 correta): 120 + 80 = 200.
    // A venda das 01:00 do dia 25 fica fora e a cancelada também.
    assert.strictEqual(res.crediario, 200);
    assert.strictEqual(res.dinheiro, 100);
    assert.strictEqual(res.totalSales, 300);
    // A lista do FICHARIO tem que bater com o bucket, senão o front (totalCrediario = soma da lista)
    // diverge do totalSales e o fechamento mostra sobra/falta fantasma.
    const ids = res.crediarioList.map((i) => i.id).sort();
    assert.deepStrictEqual(ids, ['901', '902'], `lista deve ter só as vendas do dia comercial, recebeu ${JSON.stringify(res.crediarioList)}`);
    const listSum = res.crediarioList.reduce((s, i) => s + i.val, 0);
    assert.strictEqual(listSum, 200);
    assert.strictEqual(listSum, res.crediario, 'soma da lista FICHARIO deve ser igual ao bucket de crediário');
    db.close();
  });

  it('Lançamento avulso no FICHARIO sem VENDA_NOTA_ID entra pelo fallback por data', async () => {
    const db = createDb();
    const now = new Date(2026, 10, 25, 18, 0, 0); // dia comercial 25/11
    const queryDigifarmaFn = mockQuery({
      clientes: [{ CLIENTE_ID: 1, CLIENTE: 'CLIENTE A' }],
      cabVendas: [],
      fpagtos: [],
      fichario: [
        { FICHARIO_ID: 904, VENDA_NOTA_ID: null, CLIENTE_ID: 1, FICHARIO_VALOR: 30, FICHARIO_DATACOMPRA: '2026-11-25 00:00:00' },
        { FICHARIO_ID: 905, VENDA_NOTA_ID: null, CLIENTE_ID: 1, FICHARIO_VALOR: 40, FICHARIO_DATACOMPRA: '2026-11-24 00:00:00' },
      ],
    });

    const res = await getLiveClosingData({ db, queryDigifarmaFn, now });

    assert.strictEqual(res.crediarioList.length, 1, `só o avulso do dia 25 deve entrar, recebeu ${JSON.stringify(res.crediarioList)}`);
    assert.strictEqual(res.crediarioList[0].id, '904');
    assert.strictEqual(res.crediarioList[0].val, 30);
    // Sem bucket de crediário, o serviço usa a soma da lista como crediário.
    assert.strictEqual(res.crediario, 30);
    db.close();
  });
});
