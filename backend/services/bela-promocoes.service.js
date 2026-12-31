/**
 * backend/services/bela-promocoes.service.js
 *
 * Issue #63 — Armazenamento idempotente e consulta das rodadas de promoções
 * de fornecedores coletadas pela Bela no WhatsApp e cruzadas com a Belinha.
 *
 * - Recebe POST /api/caju/promocoes-fornecedores/rodada (schema flexível com meta + ofertas[])
 * - Idempotente por rodada/oferta (reenvio nunca duplica e nunca apaga rodadas anteriores)
 * - Somente leitura/decisão na Belinha logada (GET /api/bela-promocoes/rodadas e /ofertas)
 */

const crypto = require('crypto');

const VEREDITOS_CANONICOS = ['VALE', 'SEGURAR', 'NÃO VALE', 'SEM COMPRA REGISTRADA'];

function criarErro(statusCode, mensagem) {
  const err = new Error(mensagem);
  err.statusCode = statusCode;
  return err;
}

function normStr(val) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizarVeredito(raw) {
  const n = normStr(raw);
  if (!n) return 'SEM COMPRA REGISTRADA';
  if (n === 'VALE' || (n.includes('VALE') && !n.includes('NAO VALE'))) return 'VALE';
  if (n.includes('SEGURAR') || n.includes('AGUARDAR') || n.includes('ESPERAR')) return 'SEGURAR';
  if (n.includes('NAO VALE') || n.includes('CARO') || n.includes('DESCARTAR')) return 'NÃO VALE';
  if (n.includes('SEM COMPRA') || n.includes('SEM HISTORICO') || n.includes('NAO REGISTRADA')) {
    return 'SEM COMPRA REGISTRADA';
  }
  return 'SEM COMPRA REGISTRADA';
}

function parseNumSeguro(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  let s = String(val).trim();
  if (!s || /^[-—–]+$/.test(s)) return null;
  s = s.replace(/R\$/gi, '').replace(/%/g, '').replace(/\s+/g, '');
  if (!s) return null;

  // Formato brasileiro: 1.234,56 -> 1234.56
  if (s.includes(',') && s.includes('.')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (s.includes(',')) {
    s = s.replace(',', '.');
  }
  s = s.replace(/[^0-9.-]/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function extrairFornecedor(item, ultFornecedor) {
  const direto = String(item?.fornecedor || item?.distribuidora || item?.remetente || '').trim();
  if (direto) return direto;

  const remData = String(item?.remetente_data || item?.remetenteData || '').trim();
  if (remData) {
    const splitPipe = remData.split('|')[0];
    const splitDash = splitPipe.split(/\s+[-–—]\s+/)[0];
    const limpo = String(splitDash || '').trim();
    if (limpo && limpo.length >= 2) return limpo;
  }

  return String(ultFornecedor || '').trim() || 'Não informado';
}

function ensureBelaPromocoesSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS bela_promocoes_rodadas (
      id TEXT PRIMARY KEY,
      rodada_chave TEXT UNIQUE NOT NULL,
      data_hora TEXT NOT NULL,
      origem TEXT,
      meta_json TEXT,
      total_ofertas INTEGER NOT NULL DEFAULT 0,
      qtd_vale INTEGER NOT NULL DEFAULT 0,
      qtd_segurar INTEGER NOT NULL DEFAULT 0,
      qtd_nao_vale INTEGER NOT NULL DEFAULT 0,
      qtd_sem_compra INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bela_promocoes_ofertas (
      id TEXT PRIMARY KEY,
      rodada_id TEXT NOT NULL,
      oferta_hash TEXT NOT NULL,
      oferta TEXT NOT NULL,
      produto_casado TEXT,
      ean_casado TEXT,
      fornecedor TEXT,
      remetente_data TEXT,
      numero_whatsapp TEXT,
      preco_promocao REAL,
      preco_promocao_texto TEXT,
      condicao TEXT,
      ultima_compra_registrada INTEGER NOT NULL DEFAULT 0,
      ultima_compra_preco REAL,
      ultima_compra_data TEXT,
      ultima_compra_fornecedor TEXT,
      ultima_compra_quantidade REAL,
      ultima_compra_texto TEXT,
      ultimo_pago_real REAL,
      diferenca_percentual REAL,
      diferenca_percentual_texto TEXT,
      estoque REAL,
      giro_90d REAL,
      veredito TEXT NOT NULL,
      item_carrinho TEXT,
      observacao TEXT,
      raw_json TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(rodada_id, oferta_hash),
      FOREIGN KEY (rodada_id) REFERENCES bela_promocoes_rodadas(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_bela_promo_rod_dt ON bela_promocoes_rodadas(data_hora DESC);
    CREATE INDEX IF NOT EXISTS idx_bela_promo_of_rod ON bela_promocoes_ofertas(rodada_id, veredito);
    CREATE INDEX IF NOT EXISTS idx_bela_promo_of_forn ON bela_promocoes_ofertas(fornecedor);
  `);
}

function normalizarOferta(raw, rodadaChave) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const ofertaTexto = String(item.oferta || item.produto || item.descricao || '').trim();
  const casado = item.belinha_casado ?? item.belinhaCasado ?? null;
  let produtoCasado = '';
  let eanCasado = '';
  let estoque = parseNumSeguro(item.estoque ?? item.saldo);
  let giro90d = parseNumSeguro(item.giro_90d ?? item.giro90d ?? item.vendas_90d ?? item.vendas90d ?? item.giro);

  if (casado && typeof casado === 'object') {
    produtoCasado = String(casado.produto || casado.nome || casado.descricao || '').trim();
    eanCasado = String(casado.ean || casado.cod_barras || casado.codigo_barras || '').replace(/\D/g, '');
    if (estoque === null) estoque = parseNumSeguro(casado.estoque ?? casado.saldo);
    if (giro90d === null) giro90d = parseNumSeguro(casado.giro_90d ?? casado.giro90d ?? casado.vendas_90d ?? casado.vendas90d ?? casado.giro);
  } else if (typeof casado === 'string') {
    produtoCasado = casado.trim();
  }

  const ultObj = item.ultima_compra && typeof item.ultima_compra === 'object' ? item.ultima_compra : {};
  const ultPreco = parseNumSeguro(
    ultObj.preco_unitario ?? ultObj.precoUnitario ?? ultObj.preco ?? item.ultima_compra_preco ?? item.ultimo_pago_real
  );
  const ultData = String(ultObj.data ?? item.ultima_compra_data ?? '').trim();
  const ultFornecedor = String(ultObj.fornecedor ?? item.ultima_compra_fornecedor ?? '').trim();
  const ultQtd = parseNumSeguro(ultObj.quantidade ?? item.ultima_compra_quantidade);
  const ultTexto = String(ultObj.texto_original ?? ultObj.texto ?? item.ultima_compra_texto ?? '').trim();

  const rawRegistrada = ultObj.registrada ?? item.ultima_compra_registrada;
  const ultRegistrada = rawRegistrada !== undefined && rawRegistrada !== null
    ? (rawRegistrada === true || rawRegistrada === 1 || String(rawRegistrada).toLowerCase() === 'true' || String(rawRegistrada).toLowerCase() === 'sim')
    : (ultPreco !== null && ultPreco > 0);

  const precoPromoTexto = String(item.preco_promocao_texto ?? item.precoPromocaoTexto ?? '').trim();
  const precoPromo = parseNumSeguro(item.preco_promocao ?? item.precoPromocao ?? precoPromoTexto);
  const ultimoPagoReal = parseNumSeguro(item.ultimo_pago_real ?? item.ultimoPagoReal ?? ultPreco);
  const diffTexto = String(item.diferenca_percentual_texto ?? item.diferencaPercentualTexto ?? '').trim();
  let diffPct = parseNumSeguro(item.diferenca_percentual ?? item.diferencaPercentual ?? diffTexto);
  if (diffPct === null && precoPromo !== null && ultPreco !== null && ultPreco > 0) {
    diffPct = Number((((precoPromo - ultPreco) / ultPreco) * 100).toFixed(2));
  }

  const condicao = String(item.condicao || item.minimo || '').trim();
  const remetenteData = String(item.remetente_data || item.remetenteData || '').trim();
  const numeroWhatsapp = String(item.numero_whatsapp || item.numeroWhatsapp || '').trim();
  const fornecedor = extrairFornecedor(item, ultFornecedor);
  const veredito = normalizarVeredito(item.veredito);
  const itemCarrinho = item.item_carrinho === true
    ? 'Sim'
    : item.item_carrinho === false
      ? ''
      : String(item.item_carrinho || item.itemCarrinho || '').trim();
  const observacao = String(item.observacao || '').trim();

  const hashBase = [
    rodadaChave,
    normStr(ofertaTexto),
    normStr(remetenteData),
    precoPromo !== null ? precoPromo.toFixed(4) : normStr(precoPromoTexto),
    normStr(condicao),
    normStr(numeroWhatsapp)
  ].join('|');
  const ofertaHash = crypto.createHash('sha256').update(hashBase).digest('hex').slice(0, 32);

  return {
    ofertaHash,
    oferta: ofertaTexto || produtoCasado || 'Oferta sem título',
    produtoCasado: produtoCasado || null,
    eanCasado: eanCasado || null,
    fornecedor,
    remetenteData: remetenteData || null,
    numeroWhatsapp: numeroWhatsapp || null,
    precoPromocao: precoPromo,
    precoPromocaoTexto: precoPromoTexto || null,
    condicao: condicao || null,
    ultimaCompraRegistrada: ultRegistrada ? 1 : 0,
    ultimaCompraPreco: ultPreco,
    ultimaCompraData: ultData || null,
    ultimaCompraFornecedor: ultFornecedor || null,
    ultimaCompraQuantidade: ultQtd,
    ultimaCompraTexto: ultTexto || null,
    ultimoPagoReal,
    diferencaPercentual: diffPct,
    diferencaPercentualTexto: diffTexto || (diffPct !== null ? `${diffPct > 0 ? '+' : ''}${diffPct.toFixed(1)}%` : null),
    estoque,
    giro90d,
    veredito,
    itemCarrinho: itemCarrinho || null,
    observacao: observacao || null,
    rawJson: JSON.stringify(item)
  };
}

function createBelaPromocoesService(db, deps = {}) {
  const nowFn = deps.now || (() => new Date());
  ensureBelaPromocoesSchema(db);

  function mapRodadaRow(r) {
    if (!r) return null;
    let meta = null;
    try { if (r.meta_json) meta = JSON.parse(r.meta_json); } catch (_) {}
    return {
      id: r.id,
      rodadaChave: r.rodada_chave,
      dataHora: r.data_hora,
      origem: r.origem || 'bela_whatsapp',
      meta,
      totalOfertas: Number(r.total_ofertas || 0),
      resumoVereditos: {
        VALE: Number(r.qtd_vale || 0),
        SEGURAR: Number(r.qtd_segurar || 0),
        'NÃO VALE': Number(r.qtd_nao_vale || 0),
        'SEM COMPRA REGISTRADA': Number(r.qtd_sem_compra || 0)
      },
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  function mapOfertaRow(r) {
    return {
      id: r.id,
      rodadaId: r.rodada_id,
      rodadaDataHora: r.rodada_data_hora || null,
      oferta: r.oferta,
      produtoCasado: r.produto_casado || null,
      eanCasado: r.ean_casado || null,
      fornecedor: r.fornecedor || 'Não informado',
      remetenteData: r.remetente_data || null,
      numeroWhatsapp: r.numero_whatsapp || null,
      precoPromocao: r.preco_promocao !== null && r.preco_promocao !== undefined ? Number(r.preco_promocao) : null,
      precoPromocaoTexto: r.preco_promocao_texto || null,
      condicao: r.condicao || null,
      ultimaCompra: {
        registrada: Boolean(r.ultima_compra_registrada),
        precoUnitario: r.ultima_compra_preco !== null && r.ultima_compra_preco !== undefined ? Number(r.ultima_compra_preco) : null,
        data: r.ultima_compra_data || null,
        fornecedor: r.ultima_compra_fornecedor || null,
        quantidade: r.ultima_compra_quantidade !== null && r.ultima_compra_quantidade !== undefined ? Number(r.ultima_compra_quantidade) : null,
        textoOriginal: r.ultima_compra_texto || null
      },
      ultimoPagoReal: r.ultimo_pago_real !== null && r.ultimo_pago_real !== undefined ? Number(r.ultimo_pago_real) : null,
      diferencaPercentual: r.diferenca_percentual !== null && r.diferenca_percentual !== undefined ? Number(r.diferenca_percentual) : null,
      diferencaPercentualTexto: r.diferenca_percentual_texto || null,
      estoque: r.estoque !== null && r.estoque !== undefined ? Number(r.estoque) : null,
      giro90d: r.giro_90d !== null && r.giro_90d !== undefined ? Number(r.giro_90d) : null,
      veredito: r.veredito,
      itemCarrinho: r.item_carrinho || null,
      observacao: r.observacao || null,
      createdAt: r.created_at
    };
  }

  function registrarRodada(payload = {}) {
    const rawOfertas = payload.ofertas;
    if (!Array.isArray(rawOfertas) || rawOfertas.length === 0 || rawOfertas.length > 2000) {
      throw criarErro(400, '"ofertas" deve ser um array entre 1 e 2000 promoções.');
    }

    const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
    const agora = nowFn().toISOString();
    const dataHora = String(
      meta.data_hora || meta.dataHora || meta.gerado_em || meta.geradoEm || payload.data_hora || agora
    ).trim() || agora;
    const origem = String(meta.origem || 'bela_whatsapp').trim() || 'bela_whatsapp';

    const chaveExplicita = String(meta.rodada_id || meta.rodadaId || meta.id || payload.rodada_id || '').trim();
    const fingerprintOfertas = crypto
      .createHash('sha256')
      .update(
        rawOfertas
          .map(o => `${normStr(o?.oferta || o?.produto || '')}|${o?.preco_promocao ?? o?.preco_promocao_texto ?? ''}|${normStr(o?.remetente_data || o?.fornecedor || '')}`)
          .sort()
          .join('\n')
      )
      .digest('hex')
      .slice(0, 16);
    const rodadaChave = chaveExplicita || `rod_${dataHora.replace(/[^0-9]/g, '').slice(0, 14) || 'auto'}_${fingerprintOfertas}`;

    const normalizadas = rawOfertas.map(o => normalizarOferta(o, rodadaChave));

    const tx = db.transaction(() => {
      let rodada = db.prepare('SELECT * FROM bela_promocoes_rodadas WHERE rodada_chave = ?').get(rodadaChave);
      const jaExistia = Boolean(rodada);
      const rodadaId = rodada ? rodada.id : `bpr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      if (!rodada) {
        db.prepare(`
          INSERT INTO bela_promocoes_rodadas (
            id, rodada_chave, data_hora, origem, meta_json,
            total_ofertas, qtd_vale, qtd_segurar, qtd_nao_vale, qtd_sem_compra,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?)
        `).run(rodadaId, rodadaChave, dataHora, origem, JSON.stringify(meta), agora, agora);
      }

      const stmtCheck = db.prepare('SELECT id FROM bela_promocoes_ofertas WHERE rodada_id = ? AND oferta_hash = ?');
      const stmtInsert = db.prepare(`
        INSERT INTO bela_promocoes_ofertas (
          id, rodada_id, oferta_hash, oferta, produto_casado, ean_casado,
          fornecedor, remetente_data, numero_whatsapp, preco_promocao, preco_promocao_texto, condicao,
          ultima_compra_registrada, ultima_compra_preco, ultima_compra_data, ultima_compra_fornecedor,
          ultima_compra_quantidade, ultima_compra_texto, ultimo_pago_real,
          diferenca_percentual, diferenca_percentual_texto, estoque, giro_90d,
          veredito, item_carrinho, observacao, raw_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let inseridas = 0;
      let atualizadas = 0;
      const vistasNaRodada = new Set();

      for (const ofItem of normalizadas) {
        if (vistasNaRodada.has(ofItem.ofertaHash)) {
          atualizadas += 1;
          continue;
        }
        vistasNaRodada.add(ofItem.ofertaHash);

        const existente = stmtCheck.get(rodadaId, ofItem.ofertaHash);
        if (existente) {
          atualizadas += 1;
        } else {
          const ofertaId = `bpo_${crypto.randomBytes(8).toString('hex')}`;
          stmtInsert.run(
            ofertaId, rodadaId, ofItem.ofertaHash, ofItem.oferta, ofItem.produtoCasado, ofItem.eanCasado,
            ofItem.fornecedor, ofItem.remetenteData, ofItem.numeroWhatsapp, ofItem.precoPromocao, ofItem.precoPromocaoTexto, ofItem.condicao,
            ofItem.ultimaCompraRegistrada, ofItem.ultimaCompraPreco, ofItem.ultimaCompraData, ofItem.ultimaCompraFornecedor,
            ofItem.ultimaCompraQuantidade, ofItem.ultimaCompraTexto, ofItem.ultimoPagoReal,
            ofItem.diferencaPercentual, ofItem.diferencaPercentualTexto, ofItem.estoque, ofItem.giro90d,
            ofItem.veredito, ofItem.itemCarrinho, ofItem.observacao, ofItem.rawJson, agora
          );
          inseridas += 1;
        }
      }

      const counts = db.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN veredito = 'VALE' THEN 1 ELSE 0 END) AS vale,
          SUM(CASE WHEN veredito = 'SEGURAR' THEN 1 ELSE 0 END) AS segurar,
          SUM(CASE WHEN veredito = 'NÃO VALE' THEN 1 ELSE 0 END) AS nao_vale,
          SUM(CASE WHEN veredito = 'SEM COMPRA REGISTRADA' THEN 1 ELSE 0 END) AS sem_compra
        FROM bela_promocoes_ofertas
        WHERE rodada_id = ?
      `).get(rodadaId);

      db.prepare(`
        UPDATE bela_promocoes_rodadas
        SET total_ofertas = ?, qtd_vale = ?, qtd_segurar = ?, qtd_nao_vale = ?, qtd_sem_compra = ?, updated_at = ?
        WHERE id = ?
      `).run(
        Number(counts?.total || 0),
        Number(counts?.vale || 0),
        Number(counts?.segurar || 0),
        Number(counts?.nao_vale || 0),
        Number(counts?.sem_compra || 0),
        agora,
        rodadaId
      );

      return {
        rodadaId,
        rodadaChave,
        dataHora,
        duplicada: jaExistia && inseridas === 0,
        inseridas,
        atualizadas,
        totalRodada: Number(counts?.total || 0),
        resumoVereditos: {
          VALE: Number(counts?.vale || 0),
          SEGURAR: Number(counts?.segurar || 0),
          'NÃO VALE': Number(counts?.nao_vale || 0),
          'SEM COMPRA REGISTRADA': Number(counts?.sem_compra || 0)
        }
      };
    });

    return tx();
  }

  function listarRodadas(limit = 50) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = db.prepare(`
      SELECT *
      FROM bela_promocoes_rodadas
      ORDER BY data_hora DESC, created_at DESC
      LIMIT ?
    `).all(lim);

    return {
      ultimaAtualizacao: rows.length > 0 ? rows[0].data_hora : null,
      total: rows.length,
      rodadas: rows.map(mapRodadaRow)
    };
  }

  function listarOfertas({
    rodadaId = 'latest',
    veredito = 'TODOS',
    fornecedor = '',
    q = '',
    sortBy = 'diferenca_asc',
    limit = 500
  } = {}) {
    const lim = Math.max(1, Math.min(1000, Number(limit) || 500));
    const rodadasRes = listarRodadas(50);
    let targetRodadaId = null;
    let rodadaAtual = null;

    if (rodadaId === 'todas' || rodadaId === 'ALL') {
      targetRodadaId = null;
    } else if (!rodadaId || rodadaId === 'latest') {
      rodadaAtual = rodadasRes.rodadas[0] || null;
      targetRodadaId = rodadaAtual ? rodadaAtual.id : null;
    } else {
      rodadaAtual = rodadasRes.rodadas.find(r => r.id === rodadaId) || null;
      targetRodadaId = rodadaAtual ? rodadaAtual.id : rodadaId;
    }

    if (rodadasRes.rodadas.length === 0) {
      return {
        ultimaAtualizacao: null,
        rodadaAtual: null,
        rodadas: [],
        fornecedoresDisponiveis: [],
        resumoVereditos: { VALE: 0, SEGURAR: 0, 'NÃO VALE': 0, 'SEM COMPRA REGISTRADA': 0 },
        total: 0,
        ofertas: []
      };
    }

    const baseWhere = [];
    const baseParams = [];
    if (targetRodadaId) {
      baseWhere.push('o.rodada_id = ?');
      baseParams.push(targetRodadaId);
    }

    const baseWhereSql = baseWhere.length > 0 ? baseWhere.join(' AND ') : '1=1';

    const fornecedoresDisponiveis = db.prepare(`
      SELECT DISTINCT o.fornecedor
      FROM bela_promocoes_ofertas o
      WHERE ${baseWhereSql} AND o.fornecedor IS NOT NULL AND TRIM(o.fornecedor) <> ''
      ORDER BY o.fornecedor ASC
    `).all(...baseParams).map(r => r.fornecedor);

    const resumoRow = db.prepare(`
      SELECT
        SUM(CASE WHEN o.veredito = 'VALE' THEN 1 ELSE 0 END) AS vale,
        SUM(CASE WHEN o.veredito = 'SEGURAR' THEN 1 ELSE 0 END) AS segurar,
        SUM(CASE WHEN o.veredito = 'NÃO VALE' THEN 1 ELSE 0 END) AS nao_vale,
        SUM(CASE WHEN o.veredito = 'SEM COMPRA REGISTRADA' THEN 1 ELSE 0 END) AS sem_compra
      FROM bela_promocoes_ofertas o
      WHERE ${baseWhereSql}
    `).get(...baseParams);

    const where = [...baseWhere];
    const params = [...baseParams];

    const vFiltro = String(veredito || 'TODOS').trim();
    if (vFiltro && vFiltro.toUpperCase() !== 'TODOS') {
      where.push('o.veredito = ?');
      params.push(normalizarVeredito(vFiltro));
    }

    const fornFiltro = String(fornecedor || '').trim();
    if (fornFiltro && fornFiltro.toUpperCase() !== 'TODOS') {
      where.push('UPPER(o.fornecedor) = UPPER(?)');
      params.push(fornFiltro);
    }

    const qFiltro = String(q || '').trim();
    if (qFiltro) {
      const like = `%${qFiltro}%`;
      where.push("(o.oferta LIKE ? OR COALESCE(o.produto_casado, '') LIKE ? OR COALESCE(o.ean_casado, '') LIKE ? OR COALESCE(o.fornecedor, '') LIKE ? OR COALESCE(o.observacao, '') LIKE ?)");
      params.push(like, like, like, like, like);
    }

    let orderSql = 'CASE WHEN o.diferenca_percentual IS NULL THEN 1 ELSE 0 END ASC, o.diferenca_percentual ASC, r.data_hora DESC';
    if (sortBy === 'diferenca_desc') {
      orderSql = 'CASE WHEN o.diferenca_percentual IS NULL THEN 1 ELSE 0 END ASC, o.diferenca_percentual DESC, r.data_hora DESC';
    } else if (sortBy === 'data_desc') {
      orderSql = 'r.data_hora DESC, o.created_at DESC';
    }

    const rows = db.prepare(`
      SELECT o.*, r.data_hora AS rodada_data_hora
      FROM bela_promocoes_ofertas o
      JOIN bela_promocoes_rodadas r ON r.id = o.rodada_id
      WHERE ${where.length > 0 ? where.join(' AND ') : '1=1'}
      ORDER BY ${orderSql}
      LIMIT ?
    `).all(...params, lim);

    return {
      ultimaAtualizacao: rodadasRes.ultimaAtualizacao,
      rodadaAtual,
      rodadas: rodadasRes.rodadas,
      fornecedoresDisponiveis,
      resumoVereditos: {
        VALE: Number(resumoRow?.vale || 0),
        SEGURAR: Number(resumoRow?.segurar || 0),
        'NÃO VALE': Number(resumoRow?.nao_vale || 0),
        'SEM COMPRA REGISTRADA': Number(resumoRow?.sem_compra || 0)
      },
      total: rows.length,
      ofertas: rows.map(mapOfertaRow)
    };
  }

  return {
    VEREDITOS_CANONICOS,
    registrarRodada,
    listarRodadas,
    listarOfertas
  };
}

module.exports = {
  createBelaPromocoesService,
  ensureBelaPromocoesSchema,
  normalizarVeredito,
  parseNumSeguro
};
