const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const createCajuReadonlyRouter = require('../caju-readonly-endpoints');

const VALID_TOKEN = 'caju_ro_diretor_token_1234567890abcd';
const FIXED_NOW = new Date('2026-12-15T18:30:00-03:00'); // 15/12/2026 18:30 BRT

function criarDbDiretorTeste() {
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
      credit_installments REAL,
      debit REAL,
      pix REAL,
      pixDirect REAL,
      totalCrediario REAL,
      crediarioList TEXT,
      creditReceipts TEXT
    );
    CREATE TABLE sales (
      id TEXT PRIMARY KEY,
      sale_date TEXT NOT NULL,
      sale_time TEXT NOT NULL,
      total_value REAL NOT NULL,
      discount_value REAL DEFAULT 0,
      returned_value REAL DEFAULT 0,
      is_delivery INTEGER DEFAULT 0,
      delivery_channel TEXT DEFAULT '',
      payment_method TEXT DEFAULT 'DINHEIRO',
      customer_id TEXT,
      customer_name TEXT,
      user_id TEXT DEFAULT 'u1',
      status TEXT DEFAULT 'CONCLUIDA',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      digifarma_venda_id INTEGER,
      digifarma_sync_status TEXT
    );
    CREATE TABLE sale_items (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL,
      product_code TEXT NOT NULL,
      product_name TEXT NOT NULL,
      quantity REAL NOT NULL,
      unit_price REAL NOT NULL,
      total_price REAL NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE sale_payments (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      amount REAL NOT NULL,
      change_amount REAL DEFAULT 0,
      card_brand TEXT
    );
    CREATE TABLE system_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE belafarma_cards (
      id TEXT PRIMARY KEY,
      digifarma_cliente_id INTEGER,
      customer_id TEXT,
      customer_name TEXT,
      cpf TEXT,
      phone TEXT,
      credit_limit REAL DEFAULT 500,
      due_day INTEGER DEFAULT 20,
      due_day_mode TEXT DEFAULT 'auto',
      closing_offset_days INTEGER DEFAULT 10,
      local_credit_balance REAL DEFAULT 0,
      interest_exempt INTEGER DEFAULT 0,
      is_blocked INTEGER DEFAULT 0,
      portal_token TEXT
    );
    CREATE TABLE digifarma_crediario_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cliente_id INTEGER,
      data_compra TEXT,
      data_vencimento TEXT,
      produto TEXT,
      quantidade REAL,
      preco_unitario REAL,
      valor REAL
    );
    CREATE TABLE crediario_local_purchases (
      id TEXT PRIMARY KEY,
      card_id TEXT,
      purchased_at TEXT,
      due_date TEXT,
      description TEXT,
      total_amount REAL,
      sync_status TEXT DEFAULT 'PENDING'
    );
    CREATE TABLE digifarma_crediario_pagamentos_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cliente_id INTEGER,
      contrec_id INTEGER,
      valor_pago REAL,
      data_pag TEXT
    );
    CREATE TABLE card_payments (
      id TEXT PRIMARY KEY,
      card_id TEXT,
      amount REAL,
      paid_at TEXT,
      payment_method TEXT,
      digifarma_contrec_id INTEGER
    );
    CREATE TABLE belaped_pedidos (
      id TEXT PRIMARY KEY,
      distribuidora TEXT,
      status TEXT,
      total REAL,
      qtd_itens INTEGER,
      qtd_unidades INTEGER,
      prazo_previsto TEXT,
      nf TEXT,
      observacoes TEXT,
      numero_pedido_portal TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE belaped_pedidos_itens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pedido_id TEXT,
      ean TEXT,
      descricao TEXT,
      qtd_pedida REAL,
      preco_cotado REAL,
      qtd_faturada REAL
    );
    CREATE TABLE orders (
      id TEXT PRIMARY KEY,
      orderDate TEXT,
      distributor TEXT,
      seller TEXT,
      totalValue REAL,
      arrivalForecast TEXT,
      status TEXT,
      invoiceNumber TEXT,
      paymentMethod TEXT,
      notes TEXT
    );
  `);

  // Fechamento salvo de ontem (14/12/2026)
  // totalSales = 1000.00 | credit = 200 | credit_installments = 50 | debit = 150 | pix = 100 | pixDirect = 80 => totalDigital = 580
  // totalCrediario = 120 => dinheiro = 1000 - 580 - 120 = 300
  // totalInDrawer = 445 | difference = -5 => esperadoGaveta = 450
  db.prepare(`
    INSERT INTO cash_closings (
      id, date, totalSales, initialCash, receivedExtra, totalDigital, totalInDrawer, difference,
      safeDeposit, expenses, userName, credit, credit_installments, debit, pix, pixDirect,
      totalCrediario, crediarioList, creditReceipts
    ) VALUES (
      'cc_1', '2026-12-14T21:15:00-03:00', 1000.00, 200.00, 20.00, 580.00, 445.00, -5.00,
      50.00, 20.00, 'Maria Operadora', 200.00, 50.00, 150.00, 100.00, 80.00,
      120.00, '[{"client":"Joao Confidencial","val":120}]', '[]'
    )
  `).run();

  // Fechamento salvo de anteontem (13/12/2026)
  db.prepare(`
    INSERT INTO cash_closings (
      id, date, totalSales, initialCash, receivedExtra, totalDigital, totalInDrawer, difference,
      safeDeposit, expenses, userName, credit, credit_installments, debit, pix, pixDirect,
      totalCrediario, crediarioList, creditReceipts
    ) VALUES (
      'cc_2', '2026-12-13T21:00:00-03:00', 500.00, 200.00, 0.00, 300.00, 402.00, 2.00,
      0.00, 0.00, 'Carlos Caixa', 100.00, 0.00, 100.00, 100.00, 0.00,
      0.00, '[]', '[]'
    )
  `).run();

  // Venda local Belinha PDV não sincronizada no dia 15/12/2026 (canal WHATSAPP, PIX_DIRETO)
  db.prepare(`
    INSERT INTO sales (id, sale_date, sale_time, total_value, discount_value, is_delivery, delivery_channel, payment_method, status, digifarma_sync_status)
    VALUES ('s_local_1', '2026-12-15', '14:15:00', 80.00, 5.00, 1, 'WHATSAPP', 'PIX_DIRETO', 'CONCLUIDA', 'PENDENTE')
  `).run();
  db.prepare(`
    INSERT INTO sale_items (id, sale_id, product_code, product_name, quantity, unit_price, total_price, unit_cost)
    VALUES ('si_1', 's_local_1', '7890001', 'SHAMPOO DOVE 400ML', 2, 40.00, 80.00, 24.00)
  `).run();
  db.prepare(`
    INSERT INTO sale_payments (id, sale_id, payment_method, amount, change_amount)
    VALUES ('sp_1', 's_local_1', 'PIX_DIRETO', 80.00, 0)
  `).run();

  // Crediário (com nomes/CPFs que NÃO podem vazar na API!)
  db.prepare(`
    INSERT INTO belafarma_cards (id, digifarma_cliente_id, customer_name, cpf, phone, credit_limit)
    VALUES
      ('card_1', 101, 'Fulano Secreto Silva', '12345678901', '32999990001', 1000),
      ('card_2', 102, 'Beltrana Privada Souza', '98765432100', '32999990002', 1000)
  `).run();

  // Card 1: 1 item vencido há 15 dias (R$ 100) + 1 item vencido há 45 dias (R$ 200)
  // Card 2: 1 item vencido há 75 dias (R$ 300) + 1 item em dia comprado há 5 dias (R$ 400)
  db.prepare(`
    INSERT INTO digifarma_crediario_cache (cliente_id, data_compra, data_vencimento, produto, quantidade, preco_unitario, valor)
    VALUES
      (101, '2026-11-01', '2026-11-30', 'LOSARTANA', 1, 100.00, 100.00),
      (101, '2026-10-01', '2026-10-31', 'DIPIRONA', 1, 200.00, 200.00),
      (102, '2026-09-01', '2026-10-01', 'AMOXICILINA', 1, 300.00, 300.00),
      (102, '2026-12-10', '2027-01-10', 'VITAMINA C', 1, 400.00, 400.00)
  `).run();

  // Pagamento nos últimos 30 dias (Digifarma contrec_id=500 + local duplicado com mesmo contrec_id + local extra sem contrec_id)
  db.prepare(`
    INSERT INTO digifarma_crediario_pagamentos_cache (cliente_id, contrec_id, valor_pago, data_pag)
    VALUES (101, 500, 150.00, '2026-12-05')
  `).run();
  db.prepare(`
    INSERT INTO card_payments (id, card_id, amount, paid_at, payment_method, digifarma_contrec_id)
    VALUES
      ('cp_dup', 'card_1', 150.00, '2026-12-05 10:00:00', 'PIX_DIRETO', 500),
      ('cp_extra', 'card_2', 50.00, '2026-12-12 11:00:00', 'DINHEIRO', NULL)
  `).run();

  return db;
}

function criarMockDigifarmaDiretor(capturedQueries = []) {
  return async (sql, params = []) => {
    capturedQueries.push({ sql, params });
    const s = String(sql).toUpperCase();

    if (s.includes('FROM CAB_NOTAS')) {
      return [
        { CAB_NOTA_ID: 901, DATA_EMISSAO: '2026-12-14', NOTA_FISCAL: '12345', VALOR_TOTAL: 842.5, FORNECEDOR: 'DISTRIMED' }
      ];
    }

    if (s.includes('FROM CAB_VENDAS_FPAGTOS')) {
      return [
        { VENDA_NOTA_ID: 10, VALOR_DEVOLUCAO: 0, TIPO_PAGAMENTO_ID: 1, BANDEIRA: '', VALOR: 120.00, VALOR_CANCELADO: 0 },
        { VENDA_NOTA_ID: 11, VALOR_DEVOLUCAO: 0, TIPO_PAGAMENTO_ID: 8, BANDEIRA: 'PIX DIRETO', VALOR: 50.00, VALOR_CANCELADO: 0 }
      ];
    }

    if (s.includes('FROM ITEM_VENDAS') && s.includes('SUM(IV.ITEMVEND_QUANT)')) {
      return [{ QTD_ITENS: 5 }];
    }

    if (s.includes('FROM ITEM_VENDAS') && s.includes('MAX(V.VENDA_DATA_HORA)')) {
      return [
        { PRODUTO_ID: 1, ULT_VENDA: '2026-12-10' }, // ativo (<60d)
        { PRODUTO_ID: 2, ULT_VENDA: '2026-10-01' }, // parado >60d (75d)
        { PRODUTO_ID: 3, ULT_VENDA: '2026-09-01' }  // parado >90d (105d)
        // PRODUTO_ID 4 sem venda em 180d -> parado >180d
      ];
    }

    if (s.includes('FROM ITEM_VENDAS')) {
      return [
        { PRODUTO_ID: 1, PRODUTO: 'LOSARTANA 50MG', APRESENTACAO: 'GENERICO EMS C/30', QTD: 3, PRVENDA: 40.00, TOTAL_ITEM: 120.00, PROD_CMV: 15.00, VALOR_ULT_COMPRA: 15.00, PROD_PRCOMPRA: 16.00 },
        { PRODUTO_ID: 2, PRODUTO: 'DORFLEX', APRESENTACAO: 'C/36 COMP', QTD: 2, PRVENDA: 25.00, TOTAL_ITEM: 50.00, PROD_CMV: 12.50, VALOR_ULT_COMPRA: 12.50, PROD_PRCOMPRA: 13.00 }
      ];
    }

    if (s.includes('FROM CAB_VENDAS')) {
      return [
        { VENDA_NOTA_ID: 10, VENDA_DATA_HORA: '2026-12-15 09:30:00', VENDA_TOTAL: 120.00, DESCONTO_SUBTOTAL: 10.00, VALOR_DEVOLUCAO: 0, CANCELADO: 'N' },
        { VENDA_NOTA_ID: 11, VENDA_DATA_HORA: '2026-12-15 14:10:00', VENDA_TOTAL: 50.00, DESCONTO_SUBTOTAL: 0.00, VALOR_DEVOLUCAO: 0, CANCELADO: 'N' }
      ];
    }

    if (s.includes('FROM PRODUTOS')) {
      return [
        { PRODUTO_ID: 1, COD_BARRAS: '7891', PRODUTO: 'PROD A', PROD_SALDO: 10, PROD_CMV: 10.00, VALOR_ULT_COMPRA: 10.00, PROD_PRCOMPRA: 10.00, PROD_PRVENDA: 20.00 },
        { PRODUTO_ID: 2, COD_BARRAS: '7892', PRODUTO: 'PROD B', PROD_SALDO: 5, PROD_CMV: 20.00, VALOR_ULT_COMPRA: 20.00, PROD_PRCOMPRA: 20.00, PROD_PRVENDA: 35.00 },
        { PRODUTO_ID: 3, COD_BARRAS: '7893', PRODUTO: 'PROD C', PROD_SALDO: 4, PROD_CMV: 25.00, VALOR_ULT_COMPRA: 25.00, PROD_PRCOMPRA: 25.00, PROD_PRVENDA: 50.00 },
        { PRODUTO_ID: 4, COD_BARRAS: '7894', PRODUTO: 'PROD D', PROD_SALDO: 2, PROD_CMV: 50.00, VALOR_ULT_COMPRA: 50.00, PROD_PRCOMPRA: 50.00, PROD_PRVENDA: 90.00 },
        { PRODUTO_ID: 5, COD_BARRAS: '7895', PRODUTO: 'PROD E', PROD_SALDO: -3, PROD_CMV: 10.00, VALOR_ULT_COMPRA: 10.00, PROD_PRCOMPRA: 10.00, PROD_PRVENDA: 20.00 }
      ];
    }

    return [];
  };
}

function subirServidor(router) {
  return new Promise((resolve) => {
    const app = express();
    app.use('/api/caju', router);
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function reqJson(baseUrl, path, { method = 'GET', headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, { method, headers });
  const body = await res.json();
  return { status: res.status, body };
}

test('Issue #48 — Auth (401 sem token, 405 POST) e validacao 400 para datas/dias invalidos', async () => {
  const db = criarDbDiretorTeste();
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: criarMockDigifarmaDiretor(),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const semToken = await reqJson(baseUrl, '/api/caju/fechamento');
    assert.equal(semToken.status, 401);

    const postBlocked = await reqJson(baseUrl, '/api/caju/fechamento', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(postBlocked.status, 405);

    const dataInvalida = await reqJson(baseUrl, '/api/caju/fechamento?data=2026-02-30', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(dataInvalida.status, 400);

    const diasInvalido = await reqJson(baseUrl, '/api/caju/fechamentos?dias=0', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(diasInvalido.status, 400);

    const periodoInvertido = await reqJson(baseUrl, '/api/caju/vendas-resumo?dataInicio=2026-12-15&dataFim=2026-12-10', {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` }
    });
    assert.equal(periodoInvertido.status, 400);
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #48 — GET /api/caju/fechamento (salvo de ontem) confere com Belinha, soma recebidoPorForma e nao vaza PII', async () => {
  const db = criarDbDiretorTeste();
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: criarMockDigifarmaDiretor(),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    // Sem ?data -> padrão é ontem (2026-12-14)
    const { status, body } = await reqJson(baseUrl, '/api/caju/fechamento', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(status, 200);
    assert.equal(body.sucesso, true);
    assert.ok(body.geradoEm);
    assert.ok(body.fonte);

    const f = body.fechamento;
    assert.equal(f.data, '2026-12-14');
    assert.equal(f.status, 'fechado');
    assert.equal(f.abertura, 200);
    assert.equal(f.vendasBrutas, 1000);
    assert.equal(f.esperadoGaveta, 450);
    assert.equal(f.contadoGaveta, 445);
    assert.equal(f.diferenca, -5);
    assert.equal(f.sangrias, 50);
    assert.equal(f.suprimentos, 20);
    assert.equal(f.recebidoPorForma.dinheiro, 300);
    assert.equal(f.recebidoPorForma.pix, 100);
    assert.equal(f.recebidoPorForma.pixDireto, 80);
    assert.equal(f.recebidoPorForma.cartaoCredito, 250);
    assert.equal(f.recebidoPorForma.cartaoDebito, 150);
    assert.equal(f.recebidoPorForma.crediario, 120);
    assert.equal(f.recebidoPorForma.convenio, null);

    // Critério de aceite: soma de recebidoPorForma fecha com totalRecebido (± R$ 0,01)
    const soma = Object.values(f.recebidoPorForma).reduce((acc, v) => acc + (typeof v === 'number' ? v : 0), 0);
    assert.ok(Math.abs(soma - f.totalRecebido) <= 0.01);
    assert.ok(Math.abs(soma - f.vendasBrutas) <= 0.01);

    // Zero vazamento de nome de operador ou cliente
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes('Maria Operadora'));
    assert.ok(!serialized.includes('Joao Confidencial'));
    assert.ok(f.operadorId && f.operadorId.startsWith('op_'));
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #48 — GET /api/caju/fechamentos?dias=7 retorna mais recente primeiro (hoje aberto + dias fechados)', async () => {
  const db = criarDbDiretorTeste();
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: criarMockDigifarmaDiretor(),
    getLiveClosingData: async () => ({
      totalSales: 250,
      dinheiro: 120,
      credit: 0,
      debit: 0,
      pix: 0,
      pixDirect: 130,
      crediario: 0,
      outros: 0,
      qtdVendas: 3,
      fundoCaixa: 200,
      crediarioReceipts: { cash: 0 },
      digifarmaOffline: false
    }),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const { status, body } = await reqJson(baseUrl, '/api/caju/fechamentos?dias=7', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(status, 200);
    assert.equal(body.fechamentos.length, 3);
    assert.equal(body.fechamentos[0].data, '2026-12-15');
    assert.equal(body.fechamentos[0].status, 'aberto');
    assert.equal(body.fechamentos[0].contadoGaveta, null);
    assert.equal(body.fechamentos[0].diferenca, null);
    assert.equal(body.fechamentos[0].recebidoPorForma.pixDireto, 130);
    assert.equal(body.fechamentos[1].data, '2026-12-14');
    assert.equal(body.fechamentos[1].status, 'fechado');
    assert.equal(body.fechamentos[2].data, '2026-12-13');
    assert.equal(body.fechamentos[2].status, 'fechado');
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #48 — GET /api/caju/vendas-resumo consolida Digifarma + Belinha local com margemFonte e canais', async () => {
  const db = criarDbDiretorTeste();
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: criarMockDigifarmaDiretor(),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const { status, body } = await reqJson(baseUrl, '/api/caju/vendas-resumo?dataInicio=2026-12-15&dataFim=2026-12-15', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(status, 200);
    assert.equal(body.sucesso, true);
    assert.ok(body.geradoEm);
    assert.equal(body.faturamento, 250); // 120 + 50 (Digifarma) + 80 (Belinha local)
    assert.equal(body.qtdAtendimentos, 3);
    assert.equal(body.qtdItens, 7); // 3 + 2 + 2
    assert.equal(body.ticketMedio, 83.33);
    assert.equal(body.pa, 2.33);
    assert.equal(body.descontoTotal, 15);
    assert.ok(body.margemBrutaEstimada > 0);
    assert.ok(body.margemFonte.includes('digifarma'));
    assert.equal(body.porCanal.balcao, 170);
    assert.equal(body.porCanal.whatsapp, 80);
    assert.equal(body.porFormaPagamento.dinheiro, 120);
    assert.equal(body.porFormaPagamento.pixDireto, 130);
    assert.equal(body.porGrupo.genericoSimilar, 120);
    assert.equal(body.porGrupo.mip, 50);
    assert.equal(body.porGrupo.perfumariaHpc, 80);
    assert.equal(body.topProdutos[0].nome, 'LOSARTANA 50MG GENERICO EMS C/30');
    assert.ok(body.vendasPorHora.some(h => h.hora === 9 && h.faturamento === 120));
    assert.ok(body.vendasPorHora.some(h => h.hora === 14 && h.faturamento === 130));
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #48 — GET /api/caju/crediario-resumo retorna agregados exatos sem PII e sem escrita', async () => {
  const db = criarDbDiretorTeste();
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: criarMockDigifarmaDiretor(),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const { status, body } = await reqJson(baseUrl, '/api/caju/crediario-resumo', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(status, 200);
    assert.equal(body.saldoAberto, 1000);
    assert.equal(body.vencidoAte30d, 100);
    assert.equal(body.vencido31a60d, 200);
    assert.equal(body.vencidoAcima60d, 300);
    assert.equal(body.qtdClientesComSaldo, 2);
    assert.equal(body.qtdClientesVencidos, 2);
    assert.equal(body.recebidoUltimos30d, 200); // 150 (df, deduplicado de cp_dup) + 50 (cp_extra)
    assert.equal(body.novosUltimos30d, 400);
    assert.equal(body.inadimplenciaPct, 60);

    // Zero PII
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes('Fulano'));
    assert.ok(!serialized.includes('Beltrana'));
    assert.ok(!serialized.includes('12345678901'));
    assert.ok(!serialized.includes('98765432100'));

    // Zero escrita: portal_token deve continuar NULL nos cards
    const tokens = db.prepare('SELECT portal_token FROM belafarma_cards').all();
    assert.ok(tokens.every(t => t.portal_token === null));
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #48 — GET /api/caju/estoque-resumo calcula parados 60/90/180d e retorna null para vencimentos sem controle', async () => {
  const db = criarDbDiretorTeste();
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: criarMockDigifarmaDiretor(),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const { status, body } = await reqJson(baseUrl, '/api/caju/estoque-resumo', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(status, 200);
    assert.equal(body.valorEstoqueCusto, 400); // 10*10 + 5*20 + 4*25 + 2*50
    assert.equal(body.valorEstoqueVenda, 755); // 10*20 + 5*35 + 4*50 + 2*90
    assert.equal(body.qtdNegativos, 1);
    assert.deepEqual(body.parados180d, { qtd: 1, valorCusto: 100 });
    assert.deepEqual(body.parados90d, { qtd: 2, valorCusto: 200 });
    assert.deepEqual(body.parados60d, { qtd: 3, valorCusto: 300 });
    assert.equal(body.vencendo30d, null);
    assert.equal(body.vencendo60d, null);
    assert.equal(body.vencendo90d, null);
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #48 — GET /api/caju/pedidos-recentes usa CAST(? AS DATE) no Firebird (corrige erro add_datetime)', async () => {
  const db = criarDbDiretorTeste();
  const captured = [];
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: criarMockDigifarmaDiretor(captured),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const { status, body } = await reqJson(baseUrl, '/api/caju/pedidos-recentes?dias=14', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(status, 200);
    assert.ok(body.geradoEm);
    assert.ok(body.fonte);
    assert.ok(Array.isArray(body.nfsDigifarma));
    assert.equal(body.nfsDigifarma.length, 1);
    assert.equal(body.nfsDigifarma[0].notaFiscal, '12345');

    const nfQuery = captured.find(q => String(q.sql).includes('CAB_NOTAS'));
    assert.ok(nfQuery);
    assert.ok(!nfQuery.sql.includes('CURRENT_DATE - ?'), 'Nao pode usar CURRENT_DATE - ? no Firebird');
    assert.ok(nfQuery.sql.includes('CAST(? AS DATE)'), 'Deve usar CAST(? AS DATE)');
    assert.match(String(nfQuery.params[0]), /^\d{4}-\d{2}-\d{2}$/);
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #60 — Queries Firebird reais em caju-diretor (sem FORMAS_PAGAMENTO/VALOR_TOTAL/VALOR_DESCONTO) e paridade com fechamento', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../services/caju-diretor.service.js'), 'utf8');
  assert.ok(!src.includes('FORMAS_PAGAMENTO'), 'Nao pode referenciar tabela inexistente FORMAS_PAGAMENTO');
  assert.ok(!src.includes('VALOR_TOTAL'), 'Nao pode referenciar coluna inexistente VALOR_TOTAL em CAB_VENDAS');
  assert.ok(!src.includes('VALOR_DESCONTO'), 'Nao pode referenciar coluna inexistente VALOR_DESCONTO em CAB_VENDAS');
  assert.ok(!src.includes('ITEMVEND_TOTAL'), 'Nao pode referenciar coluna inexistente ITEMVEND_TOTAL em ITEM_VENDAS');
  assert.ok(src.includes('CAB_VENDAS_FPAGTOS'));
  assert.ok(src.includes('VENDA_TOTAL'));
  assert.ok(src.includes('DESCONTO_SUBTOTAL'));

  const db = criarDbDiretorTeste();
  const captured = [];
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: criarMockDigifarmaDiretor(captured),
    getLiveClosingData: async () => ({
      totalSales: 250,
      dinheiro: 120,
      credit: 0,
      debit: 0,
      pix: 0,
      pixDirect: 130,
      crediario: 0,
      outros: 0,
      qtdVendas: 3,
      fundoCaixa: 200,
      crediarioReceipts: { cash: 0 },
      digifarmaOffline: false
    }),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const vendas = await reqJson(baseUrl, '/api/caju/vendas-resumo?dataInicio=2026-12-15&dataFim=2026-12-15', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    const fech = await reqJson(baseUrl, '/api/caju/fechamento?data=2026-12-15', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(vendas.status, 200);
    assert.equal(fech.status, 200);
    assert.equal(vendas.body.faturamento, fech.body.fechamento.vendasBrutas);
    assert.equal(vendas.body.qtdAtendimentos, fech.body.fechamento.qtdAtendimentos);
    assert.equal(vendas.body.qtdItens, fech.body.fechamento.qtdItens);
    assert.deepEqual(vendas.body.porFormaPagamento, fech.body.fechamento.recebidoPorForma);

    const cabQuery = captured.find(q => q.sql.includes('FROM CAB_VENDAS v'));
    assert.ok(cabQuery.params[0].endsWith('03:00:00'), 'Janela comercial deve iniciar às 03:00:00');
    assert.ok(cabQuery.params[1].endsWith('03:00:00'), 'Janela comercial deve terminar às 03:00:00');
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #60 — estoque-resumo prioriza PROD_CMV sobre VALOR_ULT_COMPRA distorcido e reporta alertasCadastro', async () => {
  const db = criarDbDiretorTeste();
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    queryDigifarma: async (sql) => {
      if (String(sql).toUpperCase().includes('FROM PRODUTOS')) {
        return [
          // Epocler distorcido: VALOR_ULT_COMPRA = 284.48 (display), mas PROD_CMV = 3.50 real
          { PRODUTO_ID: 1, COD_BARRAS: '7890001', PRODUTO: 'EPOCLER ABACAXI', PROD_SALDO: 10, PROD_CMV: 3.5, PROD_PRCOMPRA: 284.48, VALOR_ULT_COMPRA: 284.48, PROD_PRVENDA: 6.0 },
          // Item realmente distorcido em todos os custos
          { PRODUTO_ID: 2, COD_BARRAS: '7890002', PRODUTO: 'ITEM DISPLAY ERRADO', PROD_SALDO: 2, PROD_CMV: 0, PROD_PRCOMPRA: 0, VALOR_ULT_COMPRA: 100.0, PROD_PRVENDA: 10.0 }
        ];
      }
      return [];
    },
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const { status, body } = await reqJson(baseUrl, '/api/caju/estoque-resumo', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(status, 200);
    // Epocler usa CMV 3.50*10=35, ITEM DISPLAY ERRADO usa 100*2=200 -> total 235 (não 3044.80)
    assert.equal(body.valorEstoqueCusto, 235);
    assert.equal(body.valorEstoqueVenda, 80); // 6*10 + 10*2
    assert.equal(body.alertasCadastro.qtdCustoMaiorQueVenda, 1);
    assert.equal(body.alertasCadastro.excessoCustoEstimado, 180); // (100 - 10) * 2
    assert.equal(body.alertasCadastro.amostraTopDistortions[0].nome, 'ITEM DISPLAY ERRADO');
    assert.equal(body.alertasCadastro.amostraTopDistortions[0].origemCusto, 'VALOR_ULT_COMPRA');
  } finally {
    server.close();
    db.close();
  }
});
