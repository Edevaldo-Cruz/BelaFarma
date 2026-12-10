/**
 * ================================================================================
 * Belinha — Descoberta de produtos novos para o iFood — iFood Direto, Fase 4
 * Issue #25
 * ================================================================================
 *
 * Automatiza a descoberta e a preparação de produtos novos da drogaria para
 * entrada no catálogo do iFood, sem cadastro manual.
 *
 * - Lê os produtos ativos do catálogo local em três fontes, nesta ordem de
 *   prioridade (primeira fonte vence no empate por EAN; tabelas ausentes
 *   nunca quebram a descoberta):
 *     1. `compras_estoque_cache` (descricao, apresentacao, ean, saldo,
 *        preco_venda_vigente) — mesma fonte de preço/estoque da Fase 3;
 *     2. `products` (code, barcode, name, presentation, sale_price,
 *        stock_qty);
 *     3. `digifarma_products_cache` (produto_id, codigo_barras, descricao,
 *        estoque_atual, preco_venda).
 *   "Ativo" aqui é operacional: tem descrição, EAN válido, preço > 0 e
 *   saldo maior que o estoque mínimo de segurança. Não existe flag de
 *   "ativo" nas fontes — um produto sem preço ou sem estoque é excluído
 *   e contado no relatório, nunca inventado.
 * - Exclui o que já existe em `ifood_catalog_map` (qualquer status) e o
 *   que não passa na trava regulatória (`ifood-regulatory-filter.service.js`,
 *   mesma trava da Fase 3: controlados, antimicrobianos com retenção,
 *   sem EAN válido ou sem preço).
 * - Limpa o nome comercial de forma determinística
 *   (`limparTituloComercial`: expansão de abreviações de farmácia +
 *   capitalização) e oferece um gancho opcional de enriquecimento por IA
 *   (`opcoes.enriquecerTitulo`, injetável; sem ele, nada externo é
 *   chamado — e nos testes o gancho nunca é usado, salvo quando o próprio
 *   teste o injeta).
 * - Insere os candidatos em `ifood_catalog_map` com status
 *   `PENDENTE_REVISAO` (`id = ean`, mesmo alinhamento das Fases 2–3).
 *   Nada é publicado automaticamente: a publicação depende da revisão
 *   manual (`POST /catalog/:id/aprovar`) e do Delta Sync da Fase 3.
 * - Prepara o payload EAN para aproveitamento do Catálogo Global/GS1 do
 *   iFood (`prepararPayloadCatalogoGlobal`). O formato exato do Catálogo
 *   Global deve ser confirmado na documentação oficial antes da primeira
 *   chamada real — o payload aqui é o melhor esforço com os dados locais.
 *
 * EAN: a validação é SEMPRE a da trava regulatória (`validarEan`), única
 * fonte de verdade. Achado documentado: o `normalizarEan` da Fase 2 usa
 * pesos da esquerda para a direita e aceita o EAN-8 `12345678`, que a
 * trava (pesos GS1 corretos) rejeita — o dígito verificador correto dele
 * seria 0. A Fase 4 não repete esse erro.
 *
 * LIMITE CONHECIDO — a fila de revisão é um controle de processo: o
 * Delta Sync da Fase 3 lê `compras_estoque_cache` e NÃO consulta o
 * `status` de revisão em `ifood_catalog_map`, então um item
 * `PENDENTE_REVISAO` (ou `REJEITADO`) ainda pode ser sincronizado se
 * estiver no cache. O Antigravity deve decidir se o sync deve pular
 * esses status. Até lá, a aprovação/rejeição aqui vale como decisão
 * registrada, não como trava técnica do sync.
 *
 * Segurança: só leitura no catálogo local + gravação local em
 * `ifood_catalog_map` (e auditoria em `ifood_sync_log`). Com
 * `dryRun = 1` nada é gravado — o relatório é calculado do mesmo jeito.
 * Nenhuma credencial é lida ou guardada aqui.
 *
 * Uso:
 *   const { descobrirNovosProdutos } = require('./ifood-new-products.service.js');
 *   const relatorio = await descobrirNovosProdutos(db, { dryRun: true });
 */
'use strict';

const { obterIfoodConfig } = require('./ifood-schema.js');
const {
  avaliarElegibilidadeIfood,
  validarEan
} = require('./ifood-regulatory-filter.service.js');

const STATUS_PENDENTE_REVISAO = 'PENDENTE_REVISAO';
const STATUS_APROVADO = 'APROVADO';
const STATUS_REJEITADO = 'REJEITADO';

/**
 * Abreviações comuns de farmácia expandidas na limpeza do título
 * (comparação sem acento e em maiúsculas; a expansão sai acentuada).
 */
const ABREVIACOES = Object.freeze({
  COMP: 'Comprimido',
  CP: 'Comprimido',
  CPR: 'Comprimido',
  CAP: 'Cápsula',
  CAPS: 'Cápsula',
  SOL: 'Solução',
  GOT: 'Gotas',
  GTS: 'Gotas',
  XPE: 'Xarope',
  SHAMP: 'Shampoo',
  CR: 'Creme',
  GEL: 'Gel',
  POM: 'Pomada',
  SUSP: 'Suspensão',
  AMP: 'Ampola',
  INJ: 'Injetável',
  FR: 'Frasco',
  CX: 'Caixa',
  ENV: 'Envelope',
  BISN: 'Bisnaga',
  SPR: 'Spray',
  SAB: 'Sabonete',
  LOC: 'Loção',
  LOCAO: 'Loção',
  LIQ: 'Líquido',
  SUPOS: 'Supositório',
  OVUL: 'Óvulo',
  COLIR: 'Colírio',
  AER: 'Aerossol',
  ADES: 'Adesivo',
  GRAN: 'Granulado',
  PAST: 'Pasta',
  TALC: 'Talco'
});

// Unidades de dosagem: ficam sempre em minúsculo no título limpo.
const UNIDADES = new Set(['mg', 'ml', 'g', 'mcg', 'ui', 'kg', 'l', 'mm', 'cm', 'm']);

// Conectores que ficam em minúsculo no meio do título.
const CONECTORES = new Set([
  'de', 'do', 'da', 'dos', 'das', 'com', 'e', 'em', 'para', 'por', 'sem',
  'ao', 'aos', 'na', 'no', 'nas', 'nos'
]);

function removerAcentos(texto) {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

function capitalizar(palavra) {
  if (!palavra) return palavra;
  return palavra.charAt(0).toUpperCase() + palavra.slice(1).toLowerCase();
}

/**
 * Limpa um nome comercial de forma determinística: expande abreviações
 * de farmácia, normaliza "C/20" para "com 20", capitaliza as palavras
 * (unidades de dosagem em minúsculo, conectores em minúsculo no meio do
 * título) e colapsa espaços. Não reintroduz acentos em palavras que não
 * são abreviações conhecidas (ex.: "SOLUCAO" vira "Solucao").
 * Entrada ausente/vazia devolve ''.
 */
function limparTituloComercial(nome) {
  if (nome === undefined || nome === null) return '';
  const bruto = String(nome).trim();
  if (bruto === '') return '';
  const tokens = bruto
    .replace(/[.,;:()[\]{}"']/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const saida = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    // "C/20" (com 20 unidades) — token com barra e número.
    const comUnidades = token.match(/^C\/(\d+)$/i);
    if (comUnidades) {
      saida.push(i === 0 ? 'Com' : 'com', comUnidades[1]);
      continue;
    }
    // Barra solta ou token só de pontuação: descarta.
    if (!/[A-Za-zÀ-ÿ0-9]/.test(token)) continue;
    const chave = removerAcentos(token).toUpperCase();
    if (Object.prototype.hasOwnProperty.call(ABREVIACOES, chave)) {
      saida.push(ABREVIACOES[chave]);
      continue;
    }
    if (/\d/.test(token)) {
      // Dosagem ou número: tudo em minúsculo ("500MG" -> "500mg").
      saida.push(token.toLowerCase());
      continue;
    }
    const minusculo = removerAcentos(token).toLowerCase();
    if (UNIDADES.has(minusculo)) {
      saida.push(minusculo);
      continue;
    }
    if (i > 0 && CONECTORES.has(minusculo)) {
      saida.push(minusculo);
      continue;
    }
    saida.push(capitalizar(removerAcentos(token)));
  }
  return saida.join(' ');
}

/**
 * Normaliza um valor para EAN-8 ou EAN-13 válido (só dígitos, com
 * dígito verificador GS1 conferido pela trava regulatória).
 * Retorna o EAN normalizado ou null quando inválido/ausente.
 */
function normalizarEan(valor) {
  if (valor === undefined || valor === null) return null;
  const digitos = String(valor).replace(/\D/g, '');
  if (digitos.length !== 8 && digitos.length !== 13) return null;
  return validarEan(digitos) ? digitos : null;
}

/**
 * Prepara o payload EAN para aproveitamento do Catálogo Global/GS1 do
 * iFood: o mínimo necessário para buscar/enriquecer o produto pelo GTIN
 * sem redigitar o cadastro. `marca`/`categoria` ficam null até o
 * cadastro local informá-las. Formato a confirmar na documentação
 * oficial antes da primeira chamada real.
 */
function prepararPayloadCatalogoGlobal(candidato) {
  const item = candidato || {};
  const titulo = item.titulo_limpo || item.titulo_original || null;
  return {
    gtin: item.ean || null,
    nome: titulo,
    descricao: titulo,
    marca: item.marca || null,
    categoria: item.categoria || null,
    origem: 'descoberta-local',
    fonte: 'belinha-ifood-fase4'
  };
}

/**
 * Lê os candidatos do catálogo local nas três fontes (cache de estoque,
 * products, cache do Digifarma), deduplicando por EAN (primeira fonte
 * vence). Tabelas/colunas ausentes contam como fonte vazia, nunca
 * quebram a descoberta. Devolve a lista bruta (sem filtros de
 * elegibilidade), já com EAN normalizado (ou null).
 */
function lerCandidatosLocais(db, limit) {
  const porEan = new Map();
  const vistosSemEan = [];
  function registrar(candidato) {
    const ean = normalizarEan(candidato.ean);
    const item = {
      product_code: candidato.product_code || null,
      ean,
      ean_bruto: candidato.ean === undefined || candidato.ean === null ? null : String(candidato.ean),
      titulo_original: candidato.titulo_original || null,
      apresentacao: candidato.apresentacao || null,
      grupo: candidato.grupo || null,
      categoria: candidato.categoria || null,
      preco: candidato.preco === undefined || candidato.preco === null ? null : Number(candidato.preco),
      estoque: candidato.estoque === undefined || candidato.estoque === null ? null : Number(candidato.estoque),
      fonte: candidato.fonte
    };
    if (!ean) {
      vistosSemEan.push(item);
      return;
    }
    if (!porEan.has(ean)) porEan.set(ean, item);
  }

  // 1. compras_estoque_cache — fonte de preço/estoque da Fase 3.
  try {
    const linhas = db
      .prepare(
        `SELECT produto_id, descricao, apresentacao, ean, saldo,
                preco_venda_vigente
           FROM compras_estoque_cache
          ORDER BY produto_id
          LIMIT ?`
      )
      .all(limit);
    for (const linha of linhas || []) {
      registrar({
        product_code: linha.produto_id,
        ean: linha.ean,
        titulo_original: linha.descricao,
        apresentacao: linha.apresentacao,
        preco: linha.preco_venda_vigente,
        estoque: linha.saldo,
        fonte: 'compras_estoque_cache'
      });
    }
  } catch (_e) {
    // Tabela/colunas ausentes: segue para as outras fontes.
  }

  // 2. products — tabela mestre do ERP.
  try {
    const linhas = db
      .prepare(
        `SELECT code, barcode, name, presentation, sale_price, stock_qty
           FROM products
          ORDER BY code
          LIMIT ?`
      )
      .all(limit);
    for (const linha of linhas || []) {
      registrar({
        product_code: linha.code,
        ean: linha.barcode,
        titulo_original: linha.name,
        apresentacao: linha.presentation,
        preco: linha.sale_price,
        estoque: linha.stock_qty,
        fonte: 'products'
      });
    }
  } catch (_e) {
    try {
      const linhas = db
        .prepare('SELECT code, barcode, name FROM products ORDER BY code LIMIT ?')
        .all(limit);
      for (const linha of linhas || []) {
        registrar({
          product_code: linha.code,
          ean: linha.barcode,
          titulo_original: linha.name,
          preco: null,
          estoque: null,
          fonte: 'products'
        });
      }
    } catch (_e2) {
      // Tabela products ausente: sem candidatos desta fonte.
    }
  }

  // 3. digifarma_products_cache — cache do Digifarma.
  try {
    const linhas = db
      .prepare(
        `SELECT produto_id, codigo_barras, descricao, estoque_atual,
                preco_venda
           FROM digifarma_products_cache
          ORDER BY produto_id
          LIMIT ?`
      )
      .all(limit);
    for (const linha of linhas || []) {
      registrar({
        product_code: linha.produto_id,
        ean: linha.codigo_barras,
        titulo_original: linha.descricao,
        preco: linha.preco_venda,
        estoque: linha.estoque_atual,
        fonte: 'digifarma_products_cache'
      });
    }
  } catch (_e) {
    // Tabela de cache ausente: sem candidatos desta fonte.
  }

  return { comEan: [...porEan.values()], semEan: vistosSemEan };
}

/** EANs já presentes em `ifood_catalog_map` (qualquer status). */
function carregarEansMapeados(db) {
  const mapeados = new Set();
  try {
    const linhas = db.prepare('SELECT ean FROM ifood_catalog_map').all();
    for (const linha of linhas || []) {
      if (linha.ean) mapeados.add(String(linha.ean));
    }
  } catch (_e) {
    // Tabela inexistente: nada mapeado.
  }
  return mapeados;
}

function inserirCandidato(db, candidato, agoraIso) {
  db.prepare(
    `INSERT INTO ifood_catalog_map
       (id, product_code, ean, titulo_ifood, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    candidato.ean,
    candidato.product_code,
    candidato.ean,
    candidato.titulo_limpo,
    STATUS_PENDENTE_REVISAO,
    agoraIso,
    agoraIso
  );
}

/**
 * Grava uma linha de auditoria em `ifood_sync_log` (visível no
 * `GET /api/ifood-direct/logs`). Falha no log nunca quebra a descoberta.
 */
function gravarLogDescoberta(db, { dryRun, relatorio, iniciadoEm, terminadoEm }) {
  try {
    db.prepare(
      `INSERT INTO ifood_sync_log
         (started_at, finished_at, dry_run, trigger_source, items_checked,
          items_updated, items_paused, items_blocked, errors_count, summary_json)
       VALUES (?, ?, ?, 'descobrir-novos', ?, ?, 0, ?, 0, ?)`
    ).run(
      iniciadoEm,
      terminadoEm,
      dryRun ? 1 : 0,
      relatorio.total_locais,
      relatorio.inseridos,
      relatorio.bloqueados_regulatorio + relatorio.sem_estoque,
      JSON.stringify(relatorio)
    );
  } catch (_e) {
    // Log é auditoria: nunca quebra a descoberta.
  }
}

/**
 * Descobre produtos novos elegíveis e os insere como candidatos em
 * `ifood_catalog_map` com status `PENDENTE_REVISAO`.
 *
 * @param {object} db handle better-sqlite3 (precisa de `prepare`).
 * @param {object} [opcoes]
 * @param {boolean} [opcoes.dryRun] — quando definido, vence o `dry_run`
 *   da configuração. Com `dry_run = 1` nada é gravado.
 * @param {number} [opcoes.limit] — teto de linhas lidas por fonte
 *   (padrão 1000, teto 5000).
 * @param {number} [opcoes.estoqueMinimo] — vence o
 *   `estoque_minimo_seguranca` da configuração.
 * @param {Function} [opcoes.enriquecerTitulo] — gancho opcional de IA:
 *   `async (tituloLimpo, candidato) => tituloEnriquecido`. Sem ele,
 *   nenhuma chamada externa acontece. Falha do gancho não quebra a
 *   descoberta: mantém o título limpo determinístico.
 * @param {Function} [opcoes.agora] — relógio injetável `() => ISO string`
 *   (testes). Padrão: `new Date().toISOString()`.
 * @returns {Promise<object>} relatório `{ dry_run, total_locais,
 *   ja_mapeados, sem_ean_valido, bloqueados_regulatorio,
 *   motivos_bloqueio, sem_estoque, novos_candidatos, inseridos,
 *   exemplos_bloqueados, candidatos }`. `candidatos` traz
 *   `{ ean, product_code, titulo_original, titulo_limpo, preco,
 *   estoque, fonte, payload_gs1 }`.
 */
async function descobrirNovosProdutos(db, opcoes = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('iFood: descobrirNovosProdutos exige um handle better-sqlite3 (db.prepare).');
  }
  const agoraIso = typeof opcoes.agora === 'function' ? opcoes.agora() : new Date().toISOString();
  const iniciadoEm = agoraIso;

  let config = null;
  try {
    config = obterIfoodConfig(db);
  } catch (_e) {
    config = null;
  }
  const dryRun =
    opcoes.dryRun !== undefined
      ? !!opcoes.dryRun
      : config
        ? config.dry_run !== 0
        : true;
  const limiteBruto = Number(opcoes.limit);
  const limit = Number.isFinite(limiteBruto)
    ? Math.min(Math.max(Math.trunc(limiteBruto), 1), 5000)
    : 1000;
  const estoqueMinimo =
    opcoes.estoqueMinimo !== undefined
      ? Number(opcoes.estoqueMinimo)
      : config && Number.isFinite(Number(config.estoque_minimo_seguranca))
        ? Number(config.estoque_minimo_seguranca)
        : 1;

  const relatorio = {
    dry_run: dryRun,
    estoque_minimo_seguranca: estoqueMinimo,
    total_locais: 0,
    ja_mapeados: 0,
    sem_ean_valido: 0,
    bloqueados_regulatorio: 0,
    motivos_bloqueio: {},
    sem_estoque: 0,
    novos_candidatos: 0,
    inseridos: 0,
    exemplos_bloqueados: [],
    candidatos: []
  };

  const { comEan, semEan } = lerCandidatosLocais(db, limit);
  relatorio.total_locais = comEan.length + semEan.length;
  relatorio.sem_ean_valido += semEan.length;

  const mapeados = carregarEansMapeados(db);
  const enriquecer =
    typeof opcoes.enriquecerTitulo === 'function' ? opcoes.enriquecerTitulo : null;

  for (const item of comEan) {
    if (mapeados.has(item.ean)) {
      relatorio.ja_mapeados += 1;
      continue;
    }
    // Trava regulatória (EAN, preço, controlados, antimicrobianos...).
    const avaliacao = avaliarElegibilidadeIfood({
      ean: item.ean,
      descricao: item.titulo_original,
      nome: item.titulo_original,
      apresentacao: item.apresentacao,
      grupo: item.grupo,
      categoria: item.categoria,
      preco_venda_vigente: item.preco
    });
    if (!avaliacao.elegivel) {
      relatorio.bloqueados_regulatorio += 1;
      const motivo = avaliacao.motivo_bloqueio || 'BLOQUEADO';
      relatorio.motivos_bloqueio[motivo] = (relatorio.motivos_bloqueio[motivo] || 0) + 1;
      if (relatorio.exemplos_bloqueados.length < 10) {
        relatorio.exemplos_bloqueados.push({
          ean: item.ean,
          titulo: item.titulo_original,
          motivo_bloqueio: motivo
        });
      }
      continue;
    }
    // Estoque acima do mínimo de segurança (null conta como zero).
    const estoque = Number.isFinite(item.estoque) ? item.estoque : 0;
    if (estoque <= estoqueMinimo) {
      relatorio.sem_estoque += 1;
      continue;
    }
    const tituloLimpo = limparTituloComercial(item.titulo_original) || item.titulo_original;
    const candidato = {
      ean: item.ean,
      product_code: item.product_code,
      titulo_original: item.titulo_original,
      titulo_limpo: tituloLimpo,
      preco: item.preco,
      estoque,
      fonte: item.fonte
    };
    if (enriquecer) {
      try {
        const enriquecido = await enriquecer(tituloLimpo, candidato);
        if (typeof enriquecido === 'string' && enriquecido.trim() !== '') {
          candidato.titulo_limpo = enriquecido.trim();
        }
      } catch (_e) {
        // Gancho falhou: mantém o título limpo determinístico.
      }
    }
    candidato.payload_gs1 = prepararPayloadCatalogoGlobal(candidato);
    relatorio.candidatos.push(candidato);
    relatorio.novos_candidatos += 1;
    if (!dryRun) {
      try {
        inserirCandidato(db, candidato, new Date().toISOString());
        relatorio.inseridos += 1;
      } catch (e) {
        // Corrida com outra inserção do mesmo EAN: conta como já mapeado.
        relatorio.inseridos += 0;
        relatorio.ja_mapeados += 1;
        relatorio.novos_candidatos -= 1;
        relatorio.candidatos.pop();
      }
    }
  }

  gravarLogDescoberta(db, {
    dryRun,
    relatorio,
    iniciadoEm,
    terminadoEm: new Date().toISOString()
  });
  return relatorio;
}

/**
 * Lista os candidatos aguardando revisão (`PENDENTE_REVISAO`), mais
 * recentes primeiro. Devolve linhas normalizadas (camelCase).
 */
function listarPendentes(db, limit = 50) {
  const limiteBruto = Number(limit);
  const limite = Number.isFinite(limiteBruto)
    ? Math.min(Math.max(Math.trunc(limiteBruto), 1), 500)
    : 50;
  let linhas = [];
  try {
    linhas = db
      .prepare(
        `SELECT id, product_code, ean, ifood_item_id, ifood_sku,
                ifood_category_id, titulo_ifood, foto_url, status,
                created_at, updated_at
           FROM ifood_catalog_map
          WHERE status = ?
          ORDER BY created_at DESC
          LIMIT ?`
      )
      .all(STATUS_PENDENTE_REVISAO, limite);
  } catch (_e) {
    linhas = [];
  }
  return (linhas || []).map((linha) => ({
    id: linha.id,
    productCode: linha.product_code || null,
    ean: linha.ean,
    ifoodItemId: linha.ifood_item_id || null,
    ifoodSku: linha.ifood_sku || null,
    ifoodCategoryId: linha.ifood_category_id || null,
    tituloIfood: linha.titulo_ifood || null,
    fotoUrl: linha.foto_url || null,
    status: linha.status,
    createdAt: linha.created_at || null,
    updatedAt: linha.updated_at || null
  }));
}

function buscarLinhaMapa(db, id) {
  return db.prepare('SELECT * FROM ifood_catalog_map WHERE id = ?').get(id) || null;
}

function normalizarLinhaMapa(linha) {
  return {
    id: linha.id,
    productCode: linha.product_code || null,
    ean: linha.ean,
    ifoodItemId: linha.ifood_item_id || null,
    ifoodSku: linha.ifood_sku || null,
    ifoodCategoryId: linha.ifood_category_id || null,
    tituloIfood: linha.titulo_ifood || null,
    fotoUrl: linha.foto_url || null,
    status: linha.status,
    lastError: linha.last_error || null,
    createdAt: linha.created_at || null,
    updatedAt: linha.updated_at || null
  };
}

function erroHttp(statusHttp, mensagem) {
  const erro = new Error(mensagem);
  erro.statusHttp = statusHttp;
  return erro;
}

/**
 * Aprova um candidato (`PENDENTE_REVISAO` -> `APROVADO`). A aprovação é
 * a decisão de revisão: a publicação em si acontece no Delta Sync da
 * Fase 3, que calcula o status operacional (ATIVO/PAUSADO).
 */
function aprovarCandidato(db, id, agoraIso) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('iFood: aprovarCandidato exige um handle better-sqlite3 (db.prepare).');
  }
  const agora = agoraIso || new Date().toISOString();
  const linha = buscarLinhaMapa(db, id);
  if (!linha) throw erroHttp(404, `iFood: candidato "${id}" não encontrado em ifood_catalog_map.`);
  if (linha.status !== STATUS_PENDENTE_REVISAO) {
    throw erroHttp(
      400,
      `iFood: candidato "${id}" não está PENDENTE_REVISAO (status atual: ${linha.status}).`
    );
  }
  db.prepare(
    'UPDATE ifood_catalog_map SET status = ?, updated_at = ? WHERE id = ?'
  ).run(STATUS_APROVADO, agora, id);
  return normalizarLinhaMapa(buscarLinhaMapa(db, id));
}

/**
 * Rejeita um candidato (`PENDENTE_REVISAO` -> `REJEITADO`) com motivo
 * obrigatório, gravado em `last_error` para auditoria.
 */
function rejeitarCandidato(db, id, motivo, agoraIso) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('iFood: rejeitarCandidato exige um handle better-sqlite3 (db.prepare).');
  }
  const motivoLimpo = typeof motivo === 'string' ? motivo.trim() : '';
  if (motivoLimpo === '') {
    throw erroHttp(400, 'iFood: rejeitar exige um motivo (campo "motivo").');
  }
  const agora = agoraIso || new Date().toISOString();
  const linha = buscarLinhaMapa(db, id);
  if (!linha) throw erroHttp(404, `iFood: candidato "${id}" não encontrado em ifood_catalog_map.`);
  if (linha.status !== STATUS_PENDENTE_REVISAO) {
    throw erroHttp(
      400,
      `iFood: candidato "${id}" não está PENDENTE_REVISAO (status atual: ${linha.status}).`
    );
  }
  db.prepare(
    'UPDATE ifood_catalog_map SET status = ?, last_error = ?, updated_at = ? WHERE id = ?'
  ).run(STATUS_REJEITADO, motivoLimpo, agora, id);
  return normalizarLinhaMapa(buscarLinhaMapa(db, id));
}

module.exports = {
  descobrirNovosProdutos,
  listarPendentes,
  aprovarCandidato,
  rejeitarCandidato,
  limparTituloComercial,
  prepararPayloadCatalogoGlobal,
  normalizarEan,
  STATUS_PENDENTE_REVISAO,
  STATUS_APROVADO,
  STATUS_REJEITADO
};
