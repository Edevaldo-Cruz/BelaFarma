const { queryDigifarma } = require('./digifarma.service');

function formatarDataFirebird(date) {
  const pad = (num) => String(num).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function getEffectivePrice(p) {
  const normalPrice = parseFloat(p.PROD_PRVENDA || 0);
  const promoPrice = parseFloat(p.PROD_PRPROMOCAO || 0);

  if (promoPrice > 0) {
    const now = new Date();
    let isPromoActive = true;
    if (p.INICIO_PROMOCAO) {
      const inicio = new Date(p.INICIO_PROMOCAO);
      if (now < inicio) isPromoActive = false;
    }
    if (p.TERMINO_PROMOCAO) {
      const termino = new Date(p.TERMINO_PROMOCAO);
      termino.setHours(23, 59, 59, 999);
      if (now > termino) isPromoActive = false;
    }
    if (isPromoActive) {
      return promoPrice;
    }
  }
  return normalPrice;
}

/**
 * Atualiza o registro de metadados da tabela sincronizada
 */
function updateSyncMetadata(db, tabela, total, duracaoMs, status = 'ok', erro = null) {
  try {
    db.prepare(`
      INSERT OR REPLACE INTO digifarma_sync_metadata (
        tabela, ultima_sincronizacao, total_registros, duracao_ms, status, mensagem_erro
      ) VALUES (?, datetime('now', 'localtime'), ?, ?, ?, ?)
    `).run(tabela, total, duracaoMs, status, erro ? String(erro) : null);
  } catch (e) {
    console.error(`[Digifarma Sync] Erro ao atualizar metadata para ${tabela}:`, e.message);
  }
}

/**
 * 1. Sincroniza Catálogo de Produtos e Curva ABC para digifarma_products_cache
 */
async function syncProdutos(db) {
  const start = Date.now();
  console.log('[Digifarma Sync] 🔄 Iniciando sincronização de Produtos & Curva ABC...');
  try {
    const digifarmaProducts = await queryDigifarma(`
      SELECT 
        PRODUTO_ID,
        PRODUTO,
        APRESENTACAO,
        COD_BARRAS,
        COD_BARRAS_HOSPITALAR,
        CATEGORIA_ID,
        PROD_SALDO AS ESTOQUE,
        PROD_PRVENDA,
        PROD_PRCOMPRA,
        VALOR_ULT_COMPRA,
        PROD_CMV,
        PROD_PRPROMOCAO,
        INICIO_PROMOCAO,
        TERMINO_PROMOCAO,
        PROD_PRCREDIARIO,
        PROMOCAO_VISTA,
        PROMOCAO_CONVENIO,
        TRIBUTACAO_MONOFASICA,
        CST_PIS,
        CST_COFINS,
        ALIQUOTA_ST,
        IMPOSTO_ALIQ,
        NCM,
        CEST,
        REGISTRO_MS,
        PSICOTROPICO,
        ANTIMICROBIANO
      FROM PRODUTOS
      WHERE PROD_ATIVO = 'S'
    `, [], 60000);

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const dataInicioStr = formatarDataFirebird(thirtyDaysAgo);

    let salesData = [];
    try {
      salesData = await queryDigifarma(`
        SELECT 
          iv.PRODUTO_ID,
          SUM(iv.ITEMVEND_QUANT) as TOTAL_QTD,
          SUM(iv.ITEMVEND_PRVENDA * iv.ITEMVEND_QUANT) as TOTAL_VALOR
        FROM ITEM_VENDAS iv
        JOIN CAB_VENDAS cv ON iv.VENDA_NOTA_ID = cv.VENDA_NOTA_ID
        WHERE cv.CANCELADO <> 'S' AND cv.VENDA_DATA_HORA >= '${dataInicioStr}'
        GROUP BY iv.PRODUTO_ID
      `, [], 60000);
    } catch (sErr) {
      console.warn('[Digifarma Sync] Aviso: Não foi possível obter histórico de vendas para Curva ABC:', sErr.message);
    }

    const salesMap = new Map();
    let totalRevenue = 0;
    for (const sale of salesData) {
      const val = parseFloat(sale.TOTAL_VALOR || 0);
      salesMap.set(sale.PRODUTO_ID, val);
      totalRevenue += val;
    }

    const productsWithSales = digifarmaProducts.map(p => {
      const revenue = salesMap.get(p.PRODUTO_ID) || 0;
      return { ...p, revenue };
    });

    productsWithSales.sort((a, b) => b.revenue - a.revenue);

    let accumulated = 0;
    const productsWithCurve = productsWithSales.map(p => {
      accumulated += p.revenue;
      const accumulatedPercent = totalRevenue > 0 ? (accumulated / totalRevenue) * 100 : 100;
      
      let curve = 'C';
      if (accumulatedPercent <= 80) {
        curve = 'A';
      } else if (accumulatedPercent <= 95) {
        curve = 'B';
      }

      return { ...p, curve };
    });

    const insertOrReplaceStmt = db.prepare(`
      INSERT OR REPLACE INTO digifarma_products_cache (
        produto_id, descricao, codigo_barras, codigo_barras_hospitalar, categoria_id, estoque_atual,
        preco_venda, preco_custo, preco_promocao, preco_normal,
        preco_crediario, promocao_vista, promocao_convenio, curva, 
        tributacao_monofasica, cst_pis, cst_cofins, aliquota_st, imposto_aliq, ncm, cest,
        registro_ms,
        atualizado_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
    `);

    const insertMany = db.transaction((prods) => {
      for (const p of prods) {
        const effectivePrice = getEffectivePrice(p);
        const normalPrice = parseFloat(p.PROD_PRVENDA || 0);
        const promoPrice = parseFloat(p.PROD_PRPROMOCAO || 0);
        const crediarioPrice = parseFloat(p.PROD_PRCREDIARIO || 0);
        const promoVista = p.PROMOCAO_VISTA === 'S' ? 'S' : 'N';
        const promoConvenio = p.PROMOCAO_CONVENIO === 'S' ? 'S' : 'N';
        const cmv = parseFloat(p.PROD_CMV || 0);
        const pUlt = parseFloat(p.VALOR_ULT_COMPRA || 0);
        const pCompra = parseFloat(p.PROD_PRCOMPRA || 0);
        const custoCmv = cmv > 0 ? cmv : (pUlt > 0 ? pUlt : pCompra);

        insertOrReplaceStmt.run(
          String(p.PRODUTO_ID).trim().replace(/\.0+$/, ''),
          (p.PRODUTO || '').trim() + (p.APRESENTACAO ? ` ${(p.APRESENTACAO).trim()}` : ''),
          (p.COD_BARRAS || '').trim(),
          (p.COD_BARRAS_HOSPITALAR || '').trim(),
          p.CATEGORIA_ID ? parseInt(p.CATEGORIA_ID) : null,
          parseFloat(p.ESTOQUE || 0),
          effectivePrice,
          custoCmv,
          promoPrice,
          normalPrice,
          crediarioPrice,
          promoVista,
          promoConvenio,
          p.curve,
          p.TRIBUTACAO_MONOFASICA || null,
          p.CST_PIS || null,
          p.CST_COFINS || null,
          p.ALIQUOTA_ST ? parseFloat(p.ALIQUOTA_ST) : null,
          p.IMPOSTO_ALIQ ? parseFloat(p.IMPOSTO_ALIQ) : null,
          p.NCM ? String(p.NCM).trim() : null,
          p.CEST ? String(p.CEST).trim() : null,
          p.REGISTRO_MS ? String(p.REGISTRO_MS).trim() : ''
        );
      }
    });

    insertMany(productsWithCurve);

    // 🔄 Sincroniza em cascata para a tabela nativa products do Belinha ERP
    try {
      db.prepare(`
        UPDATE products 
        SET 
          barcode = COALESCE((
            SELECT CASE
              WHEN TRIM(COALESCE(d.codigo_barras, '')) != '' AND (
                TRIM(COALESCE(products.barcode, '')) = '' OR
                LENGTH(TRIM(d.codigo_barras)) >= 8
              ) THEN TRIM(d.codigo_barras)
              ELSE products.barcode
            END
            FROM digifarma_products_cache d WHERE d.produto_id = products.code
          ), products.barcode),
          barcode_hospitalar = COALESCE((
            SELECT TRIM(COALESCE(d.codigo_barras_hospitalar, ''))
            FROM digifarma_products_cache d WHERE d.produto_id = products.code
          ), products.barcode_hospitalar),
          registro_ms = COALESCE(NULLIF((
            SELECT TRIM(COALESCE(d.registro_ms, ''))
            FROM digifarma_products_cache d WHERE d.produto_id = products.code
          ), ''), products.registro_ms),
          sale_price = (SELECT d.preco_normal FROM digifarma_products_cache d WHERE d.produto_id = products.code),
          promo_price = (SELECT d.preco_promocao FROM digifarma_products_cache d WHERE d.produto_id = products.code),
          crediario_price = COALESCE((SELECT d.preco_crediario FROM digifarma_products_cache d WHERE d.produto_id = products.code), 0),
          promo_vista = COALESCE((SELECT d.promocao_vista FROM digifarma_products_cache d WHERE d.produto_id = products.code), 'N'),
          promo_convenio = COALESCE((SELECT d.promocao_convenio FROM digifarma_products_cache d WHERE d.produto_id = products.code), 'N'),
          cost_price = (SELECT d.preco_custo FROM digifarma_products_cache d WHERE d.produto_id = products.code),
          stock_qty = (SELECT d.estoque_atual FROM digifarma_products_cache d WHERE d.produto_id = products.code),
          curve = COALESCE((SELECT d.curva FROM digifarma_products_cache d WHERE d.produto_id = products.code), products.curve),
          is_active = 1,
          updated_at = datetime('now', 'localtime')
        WHERE EXISTS (
          SELECT 1 FROM digifarma_products_cache d WHERE d.produto_id = products.code
        )
      `).run();

      db.prepare(`
        INSERT OR IGNORE INTO products (
          code, barcode, barcode_hospitalar, name, presentation, category_id,
          sale_price, promo_price, crediario_price, promo_vista, promo_convenio,
          cost_price, stock_qty, curve,
          tributacao_monofasica, cst_pis, cst_cofins, aliquota_st, imposto_aliq, ncm, cest,
          registro_ms,
          is_active, updated_at
        )
        SELECT 
          d.produto_id, d.codigo_barras, COALESCE(d.codigo_barras_hospitalar, ''), d.descricao, '', d.categoria_id,
          d.preco_normal, d.preco_promocao, COALESCE(d.preco_crediario, 0), COALESCE(d.promocao_vista, 'N'), COALESCE(d.promocao_convenio, 'N'),
          d.preco_custo, d.estoque_atual, d.curva,
          d.tributacao_monofasica, d.cst_pis, d.cst_cofins, d.aliquota_st, d.imposto_aliq, d.ncm, d.cest,
          COALESCE(d.registro_ms, ''),
          1, datetime('now', 'localtime')
        FROM digifarma_products_cache d
        WHERE d.produto_id NOT LIKE '%.0'
          AND NOT EXISTS (SELECT 1 FROM products p WHERE p.code = d.produto_id)
      `).run();

      db.prepare("DELETE FROM products WHERE code LIKE '%.0'").run();
      console.log('[Digifarma Sync] 🔄 Tabela nativa products 100% alinhada com Digifarma!');
    } catch (eProd) {
      console.warn('[Digifarma Sync] Aviso ao alinhar tabela products nativa:', eProd.message);
    }

    // 🔄 Sincroniza saldo e status em compras_estoque_cache e dá baixa automática em faltas atendidas
    try {
      db.prepare(`
        UPDATE compras_estoque_cache 
        SET 
          saldo = (
            SELECT d.estoque_atual 
            FROM digifarma_products_cache d 
            WHERE CAST(d.produto_id AS INTEGER) = compras_estoque_cache.produto_id
          ),
          status_ruptura = CASE 
            WHEN (SELECT d.estoque_atual FROM digifarma_products_cache d WHERE CAST(d.produto_id AS INTEGER) = compras_estoque_cache.produto_id) <= 0 THEN 'RUPTURA'
            WHEN (SELECT d.estoque_atual FROM digifarma_products_cache d WHERE CAST(d.produto_id AS INTEGER) = compras_estoque_cache.produto_id) < est_minimo_calculado THEN 'ABAIXO_MINIMO'
            ELSE 'NORMAL'
          END,
          atualizado_em = datetime('now', 'localtime')
        WHERE EXISTS (
          SELECT 1 FROM digifarma_products_cache d 
          WHERE CAST(d.produto_id AS INTEGER) = compras_estoque_cache.produto_id
        )
      `).run();

      const baixas = db.prepare(`
        UPDATE shortages 
        SET 
          purchased = 1,
          saldo = (
            SELECT d.estoque_atual 
            FROM digifarma_products_cache d 
            WHERE UPPER(d.descricao) LIKE '%' || UPPER(shortages.productName) || '%'
               OR UPPER(shortages.productName) LIKE '%' || UPPER(d.descricao) || '%'
            LIMIT 1
          )
        WHERE purchased = 0
          AND EXISTS (
            SELECT 1 
            FROM digifarma_products_cache d 
            WHERE (UPPER(d.descricao) LIKE '%' || UPPER(shortages.productName) || '%'
               OR UPPER(shortages.productName) LIKE '%' || UPPER(d.descricao) || '%')
              AND d.estoque_atual > 0
          )
      `).run();
      if (baixas.changes > 0) {
        console.log(`[Digifarma Sync] 📦 ${baixas.changes} faltas receberam baixa automática por reposição de estoque.`);
      }
    } catch (eEst) {
      console.warn('[Digifarma Sync] Aviso ao sincronizar compras_estoque_cache / shortages:', eEst.message);
    }

    const duracaoMs = Date.now() - start;
    updateSyncMetadata(db, 'produtos', productsWithCurve.length, duracaoMs, 'ok');
    console.log(`[Digifarma Sync] ✅ ${productsWithCurve.length} Produtos sincronizados no cache SQLite em ${duracaoMs}ms!`);

    return { success: true, count: productsWithCurve.length, duracaoMs };
  } catch (err) {
    const duracaoMs = Date.now() - start;
    updateSyncMetadata(db, 'produtos', 0, duracaoMs, 'erro', err.message);
    console.error('[Digifarma Sync] ❌ Erro ao sincronizar produtos:', err.message);
    throw err;
  }
}

/**
 * 2. Sincroniza Crediário / Devedores para digifarma_crediario_cache + Base Unificada Belinha
 */
async function syncCrediario(db) {
  const { syncAllFromDigifarma } = require('./crediario-unified.service');
  const res = await syncAllFromDigifarma(db, { notifyNewPurchases: true });
  return {
    ...res,
    count: res.itemsCount || 0
  };
}

/**
 * 3. Sincroniza Vendas do Dia Atual para digifarma_vendas_hoje_cache
 */
async function syncVendasHoje(db) {
  const start = Date.now();
  // Garante a limpeza preventiva de vendas de dias anteriores ao iniciar o novo dia
  try {
    db.prepare("DELETE FROM digifarma_vendas_hoje_cache WHERE date(atualizado_em) < date('now', 'localtime')").run();
  } catch (cleanErr) {}
  try {
    const vendasData = await queryDigifarma(`
      SELECT 
        v.VENDA_NOTA_ID,
        v.VENDA_DATA_HORA,
        COALESCE(v.VENDA_RECEBIDO, v.VENDA_TOTAL, 0) as VENDA_TOTAL_LIQUIDO,
        v.CANCELADO,
        (SELECT COUNT(1) FROM ITEM_VENDAS iv WHERE iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID) as TOTAL_ITENS
      FROM CAB_VENDAS v
      WHERE CAST(v.VENDA_DATA_HORA AS DATE) = CURRENT_DATE
      ORDER BY v.VENDA_DATA_HORA DESC
    `, [], 25000);

    const pagtosData = await queryDigifarma(`
      SELECT 
        fp.VENDA_NOTA_ID,
        fp.TIPO_PAGAMENTO_ID as FPAGTO_ID,
        fp.VALOR as VENDA_FPAGTO_VALOR,
        fp.BANDEIRA as FPAGTO_DESCRICAO
      FROM CAB_VENDAS_FPAGTOS fp
      JOIN CAB_VENDAS v ON fp.VENDA_NOTA_ID = v.VENDA_NOTA_ID
      WHERE CAST(v.VENDA_DATA_HORA AS DATE) = CURRENT_DATE
    `, [], 25000);

    const pagtoMap = new Map();
    for (const p of pagtosData) {
      if (!pagtoMap.has(p.VENDA_NOTA_ID)) pagtoMap.set(p.VENDA_NOTA_ID, []);
      pagtoMap.get(p.VENDA_NOTA_ID).push({
        id: p.FPAGTO_ID,
        descricao: (p.FPAGTO_DESCRICAO || '').trim(),
        valor: parseFloat(p.VENDA_FPAGTO_VALOR || 0)
      });
    }

    const replaceVendas = db.transaction((vendas) => {
      db.prepare('DELETE FROM digifarma_vendas_hoje_cache').run();
      const insertStmt = db.prepare(`
        INSERT INTO digifarma_vendas_hoje_cache (
          venda_nota_id, data_hora, valor_total, cancelado, formas_pagamento, total_itens, atualizado_em
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
      `);

      for (const v of vendas) {
        const pagtos = pagtoMap.get(v.VENDA_NOTA_ID) || [];
        insertStmt.run(
          v.VENDA_NOTA_ID,
          String(v.VENDA_DATA_HORA),
          parseFloat(v.VENDA_TOTAL_LIQUIDO || 0),
          v.CANCELADO || 'N',
          JSON.stringify(pagtos),
          parseInt(v.TOTAL_ITENS || 0)
        );
      }
    });

    replaceVendas(vendasData);

    const duracaoMs = Date.now() - start;
    updateSyncMetadata(db, 'vendas_hoje', vendasData.length, duracaoMs, 'ok');
    return { success: true, count: vendasData.length, duracaoMs };
  } catch (err) {
    const duracaoMs = Date.now() - start;
    updateSyncMetadata(db, 'vendas_hoje', 0, duracaoMs, 'erro', err.message);
    console.error('[Digifarma Sync] ❌ Erro ao sincronizar vendas de hoje:', err.message);
    throw err;
  }
}

/**
 * 4. Sincroniza Resumo de Estoque & Parados para digifarma_stock_summary_cache
 */
async function syncEstoqueResumo(db) {
  const start = Date.now();
  try {
    // Calcula diretamente com base no cache SQLite já atualizado para ser instantâneo
    const rowAtivos = db.prepare('SELECT COUNT(1) as total FROM digifarma_products_cache WHERE estoque_atual > 0').get();
    
    // Consulta produtos parados do Firebird de forma segura
    const paradosResult = await queryDigifarma(`
      SELECT 
        COUNT(*) as QTD_PARADA,
        COALESCE(SUM(p.PROD_SALDO * COALESCE(p.PROD_PRCOMPRA, 0)), 0) as VALOR_PARADO
      FROM PRODUTOS p
      WHERE p.PROD_ATIVO = 'S'
        AND p.PROD_SALDO > 0
        AND NOT EXISTS (
          SELECT FIRST 1 1 
          FROM ITEM_VENDAS iv
          JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
          WHERE iv.PRODUTO_ID = p.PRODUTO_ID 
            AND v.CANCELADO <> 'S'
            AND v.VENDA_DATA_HORA >= CAST('NOW' AS TIMESTAMP) - 90
        )
    `, [], 45000);

    const qtdParados = paradosResult[0] ? parseInt(paradosResult[0].QTD_PARADA || 0) : 0;
    const valorParado = paradosResult[0] ? parseFloat(paradosResult[0].VALOR_PARADO || 0) : 0;

    db.prepare(`
      INSERT OR REPLACE INTO digifarma_stock_summary_cache (
        id, total_ativos, total_saidas_mes, qtd_parados_90d, valor_parado_90d, atualizado_em
      ) VALUES ('current', ?, 0, ?, ?, datetime('now', 'localtime'))
    `).run(rowAtivos.total || 0, qtdParados, valorParado);

    const duracaoMs = Date.now() - start;
    updateSyncMetadata(db, 'estoque_resumo', 1, duracaoMs, 'ok');
    return { success: true, duracaoMs };
  } catch (err) {
    const duracaoMs = Date.now() - start;
    updateSyncMetadata(db, 'estoque_resumo', 0, duracaoMs, 'erro', err.message);
    console.error('[Digifarma Sync] ❌ Erro ao sincronizar resumo de estoque:', err.message);
  }
}

/**
 * 5. Executa todas as sincronizações de uma só vez
 */
async function syncTudo(db) {
  const results = {};
  try {
    results.produtos = await syncProdutos(db);
  } catch (e) { results.produtos = { erro: e.message }; }

  try {
    results.crediario = await syncCrediario(db);
  } catch (e) { results.crediario = { erro: e.message }; }

  try {
    results.vendasHoje = await syncVendasHoje(db);
  } catch (e) { results.vendasHoje = { erro: e.message }; }

  try {
    results.estoque = await syncEstoqueResumo(db);
  } catch (e) { results.estoque = { erro: e.message }; }

  return results;
}

/**
 * 6. Obtém o status de sincronização de cada tabela
 */
function getSyncStatus(db) {
  try {
    const rows = db.prepare('SELECT * FROM digifarma_sync_metadata ORDER BY tabela ASC').all();
    return rows;
  } catch (e) {
    return [];
  }
}

module.exports = {
  syncProdutos,
  syncCrediario,
  syncVendasHoje,
  syncEstoqueResumo,
  syncTudo,
  getSyncStatus
};
