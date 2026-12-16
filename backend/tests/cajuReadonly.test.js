const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const createCajuReadonlyRouter = require('../caju-readonly-endpoints');
const { stripSecretsFromRow, classificarCategoriaProduto } = require('../services/caju-readonly.service');

const VALID_TOKEN = 'caju_ro_test_token_1234567890abcdef';

function criarDbTeste() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE belaped_portais (
      id TEXT PRIMARY KEY,
      nome TEXT,
      ativo INTEGER DEFAULT 1,
      pedido_minimo REAL,
      senha_portal TEXT,
      usuario_login TEXT
    );
    CREATE TABLE belaped_produtos_regras (
      chave_regra TEXT PRIMARY KEY,
      ean TEXT,
      produto_id INTEGER,
      descricao TEXT,
      nao_cotar INTEGER DEFAULT 0,
      nao_carrinho INTEGER DEFAULT 0,
      motivo_justificativa TEXT DEFAULT '',
      adiar_ate TEXT,
      ja_pedido_ate TEXT,
      atualizado_em TEXT DEFAULT CURRENT_TIMESTAMP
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
    CREATE TABLE belaped_cotacoes_reais (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ean TEXT,
      fornecedor TEXT,
      preco REAL,
      disponivel INTEGER DEFAULT 1,
      descricao TEXT,
      updated_at TEXT
    );
    CREATE TABLE belaped_equivalencias (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ean_a TEXT,
      ean_b TEXT
    );
    CREATE TABLE shortages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      productName TEXT,
      status TEXT DEFAULT 'pending'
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
    CREATE TABLE scraped_images (
      ean TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      image_url TEXT NOT NULL,
      category TEXT,
      brand TEXT,
      last_updated TEXT
    );
  `);

  db.prepare(`INSERT INTO belaped_portais (id, nome, ativo, pedido_minimo, senha_portal, usuario_login) VALUES ('dpc', 'DPC', 1, 300, 'SEGREDO_123', 'user@farmacia')`).run();
  db.prepare(`INSERT INTO belaped_produtos_regras (chave_regra, ean, descricao, ja_pedido_ate) VALUES ('ean:7891111111111', '7891111111111', 'PRODUTO JA PEDIDO', '2099-12-31')`).run();
  db.prepare(`INSERT INTO belaped_pedidos (id, distribuidora, status, total, qtd_itens, qtd_unidades, created_at) VALUES ('PED-1', 'ORIENTE FARMA', 'FINALIZADO_PELO_USUARIO', 120.5, 1, 5, datetime('now', '-2 days'))`).run();
  db.prepare(`INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida, preco_cotado) VALUES ('PED-1', '7892222222222', 'ITEM PEDIDO RECENTE', 5, 10.0)`).run();
  db.prepare(`INSERT INTO belaped_cotacoes_reais (ean, fornecedor, preco, disponivel, descricao, updated_at) VALUES ('7893333333333', 'DISTRIMED', 4.5, 1, 'ABSORVENTE SYM NOTURNO 8UN', '2026-12-15')`).run();
  db.prepare(`INSERT INTO shortages (productName, status) VALUES ('DIPIRONA 1G FALTA BALCAO', 'pending')`).run();
  db.prepare(`INSERT INTO orders (id, orderDate, distributor, seller, totalValue, arrivalForecast, status, paymentMethod, notes) VALUES ('ord_1', date('now'), 'DISTRIMED', 'BelaPed', 500, date('now', '+3 days'), 'Pendente', 'Boleto', 'Teste')`).run();
  db.prepare(`INSERT INTO scraped_images (ean, name, image_url, category) VALUES ('7890000000010', 'HIDRATANTE CORPORAL 200ML', 'https://cdn.napp.com.br/hidratante.jpg', 'PERFUMARIA')`).run();
  db.prepare(`INSERT INTO scraped_images (ean, name, image_url, category) VALUES ('7899999999999', 'SABONETE LIQUIDO DOVE 250ML', 'https://cdn.napp.com.br/sabonete.jpg', 'PERFUMARIA')`).run();

  return db;
}

function criarMockDigifarma() {
  return async (sql) => {
    const s = String(sql).toUpperCase();
    if (s.includes('FROM PRODUTOS')) {
      return [
        { PRODUTO_ID: 1, COD_BARRAS: '7891111111111', PRODUTO: 'LOSARTANA 50MG', APRESENTACAO: 'C/30', PROD_SALDO: 0, PROD_PRCOMPRA: 3.5, PROD_PRVENDA: 10.0, PROD_ATIVO: 'S' },
        { PRODUTO_ID: 2, COD_BARRAS: '7892222222222', PRODUTO: 'DIPIRONA 1G', APRESENTACAO: 'C/10', PROD_SALDO: 0, PROD_PRCOMPRA: 5.0, PROD_PRVENDA: 12.0, PROD_ATIVO: 'S' },
        { PRODUTO_ID: 3, COD_BARRAS: '7893333333333', PRODUTO: 'ABSORVENTE SYM NOTURNO', APRESENTACAO: '8UN', PROD_SALDO: -2, PROD_PRCOMPRA: 5.2, PROD_PRVENDA: 11.0, PROD_ATIVO: 'S' },
        { PRODUTO_ID: 4, COD_BARRAS: '7894444444444', PRODUTO: 'AMOXICILINA 500MG', APRESENTACAO: 'C/21', PROD_SALDO: 0, PROD_PRCOMPRA: 12.0, PROD_PRVENDA: 28.0, PROD_ATIVO: 'S' }
      ];
    }
    if (s.includes('FROM ITEM_VENDAS')) {
      return [
        { PRODUTO_ID: 1, QTD_90D: 20 },
        { PRODUTO_ID: 2, QTD_90D: 15 },
        { PRODUTO_ID: 3, QTD_90D: 18 },
        { PRODUTO_ID: 4, QTD_90D: 10 }
      ];
    }
    if (s.includes('FROM ITEM_NOTAS')) {
      return [
        { PRODUTO_ID: 3, DATA_EMISSAO: new Date(Date.now() - 40 * 86400000), ITEM_NOTAS_QUANT: 10, ITEM_NOTAS_PRCOMPRA: 5.1, FORNECEDOR: 'DISTRIMED' },
        { PRODUTO_ID: 4, DATA_EMISSAO: new Date(Date.now() - 3 * 86400000), ITEM_NOTAS_QUANT: 12, ITEM_NOTAS_PRCOMPRA: 11.5, FORNECEDOR: 'ORIENTE' }
      ];
    }
    if (s.includes('FROM CAB_NOTAS')) {
      return [
        { CAB_NOTA_ID: 99, DATA_EMISSAO: new Date(), NOTA_FISCAL: '12345', VALOR_TOTAL: 890.5, FORNECEDOR: 'ORIENTE FARMA' }
      ];
    }
    return [];
  };
}

function requestJson(server, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request({
      hostname: '127.0.0.1',
      port: addr.port,
      path: urlPath,
      method,
      headers
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(body || '{}') });
        } catch (e) {
          resolve({ status: res.statusCode, body });
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('stripSecretsFromRow remove campos sensíveis e classificarCategoriaProduto classifica corretamente', () => {
  const clean = stripSecretsFromRow({ id: 'dpc', nome: 'DPC', senha_portal: '123', usuario_login: 'abc', api_token: 'xyz', pedido_minimo: 300 });
  assert.deepEqual(clean, { id: 'dpc', nome: 'DPC', pedido_minimo: 300 });
  assert.equal(classificarCategoriaProduto('ABSORVENTE SYM NOTURNO 8UN'), 'FRALDAS');
  assert.equal(classificarCategoriaProduto('SHAMPOO SEDA 325ML'), 'PERFUMARIA');
  assert.equal(classificarCategoriaProduto('AMOXICILINA 500MG C/21'), 'MEDICAMENTOS');
});

test('Caju ReadOnly API — fail-closed (503) quando token não configurado', async () => {
  const app = express();
  app.use('/api/caju', createCajuReadonlyRouter(criarDbTeste(), {
    queryDigifarma: criarMockDigifarma(),
    getToken: () => ''
  }));
  const server = app.listen(0);
  try {
    const r = await requestJson(server, 'GET', '/api/caju/health', { 'x-caju-token': VALID_TOKEN });
    assert.equal(r.status, 503);
    assert.equal(r.body.sucesso, false);
  } finally {
    server.close();
  }
});

test('Caju ReadOnly API — bloqueia 401 sem token/errado e 405 para POST', async () => {
  const app = express();
  app.use('/api/caju', createCajuReadonlyRouter(criarDbTeste(), {
    queryDigifarma: criarMockDigifarma(),
    getToken: () => VALID_TOKEN
  }));
  const server = app.listen(0);
  try {
    const rSem = await requestJson(server, 'GET', '/api/caju/health');
    assert.equal(rSem.status, 401);

    const rErr = await requestJson(server, 'GET', '/api/caju/health', { 'x-caju-token': 'token_errado_0000000000000000' });
    assert.equal(rErr.status, 401);

    const rPost = await requestJson(server, 'POST', '/api/caju/health', { 'x-caju-token': VALID_TOKEN });
    assert.equal(rPost.status, 405);

    const rBearer = await requestJson(server, 'GET', '/api/caju/health', { authorization: `Bearer ${VALID_TOKEN}` });
    assert.equal(rBearer.status, 200);
    assert.equal(rBearer.body.modo, 'READ_ONLY');
  } finally {
    server.close();
  }
});

test('Caju ReadOnly API — produtos-contexto, faltas-importantes (anti-duplicidade), pedidos-recentes e portais-regras', async () => {
  const app = express();
  app.use('/api/caju', createCajuReadonlyRouter(criarDbTeste(), {
    queryDigifarma: criarMockDigifarma(),
    getToken: () => VALID_TOKEN,
    calcularEconomiaRetroativa: async () => ({ resumo: { economiaLiquida: 150.25 } })
  }));
  const server = app.listen(0);
  const headers = { 'x-caju-token': VALID_TOKEN };
  try {
    // 1. produtos-contexto por EANs
    const rCtx = await requestJson(server, 'GET', '/api/caju/produtos-contexto?eans=7891111111111,7893333333333', headers);
    assert.equal(rCtx.status, 200);
    assert.equal(rCtx.body.totalEncontrados, 2);
    const losartana = rCtx.body.itens.find(x => x.ean === '7891111111111');
    const sym = rCtx.body.itens.find(x => x.ean === '7893333333333');
    assert.equal(losartana.antiDuplicidade.bloqueadoDuplicidade, true);
    assert.equal(losartana.antiDuplicidade.jaPedidoVigente, true);
    assert.equal(sym.antiDuplicidade.bloqueadoDuplicidade, false);
    assert.equal(sym.ultimaCompra.precoUnit, 5.1);
    assert.equal(sym.ultimasCotacoesPortais[0].preco, 4.5);

    // 2. faltas-importantes deve excluir produto 1 (ja_pedido_ate), produto 2 (belaped_pedidos 2d) e produto 4 (entrou NF 3d) -> só sobra produto 3 (Sym)
    const rFaltas = await requestJson(server, 'GET', '/api/caju/faltas-importantes?minVendas90d=5&maxEstoque=0', headers);
    assert.equal(rFaltas.status, 200);
    assert.equal(rFaltas.body.faltasDigifarma.length, 1);
    assert.equal(rFaltas.body.faltasDigifarma[0].ean, '7893333333333');
    assert.equal(rFaltas.body.faltasBalcao.length, 1);

    // 3. portais-regras não pode vazar senha_portal nem usuario_login
    const rPortais = await requestJson(server, 'GET', '/api/caju/portais-regras', headers);
    assert.equal(rPortais.status, 200);
    assert.equal(rPortais.body.regrasComerciais.sotonBloqueada, true);
    assert.equal(rPortais.body.portais[0].senha_portal, undefined);
    assert.equal(rPortais.body.portais[0].usuario_login, undefined);
    assert.equal(rPortais.body.portais[0].pedido_minimo, 300);

    // 4. pedidos-recentes retorna BelaPed + orders + NFs Digifarma
    const rPeds = await requestJson(server, 'GET', '/api/caju/pedidos-recentes?dias=14', headers);
    assert.equal(rPeds.status, 200);
    assert.equal(rPeds.body.belapedPedidos.length, 1);
    assert.equal(rPeds.body.belapedPedidos[0].itens.length, 1);
    assert.equal(rPeds.body.pedidosBelinha.length, 1);
    assert.equal(rPeds.body.nfsDigifarma.length, 1);

    // 5. economia-retroativa
    const rEcon = await requestJson(server, 'GET', '/api/caju/economia-retroativa?dias=30', headers);
    assert.equal(rEcon.status, 200);
    assert.equal(rEcon.body.resumo.economiaLiquida, 150.25);
  } finally {
    server.close();
  }
});

test('Caju ReadOnly API — produtos-atendimento prioriza menor giro em estoque e omite dados internos', async () => {
  const mockDigiAtendimento = async (sql) => {
    const s = String(sql).toUpperCase();
    if (s.includes('FROM PRODUTOS')) {
      return [
        { PRODUTO_ID: 10, COD_BARRAS: '7890000000010', PRODUTO: 'HIDRATANTE CORPORAL', APRESENTACAO: '200ML', PROD_SALDO: 6, PROD_PRCOMPRA: 18.0, PROD_PRVENDA: 39.9, PROD_ATIVO: 'S' },
        { PRODUTO_ID: 11, COD_BARRAS: '7890000000011', PRODUTO: 'PROTETOR SOLAR', APRESENTACAO: 'FPS 50', PROD_SALDO: 4, PROD_PRCOMPRA: 30.0, PROD_PRVENDA: 65.0, PROD_ATIVO: 'S' },
        { PRODUTO_ID: 12, COD_BARRAS: '7890000000012', PRODUTO: 'SABONETE LIQUIDO', APRESENTACAO: '250ML', PROD_SALDO: 10, PROD_PRCOMPRA: 9.0, PROD_PRVENDA: 21.5, PROD_ATIVO: 'S' },
        { PRODUTO_ID: 13, COD_BARRAS: '7890000000013', PRODUTO: 'VITAMINA C', APRESENTACAO: 'C/30', PROD_SALDO: 0, PROD_PRCOMPRA: 12.0, PROD_PRVENDA: 29.9, PROD_ATIVO: 'S' },
        { PRODUTO_ID: 14, COD_BARRAS: '7890000000014', PRODUTO: 'SHAMPOO ANTICASPA', APRESENTACAO: '200ML', PROD_SALDO: 3, PROD_PRCOMPRA: 15.0, PROD_PRVENDA: 34.0, PROD_ATIVO: 'S' }
      ];
    }
    if (s.includes('FROM ITEM_VENDAS')) {
      return [
        { PRODUTO_ID: 10, QTD_90D: 2 },   // BAIXO_GIRO
        { PRODUTO_ID: 11, QTD_90D: 25 },  // ALTO_GIRO
        { PRODUTO_ID: 12, QTD_90D: 0 },   // SEM_GIRO_90D
        { PRODUTO_ID: 13, QTD_90D: 0 },   // Estoque 0 -> não deve aparecer
        { PRODUTO_ID: 14, QTD_90D: 8 }    // GIRO_MEDIO
      ];
    }
    return [];
  };

  const app = express();
  app.use('/api/caju', createCajuReadonlyRouter(criarDbTeste(), {
    queryDigifarma: mockDigiAtendimento,
    getToken: () => VALID_TOKEN
  }));
  const server = app.listen(0);
  const headers = { 'x-caju-token': VALID_TOKEN };
  try {
    // 1. Padrão: apenasEmEstoque=true e priorizarBaixoGiro=true
    const r = await requestJson(server, 'GET', '/api/caju/produtos-atendimento?categoria=PERFUMARIA', headers);
    assert.equal(r.status, 200);
    assert.equal(r.body.sucesso, true);
    assert.equal(r.body.priorizarBaixoGiro, true);
    // Deve conter 4 itens (12, 10, 14, 11) em ordem crescente de vendas90d (0, 2, 8, 25)
    assert.deepEqual(r.body.itens.map(x => x.produtoId), [12, 10, 14, 11]);
    assert.equal(r.body.itens[0].nivelGiro, 'SEM_GIRO_90D');
    assert.equal(r.body.itens[0].sugerirPrioritario, true);
    assert.equal(r.body.itens[1].nivelGiro, 'BAIXO_GIRO');
    assert.equal(r.body.itens[1].sugerirPrioritario, true);
    assert.equal(r.body.itens[3].nivelGiro, 'ALTO_GIRO');
    assert.equal(r.body.itens[3].sugerirPrioritario, false);

    // Imagens do Napp (match por nome no id 12 e match por EAN no id 10; sem imagem no 14 e 11)
    assert.equal(r.body.itens[0].temImagem, true);
    assert.equal(r.body.itens[0].imagemUrl, 'https://cdn.napp.com.br/sabonete.jpg');
    assert.equal(r.body.itens[1].temImagem, true);
    assert.equal(r.body.itens[1].imagemUrl, 'https://cdn.napp.com.br/hidratante.jpg');
    assert.equal(r.body.itens[2].temImagem, false);
    assert.equal(r.body.itens[2].imagemUrl, null);

    // Garante que dados internos de compra/cotação não vazam neste endpoint
    assert.equal(r.body.itens[0].ultimaCompra, undefined);
    assert.equal(r.body.itens[0].ultimasCotacoesPortais, undefined);
    assert.equal(r.body.itens[0].antiDuplicidade, undefined);

    // 2. Filtro maxVendas90d=3 para cross-sell focado em baixo giro
    const rBaixo = await requestJson(server, 'GET', '/api/caju/produtos-atendimento?maxVendas90d=3', headers);
    assert.equal(rBaixo.status, 200);
    assert.deepEqual(rBaixo.body.itens.map(x => x.produtoId), [12, 10]);

    // 3. Filtro apenasComImagem=true retorna apenas itens que têm foto do Napp
    const rFoto = await requestJson(server, 'GET', '/api/caju/produtos-atendimento?apenasComImagem=true', headers);
    assert.equal(rFoto.status, 200);
    assert.equal(rFoto.body.apenasComImagem, true);
    assert.equal(rFoto.body.totalEncontrados, 2);
    assert.deepEqual(rFoto.body.itens.map(x => x.produtoId), [12, 10]);

    // 4. Busca por termo q=protetor
    const rBusca = await requestJson(server, 'GET', '/api/caju/produtos-atendimento?q=protetor', headers);
    assert.equal(rBusca.status, 200);
    assert.equal(rBusca.body.itens.length, 1);
    assert.equal(rBusca.body.itens[0].ean, '7890000000011');
  } finally {
    server.close();
  }
});
