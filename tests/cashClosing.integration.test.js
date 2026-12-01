import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
const Database = backendRequire('better-sqlite3');

const {
  getLiveClosingData,
  getBusinessDayInfo,
  aggregateDigifarmaPayments
} = require('../backend/services/cash-closing-live.service.js');

const {
  sincronizarVendaDigifarma,
  estornarItemVendaDigifarma
} = require('../backend/modules/erp/erp-digifarma-sales-sync.service.js');

// ---------------------------------------------------------------------------
// Schema SQLite em memória idêntico às tabelas reais usadas no fechamento
// ---------------------------------------------------------------------------
function createInMemoryCashClosingDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sales (
      id TEXT PRIMARY KEY,
      sale_date TEXT NOT NULL,
      sale_time TEXT NOT NULL,
      total_items_value REAL NOT NULL DEFAULT 0,
      discount_value REAL NOT NULL DEFAULT 0,
      total_value REAL NOT NULL DEFAULT 0,
      returned_value REAL DEFAULT 0,
      customer_id TEXT,
      customer_name TEXT,
      user_name TEXT NOT NULL DEFAULT 'Caixa',
      status TEXT NOT NULL DEFAULT 'CONCLUIDA',
      digifarma_sync_status TEXT DEFAULT 'PENDENTE',
      digifarma_venda_id INTEGER,
      digifarma_sync_at TEXT,
      digifarma_sync_error TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE sale_payments (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      amount REAL NOT NULL,
      change_amount REAL DEFAULT 0,
      card_brand TEXT,
      installments INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE digifarma_vendas_hoje_cache (
      venda_nota_id INTEGER PRIMARY KEY,
      data_hora TEXT NOT NULL,
      valor_total REAL NOT NULL,
      cancelado TEXT DEFAULT 'N',
      formas_pagamento TEXT,
      total_itens INTEGER DEFAULT 0,
      atualizado_em TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE belafarma_cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_name TEXT NOT NULL,
      digifarma_cliente_id INTEGER,
      phone TEXT DEFAULT '',
      credit_limit REAL DEFAULT 500,
      used_limit REAL DEFAULT 0,
      status TEXT DEFAULT 'active',
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE card_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id INTEGER NOT NULL,
      invoice_id TEXT,
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'DINHEIRO',
      paid_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      origin TEXT DEFAULT 'BALCAO_CAIXA',
      notes TEXT,
      digifarma_contrec_id INTEGER,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE digifarma_crediario_cache (
      id TEXT PRIMARY KEY,
      venda_nota_id TEXT,
      produto_id INTEGER,
      cliente_id INTEGER
    );
  `);
  return db;
}

function createInMemoryServerClosingsDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE cash_closings (
      id TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      totalSales REAL NOT NULL,
      initialCash REAL NOT NULL,
      receivedExtra REAL NOT NULL,
      totalDigital REAL NOT NULL,
      totalInDrawer REAL NOT NULL,
      difference REAL NOT NULL,
      safeDeposit REAL NOT NULL,
      expenses REAL NOT NULL,
      userName TEXT NOT NULL,
      credit REAL,
      credit_installments REAL DEFAULT 0,
      debit REAL,
      pix REAL,
      pixDirect REAL,
      totalCrediario REAL,
      crediarioList TEXT,
      creditReceipts TEXT,
      card_grid_json TEXT
    );

    CREATE TABLE checking_account_transactions (
      id TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      description TEXT NOT NULL,
      type TEXT NOT NULL,
      value REAL NOT NULL,
      cashClosingId TEXT
    );

    CREATE TABLE safe_entries (
      id TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      description TEXT NOT NULL,
      type TEXT CHECK(type IN ('Entrada', 'Saída')) NOT NULL,
      value REAL NOT NULL,
      userName TEXT,
      source_id TEXT,
      parent_id TEXT
    );

    CREATE TABLE card_machine_receivables (
      id TEXT PRIMARY KEY,
      closing_id TEXT,
      sale_date TEXT NOT NULL,
      expected_payment_date TEXT NOT NULL,
      modality TEXT NOT NULL,
      brand TEXT NOT NULL,
      machine_name TEXT NOT NULL,
      is_weekend_accumulated INTEGER DEFAULT 0,
      gross_value REAL NOT NULL,
      net_deposited_value REAL,
      fee_value REAL,
      fee_percent REAL,
      status TEXT DEFAULT 'Pendente',
      reconciled_at TEXT,
      reconciled_by TEXT,
      notes TEXT,
      created_at TEXT
    );

    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      accessKey TEXT NOT NULL UNIQUE
    );

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      assignedUser TEXT,
      creator TEXT,
      priority TEXT,
      status TEXT,
      dueDate TEXT,
      creationDate TEXT,
      color TEXT,
      isArchived INTEGER DEFAULT 0,
      annotations TEXT,
      needsAdminAttention INTEGER DEFAULT 0,
      hasAdminResponse INTEGER DEFAULT 0
    );
  `);
  return db;
}

// ---------------------------------------------------------------------------
// Mock Stateful do Firebird (Digifarma)
// ---------------------------------------------------------------------------
function createMockFirebird({
  offline = false,
  caixa = {
    CAIXA_ID: 77,
    OPERADOR_ABERTURA: 11,
    ABERTURA: '2026-11-25 07:30:00',
    VALOR_ABERTURA: 250.00,
    TOTAL_VENDAS: 0,
    VENDAS_DINHEIRO: 0,
    VENDAS_CARTAO: 0,
    VENDAS_CREDIARIO: 0,
    VENDAS_OUTROS: 0,
    FECHAMENTO: null
  },
  cabVendas = [],
  fpagtos = [],
  itemVendas = [],
  produtos = [],
  fichario = [],
  contasRecebidas = [],
  contasRecebidasFpagtos = [],
  clientes = []
} = {}) {
  let nextVendaNotaId = 5000;
  let nextFpId = 9000;
  const sqlLog = [];

  const state = {
    caixa,
    cabVendas,
    fpagtos,
    itemVendas,
    produtos,
    fichario,
    contasRecebidas,
    contasRecebidasFpagtos,
    clientes,
    sqlLog
  };

  async function queryDigifarmaFn(sql, params = []) {
    sqlLog.push({ sql: sql.trim(), params: [...params] });

    if (offline) {
      throw new Error('ECONNREFUSED: Servidor Firebird Digifarma inacessível');
    }

    const norm = sql.replace(/\s+/g, ' ').trim().toUpperCase();

    // Generator CAB_VENDAS
    if (norm.includes('GEN_ID(GEN_CAB_VENDAS,')) {
      return [{ NEW_ID: nextVendaNotaId++ }];
    }

    // CAIXA aberto / fundo de caixa
    if (norm.includes('FROM CAIXA')) {
      if (!state.caixa) return [];
      if (norm.includes('WHERE FECHAMENTO IS NULL') && state.caixa.FECHAMENTO !== null) {
        return [];
      }
      return [{ ...state.caixa }];
    }

    // UPDATE CAIXA
    if (norm.startsWith('UPDATE CAIXA SET')) {
      if (norm.includes('TOTAL_VENDAS = COALESCE(TOTAL_VENDAS, 0) + ?')) {
        const [tot, din, card, cred, out, caixaId] = params;
        if (state.caixa && state.caixa.CAIXA_ID === caixaId) {
          state.caixa.TOTAL_VENDAS = Number((state.caixa.TOTAL_VENDAS + tot).toFixed(2));
          state.caixa.VENDAS_DINHEIRO = Number((state.caixa.VENDAS_DINHEIRO + din).toFixed(2));
          state.caixa.VENDAS_CARTAO = Number((state.caixa.VENDAS_CARTAO + card).toFixed(2));
          state.caixa.VENDAS_CREDIARIO = Number((state.caixa.VENDAS_CREDIARIO + cred).toFixed(2));
          state.caixa.VENDAS_OUTROS = Number((state.caixa.VENDAS_OUTROS + out).toFixed(2));
        }
      }
      return [];
    }

    // INSERT INTO CAB_VENDAS
    if (norm.startsWith('INSERT INTO CAB_VENDAS (')) {
      const [
        vendaNotaId, vendedorId, vendaTotal, vendaRecebido,
        dinheiro, cartao, crediario, caixaId, troco,
        descontoSubtotal, vendaTotalDec, vendaRecebidoDec, outros
      ] = params;
      state.cabVendas.push({
        VENDA_NOTA_ID: vendaNotaId,
        VENDEDOR_ID: vendedorId,
        VENDA_TOTAL: vendaTotal,
        VENDA_RECEBIDO: vendaRecebido,
        VENDA_DATA_HORA: '2026-11-25 14:00:00',
        DINHEIRO: dinheiro,
        CARTAO: cartao,
        CREDIARIO: crediario,
        CAIXA_ID: caixaId,
        CANCELADO: 'N',
        VALOR_DEVOLUCAO: 0,
        TROCO: troco,
        DESCONTO_SUBTOTAL: descontoSubtotal,
        VENDA_TOTAL_DEC: vendaTotalDec,
        VENDA_RECEBIDO_DEC: vendaRecebidoDec,
        OUTROS: outros
      });
      return [];
    }

    // INSERT INTO CAB_VENDAS_FPAGTOS
    if (norm.startsWith('INSERT INTO CAB_VENDAS_FPAGTOS')) {
      const [tipoPagamentoId, vendaNotaId, ordemId, parcelas, bandeira, valor] = params;
      state.fpagtos.push({
        CAB_VENDAS_FPAGTO_ID: nextFpId++,
        TIPO_PAGAMENTO_ID: tipoPagamentoId,
        VENDA_NOTA_ID: vendaNotaId,
        ORDEM_ID: ordemId,
        PARCELAS: parcelas,
        BANDEIRA: bandeira,
        VALOR: valor,
        VALOR_CANCELADO: 0
      });
      return [];
    }

    // INSERT INTO ITEM_VENDAS
    if (norm.startsWith('INSERT INTO ITEM_VENDAS')) {
      const [itemVendaId, vendaNotaId, produtoId, quant, prTabela, prVenda] = params;
      state.itemVendas.push({
        ITEM_VENDA_ID: itemVendaId,
        VENDA_NOTA_ID: vendaNotaId,
        PRODUTO_ID: produtoId,
        ITEMVEND_QUANT: quant,
        ITEMVEND_PRTABELA: prTabela,
        ITEMVEND_PRVENDA: prVenda,
        CANCELADO: 'N'
      });
      return [];
    }

    // UPDATE PRODUTOS (baixa ou devolução de estoque)
    if (norm.startsWith('UPDATE PRODUTOS SET PROD_SALDO')) {
      const [qtd, prodId] = params;
      const prod = state.produtos.find((p) => p.PRODUTO_ID === prodId);
      if (prod) {
        if (norm.includes('- ?')) prod.PROD_SALDO = Number((prod.PROD_SALDO - qtd).toFixed(3));
        else prod.PROD_SALDO = Number((prod.PROD_SALDO + qtd).toFixed(3));
      }
      return [];
    }

    // SELECT CAB_VENDAS_FPAGTOS JOIN CAB_VENDAS (getLiveClosingData)
    if (norm.includes('FROM CAB_VENDAS_FPAGTOS FP JOIN CAB_VENDAS V')) {
      const [startDt, endDt] = params;
      const rows = [];
      for (const fp of state.fpagtos) {
        const cab = state.cabVendas.find((c) => c.VENDA_NOTA_ID === fp.VENDA_NOTA_ID);
        if (!cab) continue;
        if (cab.CANCELADO === 'S') continue;
        if (cab.VENDA_DATA_HORA < startDt || cab.VENDA_DATA_HORA >= endDt) continue;
        rows.push({
          VENDA_NOTA_ID: fp.VENDA_NOTA_ID,
          TIPO_PAGAMENTO_ID: fp.TIPO_PAGAMENTO_ID,
          BANDEIRA: fp.BANDEIRA,
          VALOR: fp.VALOR || 0,
          VALOR_CANCELADO: fp.VALOR_CANCELADO || 0,
          VALOR_DEVOLUCAO: cab.VALOR_DEVOLUCAO || 0
        });
      }
      return rows;
    }

    // SELECT FICHARIO (crediarioList)
    if (norm.includes('FROM FICHARIO C')) {
      const [startDt, endDt] = params;
      return state.fichario
        .filter((f) => f.FICHARIO_DATACOMPRA >= startDt && f.FICHARIO_DATACOMPRA < endDt)
        .map((f) => {
          const cli = state.clientes.find((c) => c.CLIENTE_ID === f.CLIENTE_ID);
          return {
            ID: f.FICHARIO_ID,
            CLIENTNAME: cli?.CLIENTE || f.CLIENTNAME || 'Cliente Digifarma',
            AMOUNT: f.FICHARIO_VALOR,
            PURCHASEDATE: f.FICHARIO_DATACOMPRA
          };
        });
    }

    // DELETE FROM FICHARIO
    if (norm.startsWith('DELETE FROM FICHARIO')) {
      if (norm.includes('ITEM_VENDA_ID')) {
        const [vId, itemId] = params;
        state.fichario = state.fichario.filter(
          (f) => !(f.VENDA_NOTA_ID === vId && f.ITEM_VENDA_ID === itemId)
        );
      } else if (norm.includes('PRODUTO_ID')) {
        const [vId, prodId] = params;
        state.fichario = state.fichario.filter(
          (f) => !(f.VENDA_NOTA_ID === vId && f.PRODUTO_ID === prodId)
        );
      } else {
        const [vId] = params;
        state.fichario = state.fichario.filter((f) => f.VENDA_NOTA_ID !== vId);
      }
      return [];
    }

    // SELECT CONTAS_RECEBIDAS
    if (norm.includes('FROM CONTAS_RECEBIDAS CR')) {
      const [startDt, endDt] = params;
      const out = [];
      for (const cr of state.contasRecebidas) {
        if (cr.CONTREC_DATAPAG < startDt || cr.CONTREC_DATAPAG >= endDt) continue;
        const cli = state.clientes.find((c) => c.CLIENTE_ID === cr.CLIENTE_ID);
        const fps = state.contasRecebidasFpagtos.filter((f) => f.CONTREC_ID === cr.CONTREC_ID);
        if (fps.length > 0) {
          for (const fp of fps) {
            out.push({
              CONTREC_ID: cr.CONTREC_ID,
              CLIENTE_ID: cr.CLIENTE_ID,
              NOME_CLIENTE: cli?.CLIENTE || cr.NOME_CLIENTE || null,
              CONTREC_DATAPAG: cr.CONTREC_DATAPAG,
              CONTREC_VALORPAG: cr.CONTREC_VALORPAG,
              DINHEIRO: cr.DINHEIRO || 0,
              CARTAO: cr.CARTAO || 0,
              OUTROS: cr.OUTROS || 0,
              TIPO_PAGAMENTO_ID: fp.TIPO_PAGAMENTO_ID,
              BANDEIRA: fp.BANDEIRA || null,
              FPAGTO_VALOR: fp.VALOR
            });
          }
        } else {
          out.push({
            CONTREC_ID: cr.CONTREC_ID,
            CLIENTE_ID: cr.CLIENTE_ID,
            NOME_CLIENTE: cli?.CLIENTE || cr.NOME_CLIENTE || null,
            CONTREC_DATAPAG: cr.CONTREC_DATAPAG,
            CONTREC_VALORPAG: cr.CONTREC_VALORPAG,
            DINHEIRO: cr.DINHEIRO || 0,
            CARTAO: cr.CARTAO || 0,
            OUTROS: cr.OUTROS || 0,
            TIPO_PAGAMENTO_ID: null,
            BANDEIRA: null,
            FPAGTO_VALOR: null
          });
        }
      }
      return out;
    }

    // Estorno de item: SELECT FIRST 1 ... FROM ITEM_VENDAS
    if (norm.includes('SELECT FIRST 1 ITEM_VENDA_ID, VENDA_NOTA_ID')) {
      const vId = params[0];
      const itemIdFilter = norm.includes('ITEM_VENDA_ID = ?') ? params[1] : null;
      const prodIdFilter = norm.includes('PRODUTO_ID = ?') ? params[1] : null;
      const found = state.itemVendas.find((it) => {
        if (it.VENDA_NOTA_ID !== vId) return false;
        if (it.CANCELADO === 'S') return false;
        if (itemIdFilter !== null) return it.ITEM_VENDA_ID === itemIdFilter;
        if (prodIdFilter !== null) return it.PRODUTO_ID === prodIdFilter;
        return true;
      });
      return found ? [{ ...found }] : [];
    }

    // Estorno de item: UPDATE ITEM_VENDAS SET CANCELADO = 'S'
    if (norm.startsWith('UPDATE ITEM_VENDAS SET CANCELADO = \'S\'')) {
      const [itemVendaId, vId] = params;
      const it = state.itemVendas.find(
        (x) => x.ITEM_VENDA_ID === itemVendaId && x.VENDA_NOTA_ID === vId
      );
      if (it) it.CANCELADO = 'S';
      return [];
    }

    // Estorno de item: UPDATE CAB_VENDAS SET VALOR_DEVOLUCAO
    if (norm.startsWith('UPDATE CAB_VENDAS SET VALOR_DEVOLUCAO')) {
      const [val, vId] = params;
      const cab = state.cabVendas.find((c) => c.VENDA_NOTA_ID === vId);
      if (cab) cab.VALOR_DEVOLUCAO = Number(((cab.VALOR_DEVOLUCAO || 0) + val).toFixed(2));
      return [];
    }

    // Estorno de item: SELECT CAB_VENDAS_FPAGTOS WHERE VENDA_NOTA_ID = ?
    if (norm.includes('SELECT CAB_VENDAS_FPAGTO_ID, VALOR') && norm.includes('FROM CAB_VENDAS_FPAGTOS')) {
      const [vId] = params;
      return state.fpagtos
        .filter((f) => f.VENDA_NOTA_ID === vId)
        .sort((a, b) => (a.ORDEM_ID || 0) - (b.ORDEM_ID || 0) || a.CAB_VENDAS_FPAGTO_ID - b.CAB_VENDAS_FPAGTO_ID)
        .map((f) => ({ ...f }));
    }

    // Estorno de item: UPDATE CAB_VENDAS_FPAGTOS SET VALOR_CANCELADO
    if (norm.startsWith('UPDATE CAB_VENDAS_FPAGTOS SET VALOR_CANCELADO')) {
      const [abater, fpId] = params;
      const fp = state.fpagtos.find((f) => f.CAB_VENDAS_FPAGTO_ID === fpId);
      if (fp) fp.VALOR_CANCELADO = Number(((fp.VALOR_CANCELADO || 0) + abater).toFixed(2));
      return [];
    }

    // Estorno de item: SELECT COUNT(*) AS ATIVOS FROM ITEM_VENDAS
    if (norm.includes('SELECT COUNT(*) AS ATIVOS FROM ITEM_VENDAS')) {
      const [vId] = params;
      const ativos = state.itemVendas.filter(
        (it) => it.VENDA_NOTA_ID === vId && it.CANCELADO !== 'S'
      ).length;
      return [{ ATIVOS: ativos }];
    }

    // Estorno de item: UPDATE CAB_VENDAS SET CANCELADO = 'S'
    if (norm.startsWith('UPDATE CAB_VENDAS SET CANCELADO = \'S\' WHERE VENDA_NOTA_ID')) {
      const [vId] = params;
      const cab = state.cabVendas.find((c) => c.VENDA_NOTA_ID === vId);
      if (cab) cab.CANCELADO = 'S';
      return [];
    }

    return [];
  }

  return { queryDigifarmaFn, state };
}

// ---------------------------------------------------------------------------
// Carrega o handler REAL de POST /api/cash-closings de backend/server.js
// para executar contra SQLite em memória sem abrir servidor HTTP nem tocar DB real
// ---------------------------------------------------------------------------
function compileServerPostCashClosingsHandler(memDb) {
  const serverPath = path.resolve('backend/server.js');
  const serverSource = fs.readFileSync(serverPath, 'utf8');
  const startMarker = "app.post('/api/cash-closings', security.requireAdmin, (req, res) => {";
  const startIdx = serverSource.indexOf(startMarker);
  assert.ok(startIdx !== -1, 'Marcador de POST /api/cash-closings não encontrado em backend/server.js');

  const handlerStart = startIdx + "app.post('/api/cash-closings', security.requireAdmin, ".length;
  const endMarker = "res.status(500).json({ error: 'Failed to create cash closing.', details: err.message });\r\n  }\r\n});";
  const endMarkerLf = "res.status(500).json({ error: 'Failed to create cash closing.', details: err.message });\n  }\n});";

  let endIdx = serverSource.indexOf(endMarker, handlerStart);
  let tailLen = endMarker.length - 2; // inclui "  }\n}" sem ");"
  if (endIdx === -1) {
    endIdx = serverSource.indexOf(endMarkerLf, handlerStart);
    tailLen = endMarkerLf.length - 2;
  }
  assert.ok(endIdx !== -1, 'Fim do handler POST /api/cash-closings não encontrado em backend/server.js');

  const handlerFnSrc = serverSource.slice(handlerStart, endIdx + tailLen);

  const stubRequire = (mod) => {
    if (mod.includes('auto-shortages')) {
      return { runAutoShortages: async () => ({ skipped: true }) };
    }
    if (mod.includes('whatsapp')) {
      return { notifyCashClosing: async () => ({ skipped: true }) };
    }
    return require(mod);
  };

  const silentConsole = {
    log: () => {},
    warn: () => {},
    error: () => {}
  };

  return new Function('db', 'require', 'console', `return (${handlerFnSrc});`)(
    memDb,
    stubRequire,
    silentConsole
  );
}

function invokeExpressHandler(handler, body) {
  let statusCode = 200;
  let payload = null;
  const req = { body };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      payload = data;
      return this;
    }
  };
  handler(req, res);
  return { statusCode, payload };
}

// ===========================================================================
// SUÍTE DE INTEGRAÇÃO
// ===========================================================================
describe('Testes de Integração: Motor Híbrido, Crediário, Troco (#1), Estorno (#7) e Fechamento (#9)', () => {
  describe('1. getLiveClosingData — Digifarma Online, Devoluções, Híbrido Belinha PDV, Offline & Crediário', () => {
    it('Consolida Digifarma online (Dinheiro, Débito, Crédito, Pix, Crediário, Outros/Ecommerce) + Fundo de Caixa + FICHARIO', async () => {
      const db = createInMemoryCashClosingDb();
      const now = new Date(2026, 10, 25, 18, 0, 0); // 2026-11-25 18:00
      const mock = createMockFirebird({
        caixa: { CAIXA_ID: 10, VALOR_ABERTURA: 320.50, FECHAMENTO: null },
        clientes: [{ CLIENTE_ID: 44, CLIENTE: 'MARIA CLARA' }],
        cabVendas: [
          { VENDA_NOTA_ID: 101, VENDA_DATA_HORA: '2026-11-25 10:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 },
          { VENDA_NOTA_ID: 102, VENDA_DATA_HORA: '2026-11-25 11:30:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 },
          { VENDA_NOTA_ID: 103, VENDA_DATA_HORA: '2026-11-25 15:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 },
          { VENDA_NOTA_ID: 104, VENDA_DATA_HORA: '2026-11-25 16:00:00', CANCELADO: 'S', VALOR_DEVOLUCAO: 500 } // cancelada: ignorada
        ],
        fpagtos: [
          { VENDA_NOTA_ID: 101, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 150.00, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 101, TIPO_PAGAMENTO_ID: 4, BANDEIRA: 'VISA DEBITO', VALOR: 85.40, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 102, TIPO_PAGAMENTO_ID: 4, BANDEIRA: 'MASTER CREDITO', VALOR: 210.60, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 102, TIPO_PAGAMENTO_ID: 8, BANDEIRA: null, VALOR: 95.00, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 103, TIPO_PAGAMENTO_ID: 15, BANDEIRA: 'PIX TEF', VALOR: 45.00, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 103, TIPO_PAGAMENTO_ID: 5, BANDEIRA: null, VALOR: 120.00, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 103, TIPO_PAGAMENTO_ID: 9, BANDEIRA: 'ECOMMERCE', VALOR: 35.00, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 104, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 500.00, VALOR_CANCELADO: 0 }
        ],
        fichario: [
          { FICHARIO_ID: 700, CLIENTE_ID: 44, FICHARIO_VALOR: 120.00, FICHARIO_DATACOMPRA: '2026-11-25 15:00:00' }
        ]
      });

      const res = await getLiveClosingData({
        db,
        queryDigifarmaFn: mock.queryDigifarmaFn,
        now
      });

      assert.strictEqual(res.digifarmaOffline, false);
      assert.strictEqual(res.isOffline, false);
      assert.strictEqual(res.fundoCaixa, 320.50);
      assert.strictEqual(res.dinheiro, 150.00);
      assert.strictEqual(res.debit, 85.40);
      assert.strictEqual(res.credit, 210.60);
      assert.strictEqual(res.pix, 140.00); // 95 + 45
      assert.strictEqual(res.crediario, 120.00);
      assert.strictEqual(res.outros, 35.00);
      assert.strictEqual(res.totalSales, 741.00);
      assert.strictEqual(res.qtdVendas, 3);
      assert.strictEqual(res.crediarioList.length, 1);
      assert.strictEqual(res.crediarioList[0].client, 'MARIA CLARA');
      assert.strictEqual(res.crediarioList[0].val, 120.00);
      db.close();
    });

    it('Devolução parcial no Digifarma: trata VALOR_DEVOLUCAO com e sem VALOR_CANCELADO preenchido sem abater duplicado', async () => {
      const db = createInMemoryCashClosingDb();
      const now = new Date(2026, 10, 25, 19, 0, 0);
      const mock = createMockFirebird({
        cabVendas: [
          // Venda 201: total 100 (60 din + 40 deb), VALOR_DEVOLUCAO=30 e VALOR_CANCELADO=30 já preenchido
          { VENDA_NOTA_ID: 201, VENDA_DATA_HORA: '2026-11-25 10:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 30.00 },
          // Venda 202: total 100 (70 din + 30 pix), VALOR_DEVOLUCAO=80 mas VALOR_CANCELADO=0 (legado sem fp cancelado)
          { VENDA_NOTA_ID: 202, VENDA_DATA_HORA: '2026-11-25 11:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 80.00 },
          // Venda 203: total 90 (50 cred + 40 din), VALOR_DEVOLUCAO=60 e VALOR_CANCELADO=20 -> excedente 40 abatido no saldo restante
          { VENDA_NOTA_ID: 203, VENDA_DATA_HORA: '2026-11-25 12:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 60.00 }
        ],
        fpagtos: [
          { VENDA_NOTA_ID: 201, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 60.00, VALOR_CANCELADO: 30.00 },
          { VENDA_NOTA_ID: 201, TIPO_PAGAMENTO_ID: 4, BANDEIRA: 'DEBITO', VALOR: 40.00, VALOR_CANCELADO: 0 },

          { VENDA_NOTA_ID: 202, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 70.00, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 202, TIPO_PAGAMENTO_ID: 8, BANDEIRA: null, VALOR: 30.00, VALOR_CANCELADO: 0 },

          { VENDA_NOTA_ID: 203, TIPO_PAGAMENTO_ID: 4, BANDEIRA: 'CREDITO', VALOR: 50.00, VALOR_CANCELADO: 20.00 },
          { VENDA_NOTA_ID: 203, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 40.00, VALOR_CANCELADO: 0 }
        ]
      });

      const res = await getLiveClosingData({ db, queryDigifarmaFn: mock.queryDigifarmaFn, now });

      // 201: din=30, deb=40 (total 70)
      // 202: din 70->0 (-70), pix 30->20 (-10) (total 20)
      // 203: cred 50-20=30, din=40 -> excedente 40 abate 30 de cred (0) e 10 de din (30) (total 30)
      // Soma final: din = 30 + 0 + 30 = 60, deb = 40, pix = 20, cred = 0
      assert.strictEqual(res.dinheiro, 60.00);
      assert.strictEqual(res.debit, 40.00);
      assert.strictEqual(res.pix, 20.00);
      assert.strictEqual(res.credit, 0.00);
      assert.strictEqual(res.totalSales, 120.00);
      assert.strictEqual(res.qtdVendas, 3);
      db.close();
    });

    it('Híbrido Belinha PDV: não duplica SINCRONIZADA, soma PENDENTE/ERRO 1x com troco, returned_value e crediarioList', async () => {
      const db = createInMemoryCashClosingDb();
      const now = new Date(2026, 10, 25, 17, 0, 0);

      // Digifarma já contém venda sincronizada #901 (R$ 100 Dinheiro)
      const mock = createMockFirebird({
        clientes: [{ CLIENTE_ID: 10, CLIENTE: 'JOAO FIRmino' }],
        cabVendas: [
          { VENDA_NOTA_ID: 901, VENDA_DATA_HORA: '2026-11-25 10:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 }
        ],
        fpagtos: [
          { VENDA_NOTA_ID: 901, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 100.00, VALOR_CANCELADO: 0 }
        ],
        fichario: [
          { FICHARIO_ID: 88, CLIENTE_ID: 10, FICHARIO_VALOR: 50.00, FICHARIO_DATACOMPRA: '2026-11-25 10:30:00' }
        ]
      });

      // Venda 1: Já SINCRONIZADA -> não deve ser somada novamente
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status, digifarma_venda_id)
        VALUES ('VND-SYNC', '2026-11-25', '10:00:00', 100, 'CONCLUIDA', 'SINCRONIZADO', 901)
      `).run();
      db.prepare(`
        INSERT INTO sale_payments (id, sale_id, payment_method, amount, change_amount)
        VALUES ('SP-SYNC', 'VND-SYNC', 'DINHEIRO', 100, 0)
      `).run();

      // Venda 2: PENDENTE com troco legado (amount=100, change_amount=75, total_value=25) -> deve somar 25 em dinheiro
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status, digifarma_venda_id)
        VALUES ('VND-PEND-TROCO', '2026-11-25', '11:00:00', 25, 'CONCLUIDA', 'PENDENTE', NULL)
      `).run();
      db.prepare(`
        INSERT INTO sale_payments (id, sale_id, payment_method, amount, change_amount)
        VALUES ('SP-PEND-1', 'VND-PEND-TROCO', 'DINHEIRO', 100, 75)
      `).run();

      // Venda 3: ERRO com returned_value=30 (total_value=70 após devolução, payment bruto=100) + crediário pendente
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, returned_value, customer_id, customer_name, status, digifarma_sync_status, digifarma_venda_id)
        VALUES ('VND-ERRO-DEV', '2026-11-25', '12:00:00', 70, 30, 'C-20', 'ANA PAULA', 'CONCLUIDA', 'ERRO', NULL)
      `).run();
      db.prepare(`
        INSERT INTO sale_payments (id, sale_id, payment_method, amount, change_amount)
        VALUES ('SP-ERRO-1', 'VND-ERRO-DEV', 'PIX', 40, 0),
               ('SP-ERRO-2', 'VND-ERRO-DEV', 'CREDIARIO', 60, 0)
      `).run();
      // returned_value=30 abate excesso (100 - 70 = 30) sequencialmente: PIX cai de 40 para 10, CREDIARIO fica 60

      const res = await getLiveClosingData({ db, queryDigifarmaFn: mock.queryDigifarmaFn, now });

      assert.strictEqual(res.dinheiro, 125.00); // 100 (Digifarma) + 25 (Belinha PENDENTE)
      assert.strictEqual(res.pix, 10.00);
      assert.strictEqual(res.crediario, 110.00); // 50 (Digifarma FICHARIO fallback) + 60 (Belinha ERRO)
      assert.strictEqual(res.belinhaSalesCount, 2);
      assert.strictEqual(res.qtdVendas, 3); // 1 Digifarma + 2 Belinha
      assert.strictEqual(res.totalSales, 245.00); // 125 + 10 + 110
      assert.strictEqual(res.crediarioList.length, 2);
      assert.ok(res.crediarioList.some((c) => c.id === 'BELINHA-VND-ERRO-DEV' && c.client === 'ANA PAULA' && c.val === 60));
      db.close();
    });

    it('Fallback Digifarma offline: limpa cache antigo, preserva cache de hoje por modalidade e soma vendas locais fora do cache', async () => {
      const db = createInMemoryCashClosingDb();
      const now = new Date(2026, 10, 25, 16, 0, 0);

      // Cache antigo (ontem) -> deve ser deletado
      db.prepare(`
        INSERT INTO digifarma_vendas_hoje_cache (venda_nota_id, data_hora, valor_total, cancelado, formas_pagamento, atualizado_em)
        VALUES (300, '2026-11-24 14:00:00', 999, 'N', '[{"id":1,"valor":999}]', '2026-11-24 14:05:00')
      `).run();

      // Cache de hoje válido (venda 301: dinheiro + débito + crédito + pix + crediário + outros)
      const formas301 = JSON.stringify([
        { id: 1, descricao: 'DINHEIRO', valor: 80.00 },
        { id: 4, descricao: 'VISA DEBITO', valor: 45.00 },
        { id: 4, descricao: 'MASTER CREDITO', valor: 65.00 },
        { id: 8, descricao: 'PIX', valor: 30.00 },
        { id: 5, descricao: 'CREDIARIO', valor: 50.00 },
        { id: 9, descricao: 'VALE FARMACIA', valor: 20.00 }
      ]);
      db.prepare(`
        INSERT INTO digifarma_vendas_hoje_cache (venda_nota_id, data_hora, valor_total, cancelado, formas_pagamento, atualizado_em)
        VALUES (301, '2026-11-25 10:00:00', 290, 'N', ?, '2026-11-25 10:05:00')
      `).run(formas301);

      // Cache de hoje cancelado -> deve ser ignorado
      db.prepare(`
        INSERT INTO digifarma_vendas_hoje_cache (venda_nota_id, data_hora, valor_total, cancelado, formas_pagamento, atualizado_em)
        VALUES (302, '2026-11-25 11:00:00', 200, 'S', '[{"id":1,"valor":200}]', '2026-11-25 11:05:00')
      `).run();

      // Venda local já espelhada no cache (301) -> NÃO pode duplicar!
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status, digifarma_venda_id)
        VALUES ('VND-CACHED', '2026-11-25', '10:00:00', 290, 'CONCLUIDA', 'SINCRONIZADO', 301)
      `).run();
      db.prepare(`
        INSERT INTO sale_payments (id, sale_id, payment_method, amount)
        VALUES ('SP-CACHED', 'VND-CACHED', 'DINHEIRO', 290)
      `).run();

      // Venda local que ainda NÃO entrou no cache (ex: sincronizou após última captura de cache) -> deve somar!
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status, digifarma_venda_id)
        VALUES ('VND-OUT-CACHE', '2026-11-25', '15:00:00', 55, 'CONCLUIDA', 'SINCRONIZADO', 999)
      `).run();
      db.prepare(`
        INSERT INTO sale_payments (id, sale_id, payment_method, amount)
        VALUES ('SP-OUT-1', 'VND-OUT-CACHE', 'CARTAO_CREDITO', 55)
      `).run();

      const mockOffline = createMockFirebird({ offline: true });
      const res = await getLiveClosingData({ db, queryDigifarmaFn: mockOffline.queryDigifarmaFn, now });

      assert.strictEqual(res.digifarmaOffline, true);
      assert.strictEqual(res.isOffline, true);

      const oldStillExists = db.prepare('SELECT 1 FROM digifarma_vendas_hoje_cache WHERE venda_nota_id = 300').get();
      assert.strictEqual(oldStillExists, undefined, 'Cache antigo deve ser removido no modo offline');

      assert.strictEqual(res.dinheiro, 80.00);
      assert.strictEqual(res.debit, 45.00);
      assert.strictEqual(res.credit, 120.00); // 65 (cache) + 55 (local fora do cache)
      assert.strictEqual(res.pix, 30.00);
      assert.strictEqual(res.crediario, 50.00);
      assert.strictEqual(res.outros, 20.00);
      assert.strictEqual(res.totalSales, 345.00);
      assert.strictEqual(res.qtdVendas, 2);
      assert.strictEqual(res.belinhaSalesCount, 1);
      db.close();
    });

    it('Recebimentos de crediário: card_payments local, anti-duplicação por digifarma_contrec_id e rateio múltiplo em CONTAS_RECEBIDAS_FPAGTOS', async () => {
      const db = createInMemoryCashClosingDb();
      const now = new Date(2026, 10, 25, 18, 30, 0);

      db.prepare(`INSERT INTO belafarma_cards (id, customer_name) VALUES (1, 'CARLOS ALBERTO'), (2, 'MARIA HELENA')`).run();

      // 1. Pagamento local em card_payments SEM digifarma_contrec_id (Dinheiro + Pix)
      db.prepare(`
        INSERT INTO card_payments (id, card_id, amount, payment_method, paid_at, digifarma_contrec_id, notes)
        VALUES
          (10, 1, 45.00, 'DINHEIRO', '2026-11-25 10:15:00', NULL, 'Baixa caixa'),
          (11, 1, 30.00, 'PIX', '2026-11-25 11:00:00', NULL, 'Pix Balcão')
      `).run();

      // 2. Pagamento local COM digifarma_contrec_id = 555 (NÃO deve duplicar com CONTREC_ID 555 do Firebird!)
      db.prepare(`
        INSERT INTO card_payments (id, card_id, amount, payment_method, paid_at, digifarma_contrec_id, notes)
        VALUES (12, 2, 120.00, 'CARTAO_DEBITO', '2026-11-25 12:00:00', 555, 'Débito unificado')
      `).run();

      const mock = createMockFirebird({
        clientes: [
          { CLIENTE_ID: 2, CLIENTE: 'MARIA HELENA' },
          { CLIENTE_ID: 3, CLIENTE: 'PEDRO HENRIQUE' },
          { CLIENTE_ID: 4, CLIENTE: 'LUCIA FERREIRA' }
        ],
        contasRecebidas: [
          // Já vinculado no card_payments (#12) -> ignorar!
          { CONTREC_ID: 555, CLIENTE_ID: 2, CONTREC_DATAPAG: '2026-11-25 12:00:00', CONTREC_VALORPAG: 120, DINHEIRO: 0, CARTAO: 120, OUTROS: 0 },
          // Avulso direto no Digifarma com 2 formas em CONTAS_RECEBIDAS_FPAGTOS (R$ 50 Dinheiro + R$ 50 Pix) -> não multiplicar cabeçalho!
          { CONTREC_ID: 556, CLIENTE_ID: 3, CONTREC_DATAPAG: '2026-11-25 14:20:00', CONTREC_VALORPAG: 100, DINHEIRO: 50, CARTAO: 0, OUTROS: 50 },
          // Avulso direto sem linhas em CONTAS_RECEBIDAS_FPAGTOS -> fallback para colunas de cabeçalho (dinheiro=25, cartao=35)
          { CONTREC_ID: 557, CLIENTE_ID: 4, CONTREC_DATAPAG: '2026-11-25 16:40:00', CONTREC_VALORPAG: 60, DINHEIRO: 25, CARTAO: 35, OUTROS: 0 }
        ],
        contasRecebidasFpagtos: [
          { CONTREC_ID: 555, TIPO_PAGAMENTO_ID: 4, BANDEIRA: 'DEBITO', VALOR: 120.00 },
          { CONTREC_ID: 556, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 50.00 },
          { CONTREC_ID: 556, TIPO_PAGAMENTO_ID: 8, BANDEIRA: 'PIX', VALOR: 50.00 }
        ]
      });

      const res = await getLiveClosingData({ db, queryDigifarmaFn: mock.queryDigifarmaFn, now });
      const rec = res.crediarioReceipts;

      // cash: 45 (card_pay #10) + 50 (556 din) + 25 (557 fallback din) = 120
      // debit: 120 (card_pay #12; 555 ignorado)
      // credit: 35 (557 fallback cartao)
      // pix: 30 (card_pay #11) + 50 (556 pix) = 80
      assert.strictEqual(rec.cash, 120.00);
      assert.strictEqual(rec.debit, 120.00);
      assert.strictEqual(rec.credit, 35.00);
      assert.strictEqual(rec.pix, 80.00);
      assert.strictEqual(rec.outros, 0);
      assert.strictEqual(rec.total, 355.00);
      assert.strictEqual(rec.items.length, 7);
      assert.ok(!rec.items.some((i) => i.id.startsWith('CONTREC-555')), 'CONTREC 555 vinculado não pode duplicar');
      db.close();
    });

    it('Janela do dia comercial 03:00: vendas às 01:30 da madrugada contam para o dia comercial anterior', async () => {
      const db = createInMemoryCashClosingDb();
      // Agora são 01:30 do dia 2026-11-26 -> dia comercial vigente é 2026-11-25 (03:00 de 25/11 até 03:00 de 26/11)
      const nowMadrugada = new Date(2026, 10, 26, 1, 30, 0);
      const info = getBusinessDayInfo(nowMadrugada);
      assert.strictEqual(info.businessDateYmd, '2026-11-25');
      assert.strictEqual(info.businessDayStart, '2026-11-25 03:00:00');
      assert.strictEqual(info.businessDayEnd, '2026-11-26 03:00:00');

      const mock = createMockFirebird({
        cabVendas: [
          // Antes das 03:00 do dia 25 -> pertence ao dia 24 (NÃO entra)
          { VENDA_NOTA_ID: 400, VENDA_DATA_HORA: '2026-11-25 02:45:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 },
          // Dentro do dia 25 -> entra
          { VENDA_NOTA_ID: 401, VENDA_DATA_HORA: '2026-11-25 22:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 },
          // 01:15 da madrugada do dia 26 -> ainda pertence ao dia comercial 25/11!
          { VENDA_NOTA_ID: 402, VENDA_DATA_HORA: '2026-11-26 01:15:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 }
        ],
        fpagtos: [
          { VENDA_NOTA_ID: 400, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 999.00, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 401, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 100.00, VALOR_CANCELADO: 0 },
          { VENDA_NOTA_ID: 402, TIPO_PAGAMENTO_ID: 8, BANDEIRA: null, VALOR: 55.00, VALOR_CANCELADO: 0 }
        ]
      });

      // Venda Belinha PDV às 01:20 do dia 26/11 (pendente) -> deve contar para o dia comercial 25/11
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status, digifarma_venda_id)
        VALUES ('VND-MADRUGADA', '2026-11-26', '01:20:00', 30, 'CONCLUIDA', 'PENDENTE', NULL)
      `).run();
      db.prepare(`
        INSERT INTO sale_payments (id, sale_id, payment_method, amount)
        VALUES ('SP-MAD', 'VND-MADRUGADA', 'DINHEIRO', 30)
      `).run();

      const res = await getLiveClosingData({ db, queryDigifarmaFn: mock.queryDigifarmaFn, now: nowMadrugada });
      assert.strictEqual(res.businessDateYmd, '2026-11-25');
      assert.strictEqual(res.dinheiro, 130.00); // 100 Digifarma + 30 Belinha 01:20
      assert.strictEqual(res.pix, 55.00);
      assert.strictEqual(res.totalSales, 185.00);
      db.close();
    });
  });

  describe('2. Bug #1 — sincronizarVendaDigifarma com troco (change_amount)', () => {
    it('Cenário A (padrão BelinhaPDV): venda R$ 25,00 com amount=25, change_amount=75 grava DINHEIRO=25 e TROCO=75 (nunca zero)', async () => {
      const db = createInMemoryCashClosingDb();
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status)
        VALUES ('VND-A', '2026-11-25', '14:00:00', 25, 'CONCLUIDA', 'PENDENTE')
      `).run();

      const mock = createMockFirebird({ produtos: [{ PRODUTO_ID: 123, PROD_SALDO: 10 }] });
      const res = await sincronizarVendaDigifarma(
        {
          sale_id: 'VND-A',
          total_items_value: 25,
          discount_value: 0,
          total_value: 25,
          items: [{ product_code: '123', quantity: 1, unit_price: 25 }],
          payments: [{ payment_method: 'DINHEIRO', amount: 25, change_amount: 75 }]
        },
        null,
        { queryDigifarmaFn: mock.queryDigifarmaFn, db }
      );

      assert.strictEqual(res.success, true);
      const cab = mock.state.cabVendas[0];
      const fp = mock.state.fpagtos[0];
      assert.strictEqual(cab.DINHEIRO, 25);
      assert.strictEqual(cab.TROCO, 75);
      assert.strictEqual(cab.VENDA_RECEBIDO, 25);
      assert.strictEqual(fp.VALOR, 25);
      assert.strictEqual(mock.state.caixa.VENDAS_DINHEIRO, 25);

      const saleRow = db.prepare('SELECT digifarma_sync_status, digifarma_venda_id FROM sales WHERE id = ?').get('VND-A');
      assert.strictEqual(saleRow.digifarma_sync_status, 'SINCRONIZADO');
      assert.strictEqual(saleRow.digifarma_venda_id, res.venda_nota_id);
      db.close();
    });

    it('Cenário B (troco menor que venda): venda R$ 80,00 com amount=80, change_amount=20 grava 80 (nunca 60)', async () => {
      const db = createInMemoryCashClosingDb();
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status)
        VALUES ('VND-B', '2026-11-25', '14:05:00', 80, 'CONCLUIDA', 'PENDENTE')
      `).run();

      const mock = createMockFirebird({ produtos: [{ PRODUTO_ID: 123, PROD_SALDO: 10 }] });
      const res = await sincronizarVendaDigifarma(
        {
          sale_id: 'VND-B',
          total_items_value: 80,
          discount_value: 0,
          total_value: 80,
          items: [{ product_code: '123', quantity: 2, unit_price: 40 }],
          payments: [{ payment_method: 'DINHEIRO', amount: 80, change_amount: 20 }]
        },
        null,
        { queryDigifarmaFn: mock.queryDigifarmaFn, db }
      );

      assert.strictEqual(res.success, true);
      assert.strictEqual(mock.state.cabVendas[0].DINHEIRO, 80);
      assert.strictEqual(mock.state.cabVendas[0].TROCO, 20);
      assert.strictEqual(mock.state.fpagtos[0].VALOR, 80);
      assert.strictEqual(mock.state.caixa.VENDAS_DINHEIRO, 80);
      db.close();
    });

    it('Cenário C (chamador legado enviando bruto): venda R$ 25,00 com amount=100, change_amount=75 grava 25 líquido', async () => {
      const db = createInMemoryCashClosingDb();
      db.prepare(`
        INSERT INTO sales (id, sale_date, sale_time, total_value, status, digifarma_sync_status)
        VALUES ('VND-C', '2026-11-25', '14:10:00', 25, 'CONCLUIDA', 'PENDENTE')
      `).run();

      const mock = createMockFirebird({ produtos: [{ PRODUTO_ID: 123, PROD_SALDO: 10 }] });
      const res = await sincronizarVendaDigifarma(
        {
          sale_id: 'VND-C',
          total_items_value: 25,
          discount_value: 0,
          total_value: 25,
          items: [{ product_code: '123', quantity: 1, unit_price: 25 }],
          payments: [{ payment_method: 'DINHEIRO', amount: 100, change_amount: 75 }]
        },
        null,
        { queryDigifarmaFn: mock.queryDigifarmaFn, db }
      );

      assert.strictEqual(res.success, true);
      assert.strictEqual(mock.state.cabVendas[0].DINHEIRO, 25);
      assert.strictEqual(mock.state.cabVendas[0].TROCO, 75);
      assert.strictEqual(mock.state.fpagtos[0].VALOR, 25);
      assert.strictEqual(mock.state.caixa.VENDAS_DINHEIRO, 25);
      db.close();
    });
  });

  describe('3. Bug #7 — Estorno parcial (cancelarItemVenda no SQLite isolado e estornarItemVendaDigifarma)', () => {
    let tempDbPath = null;
    let erpDbModule = null;
    let erpPosService = null;

    before(() => {
      tempDbPath = path.join(os.tmpdir(), `belafarma-test-pos-${process.pid}-${Date.now()}.db`);
      process.env.DB_PATH = tempDbPath;

      const config = require('../backend/config.js');
      assert.strictEqual(
        path.resolve(config.dbPath),
        path.resolve(tempDbPath),
        'DB_PATH temporário deve estar isolado do banco real!'
      );

      erpDbModule = require('../backend/modules/erp/erp-database.js');
      erpDbModule.initErpDatabase();
      // Nota: erp-pos.service.js (cancelarItemVenda) atualiza sales.updated_at; em DB zerado a coluna não é migrada por erp-database.js
      try { erpDbModule.db.exec('ALTER TABLE sales ADD COLUMN updated_at TEXT'); } catch (_) {}
      erpPosService = require('../backend/modules/erp/erp-pos.service.js');
    });

    after(() => {
      try {
        if (erpDbModule?.db?.open) {
          erpDbModule.db.close();
        }
      } catch (_) {}
      for (const suffix of ['', '-wal', '-shm']) {
        const f = `${tempDbPath}${suffix}`;
        if (fs.existsSync(f)) {
          try { fs.unlinkSync(f); } catch (_) {}
        }
      }
    });

    it('cancelarItemVenda abate sale_payments sequencialmente, restaura estoque e marca CANCELADA no último item sem tocar no banco real', async () => {
      const db = erpDbModule.db;
      assert.ok(db.name.includes(os.tmpdir()), 'Banco de erp-pos.service deve apontar apenas para tmpdir');

      db.prepare(`
        INSERT INTO products (code, barcode, name, sale_price, stock_qty)
        VALUES ('101', '789101', 'PRODUTO A', 30.00, 10),
               ('102', '789102', 'PRODUTO B', 70.00, 5)
      `).run();

      const venda = erpPosService.registrarVenda({
        items: [
          { code: '101', quantity: 1, unit_price: 30.00 },
          { code: '102', quantity: 1, unit_price: 70.00 }
        ],
        payments: [
          { payment_method: 'DINHEIRO', amount: 40.00 },
          { payment_method: 'PIX', amount: 60.00 }
        ],
        user_name: 'Operador Teste'
      });

      const saleItems = db.prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id ASC').all(venda.sale_id);
      assert.strictEqual(saleItems.length, 2);

      // Estorno parcial do Item 1 (R$ 30,00) -> Dinheiro cai de 40 para 10, Pix continua 60
      const res1 = await erpPosService.cancelarItemVenda(venda.sale_id, saleItems[0].id, {
        user_name: 'Gerente',
        reason: 'Cliente desistiu do item 1'
      });

      assert.strictEqual(res1.success, true);
      assert.strictEqual(res1.valor_estornado, 30);
      assert.strictEqual(res1.venda_toda_cancelada, false);

      const saleAfter1 = db.prepare('SELECT status, total_value, returned_value FROM sales WHERE id = ?').get(venda.sale_id);
      assert.strictEqual(saleAfter1.status, 'CONCLUIDA');
      assert.strictEqual(saleAfter1.total_value, 70);
      assert.strictEqual(saleAfter1.returned_value, 30);

      const paysAfter1 = db.prepare('SELECT payment_method, amount FROM sale_payments WHERE sale_id = ? ORDER BY rowid ASC').all(venda.sale_id);
      assert.strictEqual(paysAfter1[0].amount, 10);
      assert.strictEqual(paysAfter1[1].amount, 60);

      const prod101 = db.prepare('SELECT stock_qty FROM products WHERE code = ?').get('101');
      assert.strictEqual(prod101.stock_qty, 10);

      // Estorno do Item 2 (R$ 70,00) -> zera ambos os pagamentos (10 + 60) e cancela a venda inteira
      const res2 = await erpPosService.cancelarItemVenda(venda.sale_id, saleItems[1].id, {
        user_name: 'Gerente',
        reason: 'Devolução total'
      });
      assert.strictEqual(res2.venda_toda_cancelada, true);

      const saleAfter2 = db.prepare('SELECT status, total_value, returned_value FROM sales WHERE id = ?').get(venda.sale_id);
      assert.strictEqual(saleAfter2.status, 'CANCELADA');
      assert.strictEqual(saleAfter2.total_value, 0);
      assert.strictEqual(saleAfter2.returned_value, 100);

      const paysAfter2 = db.prepare('SELECT amount FROM sale_payments WHERE sale_id = ?').all(venda.sale_id);
      assert.deepStrictEqual(paysAfter2.map((p) => p.amount), [0, 0]);
    });

    it('estornarItemVendaDigifarma atualiza CAB_VENDAS.VALOR_DEVOLUCAO, incrementa CAB_VENDAS_FPAGTOS.VALOR_CANCELADO e reflete no getLiveClosingData', async () => {
      const db = createInMemoryCashClosingDb();
      const now = new Date(2026, 10, 25, 15, 0, 0);
      const mock = createMockFirebird({
        produtos: [
          { PRODUTO_ID: 10, PROD_SALDO: 8 },
          { PRODUTO_ID: 20, PROD_SALDO: 5 }
        ],
        cabVendas: [
          { VENDA_NOTA_ID: 777, VENDA_DATA_HORA: '2026-11-25 14:00:00', CANCELADO: 'N', VALOR_DEVOLUCAO: 0 }
        ],
        itemVendas: [
          { ITEM_VENDA_ID: 1, VENDA_NOTA_ID: 777, PRODUTO_ID: 10, ITEMVEND_QUANT: 1, ITEMVEND_PRVENDA: 50, CANCELADO: 'N' },
          { ITEM_VENDA_ID: 2, VENDA_NOTA_ID: 777, PRODUTO_ID: 20, ITEMVEND_QUANT: 1, ITEMVEND_PRVENDA: 50, CANCELADO: 'N' }
        ],
        fpagtos: [
          { CAB_VENDAS_FPAGTO_ID: 1, ORDEM_ID: 1, VENDA_NOTA_ID: 777, TIPO_PAGAMENTO_ID: 1, BANDEIRA: null, VALOR: 30, VALOR_CANCELADO: 0 },
          { CAB_VENDAS_FPAGTO_ID: 2, ORDEM_ID: 2, VENDA_NOTA_ID: 777, TIPO_PAGAMENTO_ID: 8, BANDEIRA: 'PIX', VALOR: 70, VALOR_CANCELADO: 0 }
        ]
      });

      // Estorno parcial do Item 1 (R$ 50,00): deve cancelar os 30 do Dinheiro e 20 do Pix
      const estRes = await estornarItemVendaDigifarma(
        {
          digifarmaVendaId: 777,
          produtoId: 10,
          quantidade: 1,
          valorItem: 50,
          digifarmaItemId: 1
        },
        { queryDigifarmaFn: mock.queryDigifarmaFn, db }
      );

      assert.strictEqual(estRes.success, true);
      assert.strictEqual(estRes.venda_inteira_cancelada, false);
      assert.strictEqual(mock.state.cabVendas[0].VALOR_DEVOLUCAO, 50);
      assert.strictEqual(mock.state.fpagtos[0].VALOR_CANCELADO, 30);
      assert.strictEqual(mock.state.fpagtos[1].VALOR_CANCELADO, 20);
      assert.strictEqual(mock.state.produtos[0].PROD_SALDO, 9);

      // Conferência no motor ao vivo: apenas os R$ 50 líquidos em Pix devem aparecer!
      const liveAfter = await getLiveClosingData({ db, queryDigifarmaFn: mock.queryDigifarmaFn, now });
      assert.strictEqual(liveAfter.dinheiro, 0);
      assert.strictEqual(liveAfter.pix, 50);
      assert.strictEqual(liveAfter.totalSales, 50);

      // Estorno do último item -> marca CAB_VENDAS.CANCELADO = 'S'
      const estRes2 = await estornarItemVendaDigifarma(
        {
          digifarmaVendaId: 777,
          produtoId: 20,
          quantidade: 1,
          valorItem: 50,
          digifarmaItemId: 2
        },
        { queryDigifarmaFn: mock.queryDigifarmaFn, db }
      );
      assert.strictEqual(estRes2.venda_inteira_cancelada, true);
      assert.strictEqual(mock.state.cabVendas[0].CANCELADO, 'S');
      db.close();
    });
  });

  describe('4. Bug #9 — POST /api/cash-closings (Cofre >= 1000 sem ReferenceError + D+1 útil vs fim de semana)', () => {
    it('Acumula saldo do cofre (Entradas - Saídas >= 1000) criando tarefa automática sem ReferenceError e sem duplicar', async () => {
      const db = createInMemoryServerClosingsDb();
      db.prepare(`INSERT INTO users (id, name, role, accessKey) VALUES ('adm-1', 'Admin Bela', 'Administrador', '1234')`).run();
      // Saldo prévio no cofre: 850 Entrada - 200 Saída = 650
      db.prepare(`
        INSERT INTO safe_entries (id, date, description, type, value, userName)
        VALUES
          ('S-PREV-1', '2026-11-24T22:00:00Z', 'Depósito anterior', 'Entrada', 850, 'Caixa'),
          ('S-PREV-2', '2026-11-24T23:00:00Z', 'Sangria banco', 'Saída', 200, 'Admin')
      `).run();

      const handler = compileServerPostCashClosingsHandler(db);

      // 1º fechamento com safeDeposit = 300 -> saldo = 950 (< 1000): não cria tarefa
      const r1 = invokeExpressHandler(handler, {
        id: 'CLS-950',
        date: '2026-11-25',
        totalSales: 1000,
        initialCash: 200,
        receivedExtra: 0,
        totalDigital: 400,
        totalInDrawer: 600,
        difference: 0,
        safeDeposit: 300,
        expenses: 0,
        userName: 'Maria',
        credit: 200,
        credit_installments: 0,
        debit: 150,
        pix: 50,
        pixDirect: 0,
        totalCrediario: 0
      });
      assert.strictEqual(r1.statusCode, 201, JSON.stringify(r1.payload));
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c, 0);

      await new Promise((r) => setTimeout(r, 3));

      // 2º fechamento com safeDeposit = 100 -> saldo = 1050 (>= 1000): cria tarefa sem ReferenceError!
      const r2 = invokeExpressHandler(handler, {
        id: 'CLS-1050',
        date: '2026-11-26',
        totalSales: 900,
        initialCash: 300,
        receivedExtra: 0,
        totalDigital: 300,
        totalInDrawer: 500,
        difference: 0,
        safeDeposit: 100,
        expenses: 0,
        userName: 'Maria',
        credit: 150,
        credit_installments: 0,
        debit: 100,
        pix: 50,
        pixDirect: 0,
        totalCrediario: 0
      });
      assert.strictEqual(r2.statusCode, 201, JSON.stringify(r2.payload));
      const tasksAfter2 = db.prepare('SELECT * FROM tasks').all();
      assert.strictEqual(tasksAfter2.length, 1);
      assert.strictEqual(tasksAfter2[0].title, 'Realizar Depósito Bancário');
      assert.ok(tasksAfter2[0].description.includes('1050.00'));

      await new Promise((r) => setTimeout(r, 3));

      // 3º fechamento -> tarefa já existe em aberto, não duplica
      const r3 = invokeExpressHandler(handler, {
        id: 'CLS-1150',
        date: '2026-11-27',
        totalSales: 500,
        initialCash: 200,
        receivedExtra: 0,
        totalDigital: 100,
        totalInDrawer: 400,
        difference: 0,
        safeDeposit: 100,
        expenses: 0,
        userName: 'Maria',
        credit: 50,
        credit_installments: 0,
        debit: 50,
        pix: 0,
        pixDirect: 0,
        totalCrediario: 0
      });
      assert.strictEqual(r3.statusCode, 201, JSON.stringify(r3.payload));
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c, 1);
      db.close();
    });

    it('Gera card_machine_receivables com D+1 útil (Seg-Qui) e acúmulo de fim de semana (Sex/Sáb/Dom -> Segunda)', () => {
      const db = createInMemoryServerClosingsDb();
      const handler = compileServerPostCashClosingsHandler(db);

      const sampleGrid = {
        Visa: { m1_debit: 100, m1_credit: 200, m1_installments: 50, m2_debit: 25, m2_credit: 0, m2_installments: 0 },
        Master: { m1_debit: 0, m1_credit: 0, m1_installments: 0, m2_debit: 0, m2_credit: 80, m2_installments: 0 }
      };

      const datesAndExpected = [
        { saleDate: '2026-11-25', expected: '2026-11-26', weekend: 0 }, // Quarta -> Quinta (+1)
        { saleDate: '2026-11-27', expected: '2026-11-30', weekend: 1 }, // Sexta -> Segunda (+3)
        { saleDate: '2026-11-28', expected: '2026-11-30', weekend: 1 }, // Sábado -> Segunda (+2)
        { saleDate: '2026-11-29', expected: '2026-11-30', weekend: 1 }  // Domingo -> Segunda (+1)
      ];

      datesAndExpected.forEach((tc, idx) => {
        const closingId = `CLS-CMR-${idx}`;
        const res = invokeExpressHandler(handler, {
          id: closingId,
          date: tc.saleDate,
          totalSales: 500,
          initialCash: 100,
          receivedExtra: 0,
          totalDigital: 455,
          totalInDrawer: 145,
          difference: 0,
          safeDeposit: 0,
          expenses: 0,
          userName: 'Caixa',
          credit: 280,
          credit_installments: 50,
          debit: 125,
          pix: 0,
          pixDirect: 0,
          totalCrediario: 0,
          cardGrid: sampleGrid
        });
        assert.strictEqual(res.statusCode, 201);

        const cmrRows = db.prepare('SELECT * FROM card_machine_receivables WHERE closing_id = ?').all(closingId);
        assert.strictEqual(cmrRows.length, 5); // Visa M1 deb/cred/inst, Visa M2 deb, Master M2 cred
        for (const r of cmrRows) {
          assert.strictEqual(r.expected_payment_date, tc.expected, `Data ${tc.saleDate} deve cair em ${tc.expected}`);
          assert.strictEqual(r.is_weekend_accumulated, tc.weekend, `Flag weekend para ${tc.saleDate}`);
          assert.strictEqual(r.status, 'Pendente');
        }
      });

      // Verifica também lançamentos no extrato de conta corrente para o primeiro fechamento
      const txns = db.prepare('SELECT description, value FROM checking_account_transactions WHERE cashClosingId = ?').all('CLS-CMR-0');
      assert.strictEqual(txns.length, 3); // Crédito à vista, Crédito parcelado, Débito
      db.close();
    });
  });
});
