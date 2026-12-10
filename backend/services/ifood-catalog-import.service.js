/**
 * ================================================================================
 * Belinha — Importador do catálogo atual do iFood — iFood Direto, Fase 2
 * Issue #22
 * ================================================================================
 *
 * Baixa 100% dos produtos atualmente cadastrados na loja do iFood (feitos
 * pela NAPP) para preservar todas as fotos, títulos e categorias antes de
 * assumir o controle de estoque/preço por EAN (Fase 3).
 *
 * - Consome `listarCatalogos(merchantId)` e `listarItensCatalogo(merchantId,
 *   catalogId)` de `backend/services/ifood-api.service.js`. O cliente é
 *   injetável (`opcoes.cliente`) para testes offline; sem ele, um cliente
 *   real é criado com o `dryRun` da configuração.
 * - Extrai EAN-8/EAN-13 normalizado (só dígitos, com dígito verificador GS1
 *   válido), `ifood_item_id`, `ifood_sku`, `ifood_category_id`,
 *   `titulo_ifood`, `foto_url` e status ativo/inativo.
 * - Cruza por EAN com a base local (`products.barcode` primeiro, depois
 *   `digifarma_products_cache.codigo_barras`) e faz upsert em
 *   `ifood_catalog_map` preservando `titulo_ifood` e `foto_url`, sem
 *   duplicar EAN (`ean` é UNIQUE; `id = ean`, mesmo alinhamento da Fase 3).
 * - Devolve relatório de conciliação: `total_ifood`,
 *   `vinculados_automaticamente`, `sem_match_local`, `sem_ean_valido`,
 *   `duplicados_ifood`.
 *
 * ATENÇÃO — formato da resposta da Merchant API: os caminhos e corpos
 * seguem a Merchant API pública do iFood, mas DEVEM ser confirmados contra
 * a documentação oficial antes da primeira chamada real. Por isso a
 * extração é tolerante: aceita lista pura ou `{ catalogs: [...] }` /
 * `{ items: [...] }` / `{ data: [...] }`, e procura o EAN em vários campos
 * (`ean`, `gtin`, `barcode`, `externalCode`, `sku`). Se o formato real
 * divergir, só `extrairItemCatalogo` / `extrairCatalogos` / `extrairItens`
 * precisam mudar.
 *
 * Segurança: somente leitura na API do iFood + gravação local em
 * `ifood_catalog_map` (e uma linha de auditoria em `ifood_sync_log`).
 * Com `dryRun = 1` nada é gravado — o relatório é calculado do mesmo
 * jeito. Nenhuma credencial é lida ou guardada aqui (só os nomes das
 * variáveis de ambiente, via `ifood-api.service.js`).
 *
 * Uso:
 *   const { importarCatalogoIfood } = require('./ifood-catalog-import.service.js');
 *   const relatorio = await importarCatalogoIfood(db, { merchantId: 'abc' });
 */
'use strict';

const { criarIfoodClient } = require('./ifood-api.service.js');
const { obterIfoodConfig } = require('./ifood-schema.js');

const STATUS_PENDENTE_REVISAO = 'PENDENTE_REVISAO';

/**
 * Dígito verificador GS1 (EAN-8/EAN-13): soma os dígitos nas posições
 * ímpares (da esquerda, sem o dígito verificador) + 3x os das pares;
 * o verificador é `(10 - soma % 10) % 10`.
 */
function digitoVerificadorGs1(digitosSemVerificador) {
  let soma = 0;
  for (let i = 0; i < digitosSemVerificador.length; i++) {
    const digito = Number(digitosSemVerificador[i]);
    soma += i % 2 === 0 ? digito : digito * 3;
  }
  return (10 - (soma % 10)) % 10;
}

/**
 * Normaliza um valor para EAN-8 ou EAN-13 válido: remove tudo que não é
 * dígito e exige 8 ou 13 dígitos com dígito verificador GS1 correto.
 * Retorna o EAN normalizado ou null quando inválido/ausente.
 */
function normalizarEan(valor) {
  if (valor === undefined || valor === null) return null;
  const digitos = String(valor).replace(/\D/g, '');
  if (digitos.length !== 8 && digitos.length !== 13) return null;
  const corpo = digitos.slice(0, -1);
  const verificador = Number(digitos[digitos.length - 1]);
  if (digitoVerificadorGs1(corpo) !== verificador) return null;
  return digitos;
}

function textoOuNull(valor) {
  if (valor === undefined || valor === null) return null;
  const texto = String(valor).trim();
  return texto === '' ? null : texto;
}

function extrairLista(resposta, chave) {
  if (Array.isArray(resposta)) return resposta;
  if (resposta && Array.isArray(resposta[chave])) return resposta[chave];
  if (resposta && Array.isArray(resposta.data)) return resposta.data;
  return [];
}

/**
 * Normaliza a resposta de `listarCatalogos` para
 * `[{ id, nome }]`. Aceita lista pura, `{ catalogs: [...] }` ou
 * `{ data: [...] }`.
 */
function extrairCatalogos(resposta) {
  return extrairLista(resposta, 'catalogs')
    .map((catalogo) => ({
      id: textoOuNull(catalogo && (catalogo.id || catalogo.catalogId)),
      nome: textoOuNull(catalogo && (catalogo.name || catalogo.nome || catalogo.title))
    }))
    .filter((catalogo) => catalogo.id !== null);
}

/**
 * Extrai os campos que a Fase 2 preserva de um item bruto do catálogo
 * iFood. A extração é tolerante a variações de nome de campo (ver o
 * cabeçalho do módulo).
 * @returns {object} `{ ean, ifood_item_id, ifood_sku, ifood_category_id,
 *   titulo_ifood, foto_url, ativo, bruto }`.
 */
function extrairItemCatalogo(itemBruto) {
  const item = itemBruto || {};
  const candidatosEan = [
    item.ean,
    item.gtin,
    item.barcode,
    item.codigoBarras,
    item.externalCode,
    item.external_code,
    item.sku
  ];
  let ean = null;
  for (const candidato of candidatosEan) {
    ean = normalizarEan(candidato);
    if (ean !== null) break;
  }
  const categoria = item.categoryId || item.category_id || (item.category && item.category.id);
  const statusBruto =
    item.status !== undefined && item.status !== null
      ? String(item.status).trim().toUpperCase()
      : null;
  let ativo = true;
  if (statusBruto !== null) {
    ativo = !['UNAVAILABLE', 'INACTIVE', 'INATIVO', 'PAUSED', 'PAUSADO', 'DISABLED'].includes(
      statusBruto
    );
  } else if (typeof item.available === 'boolean') {
    ativo = item.available;
  } else if (typeof item.active === 'boolean') {
    ativo = item.active;
  }
  return {
    ean,
    ifood_item_id: textoOuNull(item.id || item.itemId || item.externalId),
    ifood_sku: textoOuNull(item.sku || item.externalCode || item.external_code),
    ifood_category_id: textoOuNull(categoria),
    titulo_ifood: textoOuNull(item.name || item.title || item.nome || item.titulo),
    foto_url: textoOuNull(item.imageUrl || item.image_url || item.image || item.photoUrl),
    ativo,
    bruto: item
  };
}

/**
 * Normaliza a resposta de `listarItensCatalogo` para a lista de itens
 * extraídos. Aceita lista pura, `{ items: [...] }` ou `{ data: [...] }`.
 */
function extrairItens(resposta) {
  return extrairLista(resposta, 'items').map(extrairItemCatalogo);
}

/**
 * Busca o produto local por EAN: `products.barcode` primeiro (tabela
 * mestre do ERP), depois `digifarma_products_cache.codigo_barras`.
 * Tabelas ausentes (ex.: banco de teste mínimo) contam como "sem match",
 * nunca quebram a importação.
 * @returns {object|null} `{ product_code, fonte }` ou null.
 */
function buscarProdutoLocal(db, ean) {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const produto = db
      .prepare('SELECT code FROM products WHERE barcode = ? LIMIT 1')
      .get(ean);
    if (produto && produto.code) {
      return { product_code: String(produto.code), fonte: 'products' };
    }
  } catch (_e) {
    // Tabela products ausente: tenta o cache do Digifarma.
  }
  try {
    const cache = db
      .prepare('SELECT produto_id FROM digifarma_products_cache WHERE codigo_barras = ? LIMIT 1')
      .get(ean);
    if (cache && cache.produto_id) {
      return { product_code: String(cache.produto_id), fonte: 'digifarma_products_cache' };
    }
  } catch (_e) {
    // Tabela de cache ausente: sem match local.
  }
  return null;
}

/**
 * Upsert de um item extraído em `ifood_catalog_map` (`id = ean`, mesmo
 * alinhamento da Fase 3). Preserva `titulo_ifood` e `foto_url` vindos
 * do iFood; na re-importação atualiza os campos com os valores mais
 * recentes, sem duplicar EAN e sem resetar o `status` de uma linha
 * existente (a revisão manual da Fase 1 é soberana).
 */
function upsertMapaCatalogo(db, extraido, produtoLocal, agoraIso) {
  const existente = db
    .prepare('SELECT id, status FROM ifood_catalog_map WHERE ean = ?')
    .get(extraido.ean);
  if (existente) {
    db.prepare(
      `UPDATE ifood_catalog_map
          SET product_code = ?, ifood_item_id = ?, ifood_sku = ?,
              ifood_category_id = ?, titulo_ifood = ?, foto_url = ?,
              updated_at = ?
        WHERE ean = ?`
    ).run(
      produtoLocal ? produtoLocal.product_code : null,
      extraido.ifood_item_id,
      extraido.ifood_sku,
      extraido.ifood_category_id,
      extraido.titulo_ifood,
      extraido.foto_url,
      agoraIso,
      extraido.ean
    );
    return { criado: false, status: existente.status };
  }
  db.prepare(
    `INSERT INTO ifood_catalog_map
       (id, product_code, ean, ifood_item_id, ifood_sku, ifood_category_id,
        titulo_ifood, foto_url, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    extraido.ean,
    produtoLocal ? produtoLocal.product_code : null,
    extraido.ean,
    extraido.ifood_item_id,
    extraido.ifood_sku,
    extraido.ifood_category_id,
    extraido.titulo_ifood,
    extraido.foto_url,
    STATUS_PENDENTE_REVISAO,
    agoraIso,
    agoraIso
  );
  return { criado: true, status: STATUS_PENDENTE_REVISAO };
}

/**
 * Grava uma linha de auditoria em `ifood_sync_log` (visível no
 * `GET /api/ifood-direct/logs`). Falha no log nunca quebra a importação.
 */
function gravarLogImportacao(db, { dryRun, relatorio, iniciadoEm, terminadoEm }) {
  try {
    db.prepare(
      `INSERT INTO ifood_sync_log
         (started_at, finished_at, dry_run, trigger_source, items_checked,
          items_updated, items_paused, items_blocked, errors_count, summary_json)
       VALUES (?, ?, ?, 'importar-catalogo', ?, ?, 0, ?, ?, ?)`
    ).run(
      iniciadoEm,
      terminadoEm,
      dryRun ? 1 : 0,
      relatorio.total_ifood,
      relatorio.vinculados_automaticamente,
      relatorio.sem_match_local,
      relatorio.sem_ean_valido,
      JSON.stringify(relatorio)
    );
  } catch (_e) {
    // Log é auditoria: nunca quebra a importação.
  }
}

/**
 * Importa o catálogo atual do iFood e concilia por EAN com a base local.
 *
 * @param {object} db handle better-sqlite3 (precisa de `prepare`).
 * @param {object} [opcoes]
 * @param {string} [opcoes.merchantId] — padrão: `merchant_id` de
 *   `ifood_config` (linha `primary`).
 * @param {string} [opcoes.catalogId] — importa só este catálogo; sem ele,
 *   importa todos os catálogos do merchant.
 * @param {object} [opcoes.cliente] — cliente iFood injetável com
 *   `listarCatalogos(merchantId)` e `listarItensCatalogo(merchantId,
 *   catalogId)` (testes offline). Sem ele, cria um cliente real com o
 *   `dryRun` da configuração.
 * @param {boolean} [opcoes.dryRun] — quando definido, vence o `dry_run`
 *   da configuração. Com `dry_run = 1` nada é gravado.
 * @param {Function} [opcoes.agora] — relógio injetável `() => ISO string`
 *   (testes). Padrão: `new Date().toISOString()`.
 * @returns {Promise<object>} relatório de conciliação `{ merchant_id,
 *   dry_run, catalogos_importados, total_ifood, vinculados_automaticamente,
 *   sem_match_local, sem_ean_valido, duplicados_ifood,
 *   exemplos_sem_match, exemplos_sem_ean, erro? }`.
 */
async function importarCatalogoIfood(db, opcoes = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('iFood: importarCatalogoIfood exige um handle better-sqlite3 (db.prepare).');
  }
  const agoraIso = typeof opcoes.agora === 'function' ? opcoes.agora() : new Date().toISOString();
  const iniciadoEm = agoraIso;

  let config = null;
  try {
    config = obterIfoodConfig(db);
  } catch (_e) {
    config = null;
  }
  const merchantId = opcoes.merchantId || (config && config.merchant_id) || null;
  if (!merchantId || typeof merchantId !== 'string') {
    throw new Error(
      'iFood: merchantId é obrigatório para importar o catálogo (passe merchantId ou configure merchant_id em ifood_config).'
    );
  }
  const dryRun =
    opcoes.dryRun !== undefined
      ? !!opcoes.dryRun
      : config
        ? config.dry_run !== 0
        : true;

  const cliente = opcoes.cliente || criarIfoodClient({ dryRun });

  const relatorio = {
    merchant_id: merchantId,
    dry_run: dryRun,
    catalogos_importados: 0,
    total_ifood: 0,
    vinculados_automaticamente: 0,
    sem_match_local: 0,
    sem_ean_valido: 0,
    duplicados_ifood: 0,
    exemplos_sem_match: [],
    exemplos_sem_ean: []
  };

  const catalogos = extrairCatalogos(await cliente.listarCatalogos(merchantId));
  const catalogosAlvo = opcoes.catalogId
    ? catalogos.filter((catalogo) => catalogo.id === opcoes.catalogId)
    : catalogos;
  if (catalogosAlvo.length === 0) {
    relatorio.erro = 'NENHUM_CATALOGO_ENCONTRADO';
    gravarLogImportacao(db, {
      dryRun,
      relatorio,
      iniciadoEm,
      terminadoEm: new Date().toISOString()
    });
    return relatorio;
  }

  const eansVistos = new Set();
  for (const catalogo of catalogosAlvo) {
    const itens = extrairItens(await cliente.listarItensCatalogo(merchantId, catalogo.id));
    relatorio.catalogos_importados += 1;
    for (const extraido of itens) {
      relatorio.total_ifood += 1;
      if (!extraido.ean) {
        relatorio.sem_ean_valido += 1;
        if (relatorio.exemplos_sem_ean.length < 10) {
          relatorio.exemplos_sem_ean.push({
            ifood_item_id: extraido.ifood_item_id,
            titulo_ifood: extraido.titulo_ifood
          });
        }
        continue;
      }
      if (eansVistos.has(extraido.ean)) {
        relatorio.duplicados_ifood += 1;
        continue;
      }
      eansVistos.add(extraido.ean);
      const produtoLocal = buscarProdutoLocal(db, extraido.ean);
      if (produtoLocal) {
        relatorio.vinculados_automaticamente += 1;
      } else {
        relatorio.sem_match_local += 1;
        if (relatorio.exemplos_sem_match.length < 10) {
          relatorio.exemplos_sem_match.push({
            ean: extraido.ean,
            ifood_item_id: extraido.ifood_item_id,
            titulo_ifood: extraido.titulo_ifood
          });
        }
      }
      if (!dryRun) {
        upsertMapaCatalogo(db, extraido, produtoLocal, new Date().toISOString());
      }
    }
  }

  gravarLogImportacao(db, {
    dryRun,
    relatorio,
    iniciadoEm,
    terminadoEm: new Date().toISOString()
  });
  return relatorio;
}

module.exports = {
  importarCatalogoIfood,
  normalizarEan,
  extrairItemCatalogo,
  extrairCatalogos,
  extrairItens,
  buscarProdutoLocal,
  upsertMapaCatalogo,
  STATUS_PENDENTE_REVISAO
};
