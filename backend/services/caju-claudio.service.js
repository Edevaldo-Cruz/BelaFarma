/**
 * backend/services/caju-claudio.service.js
 *
 * Escrita estritamente escopada do agente de atendimento Claudio (WhatsApp):
 * - Issue #50: POST /api/caju/faltas-registrar (lança falta cadastrada ou não cadastrada, dedupe mesmo dia somando demanda)
 * - Issue #52: POST /api/caju/pedidos (recebe pedido com revalidação de preço/estoque e idempotência por pedidoExternoId)
 * - Gestão interna no PDV: listar pedidos, consultar detalhe, aceitar, avançar status e cancelar com motivo + histórico
 *
 * Regras invioláveis:
 * - Nunca altera preço ou estoque (baixa só ocorre quando o operador finalizar no PDV)
 * - Nunca emite NFC-e na chegada do pedido
 * - Nunca loga telefone/endereço de cliente
 * - Sempre recalcula total no servidor
 */

const crypto = require('crypto');

const TZ_BRT = 'America/Sao_Paulo';

const STATUS_VALIDOS = new Set([
  'novo',
  'aceito',
  'em_separacao',
  'saiu_entrega',
  'pronto_retirada',
  'concluido',
  'cancelado'
]);

const TRANSICOES_PERMITIDAS = {
  novo: new Set(['aceito', 'cancelado']),
  aceito: new Set(['em_separacao', 'saiu_entrega', 'pronto_retirada', 'concluido', 'cancelado']),
  em_separacao: new Set(['saiu_entrega', 'pronto_retirada', 'concluido', 'cancelado']),
  saiu_entrega: new Set(['concluido', 'cancelado']),
  pronto_retirada: new Set(['concluido', 'cancelado']),
  concluido: new Set(),
  cancelado: new Set()
};

function round2(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function normTexto(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normDigits(s) {
  return String(s || '').replace(/\D/g, '');
}

function brtDayKey(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ_BRT,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
}

function criarErro(statusCode, mensagem) {
  const err = new Error(mensagem);
  err.statusCode = statusCode;
  return err;
}

function ensureClaudioSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS pedidos_atendimento (
      id TEXT PRIMARY KEY,
      pedido_externo_id TEXT UNIQUE NOT NULL,
      origem TEXT NOT NULL DEFAULT 'claudio',
      status TEXT NOT NULL DEFAULT 'novo',
      cliente_nome TEXT NOT NULL,
      cliente_telefone TEXT,
      entrega_tipo TEXT NOT NULL,
      entrega_endereco TEXT,
      entrega_bairro TEXT,
      entrega_referencia TEXT,
      pagamento_forma TEXT NOT NULL,
      pagamento_troco_para REAL,
      observacao TEXT,
      total_calculado REAL NOT NULL DEFAULT 0,
      tem_divergencia INTEGER NOT NULL DEFAULT 0,
      alertas_json TEXT NOT NULL DEFAULT '[]',
      cancel_reason TEXT,
      criado_em TEXT NOT NULL,
      recebido_em TEXT NOT NULL,
      atualizado_em TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pedidos_atendimento_itens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pedido_id TEXT NOT NULL,
      ean TEXT,
      produto_id TEXT,
      nome TEXT NOT NULL,
      quantidade REAL NOT NULL,
      preco_informado REAL NOT NULL,
      preco_cadastro REAL,
      estoque_atual REAL,
      produto_encontrado INTEGER NOT NULL DEFAULT 0,
      preco_divergente INTEGER NOT NULL DEFAULT 0,
      sem_estoque INTEGER NOT NULL DEFAULT 0,
      subtotal REAL NOT NULL,
      FOREIGN KEY (pedido_id) REFERENCES pedidos_atendimento(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pedidos_atendimento_historico (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pedido_id TEXT NOT NULL,
      status_anterior TEXT,
      status_novo TEXT NOT NULL,
      operador TEXT NOT NULL,
      motivo TEXT,
      criado_em TEXT NOT NULL,
      FOREIGN KEY (pedido_id) REFERENCES pedidos_atendimento(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_pedidos_atend_status ON pedidos_atendimento(status, recebido_em DESC);
    CREATE INDEX IF NOT EXISTS idx_pedidos_atend_itens_ped ON pedidos_atendimento_itens(pedido_id);
    CREATE INDEX IF NOT EXISTS idx_pedidos_atend_hist_ped ON pedidos_atendimento_historico(pedido_id);

    CREATE TABLE IF NOT EXISTS claudio_chamados_humanos (
      id TEXT PRIMARY KEY,
      chamado_externo_id TEXT UNIQUE,
      reply_jid TEXT,
      cliente_nome TEXT NOT NULL,
      cliente_telefone TEXT,
      motivo TEXT NOT NULL,
      resumo TEXT NOT NULL,
      ultima_mensagem TEXT,
      prioridade TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'aberto',
      operador TEXT,
      observacao_resolucao TEXT,
      criado_em TEXT NOT NULL,
      atualizado_em TEXT NOT NULL,
      resolvido_em TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_claudio_chamados_status ON claudio_chamados_humanos(status, criado_em DESC);
  `);

  // Issue #55: migração idempotente das colunas de verificação Pix
  const cols = new Set(db.prepare('PRAGMA table_info(pedidos_atendimento)').all().map(c => c.name));
  const novasColunas = [
    ['pagamento_pix_status', 'TEXT'],
    ['pagamento_pix_valor', 'REAL'],
    ['pagamento_pix_pagador', 'TEXT'],
    ['pagamento_pix_motivo', 'TEXT'],
    ['pagamento_pix_verificado_em', 'TEXT'],
    ['pagamento_pix_verificacao_id', 'TEXT']
  ];
  for (const [col, tipo] of novasColunas) {
    if (!cols.has(col)) {
      db.exec(`ALTER TABLE pedidos_atendimento ADD COLUMN ${col} ${tipo}`);
    }
  }
}

function lookupProdutoLocal(db, { ean = '', produtoId = null } = {}) {
  if (!db) return null;
  const cleanEan = normDigits(ean);
  const cleanId = produtoId !== null && produtoId !== undefined && String(produtoId).trim() !== ''
    ? String(produtoId).trim()
    : '';

  // 1. Tabela principal products (ERP local sincronizado)
  try {
    let row = null;
    if (cleanEan.length >= 8) {
      row = db.prepare(`
        SELECT id, code, barcode, name, sale_price, promotional_price, stock_quantity, category
        FROM products
        WHERE barcode = ?
        LIMIT 1
      `).get(cleanEan);
    }
    if (!row && cleanId) {
      row = db.prepare(`
        SELECT id, code, barcode, name, sale_price, promotional_price, stock_quantity, category
        FROM products
        WHERE code = ? OR id = ?
        LIMIT 1
      `).get(cleanId, cleanId);
    }
    if (row) {
      const promo = Number(row.promotional_price || 0);
      const sale = Number(row.sale_price || 0);
      const precoCadastro = promo > 0 && (sale <= 0 || promo < sale) ? round2(promo) : round2(sale);
      return {
        fonte: 'products',
        id: String(row.code || row.id || ''),
        barcode: normDigits(row.barcode || cleanEan),
        name: String(row.name || '').trim(),
        precoCadastro: precoCadastro > 0 ? precoCadastro : null,
        estoqueAtual: Number.isFinite(Number(row.stock_quantity)) ? Number(row.stock_quantity) : null,
        category: String(row.category || '').trim()
      };
    }
  } catch (_) {}

  // 2. Fallback: digifarma_products_cache
  try {
    let row = null;
    if (cleanEan.length >= 8) {
      row = db.prepare(`
        SELECT produto_id, codigo_barras, descricao, preco_venda, preco_promocao, saldo
        FROM digifarma_products_cache
        WHERE codigo_barras = ?
        LIMIT 1
      `).get(cleanEan);
    }
    if (!row && cleanId) {
      row = db.prepare(`
        SELECT produto_id, codigo_barras, descricao, preco_venda, preco_promocao, saldo
        FROM digifarma_products_cache
        WHERE CAST(produto_id AS TEXT) = ?
        LIMIT 1
      `).get(cleanId);
    }
    if (row) {
      const promo = Number(row.preco_promocao || 0);
      const sale = Number(row.preco_venda || 0);
      const precoCadastro = promo > 0 && (sale <= 0 || promo < sale) ? round2(promo) : round2(sale);
      return {
        fonte: 'digifarma_products_cache',
        id: String(row.produto_id || ''),
        barcode: normDigits(row.codigo_barras || cleanEan),
        name: String(row.descricao || '').trim(),
        precoCadastro: precoCadastro > 0 ? precoCadastro : null,
        estoqueAtual: Number.isFinite(Number(row.saldo)) ? Number(row.saldo) : null,
        category: ''
      };
    }
  } catch (_) {}

  return null;
}

function classificarTipoFalta(nome, category = '') {
  const txt = normTexto(`${nome} ${category}`);
  if (/\b(SHAMP|CONDIC|CREME|DESOD|SABON|FRALDA|ABSORV|LENC|TOALHA|ESCOVA|FIO DENTAL|PERF|COLONIA|ESMAL|PROTETOR SOLAR|HIDRAT|MAQUIAGEM)\b/.test(txt)) {
    return 'Perfumaria';
  }
  return 'Medicamento';
}

function createCajuClaudioService(db, deps = {}) {
  const nowFn = deps.now || (() => new Date());
  ensureClaudioSchema(db);

  /**
   * Issue #50 — POST /api/caju/faltas-registrar
   * Registra falta de produto cadastrado ou não cadastrado (ex.: "Colírio Maxidex")
   * na tabela shortages, deduplicando no mesmo dia (America/Sao_Paulo) e somando demanda.
   */
  function registrarFaltaClaudio(body = {}) {
    if (!db) throw criarErro(500, 'Banco de dados indisponível.');
    if (!body || typeof body !== 'object') {
      throw criarErro(400, 'Corpo JSON obrigatório.');
    }

    const rawNome = String(body.nome || '').trim();
    if (rawNome.length < 2 || rawNome.length > 160) {
      throw criarErro(400, 'Campo "nome" é obrigatório e deve ter entre 2 e 160 caracteres.');
    }

    const cleanEan = normDigits(body.ean || '');
    if (body.ean && (cleanEan.length < 8 || cleanEan.length > 14)) {
      throw criarErro(400, 'Campo "ean" inválido (use 8 a 14 dígitos).');
    }

    const rawQtd = body.quantidade === undefined || body.quantidade === null || body.quantidade === ''
      ? 1
      : Number(body.quantidade);
    if (!Number.isFinite(rawQtd) || rawQtd < 1 || rawQtd > 999 || !Number.isInteger(rawQtd)) {
      throw criarErro(400, 'Campo "quantidade" deve ser um inteiro entre 1 e 999.');
    }

    const origem = String(body.origem || 'claudio').trim().toLowerCase().slice(0, 40) || 'claudio';
    const clienteNome = String(body.clienteNome || '').trim().slice(0, 80);
    const clienteTelFinal = normDigits(body.clienteTelefoneFinal || '').slice(-4);

    // Procura produto cadastrado (nunca confia em preço/estoque vindos do cliente)
    const prod = lookupProdutoLocal(db, { ean: cleanEan, produtoId: body.produtoId });
    const cadastrado = Boolean(prod);
    const nomeFinal = (prod?.name || rawNome).toUpperCase().slice(0, 160);
    const eanFinal = prod?.barcode || cleanEan;
    const nomeNorm = normTexto(nomeFinal);
    const tipo = classificarTipoFalta(nomeFinal, prod?.category || '');

    const now = nowFn();
    const createdAt = now.toISOString();
    const hojeBrt = brtDayKey(now);

    const abertas = db.prepare(`
      SELECT * FROM shortages WHERE COALESCE(purchased, 0) = 0 AND COALESCE(ordered, 0) = 0
    `).all();

    const duplicada = abertas.find((row) => {
      const rowDay = brtDayKey(row.createdAt);
      if (rowDay !== hojeBrt) return false;
      if (eanFinal && String(row.notes || '').includes(`EAN:${eanFinal}`)) return true;
      return normTexto(row.productName) === nomeNorm;
    });

    if (duplicada) {
      const demandaAnterior = Math.max(1, Number(duplicada.clientInquiry || 1));
      const demandaNova = demandaAnterior + rawQtd;
      const notaExtra = `[+${rawQtd} un via ${origem}${clienteTelFinal ? ` tel*${clienteTelFinal}` : ''}]`;
      const notasAtualizadas = `${String(duplicada.notes || '').trim()} ${notaExtra}`.trim().slice(0, 500);

      db.prepare(`
        UPDATE shortages
        SET clientInquiry = ?, notes = ?
        WHERE id = ?
      `).run(demandaNova, notasAtualizadas, duplicada.id);

      return {
        faltaId: duplicada.id,
        deduplicado: true,
        cadastrado,
        demandaTotal: demandaNova,
        produtoNome: duplicada.productName
      };
    }

    const tagCadastro = cadastrado ? '[CADASTRADO]' : '[NÃO CADASTRADO]';
    const partesNota = [
      `Origem: ${origem}`,
      tagCadastro,
      eanFinal ? `EAN:${eanFinal}` : null,
      body.produtoId ? `PROD_ID:${String(body.produtoId).slice(0, 30)}` : null,
      `Qtd: ${rawQtd}`,
      clienteNome ? `Solicitante: ${clienteNome}` : null,
      clienteTelFinal ? `Final tel: ${clienteTelFinal}` : null
    ].filter(Boolean);

    const faltaId = `claudio_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    db.prepare(`
      INSERT INTO shortages (id, productName, type, clientInquiry, notes, createdAt, userName, purchased, ordered)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)
    `).run(
      faltaId,
      nomeFinal,
      tipo,
      rawQtd,
      partesNota.join(' | ').slice(0, 500),
      createdAt,
      `Claudio (${origem})`
    );

    return {
      faltaId,
      deduplicado: false,
      cadastrado,
      demandaTotal: rawQtd,
      produtoNome: nomeFinal
    };
  }

  /**
   * Issue #52 — POST /api/caju/pedidos
   * Recebe pedido fechado pelo Claudio, revalida itens contra cadastro (preço/estoque),
   * garante idempotência por pedidoExternoId e recalcula total no servidor.
   */
  function receberPedidoClaudio(body = {}) {
    if (!db) throw criarErro(500, 'Banco de dados indisponível.');
    if (!body || typeof body !== 'object') {
      throw criarErro(400, 'Corpo JSON obrigatório.');
    }

    const pedidoExternoId = String(body.pedidoExternoId || '').trim();
    if (pedidoExternoId.length < 3 || pedidoExternoId.length > 120) {
      throw criarErro(400, 'Campo "pedidoExternoId" é obrigatório (3 a 120 caracteres).');
    }

    // Idempotência: se já existe, retorna sem duplicar
    const existente = db.prepare(`
      SELECT id, status, total_calculado, tem_divergencia, alertas_json
      FROM pedidos_atendimento
      WHERE pedido_externo_id = ?
      LIMIT 1
    `).get(pedidoExternoId);

    if (existente) {
      let alertas = [];
      try { alertas = JSON.parse(existente.alertas_json || '[]'); } catch (_) {}
      return {
        pedidoId: existente.id,
        pedidoExternoId,
        duplicado: true,
        status: existente.status,
        totalCalculado: round2(existente.total_calculado),
        temDivergencia: Boolean(existente.tem_divergencia),
        alertas
      };
    }

    const cliente = body.cliente && typeof body.cliente === 'object' ? body.cliente : {};
    const clienteNome = String(cliente.nome || '').trim();
    if (clienteNome.length < 2 || clienteNome.length > 120) {
      throw criarErro(400, 'Campo "cliente.nome" é obrigatório (2 a 120 caracteres).');
    }
    const clienteTelefone = String(cliente.telefone || '').trim().slice(0, 30) || null;

    if (!Array.isArray(body.itens) || body.itens.length === 0 || body.itens.length > 50) {
      throw criarErro(400, 'Campo "itens" deve ser um array com 1 a 50 itens.');
    }

    const entrega = body.entrega && typeof body.entrega === 'object' ? body.entrega : {};
    const entregaTipo = String(entrega.tipo || '').trim().toLowerCase();
    if (entregaTipo !== 'entrega' && entregaTipo !== 'retirada') {
      throw criarErro(400, 'Campo "entrega.tipo" deve ser "entrega" ou "retirada".');
    }

    const pagamento = body.pagamento && typeof body.pagamento === 'object' ? body.pagamento : {};
    const pagamentoForma = String(pagamento.forma || '').trim().toLowerCase();
    if (!['pix', 'cartao', 'dinheiro'].includes(pagamentoForma)) {
      throw criarErro(400, 'Campo "pagamento.forma" deve ser "pix", "cartao" ou "dinheiro".');
    }

    const trocoParaRaw = pagamento.trocoPara;
    let pagamentoTrocoPara = null;
    if (trocoParaRaw !== undefined && trocoParaRaw !== null && trocoParaRaw !== '') {
      const t = Number(trocoParaRaw);
      if (!Number.isFinite(t) || t < 0 || t > 100000) {
        throw criarErro(400, 'Campo "pagamento.trocoPara" inválido.');
      }
      pagamentoTrocoPara = round2(t);
    }

    const origem = String(body.origem || 'claudio').trim().toLowerCase().slice(0, 40) || 'claudio';
    const observacao = String(body.observacao || '').trim().slice(0, 500) || null;
    const now = nowFn();
    const recebidoEm = now.toISOString();
    const criadoEm = body.criadoEm && !Number.isNaN(new Date(body.criadoEm).getTime())
      ? new Date(body.criadoEm).toISOString()
      : recebidoEm;

    const alertas = [];
    const itensPreparados = [];
    let totalCalculado = 0;

    for (let i = 0; i < body.itens.length; i++) {
      const it = body.itens[i];
      if (!it || typeof it !== 'object') {
        throw criarErro(400, `Item #${i + 1} inválido.`);
      }
      const nome = String(it.nome || '').trim();
      if (nome.length < 2 || nome.length > 160) {
        throw criarErro(400, `Item #${i + 1}: "nome" obrigatório (2 a 160 caracteres).`);
      }
      const qtd = Number(it.quantidade);
      if (!Number.isFinite(qtd) || qtd <= 0 || qtd > 100) {
        throw criarErro(400, `Item #${i + 1}: "quantidade" deve ser entre 0.01 e 100.`);
      }
      const precoInformado = Number(it.precoUnitario);
      if (!Number.isFinite(precoInformado) || precoInformado < 0 || precoInformado > 50000) {
        throw criarErro(400, `Item #${i + 1}: "precoUnitario" inválido.`);
      }

      const cleanEan = normDigits(it.ean || '');
      const prod = lookupProdutoLocal(db, { ean: cleanEan, produtoId: it.produtoId });

      let produtoEncontrado = 0;
      let precoCadastro = null;
      let estoqueAtual = null;
      let precoDivergente = 0;
      let semEstoque = 0;

      if (!prod) {
        alertas.push({
          tipo: 'produtoNaoEncontrado',
          item: nome,
          mensagem: `Produto "${nome}" não localizado no cadastro local.`
        });
      } else {
        produtoEncontrado = 1;
        precoCadastro = prod.precoCadastro;
        estoqueAtual = prod.estoqueAtual;

        if (precoCadastro !== null && Math.abs(precoCadastro - round2(precoInformado)) > 0.05) {
          precoDivergente = 1;
          alertas.push({
            tipo: 'precoDivergente',
            item: prod.name || nome,
            precoInformado: round2(precoInformado),
            precoCadastro,
            mensagem: `Preço divergente em "${prod.name || nome}": informado R$ ${round2(precoInformado).toFixed(2)}, cadastro R$ ${precoCadastro.toFixed(2)}.`
          });
        }

        if (estoqueAtual !== null && estoqueAtual < qtd) {
          semEstoque = 1;
          alertas.push({
            tipo: 'semEstoque',
            item: prod.name || nome,
            quantidade: qtd,
            estoqueAtual,
            mensagem: `Estoque insuficiente em "${prod.name || nome}": pedido ${qtd}, disponível ${estoqueAtual}.`
          });
        }
      }

      const subtotal = round2(qtd * round2(precoInformado));
      totalCalculado = round2(totalCalculado + subtotal);

      itensPreparados.push({
        ean: prod?.barcode || cleanEan || null,
        produto_id: prod?.id || (it.produtoId ? String(it.produtoId).slice(0, 40) : null),
        nome: prod?.name || nome,
        quantidade: qtd,
        preco_informado: round2(precoInformado),
        preco_cadastro: precoCadastro,
        estoque_atual: estoqueAtual,
        produto_encontrado: produtoEncontrado,
        preco_divergente: precoDivergente,
        sem_estoque: semEstoque,
        subtotal
      });
    }

    const pedidoId = `ped_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const temDivergencia = alertas.length > 0 ? 1 : 0;

    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO pedidos_atendimento (
          id, pedido_externo_id, origem, status,
          cliente_nome, cliente_telefone,
          entrega_tipo, entrega_endereco, entrega_bairro, entrega_referencia,
          pagamento_forma, pagamento_troco_para, observacao,
          total_calculado, tem_divergencia, alertas_json,
          criado_em, recebido_em, atualizado_em
        ) VALUES (?, ?, ?, 'novo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        pedidoId,
        pedidoExternoId,
        origem,
        clienteNome,
        clienteTelefone,
        entregaTipo,
        String(entrega.endereco || '').trim().slice(0, 240) || null,
        String(entrega.bairro || '').trim().slice(0, 100) || null,
        String(entrega.referencia || '').trim().slice(0, 200) || null,
        pagamentoForma,
        pagamentoTrocoPara,
        observacao,
        totalCalculado,
        temDivergencia,
        JSON.stringify(alertas),
        criadoEm,
        recebidoEm,
        recebidoEm
      );

      const stmtItem = db.prepare(`
        INSERT INTO pedidos_atendimento_itens (
          pedido_id, ean, produto_id, nome, quantidade,
          preco_informado, preco_cadastro, estoque_atual,
          produto_encontrado, preco_divergente, sem_estoque, subtotal
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const it of itensPreparados) {
        stmtItem.run(
          pedidoId,
          it.ean,
          it.produto_id,
          it.nome,
          it.quantidade,
          it.preco_informado,
          it.preco_cadastro,
          it.estoque_atual,
          it.produto_encontrado,
          it.preco_divergente,
          it.sem_estoque,
          it.subtotal
        );
      }

      db.prepare(`
        INSERT INTO pedidos_atendimento_historico (pedido_id, status_anterior, status_novo, operador, motivo, criado_em)
        VALUES (?, NULL, 'novo', ?, 'Pedido recebido via WhatsApp', ?)
      `).run(pedidoId, origem, recebidoEm);
    });

    tx();

    return {
      pedidoId,
      pedidoExternoId,
      duplicado: false,
      status: 'novo',
      totalCalculado,
      temDivergencia: Boolean(temDivergencia),
      alertas
    };
  }

  function hidratarPedido(row) {
    if (!row) return null;
    const itens = db.prepare(`
      SELECT id, ean, produto_id, nome, quantidade, preco_informado, preco_cadastro,
             estoque_atual, produto_encontrado, preco_divergente, sem_estoque, subtotal
      FROM pedidos_atendimento_itens
      WHERE pedido_id = ?
      ORDER BY id ASC
    `).all(row.id);

    const historico = db.prepare(`
      SELECT id, status_anterior, status_novo, operador, motivo, criado_em
      FROM pedidos_atendimento_historico
      WHERE pedido_id = ?
      ORDER BY id ASC
    `).all(row.id);

    let alertas = [];
    try { alertas = JSON.parse(row.alertas_json || '[]'); } catch (_) {}

    return {
      id: row.id,
      pedidoExternoId: row.pedido_externo_id,
      origem: row.origem,
      status: row.status,
      cliente: {
        nome: row.cliente_nome,
        telefone: row.cliente_telefone
      },
      entrega: {
        tipo: row.entrega_tipo,
        endereco: row.entrega_endereco,
        bairro: row.entrega_bairro,
        referencia: row.entrega_referencia
      },
      pagamento: {
        forma: row.pagamento_forma,
        trocoPara: row.pagamento_troco_para,
        pixStatus: row.pagamento_pix_status || null,
        pixValor: row.pagamento_pix_valor !== null && row.pagamento_pix_valor !== undefined ? round2(row.pagamento_pix_valor) : null,
        pixPagador: row.pagamento_pix_pagador || null,
        pixMotivo: row.pagamento_pix_motivo || null,
        pixVerificadoEm: row.pagamento_pix_verificado_em || null,
        pixVerificacaoId: row.pagamento_pix_verificacao_id || null
      },
      observacao: row.observacao,
      totalCalculado: round2(row.total_calculado),
      temDivergencia: Boolean(row.tem_divergencia),
      alertas,
      cancelReason: row.cancel_reason || null,
      criadoEm: row.criado_em,
      recebidoEm: row.recebido_em,
      atualizadoEm: row.atualizado_em,
      itens: itens.map(it => ({
        id: it.id,
        ean: it.ean,
        produtoId: it.produto_id,
        nome: it.nome,
        quantidade: Number(it.quantidade),
        precoUnitario: round2(it.preco_informado),
        precoCadastro: it.preco_cadastro !== null ? round2(it.preco_cadastro) : null,
        estoqueAtual: it.estoque_atual !== null ? Number(it.estoque_atual) : null,
        produtoEncontrado: Boolean(it.produto_encontrado),
        precoDivergente: Boolean(it.preco_divergente),
        semEstoque: Boolean(it.sem_estoque),
        subtotal: round2(it.subtotal)
      })),
      historico
    };
  }

  /**
   * Lista pedidos para o PDV (operador logado)
   */
  function listarPedidosAtendimento({ status = 'ativos', limit = 50 } = {}) {
    if (!db) return { novosCount: 0, ativosCount: 0, pedidos: [] };
    const lim = Math.max(1, Math.min(100, Number(limit) || 50));
    const filtro = String(status || 'ativos').trim().toLowerCase();

    let where = '1=1';
    const params = [];
    if (filtro === 'ativos') {
      where = "status IN ('novo', 'aceito', 'em_separacao', 'saiu_entrega', 'pronto_retirada')";
    } else if (STATUS_VALIDOS.has(filtro)) {
      where = 'status = ?';
      params.push(filtro);
    }

    const rows = db.prepare(`
      SELECT *
      FROM pedidos_atendimento
      WHERE ${where}
      ORDER BY
        CASE WHEN status = 'novo' THEN 0 ELSE 1 END ASC,
        recebido_em DESC
      LIMIT ?
    `).all(...params, lim);

    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'novo' THEN 1 ELSE 0 END) AS novos,
        SUM(CASE WHEN status IN ('novo', 'aceito', 'em_separacao', 'saiu_entrega', 'pronto_retirada') THEN 1 ELSE 0 END) AS ativos
      FROM pedidos_atendimento
    `).get();

    return {
      novosCount: Number(counts?.novos || 0),
      ativosCount: Number(counts?.ativos || 0),
      pedidos: rows.map(hidratarPedido)
    };
  }

  function obterPedidoAtendimento(id) {
    if (!db) return null;
    const row = db.prepare('SELECT * FROM pedidos_atendimento WHERE id = ?').get(String(id || '').trim());
    return hidratarPedido(row);
  }

  function atualizarStatusPedido(id, { status, operador = 'Operador PDV', motivo = '' } = {}) {
    if (!db) throw criarErro(500, 'Banco de dados indisponível.');
    const pedidoId = String(id || '').trim();
    const novoStatus = String(status || '').trim().toLowerCase();

    if (!STATUS_VALIDOS.has(novoStatus)) {
      throw criarErro(400, `Status inválido: "${status}".`);
    }

    const atual = db.prepare('SELECT * FROM pedidos_atendimento WHERE id = ?').get(pedidoId);
    if (!atual) {
      throw criarErro(404, 'Pedido de atendimento não encontrado.');
    }

    const permitidos = TRANSICOES_PERMITIDAS[atual.status] || new Set();
    if (!permitidos.has(novoStatus)) {
      throw criarErro(409, `Transição inválida de "${atual.status}" para "${novoStatus}".`);
    }

    const motivoLimpo = String(motivo || '').trim().slice(0, 300);
    if (novoStatus === 'cancelado' && motivoLimpo.length < 2) {
      throw criarErro(400, 'Informe o motivo do cancelamento.');
    }

    const opLimpo = String(operador || 'Operador PDV').trim().slice(0, 80) || 'Operador PDV';
    const agora = nowFn().toISOString();

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE pedidos_atendimento
        SET status = ?, cancel_reason = CASE WHEN ? = 'cancelado' THEN ? ELSE cancel_reason END, atualizado_em = ?
        WHERE id = ?
      `).run(novoStatus, novoStatus, motivoLimpo || null, agora, pedidoId);

      db.prepare(`
        INSERT INTO pedidos_atendimento_historico (pedido_id, status_anterior, status_novo, operador, motivo, criado_em)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(pedidoId, atual.status, novoStatus, opLimpo, motivoLimpo || null, agora);
    });
    tx();

    return obterPedidoAtendimento(pedidoId);
  }

  /**
   * Intervenção humana solicitada pelo Claudio (ex.: enviar foto de produto, dúvida clínica/farmacêutico,
   * comprovante Pix, receita controlada ou pedido expresso de atendente).
   */
  function criarChamadoHumano(body = {}) {
    if (!db) throw criarErro(500, 'Banco de dados indisponível.');
    if (!body || typeof body !== 'object') {
      throw criarErro(400, 'Corpo JSON obrigatório.');
    }

    const chamadoExternoId = body.chamadoExternoId ? String(body.chamadoExternoId).trim().slice(0, 120) : null;
    if (chamadoExternoId) {
      const dup = db.prepare('SELECT * FROM claudio_chamados_humanos WHERE chamado_externo_id = ? LIMIT 1').get(chamadoExternoId);
      if (dup) {
        return {
          chamadoId: dup.id,
          duplicado: true,
          status: dup.status,
          motivo: dup.motivo,
          criadoEm: dup.criado_em
        };
      }
    }

    const MOTIVOS_VALIDOS = new Set([
      'foto_produto',
      'farmaceutico',
      'comprovante_pix',
      'receita',
      'cliente_pediu',
      'estoque_divergente',
      'outro'
    ]);

    const motivoRaw = String(body.motivo || 'outro').trim().toLowerCase();
    const motivo = MOTIVOS_VALIDOS.has(motivoRaw) ? motivoRaw : 'outro';
    const resumo = String(body.resumo || '').trim();
    if (resumo.length < 3 || resumo.length > 500) {
      throw criarErro(400, 'Campo "resumo" é obrigatório (3 a 500 caracteres).');
    }

    const clienteNome = String(body.clienteNome || 'Cliente WhatsApp').trim().slice(0, 120) || 'Cliente WhatsApp';
    const clienteTelefone = String(body.clienteTelefone || '').trim().slice(0, 30) || null;
    const replyJid = String(body.replyJid || '').trim().slice(0, 120) || null;
    const ultimaMensagem = String(body.ultimaMensagem || '').trim().slice(0, 500) || null;
    const prioridade = String(body.prioridade || 'normal').trim().toLowerCase() === 'alta' ? 'alta' : 'normal';

    const now = nowFn().toISOString();
    const id = `ch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    db.prepare(`
      INSERT INTO claudio_chamados_humanos (
        id, chamado_externo_id, reply_jid, cliente_nome, cliente_telefone,
        motivo, resumo, ultima_mensagem, prioridade, status, criado_em, atualizado_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'aberto', ?, ?)
    `).run(
      id,
      chamadoExternoId,
      replyJid,
      clienteNome,
      clienteTelefone,
      motivo,
      resumo,
      ultimaMensagem,
      prioridade,
      now,
      now
    );

    return {
      chamadoId: id,
      duplicado: false,
      status: 'aberto',
      motivo,
      prioridade,
      criadoEm: now
    };
  }

  function listarChamadosHumanos({ status = 'abertos', limit = 40 } = {}) {
    if (!db) return { abertosCount: 0, emAtendimentoCount: 0, chamados: [] };
    const lim = Math.max(1, Math.min(100, Number(limit) || 40));
    const filtro = String(status || 'abertos').trim().toLowerCase();

    let where = '1=1';
    const params = [];
    if (filtro === 'abertos') {
      where = "status IN ('aberto', 'em_atendimento')";
    } else if (['aberto', 'em_atendimento', 'resolvido'].includes(filtro)) {
      where = 'status = ?';
      params.push(filtro);
    }

    const rows = db.prepare(`
      SELECT *
      FROM claudio_chamados_humanos
      WHERE ${where}
      ORDER BY
        CASE WHEN status = 'aberto' THEN 0 WHEN status = 'em_atendimento' THEN 1 ELSE 2 END ASC,
        CASE WHEN prioridade = 'alta' THEN 0 ELSE 1 END ASC,
        criado_em DESC
      LIMIT ?
    `).all(...params, lim);

    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'aberto' THEN 1 ELSE 0 END) AS abertos,
        SUM(CASE WHEN status = 'em_atendimento' THEN 1 ELSE 0 END) AS em_atendimento
      FROM claudio_chamados_humanos
    `).get();

    return {
      abertosCount: Number(counts?.abertos || 0),
      emAtendimentoCount: Number(counts?.em_atendimento || 0),
      chamados: rows.map(r => ({
        id: r.id,
        chamadoExternoId: r.chamado_externo_id,
        replyJid: r.reply_jid,
        clienteNome: r.cliente_nome,
        clienteTelefone: r.cliente_telefone,
        motivo: r.motivo,
        resumo: r.resumo,
        ultimaMensagem: r.ultima_mensagem,
        prioridade: r.prioridade,
        status: r.status,
        operador: r.operador,
        observacaoResolucao: r.observacao_resolucao,
        criadoEm: r.criado_em,
        atualizadoEm: r.atualizado_em,
        resolvidoEm: r.resolvido_em
      }))
    };
  }

  function atualizarStatusChamadoHumano(id, { status, operador = 'Operador PDV', observacao = '' } = {}) {
    if (!db) throw criarErro(500, 'Banco de dados indisponível.');
    const cid = String(id || '').trim();
    const nextStatus = String(status || '').trim().toLowerCase();
    if (!['em_atendimento', 'resolvido'].includes(nextStatus)) {
      throw criarErro(400, 'Status inválido. Use "em_atendimento" ou "resolvido".');
    }

    const atual = db.prepare('SELECT * FROM claudio_chamados_humanos WHERE id = ?').get(cid);
    if (!atual) throw criarErro(404, 'Chamado não encontrado.');

    const op = String(operador || 'Operador PDV').trim().slice(0, 80) || 'Operador PDV';
    const obs = String(observacao || '').trim().slice(0, 300) || null;
    const agora = nowFn().toISOString();

    db.prepare(`
      UPDATE claudio_chamados_humanos
      SET status = ?,
          operador = ?,
          observacao_resolucao = COALESCE(?, observacao_resolucao),
          atualizado_em = ?,
          resolvido_em = CASE WHEN ? = 'resolvido' THEN ? ELSE resolvido_em END
      WHERE id = ?
    `).run(nextStatus, op, obs, agora, nextStatus, agora, cid);

    const updated = db.prepare('SELECT * FROM claudio_chamados_humanos WHERE id = ?').get(cid);
    return {
      id: updated.id,
      replyJid: updated.reply_jid,
      clienteNome: updated.cliente_nome,
      clienteTelefone: updated.cliente_telefone,
      motivo: updated.motivo,
      resumo: updated.resumo,
      ultimaMensagem: updated.ultima_mensagem,
      prioridade: updated.prioridade,
      status: updated.status,
      operador: updated.operador,
      observacaoResolucao: updated.observacao_resolucao,
      criadoEm: updated.criado_em,
      atualizadoEm: updated.atualizado_em,
      resolvidoEm: updated.resolvido_em
    };
  }

  /**
   * Issue #55: vincula o resultado da verificação do comprovante Pix ao pedido
   * sem baixar estoque, sem emitir NFC-e e sem alterar o status operacional do pedido.
   */
  function vincularVerificacaoPix({
    pedidoId = null,
    pedidoExternoId = null,
    status,
    valorDetectado = null,
    pagador = null,
    motivo = null,
    verificacaoId = null
  } = {}) {
    if (!db) return null;
    let pedido = null;
    if (pedidoId) {
      pedido = db.prepare('SELECT * FROM pedidos_atendimento WHERE id = ? LIMIT 1').get(String(pedidoId).trim());
    }
    if (!pedido && pedidoExternoId) {
      pedido = db.prepare('SELECT * FROM pedidos_atendimento WHERE pedido_externo_id = ? LIMIT 1').get(String(pedidoExternoId).trim());
    }
    if (!pedido) return null;

    const statusNorm = ['aprovado', 'reprovado', 'inconclusivo'].includes(String(status || '').toLowerCase())
      ? String(status).toLowerCase()
      : 'inconclusivo';
    const valorNorm = valorDetectado !== null && valorDetectado !== undefined && Number.isFinite(Number(valorDetectado))
      ? round2(valorDetectado)
      : null;
    const pagadorNorm = pagador ? String(pagador).trim().slice(0, 120) : null;
    const motivoNorm = motivo ? String(motivo).trim().slice(0, 300) : null;
    const agora = nowFn().toISOString();

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE pedidos_atendimento
        SET pagamento_pix_status = ?,
            pagamento_pix_valor = ?,
            pagamento_pix_pagador = ?,
            pagamento_pix_motivo = ?,
            pagamento_pix_verificado_em = ?,
            pagamento_pix_verificacao_id = ?,
            atualizado_em = ?
        WHERE id = ?
      `).run(
        statusNorm,
        valorNorm,
        pagadorNorm,
        motivoNorm,
        agora,
        verificacaoId ? String(verificacaoId).trim() : null,
        agora,
        pedido.id
      );

      const resumoHist = statusNorm === 'aprovado'
        ? `Pix conferido (R$ ${(valorNorm || 0).toFixed(2)})`
        : statusNorm === 'reprovado'
          ? `Comprovante Pix reprovado: ${motivoNorm || 'verificar'}`
          : `Comprovante Pix inconclusivo: ${motivoNorm || 'conferência humana necessária'}`;

      db.prepare(`
        INSERT INTO pedidos_atendimento_historico (pedido_id, status_anterior, status_novo, operador, motivo, criado_em)
        VALUES (?, ?, ?, 'pix-bot', ?, ?)
      `).run(pedido.id, pedido.status, pedido.status, resumoHist, agora);
    });
    tx();

    return { pedidoId: pedido.id, pixStatus: statusNorm };
  }

  return {
    ensureClaudioSchema,
    registrarFaltaClaudio,
    receberPedidoClaudio,
    listarPedidosAtendimento,
    obterPedidoAtendimento,
    atualizarStatusPedido,
    vincularVerificacaoPix,
    criarChamadoHumano,
    listarChamadosHumanos,
    atualizarStatusChamadoHumano
  };
}

module.exports = {
  createCajuClaudioService,
  ensureClaudioSchema,
  STATUS_VALIDOS,
  TRANSICOES_PERMITIDAS
};
