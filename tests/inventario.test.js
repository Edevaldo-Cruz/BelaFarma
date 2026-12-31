/**
 * tests/inventario.test.js
 *
 * Correções do módulo de Inventário Rotativo (auditoria de 15/12/2026,
 * pedido direto do usuário: "Corrija tudo").
 *
 * 100% offline: SQLite em memória + Digifarma (Firebird) mockado.
 * Nenhum dado real é lido ou alterado.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
const Database = backendRequire('better-sqlite3');
const express = backendRequire('express');

const criarRouterInventario = require('../backend/inventario-endpoints.js');
const {
  formatarDataFirebird,
  parseMoedaBR,
  validarQuantidadeBip,
  montarDadosInventarioFiscal,
  gerarArquivoSpedBlocoH,
  gerarCsvInventarioFiscal
} = criarRouterInventario;

// ---------------------------------------------------------------------------
// Mock do Digifarma
// ---------------------------------------------------------------------------
function criarMockDigifarma() {
  const mock = {
    produtos: [], // { PRODUTO_ID, COD_BARRAS, PRODUTO, PROD_SALDO, PROD_PRVENDA, PROD_ATIVO }
    vendas: [],   // { PRODUTO_ID, VENDA_DATA_HORA, QTD, CANCELADO, CAIXA_ID }
    offline: false,
    falharUpdateIds: new Set(),
    atrasoConexaoMs: 0,
    genId: 1000,
    sqlVendas: [],
    updates: []
  };

  const vendasFiltradas = (desde, produtoId) => mock.vendas.filter(v =>
    v.CANCELADO !== 'S' && v.CAIXA_ID > 0 &&
    v.VENDA_DATA_HORA >= desde &&
    (produtoId === undefined || v.PRODUTO_ID === produtoId)
  );

  mock.queryDigifarma = async (sql, params = []) => {
    if (mock.offline) throw new Error('Servidor do Digifarma Offline ou Inacessível.');
    if (sql.includes('GEN_ID(GEN_PRODUTOS')) {
      mock.genId += 1;
      return [{ NEW_ID: mock.genId }];
    }
    if (sql.includes('INSERT INTO PRODUTOS')) {
      const [id, nome, barcode, preco, estoque] = params;
      mock.produtos.push({
        PRODUTO_ID: id, COD_BARRAS: barcode, PRODUTO: nome,
        PROD_SALDO: estoque, PROD_PRVENDA: preco, PROD_ATIVO: 'S'
      });
      return [];
    }
    if (sql.includes("PROD_ATIVO = 'S' AND PROD_SALDO > 0")) {
      return mock.produtos.filter(p => p.PROD_ATIVO === 'S' && Number(p.PROD_SALDO) > 0);
    }
    if (sql.includes("SELECT FIRST ") && sql.includes("UPPER(PRODUTO) LIKE ?")) {
      const termos = params.filter((_, idx) => idx % 2 === 0).map(s => String(s).replace(/%/g, '').toUpperCase());
      return mock.produtos.filter(p =>
        p.PROD_ATIVO === 'S' &&
        termos.every(t => String(p.PRODUTO || '').toUpperCase().includes(t) || String(p.COD_BARRAS || '').includes(t))
      );
    }
    if (sql.includes("PROD_ATIVO = 'S'")) {
      return mock.produtos.filter(p => p.PROD_ATIVO === 'S');
    }
    if (sql.includes('WHERE COD_BARRAS IN')) {
      return mock.produtos.filter(p => params.includes(p.COD_BARRAS));
    }
    if (sql.includes('GROUP BY v.VENDA_NOTA_ID, p.COD_BARRAS') || sql.includes('GROUP BY p.COD_BARRAS')) {
      mock.sqlVendas.push(sql);
      const [desde, ...codigos] = params;
      const agrupado = new Map();
      for (const venda of vendasFiltradas(desde)) {
        const produto = mock.produtos.find(p => p.PRODUTO_ID === venda.PRODUTO_ID);
        if (!produto || !codigos.includes(produto.COD_BARRAS)) continue;
        const vendaNotaId = venda.VENDA_NOTA_ID || 0;
        const chave = `${vendaNotaId}|${produto.COD_BARRAS}|${venda.VENDA_DATA_HORA}`;
        const atual = agrupado.get(chave) || {
          VENDA_NOTA_ID: vendaNotaId,
          COD_BARRAS: produto.COD_BARRAS,
          VENDA_DATA_HORA: venda.VENDA_DATA_HORA,
          QTD: 0
        };
        atual.QTD += venda.QTD;
        agrupado.set(chave, atual);
      }
      return [...agrupado.values()];
    }
    if (sql.includes('SELECT PRODUTO_ID FROM PRODUTOS')) {
      return mock.produtos
        .filter(p =>
          params.includes(p.COD_BARRAS) ||
          (p.COD_BARRAS_HOSPITALAR && params.includes(p.COD_BARRAS_HOSPITALAR)) ||
          p.PRODUTO === params[params.length - 1]
        )
        .map(p => ({ PRODUTO_ID: p.PRODUTO_ID }));
    }
    if (sql.includes('SELECT PRODUTO FROM PRODUTOS')) {
      return mock.produtos
        .filter(p =>
          params.includes(p.COD_BARRAS) ||
          (p.COD_BARRAS_HOSPITALAR && params.includes(p.COD_BARRAS_HOSPITALAR)) ||
          params.includes(p.PRODUTO_ID)
        )
        .map(p => ({ PRODUTO: p.PRODUTO }));
    }
    throw new Error(`SQL não mockado em queryDigifarma: ${sql.slice(0, 80)}`);
  };

  mock.getDigifarmaConnection = async () => {
    if (mock.atrasoConexaoMs > 0) {
      await new Promise(resolve => setTimeout(resolve, mock.atrasoConexaoMs));
    }
    if (mock.offline) throw new Error('Servidor do Digifarma Offline ou Inacessível.');
    return {
      detach() {},
      async query(sql, params = []) {
        if (mock.offline) throw new Error('Servidor do Digifarma Offline ou Inacessível.');
        if (sql.includes('SELECT PRODUTO_ID, COD_BARRAS, PROD_ATIVO, PROD_SALDO FROM PRODUTOS WHERE') ||
            sql.includes('SELECT PRODUTO_ID, PROD_SALDO FROM PRODUTOS WHERE')) {
          return mock.produtos
            .filter(p =>
              params.includes(p.COD_BARRAS) ||
              (p.COD_BARRAS_HOSPITALAR && params.includes(p.COD_BARRAS_HOSPITALAR))
            )
            .map(p => ({
              PRODUTO_ID: p.PRODUTO_ID,
              COD_BARRAS: p.COD_BARRAS,
              PROD_ATIVO: p.PROD_ATIVO,
              PROD_SALDO: p.PROD_SALDO
            }));
        }
        if (sql.includes('TOTAL_VENDIDO_POS_BIP') || sql.includes('TOTAL_SAIDAS')) {
          mock.sqlVendas.push(sql);
          const total = vendasFiltradas(params[0], params[1])
            .reduce((soma, v) => soma + v.QTD, 0);
          return sql.includes('TOTAL_VENDIDO_POS_BIP')
            ? [{ TOTAL_VENDIDO_POS_BIP: total }]
            : [{ TOTAL_SAIDAS: total }];
        }
        if (sql.includes('UPDATE PRODUTOS SET PROD_SALDO')) {
          const [saldo, produtoId] = params;
          if (mock.falharUpdateIds.has(produtoId)) {
            throw new Error('Falha simulada de escrita no Firebird.');
          }
          const produto = mock.produtos.find(p => p.PRODUTO_ID === produtoId);
          if (produto) produto.PROD_SALDO = saldo;
          mock.updates.push({ produtoId, saldo });
          return [];
        }
        if (sql.includes('SELECT PROD_SALDO FROM PRODUTOS WHERE PRODUTO_ID')) {
          const produto = mock.produtos.find(p => p.PRODUTO_ID === params[0]);
          return produto ? [{ PROD_SALDO: produto.PROD_SALDO }] : [];
        }
        throw new Error(`SQL não mockado na conexão: ${sql.slice(0, 80)}`);
      }
    };
  };

  return mock;
}

// ---------------------------------------------------------------------------
// Ambiente: banco em memória + servidor HTTP efêmero
// ---------------------------------------------------------------------------
function criarBancoBase() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE digifarma_products_cache (
      codigo_barras TEXT PRIMARY KEY,
      produto_id TEXT,
      descricao TEXT NOT NULL,
      estoque_atual REAL,
      preco_venda REAL,
      atualizado_em TEXT,
      ncm TEXT,
      cest TEXT,
      cst_pis TEXT,
      aliquota_st REAL,
      promocao_vista TEXT DEFAULT 'N'
    );
  `);
  return db;
}

async function subirServidor(db, mock, opcoes = {}) {
  const app = express();
  app.use(express.json());
  const requireAdmin = opcoes.semRequireAdmin
    ? undefined
    : (req, res, next) => (req.headers['x-admin'] === '1'
      ? next()
      : res.status(403).json({ error: 'Acesso restrito a administradores.' }));
  app.use('/api/inventario', criarRouterInventario(db, {
    queryDigifarma: mock.queryDigifarma,
    getDigifarmaConnection: mock.getDigifarmaConnection,
    requireAdmin,
    fetch: opcoes.fetch,
    lookupTimeoutMs: opcoes.lookupTimeoutMs
  }));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/inventario`;
  return { server, base };
}

async function requisitar(base, metodo, caminho, corpo, admin = true) {
  const res = await fetch(base + caminho, {
    method: metodo,
    headers: {
      'Content-Type': 'application/json',
      ...(admin ? { 'x-admin': '1' } : {})
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo)
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function iniciarSessao(base, modoTeste = false) {
  const { status, data } = await requisitar(base, 'POST', '/iniciar', { modo_teste: modoTeste });
  assert.equal(status, 200);
  return data.session.id;
}

function produto(mock, id, barcode, saldo, nome = `PRODUTO ${id}`) {
  mock.produtos.push({
    PRODUTO_ID: id, COD_BARRAS: barcode, PRODUTO: nome,
    PROD_SALDO: saldo, PROD_PRVENDA: 10, PROD_ATIVO: 'S'
  });
}

// ---------------------------------------------------------------------------
describe('helpers', () => {
  it('converte o bip para o relógio da farmácia (America/Sao_Paulo), independente do servidor', () => {
    assert.equal(formatarDataFirebird(new Date('2026-12-15T13:00:00Z')), '2026-12-15 10:00:00');
    assert.equal(formatarDataFirebird(new Date('2026-12-15T02:30:00Z')), '2026-12-14 23:30:00');
  });

  it('parseMoedaBR lê moeda brasileira corretamente', () => {
    assert.equal(parseMoedaBR('1.234,56'), 1234.56);
    assert.equal(parseMoedaBR('R$ 1.234,56'), 1234.56);
    assert.equal(parseMoedaBR('12,90'), 12.9);
    assert.equal(parseMoedaBR('1234.56'), 1234.56);
    assert.equal(parseMoedaBR(7.5), 7.5);
    assert.ok(Number.isNaN(parseMoedaBR('abc')));
    assert.ok(Number.isNaN(parseMoedaBR('')));
  });

  it('validarQuantidadeBip rejeita zero/negativa e usa 1 como padrão', () => {
    assert.deepEqual(validarQuantidadeBip(undefined), { ok: true, valor: 1 });
    assert.equal(validarQuantidadeBip(0).ok, false);
    assert.equal(validarQuantidadeBip(-3).ok, false);
    assert.equal(validarQuantidadeBip('x').ok, false);
    assert.deepEqual(validarQuantidadeBip(5), { ok: true, valor: 5 });
  });
});

describe('finalização segura', () => {
  let db, mock, server, base;
  before(async () => {
    db = criarBancoBase();
    mock = criarMockDigifarma();
    ({ server, base } = await subirServidor(db, mock));
  });
  after(() => server.close());

  it('Digifarma offline: não fecha a sessão, não altera saldo e permite retry', async () => {
    produto(mock, 1, '111', 20);
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '111', quantidade: 15 });

    mock.offline = true;
    const falha = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(falha.status, 503);
    assert.equal(falha.data.success, false);
    assert.equal(falha.data.falhas.length, 1);
    assert.equal(db.prepare('SELECT status FROM sessoes_inventario WHERE id = ?').get(sessao).status, 'aberto');
    assert.equal(mock.produtos[0].PROD_SALDO, 20);

    mock.offline = false;
    const retry = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.success, true);
    assert.equal(mock.produtos[0].PROD_SALDO, 15);
    assert.equal(retry.data.relatorio[0].saldo_anterior, 20);
    assert.equal(retry.data.relatorio[0].divergencia, -5);
    assert.equal(db.prepare('SELECT status FROM sessoes_inventario WHERE id = ?').get(sessao).status, 'finalizado');
  });

  it('produto não encontrado no Digifarma é erro (nada de "sincronizado OK" falso)', async () => {
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '999', quantidade: 4, descricao: 'Sem cadastro' });

    const falha = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(falha.status, 502);
    assert.equal(falha.data.success, false);
    assert.match(falha.data.falhas[0].erro, /não encontrado/);
    assert.equal(falha.data.relatorio[0].sincronizado, false);
    assert.equal(db.prepare('SELECT status FROM sessoes_inventario WHERE id = ?').get(sessao).status, 'aberto');

    // Corrige o cadastro e tenta de novo: agora sincroniza e fecha.
    produto(mock, 9, '999', 7, 'SEM CADASTRO');
    const retry = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(retry.status, 200);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 9).PROD_SALDO, 4);
  });

  it('falha parcial mantém sessão aberta e o retry preserva o saldo anterior original', async () => {
    produto(mock, 2, '222', 30);
    produto(mock, 3, '333', 40);
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '222', quantidade: 25 });
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '333', quantidade: 35 });

    mock.falharUpdateIds.add(3);
    const falha = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(falha.status, 502);
    assert.equal(falha.data.falhas.length, 1);
    assert.equal(db.prepare('SELECT status FROM sessoes_inventario WHERE id = ?').get(sessao).status, 'aberto');
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 2).PROD_SALDO, 25); // já sincronizou

    mock.falharUpdateIds.delete(3);
    const retry = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(retry.status, 200);
    const rel222 = retry.data.relatorio.find(r => r.codigo_barras === '222');
    assert.equal(rel222.saldo_anterior, 30); // original, não o já ajustado
    assert.equal(rel222.divergencia, -5);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 3).PROD_SALDO, 35);
  });

  it('código de barras duplicado no Digifarma: erro explícito, nenhum saldo alterado', async () => {
    produto(mock, 4, '444', 10, 'DUPLICADO A');
    produto(mock, 5, '444', 12, 'DUPLICADO B');
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '444', quantidade: 8 });

    const falha = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(falha.status, 502);
    assert.match(falha.data.falhas[0].erro, /duplicado/);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 4).PROD_SALDO, 10);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 5).PROD_SALDO, 12);

    await requisitar(base, 'DELETE', '/item', { sessao_id: sessao, codigo_barras: '444' });
    const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(fim.status, 200);
  });

  it('dupla finalização simultânea: uma conclui, a outra recebe 409', async () => {
    produto(mock, 6, '666', 10);
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '666', quantidade: 9 });

    mock.atrasoConexaoMs = 150;
    const [a, b] = await Promise.all([
      requisitar(base, 'POST', '/finalizar', { sessao_id: sessao }),
      requisitar(base, 'POST', '/finalizar', { sessao_id: sessao })
    ]);
    mock.atrasoConexaoMs = 0;
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);

    const depois = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(depois.status, 409);
  });

  it('sessão finalizada não aceita bip, edição, exclusão nem reset', async () => {
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '666', quantidade: 1 });
    await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });

    for (const [metodo, caminho, corpo] of [
      ['POST', '/bip', { sessao_id: sessao, codigo_barras: '666', quantidade: 1 }],
      ['PUT', '/item/quantidade', { sessao_id: sessao, codigo_barras: '666', quantidade: 2 }],
      ['PUT', '/item/descricao', { sessao_id: sessao, codigo_barras: '666', descricao: 'X' }],
      ['DELETE', '/item', { sessao_id: sessao, codigo_barras: '666' }],
      ['POST', '/resetar', { sessao_id: sessao }]
    ]) {
      const res = await requisitar(base, metodo, caminho, corpo);
      assert.equal(res.status, 409, `${metodo} ${caminho}`);
    }
  });
});

describe('contagem e compensação', () => {
  let db, mock, server, base;
  before(async () => {
    db = criarBancoBase();
    mock = criarMockDigifarma();
    ({ server, base } = await subirServidor(db, mock));
  });
  after(() => server.close());

  it('rebipagem preserva o primeiro bip e a venda entre bips é compensada', async () => {
    produto(mock, 1, '111', 20);
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '111', quantidade: 10 });

    // Primeiro bip foi há 2h; houve venda de 3 há 1h; depois rebipou +5.
    const primeiroBip = new Date(Date.now() - 2 * 60 * 60 * 1000);
    db.prepare('UPDATE itens_inventariados SET data_hora_bip = ?, data_hora_ultimo_bip = ? WHERE sessao_id = ?')
      .run(primeiroBip.toISOString(), primeiroBip.toISOString(), sessao);
    mock.vendas.push({
      PRODUTO_ID: 1,
      VENDA_DATA_HORA: formatarDataFirebird(new Date(Date.now() - 60 * 60 * 1000)),
      QTD: 3, CANCELADO: 'N', CAIXA_ID: 1
    });
    // Vendas que NÃO devem compensar: cancelada e caixa inválido.
    mock.vendas.push({ PRODUTO_ID: 1, VENDA_DATA_HORA: formatarDataFirebird(new Date()), QTD: 100, CANCELADO: 'S', CAIXA_ID: 1 });
    mock.vendas.push({ PRODUTO_ID: 1, VENDA_DATA_HORA: formatarDataFirebird(new Date()), QTD: 100, CANCELADO: 'N', CAIXA_ID: 0 });

    const rebip = await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '111', quantidade: 5 });
    assert.equal(rebip.data.item.quantidade_contada, 15);
    assert.equal(rebip.data.item.data_hora_bip, primeiroBip.toISOString());

    // Editar a quantidade também não mexe no primeiro bip.
    await requisitar(base, 'PUT', '/item/quantidade', { sessao_id: sessao, codigo_barras: '111', quantidade: 15 });
    const item = db.prepare('SELECT * FROM itens_inventariados WHERE sessao_id = ?').get(sessao);
    assert.equal(item.data_hora_bip, primeiroBip.toISOString());

    // /status mostra a compensação real (3), da fonte Digifarma.
    const status = await requisitar(base, 'GET', '/status');
    assert.equal(status.data.vendas_fonte, 'digifarma');
    assert.equal(status.data.items[0].quantidade_vendida, 3);

    const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(fim.status, 200);
    assert.equal(fim.data.relatorio[0].vendas_periodo, 3);
    assert.equal(mock.produtos[0].PROD_SALDO, 12); // 15 contados - 3 vendidos
    assert.ok(mock.sqlVendas.every(sql => sql.includes('CAIXA_ID > 0')));
  });

  it('bip rejeita quantidade zero/negativa e bips simultâneos não duplicam a linha', async () => {
    produto(mock, 2, '222', 50);
    const sessao = await iniciarSessao(base);

    for (const quantidade of [0, -3, 'x']) {
      const res = await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '222', quantidade });
      assert.equal(res.status, 400, `quantidade=${quantidade}`);
    }

    await Promise.all(Array.from({ length: 5 }, () =>
      requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '222', quantidade: 2 })
    ));
    const linhas = db.prepare('SELECT * FROM itens_inventariados WHERE sessao_id = ?').all(sessao);
    assert.equal(linhas.length, 1);
    assert.equal(linhas[0].quantidade_contada, 10);

    await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
  });

  it('cadastrar produto desconhecido atualiza a linha do bip, sem duplicar', async () => {
    const sessao = await iniciarSessao(base);
    const bip = await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '789', quantidade: 2 });
    assert.equal(bip.data.item.isUnknown, true);

    const cadastro = await requisitar(base, 'POST', '/produtos/cadastrar', {
      sessao_id: sessao, codigo_barras: '789', descricao: 'Produto Novo',
      preco: '1.234,56', estoque: 10
    });
    assert.equal(cadastro.status, 200);
    assert.equal(cadastro.data.product.price, 1234.56);

    const linhas = db.prepare('SELECT * FROM itens_inventariados WHERE sessao_id = ? AND codigo_barras = ?').all(sessao, '789');
    assert.equal(linhas.length, 1);
    assert.equal(linhas[0].quantidade_contada, 10);
    assert.equal(linhas[0].descricao, 'PRODUTO NOVO');

    const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(fim.status, 200);
    const produtoNovo = mock.produtos.find(p => p.COD_BARRAS === '789');
    assert.equal(mock.updates.filter(u => u.produtoId === produtoNovo.PRODUTO_ID).length, 1);
    assert.equal(mock.produtos.find(p => p.COD_BARRAS === '789').PROD_SALDO, 10);
  });

  it('cadastrar produto com descrição > 50 caracteres trunca para caber no Firebird (evita erro -303)', async () => {
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7899095264182', quantidade: 15 });

    const nomeLongo = 'Stomaliv 0,50g/g + 2,15g/g + 2,15g/g, envelope com 5g, sabor abacaxi, antiacido efervescente 98chx';
    const cadastro = await requisitar(base, 'POST', '/produtos/cadastrar', {
      sessao_id: sessao, codigo_barras: '7899095264182', descricao: nomeLongo,
      preco: '0,00', estoque: 15
    });
    assert.equal(cadastro.status, 200);
    assert.ok(cadastro.data.product.name.length <= 50);
    assert.equal(mock.produtos.find(p => p.COD_BARRAS === '7899095264182').PRODUTO.length <= 50, true);

    await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
  });

  it('reconhece produto cadastrado por COD_BARRAS_HOSPITALAR e por variação de zeros à esquerda', async () => {
    mock.produtos.push({
      PRODUTO_ID: 30,
      COD_BARRAS: '07896094912977',
      COD_BARRAS_HOSPITALAR: '7896094999999',
      PRODUTO: 'PRODUTO HOSPITALAR TESTE',
      PROD_SALDO: 20,
      PROD_PRVENDA: 15,
      PROD_ATIVO: 'S'
    });
    const sessao = await iniciarSessao(base);

    // Bipando sem o zero à esquerda (EAN-13 vs GTIN-14)
    const bipZero = await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7896094912977', quantidade: 12 });
    assert.equal(bipZero.status, 200);
    assert.equal(bipZero.data.item.isUnknown, false);
    assert.equal(bipZero.data.item.descricao, 'PRODUTO HOSPITALAR TESTE');

    // Bipando pelo código hospitalar
    const bipHosp = await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7896094999999', quantidade: 5 });
    assert.equal(bipHosp.status, 200);
    assert.equal(bipHosp.data.item.isUnknown, false);
    assert.equal(bipHosp.data.item.descricao, 'PRODUTO HOSPITALAR TESTE');

    // Tentar cadastrar pelo código hospitalar deve recusar como já existente
    const dup = await requisitar(base, 'POST', '/produtos/cadastrar', {
      sessao_id: sessao, codigo_barras: '7896094999999', descricao: 'DUPLICADO TESTE', preco: 10, estoque: 5
    });
    assert.equal(dup.status, 400);

    // Remove segundo item para finalizar apenas o primeiro e validar o ajuste no PRODUTO_ID 30
    await requisitar(base, 'DELETE', '/item', { sessao_id: sessao, codigo_barras: '7896094999999' });
    const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(fim.status, 200);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 30).PROD_SALDO, 12);
  });

  it('rejeita bip com símbolo/tamanho > 14 e prioriza ativo + COD_BARRAS exato na finalização', async () => {
    mock.produtos.push(
      { PRODUTO_ID: 40, COD_BARRAS: '7896094910904', PRODUTO: 'ADOCANTE ATIVO EXATO', PROD_SALDO: 0, PROD_PRVENDA: 10, PROD_ATIVO: 'S' },
      { PRODUTO_ID: 41, COD_BARRAS: '17896094910901', COD_BARRAS_HOSPITALAR: '7896094910904', PRODUTO: 'ADOCANTE HOSPITALAR', PROD_SALDO: 0, PROD_PRVENDA: 10, PROD_ATIVO: 'S' },
      { PRODUTO_ID: 42, COD_BARRAS: '7896044952817', PRODUTO: 'GIOVANNA ATIVO', PROD_SALDO: 0, PROD_PRVENDA: 10, PROD_ATIVO: 'S' },
      { PRODUTO_ID: 43, COD_BARRAS: '7896044952817', PRODUTO: 'GIOVANNA INATIVO', PROD_SALDO: 4, PROD_PRVENDA: 10, PROD_ATIVO: 'N' }
    );
    const sessao = await iniciarSessao(base);

    // Bip inválido com "5*" colado deve falhar com 400 antes de entrar na sessão
    const invalido = await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '5*7899095203235', quantidade: 1 });
    assert.equal(invalido.status, 400);

    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7896094910904', quantidade: 8 });
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7896044952817', quantidade: 3 });

    const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(fim.status, 200);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 40).PROD_SALDO, 8);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 41).PROD_SALDO, 0);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 42).PROD_SALDO, 3);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 43).PROD_SALDO, 4);
  });
});

describe('modo de teste e cache', () => {
  let db, mock, server, base;
  before(async () => {
    db = criarBancoBase();
    mock = criarMockDigifarma();
    ({ server, base } = await subirServidor(db, mock));
  });
  after(() => server.close());

  it('modo de teste não cadastra produto no Digifarma nem no cache', async () => {
    const sessao = await iniciarSessao(base, true);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '555', quantidade: 3 });

    const cadastro = await requisitar(base, 'POST', '/produtos/cadastrar', {
      sessao_id: sessao, codigo_barras: '555', descricao: 'Simulado', preco: 9.9, estoque: 3
    });
    assert.equal(cadastro.status, 200);
    assert.equal(cadastro.data.simulated, true);
    assert.equal(mock.produtos.length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM digifarma_products_cache').get().n, 0);

    const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(fim.status, 200);
    assert.equal(mock.produtos.length, 0);
    assert.equal(mock.updates.length, 0);
  });

  it('sincronizar-cache preserva colunas fiscais e não apaga o cache', async () => {
    produto(mock, 1, '111', 20);
    db.prepare(`
      INSERT INTO digifarma_products_cache
        (codigo_barras, produto_id, descricao, estoque_atual, preco_venda, atualizado_em, ncm, cest, cst_pis, aliquota_st, promocao_vista)
      VALUES ('111', '1', 'ANTIGO', 5, 8, '2026-01-01', '30049099', '1300400', '01', 18.5, 'S')
    `).run();
    db.prepare(`
      INSERT INTO digifarma_products_cache (codigo_barras, produto_id, descricao, ncm)
      VALUES ('000', '99', 'FORA DO CATALOGO ATIVO', '12345678')
    `).run();

    const res = await requisitar(base, 'POST', '/sincronizar-cache', {});
    assert.equal(res.status, 200);
    assert.equal(res.data.count, 1);

    const linha = db.prepare('SELECT * FROM digifarma_products_cache WHERE codigo_barras = ?').get('111');
    assert.equal(linha.estoque_atual, 20);
    assert.equal(linha.ncm, '30049099');
    assert.equal(linha.cest, '1300400');
    assert.equal(linha.cst_pis, '01');
    assert.equal(linha.aliquota_st, 18.5);
    assert.equal(linha.promocao_vista, 'S');
    // Produto ausente do retorno não é apagado (sem DELETE geral).
    assert.ok(db.prepare('SELECT * FROM digifarma_products_cache WHERE codigo_barras = ?').get('000'));
  });

  it('catálogo vazio do Digifarma não apaga o cache local', async () => {
    mock.produtos = [];
    const res = await requisitar(base, 'POST', '/sincronizar-cache', {});
    assert.equal(res.status, 502);
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM digifarma_products_cache').get().n > 0);
  });
});

describe('permissões e migração', () => {
  it('rotas exigem admin; sem requireAdmin injetado, nega (fail-closed)', async () => {
    const db = criarBancoBase();
    const mock = criarMockDigifarma();
    const { server, base } = await subirServidor(db, mock);
    try {
      for (const [metodo, caminho, corpo] of [
        ['GET', '/status', undefined],
        ['POST', '/iniciar', {}],
        ['POST', '/bip', { sessao_id: 'x', codigo_barras: '1' }],
        ['POST', '/finalizar', { sessao_id: 'x' }],
        ['POST', '/resetar', { sessao_id: 'x' }],
        ['POST', '/sincronizar-cache', {}],
        ['POST', '/produtos/cadastrar', { codigo_barras: '1', descricao: 'X', preco: 1 }]
      ]) {
        const res = await requisitar(base, metodo, caminho, corpo, false);
        assert.equal(res.status, 403, `${metodo} ${caminho}`);
      }
    } finally {
      server.close();
    }

    const db2 = criarBancoBase();
    const semAdmin = await subirServidor(db2, mock, { semRequireAdmin: true });
    try {
      const res = await requisitar(semAdmin.base, 'POST', '/iniciar', {});
      assert.equal(res.status, 403);
    } finally {
      semAdmin.server.close();
    }
  });

  it('migração deduplica itens antigos somando contagens e cria índice único', async () => {
    const db = criarBancoBase();
    // Schema antigo, sem as colunas novas e com duplicidade real.
    db.exec(`
      CREATE TABLE sessoes_inventario (id TEXT PRIMARY KEY, data_inicio TEXT NOT NULL, data_fim TEXT, status TEXT NOT NULL);
      CREATE TABLE itens_inventariados (
        id TEXT PRIMARY KEY, sessao_id TEXT NOT NULL, codigo_barras TEXT NOT NULL,
        descricao TEXT NOT NULL, quantidade_contada INTEGER DEFAULT 1, data_hora_bip TEXT NOT NULL
      );
      CREATE TABLE vendas_durante_inventario (
        id TEXT PRIMARY KEY, sessao_id TEXT NOT NULL, codigo_barras TEXT NOT NULL,
        quantidade_vendida REAL NOT NULL, data_hora_venda TEXT NOT NULL
      );
      INSERT INTO sessoes_inventario VALUES ('inv_old', '2026-12-14T10:00:00Z', NULL, 'aberto');
      INSERT INTO itens_inventariados VALUES ('a', 'inv_old', '111', 'Produto Desconhecido', 2, '2026-12-14T10:05:00Z');
      INSERT INTO itens_inventariados VALUES ('b', 'inv_old', '111', 'PRODUTO CERTO', 3, '2026-12-14T10:10:00Z');
    `);

    const mock = criarMockDigifarma();
    const { server, base } = await subirServidor(db, mock);
    try {
      const linhas = db.prepare('SELECT * FROM itens_inventariados WHERE sessao_id = ?').all('inv_old');
      assert.equal(linhas.length, 1);
      assert.equal(linhas[0].quantidade_contada, 5);
      assert.equal(linhas[0].data_hora_bip, '2026-12-14T10:05:00Z'); // primeiro bip
      assert.equal(linhas[0].descricao, 'PRODUTO CERTO');
      const indices = db.prepare("PRAGMA index_list('itens_inventariados')").all();
      assert.ok(indices.some(i => i.unique === 1));

      const status = await requisitar(base, 'GET', '/status');
      assert.equal(status.data.active, true);
      assert.equal(status.data.items[0].quantidade_contada, 5);
    } finally {
      server.close();
    }
  });

  it('lookup externo tem timeout por fonte e não trava a tela', async () => {
    const db = criarBancoBase();
    const mock = criarMockDigifarma();
    const fetchTravado = () => new Promise(() => {}); // nunca responde
    const { server, base } = await subirServidor(db, mock, {
      fetch: fetchTravado,
      lookupTimeoutMs: 50
    });
    try {
      const inicio = Date.now();
      const res = await requisitar(base, 'GET', '/lookup?ean=789');
      assert.equal(res.data.success, false);
      assert.ok(Date.now() - inicio < 2000, 'lookup deveria desistir rápido pelo timeout');
    } finally {
      server.close();
    }
  });
});

function criarTabelasBelinha(db) {
  db.exec(`
    CREATE TABLE sales (
      id TEXT PRIMARY KEY,
      sale_date TEXT NOT NULL,
      sale_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'CONCLUIDA',
      created_at TEXT,
      digifarma_sync_status TEXT DEFAULT 'PENDENTE',
      digifarma_venda_id INTEGER
    );
    CREATE TABLE sale_items (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL,
      product_code TEXT NOT NULL,
      barcode TEXT,
      product_name TEXT NOT NULL,
      quantity REAL NOT NULL,
      is_cancelled INTEGER DEFAULT 0
    );
  `);
}

describe('integração BelinhaPDV sem duplicidade', () => {
  let db, mock, server, base;
  before(async () => {
    db = criarBancoBase();
    criarTabelasBelinha(db);
    mock = criarMockDigifarma();
    ({ server, base } = await subirServidor(db, mock));
  });
  after(() => server.close());

  it('não duplica venda do BelinhaPDV já sincronizada no Digifarma', async () => {
    produto(mock, 10, '7890000000010', 20, 'DIPIRONA');
    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7890000000010', quantidade: 10 });

    const bipDate = new Date(Date.now() - 60 * 60 * 1000);
    db.prepare('UPDATE itens_inventariados SET data_hora_bip = ?, data_hora_ultimo_bip = ? WHERE sessao_id = ?')
      .run(bipDate.toISOString(), bipDate.toISOString(), sessao);

    const vendaQuando = formatarDataFirebird(new Date(Date.now() - 30 * 60 * 1000));
    const [saleDate, saleTime] = vendaQuando.split(' ');

    // Mesma venda presente tanto no Digifarma (VENDA_NOTA_ID = 500) quanto no BelinhaPDV (SINCRONIZADO).
    mock.vendas.push({
      VENDA_NOTA_ID: 500,
      PRODUTO_ID: 10,
      VENDA_DATA_HORA: vendaQuando,
      QTD: 2,
      CANCELADO: 'N',
      CAIXA_ID: 1
    });
    db.prepare(`
      INSERT INTO sales (id, sale_date, sale_time, status, digifarma_sync_status, digifarma_venda_id)
      VALUES ('bel_sync_1', ?, ?, 'CONCLUIDA', 'SINCRONIZADO', 500)
    `).run(saleDate, saleTime);
    db.prepare(`
      INSERT INTO sale_items (id, sale_id, product_code, barcode, product_name, quantity, is_cancelled)
      VALUES ('si_sync_1', 'bel_sync_1', '10', '7890000000010', 'DIPIRONA', 2, 0)
    `).run();

    const status = await requisitar(base, 'GET', '/status');
    assert.equal(status.status, 200);
    assert.equal(status.data.items[0].quantidade_vendida, 2); // NÃO 4!
    assert.equal(status.data.items[0].vendas_digifarma, 2);
    assert.equal(status.data.items[0].vendas_belinha_pendentes, 0);
    assert.equal(status.data.pendencias_belinha_total, 0);

    const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(fim.status, 200);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 10).PROD_SALDO, 8); // 10 - 2
    assert.equal(fim.data.relatorio[0].vendas_periodo, 2);
  });

  it('venda pendente do BelinhaPDV aparece em /status e bloqueia finalização real para evitar baixa dupla', async () => {
    produto(mock, 11, '7890000000011', 20, 'PARACETAMOL');
    db.prepare(`
      INSERT INTO digifarma_products_cache (codigo_barras, produto_id, descricao, estoque_atual, preco_venda)
      VALUES ('7890000000011', '11', 'PARACETAMOL', 20, 12)
    `).run();

    const sessao = await iniciarSessao(base);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7890000000011', quantidade: 10 });

    const bipDate = new Date(Date.now() - 60 * 60 * 1000);
    db.prepare('UPDATE itens_inventariados SET data_hora_bip = ?, data_hora_ultimo_bip = ? WHERE sessao_id = ?')
      .run(bipDate.toISOString(), bipDate.toISOString(), sessao);

    const vendaQuando = formatarDataFirebird(new Date(Date.now() - 20 * 60 * 1000));
    const [saleDate, saleTime] = vendaQuando.split(' ');

    // 1 venda já no Digifarma (1 un) + 1 venda pendente no BelinhaPDV sem barcode (casada por product_code = '11', 3 un)
    mock.vendas.push({
      VENDA_NOTA_ID: 600,
      PRODUTO_ID: 11,
      VENDA_DATA_HORA: vendaQuando,
      QTD: 1,
      CANCELADO: 'N',
      CAIXA_ID: 1
    });
    db.prepare(`
      INSERT INTO sales (id, sale_date, sale_time, status, digifarma_sync_status, digifarma_venda_id)
      VALUES ('bel_pend_1', ?, ?, 'CONCLUIDA', 'PENDENTE', NULL)
    `).run(saleDate, saleTime);
    db.prepare(`
      INSERT INTO sale_items (id, sale_id, product_code, barcode, product_name, quantity, is_cancelled)
      VALUES ('si_pend_1', 'bel_pend_1', '11', NULL, 'PARACETAMOL', 3, 0)
    `).run();

    // Venda cancelada e item cancelado NÃO devem contar nem bloquear.
    db.prepare(`
      INSERT INTO sales (id, sale_date, sale_time, status, digifarma_sync_status, digifarma_venda_id)
      VALUES ('bel_canc_1', ?, ?, 'CANCELADA', 'PENDENTE', NULL)
    `).run(saleDate, saleTime);
    db.prepare(`
      INSERT INTO sale_items (id, sale_id, product_code, barcode, product_name, quantity, is_cancelled)
      VALUES ('si_canc_1', 'bel_canc_1', '11', '7890000000011', 'PARACETAMOL', 9, 0)
    `).run();
    db.prepare(`
      INSERT INTO sales (id, sale_date, sale_time, status, digifarma_sync_status, digifarma_venda_id)
      VALUES ('bel_item_canc_1', ?, ?, 'CONCLUIDA', 'PENDENTE', NULL)
    `).run(saleDate, saleTime);
    db.prepare(`
      INSERT INTO sale_items (id, sale_id, product_code, barcode, product_name, quantity, is_cancelled)
      VALUES ('si_item_canc_1', 'bel_item_canc_1', '11', '7890000000011', 'PARACETAMOL', 7, 1)
    `).run();

    const status = await requisitar(base, 'GET', '/status');
    assert.equal(status.status, 200);
    assert.equal(status.data.items[0].vendas_digifarma, 1);
    assert.equal(status.data.items[0].vendas_belinha_pendentes, 3);
    assert.equal(status.data.items[0].quantidade_vendida, 4);
    assert.equal(status.data.pendencias_belinha_total, 3);

    // Tentativa de finalizar no modo real deve retornar 409 sem alterar PROD_SALDO.
    const bloqueio = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(bloqueio.status, 409);
    assert.equal(bloqueio.data.code, 'BELINHA_SYNC_PENDENTE');
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 11).PROD_SALDO, 20);
    assert.equal(db.prepare('SELECT status FROM sessoes_inventario WHERE id = ?').get(sessao).status, 'aberto');

    // Simula a sincronização da venda pendente para o Digifarma.
    mock.vendas.push({
      VENDA_NOTA_ID: 601,
      PRODUTO_ID: 11,
      VENDA_DATA_HORA: vendaQuando,
      QTD: 3,
      CANCELADO: 'N',
      CAIXA_ID: 1
    });
    db.prepare(`
      UPDATE sales SET digifarma_sync_status = 'SINCRONIZADO', digifarma_venda_id = 601 WHERE id = 'bel_pend_1'
    `).run();

    const statusPosSync = await requisitar(base, 'GET', '/status');
    assert.equal(statusPosSync.data.items[0].vendas_digifarma, 4);
    assert.equal(statusPosSync.data.items[0].vendas_belinha_pendentes, 0);
    assert.equal(statusPosSync.data.items[0].quantidade_vendida, 4); // sem duplicar!

    const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
    assert.equal(fim.status, 200);
    assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 11).PROD_SALDO, 6); // 10 contados - 4 vendidos
  });

  it('fallback offline de /status inclui vendas locais do BelinhaPDV', async () => {
    const sessao = await iniciarSessao(base, true);
    await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7890000000010', quantidade: 10 });

    const bipDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
    db.prepare('UPDATE itens_inventariados SET data_hora_bip = ?, data_hora_ultimo_bip = ? WHERE sessao_id = ?')
      .run(bipDate.toISOString(), bipDate.toISOString(), sessao);

    mock.offline = true;
    const status = await requisitar(base, 'GET', '/status');
    mock.offline = false;

    assert.equal(status.status, 200);
    assert.equal(status.data.vendas_fonte, 'local-fallback');
    assert.equal(status.data.items[0].quantidade_vendida, 2);

    await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
  });
});

describe('arquivos fiscais (Receita / SPED Bloco H / CSV)', () => {
  it('gerarArquivoSpedBlocoH fecha todos os totalizadores e sanitiza pipes/acentos', () => {
    const dados = montarDadosInventarioFiscal({
      empresa: {
        cnpj: '47.378.578/0001-40',
        razao_social: 'Bela Farma Sul Ltda',
        nome_fantasia: 'Drogaria Bela Farma',
        inscricao_estadual: '0041234560089',
        municipio: 'JUIZ DE FORA',
        cod_municipio_ibge: '3136702',
        uf: 'MG',
        cep: '36033-000',
        logradouro: 'RUA PREVIDENCIARIOS',
        numero: '100',
        bairro: 'PREVIDENCIARIOS'
      },
      dataReferencia: '2026-12-31',
      motivo: '01',
      itens: [
        {
          codigo_item: '101',
          codigo_barras: '7891111111111',
          descricao: 'Dipirona | Sódiça 500mg',
          unidade: 'CX',
          ncm: '30049099',
          cest: '1300400',
          quantidade: 10,
          custo_unitario: 4.5,
          preco_venda: 12.9
        },
        {
          codigo_item: '102',
          codigo_barras: '7892222222222',
          descricao: 'Produto Sem NCM e Sem Custo',
          unidade: 'UND',
          ncm: '',
          cest: '',
          quantidade: 2,
          custo_unitario: 0,
          preco_venda: 15
        },
        {
          codigo_item: '103',
          codigo_barras: '7893333333333',
          descricao: 'Estoque Zero Ignorado',
          unidade: 'UND',
          ncm: '30049099',
          cest: '',
          quantidade: 0,
          custo_unitario: 5,
          preco_venda: 10
        }
      ]
    });

    assert.equal(dados.resumo.total_itens, 2);
    assert.equal(dados.resumo.valor_total_custo, 45);
    assert.equal(dados.resumo.alertas.sem_ncm, 1);
    assert.equal(dados.resumo.alertas.sem_custo, 1);

    const txt = gerarArquivoSpedBlocoH(dados);
    const linhas = txt.trim().split('\r\n');

    // Confere integridade de |9999|TOTAL|
    const reg9999 = linhas[linhas.length - 1].split('|');
    assert.equal(reg9999[1], '9999');
    assert.equal(Number(reg9999[2]), linhas.length);

    // Confere |0990| e |H990|
    const idx0990 = linhas.findIndex(l => l.startsWith('|0990|'));
    const idxH001 = linhas.findIndex(l => l.startsWith('|H001|'));
    const idxH990 = linhas.findIndex(l => l.startsWith('|H990|'));
    const idx9001 = linhas.findIndex(l => l.startsWith('|9001|'));
    const idx9990 = linhas.findIndex(l => l.startsWith('|9990|'));
    assert.equal(Number(linhas[idx0990].split('|')[2]), idx0990 + 1);
    assert.equal(Number(linhas[idxH990].split('|')[2]), idxH990 - idxH001 + 1);
    assert.equal(Number(linhas[idx9990].split('|')[2]), idx9990 - idx9001 + 2);

    // Confere H005 com data DDMMAAAA e soma exata
    const linhaH005 = linhas.find(l => l.startsWith('|H005|')).split('|');
    assert.equal(linhaH005[2], '31122026');
    assert.equal(linhaH005[3], '45,00');
    assert.equal(linhaH005[4], '01');

    // Nenhum campo com pipe extra ou acento na descrição 0200
    const linha0200 = linhas.find(l => l.startsWith('|0200|101|'));
    assert.ok(linha0200.includes('Dipirona Sodica 500mg'));

    // CSV fiscal
    const csv = gerarCsvInventarioFiscal(dados);
    assert.ok(csv.startsWith('\uFEFFData Referencia;'));
    assert.ok(csv.includes('30049099'));
    assert.ok(csv.includes('"TOTAL GERAL"'));

    // Modo somenteValidos = true remove itens que dariam erro no PVA (SEM_NCM, NCM_INVALIDO, SEM_CUSTO)
    const limpo = montarDadosInventarioFiscal({
      empresa: { cnpj: '47378578000140', razao_social: 'Bela Farma Sul Ltda', uf: 'MG', inscricao_estadual: '0041234560089', cod_municipio_ibge: '3136702' },
      dataReferencia: '2026-12-31',
      motivo: '01',
      somenteValidos: true,
      itens: [
        { codigo_item: '101', codigo_barras: '7891111111111', descricao: 'OK COM NCM E CUSTO', unidade: 'CX', ncm: '30049099', quantidade: 10, custo_unitario: 4.5, preco_venda: 12.9 },
        { codigo_item: '102', codigo_barras: '7892222222222', descricao: 'SEM NCM', unidade: 'UND', ncm: '', quantidade: 2, custo_unitario: 5, preco_venda: 15 },
        { codigo_item: '103', codigo_barras: '7893333333333', descricao: 'SEM CUSTO', unidade: 'UND', ncm: '30049099', quantidade: 3, custo_unitario: 0, preco_venda: 10 },
        { codigo_item: '104', codigo_barras: '', descricao: 'VALIDO SEM EAN', unidade: 'UND', ncm: '30049099', quantidade: 1, custo_unitario: 8, preco_venda: 20 }
      ]
    });
    assert.equal(limpo.resumo.total_itens, 2);
    assert.equal(limpo.resumo.total_excluidos, 2);
    assert.equal(limpo.resumo.valor_total_custo, 53); // (10*4.5) + (1*8)
    const spedLimpo = gerarArquivoSpedBlocoH(limpo);
    assert.ok(spedLimpo.includes('|H005|31122026|53,00|01|'));
    assert.ok(!spedLimpo.includes('SEM NCM'));
    assert.ok(!spedLimpo.includes('SEM CUSTO'));
    assert.ok(spedLimpo.includes('VALIDO SEM EAN'));
  });

  it('endpoints /sessoes, /fiscal/resumo e /fiscal/exportar funcionam e exigem admin', async () => {
    const db = criarBancoBase();
    db.exec(`
      CREATE TABLE fiscal_settings (
        id TEXT PRIMARY KEY,
        cnpj TEXT,
        razao_social TEXT,
        nome_fantasia TEXT,
        inscricao_estadual TEXT,
        municipio TEXT,
        cod_municipio_ibge TEXT,
        uf TEXT,
        cep TEXT,
        logradouro TEXT,
        numero TEXT,
        bairro TEXT
      );
      INSERT INTO fiscal_settings VALUES (
        'primary', '47378578000140', 'BELA FARMA SUL LTDA', 'DROGARIA BELA FARMA',
        '0041234560089', 'JUIZ DE FORA', '3136702', 'MG', '36033000',
        'RUA PREVIDENCIARIOS', '100', 'PREVIDENCIARIOS'
      );
    `);

    const mock = criarMockDigifarma();
    mock.produtos.push({
      PRODUTO_ID: 20, COD_BARRAS: '7890000000020', PRODUTO: 'LOSARTANA 50MG',
      PROD_UNIDADE: 'CX', PROD_SALDO: 15, PROD_PRVENDA: 18, PROD_CMV: 6.2,
      VALOR_ULT_COMPRA: 6.5, PROD_PRCOMPRA: 7, NCM: '30049099', CEST: '1300400', PROD_ATIVO: 'S'
    });
    mock.produtos.push({
      PRODUTO_ID: 21, COD_BARRAS: '7890000000021', PRODUTO: 'ZERADO',
      PROD_UNIDADE: 'UND', PROD_SALDO: 0, PROD_PRVENDA: 10, PROD_CMV: 5,
      NCM: '30049099', CEST: '', PROD_ATIVO: 'S'
    });

    const { server, base } = await subirServidor(db, mock);
    try {
      // Sem admin -> 403
      const negado = await requisitar(base, 'GET', '/fiscal/resumo', undefined, false);
      assert.equal(negado.status, 403);

      // Escopo estoque completo (só saldo > 0 -> 1 item)
      const resumo = await requisitar(base, 'GET', '/fiscal/resumo?escopo=estoque_completo&data_referencia=2026-12-31&motivo=01');
      assert.equal(resumo.status, 200);
      assert.equal(resumo.data.resumo.total_itens, 1);
      assert.equal(resumo.data.resumo.valor_total_custo, 93); // 15 * 6.20

      // Download SPED TXT
      const resSped = await fetch(`${base}/fiscal/exportar?formato=sped&escopo=estoque_completo&data_referencia=2026-12-31&motivo=01`, {
        headers: { 'x-admin': '1' }
      });
      assert.equal(resSped.status, 200);
      const spedTxt = await resSped.text();
      assert.ok(spedTxt.includes('|H005|31122026|93,00|01|'));
      assert.ok(spedTxt.includes('|H010|20|CX|15,000|6,20|93,00|0||||93,00|'));

      // Download CSV
      const resCsv = await fetch(`${base}/fiscal/exportar?formato=csv&escopo=estoque_completo&data_referencia=2026-12-31&motivo=01`, {
        headers: { 'x-admin': '1' }
      });
      assert.equal(resCsv.status, 200);
      const csvTxt = await resCsv.text();
      assert.ok(csvTxt.includes('LOSARTANA 50MG'));
      assert.ok(csvTxt.includes('30049099'));

      // Sessão finalizada e escopo=sessao + /sessoes
      const sessao = await iniciarSessao(base);
      await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7890000000020', quantidade: 12 });
      const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
      assert.equal(fim.status, 200);

      const sessoesRes = await requisitar(base, 'GET', '/sessoes');
      assert.equal(sessoesRes.status, 200);
      assert.equal(sessoesRes.data.sessoes.length, 1);

      const jsonSessao = await requisitar(base, 'GET', `/fiscal/exportar?formato=json&escopo=sessao&sessao_id=${sessao}&data_referencia=2026-12-31`);
      assert.equal(jsonSessao.status, 200);
      assert.equal(jsonSessao.data.itens.length, 1);
      assert.equal(jsonSessao.data.itens[0].quantidade, 12);
      assert.equal(jsonSessao.data.resumo.valor_total_custo, 74.4); // 12 * 6.20

      // Busca por nome na barra do inventário (/buscar-produto)
      db.prepare(`
        INSERT INTO digifarma_products_cache (codigo_barras, produto_id, descricao, estoque_atual, preco_venda)
        VALUES ('7890000000020', '20', 'LOSARTANA 50MG', 12, 18)
      `).run();
      const busca = await requisitar(base, 'GET', '/buscar-produto?q=losartana%2050');
      assert.equal(busca.status, 200);
      assert.equal(busca.data.items.length, 1);
      assert.equal(busca.data.items[0].codigo_barras, '7890000000020');
      assert.equal(busca.data.items[0].descricao, 'LOSARTANA 50MG');
    } finally {
      server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #59: Cache local por computador, junção idempotente e trava de finalização
// ---------------------------------------------------------------------------
describe('Inventário — cache local por computador e trava de finalização (Issue #59)', () => {
  it('bloqueia finalizar com cache aberto, soma dois PCs, garante idempotência e preserva menor bip', async () => {
    const db = criarBancoBase();
    const mock = criarMockDigifarma();
    mock.produtos.push({
      PRODUTO_ID: 501,
      COD_BARRAS: '7895000000501',
      PRODUTO: 'DIPIRONA 500MG 10CP',
      PROD_SALDO: 10,
      PROD_PRVENDA: 8.5,
      PROD_ATIVO: 'S'
    });
    mock.produtos.push({
      PRODUTO_ID: 502,
      COD_BARRAS: '7895000000502',
      PRODUTO: 'PARACETAMOL 750MG',
      PROD_SALDO: 5,
      PROD_PRVENDA: 9.0,
      PROD_ATIVO: 'S'
    });

    const { server, base } = await subirServidor(db, mock);
    try {
      const sessao = await iniciarSessao(base);

      // 1. Dois computadores registram cache aberto
      const reg1 = await requisitar(base, 'POST', '/cache/registrar', {
        sessao_id: sessao,
        terminal_id: 'term_pc_01',
        terminal_nome: 'Balcão 1',
        usuario_nome: 'Maria',
        itens_estimados: 2,
        unidades_estimadas: 7
      });
      assert.equal(reg1.status, 200);
      assert.equal(reg1.data.caches_pendentes_count, 1);

      const reg2 = await requisitar(base, 'POST', '/cache/registrar', {
        sessao_id: sessao,
        terminal_id: 'term_pc_02',
        terminal_nome: 'Caixa 2',
        usuario_nome: 'João',
        itens_estimados: 1,
        unidades_estimadas: 4
      });
      assert.equal(reg2.status, 200);
      assert.equal(reg2.data.caches_pendentes_count, 2);

      // 2. Finalizar deve bloquear com 409 CACHES_PENDENTES listando os dois PCs
      const bloq1 = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
      assert.equal(bloq1.status, 409);
      assert.equal(bloq1.data.code, 'CACHES_PENDENTES');
      assert.equal(bloq1.data.caches_pendentes.length, 2);
      assert.ok(bloq1.data.error.includes('Balcão 1'));
      assert.ok(bloq1.data.error.includes('Caixa 2'));

      // 3. PC-1 envia contagem (produto 501 contado às 10:00 com 3 un e 502 com 2 un)
      const envio1 = await requisitar(base, 'POST', '/cache/enviar', {
        sessao_id: sessao,
        terminal_id: 'term_pc_01',
        terminal_nome: 'Balcão 1',
        idempotency_key: 'batch_pc1_0001',
        itens: [
          {
            codigo_barras: '7895000000501',
            descricao: 'DIPIRONA 500MG 10CP',
            quantidade: 3,
            data_hora_bip: '2026-12-30T13:00:00.000Z',
            data_hora_ultimo_bip: '2026-12-30T13:01:00.000Z'
          },
          {
            codigo_barras: '7895000000502',
            descricao: 'PARACETAMOL 750MG',
            quantidade: 2,
            data_hora_bip: '2026-12-30T13:02:00.000Z',
            data_hora_ultimo_bip: '2026-12-30T13:02:00.000Z'
          }
        ]
      });
      assert.equal(envio1.status, 200);
      assert.equal(envio1.data.duplicado, false);
      assert.equal(envio1.data.itens_mesclados, 2);
      assert.equal(envio1.data.unidades_mescladas, 5);
      assert.equal(envio1.data.caches_pendentes_count, 1);

      // 4. Reenvio idempotente do PC-1 não duplica quantidades
      const envio1Dup = await requisitar(base, 'POST', '/cache/enviar', {
        sessao_id: sessao,
        terminal_id: 'term_pc_01',
        terminal_nome: 'Balcão 1',
        idempotency_key: 'batch_pc1_0001',
        itens: [
          {
            codigo_barras: '7895000000501',
            descricao: 'DIPIRONA 500MG 10CP',
            quantidade: 3,
            data_hora_bip: '2026-12-30T13:00:00.000Z'
          }
        ]
      });
      assert.equal(envio1Dup.status, 200);
      assert.equal(envio1Dup.data.duplicado, true);

      // 5. PC-2 ainda pendente -> continua bloqueando finalizar
      const bloq2 = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
      assert.equal(bloq2.status, 409);
      assert.equal(bloq2.data.code, 'CACHES_PENDENTES');
      assert.equal(bloq2.data.caches_pendentes.length, 1);
      assert.equal(bloq2.data.caches_pendentes[0].terminal_nome, 'Caixa 2');

      // 6. PC-2 envia contagem do mesmo produto 501 (4 un, bip MAIS CEDO: 12:55 UTC)
      const envio2 = await requisitar(base, 'POST', '/cache/enviar', {
        sessao_id: sessao,
        terminal_id: 'term_pc_02',
        terminal_nome: 'Caixa 2',
        idempotency_key: 'batch_pc2_0001',
        itens: [
          {
            codigo_barras: '7895000000501',
            descricao: 'DIPIRONA 500MG 10CP',
            quantidade: 4,
            data_hora_bip: '2026-12-30T12:55:00.000Z',
            data_hora_ultimo_bip: '2026-12-30T13:10:00.000Z'
          }
        ]
      });
      assert.equal(envio2.status, 200);
      assert.equal(envio2.data.caches_pendentes_count, 0);

      // Confere soma (3 + 4 = 7) e menor primeiro bip preservado (12:55)
      const status = await requisitar(base, 'GET', '/status');
      assert.equal(status.status, 200);
      const item501 = status.data.items.find(i => i.codigo_barras === '7895000000501');
      assert.equal(item501.quantidade_contada, 7);
      assert.equal(item501.data_hora_bip, '2026-12-30T12:55:00.000Z');
      assert.equal(item501.data_hora_ultimo_bip, '2026-12-30T13:10:00.000Z');

      // 7. Heartbeat vazio de um terminal já enviado NÃO rebloqueia a sessão
      const hbVazio = await requisitar(base, 'POST', '/cache/registrar', {
        sessao_id: sessao,
        terminal_id: 'term_pc_01',
        terminal_nome: 'Balcão 1',
        itens_estimados: 0,
        unidades_estimadas: 0
      });
      assert.equal(hbVazio.status, 200);
      assert.equal(hbVazio.data.caches_pendentes_count, 0);

      // 8. Finalização agora libera e sincroniza corretamente
      const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
      assert.equal(fim.status, 200);
      assert.equal(fim.data.success, true);
      assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 501).PROD_SALDO, 7);
      assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 502).PROD_SALDO, 2);
    } finally {
      server.close();
    }
  });

  it('exige confirmação e motivo para descartar cache e depois libera finalização', async () => {
    const db = criarBancoBase();
    const mock = criarMockDigifarma();
    mock.produtos.push({
      PRODUTO_ID: 601,
      COD_BARRAS: '7896000000601',
      PRODUTO: 'IBUPROFENO 400MG',
      PROD_SALDO: 10,
      PROD_PRVENDA: 12,
      PROD_ATIVO: 'S'
    });

    const { server, base } = await subirServidor(db, mock);
    try {
      const sessao = await iniciarSessao(base);
      await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7896000000601', quantidade: 6 });
      await requisitar(base, 'POST', '/cache/registrar', {
        sessao_id: sessao,
        terminal_id: 'term_travado',
        terminal_nome: 'PC Estoque',
        itens_estimados: 5,
        unidades_estimadas: 12
      });

      // Sem confirmado=true -> 400
      const semConf = await requisitar(base, 'POST', '/cache/descartar', {
        sessao_id: sessao,
        terminal_id: 'term_travado',
        motivo: 'Travou sem rede',
        confirmado: false
      });
      assert.equal(semConf.status, 400);

      // Sem motivo -> 400
      const semMotivo = await requisitar(base, 'POST', '/cache/descartar', {
        sessao_id: sessao,
        terminal_id: 'term_travado',
        motivo: 'x',
        confirmado: true
      });
      assert.equal(semMotivo.status, 400);

      // Descarte válido -> libera finalizar
      const desc = await requisitar(base, 'POST', '/cache/descartar', {
        sessao_id: sessao,
        terminal_id: 'term_travado',
        motivo: 'Computador travou e contagem foi refeita no Caixa 1',
        confirmado: true
      });
      assert.equal(desc.status, 200);
      assert.equal(desc.data.cache.status, 'descartado');
      assert.equal(desc.data.caches_pendentes_count, 0);

      const fim = await requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
      assert.equal(fim.status, 200);
      assert.equal(mock.produtos.find(p => p.PRODUTO_ID === 601).PROD_SALDO, 6);
    } finally {
      server.close();
    }
  });

  it('recusa bip e envio de cache durante finalização em andamento (409 FINALIZACAO_EM_ANDAMENTO)', async () => {
    const db = criarBancoBase();
    const mock = criarMockDigifarma();
    mock.atrasoConexaoMs = 120;
    mock.produtos.push({
      PRODUTO_ID: 701,
      COD_BARRAS: '7897000000701',
      PRODUTO: 'NEOSALDINA 20DRG',
      PROD_SALDO: 10,
      PROD_PRVENDA: 20,
      PROD_ATIVO: 'S'
    });

    const { server, base } = await subirServidor(db, mock);
    try {
      const sessao = await iniciarSessao(base);
      await requisitar(base, 'POST', '/bip', { sessao_id: sessao, codigo_barras: '7897000000701', quantidade: 3 });

      const promFinalizar = requisitar(base, 'POST', '/finalizar', { sessao_id: sessao });
      await new Promise(r => setTimeout(r, 25));

      const bipDurante = await requisitar(base, 'POST', '/bip', {
        sessao_id: sessao,
        codigo_barras: '7897000000701',
        quantidade: 1
      });
      assert.equal(bipDurante.status, 409);
      assert.equal(bipDurante.data.code, 'FINALIZACAO_EM_ANDAMENTO');

      const envioDurante = await requisitar(base, 'POST', '/cache/enviar', {
        sessao_id: sessao,
        terminal_id: 'term_mid',
        idempotency_key: 'batch_mid_0001',
        itens: [{ codigo_barras: '7897000000701', quantidade: 1 }]
      });
      assert.equal(envioDurante.status, 409);
      assert.equal(envioDurante.data.code, 'FINALIZACAO_EM_ANDAMENTO');

      const fim = await promFinalizar;
      assert.equal(fim.status, 200);
    } finally {
      server.close();
    }
  });
});
