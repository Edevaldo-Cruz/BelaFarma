/**
 * tests/pix-direto-pagamentos.test.js
 *
 * Issue #45 — nova categoria de pagamento PIX Direto na Conta (PIX_DIRETO)
 * no PDV, Crediário, Caderninho e Fechamento de Caixa.
 *
 * 100% offline: SQLite em memória e mock do Firebird/Digifarma.
 * Nenhum dado real é lido ou alterado.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  suggestMachinePix,
  calculateDigitalReconciliation
} from '../utils/closingCalculations.ts';

const require = createRequire(import.meta.url);
const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
const Database = backendRequire('better-sqlite3');

const {
  classifyDigifarmaPaymentType,
  classifyCrediarioReceiptMethod,
  aggregateDigifarmaPayments,
  collectUnsyncedBelinhaSales,
  collectCrediarioReceipts,
  getLiveClosingData,
  getBusinessDayInfo
} = require('../backend/services/cash-closing-live.service.js');

const { sincronizarVendaDigifarma } = require('../backend/modules/erp/erp-digifarma-sales-sync.service.js');
const { mapPaymentMethodToDigifarmaRecebimento } = require('../backend/services/crediario-unified.service.js');
const { mapearTipoPagamentoNfce } = require('../backend/modules/erp/erp-fiscal.service.js');
const { mapDigifarmaPayment } = require('../backend/modules/erp/erp-sales.service.js');

function criarBancoFechamento() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sales (
      id TEXT PRIMARY KEY,
      sale_date TEXT NOT NULL,
      sale_time TEXT NOT NULL,
      total_value REAL NOT NULL DEFAULT 0,
      returned_value REAL DEFAULT 0,
      customer_id TEXT,
      customer_name TEXT,
      status TEXT NOT NULL DEFAULT 'CONCLUIDA',
      digifarma_sync_status TEXT DEFAULT 'PENDENTE',
      digifarma_venda_id INTEGER,
      digifarma_sync_at TEXT,
      digifarma_sync_error TEXT
    );
    CREATE TABLE sale_payments (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      amount REAL NOT NULL,
      change_amount REAL DEFAULT 0,
      card_brand TEXT,
      installments INTEGER DEFAULT 1
    );
    CREATE TABLE belafarma_cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_name TEXT NOT NULL
    );
    CREATE TABLE card_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'DINHEIRO',
      paid_at TEXT NOT NULL,
      notes TEXT,
      digifarma_contrec_id INTEGER
    );
  `);
  return db;
}

describe('Issue #45 — PIX Direto na Conta (PIX_DIRETO)', () => {

  describe('1. Classificação de métodos', () => {
    it('classifyDigifarmaPaymentType separa BANDEIRA PIX DIRETO do PIX da maquininha', () => {
      assert.strictEqual(classifyDigifarmaPaymentType(8, 'PIX DIRETO'), 'pixDirect');
      assert.strictEqual(classifyDigifarmaPaymentType(15, 'PIX DIRETO'), 'pixDirect');
      assert.strictEqual(classifyDigifarmaPaymentType(8, ''), 'pix');
      assert.strictEqual(classifyDigifarmaPaymentType(8, null), 'pix');
      assert.strictEqual(classifyDigifarmaPaymentType(8, 'PIX'), 'pix');
      assert.strictEqual(classifyDigifarmaPaymentType(1, null), 'dinheiro');
      assert.strictEqual(classifyDigifarmaPaymentType(4, 'DEBITO'), 'debit');
      assert.strictEqual(classifyDigifarmaPaymentType(5, null), 'crediario');
    });

    it('classifyCrediarioReceiptMethod separa PIX_DIRETO do PIX', () => {
      assert.strictEqual(classifyCrediarioReceiptMethod('PIX_DIRETO'), 'pixDirect');
      assert.strictEqual(classifyCrediarioReceiptMethod('pix_direto'), 'pixDirect');
      assert.strictEqual(classifyCrediarioReceiptMethod('PIX'), 'pix');
      assert.strictEqual(classifyCrediarioReceiptMethod('DINHEIRO'), 'cash');
      assert.strictEqual(classifyCrediarioReceiptMethod('DEBITO'), 'debit');
      assert.strictEqual(classifyCrediarioReceiptMethod('CREDITO'), 'credit');
    });

    it('mapDigifarmaPayment (cache offline) reconhece BANDEIRA PIX DIRETO', () => {
      assert.strictEqual(mapDigifarmaPayment({ id: 8, descricao: 'PIX DIRETO', valor: 70 }).method, 'PIX_DIRETO');
      assert.strictEqual(mapDigifarmaPayment({ id: 8, descricao: '', valor: 30 }).method, 'PIX');
      assert.strictEqual(mapDigifarmaPayment({ id: 8, descricao: 'PIX', valor: 30 }).method, 'PIX');
    });

    it('NFC-e: PIX_DIRETO continua tPag 17 (PIX na SEFAZ)', () => {
      assert.strictEqual(mapearTipoPagamentoNfce('PIX_DIRETO'), '17');
      assert.strictEqual(mapearTipoPagamentoNfce('PIX'), '17');
      assert.strictEqual(mapearTipoPagamentoNfce('DINHEIRO'), '01');
    });

    it('Recebimento de crediário no Digifarma: PIX_DIRETO grava TIPO 8 + BANDEIRA PIX DIRETO', () => {
      const direto = mapPaymentMethodToDigifarmaRecebimento('PIX_DIRETO', 120);
      assert.strictEqual(direto.tipoPagamentoId, 8);
      assert.strictEqual(direto.bandeira, 'PIX DIRETO');
      assert.strictEqual(direto.displayLabel, 'PIX Direto na Conta');

      const maquininha = mapPaymentMethodToDigifarmaRecebimento('PIX', 120);
      assert.strictEqual(maquininha.tipoPagamentoId, 8);
      assert.strictEqual(maquininha.bandeira, '');
      assert.strictEqual(maquininha.displayLabel, 'PIX');
    });
  });

  describe('2. Agregação de pagamentos do Digifarma (fechamento ao vivo)', () => {
    it('aggregateDigifarmaPayments separa pix e pixDirect por BANDEIRA', () => {
      const rows = [
        { VENDA_NOTA_ID: 1, TIPO_PAGAMENTO_ID: 8, BANDEIRA: null, VALOR: 80, VALOR_CANCELADO: 0, VALOR_DEVOLUCAO: 0 },
        { VENDA_NOTA_ID: 2, TIPO_PAGAMENTO_ID: 8, BANDEIRA: 'PIX DIRETO', VALOR: 70, VALOR_CANCELADO: 0, VALOR_DEVOLUCAO: 0 },
        { VENDA_NOTA_ID: 3, TIPO_PAGAMENTO_ID: 8, BANDEIRA: 'PIX DIRETO', VALOR: 50, VALOR_CANCELADO: 20, VALOR_DEVOLUCAO: 0 },
        { VENDA_NOTA_ID: 4, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 40, VALOR_CANCELADO: 0, VALOR_DEVOLUCAO: 0 }
      ];
      const agg = aggregateDigifarmaPayments(rows);
      assert.strictEqual(agg.pix, 80);
      assert.strictEqual(agg.pixDirect, 100); // 70 + (50 - 20 cancelado)
      assert.strictEqual(agg.dinheiro, 40);
      assert.strictEqual(agg.qtdVendas, 4);
    });
  });

  describe('3. Vendas locais Belinha ainda não sincronizadas', () => {
    it('collectUnsyncedBelinhaSales separa PIX_DIRETO de PIX', () => {
      const db = criarBancoFechamento();
      const info = getBusinessDayInfo(new Date(2026, 11, 14, 20, 0, 0));
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status)
        VALUES ('VND-1', '2026-12-14', '19:00:00', 150, 'CONCLUIDA', 'PENDENTE')
      `).run();
      db.prepare(`INSERT INTO sale_payments (id, sale_id, payment_method, amount) VALUES ('SP-1', 'VND-1', 'PIX_DIRETO', 90)`).run();
      db.prepare(`INSERT INTO sale_payments (id, sale_id, payment_method, amount) VALUES ('SP-2', 'VND-1', 'PIX', 60)`).run();

      const res = collectUnsyncedBelinhaSales(db, info, null);
      assert.strictEqual(res.pixDirect, 90);
      assert.strictEqual(res.pix, 60);
      assert.strictEqual(res.qtdVendas, 1);
      db.close();
    });
  });

  describe('4. Recebimentos de crediário', () => {
    it('collectCrediarioReceipts separa pixDirect (card_payments + CONTAS_RECEBIDAS)', async () => {
      const db = criarBancoFechamento();
      const info = getBusinessDayInfo(new Date(2026, 11, 14, 20, 0, 0));
      db.prepare(`INSERT INTO belafarma_cards (id, customer_name) VALUES (1, 'Maria')`).run();
      db.prepare(`
        INSERT INTO card_payments (card_id, amount, payment_method, paid_at)
        VALUES (1, 45, 'PIX_DIRETO', '2026-12-14 18:00:00')
      `).run();
      db.prepare(`
        INSERT INTO card_payments (card_id, amount, payment_method, paid_at)
        VALUES (1, 25, 'PIX', '2026-12-14 18:30:00')
      `).run();

      const queryDigifarmaFn = async (sql) => {
        if (sql.includes('FROM CONTAS_RECEBIDAS')) {
          return [
            {
              CONTREC_ID: 900, CLIENTE_ID: 10, NOME_CLIENTE: 'João',
              CONTREC_DATAPAG: '2026-12-14 10:00:00', CONTREC_VALORPAG: 55,
              DINHEIRO: 0, CARTAO: 0, OUTROS: 0,
              TIPO_PAGAMENTO_ID: 8, BANDEIRA: 'PIX DIRETO', FPAGTO_VALOR: 55
            },
            {
              CONTREC_ID: 901, CLIENTE_ID: 11, NOME_CLIENTE: 'Ana',
              CONTREC_DATAPAG: '2026-12-14 11:00:00', CONTREC_VALORPAG: 35,
              DINHEIRO: 0, CARTAO: 0, OUTROS: 0,
              TIPO_PAGAMENTO_ID: 8, BANDEIRA: '', FPAGTO_VALOR: 35
            }
          ];
        }
        return [];
      };

      const rec = await collectCrediarioReceipts({
        db,
        queryDigifarmaFn,
        businessDayInfo: info,
        digifarmaOnline: true
      });
      assert.strictEqual(rec.pixDirect, 100); // 45 local + 55 Digifarma
      assert.strictEqual(rec.pix, 60);        // 25 local + 35 Digifarma
      assert.strictEqual(rec.total, 160);
      db.close();
    });
  });

  describe('5. Payload do fechamento ao vivo', () => {
    it('getLiveClosingData retorna pix (maquininha) e pixDirect separados', async () => {
      const db = criarBancoFechamento();
      // Venda local pendente em PIX_DIRETO (ainda não sincronizada)
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status)
        VALUES ('VND-LOCAL', '2026-12-14', '19:30:00', 30, 'CONCLUIDA', 'PENDENTE')
      `).run();
      db.prepare(`INSERT INTO sale_payments (id, sale_id, payment_method, amount) VALUES ('SP-L', 'VND-LOCAL', 'PIX_DIRETO', 30)`).run();
      // Recebimento de crediário local em PIX_DIRETO
      db.prepare(`INSERT INTO belafarma_cards (id, customer_name) VALUES (1, 'Maria')`).run();
      db.prepare(`
        INSERT INTO card_payments (card_id, amount, payment_method, paid_at)
        VALUES (1, 20, 'PIX_DIRETO', '2026-12-14 18:00:00')
      `).run();

      const queryDigifarmaFn = async (sql) => {
        if (sql.includes('FROM CAB_VENDAS_FPAGTOS')) {
          return [
            { VENDA_NOTA_ID: 1, TIPO_PAGAMENTO_ID: 8, BANDEIRA: null, VALOR: 80, VALOR_CANCELADO: 0, VALOR_DEVOLUCAO: 0 },
            { VENDA_NOTA_ID: 2, TIPO_PAGAMENTO_ID: 8, BANDEIRA: 'PIX DIRETO', VALOR: 70, VALOR_CANCELADO: 0, VALOR_DEVOLUCAO: 0 },
            { VENDA_NOTA_ID: 3, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 50, VALOR_CANCELADO: 0, VALOR_DEVOLUCAO: 0 }
          ];
        }
        if (sql.includes('FROM CAIXA')) return [{ VALOR_ABERTURA: 200 }];
        if (sql.includes('FROM FICHARIO')) return [];
        if (sql.includes('FROM CONTAS_RECEBIDAS')) return [];
        return [];
      };

      const data = await getLiveClosingData({
        db,
        queryDigifarmaFn,
        now: new Date(2026, 11, 14, 20, 0, 0)
      });

      assert.strictEqual(data.pix, 80);          // só maquininha
      assert.strictEqual(data.pixDirect, 100);   // 70 Digifarma + 30 local pendente
      assert.strictEqual(data.dinheiro, 50);
      assert.strictEqual(data.totalSales, 230);  // 80 + 100 + 50
      assert.strictEqual(data.crediarioReceipts.pixDirect, 20);
      assert.strictEqual(data.crediarioReceipts.pix, 0);
      assert.strictEqual(data.fundoCaixa, 200);
      db.close();
    });
  });

  describe('6. Sincronização da venda para o Digifarma (mock Firebird)', () => {
    it('PIX_DIRETO grava TIPO_PAGAMENTO_ID 8 com BANDEIRA PIX DIRETO; PIX grava sem bandeira', async () => {
      const db = criarBancoFechamento();
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status)
        VALUES ('VND-SYNC', '2026-12-14', '19:00:00', 100, 'CONCLUIDA', 'PENDENTE')
      `).run();

      const fpagtosInseridos = [];
      let cabParams = null;
      const queryDigifarmaFn = async (sql, params = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim().toUpperCase();
        if (norm.includes('GEN_ID(GEN_CAB_VENDAS,')) return [{ NEW_ID: 5001 }];
        if (norm.includes('FROM CAIXA')) {
          return [{ CAIXA_ID: 77, OPERADOR_ABERTURA: 11, VALOR_ABERTURA: 200 }];
        }
        if (norm.startsWith('INSERT INTO CAB_VENDAS (')) {
          cabParams = params;
          return [];
        }
        if (norm.startsWith('INSERT INTO CAB_VENDAS_FPAGTOS')) {
          const [tipoPagamentoId, vendaNotaId, ordemId, parcelas, bandeira, valor] = params;
          fpagtosInseridos.push({ tipoPagamentoId, vendaNotaId, ordemId, parcelas, bandeira, valor });
          return [];
        }
        return [];
      };

      const res = await sincronizarVendaDigifarma(
        {
          sale_id: 'VND-SYNC',
          total_items_value: 100,
          discount_value: 0,
          total_value: 100,
          items: [{ product_code: '123', quantity: 1, unit_price: 100 }],
          payments: [
            { payment_method: 'PIX_DIRETO', amount: 70 },
            { payment_method: 'PIX', amount: 30 }
          ]
        },
        null,
        { queryDigifarmaFn, db }
      );

      assert.strictEqual(res.success, true);
      assert.strictEqual(fpagtosInseridos.length, 2);
      assert.deepStrictEqual(
        fpagtosInseridos.map(f => [f.tipoPagamentoId, f.bandeira, f.valor]),
        [[8, 'PIX DIRETO', 70], [8, null, 30]]
      );
      // OUTROS do cabeçalho soma PIX + PIX_DIRETO normalmente (último parâmetro)
      assert.strictEqual(cabParams[cabParams.length - 1], 100);
      db.close();
    });
  });

  describe('7. Cálculos do fechamento (closingCalculations)', () => {
    it('suggestMachinePix sugere só a maquininha, sem deduzir o Pix Direto de novo', () => {
      // Novo fluxo: data.pix/rec.pix já vêm sem o Pix Direto (separação no backend)
      assert.strictEqual(suggestMachinePix(80, 20, 0), 100);
      assert.strictEqual(suggestMachinePix(0, 0, 0), 0);
    });

    it('reconciliação digital fecha com pixDirect contado e esperado separados', () => {
      const res = calculateDigitalReconciliation({
        cardGrid: {},
        pixMachine: 100,        // campo Pix da Maquininha (80 vendas + 20 recebimentos)
        pixDirect: 90,          // campo Pix Direto na Conta (70 vendas + 20 recebimentos)
        erpDebit: 0,
        erpCredit: 0,
        erpPix: 150,            // esperado vendas: 80 maquininha + 70 direto
        creditReceiptsPix: 40   // esperado recebimentos: 20 maquininha + 20 direto
      });
      assert.strictEqual(res.totalPixCounted, 190);
      assert.strictEqual(res.pixDifference, 0);
      assert.strictEqual(res.digitalDifference, 0);
      assert.strictEqual(res.isBalanced, true);
    });
  });
});
