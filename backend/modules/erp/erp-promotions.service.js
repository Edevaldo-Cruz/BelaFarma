/**
 * Belinha ERP - Promotions & Tiered Pricing Management Service
 * Gerenciamento centralizado de Promoções Comuns (Preço De/Por) e Promoções Escalonadas (Leve X por R$ Y)
 * com suporte completo a Validade (Início e Término) e sincronização bidirecional com o Digifarma.
 */

// Dependências reais são carregadas sob demanda. Isso permite testar o CRUD
// com SQLite em memória e mock do Firebird, sem abrir o banco da farmácia
// nem criar pool de conexão apenas por importar este módulo.
function resolveDb(deps = {}) {
  return deps.db || require('./erp-database').db;
}

function resolveQueryDigifarma(deps = {}) {
  return deps.queryDigifarmaFn || require('../../services/digifarma.service').queryDigifarma;
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function normalizeBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 's', 'sim', 'y', 'yes'].includes(normalized)) return true;
  if (['0', 'false', 'n', 'nao', 'não', 'no'].includes(normalized)) return false;
  return defaultValue;
}

function normalizeDate(value, fieldLabel) {
  if (value === undefined || value === null || value === '') return null;
  const date = String(value).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`${fieldLabel} inválida. Use o formato AAAA-MM-DD.`);
  }
  const parsed = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`${fieldLabel} inválida.`);
  }
  return date;
}

function normalizeMoney(value) {
  if (typeof value === 'string') {
    return round2(Number(value.trim().replace(/\s+/g, '').replace(',', '.')));
  }
  return round2(Number(value));
}

// Helper para obter a data local no formato YYYY-MM-DD
function getLocalDateStr() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Avalia o status de vigência de uma promoção baseado na data de hoje
 * @returns {'ATIVA' | 'EXPIRADA' | 'AGENDADA' | 'PERMANENTE'}
 */
function calcularStatusValidade({ startDate, endDate, isPermanent, active = 1 }) {
  if (active === 0) return 'PAUSADA';
  if (isPermanent) return 'PERMANENTE';

  const today = getLocalDateStr();

  if (endDate && endDate < today) {
    return 'EXPIRADA';
  }
  if (startDate && startDate > today) {
    return 'AGENDADA';
  }
  return 'ATIVA';
}

/**
 * ============================================================================
 * 1. PROMOÇÕES COMUNS (PREÇO DE / POR)
 * ============================================================================
 */

/**
 * Lista todas as promoções comuns com status de vigência
 */
function listarPromocoesComuns({ apenasAtivas = false, busca = '' } = {}, deps = {}) {
  const db = resolveDb(deps);
  let sql = `
    SELECT 
      code,
      barcode,
      name,
      sale_price,
      promo_price,
      cost_price,
      stock_qty,
      promo_start_date,
      promo_end_date,
      promo_permanent
    FROM products
    WHERE promo_price > 0
  `;
  const params = [];

  if (busca && busca.trim()) {
    sql += ` AND (name LIKE ? OR barcode LIKE ? OR code LIKE ?)`;
    const term = `%${busca.trim()}%`;
    params.push(term, term, term);
  }

  sql += ` ORDER BY name ASC`;

  const prods = db.prepare(sql).all(...params);
  const hoje = getLocalDateStr();

  const formatados = prods.map(p => {
    const isPermanent = p.promo_permanent === 1 || (!p.promo_start_date && !p.promo_end_date);
    const status = calcularStatusValidade({
      startDate: p.promo_start_date,
      endDate: p.promo_end_date,
      isPermanent
    });

    const descontoReais = Math.max(0, p.sale_price - p.promo_price);
    const descontoPct = p.sale_price > 0 ? Math.round((descontoReais / p.sale_price) * 100) : 0;

    let diasRestantes = null;
    if (p.promo_end_date && !isPermanent) {
      const diffMs = new Date(p.promo_end_date).getTime() - new Date(hoje).getTime();
      diasRestantes = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    }

    return {
      code: p.code,
      barcode: p.barcode,
      name: p.name,
      cost_price: p.cost_price || 0,
      sale_price: p.sale_price || 0,
      promo_price: p.promo_price,
      desconto_reais: Math.round(descontoReais * 100) / 100,
      desconto_pct: descontoPct,
      promo_start_date: p.promo_start_date || null,
      promo_end_date: p.promo_end_date || null,
      promo_permanent: isPermanent ? 1 : 0,
      status,
      dias_restantes: diasRestantes,
      is_vigente: status === 'ATIVA' || status === 'PERMANENTE'
    };
  });

  if (apenasAtivas) {
    return formatados.filter(f => f.is_vigente);
  }
  return formatados;
}

/**
 * Salva ou atualiza uma promoção comum para um produto
 */
async function salvarPromocaoComum({
  product_code,
  promo_price,
  start_date = null,
  end_date = null,
  is_permanent = false
} = {}, deps = {}) {
  const db = resolveDb(deps);
  const queryDigifarma = resolveQueryDigifarma(deps);
  if (!product_code) throw new Error('Código do produto é obrigatório.');
  const preco = normalizeMoney(promo_price);
  if (isNaN(preco) || preco <= 0) {
    throw new Error('Preço promocional deve ser maior que zero.');
  }

  const prod = db.prepare('SELECT * FROM products WHERE code = ?').get(product_code);
  if (!prod) throw new Error(`Produto #${product_code} não encontrado no catálogo.`);

  const hoje = getLocalDateStr();
  const dataInicio = start_date || hoje;
  const dataFim = is_permanent ? null : (end_date || null);
  const permanenteFlag = is_permanent ? 1 : 0;

  // 1. Atualiza no SQLite do BelaFarma
  db.prepare(`
    UPDATE products 
    SET 
      promo_price = ?,
      promo_start_date = ?,
      promo_end_date = ?,
      promo_permanent = ?
    WHERE code = ?
  `).run(preco, dataInicio, dataFim, permanenteFlag, product_code);

  console.log(`[ERP Promoções] 🏷️ Promoção Comum salva para ${prod.name}: De R$ ${prod.sale_price} Por R$ ${preco} (Válida até: ${dataFim || 'Permanente'})`);

  // 2. Sincroniza com o Digifarma Firebird se possível
  let digifarmaSincronizado = false;
  let digifarmaErro = null;

  try {
    const permDigi = is_permanent ? 'S' : 'N';
    // Se tiver data de início/fim, formata
    const dtInicioDigi = dataInicio ? `${dataInicio} 00:00:00` : null;
    const dtFimDigi = dataFim ? `${dataFim} 23:59:59` : null;

    // Tenta pelo código de barras ou pelo ID
    const resDigi = await queryDigifarma(`
      UPDATE PRODUTOS
      SET 
        PROD_PRPROMOCAO = ?,
        INICIO_PROMOCAO = ?,
        TERMINO_PROMOCAO = ?,
        PROMOCAO_PERMANENTE = ?
      WHERE (CODIGO_BARRAS = ? AND CODIGO_BARRAS IS NOT NULL AND CODIGO_BARRAS <> '')
         OR (PRODUTO_ID = ?)
    `, [preco, dtInicioDigi, dtFimDigi, permDigi, prod.barcode, parseInt(prod.code, 10) || 0], 8000);

    digifarmaSincronizado = true;
    console.log(`[ERP Promoções] ✅ Promoção Comum replicada no Digifarma com sucesso.`);
  } catch (err) {
    digifarmaErro = err.message;
    console.warn(`[ERP Promoções] ⚠️ Não foi possível sincronizar promoção comum com o Digifarma:`, err.message);
  }

  return {
    success: true,
    product_code,
    promo_price: preco,
    promo_start_date: dataInicio,
    promo_end_date: dataFim,
    is_permanent: Boolean(is_permanent),
    digifarma_sync: digifarmaSincronizado,
    digifarma_error: digifarmaErro
  };
}

/**
 * Remove a promoção comum de um produto (volta ao preço normal)
 */
async function removerPromocaoComum(product_code, deps = {}) {
  const db = resolveDb(deps);
  const queryDigifarma = resolveQueryDigifarma(deps);
  const prod = db.prepare('SELECT * FROM products WHERE code = ?').get(product_code);
  if (!prod) throw new Error('Produto não encontrado.');

  db.prepare(`
    UPDATE products 
    SET 
      promo_price = 0,
      promo_start_date = NULL,
      promo_end_date = NULL,
      promo_permanent = 0
    WHERE code = ?
  `).run(product_code);

  let digifarmaRemovido = false;
  try {
    await queryDigifarma(`
      UPDATE PRODUTOS
      SET 
        PROD_PRPROMOCAO = 0,
        INICIO_PROMOCAO = NULL,
        TERMINO_PROMOCAO = NULL,
        PROMOCAO_PERMANENTE = 'N'
      WHERE (CODIGO_BARRAS = ? AND CODIGO_BARRAS IS NOT NULL AND CODIGO_BARRAS <> '')
         OR (PRODUTO_ID = ?)
    `, [prod.barcode, parseInt(prod.code, 10) || 0], 8000);
    digifarmaRemovido = true;
  } catch (err) {
    console.warn('[ERP Promoções] Aviso ao limpar promoção comum no Digifarma:', err.message);
  }

  return { success: true, digifarma_sync: digifarmaRemovido };
}

/**
 * ============================================================================
 * 2. PROMOÇÕES ESCALONADAS (LEVE X POR R$ Y)
 * ============================================================================
 */

/**
 * Lista todas as promoções escalonadas cadastradas.
 *
 * O JOIN escolhe um único produto por regra (código exato primeiro, depois
 * product_id e por último EAN). Sem isso, EAN duplicado em `products`
 * duplicava a mesma regra na tela e fazia a edição parecer não persistida.
 */
function listarPromocoesEscalonadas({ apenasAtivas = false, busca = '' } = {}, deps = {}) {
  const db = resolveDb(deps);
  let sql = `
    WITH matched_product AS (
      SELECT
        t2.id AS tiered_id,
        p2.*,
        ROW_NUMBER() OVER (
          PARTITION BY t2.id
          ORDER BY CASE
            WHEN p2.code = t2.product_code THEN 0
            WHEN p2.code = CAST(t2.product_id AS TEXT) THEN 1
            ELSE 2
          END
        ) AS rn
      FROM tiered_pricing t2
      JOIN products p2 ON (
        p2.code = t2.product_code
        OR p2.code = CAST(t2.product_id AS TEXT)
        OR (t2.barcode IS NOT NULL AND t2.barcode <> '' AND p2.barcode = t2.barcode)
      )
    )
    SELECT
      t.id,
      t.digifarma_id,
      t.product_id,
      t.product_code,
      t.barcode,
      COALESCE(p.name, t.product_name) as product_name,
      t.quantity,
      t.package_price,
      t.unit_effective_price,
      t.active,
      t.start_date,
      t.end_date,
      t.is_permanent,
      t.created_at,
      p.sale_price,
      p.promo_price,
      p.cost_price,
      p.stock_qty
    FROM tiered_pricing t
    LEFT JOIN matched_product p ON p.tiered_id = t.id AND p.rn = 1
    WHERE 1=1
  `;
  const params = [];

  if (busca && String(busca).trim()) {
    sql += ` AND (
      t.product_name LIKE ?
      OR t.barcode LIKE ?
      OR t.product_code LIKE ?
      OR CAST(t.product_id AS TEXT) LIKE ?
      OR p.code LIKE ?
      OR p.name LIKE ?
    )`;
    const term = `%${String(busca).trim()}%`;
    params.push(term, term, term, term, term, term);
  }

  sql += ` ORDER BY COALESCE(p.name, t.product_name) ASC, t.quantity ASC`;

  const rows = db.prepare(sql).all(...params);

  const formatados = rows.map(r => {
    const precoNormalUnit = Number(r.sale_price) > 0
      ? Number(r.sale_price)
      : round2(Number(r.unit_effective_price || 0) * 1.2);
    const totalSemDesconto = precoNormalUnit * r.quantity;
    const economia = Math.max(0, totalSemDesconto - r.package_price);
    const economiaPct = totalSemDesconto > 0 ? Math.round((economia / totalSemDesconto) * 100) : 0;

    const isPermanent = r.is_permanent === 1 || (!r.start_date && !r.end_date);
    const status = calcularStatusValidade({
      startDate: r.start_date,
      endDate: r.end_date,
      isPermanent,
      active: r.active
    });

    let diasRestantes = null;
    if (r.end_date && !isPermanent) {
      const hoje = getLocalDateStr();
      const diffMs = new Date(`${r.end_date}T12:00:00Z`).getTime() - new Date(`${hoje}T12:00:00Z`).getTime();
      diasRestantes = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    }

    return {
      id: r.id,
      digifarma_id: r.digifarma_id,
      product_code: r.product_code || String(r.product_id),
      product_id: r.product_id,
      barcode: r.barcode,
      product_name: r.product_name || `Produto #${r.product_code}`,
      quantity: r.quantity,
      package_price: r.package_price,
      unit_effective_price: r.unit_effective_price,
      unit_normal_price: precoNormalUnit,
      economia_reais: round2(economia),
      economia_pct: economiaPct,
      active: r.active,
      start_date: r.start_date || null,
      end_date: r.end_date || null,
      is_permanent: isPermanent ? 1 : 0,
      status,
      dias_restantes: diasRestantes,
      is_vigente: status === 'ATIVA' || status === 'PERMANENTE'
    };
  });

  if (apenasAtivas) {
    return formatados.filter(f => f.is_vigente);
  }
  return formatados;
}

/**
 * Salva ou atualiza uma regra de promoção escalonada.
 *
 * Correções da Issue #41:
 * - `id` informado e inexistente agora gera erro (antes o UPDATE afetava
 *   zero linhas e a API retornava sucesso, escondendo a falha);
 * - edição atualiza também produto/EAN/nome, não só quantidade/preço;
 * - booleanos vindos como "0"/"false" não viram mais `true`;
 * - datas e valores são normalizados/validados antes de gravar;
 * - conflito produto+quantidade com outra regra é recusado explicitamente;
 * - a resposta é relida do SQLite depois da gravação;
 * - se o Digifarma já tiver a regra produto+quantidade, ela é adotada e
 *   atualizada em vez de inserir uma duplicata em DESCONTO_ESCALONADO.
 */
async function salvarPromocaoEscalonada(payload = {}, deps = {}) {
  const db = resolveDb(deps);
  const queryDigifarma = resolveQueryDigifarma(deps);
  const {
    id = null,
    product_code,
    quantity,
    package_price,
    start_date = null,
    end_date = null,
    is_permanent = false,
    active = 1
  } = payload || {};

  const cleanProductCode = String(product_code ?? '').trim().replace(/\.0+$/, '');
  if (!cleanProductCode) throw new Error('Código do produto é obrigatório.');

  const qtd = Number(quantity);
  if (!Number.isInteger(qtd) || qtd < 2) {
    throw new Error('A quantidade para promoção escalonada deve ser um inteiro de no mínimo 2 unidades.');
  }

  const vlrPacote = normalizeMoney(package_price);
  if (!Number.isFinite(vlrPacote) || vlrPacote <= 0) {
    throw new Error('O valor do pacote deve ser maior que zero.');
  }

  const permanente = normalizeBoolean(is_permanent, false);
  const ativa = normalizeBoolean(active, true);
  const dataInicio = normalizeDate(start_date, 'Data de início') || getLocalDateStr();
  const dataFim = permanente ? null : normalizeDate(end_date, 'Data de término');
  if (dataFim && dataFim < dataInicio) {
    throw new Error('A data de término não pode ser anterior à data de início.');
  }

  const prod = db.prepare(`
    SELECT * FROM products
    WHERE code = ? OR barcode = ?
    ORDER BY CASE WHEN code = ? THEN 0 ELSE 1 END
    LIMIT 1
  `).get(cleanProductCode, cleanProductCode, cleanProductCode);
  if (!prod) throw new Error(`Produto #${cleanProductCode} não encontrado no catálogo.`);

  const precoEfetivo = round2(vlrPacote / qtd);
  const permFlag = permanente ? 1 : 0;
  const activeFlag = ativa ? 1 : 0;
  const prodIdNum = parseInt(String(prod.code).replace(/\D/g, ''), 10) || 0;

  let ruleId = null;
  if (id !== null && id !== undefined && id !== '') {
    ruleId = Number(id);
    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      throw new Error('ID da promoção escalonada inválido.');
    }
  }

  const existingById = ruleId
    ? db.prepare('SELECT * FROM tiered_pricing WHERE id = ?').get(ruleId)
    : null;
  if (ruleId && !existingById) {
    throw new Error(`Promoção escalonada #${ruleId} não encontrada. Atualize a lista e tente novamente.`);
  }

  const conflicting = db.prepare(`
    SELECT * FROM tiered_pricing
    WHERE quantity = ?
      AND (product_code = ? OR product_id = ? OR (? <> '' AND barcode = ?))
      AND (? IS NULL OR id <> ?)
    ORDER BY id ASC
    LIMIT 1
  `).get(qtd, prod.code, prodIdNum, prod.barcode || '', prod.barcode || '', ruleId, ruleId);

  if (ruleId && conflicting) {
    throw new Error(
      `Já existe outra promoção escalonada para este produto com ${qtd} unidades (regra #${conflicting.id}). ` +
      'Edite aquela regra ou escolha outra quantidade.'
    );
  }

  let digifarmaId = existingById ? existingById.digifarma_id : null;
  let created = false;

  const persistLocal = db.transaction(() => {
    if (ruleId) {
      const info = db.prepare(`
        UPDATE tiered_pricing
        SET
          product_id = ?,
          product_code = ?,
          barcode = ?,
          product_name = ?,
          quantity = ?,
          package_price = ?,
          unit_effective_price = ?,
          active = ?,
          start_date = ?,
          end_date = ?,
          is_permanent = ?,
          synced_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(
        prodIdNum, prod.code, prod.barcode, prod.name,
        qtd, vlrPacote, precoEfetivo, activeFlag,
        dataInicio, dataFim, permFlag, ruleId
      );
      if (!info || info.changes !== 1) {
        throw new Error(`Promoção escalonada #${ruleId} não foi atualizada. Atualize a lista e tente novamente.`);
      }
      return;
    }

    if (conflicting) {
      // Sem id, salvar produto+quantidade existente é o comportamento de
      // "Nova Promoção" sobre uma regra já cadastrada: atualiza a mesma linha.
      ruleId = conflicting.id;
      digifarmaId = conflicting.digifarma_id;
      const info = db.prepare(`
        UPDATE tiered_pricing
        SET
          product_id = ?,
          product_code = ?,
          barcode = ?,
          product_name = ?,
          package_price = ?,
          unit_effective_price = ?,
          active = ?,
          start_date = ?,
          end_date = ?,
          is_permanent = ?,
          synced_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(
        prodIdNum, prod.code, prod.barcode, prod.name,
        vlrPacote, precoEfetivo, activeFlag,
        dataInicio, dataFim, permFlag, ruleId
      );
      if (!info || info.changes !== 1) {
        throw new Error(`Promoção escalonada #${ruleId} não foi atualizada.`);
      }
      return;
    }

    const ins = db.prepare(`
      INSERT INTO tiered_pricing (
        product_id, product_code, barcode, product_name,
        quantity, package_price, unit_effective_price,
        active, start_date, end_date, is_permanent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      prodIdNum, prod.code, prod.barcode, prod.name,
      qtd, vlrPacote, precoEfetivo,
      activeFlag, dataInicio, dataFim, permFlag
    );
    ruleId = Number(ins.lastInsertRowid);
    created = true;
  });
  persistLocal();

  // Sincroniza com o Digifarma na tabela DESCONTO_ESCALONADO. Falha aqui não
  // desfaz a gravação local: o retorno informa digifarma_sync=false.
  let digifarmaSync = false;
  let digifarmaErro = null;

  try {
    let pIdDigi = prodIdNum;
    const digiProdRows = await queryDigifarma(`
      SELECT FIRST 1 PRODUTO_ID FROM PRODUTOS
      WHERE (CODIGO_BARRAS = ? AND CODIGO_BARRAS IS NOT NULL AND CODIGO_BARRAS <> '')
         OR (PRODUTO_ID = ?)
    `, [prod.barcode, prodIdNum], 8000);

    if (digiProdRows && digiProdRows.length > 0) {
      pIdDigi = Number(digiProdRows[0].PRODUTO_ID) || pIdDigi;
    }

    if (pIdDigi > 0) {
      if (!digifarmaId) {
        const existingDigiRows = await queryDigifarma(`
          SELECT FIRST 1 DESCONTO_ESCALONADO_ID
          FROM DESCONTO_ESCALONADO
          WHERE PRODUTO_ID = ? AND QUANTIDADE = ?
          ORDER BY DESCONTO_ESCALONADO_ID ASC
        `, [pIdDigi, qtd], 8000);
        if (existingDigiRows && existingDigiRows.length > 0) {
          digifarmaId = Number(existingDigiRows[0].DESCONTO_ESCALONADO_ID) || null;
          if (digifarmaId) {
            db.prepare('UPDATE tiered_pricing SET digifarma_id = ? WHERE id = ?')
              .run(digifarmaId, ruleId);
          }
        }
      }

      if (digifarmaId) {
        await queryDigifarma(`
          UPDATE DESCONTO_ESCALONADO
          SET PRODUTO_ID = ?, QUANTIDADE = ?, VALOR_PACOTE = ?
          WHERE DESCONTO_ESCALONADO_ID = ?
        `, [pIdDigi, qtd, vlrPacote, digifarmaId], 8000);
        digifarmaSync = true;
      } else {
        const maxRows = await queryDigifarma(
          'SELECT MAX(DESCONTO_ESCALONADO_ID) as MAX_ID FROM DESCONTO_ESCALONADO',
          [],
          8000
        );
        const novoDigiId = ((maxRows && maxRows[0] && Number(maxRows[0].MAX_ID)) || 0) + 1;

        await queryDigifarma(`
          INSERT INTO DESCONTO_ESCALONADO (DESCONTO_ESCALONADO_ID, PRODUTO_ID, QUANTIDADE, VALOR_PACOTE)
          VALUES (?, ?, ?, ?)
        `, [novoDigiId, pIdDigi, qtd, vlrPacote], 8000);

        digifarmaId = novoDigiId;
        db.prepare('UPDATE tiered_pricing SET digifarma_id = ? WHERE id = ?')
          .run(novoDigiId, ruleId);
        digifarmaSync = true;
      }
      console.log(`[ERP Promoções] ⚡ Promoção escalonada sincronizada no Digifarma (ID: ${digifarmaId}, Produto: ${pIdDigi}, Qtd: ${qtd}, R$ ${vlrPacote})`);
    } else {
      digifarmaErro = 'Produto sem ID numérico no Digifarma; regra mantida apenas localmente.';
    }
  } catch (err) {
    digifarmaErro = err.message;
    console.warn('[ERP Promoções] Aviso ao sincronizar promoção escalonada com o Digifarma:', err.message);
  }

  const persisted = db.prepare('SELECT * FROM tiered_pricing WHERE id = ?').get(ruleId);
  if (!persisted) {
    throw new Error('Promoção escalonada não foi encontrada após salvar.');
  }

  return {
    success: true,
    created,
    id: persisted.id,
    digifarma_id: persisted.digifarma_id,
    product_code: persisted.product_code,
    product_name: persisted.product_name,
    barcode: persisted.barcode,
    quantity: persisted.quantity,
    package_price: persisted.package_price,
    unit_effective_price: persisted.unit_effective_price,
    start_date: persisted.start_date,
    end_date: persisted.end_date,
    is_permanent: persisted.is_permanent === 1,
    active: persisted.active === 1,
    digifarma_sync: digifarmaSync,
    digifarma_error: digifarmaErro
  };
}

/**
 * Remove uma promoção escalonada
 */
async function removerPromocaoEscalonada(id, deps = {}) {
  const db = resolveDb(deps);
  const queryDigifarma = resolveQueryDigifarma(deps);
  const ruleId = Number(id);
  if (!Number.isInteger(ruleId) || ruleId <= 0) {
    throw new Error('ID da promoção escalonada inválido.');
  }

  const row = db.prepare('SELECT * FROM tiered_pricing WHERE id = ?').get(ruleId);
  if (!row) throw new Error('Regra escalonada não encontrada.');

  const info = db.prepare('DELETE FROM tiered_pricing WHERE id = ?').run(ruleId);
  if (!info || info.changes !== 1) {
    throw new Error('Regra escalonada não foi removida. Atualize a lista e tente novamente.');
  }

  let digifarmaRemovido = false;
  let digifarmaErro = null;
  if (row.digifarma_id) {
    try {
      await queryDigifarma(`
        DELETE FROM DESCONTO_ESCALONADO
        WHERE DESCONTO_ESCALONADO_ID = ?
      `, [row.digifarma_id], 8000);
      digifarmaRemovido = true;
    } catch (err) {
      digifarmaErro = err.message;
      console.warn('[ERP Promoções] Aviso ao deletar DESCONTO_ESCALONADO no Digifarma:', err.message);
    }
  }

  return {
    success: true,
    id: ruleId,
    digifarma_sync: digifarmaRemovido,
    digifarma_error: digifarmaErro
  };
}

/**
 * Helper para verificar se a promoção comum de um item está vigente hoje
 */
function verificarValidadePromocaoItem(product) {
  if (!product || !product.promo_price || product.promo_price <= 0) {
    return { em_promocao: false, preco_aplicavel: product ? product.sale_price : 0 };
  }

  const isPermanent = product.promo_permanent === 1 || (!product.promo_start_date && !product.promo_end_date);
  if (isPermanent) {
    return { em_promocao: true, preco_aplicavel: product.promo_price };
  }

  const hoje = getLocalDateStr();
  if (product.promo_end_date && product.promo_end_date < hoje) {
    return { em_promocao: false, preco_aplicavel: product.sale_price, motivo: 'EXPIRADA' };
  }
  if (product.promo_start_date && product.promo_start_date > hoje) {
    return { em_promocao: false, preco_aplicavel: product.sale_price, motivo: 'AGENDADA' };
  }

  return { em_promocao: true, preco_aplicavel: product.promo_price };
}

module.exports = {
  listarPromocoesComuns,
  salvarPromocaoComum,
  removerPromocaoComum,
  listarPromocoesEscalonadas,
  salvarPromocaoEscalonada,
  removerPromocaoEscalonada,
  verificarValidadePromocaoItem,
  calcularStatusValidade
};
