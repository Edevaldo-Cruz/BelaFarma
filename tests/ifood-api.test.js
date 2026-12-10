/**
 * tests/ifood-api.test.js
 *
 * Issue #20 — iFood Direto (Fase 1): Cliente OAuth2, modo Dry-Run, schema
 * SQLite e testes offline:
 * backend/services/ifood-api.service.js
 * backend/services/ifood-schema.js
 * backend/ifood-direct-endpoints.js (validação de config via schema)
 *
 * Testes unitários isolados, 100% offline (sem credenciais reais nem chamadas
 * ao iFood): o `fetch` é injetável (`fetchImpl`), o relógio (`nowImpl`) e o
 * `sleep` (`sleepImpl`) também. Nenhum teste abre o banco real.
 *
 * Como rodar só esta suíte:
 *   npm run test:ifood
 *   node --experimental-strip-types --test tests/ifood-api.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - cache e renovação preventiva do token OAuth2 (~60s antes de expiresIn);
 *  - erro claro sem credenciais fora do dry-run; token sintético em dry-run;
 *  - refresh automático em `401` (1 refresh e 1 nova tentativa);
 *  - retry com backoff em `429` e `503` (respeitando `Retry-After`) e falha
 *    rápida em `400`/`404` (sem retry);
 *  - garantia estrita de que `dryRun: true` nunca chama `fetchImpl` em
 *    escritas (e que leituras continuam chamando);
 *  - métodos de catálogo: caminhos montados e validação de argumentos;
 *  - persistência/migração das 3 tabelas em SQLite `:memory:` e validação do
 *    seed de `ifood_config` (inclui índice UNIQUE em `ean` e validação do
 *    patch de config).
 *
 * Os testes de SQLite precisam do better-sqlite3 do backend; se ele não for
 * resolvido neste ambiente, são pulados com aviso (mesmo padrão de
 * tests/ruptura-critica.test.js e tests/asymmetric-pricing.test.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const ifoodApi = require('../backend/services/ifood-api.service.js');
const ifoodSchema = require('../backend/services/ifood-schema.js');

const { IfoodApiClient, criarIfoodClient, DEFAULT_BASE_URL, TOKEN_PATH } = ifoodApi;
const {
  criarTabelasIfood,
  garantirSeedIfoodConfig,
  obterIfoodConfig,
  validarPatchIfoodConfig
} = ifoodSchema;

let Database = null;
try {
  Database = require('../backend/node_modules/better-sqlite3');
} catch (errBackend) {
  try {
    Database = require('better-sqlite3');
  } catch (errRoot) {
    Database = null;
  }
}

// ---------------------------------------------------------------------------
// Utilidades de teste (fetch mockado, relógio e sleep falsos).
// ---------------------------------------------------------------------------

function respostaMock({ status = 200, corpo = {}, cabecalhos = {} } = {}) {
  const texto = typeof corpo === 'string' ? corpo : JSON.stringify(corpo);
  return {
    status,
    headers: {
      get: (nome) => {
        const chave = String(nome).toLowerCase();
        return cabecalhos[chave] ?? null;
      }
    },
    json: async () => JSON.parse(texto),
    text: async () => texto
  };
}

function respostaToken(accessToken, expiresIn = 3600) {
  return respostaMock({ status: 200, corpo: { accessToken, tokenType: 'Bearer', expiresIn } });
}

/**
 * Cria um fetch mockado a partir de um roteiro: cada chamada consome a
 * próxima entrada (resposta fixa ou função (chamada, n) => resposta).
 * Devolve `{ fetchImpl, chamadas }`.
 */
function criarFetchMock(roteiro) {
  const chamadas = [];
  const fetchImpl = async (url, init = {}) => {
    chamadas.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    const proxima = roteiro[Math.min(chamadas.length - 1, roteiro.length - 1)];
    return typeof proxima === 'function' ? proxima(chamadas[chamadas.length - 1], chamadas.length) : proxima;
  };
  return { fetchImpl, chamadas };
}

/** Relógio falso controlável. */
function criarRelogio(inicio = 1_700_000_000_000) {
  let agora = inicio;
  return {
    nowImpl: () => agora,
    avancar: (ms) => {
      agora += ms;
    }
  };
}

/** Sleep falso que só registra os atrasos (não espera de verdade). */
function criarSleepFalso() {
  const atrasos = [];
  return {
    atrasos,
    sleepImpl: async (ms) => {
      atrasos.push(ms);
    }
  };
}

function criarCliente(opcoes = {}) {
  const relogio = opcoes.relogio || criarRelogio();
  const sono = opcoes.sono || criarSleepFalso();
  const cliente = new IfoodApiClient({
    baseUrl: 'https://merchant-api.ifood.com.br',
    dryRun: opcoes.dryRun !== undefined ? opcoes.dryRun : true,
    fetchImpl: opcoes.fetchImpl,
    sleepImpl: sono.sleepImpl,
    nowImpl: relogio.nowImpl,
    maxAttempts: opcoes.maxAttempts !== undefined ? opcoes.maxAttempts : 3,
    retryBaseMs: opcoes.retryBaseMs !== undefined ? opcoes.retryBaseMs : 200,
    clientId: opcoes.clientId,
    clientSecret: opcoes.clientSecret
  });
  return { cliente, relogio, sono };
}

function salvarERestaurarEnv() {
  const salvo = {
    IFOOD_CLIENT_ID: process.env.IFOOD_CLIENT_ID,
    IFOOD_CLIENT_SECRET: process.env.IFOOD_CLIENT_SECRET,
    IFOOD_API_BASE_URL: process.env.IFOOD_API_BASE_URL
  };
  delete process.env.IFOOD_CLIENT_ID;
  delete process.env.IFOOD_CLIENT_SECRET;
  delete process.env.IFOOD_API_BASE_URL;
  return () => {
    for (const [chave, valor] of Object.entries(salvo)) {
      if (valor === undefined) delete process.env[chave];
      else process.env[chave] = valor;
    }
  };
}

// ---------------------------------------------------------------------------
// getAccessToken — cache e renovação preventiva.
// ---------------------------------------------------------------------------

describe('getAccessToken — cache e renovação preventiva do token OAuth2', () => {
  it('usa o token em cache sem novo HTTP (2 chamadas, 1 fetch)', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([respostaToken('tok-1', 3600)]);
      const { cliente } = criarCliente({
        fetchImpl,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      assert.equal(await cliente.getAccessToken(), 'tok-1');
      assert.equal(await cliente.getAccessToken(), 'tok-1');
      assert.equal(chamadas.length, 1);
      assert.equal(chamadas[0].url, `${DEFAULT_BASE_URL}${TOKEN_PATH}`);
      assert.equal(chamadas[0].method, 'POST');
    } finally {
      restaurarEnv();
    }
  });

  it('não renova enquanto faltar mais de 60s para expirar', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([respostaToken('tok-1', 3600)]);
      const relogio = criarRelogio();
      const { cliente } = criarCliente({
        fetchImpl,
        relogio,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      await cliente.getAccessToken();
      relogio.avancar(3600 * 1000 - 61 * 1000); // falta 61s: ainda válido
      assert.equal(await cliente.getAccessToken(), 'tok-1');
      assert.equal(chamadas.length, 1);
    } finally {
      restaurarEnv();
    }
  });

  it('renova ~60s antes de expirar (falta 59s → novo fetch)', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([
        respostaToken('tok-1', 3600),
        respostaToken('tok-2', 3600)
      ]);
      const relogio = criarRelogio();
      const { cliente } = criarCliente({
        fetchImpl,
        relogio,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      assert.equal(await cliente.getAccessToken(), 'tok-1');
      relogio.avancar(3600 * 1000 - 59 * 1000); // falta 59s: dentro da margem
      assert.equal(await cliente.getAccessToken(), 'tok-2');
      assert.equal(chamadas.length, 2);
    } finally {
      restaurarEnv();
    }
  });

  it('forceRefresh ignora o cache', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([
        respostaToken('tok-1', 3600),
        respostaToken('tok-2', 3600)
      ]);
      const { cliente } = criarCliente({
        fetchImpl,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      assert.equal(await cliente.getAccessToken(), 'tok-1');
      assert.equal(await cliente.getAccessToken({ forceRefresh: true }), 'tok-2');
      assert.equal(chamadas.length, 2);
    } finally {
      restaurarEnv();
    }
  });

  it('envia grantType=client_credentials no corpo do token', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([respostaToken('tok-1', 3600)]);
      const { cliente } = criarCliente({
        fetchImpl,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      await cliente.getAccessToken();
      const params = new URLSearchParams(chamadas[0].body);
      assert.equal(params.get('grantType'), 'client_credentials');
      assert.equal(params.get('clientId'), 'id-teste');
      assert.equal(params.get('clientSecret'), 'segredo-teste');
    } finally {
      restaurarEnv();
    }
  });

  it('erro claro sem credenciais fora do dry-run', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([respostaToken('tok-1', 3600)]);
      const { cliente } = criarCliente({ fetchImpl, dryRun: false });
      await assert.rejects(() => cliente.getAccessToken(), /IFOOD_CLIENT_ID/);
      assert.equal(chamadas.length, 0);
    } finally {
      restaurarEnv();
    }
  });

  it('em dry-run sem credenciais usa token sintético sem HTTP', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([respostaToken('tok-1', 3600)]);
      const { cliente } = criarCliente({ fetchImpl, dryRun: true });
      assert.equal(await cliente.getAccessToken(), 'dry-run-token');
      assert.equal(chamadas.length, 0);
    } finally {
      restaurarEnv();
    }
  });

  it('falha do endpoint de token lança erro com o status', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl } = criarFetchMock([
        respostaMock({ status: 400, corpo: { error: 'invalid_client' } })
      ]);
      const { cliente } = criarCliente({
        fetchImpl,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      await assert.rejects(() => cliente.getAccessToken(), /400/);
    } finally {
      restaurarEnv();
    }
  });
});

// ---------------------------------------------------------------------------
// request — 401 com 1 refresh.
// ---------------------------------------------------------------------------

describe('request — refresh automático em 401 (1 tentativa)', () => {
  it('401 → refresh do token → 200, com 1 refresh só', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([
        respostaToken('tok-1', 3600), // token inicial
        respostaMock({ status: 401, corpo: { error: 'unauthorized' } }), // GET 401
        respostaToken('tok-2', 3600), // refresh
        respostaMock({ status: 200, corpo: [{ id: 'cat-1' }] }) // GET 200
      ]);
      const { cliente } = criarCliente({
        fetchImpl,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      const resultado = await cliente.listarCatalogos('merchant-1');
      assert.deepEqual(resultado, [{ id: 'cat-1' }]);
      assert.equal(chamadas.length, 4);
      const chamadasToken = chamadas.filter((c) => c.url.endsWith(TOKEN_PATH));
      assert.equal(chamadasToken.length, 2);
      const ultimoGet = chamadas[3];
      assert.equal(ultimoGet.headers.Authorization, 'Bearer tok-2');
    } finally {
      restaurarEnv();
    }
  });

  it('segundo 401 seguido não dispara outro refresh (erro com status 401)', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([
        respostaToken('tok-1', 3600),
        respostaMock({ status: 401, corpo: {} }),
        respostaToken('tok-2', 3600),
        respostaMock({ status: 401, corpo: {} })
      ]);
      const { cliente } = criarCliente({
        fetchImpl,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      await assert.rejects(() => cliente.listarCatalogos('merchant-1'), (erro) => {
        assert.equal(erro.status, 401);
        return true;
      });
      const chamadasToken = chamadas.filter((c) => c.url.endsWith(TOKEN_PATH));
      assert.equal(chamadasToken.length, 2); // inicial + 1 refresh, nada mais
    } finally {
      restaurarEnv();
    }
  });
});

// ---------------------------------------------------------------------------
// request — retry 429/503 e falha rápida 4xx.
// ---------------------------------------------------------------------------

describe('request — retry com backoff em 429/503 e falha rápida em 4xx', () => {
  it('429 com Retry-After: espera o valor do cabeçalho e tenta de novo', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([
        respostaMock({ status: 429, corpo: {}, cabecalhos: { 'retry-after': '2' } }),
        respostaMock({ status: 200, corpo: { ok: true } })
      ]);
      const { cliente, sono } = criarCliente({ fetchImpl, dryRun: true });
      const resultado = await cliente.listarCatalogos('merchant-1');
      assert.deepEqual(resultado, { ok: true });
      assert.equal(chamadas.length, 2);
      assert.deepEqual(sono.atrasos, [2000]);
    } finally {
      restaurarEnv();
    }
  });

  it('503 sem Retry-After: backoff exponencial 200ms, 400ms', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([
        respostaMock({ status: 503, corpo: {} }),
        respostaMock({ status: 503, corpo: {} }),
        respostaMock({ status: 200, corpo: { ok: true } })
      ]);
      const { cliente, sono } = criarCliente({ fetchImpl, dryRun: true });
      const resultado = await cliente.listarCatalogos('merchant-1');
      assert.deepEqual(resultado, { ok: true });
      assert.equal(chamadas.length, 3);
      assert.deepEqual(sono.atrasos, [200, 400]);
    } finally {
      restaurarEnv();
    }
  });

  it('503 persistente esgota as tentativas e lança erro com status', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 503, corpo: {} })]);
      const { cliente, sono } = criarCliente({ fetchImpl, dryRun: true, maxAttempts: 3 });
      await assert.rejects(() => cliente.listarCatalogos('merchant-1'), (erro) => {
        assert.equal(erro.status, 503);
        return true;
      });
      assert.equal(chamadas.length, 3);
      assert.deepEqual(sono.atrasos, [200, 400]);
    } finally {
      restaurarEnv();
    }
  });

  it('400 falha rápido, sem retry (1 chamada)', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 400, corpo: {} })]);
      const { cliente } = criarCliente({ fetchImpl, dryRun: true });
      await assert.rejects(() => cliente.listarCatalogos('merchant-1'), (erro) => {
        assert.equal(erro.status, 400);
        return true;
      });
      assert.equal(chamadas.length, 1);
    } finally {
      restaurarEnv();
    }
  });

  it('404 falha rápido, sem retry (1 chamada)', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 404, corpo: {} })]);
      const { cliente } = criarCliente({ fetchImpl, dryRun: true });
      await assert.rejects(() => cliente.listarItensCatalogo('merchant-1', 'cat-1'), (erro) => {
        assert.equal(erro.status, 404);
        return true;
      });
      assert.equal(chamadas.length, 1);
    } finally {
      restaurarEnv();
    }
  });
});

// ---------------------------------------------------------------------------
// dryRun — escritas nunca chamam fetchImpl.
// ---------------------------------------------------------------------------

describe('dryRun — escritas nunca chamam fetchImpl', () => {
  it('POST/PUT/PATCH/DELETE em dryRun retornam simulado sem HTTP', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 200, corpo: {} })]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const resultado = await cliente.request({ method, path: '/catalog/v1.0/teste', body: { a: 1 } });
      assert.deepEqual(resultado, {
        dryRun: true,
        simulated: true,
        method,
        path: '/catalog/v1.0/teste',
        payload: { a: 1 }
      });
    }
    assert.equal(chamadas.length, 0);
  });

  it('atualizarPrecoItem/Estoque/Status em dryRun são simulados sem HTTP', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 200, corpo: {} })]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    const preco = await cliente.atualizarPrecoItem('merchant-1', {
      catalogId: 'cat-1',
      itemId: 'item-1',
      price: 19.9
    });
    assert.equal(preco.dryRun, true);
    assert.equal(preco.simulated, true);
    assert.equal(preco.method, 'PATCH');
    assert.ok(preco.path.includes('/merchants/merchant-1/catalogs/cat-1/items/item-1/price'));
    assert.deepEqual(preco.payload, { price: 19.9 });

    const estoque = await cliente.atualizarEstoqueItem('merchant-1', {
      catalogId: 'cat-1',
      itemId: 'item-1',
      stock: 5
    });
    assert.equal(estoque.dryRun, true);
    assert.deepEqual(estoque.payload, { stock: 5 });

    const status = await cliente.atualizarStatusItem('merchant-1', {
      catalogId: 'cat-1',
      itemId: 'item-1',
      status: 'UNAVAILABLE'
    });
    assert.equal(status.dryRun, true);
    assert.deepEqual(status.payload, { status: 'UNAVAILABLE' });

    assert.equal(chamadas.length, 0);
  });

  it('leitura (GET) em dryRun chama o fetch normalmente', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([
      respostaMock({ status: 200, corpo: [{ id: 'cat-1' }] })
    ]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    const resultado = await cliente.listarCatalogos('merchant-1');
    assert.deepEqual(resultado, [{ id: 'cat-1' }]);
    assert.equal(chamadas.length, 1);
    assert.equal(chamadas[0].method, 'GET');
  });

  it('com dryRun: false, escrita chama o fetch (com token real mockado)', async () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const { fetchImpl, chamadas } = criarFetchMock([
        respostaToken('tok-1', 3600),
        respostaMock({ status: 200, corpo: { updated: true } })
      ]);
      const { cliente } = criarCliente({
        fetchImpl,
        dryRun: false,
        clientId: 'id-teste',
        clientSecret: 'segredo-teste'
      });
      const resultado = await cliente.atualizarPrecoItem('merchant-1', {
        catalogId: 'cat-1',
        itemId: 'item-1',
        price: 19.9
      });
      assert.deepEqual(resultado, { updated: true });
      assert.equal(chamadas.length, 2); // token + PATCH
      assert.equal(chamadas[1].method, 'PATCH');
    } finally {
      restaurarEnv();
    }
  });
});

// ---------------------------------------------------------------------------
// Métodos de catálogo — caminhos e validação.
// ---------------------------------------------------------------------------

describe('métodos de catálogo — caminhos e validação de argumentos', () => {
  it('listarCatalogos monta o caminho do merchant', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 200, corpo: [] })]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    await cliente.listarCatalogos('merchant-1');
    assert.ok(chamadas[0].url.endsWith('/catalog/v1.0/merchants/merchant-1/catalogs'));
  });

  it('listarItensCatalogo monta o caminho do catálogo', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 200, corpo: [] })]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    await cliente.listarItensCatalogo('merchant-1', 'cat-9');
    assert.ok(chamadas[0].url.endsWith('/catalog/v1.0/merchants/merchant-1/catalogs/cat-9/items'));
  });

  it('listarCatalogos sem merchantId lança erro antes de qualquer HTTP', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 200, corpo: [] })]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    await assert.rejects(() => cliente.listarCatalogos(''), /merchantId/);
    assert.equal(chamadas.length, 0);
  });

  it('listarItensCatalogo sem catalogId lança erro', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 200, corpo: [] })]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    await assert.rejects(() => cliente.listarItensCatalogo('merchant-1', ''), /catalogId/);
    assert.equal(chamadas.length, 0);
  });

  it('atualizarPrecoItem exige price >= 0', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 200, corpo: {} })]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    await assert.rejects(
      () => cliente.atualizarPrecoItem('merchant-1', { catalogId: 'c', itemId: 'i', price: -1 }),
      /price/
    );
    await assert.rejects(
      () => cliente.atualizarPrecoItem('merchant-1', { catalogId: 'c', itemId: 'i' }),
      /price/
    );
    assert.equal(chamadas.length, 0);
  });

  it('atualizarEstoqueItem exige stock inteiro >= 0', async () => {
    const { fetchImpl, chamadas } = criarFetchMock([respostaMock({ status: 200, corpo: {} })]);
    const { cliente } = criarCliente({ fetchImpl, dryRun: true });
    await assert.rejects(
      () => cliente.atualizarEstoqueItem('merchant-1', { catalogId: 'c', itemId: 'i', stock: -2 }),
      /stock/
    );
    await assert.rejects(
      () => cliente.atualizarEstoqueItem('merchant-1', { catalogId: 'c', itemId: 'i', stock: 1.5 }),
      /stock/
    );
    assert.equal(chamadas.length, 0);
  });

  it('criarIfoodClient devolve um IfoodApiClient com dryRun padrão true', () => {
    const restaurarEnv = salvarERestaurarEnv();
    try {
      const cliente = criarIfoodClient({ fetchImpl: async () => respostaMock({}) });
      assert.ok(cliente instanceof IfoodApiClient);
      assert.equal(cliente.dryRun, true);
      assert.equal(cliente.getConfig().baseUrl, DEFAULT_BASE_URL);
      assert.equal(cliente.getConfig().temCredenciais, false);
    } finally {
      restaurarEnv();
    }
  });
});

// ---------------------------------------------------------------------------
// Schema SQLite — persistência/migração das 3 tabelas em :memory:.
// ---------------------------------------------------------------------------

describe('schema SQLite — 3 tabelas, seed e validação de ifood_config', { skip: !Database }, () => {
  function abrirBancoMemoria() {
    const db = new Database(':memory:');
    criarTabelasIfood(db);
    garantirSeedIfoodConfig(db);
    return db;
  }

  it('cria ifood_config, ifood_catalog_map e ifood_sync_log', () => {
    const db = abrirBancoMemoria();
    try {
      const tabelas = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ifood_%'")
        .all()
        .map((r) => r.name)
        .sort();
      assert.deepEqual(tabelas, ['ifood_catalog_map', 'ifood_config', 'ifood_sync_log']);
    } finally {
      db.close();
    }
  });

  it('seed da linha primary: enabled=0, dry_run=1', () => {
    const db = abrirBancoMemoria();
    try {
      const linha = obterIfoodConfig(db);
      assert.equal(linha.id, 'primary');
      assert.equal(linha.enabled, 0);
      assert.equal(linha.dry_run, 1);
      assert.equal(linha.markup_ifood_pct, 0);
      assert.equal(linha.estoque_minimo_seguranca, 1);
      assert.equal(linha.sync_interval_min, 5);
    } finally {
      db.close();
    }
  });

  it('garantirSeedIfoodConfig é idempotente (não duplica a linha)', () => {
    const db = abrirBancoMemoria();
    try {
      assert.equal(garantirSeedIfoodConfig(db), false);
      const total = db.prepare('SELECT COUNT(*) AS n FROM ifood_config').get().n;
      assert.equal(total, 1);
    } finally {
      db.close();
    }
  });

  it('criarTabelasIfood é idempotente (2ª execução não apaga dados)', () => {
    const db = abrirBancoMemoria();
    try {
      db.prepare('INSERT INTO ifood_sync_log (dry_run, trigger_source) VALUES (1, ?)').run('teste');
      criarTabelasIfood(db);
      const total = db.prepare('SELECT COUNT(*) AS n FROM ifood_sync_log').get().n;
      assert.equal(total, 1);
    } finally {
      db.close();
    }
  });

  it('ean tem índice UNIQUE (duplicado falha) e product_code tem índice', () => {
    const db = abrirBancoMemoria();
    try {
      db.prepare(
        "INSERT INTO ifood_catalog_map (id, product_code, ean) VALUES ('a', 'P1', '789000000001')"
      ).run();
      assert.throws(() =>
        db
          .prepare("INSERT INTO ifood_catalog_map (id, product_code, ean) VALUES ('b', 'P2', '789000000001')")
          .run()
      );
      const indices = db
        .prepare("SELECT name, [unique] AS unico FROM pragma_index_list('ifood_catalog_map')")
        .all();
      const nomes = indices.map((i) => i.name);
      assert.ok(nomes.includes('idx_ifood_catalog_map_ean'));
      assert.ok(nomes.includes('idx_ifood_catalog_map_product_code'));
      const indiceEan = indices.find((i) => i.name === 'idx_ifood_catalog_map_ean');
      assert.equal(indiceEan.unico, 1);
    } finally {
      db.close();
    }
  });

  it('ifood_sync_log aceita registro com contadores padrão', () => {
    const db = abrirBancoMemoria();
    try {
      const info = db
        .prepare("INSERT INTO ifood_sync_log (started_at, dry_run, trigger_source) VALUES (?, 1, 'manual')")
        .run(new Date().toISOString());
      const linha = db.prepare('SELECT * FROM ifood_sync_log WHERE id = ?').get(info.lastInsertRowid);
      assert.equal(linha.items_checked, 0);
      assert.equal(linha.items_updated, 0);
      assert.equal(linha.errors_count, 0);
    } finally {
      db.close();
    }
  });

  it('validarPatchIfoodConfig aceita patch válido e normaliza booleanos', () => {
    const patch = validarPatchIfoodConfig({
      enabled: true,
      dry_run: false,
      markup_ifood_pct: 12.5,
      estoque_minimo_seguranca: 2,
      sync_interval_min: 10,
      merchant_id: 'merchant-1'
    });
    assert.deepEqual(patch, {
      enabled: 1,
      dry_run: 0,
      markup_ifood_pct: 12.5,
      estoque_minimo_seguranca: 2,
      sync_interval_min: 10,
      merchant_id: 'merchant-1'
    });
  });

  it('validarPatchIfoodConfig rejeita valores fora das regras', () => {
    assert.throws(() => validarPatchIfoodConfig({ markup_ifood_pct: -1 }), /markup_ifood_pct/);
    assert.throws(() => validarPatchIfoodConfig({ estoque_minimo_seguranca: -1 }), /estoque_minimo_seguranca/);
    assert.throws(() => validarPatchIfoodConfig({ estoque_minimo_seguranca: 1.5 }), /estoque_minimo_seguranca/);
    assert.throws(() => validarPatchIfoodConfig({ sync_interval_min: 0 }), /sync_interval_min/);
    assert.throws(() => validarPatchIfoodConfig({ enabled: 2 }), /enabled/);
    assert.throws(() => validarPatchIfoodConfig({ campo_qualquer: 1 }), /desconhecido/);
    assert.throws(() => validarPatchIfoodConfig({}), /nenhum campo/);
    assert.throws(() => validarPatchIfoodConfig(null), /objeto/);
  });
});

if (!Database) {
  console.warn(
    '[tests/ifood-api.test.js] better-sqlite3 não resolvido — testes de schema SQLite pulados.'
  );
}
