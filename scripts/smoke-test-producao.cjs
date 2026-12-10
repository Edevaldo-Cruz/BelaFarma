#!/usr/bin/env node
/**
 * scripts/smoke-test-producao.cjs
 *
 * Issue #26 — QA Produção: Smoke Test pós-deploy (100% SOMENTE LEITURA).
 *
 * Verifica em produção todas as entregas mergeadas até o momento
 * (PRs #1, #2, #3, #5, #9, #10, #15, #16, #17, #19 e #21) e emite um
 * relatório objetivo PASS / WARN / FAIL por módulo.
 *
 * GARANTIA DE SOMENTE LEITURA:
 *  - O script faz exclusivamente requisições com o método GET.
 *  - Nunca grava no banco, nunca dispara automação de compra, nunca
 *    chama rota de escrita nem limpa carrinho de distribuidora.
 *
 * Uso (executado pelo Antigravity / Edevaldo APÓS o merge, contra produção):
 *   BELAFARMA_URL=<url-da-instalacao> npm run smoke:prod
 *   BELAFARMA_URL=<url-da-instalacao> BELAFARMA_AUTH_TOKEN=<token> npm run smoke:prod -- --json
 *
 * Variáveis de ambiente:
 *   BELAFARMA_URL         (obrigatória) base da instalação a verificar.
 *                         Não há valor padrão: o script só roda quando a
 *                         URL é informada explicitamente por quem executa.
 *   BELAFARMA_AUTH_TOKEN  (opcional) token Bearer enviado no cabeçalho
 *                         Authorization quando o endpoint exigir auth.
 *
 * Flags:
 *   --json   emite o relatório completo em JSON em vez da tabela.
 *   --url <u> / --token <t>  sobrescrevem as variáveis de ambiente.
 *
 * Exit code: 0 quando não há nenhum FAIL; 1 quando há ao menos um FAIL;
 * 2 quando faltam argumentos / a URL é inválida.
 *
 * 100% offline nos testes: o núcleo runSmokeTest aceita um fetchImpl
 * injetável (ver tests/smoke-test-producao.test.js). Este arquivo NUNCA
 * deve ser executado contra produção durante o desenvolvimento.
 */

'use strict';

const MODULES = [
  { id: 'frontend', nome: 'Frontend / Versao' },
  { id: 'precificacao', nome: 'Precificacao Assimetrica & Margens ABC' },
  { id: 'nfe', nome: 'NF-e Entrada & Espelhamento XML Digifarma' },
  { id: 'belaped', nome: 'BelaPed Pedidos & Resolucao Manual' },
  { id: 'ruptura', nome: 'Estoque Ruptura Critica Curva A/B' },
  { id: 'caixa', nome: 'Fechamento de Caixa ao vivo' }
];

const TRAVADO_MINUTOS = 15;

/** Monta o cabeçalho Authorization quando há token. */
function montarHeaders(authToken) {
  const headers = { Accept: 'application/json' };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  return headers;
}

/** Extrai o corpo JSON de uma resposta, tolerando corpo vazio ou texto. */
async function lerJson(res) {
  const texto = await res.text();
  if (!texto) return null;
  try {
    return JSON.parse(texto);
  } catch {
    return { _texto: texto };
  }
}

/**
 * Faz um GET e devolve { status, ok, corpo, ms }.
 * Qualquer exceção de rede vira { status: 0, erro } para o chamador decidir.
 */
async function requisitar(fetchImpl, url, headers) {
  const inicio = Date.now();
  try {
    const res = await fetchImpl(url, { method: 'GET', headers });
    const corpo = await lerJson(res);
    return { status: res.status, ok: res.status >= 200 && res.status < 300, corpo, ms: Date.now() - inicio };
  } catch (err) {
    return { status: 0, ok: false, corpo: null, erro: err && err.message ? err.message : String(err), ms: Date.now() - inicio };
  }
}

function resultado(id, status, detalhe, ms) {
  return { id, status, detalhe, latenciaMs: ms };
}

function piorStatus(a, b) {
  const ordem = { PASS: 0, WARN: 1, FAIL: 2 };
  return ordem[a] >= ordem[b] ? a : b;
}

/** Desempacota { success, data } ou usa o corpo direto. */
function desembrulhar(corpo) {
  if (corpo && typeof corpo === 'object' && 'data' in corpo) return corpo.data;
  return corpo;
}

/** (a) Frontend / versão: GET /version.json e GET / sem 502. */
async function checarFrontend(baseUrl, fetchImpl, headers) {
  const inicio = Date.now();
  const versao = await requisitar(fetchImpl, `${baseUrl}/version.json`, headers);
  if (!versao.ok) {
    return resultado('frontend', 'FAIL', versao.status === 0
      ? `GET /version.json sem resposta (${versao.erro || 'rede indisponivel'})`
      : `GET /version.json retornou HTTP ${versao.status}`, Date.now() - inicio);
  }
  const corpoVersao = desembrulhar(versao.corpo) || {};
  const temVersao = corpoVersao.version || corpoVersao.build || corpoVersao.commit || corpoVersao.versao;
  if (!temVersao) {
    return resultado('frontend', 'FAIL', 'GET /version.json respondeu 200 mas sem campo de versao/build/commit', Date.now() - inicio);
  }
  const raiz = await requisitar(fetchImpl, `${baseUrl}/`, headers);
  if (raiz.status === 502 || raiz.status === 503 || raiz.status === 0) {
    return resultado('frontend', 'FAIL', raiz.status === 0
      ? `GET / sem resposta (${raiz.erro || 'rede indisponivel'})`
      : `GET / retornou HTTP ${raiz.status} (frontend fora do ar)`, Date.now() - inicio);
  }
  if (!raiz.ok) {
    return resultado('frontend', 'FAIL', `GET / retornou HTTP ${raiz.status}`, Date.now() - inicio);
  }
  return resultado('frontend', 'PASS',
    `version.json ok (${temVersao}) e / servido sem 502`, Date.now() - inicio);
}

/** (b) Precificação Assimétrica & Margens ABC (PRs #9 e #16). */
async function checarPrecificacao(baseUrl, fetchImpl, headers) {
  const inicio = Date.now();
  let status = 'PASS';
  const detalhes = [];

  const rules = await requisitar(fetchImpl, `${baseUrl}/api/pricing-engine/rules`, headers);
  if (!rules.ok) {
    return resultado('precificacao', rules.status === 401 || rules.status === 403 ? 'WARN' : 'FAIL',
      `GET /api/pricing-engine/rules retornou HTTP ${rules.status}${rules.status === 0 ? ` (${rules.erro || 'sem resposta'})` : ''}`,
      Date.now() - inicio);
  }
  const dadosRules = desembrulhar(rules.corpo) || {};
  if (!dadosRules.margensAbc) {
    status = 'FAIL';
    detalhes.push('rules sem o campo margensAbc');
  }

  const margens = await requisitar(fetchImpl, `${baseUrl}/api/pricing-engine/margens-abc`, headers);
  if (!margens.ok) {
    return resultado('precificacao', margens.status === 401 || margens.status === 403 ? 'WARN' : 'FAIL',
      `GET /api/pricing-engine/margens-abc retornou HTTP ${margens.status}`, Date.now() - inicio);
  }
  const dadosMargens = desembrulhar(margens.corpo) || {};
  const alvo = dadosMargens.alvo || dadosMargens;
  const curvasValidas = ['A', 'B', 'C'].every(
    (c) => typeof alvo[c] === 'number' && alvo[c] > 0 && alvo[c] < 1
  );
  if (!curvasValidas) {
    status = 'FAIL';
    detalhes.push('margens-abc sem curvas A/B/C validas (alvo em fracao 0..1)');
  }

  const state = await requisitar(fetchImpl, `${baseUrl}/api/pricing-engine/pricing-state?limit=5`, headers);
  if (!state.ok) {
    return resultado('precificacao', state.status === 401 || state.status === 403 ? 'WARN' : 'FAIL',
      `GET /api/pricing-engine/pricing-state retornou HTTP ${state.status}`, Date.now() - inicio);
  }
  const dadosState = desembrulhar(state.corpo);
  if (!Array.isArray(dadosState)) {
    status = 'FAIL';
    detalhes.push('pricing-state nao retornou lista de estados');
  }

  if (detalhes.length === 0) detalhes.push('rules com margensAbc, margens-abc A/B/C validas, pricing-state ok');
  return resultado('precificacao', status, detalhes.join('; '), Date.now() - inicio);
}

/** (c) NF-e Entrada & Espelhamento XML Digifarma (PRs #3 e #19). */
async function checarNfe(baseUrl, fetchImpl, headers) {
  const inicio = Date.now();
  let status = 'PASS';
  const detalhes = [];

  const invoices = await requisitar(fetchImpl, `${baseUrl}/api/erp/invoices?limit=5`, headers);
  if (!invoices.ok) {
    return resultado('nfe', invoices.status === 401 || invoices.status === 403 ? 'WARN' : 'FAIL',
      `GET /api/erp/invoices retornou HTTP ${invoices.status}${invoices.status === 0 ? ` (${invoices.erro || 'sem resposta'})` : ''}`,
      Date.now() - inicio);
  }
  const lista = desembrulhar(invoices.corpo);
  if (Array.isArray(lista) && lista.length > 0) {
    const semCampos = lista.filter(
      (n) => !('digifarma_xml_mirrored' in n) || !('digifarma_xml_mirror_error' in n)
    );
    if (semCampos.length > 0) {
      status = 'FAIL';
      detalhes.push(`${semCampos.length}/${lista.length} nota(s) sem os campos digifarma_xml_mirrored/digifarma_xml_mirror_error`);
    } else {
      const espelhadas = lista.filter((n) => n.digifarma_xml_mirrored).length;
      detalhes.push(`${lista.length} nota(s) com campos de espelhamento (${espelhadas} espelhada(s))`);
    }
  } else {
    detalhes.push('nenhuma nota retornada (lista vazia); campos de espelhamento nao verificaveis');
  }

  const resumo = await requisitar(fetchImpl, `${baseUrl}/api/erp/invoices/xml-mirror-resumo`, headers);
  if (!resumo.ok) {
    return resultado('nfe', resumo.status === 401 || resumo.status === 403 ? 'WARN' : 'FAIL',
      `GET /api/erp/invoices/xml-mirror-resumo retornou HTTP ${resumo.status}`, Date.now() - inicio);
  }
  const dadosResumo = desembrulhar(resumo.corpo) || {};
  if (dadosResumo.mirror_disponivel === false) {
    status = piorStatus(status, 'WARN');
    detalhes.push(`espelhamento indisponivel: ${dadosResumo.mirror_motivo_indisponivel || 'montagem CIFS /mnt/digifarma-xml-nfe-entrada inativa'}`);
  } else if (dadosResumo.mirror_disponivel === true) {
    detalhes.push(`espelhamento disponivel (total ${dadosResumo.total ?? '?'}, espelhadas ${dadosResumo.espelhadas ?? '?'})`);
  }

  return resultado('nfe', status, detalhes.join('; '), Date.now() - inicio);
}

/** (d) BelaPed Pedidos & Resolução Manual (PRs #2 e #17). */
async function checarBelaped(baseUrl, fetchImpl, headers, agoraMs) {
  const inicio = Date.now();
  const resp = await requisitar(fetchImpl, `${baseUrl}/api/belaped/pedidos`, headers);
  if (!resp.ok) {
    return resultado('belaped', resp.status === 401 || resp.status === 403 ? 'WARN' : 'FAIL',
      `GET /api/belaped/pedidos retornou HTTP ${resp.status}${resp.status === 0 ? ` (${resp.erro || 'sem resposta'})` : ''}`,
      Date.now() - inicio);
  }
  const corpo = resp.corpo || {};
  const pedidos = Array.isArray(corpo.pedidos) ? corpo.pedidos : (Array.isArray(corpo) ? corpo : null);
  if (!pedidos) {
    return resultado('belaped', 'FAIL', 'GET /api/belaped/pedidos nao retornou lista de pedidos', Date.now() - inicio);
  }
  const aguardando = pedidos.filter((p) => p.status === 'AGUARDANDO_CONFIRMACAO_MANUAL');
  const travados = pedidos.filter((p) => {
    if (p.status !== 'EM_ANDAMENTO') return false;
    const criado = Date.parse(p.created_at || p.criado_em || '');
    return Number.isFinite(criado) && (agoraMs - criado) > TRAVADO_MINUTOS * 60 * 1000;
  });
  if (aguardando.length > 0 || travados.length > 0) {
    return resultado('belaped', 'WARN',
      `${pedidos.length} pedido(s) listados; ${aguardando.length} aguardando confirmacao manual, ${travados.length} em andamento ha mais de ${TRAVADO_MINUTOS} min`,
      Date.now() - inicio);
  }
  return resultado('belaped', 'PASS', `${pedidos.length} pedido(s) listados; nenhum aguardando confirmacao manual nem travado`, Date.now() - inicio);
}

/** (e) Estoque — Ruptura Crítica Curva A/B (PR #21). */
async function checarRuptura(baseUrl, fetchImpl, headers) {
  const inicio = Date.now();
  const resp = await requisitar(fetchImpl, `${baseUrl}/api/erp/estoque/ruptura-critica?curva=A&limit=10`, headers);
  if (!resp.ok) {
    return resultado('ruptura', resp.status === 401 || resp.status === 403 ? 'WARN' : 'FAIL',
      `GET /api/erp/estoque/ruptura-critica retornou HTTP ${resp.status}${resp.status === 0 ? ` (${resp.erro || 'sem resposta'})` : ''}`,
      Date.now() - inicio);
  }
  const corpo = resp.corpo || {};
  // O endpoint devolve { itens, resumo } (campo "itens", em português).
  const itens = Array.isArray(corpo.items) ? corpo.items : corpo.itens;
  if (!Array.isArray(itens) || typeof corpo.resumo !== 'object' || corpo.resumo === null) {
    return resultado('ruptura', 'FAIL', 'GET /api/erp/estoque/ruptura-critica nao retornou a estrutura { itens, resumo }', Date.now() - inicio);
  }
  return resultado('ruptura', 'PASS', `${itens.length} item(ns) em ruptura critica curva A; resumo ok`, Date.now() - inicio);
}

/** (f) Fechamento de Caixa ao vivo (PR #1) — somente leitura. */
async function checarCaixa(baseUrl, fetchImpl, headers, temToken) {
  const inicio = Date.now();
  const resp = await requisitar(fetchImpl, `${baseUrl}/api/cash-closings`, headers);
  if (resp.status === 401 || resp.status === 403) {
    return resultado('caixa', 'WARN',
      temToken
        ? 'GET /api/cash-closings retornou 401/403 mesmo com token (verificar permissao do token)'
        : 'GET /api/cash-closings retornou 401/403 sem token (endpoint exige admin; rode com BELAFARMA_AUTH_TOKEN)',
      Date.now() - inicio);
  }
  if (!resp.ok) {
    return resultado('caixa', 'FAIL',
      `GET /api/cash-closings retornou HTTP ${resp.status}${resp.status === 0 ? ` (${resp.erro || 'sem resposta'})` : ''}`,
      Date.now() - inicio);
  }
  const lista = desembrulhar(resp.corpo);
  const total = Array.isArray(lista) ? lista.length : '?';
  return resultado('caixa', 'PASS', `fechamento de caixa respondeu sem erro 500 (${total} registro(s) listados)`, Date.now() - inicio);
}

const CHECAGENS = {
  frontend: checarFrontend,
  precificacao: checarPrecificacao,
  nfe: checarNfe,
  belaped: checarBelaped,
  ruptura: checarRuptura,
  caixa: checarCaixa
};

/**
 * Núcleo do smoke test (testável offline com fetchImpl mockado).
 * @param {object} opts
 * @param {string} opts.baseUrl  base da instalação (sem barra final)
 * @param {string} [opts.authToken]
 * @param {function} [opts.fetchImpl]  fetch(url, { method: 'GET', headers })
 * @param {number} [opts.agoraMs]  instante de referência (testes)
 */
async function runSmokeTest({ baseUrl, authToken = '', fetchImpl = globalThis.fetch, agoraMs = Date.now() } = {}) {
  if (!baseUrl || typeof baseUrl !== 'string') {
    throw new Error('BELAFARMA_URL é obrigatória (informe a base da instalação a verificar).');
  }
  const base = baseUrl.replace(/\/+$/, '');
  const headers = montarHeaders(authToken);
  const modulos = [];
  for (const mod of MODULES) {
    const fn = CHECAGENS[mod.id];
    // belaped e caixa recebem parâmetros extras; os demais ignoram.
    modulos.push(await fn(base, fetchImpl, headers, mod.id === 'belaped' ? agoraMs : mod.id === 'caixa' ? Boolean(authToken) : undefined));
  }
  const falhas = modulos.filter((m) => m.status === 'FAIL').length;
  const avisos = modulos.filter((m) => m.status === 'WARN').length;
  return {
    baseUrl: base,
    geradoEm: new Date(agoraMs).toISOString(),
    modulos,
    resumo: { pass: modulos.length - falhas - avisos, warn: avisos, fail: falhas },
    exitCode: falhas > 0 ? 1 : 0
  };
}

/** Renderiza o relatório como tabela de texto ou JSON. */
function renderReport(relatorio, { json = false } = {}) {
  if (json) return JSON.stringify(relatorio, null, 2);
  const linhas = [];
  linhas.push('');
  linhas.push('Smoke Test Producao — BelaFarma (somente leitura)');
  linhas.push(`Base: ${relatorio.baseUrl}   Gerado em: ${relatorio.geradoEm}`);
  linhas.push('');
  linhas.push('Módulo'.padEnd(44) + 'Status'.padEnd(8) + 'Latência'.padEnd(11) + 'Detalhe');
  linhas.push('-'.repeat(110));
  for (const m of relatorio.modulos) {
    const nome = (MODULES.find((x) => x.id === m.id) || { nome: m.id }).nome;
    linhas.push(
      nome.padEnd(44) +
      m.status.padEnd(8) +
      `${m.latenciaMs} ms`.padEnd(11) +
      m.detalhe
    );
  }
  linhas.push('-'.repeat(110));
  linhas.push(`Resumo: ${relatorio.resumo.pass} PASS, ${relatorio.resumo.warn} WARN, ${relatorio.resumo.fail} FAIL`);
  linhas.push(relatorio.exitCode === 0
    ? 'Resultado: OK — nenhum FAIL.'
    : 'Resultado: FALHOU — há ao menos um módulo com FAIL. Verifique os detalhes acima.');
  linhas.push('');
  return linhas.join('\n');
}

function parseArgs(argv) {
  const args = { json: false, url: '', token: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (argv[i] === '--token' && argv[i + 1]) args.token = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = args.url || process.env.BELAFARMA_URL || '';
  const authToken = args.token || process.env.BELAFARMA_AUTH_TOKEN || '';
  if (!baseUrl) {
    console.error('Uso: BELAFARMA_URL=<url-da-instalacao> npm run smoke:prod [-- --json]');
    console.error('BELAFARMA_URL é obrigatória. Não há URL padrão.');
    process.exitCode = 2;
    return;
  }
  let urlValida = null;
  try {
    urlValida = new URL(baseUrl);
  } catch {
    urlValida = null;
  }
  if (!urlValida || (urlValida.protocol !== 'http:' && urlValida.protocol !== 'https:')) {
    console.error(`BELAFARMA_URL inválida: ${baseUrl}`);
    process.exitCode = 2;
    return;
  }
  if (typeof globalThis.fetch !== 'function') {
    console.error('Este ambiente não oferece fetch global (Node 18+ necessário).');
    process.exitCode = 2;
    return;
  }
  let relatorio;
  try {
    relatorio = await runSmokeTest({ baseUrl, authToken });
  } catch (err) {
    console.error(`Falha ao executar o smoke test: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  console.log(renderReport(relatorio, { json: args.json }));
  process.exitCode = relatorio.exitCode;
}

if (require.main === module) {
  main();
}

module.exports = { runSmokeTest, renderReport, MODULES };
