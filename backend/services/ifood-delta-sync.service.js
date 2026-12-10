/**
 * ================================================================================
 * Belinha — Delta Sync do iFood Direto (Fase 3)
 * ================================================================================
 *
 * Issue #23 — iFood Direto (Fase 3): Trava Regulatória de Farmácia, Regra de
 * Preço iFood e Delta Sync.
 *
 * O que este serviço faz:
 *   1. Lê o preço de venda vigente e o saldo do cache `compras_estoque_cache`.
 *   2. Aplica a trava regulatória (ifood-regulatory-filter.service.js).
 *   3. Calcula `preco_ifood` = preço vigente + `markup_ifood_pct` (de
 *      `ifood_config`), arredondado para cima nos degraus comerciais
 *      .00/.25/.50/.90 (reaproveita `arredondarPrecoCima` da Fase 2) e
 *      respeitando o teto PMC quando informado (maior degrau <= PMC).
 *   4. Aplica o estoque de segurança: `estoque <= estoque_minimo_seguranca`
 *      (padrão 1) vira `PAUSADO`; senão `ATIVO`.
 *   5. Calcula o hash SHA-256 de (preco_ifood, estoque_disponivel, status) e
 *      só dispara atualização na API quando o hash mudou em relação a
 *      `last_sync_hash` em `ifood_catalog_map` (delta idempotente).
 *   6. Respeita `dry_run` de `ifood_config` e grava auditoria completa em
 *      `ifood_sync_log`.
 *
 * INTEGRAÇÃO COM A FASE 1 (Issue #20, já na main — PR #27):
 *   - `ifood_config` da Fase 1 é em colunas (linha `primary`); este serviço
 *     lê esse formato primeiro e cai para o formato chave/valor (usado nos
 *     testes da Fase 3) quando ele não existe. Sem a tabela, valem os
 *     padrões fail-closed abaixo.
 *   - `ifood_catalog_map` da Fase 1 tem as colunas `ean`/`last_sync_hash`
 *     (leitura igual) e `id` como PK — o hash é gravado com `id = ean`.
 *   - `ifood_sync_log` da Fase 1 é um registro POR EXECUÇÃO (contadores +
 *     `summary_json`, lido pelo GET /logs); o resumo da execução é gravado
 *     por `gravarResumoLogExecucao`. A auditoria por item continua tentando
 *     o formato da Fase 3 e caindo para o log em memória quando ele não
 *     existe.
 *   - `ifood-api.service.js` (Fase 1) existe, mas o cliente expõe só
 *     `atualizarPrecoItem`/`atualizarEstoqueItem`/`atualizarStatusItem`
 *     (exigem `merchantId`/`catalogId`/`itemId`); não há ainda um método de
 *     envio por item no formato do Delta Sync, então o envio real devolve
 *     `IFOOD_API_SEM_METODO` (FALHA_ENVIO) até a Fase 2 criar o adaptador.
 *     Sem o arquivo, o item fica como PENDENTE_INTEGRACAO — nunca é
 *     marcado como enviado e o `last_sync_hash` NÃO avança.
 *   - Padrões fail-closed: `dry_run: true` (nada é enviado sem config
 *     explícita), `markup_ifood_pct: 0`, `estoque_minimo_seguranca: 1`.
 *   - Cada leitura/escrita é protegida por try/catch: sem a tabela, o sync
 *     nunca quebra.
 *
 * Fonte de preço/estoque: `compras_estoque_cache` (ean, saldo,
 * preco_venda_vigente). O cache NÃO tem coluna de PMC: `produto.pmc` é lido
 * quando presente no objeto (cadastro/Fase 1); sem ele, não há teto.
 */
'use strict';

const crypto = require('crypto');
const { arredondarPrecoCima, maiorDegrauAte } = require('./asymmetric-pricing.service');
const { avaliarElegibilidadeIfood } = require('./ifood-regulatory-filter.service');

// Padrões fail-closed quando `ifood_config` não existe.
const CONFIG_PADRAO = Object.freeze({
  markup_ifood_pct: 0,
  estoque_minimo_seguranca: 1,
  dry_run: true
});

const LIMITE_PADRAO = 100;
const LIMITE_MAXIMO = 1000;
const MAX_LOGS_EM_MEMORIA = 500;

// Auditoria em memória quando `ifood_sync_log` não existe no formato por item.
// Nunca quebra o sync; pode ser lida por `obterLogsEmMemoria()`.
const logsEmMemoria = [];

/**
 * Carrega a config do iFood. Lê `ifood_config` quando a tabela existe —
 * primeiro no formato da Fase 1 (linha `primary` em colunas, já na main),
 * depois no formato chave/valor (testes da Fase 3); sem ela, usa os padrões
 * fail-closed. `overrides` (ex.: corpo do endpoint) vencem sobre tabela e
 * padrões. Nunca lança exceção.
 */
function carregarConfigIfood(db, overrides = {}) {
  const config = { ...CONFIG_PADRAO };
  if (db && typeof db.prepare === 'function') {
    try {
      // Formato Fase 1 (Issue #20): linha `primary` em colunas.
      const linha = db.prepare('SELECT * FROM ifood_config WHERE id = ?').get('primary');
      if (linha) {
        const markup = Number(linha.markup_ifood_pct);
        if (Number.isFinite(markup) && markup >= 0) config.markup_ifood_pct = markup;
        const estoqueMin = Math.floor(Number(linha.estoque_minimo_seguranca));
        if (Number.isFinite(estoqueMin) && estoqueMin >= 0) config.estoque_minimo_seguranca = estoqueMin;
        if (linha.dry_run !== undefined && linha.dry_run !== null) {
          config.dry_run = linha.dry_run === 1 || linha.dry_run === true;
        }
      }
    } catch (e) {
      // Sem o formato Fase 1: tenta o formato chave/valor (testes Fase 3).
      try {
        const linhas = db.prepare('SELECT chave, valor FROM ifood_config').all();
        for (const linha of linhas || []) {
          const chave = String(linha.chave || '').trim();
          if (chave === 'markup_ifood_pct') {
            const n = Number(linha.valor);
            if (Number.isFinite(n) && n >= 0) config.markup_ifood_pct = n;
          } else if (chave === 'estoque_minimo_seguranca') {
            const n = Math.floor(Number(linha.valor));
            if (Number.isFinite(n) && n >= 0) config.estoque_minimo_seguranca = n;
          } else if (chave === 'dry_run') {
            const v = String(linha.valor).toLowerCase().trim();
            config.dry_run = v === 'true' || v === '1' || v === 'sim';
          }
        }
      } catch (_e2) {
        // Tabela ainda não existe: mantém os padrões fail-closed.
      }
    }
  }
  if (overrides.markup_ifood_pct !== undefined) {
    const n = Number(overrides.markup_ifood_pct);
    if (Number.isFinite(n) && n >= 0) config.markup_ifood_pct = n;
  }
  if (overrides.estoque_minimo_seguranca !== undefined) {
    const n = Math.floor(Number(overrides.estoque_minimo_seguranca));
    if (Number.isFinite(n) && n >= 0) config.estoque_minimo_seguranca = n;
  }
  if (overrides.dry_run !== undefined) {
    config.dry_run = !!overrides.dry_run;
  }
  return config;
}

/**
 * Preço iFood: preço vigente + markup, arredondado para cima nos degraus
 * .00/.25/.50/.90. Com PMC informado e preço arredondado acima do teto,
 * desce para o maior degrau <= PMC. Se nem o menor degrau cabe no PMC,
 * bloqueia (PMC_ABAIXO_DO_MINIMO).
 * Devolve { precoIfood: number | null, motivoBloqueio: string | null }.
 */
function calcularPrecoIfood(precoVenda, markupPct = 0, pmc = null) {
  const preco = Number(precoVenda);
  if (!Number.isFinite(preco) || preco <= 0) {
    return { precoIfood: null, motivoBloqueio: 'PRECO_INVALIDO' };
  }
  const markup = Number(markupPct);
  const markupValido = Number.isFinite(markup) && markup >= 0 ? markup : 0;
  let precoArredondado = arredondarPrecoCima(preco * (1 + markupValido / 100));
  const teto = Number(pmc);
  if (Number.isFinite(teto) && teto > 0 && precoArredondado > teto) {
    precoArredondado = maiorDegrauAte(teto);
    if (!Number.isFinite(precoArredondado) || precoArredondado <= 0) {
      return { precoIfood: null, motivoBloqueio: 'PMC_ABAIXO_DO_MINIMO' };
    }
  }
  return { precoIfood: precoArredondado, motivoBloqueio: null };
}

/**
 * Estoque disponível no iFood: saldo inteiro, nunca negativo.
 */
function calcularEstoqueDisponivel(saldo) {
  const n = Number(saldo);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * Estoque de segurança: estoque <= mínimo vira PAUSADO (indisponível no
 * iFood) para evitar ruptura/cancelamento no balcão; senão ATIVO.
 */
function determinarStatus(estoqueDisponivel, estoqueMinimoSeguranca) {
  const minimo = Number.isFinite(Number(estoqueMinimoSeguranca))
    ? Number(estoqueMinimoSeguranca)
    : CONFIG_PADRAO.estoque_minimo_seguranca;
  return estoqueDisponivel <= minimo ? 'PAUSADO' : 'ATIVO';
}

/**
 * Hash SHA-256 do delta (preco_ifood, estoque_disponivel, status).
 * Só muda quando algo relevante para o iFood muda — base da idempotência.
 */
function calcularHashDelta({ precoIfood, estoqueDisponivel, status }) {
  const carga = JSON.stringify([precoIfood, estoqueDisponivel, status]);
  return crypto.createHash('sha256').update(carga).digest('hex');
}

/**
 * Monta o item de delta de um produto do cache: trava regulatória, preço
 * iFood, status por estoque de segurança e hash. Devolve o item completo;
 * quando inelegível, `elegivel: false` com `motivo_bloqueio` e `status`
 * 'BLOQUEADO' (preço/estoque/hash ficam null).
 */
function montarItemDelta(produto, config) {
  const cfg = config || { ...CONFIG_PADRAO };
  const ean = String(produto.ean || '').trim();
  const descricao = produto.descricao || produto.nome || '';
  const precoVenda = produto.preco_venda_vigente ?? produto.preco_venda ?? produto.preco;

  const avaliacao = avaliarElegibilidadeIfood({
    ...produto,
    ean,
    descricao,
    preco_venda_vigente: precoVenda
  });
  if (!avaliacao.elegivel) {
    return {
      ean,
      descricao,
      elegivel: false,
      motivo_bloqueio: avaliacao.motivo_bloqueio,
      preco_ifood: null,
      estoque_disponivel: null,
      status: 'BLOQUEADO',
      hash: null
    };
  }

  const { precoIfood, motivoBloqueio } = calcularPrecoIfood(
    precoVenda,
    cfg.markup_ifood_pct,
    produto.pmc ?? null
  );
  if (motivoBloqueio) {
    return {
      ean,
      descricao,
      elegivel: false,
      motivo_bloqueio: motivoBloqueio,
      preco_ifood: null,
      estoque_disponivel: null,
      status: 'BLOQUEADO',
      hash: null
    };
  }

  const estoqueDisponivel = calcularEstoqueDisponivel(
    produto.saldo ?? produto.estoque_atual
  );
  const status = determinarStatus(estoqueDisponivel, cfg.estoque_minimo_seguranca);
  const hash = calcularHashDelta({ precoIfood, estoqueDisponivel, status });
  return {
    ean,
    descricao,
    elegivel: true,
    motivo_bloqueio: null,
    preco_ifood: precoIfood,
    estoque_disponivel: estoqueDisponivel,
    status,
    hash
  };
}

/**
 * Mapa ean -> last_sync_hash lido de `ifood_catalog_map`. Sem a tabela
 * devolve um Map vazio. Nunca lança exceção.
 */
function carregarMapaCatalogo(db) {
  const mapa = new Map();
  try {
    if (db && typeof db.prepare === 'function') {
      const linhas = db.prepare('SELECT ean, last_sync_hash FROM ifood_catalog_map').all();
      for (const linha of linhas || []) {
        if (linha.ean) mapa.set(String(linha.ean), linha.last_sync_hash || null);
      }
    }
  } catch (e) {
    // Tabela inexistente: mapa vazio, tudo é "mudança".
  }
  return mapa;
}

/**
 * Grava/atualiza o hash sincronizado em `ifood_catalog_map`. Sem a tabela,
 * não faz nada. Nunca lança exceção.
 */
function atualizarMapaCatalogo(db, ean, hash, status) {
  try {
    if (db && typeof db.prepare === 'function') {
      db.prepare(
        `INSERT OR REPLACE INTO ifood_catalog_map
           (ean, last_sync_hash, status, atualizado_em)
         VALUES (?, ?, ?, ?)`
      ).run(ean, hash, status, new Date().toISOString());
      return;
    }
  } catch (e) {
    // Sem o formato da Fase 3: tenta o formato da Fase 1 (id = ean).
  }
  try {
    if (db && typeof db.prepare === 'function') {
      db.prepare(
        `INSERT INTO ifood_catalog_map
           (id, ean, last_sync_hash, status, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_sync_hash = excluded.last_sync_hash,
           status = excluded.status,
           updated_at = excluded.updated_at`
      ).run(ean, ean, hash, status, new Date().toISOString());
    }
  } catch (e) {
    // Tabela ainda não existe: sem persistência do mapa.
  }
}

/**
 * Grava auditoria por item em `ifood_sync_log` (formato da Fase 3). Com
 * o formato da Fase 1 (um registro por execução), a inserção por item
 * falha e o registro cai para o log em memória (limitado a
 * MAX_LOGS_EM_MEMORIA); o resumo da execução é gravado separadamente por
 * `gravarResumoLogExecucao`. Nunca lança exceção.
 * Devolve { persistido: boolean, emMemoria: boolean }.
 */
function gravarLogSync(db, registro) {
  const linha = {
    ean: registro.ean || null,
    descricao: registro.descricao || null,
    preco_ifood: registro.preco_ifood ?? null,
    estoque_disponivel: registro.estoque_disponivel ?? null,
    status: registro.status || null,
    acao: registro.acao || null,
    hash_anterior: registro.hash_anterior ?? null,
    hash_novo: registro.hash ?? null,
    dry_run: registro.dry_run ? 1 : 0,
    motivo: registro.motivo_bloqueio || registro.motivo || null,
    criado_em: new Date().toISOString()
  };
  try {
    if (db && typeof db.prepare === 'function') {
      db.prepare(
        `INSERT INTO ifood_sync_log
           (ean, descricao, preco_ifood, estoque_disponivel, status, acao,
            hash_anterior, hash_novo, dry_run, motivo, criado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        linha.ean, linha.descricao, linha.preco_ifood, linha.estoque_disponivel,
        linha.status, linha.acao, linha.hash_anterior, linha.hash_novo,
        linha.dry_run, linha.motivo, linha.criado_em
      );
      return { persistido: true, emMemoria: false };
    }
  } catch (e) {
    // Tabela com outro formato (Fase 1) ou inexistente: cai para o log em memória.
  }
  logsEmMemoria.push(linha);
  if (logsEmMemoria.length > MAX_LOGS_EM_MEMORIA) logsEmMemoria.shift();
  return { persistido: false, emMemoria: true };
}

function obterLogsEmMemoria() {
  return logsEmMemoria.slice();
}

function limparLogsEmMemoria() {
  logsEmMemoria.length = 0;
}

/**
 * Envio real à API do iFood (Fase 1). Lazy-require: sem
 * `ifood-api.service.js`, devolve PENDENTE (nunca lança, nunca marca como
 * enviado). Com o serviço presente, chama `atualizarItemCatalogo` (ou
 * `enviarAtualizacao`/`syncItem`) e respeita `{ sucesso: false }` como
 * falha. O cliente da Fase 1 ainda não expõe esses métodos (só
 * `atualizarPrecoItem`/`atualizarEstoqueItem`/`atualizarStatusItem`, que
 * exigem merchantId/catalogId/itemId): até a Fase 2 criar o adaptador,
 * devolve IFOOD_API_SEM_METODO. Pode ser assíncrono — o sync aguarda.
 */
async function enviarAtualizacaoIfood(item) {
  let api;
  try {
    api = require('./ifood-api.service.js');
  } catch (e) {
    return {
      enviado: false,
      motivo: 'IFOOD_API_INDISPONIVEL',
      detalhe: 'ifood-api.service.js não pôde ser carregado.'
    };
  }
  const fn =
    api.atualizarItemCatalogo || api.enviarAtualizacao || api.syncItem || api.atualizarCatalogo;
  if (typeof fn !== 'function') {
    return { enviado: false, motivo: 'IFOOD_API_SEM_METODO', detalhe: null };
  }
  try {
    const resultado = await fn.call(api, item);
    if (resultado && resultado.sucesso === false) {
      return {
        enviado: false,
        motivo: resultado.motivo || 'FALHA_ENVIO',
        detalhe: resultado.erro || null
      };
    }
    return { enviado: true, motivo: null, detalhe: null };
  } catch (e) {
    return { enviado: false, motivo: 'FALHA_ENVIO', detalhe: e.message };
  }
}

/**
 * Executa o Delta Sync sobre o cache `compras_estoque_cache`.
 *
 * Opções:
 *   - dryRun?: boolean — quando definido, vence `dry_run` da config.
 *   - limit?: number — máx. de produtos avaliados (padrão 100, teto 1000).
 *   - config?: object — overrides de config (markup_ifood_pct,
 *     estoque_minimo_seguranca, dry_run).
 *   - enviarAtualizacao?: function(item) — injetável (testes / Fase 1);
 *     padrão: enviarAtualizacaoIfood (lazy-require).
 *
 * Resumo devolvido:
 *   { dry_run, total_avaliados, elegiveis, bloqueados, sem_mudanca,
 *     com_mudanca, enviados, dry_run_pulados, pendentes_integracao,
 *     falhas_envio, pausados, ativos, erro?, itens: [...] }
 * Cada item traz { ean, descricao, elegivel, motivo_bloqueio, preco_ifood,
 * estoque_disponivel, status, hash, hash_anterior, acao, motivo_envio }.
 * Ações: BLOQUEADO | SEM_MUDANCA | DRY_RUN | ENVIADO |
 * PENDENTE_INTEGRACAO | FALHA_ENVIO.
 *
 * Idempotência: o `last_sync_hash` só avança quando o envio é confirmado;
 * uma 2ª execução sem mudanças envia 0 itens.
 */
/**
 * Grava o resumo da execução no `ifood_sync_log` da Fase 1 (um registro
 * por execução, com contadores e `summary_json`) — é o que o GET /logs lê.
 * Sem esse formato de tabela (ex.: testes da Fase 3, com log por item),
 * não faz nada e nunca lança exceção.
 */
function gravarResumoLogExecucao(db, { dryRun, resumo, iniciadoEm }) {
  try {
    if (db && typeof db.prepare === 'function') {
      db.prepare(
        `INSERT INTO ifood_sync_log
           (started_at, finished_at, dry_run, trigger_source, items_checked,
            items_updated, items_paused, items_blocked, errors_count, summary_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        iniciadoEm,
        new Date().toISOString(),
        dryRun ? 1 : 0,
        'sync-delta',
        resumo.total_avaliados,
        resumo.enviados,
        resumo.pausados,
        resumo.bloqueados,
        resumo.falhas_envio,
        JSON.stringify(resumo)
      );
    }
  } catch (e) {
    // Formato de log diferente (testes da Fase 3): sem resumo por execução.
  }
}

async function executarSyncDelta(db, opcoes = {}) {
  const iniciadoEm = new Date().toISOString();
  const config = carregarConfigIfood(db, opcoes.config);
  const dryRun = opcoes.dryRun !== undefined ? !!opcoes.dryRun : !!config.dry_run;
  const limiteBruto = Number(opcoes.limit);
  const limit = Number.isFinite(limiteBruto)
    ? Math.max(1, Math.min(LIMITE_MAXIMO, Math.floor(limiteBruto)))
    : LIMITE_PADRAO;
  const enviar = opcoes.enviarAtualizacao || enviarAtualizacaoIfood;

  const resumo = {
    dry_run: dryRun,
    total_avaliados: 0,
    elegiveis: 0,
    bloqueados: 0,
    sem_mudanca: 0,
    com_mudanca: 0,
    enviados: 0,
    dry_run_pulados: 0,
    pendentes_integracao: 0,
    falhas_envio: 0,
    pausados: 0,
    ativos: 0,
    itens: []
  };

  let linhas;
  try {
    linhas = db
      .prepare(
        `SELECT produto_id, descricao, apresentacao, ean, saldo,
                preco_venda_vigente
           FROM compras_estoque_cache
          WHERE ean IS NOT NULL AND TRIM(ean) <> ''
          ORDER BY produto_id
          LIMIT ?`
      )
      .all(limit);
  } catch (e) {
    resumo.erro = 'CACHE_INDISPONIVEL';
    resumo.detalhe = e.message;
    gravarResumoLogExecucao(db, { dryRun, resumo, iniciadoEm });
    return resumo;
  }

  const mapa = carregarMapaCatalogo(db);

  for (const linha of linhas || []) {
    const item = montarItemDelta(linha, config);
    resumo.total_avaliados++;

    if (!item.elegivel) {
      resumo.bloqueados++;
      resumo.itens.push({ ...item, hash_anterior: null, acao: 'BLOQUEADO', motivo_envio: null });
      gravarLogSync(db, { ...item, acao: 'BLOQUEADO', dry_run: dryRun });
      continue;
    }

    resumo.elegiveis++;
    if (item.status === 'PAUSADO') resumo.pausados++;
    else resumo.ativos++;

    const hashAnterior = mapa.has(item.ean) ? mapa.get(item.ean) : null;
    if (hashAnterior === item.hash) {
      resumo.sem_mudanca++;
      resumo.itens.push({ ...item, hash_anterior: hashAnterior, acao: 'SEM_MUDANCA', motivo_envio: null });
      gravarLogSync(db, { ...item, acao: 'SEM_MUDANCA', hash_anterior: hashAnterior, dry_run: dryRun });
      continue;
    }

    resumo.com_mudanca++;
    if (dryRun) {
      resumo.dry_run_pulados++;
      resumo.itens.push({ ...item, hash_anterior: hashAnterior, acao: 'DRY_RUN', motivo_envio: null });
      gravarLogSync(db, { ...item, acao: 'DRY_RUN', hash_anterior: hashAnterior, dry_run: dryRun });
      continue;
    }

    let envio;
    try {
      envio = await enviar(item);
    } catch (e) {
      envio = { enviado: false, motivo: 'FALHA_ENVIO', detalhe: e.message };
    }

    let acao;
    if (envio && envio.enviado) {
      resumo.enviados++;
      atualizarMapaCatalogo(db, item.ean, item.hash, item.status);
      mapa.set(item.ean, item.hash);
      acao = 'ENVIADO';
    } else if (envio && envio.motivo === 'IFOOD_API_INDISPONIVEL') {
      resumo.pendentes_integracao++;
      acao = 'PENDENTE_INTEGRACAO';
    } else {
      resumo.falhas_envio++;
      acao = 'FALHA_ENVIO';
    }
    resumo.itens.push({
      ...item,
      hash_anterior: hashAnterior,
      acao,
      motivo_envio: (envio && envio.motivo) || null
    });
    gravarLogSync(db, {
      ...item,
      acao,
      hash_anterior: hashAnterior,
      dry_run: dryRun,
      motivo: (envio && envio.motivo) || null
    });
  }

  gravarResumoLogExecucao(db, { dryRun, resumo, iniciadoEm });
  return resumo;
}

module.exports = {
  CONFIG_PADRAO,
  LIMITE_PADRAO,
  LIMITE_MAXIMO,
  carregarConfigIfood,
  calcularPrecoIfood,
  calcularEstoqueDisponivel,
  determinarStatus,
  calcularHashDelta,
  montarItemDelta,
  carregarMapaCatalogo,
  atualizarMapaCatalogo,
  gravarLogSync,
  gravarResumoLogExecucao,
  obterLogsEmMemoria,
  limparLogsEmMemoria,
  enviarAtualizacaoIfood,
  executarSyncDelta
};
