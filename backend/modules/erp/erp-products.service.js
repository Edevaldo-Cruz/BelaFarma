/**
 * Belinha ERP - Products Service
 * Gestão rápida de produtos e estoque no banco nativo.
 */

const { classifyProduct } = require('./controlled-medications.service');

// Banco real sob demanda: importar o serviço em teste não abre o SQLite da
// farmácia. Funções alteradas na Issue #41 aceitam deps.db injetado.
function resolveDb(deps = {}) {
  return deps.db || require('./erp-database').db;
}

const db = new Proxy({}, {
  get(_target, prop) {
    const realDb = resolveDb();
    const value = realDb[prop];
    return typeof value === 'function' ? value.bind(realDb) : value;
  }
});

function enrichProduct(p, deps = {}) {
  const dbConn = resolveDb(deps);
  if (!p) return null;
  const classification = classifyProduct(p);

  // Regras de Preço Escalonado ativas vinculadas ao produto
  let tieredRules = [];
  try {
    const normCode = p.code ? String(p.code).trim().replace(/\.0+$/, '') : null;
    const hoje = new Date();
    const hojeStr = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}-${String(hoje.getDate()).padStart(2, '0')}`;
    tieredRules = dbConn.prepare(`
      SELECT id, product_id, barcode, product_name, quantity, package_price, unit_effective_price,
             active, start_date, end_date, is_permanent
      FROM tiered_pricing
      WHERE active = 1
        AND (start_date IS NULL OR start_date <= ?)
        AND (is_permanent = 1 OR end_date IS NULL OR end_date >= ?)
        AND (
          (? IS NOT NULL AND barcode = ?) OR
          (? IS NOT NULL AND product_id = ?)
        )
      ORDER BY quantity ASC
    `).all(hojeStr, hojeStr, p.barcode, p.barcode, normCode, normCode);
  } catch (e) {}

  return {
    ...p,
    crediario_price: parseFloat(p.crediario_price || 0) || 0,
    promo_vista: p.promo_vista === 'S' ? 'S' : 'N',
    promo_convenio: p.promo_convenio === 'S' ? 'S' : 'N',
    is_controlado: classification.is_controlado,
    recipe_type: classification.recipe_type,
    recipe_label: classification.label,
    recipe_color_theme: classification.color_theme,
    substancia_classe: classification.substancia_classe,
    tiered_rules: tieredRules
  };
}

/**
 * Gera variações normalizadas de código de barras / código interno
 * para suportar leitores com espaços, caracteres de controle, EAN-14 com zero à esquerda,
 * UPC-A (12 dígitos) e códigos que iniciam com zeros.
 */
function buildBarcodeCandidates(codigoOuEan) {
  const raw = String(codigoOuEan || '')
    .replace(/[\r\n\t\x00-\x1F\x7F]/g, '')
    .trim()
    .replace(/\.0+$/, '');
  const cleanNoSpaces = raw.replace(/\s+/g, '');
  if (!raw && !cleanNoSpaces) {
    return { raw: '', cleanNoSpaces: '', noLeadingZeros: '', candidates: [] };
  }

  const candidateSet = new Set();
  if (raw) candidateSet.add(raw);
  if (cleanNoSpaces) candidateSet.add(cleanNoSpaces);

  let noLeadingZeros = '';
  if (/^\d+$/.test(cleanNoSpaces)) {
    noLeadingZeros = cleanNoSpaces.replace(/^0+/, '');
    if (noLeadingZeros) {
      candidateSet.add(noLeadingZeros);
      if (noLeadingZeros.length >= 6 && noLeadingZeros.length <= 13) {
        candidateSet.add(noLeadingZeros.padStart(13, '0'));
      }
      if (noLeadingZeros.length >= 6 && noLeadingZeros.length <= 14) {
        candidateSet.add(noLeadingZeros.padStart(14, '0'));
      }
    }
    if (cleanNoSpaces.length === 14 && cleanNoSpaces.startsWith('0')) {
      candidateSet.add(cleanNoSpaces.slice(1));
    }
  }

  return {
    raw,
    cleanNoSpaces,
    noLeadingZeros,
    candidates: Array.from(candidateSet)
  };
}

/**
 * Busca rápida de produto na tabela local products usando candidatos normalizados
 */
function findInProductsLocal(parsed) {
  if (!parsed || !parsed.candidates || parsed.candidates.length === 0) return null;

  const barcodePlaceholders = parsed.candidates.map(() => '?').join(', ');
  const codeCandidates = parsed.cleanNoSpaces && /^\d+$/.test(parsed.cleanNoSpaces)
    ? [...parsed.candidates, `${parsed.cleanNoSpaces}.0`]
    : parsed.candidates;
  const codePlaceholders = codeCandidates.map(() => '?').join(', ');

  let found = db.prepare(`
    SELECT p.*,
           COALESCE(c.vendas_30d, p.vendas_30d, 0) as vendas_30d,
           COALESCE(c.vendas_10m, p.vendas_10m, 0) as vendas_10m
    FROM products p 
    LEFT JOIN compras_estoque_cache c ON (c.ean = p.barcode AND c.ean IS NOT NULL AND c.ean != '')
    WHERE (p.barcode IN (${barcodePlaceholders}) OR p.barcode_hospitalar IN (${barcodePlaceholders}) OR p.code IN (${codePlaceholders}))
      AND p.is_active = 1
    ORDER BY
      (p.code NOT LIKE '%.0') DESC,
      (p.stock_qty > 0) DESC,
      ((CASE WHEN p.promo_price > 0 THEN p.promo_price ELSE p.sale_price END) > 0.5) DESC,
      p.stock_qty DESC
    LIMIT 1
  `).get(...parsed.candidates, ...parsed.candidates, ...codeCandidates);

  if (!found && parsed.noLeadingZeros && parsed.noLeadingZeros.length >= 6) {
    found = db.prepare(`
      SELECT p.*,
             COALESCE(c.vendas_30d, p.vendas_30d, 0) as vendas_30d,
             COALESCE(c.vendas_10m, p.vendas_10m, 0) as vendas_10m
      FROM products p 
      LEFT JOIN compras_estoque_cache c ON (c.ean = p.barcode AND c.ean IS NOT NULL AND c.ean != '')
      WHERE (
          (p.barcode IS NOT NULL AND TRIM(p.barcode) != '' AND LTRIM(TRIM(p.barcode), '0') = ?)
          OR
          (p.barcode_hospitalar IS NOT NULL AND TRIM(p.barcode_hospitalar) != '' AND LTRIM(TRIM(p.barcode_hospitalar), '0') = ?)
        )
        AND p.is_active = 1
      ORDER BY
        (p.code NOT LIKE '%.0') DESC,
        (p.stock_qty > 0) DESC,
        ((CASE WHEN p.promo_price > 0 THEN p.promo_price ELSE p.sale_price END) > 0.5) DESC,
        p.stock_qty DESC
      LIMIT 1
    `).get(parsed.noLeadingZeros, parsed.noLeadingZeros);
  }

  return found || null;
}

/**
 * Fallback no cache local digifarma_products_cache quando não localizado em products,
 * promovendo/reativando o produto na tabela products.
 */
function findInDigifarmaCacheAndPromote(parsed) {
  if (!parsed || !parsed.candidates || parsed.candidates.length === 0) return null;

  try {
    const placeholders = parsed.candidates.map(() => '?').join(', ');
    let cached = db.prepare(`
      SELECT *
      FROM digifarma_products_cache
      WHERE codigo_barras IN (${placeholders})
         OR codigo_barras_hospitalar IN (${placeholders})
         OR produto_id IN (${placeholders})
      ORDER BY (estoque_atual > 0) DESC, (preco_venda > 0.5) DESC, estoque_atual DESC
      LIMIT 1
    `).get(...parsed.candidates, ...parsed.candidates, ...parsed.candidates);

    if (!cached && parsed.noLeadingZeros && parsed.noLeadingZeros.length >= 6) {
      cached = db.prepare(`
        SELECT *
        FROM digifarma_products_cache
        WHERE (
            (codigo_barras IS NOT NULL AND TRIM(codigo_barras) != '' AND LTRIM(TRIM(codigo_barras), '0') = ?)
            OR
            (codigo_barras_hospitalar IS NOT NULL AND TRIM(codigo_barras_hospitalar) != '' AND LTRIM(TRIM(codigo_barras_hospitalar), '0') = ?)
          )
        ORDER BY (estoque_atual > 0) DESC, (preco_venda > 0.5) DESC, estoque_atual DESC
        LIMIT 1
      `).get(parsed.noLeadingZeros, parsed.noLeadingZeros);
    }

    if (!cached) return null;

    const cleanCode = String(cached.produto_id || '').trim().replace(/\.0+$/, '');
    if (!cleanCode) return null;

    const cleanBarcode = String(cached.codigo_barras || '').trim().replace(/\s+/g, '');
    const cleanBarcodeHosp = String(cached.codigo_barras_hospitalar || '').trim().replace(/\s+/g, '');
    const salePrice = Number(cached.preco_normal) > 0 ? Number(cached.preco_normal) : Number(cached.preco_venda || 0);
    const promoPrice = Number(cached.preco_promocao || 0);
    const crediarioPrice = Number(cached.preco_crediario || 0);
    const promoVista = cached.promocao_vista === 'S' ? 'S' : 'N';
    const promoConvenio = cached.promocao_convenio === 'S' ? 'S' : 'N';
    const costPrice = Number(cached.preco_custo || 0);
    const stockQty = Number(cached.estoque_atual || 0);

    db.prepare(`
      INSERT INTO products (
        code, barcode, barcode_hospitalar, name, presentation, category_id,
        sale_price, promo_price, crediario_price, promo_vista, promo_convenio, cost_price, stock_qty, curve,
        tributacao_monofasica, cst_pis, cst_cofins, aliquota_st, imposto_aliq, ncm, cest,
        is_active, updated_at
      ) VALUES (
        ?, ?, ?, ?, '', ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        1, datetime('now', 'localtime')
      )
      ON CONFLICT(code) DO UPDATE SET
        barcode = CASE WHEN excluded.barcode != '' THEN excluded.barcode ELSE products.barcode END,
        barcode_hospitalar = CASE WHEN excluded.barcode_hospitalar != '' THEN excluded.barcode_hospitalar ELSE products.barcode_hospitalar END,
        sale_price = excluded.sale_price,
        promo_price = excluded.promo_price,
        crediario_price = excluded.crediario_price,
        promo_vista = excluded.promo_vista,
        promo_convenio = excluded.promo_convenio,
        cost_price = excluded.cost_price,
        stock_qty = excluded.stock_qty,
        is_active = 1,
        updated_at = datetime('now', 'localtime')
    `).run(
      cleanCode,
      cleanBarcode,
      cleanBarcodeHosp,
      String(cached.descricao || '').trim() || `PRODUTO ${cleanCode}`,
      cached.categoria_id || null,
      salePrice,
      promoPrice,
      crediarioPrice,
      promoVista,
      promoConvenio,
      costPrice,
      stockQty,
      cached.curva || 'C',
      cached.tributacao_monofasica || null,
      cached.cst_pis || null,
      cached.cst_cofins || null,
      cached.aliquota_st ?? null,
      cached.imposto_aliq ?? null,
      cached.ncm || null,
      cached.cest || null
    );

    return findInProductsLocal(parsed);
  } catch (e) {
    return null;
  }
}

/**
 * Tenta buscar um produto em tempo real no Firebird do Digifarma
 * caso ele tenha acabado de ser cadastrado no Digifarma e ainda não exista no SQLite local.
 */
async function syncSingleProductFromDigifarma(cleanQ) {
  if (!cleanQ) return null;
  try {
    const { queryDigifarma } = require('../../services/digifarma.service');
    const parsed = buildBarcodeCandidates(cleanQ);
    const raw = parsed.raw;
    const cleanNoSpaces = parsed.cleanNoSpaces;
    if (!raw && !cleanNoSpaces) return null;

    const barcodeCondParts = [];
    const params = [];
    const barcodeCandidates = parsed.candidates.slice(0, 6);
    for (const bc of barcodeCandidates) {
      barcodeCondParts.push('COD_BARRAS = ?');
      params.push(bc);
      barcodeCondParts.push('COD_BARRAS_HOSPITALAR = ?');
      params.push(bc);
    }

    const isNum = /^\d+$/.test(cleanNoSpaces);
    const numVal = isNum ? Number(cleanNoSpaces) : NaN;
    // PRODUTO_ID no Firebird é INTEGER (32 bits, máx 2.147.483.647).
    // Se for maior (como EAN-13 de 13 dígitos), não pode ser passado para PRODUTO_ID senão causa Integer Overflow!
    const canBeProdutoId = !isNaN(numVal) && numVal > 0 && numVal <= 2147483647;

    if (canBeProdutoId) {
      barcodeCondParts.push('PRODUTO_ID = ?');
      params.push(numVal);
    }

    const whereCond = `(${barcodeCondParts.join(' OR ')})`;

    const fbNew = await queryDigifarma(`
      SELECT FIRST 1
        PRODUTO_ID, PRODUTO, APRESENTACAO, COD_BARRAS, COD_BARRAS_HOSPITALAR, CATEGORIA_ID,
        PROD_SALDO, PROD_PRVENDA, PROD_PRCOMPRA, VALOR_ULT_COMPRA, PROD_CMV,
        PROD_PRPROMOCAO, PROD_PRCREDIARIO, PROMOCAO_VISTA, PROMOCAO_CONVENIO,
        TRIBUTACAO_MONOFASICA, CST_PIS, CST_COFINS,
        ALIQUOTA_ST, IMPOSTO_ALIQ, NCM, CEST, PSICOTROPICO, ANTIMICROBIANO, REGISTRO_MS
      FROM PRODUTOS
      WHERE ${whereCond} AND PROD_ATIVO = 'S'
      ORDER BY (CASE WHEN PROD_SALDO > 0 THEN 1 ELSE 0 END) DESC, PROD_SALDO DESC
    `, params, 2500);

    if (fbNew && fbNew.length > 0) {
      const p = fbNew[0];
      const cmv = parseFloat(p.PROD_CMV || 0);
      const pUlt = parseFloat(p.VALOR_ULT_COMPRA || 0);
      const pCompra = parseFloat(p.PROD_PRCOMPRA || 0);
      const custo = cmv > 0 ? cmv : (pUlt > 0 ? pUlt : pCompra);

      const newProd = {
        code: String(p.PRODUTO_ID).trim().replace(/\.0+$/, ''),
        barcode: (p.COD_BARRAS || '').trim(),
        barcode_hospitalar: (p.COD_BARRAS_HOSPITALAR || '').trim(),
        name: (p.PRODUTO || '').trim(),
        presentation: (p.APRESENTACAO || '').trim(),
        category_id: p.CATEGORIA_ID ? parseInt(p.CATEGORIA_ID, 10) : null,
        sale_price: parseFloat(p.PROD_PRVENDA || 0),
        promo_price: parseFloat(p.PROD_PRPROMOCAO || 0),
        crediario_price: parseFloat(p.PROD_PRCREDIARIO || 0),
        promo_vista: p.PROMOCAO_VISTA === 'S' ? 'S' : 'N',
        promo_convenio: p.PROMOCAO_CONVENIO === 'S' ? 'S' : 'N',
        cost_price: custo,
        stock_qty: parseFloat(p.PROD_SALDO || 0),
        curve: 'C',
        tributacao_monofasica: p.TRIBUTACAO_MONOFASICA || null,
        cst_pis: p.CST_PIS || null,
        cst_cofins: p.CST_COFINS || null,
        aliquota_st: p.ALIQUOTA_ST ? parseFloat(p.ALIQUOTA_ST) : null,
        imposto_aliq: p.IMPOSTO_ALIQ ? parseFloat(p.IMPOSTO_ALIQ) : null,
        ncm: p.NCM ? String(p.NCM).trim() : null,
        cest: p.CEST ? String(p.CEST).trim() : null,
        psicotropico: p.PSICOTROPICO === 'S' ? 'S' : 'N',
        antimicrobiano: p.ANTIMICROBIANO === 'S' ? 'S' : 'N',
        registro_ms: p.REGISTRO_MS ? String(p.REGISTRO_MS).trim() : '',
        is_active: 1
      };

      db.prepare(`
        INSERT OR REPLACE INTO products (
          code, barcode, barcode_hospitalar, name, presentation, category_id,
          sale_price, promo_price, crediario_price, promo_vista, promo_convenio, cost_price, stock_qty, curve,
          tributacao_monofasica, cst_pis, cst_cofins, aliquota_st, imposto_aliq, ncm, cest,
          psicotropico, antimicrobiano, registro_ms, is_active, updated_at
        ) VALUES (
          @code, @barcode, @barcode_hospitalar, @name, @presentation, @category_id,
          @sale_price, @promo_price, @crediario_price, @promo_vista, @promo_convenio, @cost_price, @stock_qty, @curve,
          @tributacao_monofasica, @cst_pis, @cst_cofins, @aliquota_st, @imposto_aliq, @ncm, @cest,
          @psicotropico, @antimicrobiano, @registro_ms, 1, datetime('now', 'localtime')
        )
      `).run(newProd);

      try {
        db.prepare(`
          INSERT OR REPLACE INTO digifarma_products_cache (
            produto_id, descricao, codigo_barras, codigo_barras_hospitalar, categoria_id, estoque_atual,
            preco_venda, preco_custo, preco_promocao, preco_normal,
            preco_crediario, promocao_vista, promocao_convenio, curva,
            tributacao_monofasica, cst_pis, cst_cofins, aliquota_st, imposto_aliq, ncm, cest,
            atualizado_em
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
        `).run(
          newProd.code,
          newProd.name + (newProd.presentation ? ` ${newProd.presentation}` : ''),
          newProd.barcode,
          newProd.barcode_hospitalar,
          newProd.category_id,
          newProd.stock_qty,
          newProd.promo_price > 0 ? newProd.promo_price : newProd.sale_price,
          newProd.cost_price,
          newProd.promo_price,
          newProd.sale_price,
          newProd.crediario_price,
          newProd.promo_vista,
          newProd.promo_convenio,
          newProd.curve,
          newProd.tributacao_monofasica,
          newProd.cst_pis,
          newProd.cst_cofins,
          newProd.aliquota_st,
          newProd.imposto_aliq,
          newProd.ncm,
          newProd.cest
        );
      } catch (eCache) {}

      console.log(`[Belinha ERP] ⚡ Produto ${newProd.code} - ${newProd.name} auto-importado do Digifarma com sucesso!`);
      return newProd;
    }
  } catch (err) {
    // Digifarma offline ou indisponível
  }
  return null;
}

/**
 * Busca produtos por código de barras, código interno ou nome
 * Otimizado para latência < 20ms no leitor e autocomplete do PDV,
 * priorizando produtos mais vendidos (curva A/volume de vendas) e com estoque.
 */
async function buscarProdutos({ query = '', limit = 30, onlyWithStock = false } = {}) {
  const cleanQ = String(query || '').replace(/[\r\n\t\x00-\x1F\x7F]/g, '').trim();
  const cleanNoSpaces = cleanQ.replace(/\s+/g, '');
  if (!cleanQ && !cleanNoSpaces) {
    let sql = `
      SELECT p.*,
             COALESCE(c.vendas_30d, p.vendas_30d, 0) as vendas_30d,
             COALESCE(c.vendas_10m, p.vendas_10m, 0) as vendas_10m
      FROM products p
      LEFT JOIN compras_estoque_cache c ON (c.ean = p.barcode AND c.ean IS NOT NULL AND c.ean != '')
      WHERE p.is_active = 1
    `;
    if (onlyWithStock) sql += ' AND p.stock_qty > 0';
    sql += `
      ORDER BY 
        (p.stock_qty > 0) DESC,
        COALESCE(c.vendas_30d, p.vendas_30d, 0) DESC,
        COALESCE(c.vendas_10m, p.vendas_10m, 0) DESC,
        CASE p.curve WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4 END ASC,
        p.name ASC
      LIMIT ?
    `;
    return db.prepare(sql).all(limit).map(enrichProduct);
  }

  // Se for código numérico (bipagem de EAN ou código interno, mesmo com espaços acidentais ou zeros à esquerda)
  if (/^\d+$/.test(cleanNoSpaces) || /^\d+$/.test(cleanQ)) {
    const parsed = buildBarcodeCandidates(cleanQ);
    // 1. Tenta correspondência exata ou normalizada no SQLite local (products -> cache Digifarma)
    const exact = findInProductsLocal(parsed) || findInDigifarmaCacheAndPromote(parsed);
    if (exact) {
      const enriched = enrichProduct(exact);
      if (enriched) enriched.code = String(enriched.code).replace(/\.0+$/, '');
      return [enriched];
    }

    // 2. Se não encontrou no SQLite local, busca em tempo real no Firebird do Digifarma!
    const fromDg = await syncSingleProductFromDigifarma(parsed.cleanNoSpaces || parsed.raw);
    if (fromDg) {
      return [enrichProduct(fromDg)];
    }
  }

  // 3. Busca por termo ou início de código
  const words = cleanQ.split(/\s+/).filter(Boolean);
  let whereClauses = ['p.is_active = 1', "p.code NOT LIKE '%.0'"];
  let params = [];

  if (words.length <= 1) {
    whereClauses.push('(p.barcode LIKE ? OR p.barcode LIKE ? OR p.barcode_hospitalar LIKE ? OR p.code LIKE ? OR p.name LIKE ?)');
    const pStr = `%${cleanQ}%`;
    const pNoSpaces = `%${cleanNoSpaces}%`;
    params.push(pStr, pNoSpaces, pNoSpaces, pStr, pStr);
  } else {
    // Suporte inteligente a múltiplos termos (ex: "amox 500" ou "dipirona gotas")
    const wordClauses = words.map(() => 'p.name LIKE ?').join(' AND ');
    whereClauses.push(`(p.barcode LIKE ? OR p.barcode_hospitalar LIKE ? OR p.code LIKE ? OR (${wordClauses}))`);
    params.push(`%${cleanQ}%`, `%${cleanNoSpaces}%`, `%${cleanQ}%`);
    words.forEach(w => params.push(`%${w}%`));
  }

  if (onlyWithStock) {
    whereClauses.push('p.stock_qty > 0');
  }

  let sql = `
    SELECT p.*,
           COALESCE(c.vendas_30d, p.vendas_30d, 0) as vendas_30d,
           COALESCE(c.vendas_10m, p.vendas_10m, 0) as vendas_10m
    FROM products p
    LEFT JOIN compras_estoque_cache c ON (c.ean = p.barcode AND c.ean IS NOT NULL AND c.ean != '')
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY 
      CASE WHEN p.barcode = ? OR p.barcode = ? OR p.code = ? THEN 0 ELSE 1 END ASC,
      (p.stock_qty > 0) DESC,
      COALESCE(c.vendas_30d, p.vendas_30d, 0) DESC,
      COALESCE(c.vendas_10m, p.vendas_10m, 0) DESC,
      CASE p.curve WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4 END ASC,
      p.name ASC
    LIMIT ?
  `;

  params.push(cleanQ, cleanNoSpaces, cleanQ, limit);
  const rawResults = db.prepare(sql).all(...params).map(enrichProduct);

  // Deduplicação resiliente por código canônico e EAN (elimina redundâncias e duplicatas)
  const seenKeys = new Set();
  const dedupedResults = [];
  for (const item of rawResults) {
    if (!item) continue;
    const cleanCode = String(item.code || '').trim().replace(/\.0+$/, '');
    const barcode = String(item.barcode || '').trim();
    const primaryKey = barcode ? `ean:${barcode}` : `code:${cleanCode}`;
    if (seenKeys.has(primaryKey) || (cleanCode && seenKeys.has(`code:${cleanCode}`))) {
      continue;
    }
    seenKeys.add(primaryKey);
    if (cleanCode) seenKeys.add(`code:${cleanCode}`);
    dedupedResults.push({
      ...item,
      code: cleanCode
    });
  }

  return dedupedResults;
}

/**
 * Busca síncrona ultra-rápida de um único produto no SQLite local (para checkout, transações e validações)
 */
function obterProdutoPorCodigoSync(codigoOuEan) {
  const parsed = buildBarcodeCandidates(codigoOuEan);
  if (!parsed.candidates.length) return null;

  const found = findInProductsLocal(parsed) || findInDigifarmaCacheAndPromote(parsed);
  if (!found) return null;

  const enriched = enrichProduct(found);
  if (enriched) enriched.code = String(enriched.code).replace(/\.0+$/, '');
  return enriched;
}

/**
 * Busca um único produto pelo EAN ou Código (products -> digifarma_products_cache -> Firebird)
 */
async function obterProdutoPorCodigo(codigoOuEan) {
  const parsed = buildBarcodeCandidates(codigoOuEan);
  if (!parsed.candidates.length) return null;

  const found = findInProductsLocal(parsed) || findInDigifarmaCacheAndPromote(parsed);
  if (found) {
    const enriched = enrichProduct(found);
    if (enriched) enriched.code = String(enriched.code).replace(/\.0+$/, '');
    return enriched;
  }

  // Se não encontrou no SQLite local, tenta buscar no Digifarma Firebird em tempo real
  const fromDg = await syncSingleProductFromDigifarma(parsed.cleanNoSpaces || parsed.raw);
  if (fromDg) {
    return enrichProduct(fromDg);
  }

  return null;
}

/**
 * Cadastra um novo produto no Belinha ERP e sincroniza com o Digifarma
 */
async function cadastrarProduto(dados) {
  const {
    code,
    barcode,
    name,
    presentation = '',
    category_id = null,
    sale_price = 0,
    promo_price = 0,
    cost_price = 0,
    stock_qty = 0,
    ncm = null,
    cest = null,
    psicotropico = 'N',
    antimicrobiano = 'N',
    recipe_type = null,
    registro_ms = ''
  } = dados;

  if (!name || !String(name).trim()) {
    throw new Error('O nome do produto é obrigatório.');
  }

  const cleanName = String(name).trim().toUpperCase();
  const cleanBarcode = barcode ? String(barcode).trim().replace(/\s+/g, '') : '';
  const precoVenda = Math.max(0, parseFloat(sale_price) || 0);
  const precoPromo = Math.max(0, parseFloat(promo_price) || 0);
  const precoCusto = Math.max(0, parseFloat(cost_price) || 0);
  const qtdEstoque = parseFloat(stock_qty) || 0;
  const ncmFinal = String(ncm || '33049990').replace(/\D/g, '').slice(0, 8);
  const cestFinal = cest ? String(cest).replace(/\D/g, '').slice(0, 7) : null;
  const regMsFinal = registro_ms ? String(registro_ms).replace(/\D/g, '').slice(0, 13) : '';
  const isPsicoFlag = psicotropico === 'S' || psicotropico === true || psicotropico === '1' ? 'S' : 'N';
  const isAntiFlag = antimicrobiano === 'S' || antimicrobiano === true || antimicrobiano === '1' ? 'S' : 'N';

  let finalCode = code ? String(code).trim().replace(/\.0+$/, '') : null;
  let digiProductId = null;

  // Se não foi fornecido código, tenta obter o próximo ID no Digifarma
  if (!finalCode) {
    try {
      const { queryDigifarma } = require('../../services/digifarma.service');
      const maxRows = await queryDigifarma('SELECT FIRST 1 PRODUTO_ID FROM PRODUTOS ORDER BY PRODUTO_ID DESC', [], 3500);
      const nextId = (maxRows && maxRows[0] && maxRows[0].PRODUTO_ID ? parseInt(maxRows[0].PRODUTO_ID, 10) : 100000) + 1;

      const cleanBarcodeFb = cleanBarcode.slice(0, 14);
      const insertSql = `
        INSERT INTO PRODUTOS (
          PRODUTO_ID, PRODUTO, COD_BARRAS, NCM, CEST,
          PROD_PRVENDA, PROD_PRCOMPRA, VALOR_ULT_COMPRA, PROD_CMV, PROD_SALDO,
          PROD_ATIVO, TRIBUTACAO_MONOFASICA, FORNECEDOR_ID, CATEGORIA_ID,
          TRIBUTACAO_ID, PADRAO_COMISSAO_ID, CST_PIS, CST_COFINS,
          PSICOTROPICO, ANTIMICROBIANO, REGISTRO_MS
        ) VALUES (
          ${nextId},
          '${cleanName.replace(/'/g, "''").slice(0, 60)}',
          '${cleanBarcodeFb}',
          '${ncmFinal}',
          ${cestFinal ? `'${cestFinal}'` : 'NULL'},
          ${precoVenda.toFixed(2)},
          ${precoCusto.toFixed(2)},
          ${precoCusto.toFixed(2)},
          ${precoCusto.toFixed(2)},
          ${qtdEstoque.toFixed(3)},
          'S',
          'N',
          232,
          ${category_id || 6},
          1,
          2,
          '01',
          '01',
          '${isPsicoFlag}',
          '${isAntiFlag}',
          ${regMsFinal ? `'${regMsFinal}'` : 'NULL'}
        )
      `;
      await queryDigifarma(insertSql, [], 5000);
      digiProductId = nextId;
      finalCode = String(nextId);
      console.log(`[Belinha ERP] ✅ Produto ${cleanName} gravado no Digifarma com PRODUTO_ID = ${nextId}`);
    } catch (errDigi) {
      console.warn('[Belinha ERP] Aviso ao cadastrar no Digifarma (mantendo cadastro local):', errDigi.message);
    }
  }

  if (!finalCode) {
    const timestamp = Date.now().toString().slice(-6);
    const randomSuffix = Math.floor(100 + Math.random() * 900);
    finalCode = `PRD${timestamp}${randomSuffix}`;
  }

  const finalBarcode = cleanBarcode || finalCode;

  db.prepare(`
    INSERT OR REPLACE INTO products (
      code, barcode, name, presentation, category_id,
      sale_price, promo_price, cost_price, stock_qty,
      ncm, cest, psicotropico, antimicrobiano, recipe_type, registro_ms,
      is_active, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      1, datetime('now', 'localtime'), datetime('now', 'localtime')
    )
  `).run(
    finalCode,
    finalBarcode,
    cleanName,
    presentation.trim(),
    category_id || (digiProductId ? 6 : null),
    precoVenda,
    precoPromo,
    precoCusto,
    qtdEstoque,
    ncmFinal,
    cestFinal,
    isPsicoFlag,
    isAntiFlag,
    recipe_type || null,
    regMsFinal
  );

  // Mantém também o cache do Digifarma sincronizado
  try {
    db.prepare(`
      INSERT OR REPLACE INTO digifarma_products_cache (
        produto_id, descricao, codigo_barras, categoria_id, estoque_atual,
        preco_venda, preco_custo, preco_promocao, preco_normal, curva,
        tributacao_monofasica, cst_pis, cst_cofins, ncm, cest, atualizado_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
    `).run(
      finalCode,
      cleanName,
      finalBarcode,
      category_id || 6,
      qtdEstoque,
      precoPromo > 0 ? precoPromo : precoVenda,
      precoCusto,
      precoPromo,
      precoVenda,
      'C',
      'N',
      '01',
      '01',
      ncmFinal,
      cestFinal
    );
  } catch (eC) {}

  return await obterProdutoPorCodigo(finalCode);
}

function roundMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}

function parseOptionalMoney(value, fieldLabel, { allowZero = false } = {}) {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'string'
    ? Number(value.trim().replace(/\s+/g, '').replace(',', '.'))
    : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (!allowZero && parsed <= 0)) {
    throw new Error(allowZero
      ? `${fieldLabel} inválido.`
      : `${fieldLabel} deve ser maior que zero.`);
  }
  return roundMoney(parsed);
}

function atualizarCachePrecoProduto(dbConn, produto) {
  let cacheCols = [];
  try {
    cacheCols = dbConn.pragma('table_info(digifarma_products_cache)').map(c => c.name);
  } catch (_) {
    return 0;
  }
  if (cacheCols.length === 0) return 0;

  const salePrice = roundMoney(produto.sale_price || 0);
  const promoPrice = roundMoney(produto.promo_price || 0);
  const effectivePrice = promoPrice > 0 ? promoPrice : salePrice;
  const sets = [];
  const params = [];

  if (cacheCols.includes('preco_normal')) {
    sets.push('preco_normal = ?');
    params.push(salePrice);
  }
  if (cacheCols.includes('preco_promocao')) {
    sets.push('preco_promocao = ?');
    params.push(promoPrice);
  }
  if (cacheCols.includes('preco_venda')) {
    sets.push('preco_venda = ?');
    params.push(effectivePrice);
  }
  if (cacheCols.includes('descricao') && produto.name) {
    sets.push('descricao = ?');
    params.push(produto.name);
  }
  if (cacheCols.includes('codigo_barras') && produto.barcode) {
    sets.push('codigo_barras = ?');
    params.push(produto.barcode);
  }
  if (cacheCols.includes('atualizado_em')) {
    sets.push("atualizado_em = datetime('now', 'localtime')");
  }
  if (sets.length === 0) return 0;

  const where = [];
  if (cacheCols.includes('produto_id')) {
    where.push('CAST(produto_id AS TEXT) = ?');
    params.push(String(produto.code));
  }
  if (cacheCols.includes('codigo_barras') && produto.barcode) {
    where.push('codigo_barras = ?');
    params.push(produto.barcode);
  }
  if (where.length === 0) return 0;

  const info = dbConn.prepare(`
    UPDATE digifarma_products_cache
    SET ${sets.join(', ')}
    WHERE ${where.join(' OR ')}
  `).run(...params);
  return info.changes || 0;
}

/**
 * Ajusta preço de venda, saldo de estoque, código de barras ou classificação
 * sanitária de um produto.
 *
 * Issue #41 (edição de preço no PDV):
 * - valida produto e valores antes de gravar (antes NaN/negativo e produto
 *   inexistente podiam retornar sucesso sem efeito);
 * - grava `products` e `digifarma_products_cache` na mesma transação local;
 * - espelha sale_price via atualizarPrecoVendaDigifarma e promo_price em
 *   PROD_PRPROMOCAO, de forma resiliente: Firebird offline não desfaz a
 *   gravação local e o retorno traz digifarma_sync/digifarma_error para a
 *   UI avisar com toast discreto;
 * - aceita deps { db, queryDigifarmaFn, atualizarPrecoVendaDigifarmaFn }
 *   para teste offline com mock, sem tocar dados reais.
 */
async function atualizarPrecoEEstoque(code, payload = {}, deps = {}) {
  const dbConn = resolveDb(deps);
  const {
    barcode,
    sale_price,
    promo_price,
    stock_qty,
    cost_price,
    name,
    psicotropico,
    antimicrobiano,
    recipe_type,
    registro_ms
  } = payload || {};

  const cleanCode = String(code ?? '').trim().replace(/\.0+$/, '');
  if (!cleanCode) throw new Error('Código do produto é obrigatório.');

  const existing = dbConn.prepare(`
    SELECT * FROM products
    WHERE code = ? OR barcode = ?
    ORDER BY CASE WHEN code = ? THEN 0 ELSE 1 END
    LIMIT 1
  `).get(cleanCode, cleanCode, cleanCode);
  if (!existing) {
    throw new Error(`Produto #${cleanCode} não encontrado no catálogo.`);
  }

  const updates = [];
  const params = [];

  if (typeof barcode === 'string' && barcode.trim()) {
    updates.push('barcode = ?');
    params.push(barcode.trim().replace(/\s+/g, ''));
  }
  if (typeof name === 'string' && name.trim()) {
    updates.push('name = ?');
    params.push(name.trim().toUpperCase());
  }

  const nextSalePrice = parseOptionalMoney(sale_price, 'Preço de venda');
  if (nextSalePrice !== undefined) {
    updates.push('sale_price = ?');
    params.push(nextSalePrice);
  }

  const nextPromoPrice = parseOptionalMoney(promo_price, 'Preço promocional', { allowZero: true });
  if (nextPromoPrice !== undefined) {
    updates.push('promo_price = ?');
    params.push(nextPromoPrice);
  }

  const finalSalePrice = nextSalePrice ?? Number(existing.sale_price || 0);
  const finalPromoPrice = nextPromoPrice ?? Number(existing.promo_price || 0);
  if (finalPromoPrice > 0 && finalSalePrice > 0 && finalPromoPrice > finalSalePrice) {
    throw new Error('Preço promocional não pode ser maior que o preço de venda.');
  }

  if (stock_qty !== undefined) {
    const parsedStock = Number(stock_qty);
    if (!Number.isFinite(parsedStock)) throw new Error('Saldo de estoque inválido.');
    updates.push('stock_qty = ?');
    params.push(parsedStock);
  }
  const nextCostPrice = parseOptionalMoney(cost_price, 'Preço de custo', { allowZero: true });
  if (nextCostPrice !== undefined) {
    updates.push('cost_price = ?');
    params.push(nextCostPrice);
  }
  if (psicotropico !== undefined) {
    updates.push('psicotropico = ?');
    params.push(psicotropico === 'S' || psicotropico === true || psicotropico === '1' ? 'S' : 'N');
  }
  if (antimicrobiano !== undefined) {
    updates.push('antimicrobiano = ?');
    params.push(antimicrobiano === 'S' || antimicrobiano === true || antimicrobiano === '1' ? 'S' : 'N');
  }
  if (recipe_type !== undefined) {
    updates.push('recipe_type = ?');
    params.push(recipe_type || null);
  }
  let cleanRegMs = null;
  if (registro_ms !== undefined) {
    cleanRegMs = String(registro_ms || '').replace(/\D/g, '').slice(0, 13);
    updates.push('registro_ms = ?');
    params.push(cleanRegMs);
  }

  if (updates.length === 0) {
    return {
      ...enrichProduct(existing, deps),
      digifarma_sync: null,
      digifarma_error: null,
      cache_updated: 0
    };
  }

  updates.push("updated_at = datetime('now', 'localtime')");
  params.push(existing.code);

  let cacheUpdated = 0;
  const persistLocal = dbConn.transaction(() => {
    const info = dbConn.prepare(`
      UPDATE products SET ${updates.join(', ')} WHERE code = ?
    `).run(...params);
    if (!info || info.changes !== 1) {
      throw new Error(`Produto #${existing.code} não foi atualizado.`);
    }
    const updatedRow = dbConn.prepare('SELECT * FROM products WHERE code = ?').get(existing.code);
    cacheUpdated = atualizarCachePrecoProduto(dbConn, updatedRow);
    return updatedRow;
  });
  const updated = persistLocal();

  // Espelhamento resiliente no Digifarma (Firebird). Qualquer falha aqui é
  // reportada no retorno, sem desfazer products/cache.
  const priceChanged =
    (nextSalePrice !== undefined && Math.abs(nextSalePrice - Number(existing.sale_price || 0)) > 0.004) ||
    (nextPromoPrice !== undefined && Math.abs(nextPromoPrice - Number(existing.promo_price || 0)) > 0.004);
  const sanitaryChanged =
    cleanRegMs !== null || psicotropico !== undefined || antimicrobiano !== undefined;

  let digifarmaSync = null;
  let digifarmaError = null;

  if (priceChanged || sanitaryChanged) {
    const cleanCodeNum = String(existing.code || '').trim().replace(/\.0+$/, '');
    if (!/^\d+$/.test(cleanCodeNum) || Number(cleanCodeNum) > 2147483647) {
      digifarmaSync = false;
      digifarmaError = 'Produto sem ID numérico no Digifarma; alteração mantida apenas localmente.';
    } else {
      const productId = Number(cleanCodeNum);
      const errors = [];
      let attempted = false;
      let succeeded = 0;

      if (nextSalePrice !== undefined && Math.abs(nextSalePrice - Number(existing.sale_price || 0)) > 0.004) {
        attempted = true;
        try {
          const atualizarPrecoFn = deps.atualizarPrecoVendaDigifarmaFn ||
            require('../../services/digifarma.service').atualizarPrecoVendaDigifarma;
          const result = await atualizarPrecoFn(productId, nextSalePrice, existing.sale_price);
          if (result && result.success === false) {
            errors.push(result.error || 'Falha ao atualizar preço de venda no Digifarma.');
          } else {
            succeeded++;
          }
        } catch (err) {
          errors.push(err.message);
        }
      }

      const fbSets = [];
      const fbParams = [];
      if (nextPromoPrice !== undefined && Math.abs(nextPromoPrice - Number(existing.promo_price || 0)) > 0.004) {
        fbSets.push('PROD_PRPROMOCAO = ?');
        fbParams.push(nextPromoPrice);
      }
      if (cleanRegMs !== null) {
        fbSets.push('REGISTRO_MS = ?');
        fbParams.push(cleanRegMs || null);
      }
      if (psicotropico !== undefined) {
        fbSets.push('PSICOTROPICO = ?');
        fbParams.push(psicotropico === 'S' || psicotropico === true || psicotropico === '1' ? 'S' : 'N');
      }
      if (antimicrobiano !== undefined) {
        fbSets.push('ANTIMICROBIANO = ?');
        fbParams.push(antimicrobiano === 'S' || antimicrobiano === true || antimicrobiano === '1' ? 'S' : 'N');
      }

      if (fbSets.length > 0) {
        attempted = true;
        try {
          const queryFn = deps.queryDigifarmaFn ||
            require('../../services/digifarma.service').queryDigifarma;
          fbSets.push('LASTUPDATE = CURRENT_TIMESTAMP');
          fbParams.push(productId);
          await queryFn(
            `UPDATE PRODUTOS SET ${fbSets.join(', ')} WHERE PRODUTO_ID = ?`,
            fbParams,
            5000
          );
          succeeded++;
        } catch (err) {
          errors.push(err.message);
        }
      }

      if (attempted) {
        digifarmaSync = errors.length === 0 && succeeded > 0;
        digifarmaError = errors.length > 0 ? errors.join(' | ') : null;
        if (!digifarmaSync) {
          console.warn('[Belinha ERP] Preço gravado localmente, mas o espelhamento no Digifarma falhou:', digifarmaError);
        }
      }
    }
  }

  return {
    ...enrichProduct(updated, deps),
    digifarma_sync: digifarmaSync,
    digifarma_error: digifarmaError,
    cache_updated: cacheUpdated
  };
}

/**
 * Vincula um novo código de barras bipado (ex: cartela de medicamento) a um produto existente
 */
async function vincularCodigoBarrasProduto(code, newBarcode) {
  const cleanCode = String(code || '').trim().replace(/\.0+$/, '');
  const cleanBarcode = String(newBarcode || '').trim().replace(/\s+/g, '');
  if (!cleanCode || !cleanBarcode) {
    throw new Error('Código do produto e novo código de barras são obrigatórios.');
  }

  // 1. Atualiza na tabela local products
  db.prepare(`
    UPDATE products 
    SET barcode = ?, updated_at = datetime('now', 'localtime')
    WHERE code = ?
  `).run(cleanBarcode, cleanCode);

  // 2. Atualiza no cache de produtos do Digifarma
  try {
    db.prepare(`
      UPDATE digifarma_products_cache
      SET codigo_barras = ?, atualizado_em = datetime('now', 'localtime')
      WHERE produto_id = ?
    `).run(cleanBarcode, cleanCode);
  } catch (e) {}

  // 3. Atualiza também no Digifarma (Firebird) se o produto for numérico
  if (/^\d+$/.test(cleanCode) && Number(cleanCode) <= 2147483647) {
    try {
      const { queryDigifarma } = require('../../services/digifarma.service');
      await queryDigifarma(
        `UPDATE PRODUTOS SET COD_BARRAS = ? WHERE PRODUTO_ID = ?`,
        [cleanBarcode.slice(0, 14), parseInt(cleanCode, 10)],
        4000
      );
      console.log(`[Belinha ERP] ⚡ Código de barras atualizado no Digifarma Firebird para o produto #${cleanCode}!`);
    } catch (eFb) {
      console.warn('[Belinha ERP] Aviso ao atualizar código de barras no Firebird:', eFb.message);
    }
  }

  console.log(`[Belinha ERP] 🔗 Código de barras ${cleanBarcode} vinculado com sucesso ao produto #${cleanCode}!`);
  return await obterProdutoPorCodigo(cleanCode);
}

/**
 * Busca paginada com contagem total e filtros avançados para o catálogo
 */
function buscarProdutosPaginados({
  query = '',
  page = 1,
  limit = 50,
  stockFilter = 'all',
  curve = 'all'
} = {}) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const lim = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
  const offset = (p - 1) * lim;

  let whereClauses = ['p.is_active = 1'];
  const params = [];

  const cleanQ = (query || '').trim();
  if (cleanQ) {
    if (/^\d+$/.test(cleanQ)) {
      whereClauses.push('(p.barcode LIKE ? OR p.code = ?)');
      params.push(`%${cleanQ}%`, cleanQ);
    } else {
      const words = cleanQ.split(/\s+/).filter(Boolean);
      if (words.length <= 1) {
        whereClauses.push('(p.barcode LIKE ? OR p.code LIKE ? OR p.name LIKE ?)');
        const term = `%${cleanQ}%`;
        params.push(term, term, term);
      } else {
        const wordClauses = words.map(() => 'p.name LIKE ?').join(' AND ');
        whereClauses.push(`(p.barcode LIKE ? OR p.code LIKE ? OR (${wordClauses}))`);
        params.push(`%${cleanQ}%`, `%${cleanQ}%`);
        words.forEach(w => params.push(`%${w}%`));
      }
    }
  }

  if (stockFilter === 'with_stock') {
    whereClauses.push('p.stock_qty > 0');
  } else if (stockFilter === 'zero_stock') {
    whereClauses.push('p.stock_qty <= 0');
  }

  if (curve && curve !== 'all') {
    whereClauses.push('p.curve = ?');
    params.push(curve.toUpperCase());
  }

  const whereSql = whereClauses.join(' AND ');

  // Contagem Total
  const countRow = db.prepare(`SELECT COUNT(*) as total FROM products p WHERE ${whereSql}`).get(...params);
  const total = countRow ? countRow.total : 0;
  const totalPages = Math.ceil(total / lim);

  // Consulta paginada priorizando mais vendidos e estoque
  const sql = `
    SELECT 
      p.code, p.barcode, p.name, p.presentation, p.category_id,
      p.sale_price, p.promo_price, p.crediario_price, p.promo_vista, p.promo_convenio, p.cost_price, p.stock_qty, p.curve,
      p.tributacao_monofasica, p.ncm, p.cest, p.psicotropico, p.antimicrobiano, p.recipe_type, p.registro_ms,
      p.is_active, p.updated_at,
      COALESCE(c.vendas_30d, p.vendas_30d, 0) as vendas_30d,
      COALESCE(c.vendas_10m, p.vendas_10m, 0) as vendas_10m
    FROM products p 
    LEFT JOIN compras_estoque_cache c ON (c.ean = p.barcode AND c.ean IS NOT NULL AND c.ean != '')
    WHERE ${whereSql}
    ORDER BY 
      (p.stock_qty > 0) DESC,
      COALESCE(c.vendas_30d, p.vendas_30d, 0) DESC,
      COALESCE(c.vendas_10m, p.vendas_10m, 0) DESC,
      CASE p.curve WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4 END ASC,
      p.name ASC
    LIMIT ? OFFSET ?
  `;

  const products = db.prepare(sql).all(...params, lim, offset).map(enrichProduct);

  return {
    products,
    total,
    page: p,
    limit: lim,
    totalPages
  };
}

/**
 * Métricas gerais de estoque
 */
function obterMetricasEstoque() {
  const stats = db.prepare(`
    SELECT 
      COUNT(*) as total_produtos,
      SUM(CASE WHEN stock_qty > 0 THEN 1 ELSE 0 END) as produtos_com_estoque,
      COALESCE(SUM(CASE WHEN stock_qty > 0 THEN stock_qty ELSE 0 END), 0) as qtd_total_itens,
      COALESCE(SUM(CASE WHEN stock_qty > 0 THEN stock_qty * cost_price ELSE 0 END), 0) as valor_total_custo,
      COALESCE(SUM(CASE WHEN stock_qty > 0 THEN stock_qty * (CASE WHEN promo_price > 0 THEN promo_price ELSE sale_price END) ELSE 0 END), 0) as valor_total_venda
    FROM products
    WHERE is_active = 1
  `).get();

  return {
    total_produtos: stats.total_produtos || 0,
    produtos_com_estoque: stats.produtos_com_estoque || 0,
    qtd_total_itens: stats.qtd_total_itens || 0,
    valor_total_custo: Math.round((stats.valor_total_custo || 0) * 100) / 100,
    valor_total_venda: Math.round((stats.valor_total_venda || 0) * 100) / 100
  };
}

module.exports = {
  enrichProduct,
  buscarProdutos,
  buscarProdutosPaginados,
  obterMetricasEstoque,
  obterProdutoPorCodigo,
  obterProdutoPorCodigoSync,
  cadastrarProduto,
  atualizarPrecoEEstoque,
  vincularCodigoBarrasProduto
};

