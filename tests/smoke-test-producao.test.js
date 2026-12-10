/**
 * tests/smoke-test-producao.test.js
 *
 * Issue #26 — QA Produção: Smoke Test pós-deploy (somente leitura).
 * Testes unitários 100% offline do núcleo de scripts/smoke-test-producao.cjs,
 * com fetchImpl mockado (nenhuma requisição real, nunca contra produção).
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/smoke-test-producao.test.js
 *
 * Cobertura:
 *  - cenário tudo PASS (todos os módulos respondem como esperado);
 *  - cenário CIFS indisponível: NF-e vira WARN (mirror_disponivel: false);
 *  - cenário 502 no frontend e 500 no caixa: FAIL + exit code 1;
 *  - 401/403 no caixa sem token: WARN (não FAIL);
 *  - BelaPed com pedido aguardando confirmação manual e pedido travado
 *    há mais de 15 min: WARN com a contagem (não FAIL);
 *  - garantia estática: o script nunca usa método diferente de GET e
 *    nunca referencia escrita, automação de compra ou limpeza de carrinho.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { runSmokeTest, renderReport } = require('../scripts/smoke-test-producao.cjs');

const AGORA = Date.parse('2026-12-10T12:00:00-03:00');
const BASE = 'https://smoke-test.invalid';

/** Resposta mock no formato mínimo usado pelo script (status + text()). */
function mockRes(status, corpo) {
  return {
    status,
    text: async () => (corpo === undefined ? '' : JSON.stringify(corpo))
  };
}

/** fetchImpl mockado a partir de um mapa caminho -> { status, corpo } ou função. */
function criarFetchMock(mapa, registro = null) {
  return async (url, opts) => {
    if (registro) registro.push({ url, method: opts && opts.method, headers: opts && opts.headers });
    const caminho = new URL(url).pathname + new URL(url).search;
    const entrada = mapa[caminho] ?? mapa[new URL(url).pathname];
    if (typeof entrada === 'function') return entrada(url, opts);
    if (!entrada) return mockRes(404, { error: 'rota nao mapeada no mock' });
    return mockRes(entrada.status, entrada.corpo);
  };
}

/** Mapa "tudo certo" — todos os módulos PASS. */
function mapaTudoPass() {
  return {
    '/version.json': { status: 200, corpo: { version: '1.2.6', build: 'a77d0246' } },
    '/': { status: 200, corpo: undefined },
    '/api/pricing-engine/rules': {
      status: 200,
      corpo: { success: true, data: { margensAbc: { alvo: { A: 0.35, B: 0.3, C: 0.25 }, minima: { A: 0.2, B: 0.18, C: 0.15 } } } }
    },
    '/api/pricing-engine/margens-abc': {
      status: 200,
      corpo: { success: true, data: { alvo: { A: 0.35, B: 0.3, C: 0.25 }, minima: { A: 0.2, B: 0.18, C: 0.15 } } }
    },
    '/api/pricing-engine/pricing-state?limit=5': {
      status: 200,
      corpo: { success: true, data: [{ produto: 'X' }], pagination: { totalItems: 1 } }
    },
    '/api/erp/invoices?limit=5': {
      status: 200,
      corpo: {
        success: true,
        count: 2,
        data: [
          { id: 1, digifarma_xml_mirrored: 1, digifarma_xml_mirror_error: null },
          { id: 2, digifarma_xml_mirrored: 0, digifarma_xml_mirror_error: 'XML nao encontrado' }
        ]
      }
    },
    '/api/erp/invoices/xml-mirror-resumo': {
      status: 200,
      corpo: { success: true, total: 10, espelhadas: 8, mirror_disponivel: true, mirror_base_dir: '/mnt/digifarma-xml-nfe-entrada' }
    },
    '/api/belaped/pedidos': {
      status: 200,
      corpo: {
        success: true,
        pedidos: [
          { id: 1, status: 'CONCLUIDO', distribuidora: 'Panpharma', created_at: '2026-12-10T11:00:00-03:00' }
        ],
        totais_por_distribuidora: { Panpharma: 100 }
      }
    },
    '/api/erp/estoque/ruptura-critica?curva=A&limit=10': {
      status: 200,
      corpo: { success: true, itens: [{ produtoId: 1 }], total: 1, resumo: { rupturaTotal: 1, critico3d: 0, atencao7d: 0, perdaDiariaTotal: 12.5 } }
    },
    '/api/cash-closings': { status: 200, corpo: { success: true, data: [{ id: 1 }] } }
  };
}

function statusDe(relatorio, id) {
  return relatorio.modulos.find((m) => m.id === id).status;
}

test('cenário tudo PASS: todos os módulos PASS, exit code 0', async () => {
  const registro = [];
  const relatorio = await runSmokeTest({
    baseUrl: BASE,
    authToken: 'token-mock',
    fetchImpl: criarFetchMock(mapaTudoPass(), registro),
    agoraMs: AGORA
  });
  assert.equal(relatorio.exitCode, 0);
  assert.deepEqual(relatorio.resumo, { pass: 6, warn: 0, fail: 0 });
  for (const modulo of relatorio.modulos) {
    assert.equal(modulo.status, 'PASS', `módulo ${modulo.id} deveria ser PASS: ${modulo.detalhe}`);
    assert.equal(typeof modulo.latenciaMs, 'number');
    assert.ok(modulo.latenciaMs >= 0);
  }
  // Somente GET, sempre com Authorization quando há token.
  assert.ok(registro.length > 0);
  for (const chamada of registro) {
    assert.equal(chamada.method, 'GET', `chamada para ${chamada.url} deveria usar GET`);
    assert.equal(chamada.headers.Authorization, 'Bearer token-mock');
  }
  // Saída --json é JSON válido e carrega o mesmo resumo.
  const json = JSON.parse(renderReport(relatorio, { json: true }));
  assert.equal(json.exitCode, 0);
  assert.equal(json.modulos.length, 6);
  // Saída em tabela menciona cada módulo e o resumo.
  const tabela = renderReport(relatorio);
  assert.match(tabela, /6 PASS, 0 WARN, 0 FAIL/);
});

test('cenário CIFS indisponível: NF-e vira WARN, demais PASS, exit code 0', async () => {
  const mapa = mapaTudoPass();
  mapa['/api/erp/invoices/xml-mirror-resumo'] = {
    status: 200,
    corpo: {
      success: true, total: 10, espelhadas: 0,
      mirror_disponivel: false,
      mirror_motivo_indisponivel: 'pasta /mnt/digifarma-xml-nfe-entrada nao montada'
    }
  };
  const relatorio = await runSmokeTest({ baseUrl: BASE, fetchImpl: criarFetchMock(mapa), agoraMs: AGORA });
  assert.equal(statusDe(relatorio, 'nfe'), 'WARN');
  assert.match(relatorio.modulos.find((m) => m.id === 'nfe').detalhe, /nao montada/);
  assert.equal(relatorio.exitCode, 0);
  assert.deepEqual(relatorio.resumo, { pass: 5, warn: 1, fail: 0 });
});

test('cenário 502 no frontend e 500 no caixa: FAIL nos dois, exit code 1', async () => {
  const mapa = mapaTudoPass();
  mapa['/version.json'] = { status: 502, corpo: { error: 'Bad Gateway' } };
  mapa['/'] = { status: 502, corpo: undefined };
  mapa['/api/cash-closings'] = { status: 500, corpo: { error: 'erro interno' } };
  const relatorio = await runSmokeTest({ baseUrl: BASE, fetchImpl: criarFetchMock(mapa), agoraMs: AGORA });
  assert.equal(statusDe(relatorio, 'frontend'), 'FAIL');
  assert.match(relatorio.modulos.find((m) => m.id === 'frontend').detalhe, /502/);
  assert.equal(statusDe(relatorio, 'caixa'), 'FAIL');
  assert.equal(relatorio.exitCode, 1);
  assert.equal(relatorio.resumo.fail, 2);
});

test('caixa sem token com 401/403: WARN, não FAIL', async () => {
  const mapa = mapaTudoPass();
  mapa['/api/cash-closings'] = { status: 401, corpo: { error: 'nao autorizado' } };
  const relatorio = await runSmokeTest({ baseUrl: BASE, fetchImpl: criarFetchMock(mapa), agoraMs: AGORA });
  assert.equal(statusDe(relatorio, 'caixa'), 'WARN');
  assert.match(relatorio.modulos.find((m) => m.id === 'caixa').detalhe, /401\/403 sem token/);
  assert.equal(relatorio.exitCode, 0);
});

test('BelaPed com pedido aguardando confirmação manual e travado > 15 min: WARN com contagem', async () => {
  const mapa = mapaTudoPass();
  mapa['/api/belaped/pedidos'] = {
    status: 200,
    corpo: {
      success: true,
      pedidos: [
        { id: 1, status: 'AGUARDANDO_CONFIRMACAO_MANUAL', distribuidora: 'Panpharma', created_at: '2026-12-10T11:50:00-03:00' },
        { id: 2, status: 'EM_ANDAMENTO', distribuidora: 'Santa Cruz', created_at: '2026-12-10T11:30:00-03:00' },
        { id: 3, status: 'EM_ANDAMENTO', distribuidora: 'Servimed', created_at: '2026-12-10T11:58:00-03:00' }
      ],
      totais_por_distribuidora: {}
    }
  };
  const relatorio = await runSmokeTest({ baseUrl: BASE, fetchImpl: criarFetchMock(mapa), agoraMs: AGORA });
  assert.equal(statusDe(relatorio, 'belaped'), 'WARN');
  const detalhe = relatorio.modulos.find((m) => m.id === 'belaped').detalhe;
  assert.match(detalhe, /1 aguardando confirmacao manual/);
  assert.match(detalhe, /1 em andamento ha mais de 15 min/);
  assert.equal(relatorio.exitCode, 0);
});

test('precificação sem margensAbc e ruptura sem estrutura: FAIL', async () => {
  const mapa = mapaTudoPass();
  mapa['/api/pricing-engine/rules'] = { status: 200, corpo: { success: true, data: {} } };
  mapa['/api/erp/estoque/ruptura-critica?curva=A&limit=10'] = { status: 200, corpo: { success: true, data: [] } };
  const relatorio = await runSmokeTest({ baseUrl: BASE, fetchImpl: criarFetchMock(mapa), agoraMs: AGORA });
  assert.equal(statusDe(relatorio, 'precificacao'), 'FAIL');
  assert.equal(statusDe(relatorio, 'ruptura'), 'FAIL');
  assert.equal(relatorio.exitCode, 1);
});

test('sem BELAFARMA_URL o núcleo rejeita a execução', async () => {
  await assert.rejects(
    () => runSmokeTest({ baseUrl: '', fetchImpl: criarFetchMock(mapaTudoPass()) }),
    /BELAFARMA_URL é obrigatória/
  );
});

test('garantia estática: o script só usa GET e nunca referencia escrita, automação de compra ou limpeza de carrinho', () => {
  const caminhoScript = path.join(__dirname, '..', 'scripts', 'smoke-test-producao.cjs');
  const fonte = fs.readFileSync(caminhoScript, 'utf8');

  // Nenhum método de escrita pode aparecer no código (nem em comentário).
  assert.doesNotMatch(fonte, /\b(POST|PUT|PATCH|DELETE)\b/);
  // Nenhuma referência a automação de compra, limpeza de carrinho ou rota de compra.
  assert.doesNotMatch(fonte, /limparCarrinho/i);
  assert.doesNotMatch(fonte, /comprar-carrinho/i);
  assert.doesNotMatch(fonte, /belaped-robot/i);
  assert.doesNotMatch(fonte, /robot/i);
  // Toda chamada de rede usa explicitamente method: 'GET'.
  const metodos = [...fonte.matchAll(/method:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(metodos.length > 0, 'o script deveria declarar o método das chamadas');
  assert.ok(metodos.every((m) => m === 'GET'), `métodos encontrados: ${metodos.join(', ')}`);
  // Nenhuma credencial embutida: o token só vem de env/flag.
  assert.doesNotMatch(fonte, /192\.168\.1\.70/);
  assert.doesNotMatch(fonte, /app\.drogariabelafarma\.com\.br/);
});
