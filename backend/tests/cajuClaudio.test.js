const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const createCajuReadonlyRouter = require('../caju-readonly-endpoints');
const { createCajuClaudioService } = require('../services/caju-claudio.service');

const VALID_TOKEN = 'caju_claudio_test_token_1234567890abcd';
const FIXED_NOW = new Date('2026-12-16T10:30:00-03:00');

function criarDbClaudioTeste() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY,
      code TEXT,
      barcode TEXT,
      name TEXT NOT NULL,
      sale_price REAL DEFAULT 0,
      promotional_price REAL DEFAULT 0,
      stock_quantity REAL DEFAULT 0,
      category TEXT DEFAULT ''
    );
    CREATE TABLE shortages (
      id TEXT PRIMARY KEY,
      productName TEXT NOT NULL,
      type TEXT NOT NULL,
      clientInquiry INTEGER DEFAULT 1,
      notes TEXT,
      createdAt TEXT NOT NULL,
      userName TEXT,
      purchased INTEGER DEFAULT 0,
      ordered INTEGER DEFAULT 0
    );
  `);

  db.prepare(`
    INSERT INTO products (id, code, barcode, name, sale_price, promotional_price, stock_quantity, category)
    VALUES
      ('p1', '1001', '7891234567890', 'COMPLEXO B 60 COMPRIMIDOS', 14.99, 0, 12, 'VITAMINAS'),
      ('p2', '1002', '7899999888877', 'DIPIRONA 1G C/10', 12.50, 10.90, 1, 'MEDICAMENTOS')
  `).run();

  return db;
}

function subirAppTeste(db) {
  return new Promise((resolve) => {
    const claudioService = createCajuClaudioService(db, { now: () => FIXED_NOW });
    const app = express();
    app.use(express.json());
    app.use('/api/caju', createCajuReadonlyRouter(db, {
      getToken: () => VALID_TOKEN,
      claudioService,
      now: () => FIXED_NOW
    }));

    // Rotas internas do PDV para testar ciclo completo
    app.get('/api/erp/pedidos-atendimento', (req, res) => {
      res.json({ success: true, ...claudioService.listarPedidosAtendimento({ status: req.query.status || 'ativos' }) });
    });
    app.patch('/api/erp/pedidos-atendimento/:id/status', (req, res) => {
      try {
        const pedido = claudioService.atualizarStatusPedido(req.params.id, req.body || {});
        res.json({ success: true, pedido });
      } catch (err) {
        res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    });
    app.get('/api/erp/claudio-chamados', (req, res) => {
      res.json({ success: true, ...claudioService.listarChamadosHumanos({ status: req.query.status || 'abertos' }) });
    });
    app.patch('/api/erp/claudio-chamados/:id/status', (req, res) => {
      try {
        const chamado = claudioService.atualizarStatusChamadoHumano(req.params.id, req.body || {});
        res.json({ success: true, chamado });
      } catch (err) {
        res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    });

    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function reqJson(baseUrl, path, { method = 'GET', headers = {}, body } = {}) {
  const opts = {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    }
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`${baseUrl}${path}`, opts);
  const json = await res.json();
  return { status: res.status, body: json };
}

test('Issue #50 & #52 — Auth 401 e bloqueio 405 em rotas GET e metodos nao permitidos', async () => {
  const db = criarDbClaudioTeste();
  const { server, baseUrl } = await subirAppTeste(db);
  try {
    const semTokenFalta = await reqJson(baseUrl, '/api/caju/faltas-registrar', {
      method: 'POST',
      body: { nome: 'Colírio Maxidex', origem: 'claudio' }
    });
    assert.equal(semTokenFalta.status, 401);

    const semTokenPedido = await reqJson(baseUrl, '/api/caju/pedidos', {
      method: 'POST',
      body: { pedidoExternoId: 'ext-1' }
    });
    assert.equal(semTokenPedido.status, 401);

    // POST em rota somente leitura continua 405!
    const postHealth = await reqJson(baseUrl, '/api/caju/health', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {}
    });
    assert.equal(postHealth.status, 405);

    // DELETE mesmo em /pedidos continua 405!
    const delPedidos = await reqJson(baseUrl, '/api/caju/pedidos', {
      method: 'DELETE',
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(delPedidos.status, 405);

    // GET /health continua 200 e lista as 2 rotas POST escopadas
    const health = await reqJson(baseUrl, '/api/caju/health', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(health.status, 200);
    assert.ok(health.body.endpoints.includes('POST /api/caju/faltas-registrar'));
    assert.ok(health.body.endpoints.includes('POST /api/caju/pedidos'));
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #50 — POST /api/caju/faltas-registrar (cadastrado, nao cadastrado e dedupe mesmo dia somando demanda)', async () => {
  const db = criarDbClaudioTeste();
  const { server, baseUrl } = await subirAppTeste(db);
  try {
    // 1) Produto não cadastrado: "Colírio Maxidex"
    const r1 = await reqJson(baseUrl, '/api/caju/faltas-registrar', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        nome: 'Colírio Maxidex',
        quantidade: 1,
        clienteNome: 'Maria',
        clienteTelefoneFinal: '4321',
        origem: 'claudio',
        preco: 999 // deve ser ignorado
      }
    });
    assert.equal(r1.status, 201);
    assert.equal(r1.body.sucesso, true);
    assert.equal(r1.body.deduplicado, false);
    assert.equal(r1.body.cadastrado, false);
    assert.equal(r1.body.demandaTotal, 1);

    // 2) Dedupe no mesmo dia (sem acento/caixa diferente) soma demanda em vez de duplicar
    const r2 = await reqJson(baseUrl, '/api/caju/faltas-registrar', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        nome: 'colirio maxidex',
        quantidade: 2,
        clienteTelefoneFinal: '9876',
        origem: 'claudio'
      }
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.deduplicado, true);
    assert.equal(r2.body.faltaId, r1.body.faltaId);
    assert.equal(r2.body.demandaTotal, 3);

    const rowsMaxidex = db.prepare("SELECT * FROM shortages WHERE productName LIKE '%MAXIDEX%'").all();
    assert.equal(rowsMaxidex.length, 1);
    assert.equal(rowsMaxidex[0].clientInquiry, 3);
    assert.ok(rowsMaxidex[0].notes.includes('[NÃO CADASTRADO]'));

    // 3) Produto cadastrado por EAN
    const r3 = await reqJson(baseUrl, '/api/caju/faltas-registrar', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        nome: 'Dipirona 1g',
        ean: '7899999888877',
        quantidade: 1,
        origem: 'claudio'
      }
    });
    assert.equal(r3.status, 201);
    assert.equal(r3.body.cadastrado, true);
    assert.equal(r3.body.deduplicado, false);
    assert.equal(r3.body.produtoNome, 'DIPIRONA 1G C/10');
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #52 — POST /api/caju/pedidos (valido, idempotencia, divergencias, aceitar, avancar e cancelar com motivo)', async () => {
  const db = criarDbClaudioTeste();
  const { server, baseUrl } = await subirAppTeste(db);
  try {
    // 1) Pedido válido (Complexo B 60cp, R$ 14,99, entrega, Pix)
    const p1 = await reqJson(baseUrl, '/api/caju/pedidos', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        pedidoExternoId: 'claudio-wa-001',
        cliente: { nome: 'Joao Cliente', telefone: '32988887777' },
        itens: [{ ean: '7891234567890', nome: 'Complexo B 60 comprimidos', quantidade: 1, precoUnitario: 14.99 }],
        entrega: { tipo: 'entrega', endereco: 'Rua A, 123', bairro: 'Centro', referencia: 'Portao verde' },
        pagamento: { forma: 'pix' },
        total: 0.01, // total falso deve ser ignorado
        origem: 'claudio'
      }
    });
    assert.equal(p1.status, 201);
    assert.equal(p1.body.duplicado, false);
    assert.equal(p1.body.status, 'novo');
    assert.equal(p1.body.totalCalculado, 14.99);
    assert.equal(p1.body.temDivergencia, false);

    // Estoque NÃO foi baixado na chegada!
    const stockAfter = db.prepare("SELECT stock_quantity FROM products WHERE barcode = '7891234567890'").get();
    assert.equal(stockAfter.stock_quantity, 12);

    // 2) Reenvio com mesmo pedidoExternoId -> idempotente, não duplica
    const p1Dup = await reqJson(baseUrl, '/api/caju/pedidos', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        pedidoExternoId: 'claudio-wa-001',
        cliente: { nome: 'Joao Cliente' },
        itens: [{ ean: '7891234567890', nome: 'Complexo B 60 comprimidos', quantidade: 1, precoUnitario: 14.99 }],
        entrega: { tipo: 'entrega' },
        pagamento: { forma: 'pix' },
        origem: 'claudio'
      }
    });
    assert.equal(p1Dup.status, 200);
    assert.equal(p1Dup.body.duplicado, true);
    assert.equal(p1Dup.body.pedidoId, p1.body.pedidoId);

    // 3) Pedido com preço divergente + estoque insuficiente -> grava com alertas visíveis
    const p2 = await reqJson(baseUrl, '/api/caju/pedidos', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        pedidoExternoId: 'claudio-wa-002',
        cliente: { nome: 'Ana Teste' },
        itens: [{ ean: '7899999888877', nome: 'Dipirona 1g', quantidade: 3, precoUnitario: 8.00 }],
        entrega: { tipo: 'retirada' },
        pagamento: { forma: 'dinheiro', trocoPara: 50 },
        origem: 'claudio'
      }
    });
    assert.equal(p2.status, 201);
    assert.equal(p2.body.temDivergencia, true);
    assert.equal(p2.body.totalCalculado, 24.00);
    assert.ok(p2.body.alertas.some(a => a.tipo === 'precoDivergente'));
    assert.ok(p2.body.alertas.some(a => a.tipo === 'semEstoque'));

    // Banner no PDV deve acusar 2 pedidos novos
    const fila1 = await reqJson(baseUrl, '/api/erp/pedidos-atendimento?status=ativos');
    assert.equal(fila1.body.novosCount, 2);

    // 4) Aceitar p1 -> novosCount cai para 1 e histórico registra operador
    const aceitar = await reqJson(baseUrl, `/api/erp/pedidos-atendimento/${p1.body.pedidoId}/status`, {
      method: 'PATCH',
      body: { status: 'aceito', operador: 'Edevaldo' }
    });
    assert.equal(aceitar.status, 200);
    assert.equal(aceitar.body.pedido.status, 'aceito');
    assert.equal(aceitar.body.pedido.historico.length, 2);
    assert.equal(aceitar.body.pedido.historico[1].operador, 'Edevaldo');

    // 5) Cancelar p2 sem motivo -> 400; com motivo -> 200 e novosCount = 0 (banner apaga)
    const cancelSemMotivo = await reqJson(baseUrl, `/api/erp/pedidos-atendimento/${p2.body.pedidoId}/status`, {
      method: 'PATCH',
      body: { status: 'cancelado', operador: 'Edevaldo', motivo: '' }
    });
    assert.equal(cancelSemMotivo.status, 400);

    const cancelOk = await reqJson(baseUrl, `/api/erp/pedidos-atendimento/${p2.body.pedidoId}/status`, {
      method: 'PATCH',
      body: { status: 'cancelado', operador: 'Edevaldo', motivo: 'Sem estoque suficiente' }
    });
    assert.equal(cancelOk.status, 200);
    assert.equal(cancelOk.body.pedido.status, 'cancelado');
    assert.equal(cancelOk.body.pedido.cancelReason, 'Sem estoque suficiente');

    const filaFinal = await reqJson(baseUrl, '/api/erp/pedidos-atendimento?status=ativos');
    assert.equal(filaFinal.body.novosCount, 0);
    assert.equal(filaFinal.body.ativosCount, 1);
  } finally {
    server.close();
    db.close();
  }
});

test('Chamado humano — POST /api/caju/atendimento/chamar-humano acende banner e operador assume/resolve', async () => {
  const db = criarDbClaudioTeste();
  const { server, baseUrl } = await subirAppTeste(db);
  try {
    const ch1 = await reqJson(baseUrl, '/api/caju/atendimento/chamar-humano', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        chamadoExternoId: 'ch-foto-gelatina-1',
        replyJid: '998877@lid',
        clienteNome: 'Cliente Gelatina',
        motivo: 'foto_produto',
        resumo: 'Cliente pediu foto das gelatinas capilares',
        ultimaMensagem: 'tem foto delas?',
        prioridade: 'alta'
      }
    });
    assert.equal(ch1.status, 201);
    assert.equal(ch1.body.duplicado, false);
    assert.equal(ch1.body.status, 'aberto');

    // Idempotência
    const chDup = await reqJson(baseUrl, '/api/caju/atendimento/chamar-humano', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        chamadoExternoId: 'ch-foto-gelatina-1',
        resumo: 'Cliente pediu foto das gelatinas capilares'
      }
    });
    assert.equal(chDup.status, 200);
    assert.equal(chDup.body.duplicado, true);

    const list1 = await reqJson(baseUrl, '/api/erp/claudio-chamados?status=abertos');
    assert.equal(list1.body.abertosCount, 1);

    const assumir = await reqJson(baseUrl, `/api/erp/claudio-chamados/${ch1.body.chamadoId}/status`, {
      method: 'PATCH',
      body: { status: 'em_atendimento', operador: 'Edevaldo' }
    });
    assert.equal(assumir.status, 200);
    assert.equal(assumir.body.chamado.status, 'em_atendimento');

    const list2 = await reqJson(baseUrl, '/api/erp/claudio-chamados?status=abertos');
    assert.equal(list2.body.abertosCount, 0);
    assert.equal(list2.body.emAtendimentoCount, 1);

    const resolver = await reqJson(baseUrl, `/api/erp/claudio-chamados/${ch1.body.chamadoId}/status`, {
      method: 'PATCH',
      body: { status: 'resolvido', operador: 'Edevaldo' }
    });
    assert.equal(resolver.status, 200);
    assert.equal(resolver.body.chamado.status, 'resolvido');
  } finally {
    server.close();
    db.close();
  }
});
