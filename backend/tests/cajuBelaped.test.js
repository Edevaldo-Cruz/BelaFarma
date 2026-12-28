const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const createCajuReadonlyRouter = require('../caju-readonly-endpoints');
const { createCajuBelapedService } = require('../services/caju-belaped.service');

const VALID_TOKEN = 'caju_belaped_test_token_1234567890abcdef';
const FIXED_NOW = new Date('2026-12-28T17:45:00-03:00');

function criarDbTeste() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE belaped_portais (
      id TEXT PRIMARY KEY,
      nome TEXT,
      pedido_minimo REAL,
      ativo INTEGER,
      senha TEXT,
      token TEXT
    );
    INSERT INTO belaped_portais (id, nome, pedido_minimo, ativo, senha, token)
    VALUES ('oriente', 'Oriente Farma', 450, 1, 'segredo-super-privado', 'tok-privado');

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
      created_at TEXT
    );
    CREATE TABLE belaped_pedidos_itens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pedido_id TEXT,
      ean TEXT,
      descricao TEXT,
      qtd_pedida INTEGER,
      preco_cotado REAL,
      qtd_faturada INTEGER
    );
    CREATE TABLE belaped_produtos_regras (
      chave_regra TEXT PRIMARY KEY,
      ean TEXT,
      produto_id TEXT,
      descricao TEXT,
      nao_cotar INTEGER DEFAULT 0,
      nao_carrinho INTEGER DEFAULT 0,
      motivo_justificativa TEXT,
      adiar_ate TEXT,
      ja_pedido_ate TEXT,
      atualizado_em TEXT
    );

    INSERT INTO belaped_pedidos (id, distribuidora, status, total, qtd_itens, qtd_unidades, created_at)
    VALUES ('ped_1', 'ORIENTE', 'FINALIZADO_PELO_USUARIO', 120.5, 1, 5, datetime('now', '-2 days'));
    INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida, preco_cotado, qtd_faturada)
    VALUES ('ped_1', '7891111111111', 'TADALAFILA 20MG C/4 MEDLEY', 5, 24.10, 0);

    INSERT INTO belaped_produtos_regras (chave_regra, ean, descricao, nao_carrinho, motivo_justificativa, ja_pedido_ate, atualizado_em)
    VALUES
      ('r_nao_car', '7892222222222', 'ITEM BLOQUEADO MANUAL', 1, 'Estoque alto na loja', NULL, datetime('now')),
      ('r_ja_ped', '7893333333333', 'ITEM JA PEDIDO ATE', 0, 'Pedido via rep', '2026-12-31', datetime('now'));
  `);
  return db;
}

async function esperarJobConcluir(baseUrl, jobId, maxTentativas = 40) {
  for (let i = 0; i < maxTentativas; i++) {
    const res = await fetch(`${baseUrl}/belaped/jobs/${encodeURIComponent(jobId)}`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    if (body.status !== 'em_andamento') return body;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timeout aguardando conclusão do job ${jobId}`);
}

function criarMockRobot(portal, tracker, config = {}) {
  return class MockRobot {
    constructor(opts = {}) {
      this.opts = opts;
      tracker.instancias.push(portal);
    }
    async iniciar() {
      tracker.iniciar.push(portal);
    }
    async cotarEAN(ean, descricao) {
      tracker.cotarEAN.push({ portal, ean, descricao });
      if (typeof config.cotarEAN === 'function') return config.cotarEAN(ean, descricao);
      return { disponivel: false };
    }
    async buscarTermo(termo) {
      tracker.buscarTermo.push({ portal, termo });
      if (typeof config.buscarTermo === 'function') return config.buscarTermo(termo);
      return [];
    }
    async contarItensCarrinho() {
      tracker.contar.push(portal);
      return config.itensCarrinho ? config.itensCarrinho.length : 0;
    }
    async listarItensCarrinho() {
      tracker.listar.push(portal);
      return config.itensCarrinho ? [...config.itensCarrinho] : [];
    }
    async adicionarAoCarrinho(ean, quantidade, descricao) {
      tracker.adicionar.push({ portal, ean, quantidade, descricao });
      if (config.itensCarrinho) {
        config.itensCarrinho.push({ ean, quantidade, descricao });
      }
      return { sucesso: true, ean, quantidade, token: 'nunca-expor-token' };
    }
    async limparCarrinho() {
      tracker.limpar.push(portal);
      throw new Error('PROIBIDO CHAMAR limparCarrinho!');
    }
    async fechar() {
      tracker.fechar.push(portal);
    }
  };
}

function criarTracker() {
  return {
    instancias: [],
    iniciar: [],
    cotarEAN: [],
    buscarTermo: [],
    contar: [],
    listar: [],
    adicionar: [],
    limpar: [],
    fechar: []
  };
}

async function iniciarServidor(db, belapedService) {
  const app = express();
  app.use(express.json());
  app.use('/api/caju', createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    belapedService,
    now: () => FIXED_NOW
  }));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}/api/caju` };
}

test('Issue #62 — auth 401, bloqueio 405 em rotas não escopadas, health e Etapa 1 completa', async () => {
  const db = criarDbTeste();
  const belapedSvc = createCajuBelapedService(db, {
    now: () => FIXED_NOW,
    dpcInitDelayMs: 0,
    robotFactories: {}
  });
  const { server, base } = await iniciarServidor(db, belapedSvc);
  try {
    assert.equal((await fetch(`${base}/produtos-pedidos?q=tadalafila`)).status, 401);
    assert.equal((await fetch(`${base}/belaped/carrinho/adicionar`, {
      method: 'DELETE',
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).status, 405);
    assert.equal((await fetch(`${base}/belaped/limpar`, {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).status, 405);

    const health = await (await fetch(`${base}/health`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(health.sucesso, true);
    assert.equal(health.regrasBelaped.sotonBloqueada, true);
    assert.equal(health.regrasBelaped.dpcCarrinhoPausado, true);
    assert.equal(health.regrasBelaped.limparCarrinhoProibido, true);
    assert.equal(health.regrasBelaped.finalizarPedidoProibido, true);
    assert.ok(health.escritaEscopada.includes('POST /api/caju/belaped/cotar'));
    assert.ok(health.escritaEscopada.includes('POST /api/caju/belaped/carrinho/adicionar'));
    assert.ok(health.escritaEscopada.includes('POST /api/caju/belaped/carrinhos/consultar'));
    assert.ok(health.endpoints.includes('GET /api/caju/produtos-pedidos?q=<termo>&dias=30&status=TODOS&distribuidora=&limit=50'));

    const regras = await (await fetch(`${base}/portais-regras`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(regras.regrasComerciais.sotonBloqueada, true);
    assert.equal(regras.regrasComerciais.dpcCarrinhoPausado, true);
    assert.equal(regras.regrasComerciais.portaisAtivosCotacao.length, 6);
    assert.equal(regras.regrasComerciais.portaisAtivosCarrinho.length, 5);
    assert.ok(!regras.regrasComerciais.portaisAtivosCarrinho.includes('DPC'));
    assert.ok(!regras.regrasComerciais.portaisAtivosCotacao.includes('SOTON'));
    assert.ok(!JSON.stringify(regras).includes('segredo-super-privado'));

    const pp = await (await fetch(`${base}/produtos-pedidos?q=tadalafila&dias=30`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(pp.sucesso, true);
    assert.equal(pp.itens.length, 1);
    assert.equal(pp.itens[0].ja_pedido_em_transito, true);
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #62 — travas inquebráveis no carrinho (SOTON, DPC, limparAntes, finalizar, EAN repetido, anti-duplicidade)', async () => {
  const db = criarDbTeste();
  const tracker = criarTracker();
  const belapedSvc = createCajuBelapedService(db, {
    now: () => FIXED_NOW,
    dpcInitDelayMs: 0,
    robotFactories: {
      ORIENTE: () => criarMockRobot('ORIENTE', tracker),
      DISTRIMED: () => criarMockRobot('DISTRIMED', tracker),
      MG_MEDICAMENTOS: () => criarMockRobot('MG_MEDICAMENTOS', tracker),
      DIVIMED: () => criarMockRobot('DIVIMED', tracker),
      PROFARMA: () => criarMockRobot('PROFARMA', tracker),
      DPC: () => criarMockRobot('DPC', tracker),
      SOTON: () => criarMockRobot('SOTON', tracker)
    }
  });
  const { server, base } = await iniciarServidor(db, belapedSvc);
  const headers = { 'Content-Type': 'application/json', 'X-Caju-Token': VALID_TOKEN };
  try {
    // SOTON -> 403
    let r = await fetch(`${base}/belaped/carrinho/adicionar`, {
      method: 'POST', headers,
      body: JSON.stringify({ distribuidora: 'SOTON', itens: [{ ean: '7899999999999', quantidade: 1 }] })
    });
    assert.equal(r.status, 403);

    // DPC pausada -> 403
    r = await fetch(`${base}/belaped/carrinho/adicionar`, {
      method: 'POST', headers,
      body: JSON.stringify({ distribuidora: 'DPC', itens: [{ ean: '7899999999999', quantidade: 1 }] })
    });
    assert.equal(r.status, 403);

    // limparAntes / finalizar -> 403
    r = await fetch(`${base}/belaped/carrinho/adicionar`, {
      method: 'POST', headers,
      body: JSON.stringify({ distribuidora: 'ORIENTE', limparAntes: true, itens: [{ ean: '7899999999999', quantidade: 1 }] })
    });
    assert.equal(r.status, 403);

    r = await fetch(`${base}/belaped/carrinho/adicionar`, {
      method: 'POST', headers,
      body: JSON.stringify({ distribuidora: 'ORIENTE', finalizar: true, itens: [{ ean: '7899999999999', quantidade: 1 }] })
    });
    assert.equal(r.status, 403);

    // EAN repetido no mesmo envio -> 400
    r = await fetch(`${base}/belaped/carrinho/adicionar`, {
      method: 'POST', headers,
      body: JSON.stringify({
        distribuidora: 'ORIENTE',
        itens: [
          { ean: '7899999999999', quantidade: 1 },
          { ean: '7899999999999', quantidade: 2 }
        ]
      })
    });
    assert.equal(r.status, 400);

    // Todos bloqueados pela anti-duplicidade (pedido 14d, nao_carrinho, ja_pedido_ate) -> 409
    r = await fetch(`${base}/belaped/carrinho/adicionar`, {
      method: 'POST', headers,
      body: JSON.stringify({
        distribuidora: 'ORIENTE',
        itens: [
          { ean: '7891111111111', quantidade: 2 },
          { ean: '7892222222222', quantidade: 1 },
          { ean: '7893333333333', quantidade: 1 }
        ]
      })
    });
    assert.equal(r.status, 409);
    const body409 = await r.json();
    assert.equal(body409.detalhes.bloqueadosDuplicidade.length, 3);

    // Nenhum robô foi instanciado em nenhum dos bloqueios
    assert.equal(tracker.instancias.length, 0);
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #62 — cotação nos 6 portais (DPC só referência), adição sessão única MG Med sem duplicar carrinho e consulta de carrinhos', async () => {
  const db = criarDbTeste();
  const tracker = criarTracker();
  const carrinhoMg = [{ ean: '7895555555555', quantidade: 2, descricao: 'ITEM JA NO CARRINHO' }];

  const belapedSvc = createCajuBelapedService(db, {
    now: () => FIXED_NOW,
    dpcInitDelayMs: 0,
    maxConcurrentPortals: 3,
    robotFactories: {
      ORIENTE: () => criarMockRobot('ORIENTE', tracker, {
        cotarEAN: () => ({ disponivel: true, preco: 12.50, descricao: 'PROD ORIENTE', senha: 'nao-vazar' }),
        buscarTermo: () => [{ disponivel: true, preco: 9.90, ean: '7890000000001', descricao: 'SIMILAR ORIENTE' }]
      }),
      DISTRIMED: () => criarMockRobot('DISTRIMED', tracker, {
        cotarEAN: () => ({ disponivel: true, preco: 11.20, descricao: 'PROD DISTRIMED' })
      }),
      MG_MEDICAMENTOS: () => criarMockRobot('MG_MEDICAMENTOS', tracker, {
        itensCarrinho: carrinhoMg,
        cotarEAN: () => ({ disponivel: true, preco: 13.00, descricao: 'PROD MG' })
      }),
      DIVIMED: () => criarMockRobot('DIVIMED', tracker, {
        cotarEAN: () => ({ disponivel: false })
      }),
      PROFARMA: () => criarMockRobot('PROFARMA', tracker, {
        cotarEAN: () => ({ disponivel: false })
      }),
      DPC: () => criarMockRobot('DPC', tracker, {
        // Menor preço propositalmente na DPC para provar que melhorOpcaoCarrinho ignora DPC!
        cotarEAN: () => ({ disponivel: true, preco: 8.00, descricao: 'PROD DPC BARATO' })
      })
    }
  });

  const { server, base } = await iniciarServidor(db, belapedSvc);
  const headers = { 'Content-Type': 'application/json', 'X-Caju-Token': VALID_TOKEN };
  try {
    // Cotação pedindo SOTON -> 403
    const sotonCot = await fetch(`${base}/belaped/cotar`, {
      method: 'POST', headers,
      body: JSON.stringify({ portais: ['SOTON'], itens: [{ ean: '7894444444444', quantidade: 1 }] })
    });
    assert.equal(sotonCot.status, 403);

    // 1) Cotação padrão nos 6 portais (1 por EAN + 1 por termo/similar)
    const cotRes = await fetch(`${base}/belaped/cotar`, {
      method: 'POST', headers,
      body: JSON.stringify({
        itens: [
          { ean: '7894444444444', descricao: 'DIPIRONA 1G', quantidade: 5 },
          { termo: 'LOSARTANA 50MG', buscarSimilares: true, quantidade: 2 }
        ]
      })
    });
    assert.equal(cotRes.status, 202);
    const cotStart = await cotRes.json();
    assert.equal(cotStart.portais.length, 6);

    const cotDone = await esperarJobConcluir(base, cotStart.jobId);
    assert.equal(cotDone.status, 'concluido');
    assert.equal(cotDone.resultado.portaisConcluidos.length, 6);

    const item1 = cotDone.resultado.resultadosPorItem[0];
    assert.equal(item1.melhorOpcaoCarrinho.portal, 'DISTRIMED');
    assert.equal(item1.melhorOpcaoCarrinho.preco, 11.20);
    assert.equal(item1.referenciaDpc.portal, 'DPC');
    assert.equal(item1.referenciaDpc.preco, 8.00);
    assert.equal(item1.referenciaDpc.carrinhoPausado, true);
    assert.ok(!JSON.stringify(cotDone).includes('nao-vazar'));

    const item2 = cotDone.resultado.resultadosPorItem[1];
    assert.equal(item2.melhorOpcaoCarrinho.portal, 'ORIENTE');
    assert.equal(item2.melhorOpcaoCarrinho.preco, 9.90);

    // Todos os 6 portais foram fechados
    assert.equal(tracker.fechar.length, 6);

    // 2) Adição ao carrinho da MG_MEDICAMENTOS em sessão única (2 novos + 1 já no carrinho + 1 bloqueado 14d)
    tracker.iniciar.length = 0;
    tracker.fechar.length = 0;
    tracker.adicionar.length = 0;

    const addRes = await fetch(`${base}/belaped/carrinho/adicionar`, {
      method: 'POST', headers,
      body: JSON.stringify({
        distribuidora: 'MG MED',
        itens: [
          { ean: '7894444444444', quantidade: 3, descricao: 'NOVO 1' },
          { ean: '7896666666666', quantidade: 1, descricao: 'NOVO 2' },
          { ean: '7895555555555', quantidade: 2, descricao: 'JA NO CARRINHO' },
          { ean: '7891111111111', quantidade: 1, descricao: 'BLOQUEADO 14D' }
        ]
      })
    });
    assert.equal(addRes.status, 202);
    const addStart = await addRes.json();
    assert.equal(addStart.distribuidora, 'MG_MEDICAMENTOS');
    assert.equal(addStart.bloqueadosDuplicidade.length, 1);

    const addDone = await esperarJobConcluir(base, addStart.jobId);
    assert.equal(addDone.status, 'concluido');
    assert.equal(addDone.resultado.sessaoUnica, true);
    assert.equal(addDone.resultado.limparCarrinhoExecutado, false);
    assert.equal(addDone.resultado.finalizarPedidoExecutado, false);
    assert.equal(addDone.resultado.itensAntes, 1);
    assert.equal(addDone.resultado.adicionados, 2);
    assert.equal(addDone.resultado.jaNoCarrinho, 1);
    assert.equal(addDone.resultado.itensDepois, 3);
    assert.equal(tracker.iniciar.length, 1);
    assert.equal(tracker.fechar.length, 1);
    assert.equal(tracker.adicionar.length, 2);
    assert.equal(tracker.limpar.length, 0);
    assert.ok(!JSON.stringify(addDone).includes('nunca-expor-token'));

    // 3) Consulta de carrinhos (somente leitura nos portais)
    const consRes = await fetch(`${base}/belaped/carrinhos/consultar`, {
      method: 'POST', headers,
      body: JSON.stringify({ portais: ['MG_MEDICAMENTOS', 'ORIENTE'] })
    });
    assert.equal(consRes.status, 202);
    const consStart = await consRes.json();
    const consDone = await esperarJobConcluir(base, consStart.jobId);
    assert.equal(consDone.status, 'concluido');
    assert.equal(consDone.resultado.carrinhos.MG_MEDICAMENTOS.quantidadeItens, 3);
    assert.equal(consDone.resultado.carrinhos.ORIENTE.quantidadeItens, 0);
    assert.equal(tracker.limpar.length, 0);

    // 4) Listagem de jobs e 404 para inexistente
    const jobsList = await (await fetch(`${base}/belaped/jobs?limit=10`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(jobsList.total, 3);
    assert.equal((await fetch(`${base}/belaped/jobs/nao_existe`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).status, 404);
  } finally {
    server.close();
    db.close();
  }
});
