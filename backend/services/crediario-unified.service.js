/**
 * backend/services/crediario-unified.service.js
 *
 * Motor Unificado do Crediário BelaFarma:
 * - Sincronização híbrida com o Digifarma (CLIENTES, FICHARIO + PRODUTOS, CONTAS_RECEBIDAS)
 * - Motor de cálculo de vencimentos flexíveis (automático ou dia fixo) + juros/multa/carência/isenção
 * - Extrato Simples (marco "Conta Zerada" para idosos) & Extrato Completo (Auditoria estilo banco)
 * - Geração de PIX BR Code, Templates WhatsApp e Cupom Térmico 80mm / A4
 */

const crypto = require('crypto');
const { queryDigifarma } = require('./digifarma.service');
const { generatePixBrCode } = require('../utils/pix-brcode');

const CONFIG_KEY = 'crediario_unified_config';
const CREDIARIO_ACTIVE_PURCHASE_MONTHS = 2;

const DEFAULT_TEMPLATES = {
  purchase:
    'Olá, *{primeiro_nome}*! 😊\n\nRegistramos sua compra no crediário da *Bela Farma* no valor de *{valor_compra}*:\n{itens_compra}\n\n💰 *Saldo atualizado:* {saldo_atual}\n📅 *Vencimento:* {vencimento}\n\n🔗 *Acompanhe seu extrato ou pague com PIX:*\n{link_portal}\n\nMuito obrigado pela preferência! 💚',
  statement:
    'Olá, *{primeiro_nome}*! 😊\n\nSegue o resumo atualizado do seu crediário na *Bela Farma*:\n\n{resumo_marco}\n💰 *Total a pagar:* {saldo_atual}\n📅 *Vencimento:* {vencimento}\n\n⚡ *Chave PIX (CNPJ):* `{chave_pix}`\n🔗 *Acesse seu extrato simples e QR Code PIX:*\n{link_portal}\n\nQualquer dúvida estamos à disposição! 💚',
  due_reminder:
    '🔔 *Lembrete de Vencimento — Bela Farma*\n\nOlá, *{primeiro_nome}*! Passando para lembrar com carinho que sua conta no valor de *{saldo_atual}* vence em *{vencimento}*.\n\n⚡ *Pague fácil pelo link com PIX Copia e Cola:*\n{link_portal}\n\n💳 *Chave PIX:* `{chave_pix}`\n*(Ou diretamente no caixa da farmácia)* 💚',
  overdue:
    '⚠️ *Aviso Amigável — Bela Farma*\n\nOlá, *{primeiro_nome}*! Constatamos uma pendência no seu crediário ({dias_atraso} dia(s) após o vencimento) no valor atualizado de *{saldo_atual}*.\n\n🔗 *Confira os itens e gere seu PIX por aqui:*\n{link_portal}\n\nSe já efetuou o pagamento, por favor desconsidere esta mensagem. Qualquer dúvida fale com a gente! 💚',
  payment_receipt:
    '✅ *Pagamento Confirmado — Bela Farma*\n\nOlá, *{primeiro_nome}*! Confirmamos o recebimento do seu pagamento!\n\n💰 *Saldo atual restante:* {saldo_atual}\n🔗 *Seu extrato atualizado:*\n{link_portal}\n\nMuito obrigado pela confiança! 💚'
};

const DEFAULT_CONFIG = {
  interestEnabled: false,
  lateFinePercent: 2.0,
  lateInterestMonthlyPercent: 1.0,
  graceDays: 5,
  autoBlockDays: 0,
  pixKey: '31144152000144',
  pixMerchantName: 'BELAFARMA SUL',
  pixMerchantCity: 'JUIZ DE FORA',
  storeWhatsapp: '',
  publicBaseUrl: 'https://app.drogariabelafarma.com.br',
  autoNotifyNewPurchase: false,
  autoNotifyDueDay: false,
  autoNotifyOverdue: false,
  templates: DEFAULT_TEMPLATES
};

const UNIFY_REPORT_SETTINGS_KEY = 'crediario_last_unify_report';

let isSyncingDigifarma = false;
let isReconcilingPending = false;

// ============================================================================
// Utilitários Numéricos e de Data (sem desvios de fuso horário UTC/Local)
// ============================================================================
function round2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function formatCurrency(val) {
  return Number(val || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function sanitizeDigits(v) {
  return String(v || '').replace(/\D/g, '');
}

function normalizePhoneBr(phone) {
  const digits = sanitizeDigits(phone);
  if (!digits) return '';
  if (digits.length >= 12 && digits.startsWith('55')) return digits;
  if (digits.length === 10 || digits.length === 11) return `55${digits}`;
  return digits;
}

const MAX_FIREBIRD_INT32 = 2147483647;

function parseSafeDigifarmaId(val) {
  const s = String(val ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_FIREBIRD_INT32) return null;
  return n;
}

function normalizePersonName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NAME_STOPWORDS = new Set(['DA', 'DE', 'DO', 'DOS', 'DAS', 'E']);
const NAME_TITLE_PREFIXES = new Set([
  'DONA',
  'SR',
  'SRA',
  'SENHOR',
  'SENHORA',
  'DR',
  'DRA',
  'TIA',
  'TIO',
  'VO',
  'SEU',
  'PROF',
  'PROFA'
]);

function extractSignificantNameTokens(name) {
  const cleanMain = String(name || '').replace(/\([^)]*\)/g, ' ');
  const tokens = normalizePersonName(cleanMain)
    .split(' ')
    .filter(w => w.length >= 2 && !NAME_STOPWORDS.has(w));
  while (tokens.length > 1 && NAME_TITLE_PREFIXES.has(tokens[0])) {
    tokens.shift();
  }
  return tokens;
}

function isGenericOrNoiseCustomerName(name) {
  const raw = String(name || '').trim();
  if (!raw || raw.includes('/')) return true;
  const norm = normalizePersonName(raw);
  if (!norm) return true;
  if (
    norm.startsWith('CONTATO WHATSAPP') ||
    norm.startsWith('CLIENTE WHATSAPP') ||
    norm.startsWith('CONSUMIDOR') ||
    norm === 'BELA FARMA' ||
    norm === 'BELA FARMA SUL' ||
    norm.includes('TESTE CREDIARIO') ||
    norm === 'CLIENTE TESTE CRED'
  ) {
    return true;
  }
  const hasRealWord = norm.split(' ').some(w => /[A-Z]{3,}/.test(w));
  return !hasRealWord;
}

function isRealBrPhone(phone) {
  let digits = sanitizeDigits(phone);
  if (!digits) return '';
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    digits = digits.slice(2);
  }
  if (digits.length >= 8 && digits.length <= 11) {
    return digits.slice(-8);
  }
  return '';
}

function toLocalDateYMD(input) {
  if (!input) return '';
  if (input instanceof Date) {
    if (isNaN(input.getTime())) return '';
    const y = input.getFullYear();
    const m = String(input.getMonth() + 1).padStart(2, '0');
    const d = String(input.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(input).trim();
  const ymdMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymdMatch) {
    return `${ymdMatch[1]}-${ymdMatch[2]}-${ymdMatch[3]}`;
  }
  const brMatch = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (brMatch) {
    return `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
  }
  const parsed = new Date(s);
  if (isNaN(parsed.getTime())) return '';
  const y = parsed.getFullYear();
  const m = String(parsed.getMonth() + 1).padStart(2, '0');
  const d = String(parsed.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getRecentPurchaseCutoffYMD(referenceDate = new Date(), months = CREDIARIO_ACTIVE_PURCHASE_MONTHS) {
  const d = referenceDate instanceof Date ? new Date(referenceDate.getTime()) : new Date(referenceDate);
  const targetStart = new Date(d.getFullYear(), d.getMonth() - Math.max(1, Number(months) || 2), 1);
  const maxDay = new Date(targetStart.getFullYear(), targetStart.getMonth() + 1, 0).getDate();
  const result = new Date(targetStart.getFullYear(), targetStart.getMonth(), Math.min(d.getDate(), maxDay));
  return toLocalDateYMD(result);
}

function formatDateBR(input) {
  const ymd = toLocalDateYMD(input);
  if (!ymd) return '-';
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

function addDaysYMD(ymd, days) {
  const base = toLocalDateYMD(ymd);
  if (!base) return '';
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function diffCalendarDays(laterYMD, earlierYMD) {
  const a = toLocalDateYMD(laterYMD);
  const b = toLocalDateYMD(earlierYMD);
  if (!a || !b) return 0;
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.floor((t1 - t2) / (1000 * 60 * 60 * 24));
}

function computeFixedDueDate(purchaseYMD, dueDay = 20, closingOffsetDays = 10) {
  const base = toLocalDateYMD(purchaseYMD) || toLocalDateYMD(new Date());
  const [y, m] = base.split('-').map(Number);
  const clampedDay = Math.min(28, Math.max(1, Number(dueDay || 20)));
  const thisMonthDue = `${y}-${String(m).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
  const thisMonthClosing = addDaysYMD(thisMonthDue, -Math.max(1, Number(closingOffsetDays || 10)));

  if (base <= thisMonthClosing) {
    return thisMonthDue;
  }
  const nextMonth = m === 12 ? 1 : m + 1;
  const nextYear = m === 12 ? y + 1 : y;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ============================================================================
// Migração Idempotente (útil tanto no servidor real quanto em DBs de teste)
// ============================================================================
function ensureCrediarioUnifiedSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      nickname TEXT,
      cpf TEXT,
      phone TEXT,
      email TEXT,
      address TEXT,
      notes TEXT,
      creditLimit REAL DEFAULT 300,
      dueDay INTEGER DEFAULT 20,
      createdAt TEXT DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS digifarma_sync_metadata (
      tabela TEXT PRIMARY KEY,
      ultima_sincronizacao TEXT,
      total_registros INTEGER DEFAULT 0,
      duracao_ms INTEGER DEFAULT 0,
      status TEXT DEFAULT 'ok',
      mensagem_erro TEXT
    );

    CREATE TABLE IF NOT EXISTS digifarma_crediario_cache (
      id TEXT PRIMARY KEY,
      cliente_id INTEGER,
      cliente_nome TEXT,
      telefone TEXT,
      valor REAL NOT NULL,
      data_compra TEXT,
      data_vencimento TEXT,
      venda_nota_id INTEGER,
      atualizado_em TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS digifarma_crediario_pagamentos_cache (
      contrec_id INTEGER PRIMARY KEY,
      cliente_id INTEGER NOT NULL,
      total_debito REAL DEFAULT 0,
      valor_pago REAL DEFAULT 0,
      tipo_pag TEXT DEFAULT 'P',
      data_pag TEXT,
      vencimento TEXT,
      dinheiro REAL DEFAULT 0,
      cartao REAL DEFAULT 0,
      cheque REAL DEFAULT 0,
      outros REAL DEFAULT 0,
      vendedor INTEGER,
      n_recibo TEXT,
      atualizado_em TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS belafarma_cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id TEXT,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      cpf TEXT,
      card_uid TEXT UNIQUE,
      card_number TEXT NOT NULL,
      credit_limit REAL NOT NULL DEFAULT 300.0,
      used_limit REAL NOT NULL DEFAULT 0.0,
      due_day INTEGER NOT NULL DEFAULT 20,
      closing_offset_days INTEGER NOT NULL DEFAULT 10,
      status TEXT NOT NULL DEFAULT 'active',
      active_fee_amount REAL NOT NULL DEFAULT 0.0,
      late_fine_percent REAL NOT NULL DEFAULT 2.00,
      late_interest_monthly_percent REAL NOT NULL DEFAULT 1.00,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS card_invoices (
      id TEXT PRIMARY KEY,
      card_id INTEGER NOT NULL,
      customer_id TEXT,
      reference_month TEXT NOT NULL,
      closing_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      purchases_total REAL NOT NULL DEFAULT 0.0,
      fee_active_invoice REAL NOT NULL DEFAULT 0.0,
      late_interest REAL NOT NULL DEFAULT 0.0,
      late_fine REAL NOT NULL DEFAULT 0.0,
      total_due REAL NOT NULL DEFAULT 0.0,
      paid_amount REAL NOT NULL DEFAULT 0.0,
      paid_at TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      boleto_id TEXT,
      boleto_url TEXT,
      boleto_barcode TEXT,
      pix_copia_cola TEXT,
      serasa_status TEXT DEFAULT 'none',
      serasa_notified_at TEXT,
      serasa_negativado_at TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS card_invoice_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id TEXT NOT NULL,
      card_id INTEGER NOT NULL,
      sale_id TEXT,
      description TEXT NOT NULL,
      amount REAL NOT NULL,
      payment_method TEXT DEFAULT 'CREDITO_PROPRIO',
      purchased_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS card_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id INTEGER NOT NULL,
      invoice_id TEXT,
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'DINHEIRO',
      paid_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      origin TEXT DEFAULT 'BALCAO_CAIXA',
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS crediario_local_purchases (
      id TEXT PRIMARY KEY,
      card_id INTEGER NOT NULL,
      sale_id TEXT,
      buyer_name TEXT DEFAULT '',
      description TEXT NOT NULL,
      items_json TEXT DEFAULT '[]',
      amount REAL NOT NULL,
      paid_amount REAL DEFAULT 0,
      status TEXT DEFAULT 'open',
      purchased_at TEXT DEFAULT (datetime('now', 'localtime')),
      due_date TEXT,
      created_by TEXT DEFAULT 'Balcão',
      notes TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS crediario_message_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id INTEGER NOT NULL,
      phone TEXT,
      template_type TEXT,
      sale_id TEXT,
      message_text TEXT NOT NULL,
      channel TEXT DEFAULT 'wa_me',
      status TEXT DEFAULT 'sent',
      error_message TEXT,
      sent_by TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS crediario_fichario_labels (
      fichario_id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
  `);

  const alterColumns = [
    'ALTER TABLE crediario_local_purchases ADD COLUMN digifarma_fichario_id TEXT',
    'ALTER TABLE digifarma_crediario_cache ADD COLUMN produto_id INTEGER',
    "ALTER TABLE digifarma_crediario_cache ADD COLUMN produto_nome TEXT DEFAULT ''",
    "ALTER TABLE digifarma_crediario_cache ADD COLUMN apresentacao TEXT DEFAULT ''",
    'ALTER TABLE digifarma_crediario_cache ADD COLUMN quantidade REAL DEFAULT 1',
    'ALTER TABLE digifarma_crediario_cache ADD COLUMN preco_unitario REAL DEFAULT 0',
    'ALTER TABLE digifarma_crediario_cache ADD COLUMN desconto REAL DEFAULT 0',
    "ALTER TABLE digifarma_crediario_cache ADD COLUMN comprador TEXT DEFAULT ''",

    'ALTER TABLE belafarma_cards ADD COLUMN digifarma_cliente_id INTEGER',
    'ALTER TABLE belafarma_cards ADD COLUMN portal_token TEXT',
    "ALTER TABLE belafarma_cards ADD COLUMN nickname TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN rg TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN birth_date TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN email TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN phone_fixed TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN address TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN address_number TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN address_complement TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN neighborhood TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN city TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN state TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN zip_code TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN address_reference TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN responsible_name TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN authorized_buyers TEXT DEFAULT '[]'",
    "ALTER TABLE belafarma_cards ADD COLUMN due_day_mode TEXT DEFAULT 'auto'",
    'ALTER TABLE belafarma_cards ADD COLUMN interest_exempt INTEGER DEFAULT 0',
    "ALTER TABLE belafarma_cards ADD COLUMN interest_exempt_reason TEXT DEFAULT ''",
    "ALTER TABLE belafarma_cards ADD COLUMN last_purchase_notified_sale_id TEXT DEFAULT ''",
    'ALTER TABLE belafarma_cards ADD COLUMN local_credit_balance REAL DEFAULT 0',

    'ALTER TABLE card_payments ADD COLUMN interest_amount REAL DEFAULT 0',
    'ALTER TABLE card_payments ADD COLUMN waived_interest REAL DEFAULT 0',
    "ALTER TABLE card_payments ADD COLUMN operator_name TEXT DEFAULT ''",
    'ALTER TABLE card_payments ADD COLUMN synced_digifarma INTEGER DEFAULT 0',
    'ALTER TABLE card_payments ADD COLUMN is_full_settlement INTEGER DEFAULT 0',
    'ALTER TABLE card_payments ADD COLUMN digifarma_contrec_id INTEGER'
  ];

  for (const sql of alterColumns) {
    try { db.exec(sql); } catch (_) {}
  }

  try { db.exec('CREATE INDEX IF NOT EXISTS idx_df_pag_cli ON digifarma_crediario_pagamentos_cache(cliente_id, data_pag)'); } catch (_) {}
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_bf_cards_portal_token ON belafarma_cards(portal_token)'); } catch (_) {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_bf_cards_df_cli ON belafarma_cards(digifarma_cliente_id)'); } catch (_) {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_cred_local_card ON crediario_local_purchases(card_id, status)'); } catch (_) {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_cred_msg_card ON crediario_message_log(card_id, created_at DESC)'); } catch (_) {}
}

// ============================================================================
// Configuração Global de Regras, Juros, PIX e Automação
// ============================================================================
function getCrediarioConfig(db) {
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(CONFIG_KEY);
    if (row && row.value) {
      const parsed = JSON.parse(row.value);
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
        templates: {
          ...DEFAULT_TEMPLATES,
          ...(parsed.templates || {})
        }
      };
    }
  } catch (_) {}
  return {
    ...DEFAULT_CONFIG,
    templates: { ...DEFAULT_TEMPLATES }
  };
}

function saveCrediarioConfig(db, partialConfig) {
  const current = getCrediarioConfig(db);
  const next = {
    ...current,
    interestEnabled:
      partialConfig.interestEnabled !== undefined
        ? Boolean(partialConfig.interestEnabled)
        : current.interestEnabled,
    lateFinePercent:
      partialConfig.lateFinePercent !== undefined
        ? Math.max(0, Number(partialConfig.lateFinePercent) || 0)
        : current.lateFinePercent,
    lateInterestMonthlyPercent:
      partialConfig.lateInterestMonthlyPercent !== undefined
        ? Math.max(0, Number(partialConfig.lateInterestMonthlyPercent) || 0)
        : current.lateInterestMonthlyPercent,
    graceDays:
      partialConfig.graceDays !== undefined
        ? Math.max(0, parseInt(partialConfig.graceDays, 10) || 0)
        : current.graceDays,
    autoBlockDays:
      partialConfig.autoBlockDays !== undefined
        ? Math.max(0, parseInt(partialConfig.autoBlockDays, 10) || 0)
        : current.autoBlockDays,
    pixKey:
      partialConfig.pixKey !== undefined ? String(partialConfig.pixKey).trim() : current.pixKey,
    pixMerchantName:
      partialConfig.pixMerchantName !== undefined
        ? String(partialConfig.pixMerchantName).trim() || 'BELAFARMA SUL'
        : current.pixMerchantName,
    pixMerchantCity:
      partialConfig.pixMerchantCity !== undefined
        ? String(partialConfig.pixMerchantCity).trim() || 'JUIZ DE FORA'
        : current.pixMerchantCity,
    storeWhatsapp:
      partialConfig.storeWhatsapp !== undefined
        ? String(partialConfig.storeWhatsapp).trim()
        : current.storeWhatsapp,
    publicBaseUrl:
      partialConfig.publicBaseUrl !== undefined
        ? String(partialConfig.publicBaseUrl).trim().replace(/\/+$/, '') || DEFAULT_CONFIG.publicBaseUrl
        : current.publicBaseUrl,
    autoNotifyNewPurchase:
      partialConfig.autoNotifyNewPurchase !== undefined
        ? Boolean(partialConfig.autoNotifyNewPurchase)
        : current.autoNotifyNewPurchase,
    autoNotifyDueDay:
      partialConfig.autoNotifyDueDay !== undefined
        ? Boolean(partialConfig.autoNotifyDueDay)
        : current.autoNotifyDueDay,
    autoNotifyOverdue:
      partialConfig.autoNotifyOverdue !== undefined
        ? Boolean(partialConfig.autoNotifyOverdue)
        : current.autoNotifyOverdue,
    templates: {
      ...current.templates,
      ...(partialConfig.templates || {})
    }
  };

  db.prepare(`
    INSERT INTO system_settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(CONFIG_KEY, JSON.stringify(next));

  return next;
}

function generatePortalToken() {
  return crypto.randomBytes(12).toString('hex');
}

function generateCardNumber() {
  const rand4 = () => String(Math.floor(1000 + Math.random() * 9000));
  return `5489 ${rand4()} ${rand4()} ${rand4()}`;
}

function ensurePortalTokens(db) {
  const missing = db.prepare("SELECT id FROM belafarma_cards WHERE portal_token IS NULL OR portal_token = ''").all();
  if (missing.length === 0) return 0;
  const stmt = db.prepare('UPDATE belafarma_cards SET portal_token = ? WHERE id = ?');
  db.transaction(() => {
    for (const row of missing) {
      stmt.run(generatePortalToken(), row.id);
    }
  })();
  return missing.length;
}

function parseAuthorizedBuyers(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}

// ============================================================================
// Motor Financeiro: Vencimentos, Atraso, Multa, Juros Pro-Rata e Isenção
// ============================================================================
function calculateAccountFinancials(card, digifarmaItems = [], localPurchases = [], config = DEFAULT_CONFIG, nowDate = new Date()) {
  const todayYMD = toLocalDateYMD(nowDate);
  const graceDays = Math.max(0, Number(config.graceDays ?? 5));
  const fineRate = Math.max(0, Number(config.lateFinePercent ?? 2.0)) / 100;
  const monthlyRate = Math.max(0, Number(config.lateInterestMonthlyPercent ?? 1.0)) / 100;
  const isFixedDue = card.due_day_mode === 'fixed' && Number(card.due_day) >= 1 && Number(card.due_day) <= 28;
  const localCreditBalance = Math.max(0, Number(card.local_credit_balance || 0));

  // Normalizar todos os lançamentos em aberto
  const rawItems = [];

  for (const it of digifarmaItems) {
    const qty = Number(it.quantidade || 1);
    const unit = Number(it.preco_unitario || 0);
    const storedLineTotal = Number(it.valor || 0);
    const amount = round2(storedLineTotal > 0 ? storedLineTotal : qty * unit);
    if (amount <= 0) continue;

    const rawPurchaseYMD = toLocalDateYMD(it.data_compra);
    const purchaseYMD = rawPurchaseYMD || todayYMD;
    const dueDateYMD = isFixedDue
      ? computeFixedDueDate(purchaseYMD, card.due_day, card.closing_offset_days || 10)
      : (toLocalDateYMD(it.data_vencimento) || addDaysYMD(purchaseYMD, 30));

    rawItems.push({
      id: `df_${it.id}`,
      rawId: String(it.id),
      source: 'DIGIFARMA',
      saleId: it.venda_nota_id ? String(it.venda_nota_id) : '',
      buyerName: String(it.comprador || '').trim(),
      productName: String(it.produto_nome || '').trim() || `Item #${it.produto_id || it.id}`,
      presentation: String(it.apresentacao || '').trim(),
      quantity: qty,
      unitPrice: round2(unit > 0 ? unit : amount / (qty || 1)),
      originalAmount: amount,
      remainingAmount: amount,
      purchaseDate: purchaseYMD,
      dueDate: dueDateYMD
    });
  }

  for (const lp of localPurchases) {
    if (lp.status === 'paid') continue;
    const rem = round2(Number(lp.amount || 0) - Number(lp.paid_amount || 0));
    if (rem <= 0.009) continue;

    const rawPurchaseYMD = toLocalDateYMD(lp.purchased_at);
    const purchaseYMD = rawPurchaseYMD || todayYMD;
    const dueDateYMD = isFixedDue
      ? computeFixedDueDate(purchaseYMD, card.due_day, card.closing_offset_days || 10)
      : (toLocalDateYMD(lp.due_date) || addDaysYMD(purchaseYMD, 30));

    let parsedItems = [];
    try {
      const p = JSON.parse(lp.items_json || '[]');
      if (Array.isArray(p)) parsedItems = p;
    } catch (_) {}

    rawItems.push({
      id: `local_${lp.id}`,
      rawId: String(lp.id),
      source: 'BELINHA',
      saleId: lp.sale_id ? String(lp.sale_id) : String(lp.id),
      buyerName: String(lp.buyer_name || '').trim(),
      productName: String(lp.description || 'Compra no Balcão').trim(),
      presentation: '',
      quantity: 1,
      unitPrice: rem,
      originalAmount: Number(lp.amount || rem),
      remainingAmount: rem,
      purchaseDate: purchaseYMD,
      dueDate: dueDateYMD,
      subItems: parsedItems
    });
  }

  // Ordenar mais antigos primeiro para aplicar eventual abatimento local (FIFO)
  rawItems.sort((a, b) => a.purchaseDate.localeCompare(b.purchaseDate));

  let creditToApply = localCreditBalance;
  const openItems = [];

  for (const item of rawItems) {
    let rem = item.remainingAmount;
    if (creditToApply > 0) {
      const absorbed = Math.min(rem, creditToApply);
      rem = round2(rem - absorbed);
      creditToApply = round2(creditToApply - absorbed);
    }
    if (rem <= 0.009) continue;

    const daysLate = Math.max(0, diffCalendarDays(todayYMD, item.dueDate));
    const isOverdue = daysLate > 0;
    let simFine = 0;
    let simInterest = 0;

    if (daysLate > graceDays) {
      simFine = round2(rem * fineRate);
      simInterest = round2(rem * (monthlyRate / 30) * daysLate);
    }

    openItems.push({
      ...item,
      remainingAmount: rem,
      daysLate,
      isOverdue,
      simulatedFine: simFine,
      simulatedInterest: simInterest
    });
  }

  const principalBalance = round2(openItems.reduce((acc, it) => acc + it.remainingAmount, 0));
  const overduePrincipal = round2(
    openItems.filter(it => it.isOverdue).reduce((acc, it) => acc + it.remainingAmount, 0)
  );
  const simulatedFine = round2(openItems.reduce((acc, it) => acc + it.simulatedFine, 0));
  const simulatedInterest = round2(openItems.reduce((acc, it) => acc + it.simulatedInterest, 0));

  const chargesActive = Boolean(config.interestEnabled) && !Number(card.interest_exempt);
  const lateFine = chargesActive ? simulatedFine : 0;
  const lateInterest = chargesActive ? simulatedInterest : 0;
  const totalBalance = round2(principalBalance + lateFine + lateInterest);

  const overdueItems = openItems.filter(it => it.isOverdue);
  const maxDaysLate = openItems.reduce((m, it) => Math.max(m, it.daysLate), 0);

  // Próximo vencimento (ou vencimento mais antigo em aberto)
  const sortedDueDates = openItems
    .map(it => it.dueDate)
    .filter(Boolean)
    .sort();
  const nextDueDate = sortedDueDates[0] || '';

  const creditLimit = Number(card.credit_limit || 0);
  const availableCredit = Math.max(0, round2(creditLimit - principalBalance));

  const isManuallyBlocked = card.status === 'blocked' || card.status === 'blocked_late';
  const isAutoBlocked =
    Number(config.autoBlockDays || 0) > 0 && maxDaysLate >= Number(config.autoBlockDays);
  const isBlocked = isManuallyBlocked || isAutoBlocked;

  let accountStatus = 'em_dia';
  if (isBlocked) accountStatus = 'bloqueado';
  else if (principalBalance <= 0) accountStatus = 'zerado';
  else if (overdueItems.length > 0) accountStatus = 'vencido';

  return {
    principalBalance,
    overduePrincipal,
    lateFine,
    lateInterest,
    totalCharges: round2(lateFine + lateInterest),
    simulatedFine,
    simulatedInterest,
    simulatedCharges: round2(simulatedFine + simulatedInterest),
    chargesApplied: chargesActive,
    interestExempt: Boolean(Number(card.interest_exempt)),
    totalBalance,
    maxDaysLate,
    overdueCount: overdueItems.length,
    openItemsCount: openItems.length,
    nextDueDate,
    creditLimit,
    availableCredit,
    isBlocked,
    accountStatus,
    localCreditApplied: round2(localCreditBalance - creditToApply),
    openItems
  };
}

// ============================================================================
// Construção dos Extratos (Simples p/ Idosos vs Completo p/ Auditoria)
// ============================================================================
function groupItemsBySale(openItems) {
  const groupsMap = new Map();
  for (const item of openItems) {
    const key = `${item.purchaseDate}__${item.saleId || item.id}__${(item.buyerName || '').toUpperCase()}`;
    if (!groupsMap.has(key)) {
      groupsMap.set(key, {
        key,
        date: item.purchaseDate,
        saleId: item.saleId || '',
        buyerName: item.buyerName || '',
        dueDate: item.dueDate,
        daysLate: item.daysLate,
        subtotal: 0,
        items: []
      });
    }
    const grp = groupsMap.get(key);
    grp.subtotal = round2(grp.subtotal + item.remainingAmount);
    if (item.daysLate > grp.daysLate) grp.daysLate = item.daysLate;

    if (Array.isArray(item.subItems) && item.subItems.length > 0) {
      const useRemainingAsTotal = item.subItems.length === 1;
      for (const si of item.subItems) {
        const qty = Number(si.quantity || 1);
        const totalP = useRemainingAsTotal ? item.remainingAmount : round2(Number(si.amount || item.remainingAmount));
        const unitP = Number(si.unitPrice || (qty > 0 ? round2(totalP / qty) : totalP));
        grp.items.push({
          id: `${item.id}_${grp.items.length}`,
          productName: si.description || si.productName || item.productName,
          quantity: qty,
          unitPrice: unitP,
          totalPrice: totalP
        });
      }
    } else {
      grp.items.push({
        id: item.id,
        productName: item.productName,
        presentation: item.presentation,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        totalPrice: item.remainingAmount
      });
    }
  }

  const groups = Array.from(groupsMap.values());
  groups.sort((a, b) => a.date.localeCompare(b.date) || String(a.saleId).localeCompare(String(b.saleId)));
  return groups;
}

function mapPaymentMethodToDigifarmaRecebimento(paymentMethod = 'DINHEIRO', amount = 0) {
  const val = Math.max(0, round2(amount));
  const m = String(paymentMethod || 'DINHEIRO')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (m.includes('PIX')) {
    // PIX Direto na Conta (Issue #45): mesmo TIPO_PAGAMENTO_ID do Pix,
    // diferenciado pela BANDEIRA 'PIX DIRETO' no Digifarma.
    const isPixDireto = m.includes('DIRETO');
    return {
      tipoPagamentoId: 8,
      bandeira: isPixDireto ? 'PIX DIRETO' : '',
      admCartaoId: null,
      dinheiro: 0,
      cartao: 0,
      cheque: 0,
      chequePre: 0,
      outros: 0,
      caixaTotalDelta: 0,
      caixaDinheiroDelta: 0,
      caixaCartaoDelta: 0,
      caixaChequeDelta: 0,
      caixaOutrosDelta: 0,
      displayLabel: isPixDireto ? 'PIX Direto na Conta' : 'PIX'
    };
  }
  if (m.includes('DEBITO')) {
    return {
      tipoPagamentoId: 4,
      bandeira: 'DEBITO',
      admCartaoId: null,
      dinheiro: 0,
      cartao: val,
      cheque: 0,
      chequePre: 0,
      outros: 0,
      caixaTotalDelta: val,
      caixaDinheiroDelta: 0,
      caixaCartaoDelta: val,
      caixaChequeDelta: 0,
      caixaOutrosDelta: 0,
      displayLabel: 'Cartão Débito'
    };
  }
  if (m.includes('CREDITO') || m.includes('CARTAO')) {
    return {
      tipoPagamentoId: 4,
      bandeira: 'CREDITO',
      admCartaoId: null,
      dinheiro: 0,
      cartao: val,
      cheque: 0,
      chequePre: 0,
      outros: 0,
      caixaTotalDelta: val,
      caixaDinheiroDelta: 0,
      caixaCartaoDelta: val,
      caixaChequeDelta: 0,
      caixaOutrosDelta: 0,
      displayLabel: 'Cartão Crédito'
    };
  }
  if (m.includes('CHEQUE')) {
    return {
      tipoPagamentoId: 2,
      bandeira: '',
      admCartaoId: null,
      dinheiro: 0,
      cartao: 0,
      cheque: val,
      chequePre: 0,
      outros: 0,
      caixaTotalDelta: val,
      caixaDinheiroDelta: 0,
      caixaCartaoDelta: 0,
      caixaChequeDelta: val,
      caixaOutrosDelta: 0,
      displayLabel: 'Cheque'
    };
  }
  if (m.includes('OUTRO')) {
    return {
      tipoPagamentoId: 9,
      bandeira: '',
      admCartaoId: null,
      dinheiro: 0,
      cartao: 0,
      cheque: 0,
      chequePre: 0,
      outros: val,
      caixaTotalDelta: val,
      caixaDinheiroDelta: 0,
      caixaCartaoDelta: 0,
      caixaChequeDelta: 0,
      caixaOutrosDelta: val,
      displayLabel: 'Outros'
    };
  }
  return {
    tipoPagamentoId: 1,
    bandeira: '',
    admCartaoId: null,
    dinheiro: val,
    cartao: 0,
    cheque: 0,
    chequePre: 0,
    outros: 0,
    caixaTotalDelta: val,
    caixaDinheiroDelta: val,
    caixaCartaoDelta: 0,
    caixaChequeDelta: 0,
    caixaOutrosDelta: 0,
    displayLabel: 'Dinheiro'
  };
}

function resolveDigifarmaPaymentMethodLabel(p = {}, linkedLocal = null) {
  if (linkedLocal && linkedLocal.payment_method) {
    return mapPaymentMethodToDigifarmaRecebimento(linkedLocal.payment_method, linkedLocal.amount).displayLabel;
  }
  if (Number(p.cartao || 0) > 0 && Number(p.dinheiro || 0) <= 0) return 'Cartão';
  if (Number(p.cheque || 0) > 0) return 'Cheque';
  if (Number(p.dinheiro || 0) <= 0 && Number(p.cartao || 0) <= 0) return 'Baixa Caixa / PIX';
  return 'Dinheiro';
}

function normalizePaymentEvents(digifarmaPayments = [], localPayments = []) {
  const events = [];
  const dfByContrecId = new Map();
  for (const p of digifarmaPayments) {
    if (p.contrec_id) dfByContrecId.set(Number(p.contrec_id), p);
  }
  const localByContrecId = new Map();
  for (const lp of localPayments) {
    if (lp.digifarma_contrec_id) {
      localByContrecId.set(Number(lp.digifarma_contrec_id), lp);
    }
  }

  for (const p of digifarmaPayments) {
    const val = round2(p.valor_pago || 0);
    const totalDeb = round2(p.total_debito || 0);
    if (val <= 0) continue;

    const linkedLp = localByContrecId.get(Number(p.contrec_id)) || null;
    const dateYMD = toLocalDateYMD(p.data_pag);
    const isZeroed =
      String(p.tipo_pag || '').toUpperCase() === 'T' ||
      (totalDeb > 0 && Math.abs(totalDeb - val) <= 0.05);

    const method = resolveDigifarmaPaymentMethodLabel(p, linkedLp);

    events.push({
      id: `df_pag_${p.contrec_id}`,
      source: 'DIGIFARMA',
      date: dateYMD,
      rawTimestamp: String(p.data_pag || dateYMD),
      amountPaid: val,
      debtBefore: totalDeb,
      remainingAfter: Math.max(0, round2(totalDeb - val)),
      isFullSettlement: isZeroed,
      method,
      notes: linkedLp?.notes || '',
      receiptNumber: p.n_recibo || String(p.contrec_id)
    });
  }

  for (const lp of localPayments) {
    let val = round2(lp.amount || 0);
    if (val <= 0) continue;

    if (lp.digifarma_contrec_id && dfByContrecId.has(Number(lp.digifarma_contrec_id))) {
      const dfPaid = round2(dfByContrecId.get(Number(lp.digifarma_contrec_id)).valor_pago || 0);
      const localOnlyVal = round2(val - dfPaid);
      if (localOnlyVal <= 0.05) {
        continue;
      }
      val = localOnlyVal;
    }

    const dateYMD = toLocalDateYMD(lp.paid_at || lp.created_at);
    const isZeroed =
      Boolean(Number(lp.is_full_settlement)) ||
      String(lp.notes || '').toLowerCase().includes('quitação total');

    events.push({
      id: `loc_pag_${lp.id}`,
      source: 'BELINHA',
      date: dateYMD,
      rawTimestamp: String(lp.paid_at || lp.created_at || dateYMD),
      amountPaid: val,
      debtBefore: 0,
      remainingAfter: 0,
      isFullSettlement: isZeroed,
      method: lp.payment_method || 'BALCÃO',
      notes: lp.notes || '',
      receiptNumber: `BEL-${lp.id}`
    });
  }

  events.sort((a, b) => {
    const c = b.date.localeCompare(a.date);
    if (c !== 0) return c;
    return String(b.rawTimestamp).localeCompare(String(a.rawTimestamp));
  });

  return events;
}

function buildSimpleStatement(financials, paymentEvents) {
  const zeroedPayment = paymentEvents.find(p => p.isFullSettlement);
  let milestone = null;
  let paymentsAfterMilestone = [];

  if (financials.principalBalance <= 0 && paymentEvents.length > 0) {
    const latest = zeroedPayment || paymentEvents[0];
    milestone = {
      type: 'zeroed',
      date: latest.date,
      amountPaid: latest.amountPaid,
      remainingAfter: 0,
      label: `Conta totalmente zerada em ${formatDateBR(latest.date)}`,
      sublabel: `Último pagamento de ${formatCurrency(latest.amountPaid)} quitou todo o saldo.`
    };
  } else if (zeroedPayment) {
    milestone = {
      type: 'zeroed',
      date: zeroedPayment.date,
      amountPaid: zeroedPayment.amountPaid,
      remainingAfter: 0,
      label: `Conta estava totalmente zerada em ${formatDateBR(zeroedPayment.date)}`,
      sublabel: `Pagamento de ${formatCurrency(zeroedPayment.amountPaid)} (${zeroedPayment.method}) quitou todo o saldo anterior.`
    };
    paymentsAfterMilestone = paymentEvents.filter(
      p => p.id !== zeroedPayment.id && p.date >= zeroedPayment.date && String(p.rawTimestamp) > String(zeroedPayment.rawTimestamp)
    );
  } else if (paymentEvents.length > 0) {
    const latest = paymentEvents[0];
    const hasRemainingInfo = latest.debtBefore > 0;
    milestone = {
      type: 'last_payment',
      date: latest.date,
      amountPaid: latest.amountPaid,
      remainingAfter: latest.remainingAfter,
      label: `Último pagamento em ${formatDateBR(latest.date)}`,
      sublabel: hasRemainingInfo
        ? `Pago ${formatCurrency(latest.amountPaid)} (${latest.method}) — restavam ${formatCurrency(latest.remainingAfter)} na data.`
        : `Pago ${formatCurrency(latest.amountPaid)} (${latest.method}).`
    };
  } else {
    const earliest = financials.openItems[0]?.purchaseDate || '';
    milestone = {
      type: 'opening',
      date: earliest,
      amountPaid: 0,
      remainingAfter: 0,
      label: 'Compras em aberto na sua conta',
      sublabel: 'Acompanhe abaixo os itens em aberto para pagamento.'
    };
  }

  const purchaseGroups = groupItemsBySale(financials.openItems);

  return {
    milestone,
    purchaseGroups,
    paymentsAfterMilestone,
    localCreditApplied: financials.localCreditApplied,
    principalBalance: financials.principalBalance,
    lateFine: financials.lateFine,
    lateInterest: financials.lateInterest,
    totalCharges: financials.totalCharges,
    totalBalance: financials.totalBalance,
    nextDueDate: financials.nextDueDate
  };
}

function buildCompleteStatement(financials, paymentEvents, purchaseGroups) {
  const entries = [];

  for (const p of paymentEvents) {
    entries.push({
      id: p.id,
      date: p.date,
      sortKey: `${p.date}T1_${p.rawTimestamp}`,
      type: 'CREDITO',
      source: p.source,
      title: p.isFullSettlement
        ? `PAGAMENTO RECEBIDO — QUITAÇÃO TOTAL (${p.method})`
        : `PAGAMENTO RECEBIDO (${p.method})`,
      subtitle: p.debtBefore > 0
        ? `Recibo #${p.receiptNumber} • Saldo na época: ${formatCurrency(p.debtBefore)} -> ${formatCurrency(p.remainingAfter)}`
        : p.notes || `Recibo #${p.receiptNumber}`,
      amount: p.amountPaid,
      runningBalance: p.debtBefore > 0 ? p.remainingAfter : null,
      items: []
    });
  }

  for (const grp of purchaseGroups) {
    const buyerTag = grp.buyerName ? ` — Retirado por: ${grp.buyerName}` : '';
    const cupomTag = grp.saleId ? `Cupom #${grp.saleId}` : 'Lançamento no Balcão';
    entries.push({
      id: `deb_${grp.key}`,
      date: grp.date,
      sortKey: `${grp.date}T2_${grp.saleId}`,
      type: 'DEBITO',
      source: 'COMPRA',
      title: `COMPRA ${cupomTag}${buyerTag}`,
      subtitle: `Vencimento: ${formatDateBR(grp.dueDate)}${grp.daysLate > 0 ? ` (${grp.daysLate}d atraso)` : ''}`,
      amount: grp.subtotal,
      runningBalance: null,
      items: grp.items
    });
  }

  if (financials.totalCharges > 0) {
    entries.push({
      id: 'encargos_atuais',
      date: toLocalDateYMD(new Date()),
      sortKey: `${toLocalDateYMD(new Date())}T9_ENCARGO`,
      type: 'ENCARGO',
      source: 'JUROS',
      title: 'MULTA E JUROS POR ATRASO',
      subtitle: `Multa (${formatCurrency(financials.lateFine)}) + Juros pro-rata (${formatCurrency(financials.lateInterest)})`,
      amount: financials.totalCharges,
      runningBalance: financials.totalBalance,
      items: []
    });
  }

  // Ordenar cronologicamente crescente (como extrato bancário) e preencher saldo corrente na parte aberta
  entries.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  let openRunning = 0;
  for (const e of entries) {
    if (e.type === 'DEBITO') {
      openRunning = round2(openRunning + e.amount);
      e.runningBalance = openRunning;
    } else if (e.type === 'ENCARGO') {
      e.runningBalance = financials.totalBalance;
    }
  }

  const today = new Date();
  const y90 = addDaysYMD(toLocalDateYMD(today), -90);
  const totalPaid90d = round2(
    paymentEvents.filter(p => p.date >= y90).reduce((acc, p) => acc + p.amountPaid, 0)
  );

  return {
    entries,
    summary: {
      totalPaid90d,
      openPrincipal: financials.principalBalance,
      totalCharges: financials.totalCharges,
      totalDue: financials.totalBalance
    }
  };
}

// ============================================================================
// Sincronização Híbrida com Digifarma (CLIENTES, FICHARIO+PRODUTOS, CONTAS_RECEBIDAS)
// ============================================================================
async function syncAllFromDigifarma(db, { notifyNewPurchases = false, queryDigifarmaFn = queryDigifarma } = {}) {
  if (isSyncingDigifarma) {
    return { success: false, busy: true, message: 'Sincronização com Digifarma já está em andamento.' };
  }

  isSyncingDigifarma = true;
  const start = Date.now();
  ensureCrediarioUnifiedSchema(db);
  ensurePortalTokens(db);

  try {
    const previouslyOpenSaleIds = new Set(
      db.prepare('SELECT DISTINCT venda_nota_id FROM digifarma_crediario_cache WHERE venda_nota_id IS NOT NULL')
        .all()
        .map(r => String(r.venda_nota_id))
    );

    const recentCutoffYMD = getRecentPurchaseCutoffYMD(new Date(), CREDIARIO_ACTIVE_PURCHASE_MONTHS);
    const localRecentDfIds = db.prepare(`
      SELECT DISTINCT c.digifarma_cliente_id
      FROM belafarma_cards c
      INNER JOIN crediario_local_purchases lp ON lp.card_id = c.id
      WHERE c.digifarma_cliente_id IS NOT NULL
        AND substr(lp.purchased_at, 1, 10) >= ?
    `).all(recentCutoffYMD).map(r => Number(r.digifarma_cliente_id)).filter(n => Number.isInteger(n) && n > 0);

    const extraLocalSql = localRecentDfIds.length > 0 ? ` OR CLIENTE_ID IN (${localRecentDfIds.join(',')})` : '';
    const extraLocalFicharioSql = localRecentDfIds.length > 0 ? ` OR f.CLIENTE_ID IN (${localRecentDfIds.join(',')})` : '';
    const eligibleSubquery = `SELECT DISTINCT CLIENTE_ID FROM FICHARIO WHERE CAST(FICHARIO_DATACOMPRA AS DATE) >= DATE '${recentCutoffYMD}'`;

    // 1. Buscar TODAS as compras em aberto no FICHARIO dos clientes que compraram nos últimos 2 meses
    const ficharioRows = await queryDigifarmaFn(`
      SELECT
        f.FICHARIO_ID,
        f.CLIENTE_ID,
        f.VENDA_NOTA_ID,
        f.PRODUTO_ID,
        f.FICHARIO_QUANTIDADE,
        f.FICHARIO_VALOR,
        f.FICHARIO_DESCONTO,
        f.FICHARIO_FRETE,
        f.FICHARIO_DATACOMPRA,
        f.FICHARIO_VENCIMENTO,
        f.FICHARIO_COMPRADOR,
        p.PRODUTO,
        p.APRESENTACAO,
        cli.CLIENTE,
        cli.CLI_CELULAR,
        cli.CLI_TELEFONE
      FROM FICHARIO f
      LEFT JOIN PRODUTOS p ON f.PRODUTO_ID = p.PRODUTO_ID
      LEFT JOIN CLIENTES cli ON f.CLIENTE_ID = cli.CLIENTE_ID
      WHERE f.CLIENTE_ID IN (${eligibleSubquery})${extraLocalFicharioSql}
      ORDER BY f.FICHARIO_VENCIMENTO ASC, f.FICHARIO_ID ASC
    `, [], 25000);

    // 2. Buscar TODO o histórico de CONTAS_RECEBIDAS dos clientes elegíveis + pagamentos recentes (inclui recém-quitados)
    const pagamentosRows = await queryDigifarmaFn(`
      SELECT
        CONTREC_ID,
        CLIENTE_ID,
        CONTREC_TOTALDEBITO,
        CONTREC_VALORPAG,
        CONTREC_TIPOPAG,
        CONTREC_DATAPAG,
        CONTREC_VENCIMENTO,
        DINHEIRO,
        CARTAO,
        CHEQUE,
        OUTROS,
        CONTREC_VENDEDOR,
        CONTREC_NRECIBO
      FROM CONTAS_RECEBIDAS
      WHERE CLIENTE_ID IN (${eligibleSubquery})${extraLocalSql} OR CAST(CONTREC_DATAPAG AS DATE) >= DATE '${recentCutoffYMD}'
      ORDER BY CONTREC_DATAPAG DESC
    `, [], 25000);

    // 3. Buscar dados cadastrais completos desses clientes com compra nos últimos 2 meses
    const clientIdsSet = new Set();
    for (const r of ficharioRows) {
      if (r.CLIENTE_ID) {
        clientIdsSet.add(Number(r.CLIENTE_ID));
      }
    }
    for (const p of pagamentosRows) {
      if (p.CLIENTE_ID) {
        clientIdsSet.add(Number(p.CLIENTE_ID));
      }
    }

    const clientesRows = await queryDigifarmaFn(`
      SELECT
        CLIENTE_ID, CLIENTE, CLI_CPF, CLI_RG, CLI_NASCIMENTO,
        CLI_TELEFONE, CLI_CELULAR, CLI_EMAIL,
        CLI_ENDERECO, CLI_NUMERO, CLI_COMPLEMENTO, CLI_BAIRRO,
        CLI_CIDADE, CLI_UF, CLI_CEP, CLI_REFERENCIA,
        RESPONSAVEL, CLI_LIMITE, CLI_DIA_PAGAMENTO, CLI_OBSERVACAO, CLI_BLOQUEADO
      FROM CLIENTES
      WHERE CLIENTE_ID IN (${eligibleSubquery})${extraLocalSql}
    `, [], 25000);

    // Transação atômica local (só executa depois de todas as leituras do Firebird terem sucesso)
    const todayYMD = toLocalDateYMD(new Date());
    const newlyDetectedSales = [];
    let insertedItemsCount = 0;
    let insertedPaymentsCount = 0;

    db.transaction(() => {
      // A) Atualizar digifarma_crediario_cache com itens + nomes de produtos
      db.prepare('DELETE FROM digifarma_crediario_cache').run();
      const insertItemStmt = db.prepare(`
        INSERT INTO digifarma_crediario_cache (
          id, cliente_id, cliente_nome, telefone, valor, data_compra, data_vencimento,
          venda_nota_id, produto_id, produto_nome, apresentacao, quantidade, preco_unitario,
          desconto, comprador, atualizado_em
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
      `);

      const buyersByClienteId = new Map();
      const openSumByClienteId = new Map();
      const labelByFicharioId = new Map();
      try {
        const lRows = db.prepare('SELECT fichario_id, description FROM crediario_fichario_labels').all();
        for (const lr of lRows) {
          if (lr.fichario_id && lr.description) {
            labelByFicharioId.set(String(lr.fichario_id), String(lr.description).trim());
          }
        }
      } catch (_) {}

      for (const row of ficharioRows) {
        const purchaseYMD = toLocalDateYMD(row.FICHARIO_DATACOMPRA);

        const cliId = row.CLIENTE_ID ? Number(row.CLIENTE_ID) : null;
        const qty = Number(row.FICHARIO_QUANTIDADE || 1);
        const unitPrice = Number(row.FICHARIO_VALOR || 0);
        const discount = Number(row.FICHARIO_DESCONTO || 0);
        const freight = Number(row.FICHARIO_FRETE || 0);
        const lineTotal = Math.max(0, round2((qty * unitPrice) - discount + freight));

        const buyer = String(row.FICHARIO_COMPRADOR || '').trim().toUpperCase();
        const phone = sanitizeDigits(row.CLI_CELULAR) || sanitizeDigits(row.CLI_TELEFONE) || '';
        const dueYMD = toLocalDateYMD(row.FICHARIO_VENCIMENTO) || (purchaseYMD ? addDaysYMD(purchaseYMD, 30) : '');
        const labelRow = !row.PRODUTO ? labelByFicharioId.get(String(row.FICHARIO_ID)) : null;
        const prodName = String(row.PRODUTO || '').trim() || labelRow || (row.PRODUTO_ID ? `Produto #${row.PRODUTO_ID}` : (buyer || 'ANOTACAO CREDIARIO'));
        const pres = String(row.APRESENTACAO || '').trim();
        const saleIdStr = row.VENDA_NOTA_ID ? String(row.VENDA_NOTA_ID) : '';

        insertItemStmt.run(
          String(row.FICHARIO_ID),
          cliId,
          String(row.CLIENTE || 'Desconhecido').trim(),
          phone,
          lineTotal,
          purchaseYMD || (row.FICHARIO_DATACOMPRA ? String(row.FICHARIO_DATACOMPRA) : null),
          dueYMD || (row.FICHARIO_VENCIMENTO ? String(row.FICHARIO_VENCIMENTO) : null),
          row.VENDA_NOTA_ID || null,
          row.PRODUTO_ID || null,
          prodName,
          pres,
          qty,
          round2(unitPrice),
          round2(discount),
          buyer
        );
        insertedItemsCount++;

        if (cliId) {
          openSumByClienteId.set(cliId, round2((openSumByClienteId.get(cliId) || 0) + lineTotal));
          if (buyer) {
            if (!buyersByClienteId.has(cliId)) buyersByClienteId.set(cliId, new Set());
            buyersByClienteId.get(cliId).add(buyer);
          }
        }

        if (notifyNewPurchases && saleIdStr && purchaseYMD === todayYMD && !previouslyOpenSaleIds.has(saleIdStr)) {
          newlyDetectedSales.push({
            clienteId: cliId,
            saleId: saleIdStr,
            buyerName: buyer,
            productName: prodName,
            amount: lineTotal
          });
        }
      }

      // B) Atualizar digifarma_crediario_pagamentos_cache
      db.prepare('DELETE FROM digifarma_crediario_pagamentos_cache').run();
      const insertPagStmt = db.prepare(`
        INSERT INTO digifarma_crediario_pagamentos_cache (
          contrec_id, cliente_id, total_debito, valor_pago, tipo_pag, data_pag,
          vencimento, dinheiro, cartao, cheque, outros, vendedor, n_recibo, atualizado_em
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
      `);

      for (const p of pagamentosRows) {
        if (!p.CLIENTE_ID) continue;
        const payYMD = toLocalDateYMD(p.CONTREC_DATAPAG);
        insertPagStmt.run(
          Number(p.CONTREC_ID),
          Number(p.CLIENTE_ID),
          round2(p.CONTREC_TOTALDEBITO || 0),
          round2(p.CONTREC_VALORPAG || 0),
          String(p.CONTREC_TIPOPAG || 'P').trim().toUpperCase(),
          payYMD || String(p.CONTREC_DATAPAG || ''),
          toLocalDateYMD(p.CONTREC_VENCIMENTO) || null,
          round2(p.DINHEIRO || 0),
          round2(p.CARTAO || 0),
          round2(p.CHEQUE || 0),
          round2(p.OUTROS || 0),
          p.CONTREC_VENDEDOR || null,
          p.CONTREC_NRECIBO ? String(p.CONTREC_NRECIBO).trim() : null
        );
        insertedPaymentsCount++;
      }

      // C) Merge inteligente em customers e belafarma_cards
      for (const dc of clientesRows) {
        const dfId = Number(dc.CLIENTE_ID);
        const hasOpenDebt = openSumByClienteId.has(dfId);
        // Só manter no Crediário quem tem débito aberto, limite cadastrado, histórico recente ou já existe em belafarma_cards
        const cleanName = String(dc.CLIENTE || '').trim().toUpperCase();
        if (!cleanName) continue;

        const cleanCpf = sanitizeDigits(dc.CLI_CPF);
        const cleanCel = sanitizeDigits(dc.CLI_CELULAR);
        const cleanTel = sanitizeDigits(dc.CLI_TELEFONE);
        const primaryPhone = cleanCel || cleanTel || '';
        const birthYMD = toLocalDateYMD(dc.CLI_NASCIMENTO);
        const street = String(dc.CLI_ENDERECO || '').trim();
        const fullAddr = [street, dc.CLI_NUMERO, dc.CLI_BAIRRO].filter(Boolean).join(', ');
        const dfLimit = Number(dc.CLI_LIMITE || 0) > 0 ? Number(dc.CLI_LIMITE) : 300;
        const dfDueDay = Number(dc.CLI_DIA_PAGAMENTO) >= 1 && Number(dc.CLI_DIA_PAGAMENTO) <= 28
          ? Number(dc.CLI_DIA_PAGAMENTO)
          : null;

        // Tentar localizar em belafarma_cards por digifarma_cliente_id, customer_id, CPF ou nome exato
        // sem sobrescrever um card ja vinculado a outro digifarma_cliente_id valido diferente
        let card = db.prepare('SELECT * FROM belafarma_cards WHERE digifarma_cliente_id = ?').get(dfId);
        if (!card) {
          card = db.prepare(
            'SELECT * FROM belafarma_cards WHERE customer_id = ? AND (digifarma_cliente_id IS NULL OR digifarma_cliente_id = ? OR digifarma_cliente_id <= 0 OR digifarma_cliente_id > 2147483647)'
          ).get(String(dfId), dfId);
        }
        if (!card && cleanCpf.length >= 11) {
          card = db.prepare(
            "SELECT * FROM belafarma_cards WHERE REPLACE(REPLACE(REPLACE(COALESCE(cpf, ''), '.', ''), '-', ''), ' ', '') = ? AND (digifarma_cliente_id IS NULL OR digifarma_cliente_id = ? OR digifarma_cliente_id <= 0 OR digifarma_cliente_id > 2147483647)"
          ).get(cleanCpf, dfId);
        }
        if (!card) {
          card = db.prepare(
            'SELECT * FROM belafarma_cards WHERE UPPER(TRIM(customer_name)) = ? AND (digifarma_cliente_id IS NULL OR digifarma_cliente_id = ? OR digifarma_cliente_id <= 0 OR digifarma_cliente_id > 2147483647)'
          ).get(cleanName, dfId);
        }
        if (!card) {
          const normDfName = normalizePersonName(cleanName);
          if (normDfName && !isGenericOrNoiseCustomerName(normDfName)) {
            const unlinkedCandidates = db.prepare(
              'SELECT * FROM belafarma_cards WHERE digifarma_cliente_id IS NULL OR digifarma_cliente_id <= 0 OR digifarma_cliente_id > 2147483647'
            ).all();
            card = unlinkedCandidates.find(uc => normalizePersonName(uc.customer_name) === normDfName) || null;
          }
        }

        const shouldAutoCreate = hasOpenDebt || clientIdsSet.has(dfId) || Number(dc.CLI_LIMITE || 0) > 0;
        if (!card && !shouldAutoCreate) continue;

        const buyersSeen = buyersByClienteId.get(dfId) ? Array.from(buyersByClienteId.get(dfId)) : [];

        if (card) {
          const mergedBuyers = Array.from(
            new Set([...parseAuthorizedBuyers(card.authorized_buyers), ...buyersSeen])
          );
          const nextDueDay = card.due_day || dfDueDay || 20;
          const nextLimit = Number(card.credit_limit || 0) > 0 ? Number(card.credit_limit) : dfLimit;
          const token = card.portal_token || generatePortalToken();

          db.prepare(`
            UPDATE belafarma_cards
            SET digifarma_cliente_id = ?,
                portal_token = ?,
                cpf = COALESCE(NULLIF(TRIM(cpf), ''), NULLIF(?, '')),
                phone = COALESCE(NULLIF(TRIM(phone), ''), ?),
                phone_fixed = COALESCE(NULLIF(TRIM(phone_fixed), ''), ?),
                rg = COALESCE(NULLIF(TRIM(rg), ''), ?),
                birth_date = COALESCE(NULLIF(TRIM(birth_date), ''), ?),
                email = COALESCE(NULLIF(TRIM(email), ''), ?),
                address = COALESCE(NULLIF(TRIM(address), ''), ?),
                address_number = COALESCE(NULLIF(TRIM(address_number), ''), ?),
                address_complement = COALESCE(NULLIF(TRIM(address_complement), ''), ?),
                neighborhood = COALESCE(NULLIF(TRIM(neighborhood), ''), ?),
                city = COALESCE(NULLIF(TRIM(city), ''), ?),
                state = COALESCE(NULLIF(TRIM(state), ''), ?),
                zip_code = COALESCE(NULLIF(TRIM(zip_code), ''), ?),
                address_reference = COALESCE(NULLIF(TRIM(address_reference), ''), ?),
                responsible_name = COALESCE(NULLIF(TRIM(responsible_name), ''), ?),
                notes = COALESCE(NULLIF(TRIM(notes), ''), ?),
                authorized_buyers = ?,
                due_day = ?,
                credit_limit = ?,
                updated_at = datetime('now', 'localtime')
            WHERE id = ?
          `).run(
            dfId,
            token,
            cleanCpf,
            primaryPhone,
            cleanTel,
            String(dc.CLI_RG || '').trim(),
            birthYMD,
            String(dc.CLI_EMAIL || '').trim(),
            street,
            String(dc.CLI_NUMERO || '').trim(),
            String(dc.CLI_COMPLEMENTO || '').trim(),
            String(dc.CLI_BAIRRO || '').trim(),
            String(dc.CLI_CIDADE || '').trim(),
            String(dc.CLI_UF || '').trim(),
            sanitizeDigits(dc.CLI_CEP),
            String(dc.CLI_REFERENCIA || '').trim(),
            String(dc.RESPONSAVEL || '').trim(),
            String(dc.CLI_OBSERVACAO || '').trim(),
            JSON.stringify(mergedBuyers),
            nextDueDay,
            nextLimit,
            card.id
          );
        } else {
          // Garantir customer em customers também
          const custIdStr = String(dfId);
          const existingCust = db.prepare('SELECT id FROM customers WHERE id = ?').get(custIdStr);
          if (!existingCust) {
            db.prepare(`
              INSERT INTO customers (id, name, cpf, phone, email, address, notes, creditLimit, dueDay, createdAt, updatedAt)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'), datetime('now', 'localtime'))
            `).run(
              custIdStr,
              cleanName,
              cleanCpf || null,
              primaryPhone || null,
              String(dc.CLI_EMAIL || '').trim() || null,
              fullAddr || null,
              String(dc.CLI_OBSERVACAO || '').trim() || null,
              dfLimit,
              dfDueDay || 20
            );
          }

          db.prepare(`
            INSERT INTO belafarma_cards (
              customer_id, digifarma_cliente_id, portal_token, customer_name, phone, phone_fixed,
              cpf, rg, birth_date, email, address, address_number, address_complement, neighborhood,
              city, state, zip_code, address_reference, responsible_name, authorized_buyers,
              card_number, credit_limit, used_limit, due_day, due_day_mode, closing_offset_days,
              status, active_fee_amount, late_fine_percent, late_interest_monthly_percent, notes,
              created_at, updated_at
            ) VALUES (
              ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?,
              ?, ?, 0, ?, ?, 10,
              ?, 0, 2.0, 1.0, ?,
              datetime('now', 'localtime'), datetime('now', 'localtime')
            )
          `).run(
            custIdStr,
            dfId,
            generatePortalToken(),
            cleanName,
            primaryPhone,
            cleanTel,
            cleanCpf || null,
            String(dc.CLI_RG || '').trim(),
            birthYMD,
            String(dc.CLI_EMAIL || '').trim(),
            street,
            String(dc.CLI_NUMERO || '').trim(),
            String(dc.CLI_COMPLEMENTO || '').trim(),
            String(dc.CLI_BAIRRO || '').trim(),
            String(dc.CLI_CIDADE || '').trim(),
            String(dc.CLI_UF || '').trim(),
            sanitizeDigits(dc.CLI_CEP),
            String(dc.CLI_REFERENCIA || '').trim(),
            String(dc.RESPONSAVEL || '').trim(),
            JSON.stringify(buyersSeen),
            generateCardNumber(),
            dfLimit,
            dfDueDay || 20,
            dfDueDay ? 'fixed' : 'auto',
            String(dc.CLI_BLOQUEADO || '').toUpperCase() === 'S' ? 'blocked' : 'active',
            String(dc.CLI_OBSERVACAO || '').trim()
          );
        }
      }

      // D) Recalcular used_limit de todas as contas com base nos caches reais + compras locais
      const allCards = db.prepare('SELECT id, digifarma_cliente_id, customer_id, local_credit_balance FROM belafarma_cards').all();
      const updateUsedStmt = db.prepare('UPDATE belafarma_cards SET used_limit = ?, local_credit_balance = ? WHERE id = ?');

      for (const c of allCards) {
        const dfId = parseSafeDigifarmaId(c.digifarma_cliente_id) || parseSafeDigifarmaId(c.customer_id);
        const dfOpen = dfId ? (openSumByClienteId.get(dfId) || 0) : 0;
        const localRow = db.prepare(
          "SELECT COALESCE(SUM(amount - paid_amount), 0) as total FROM crediario_local_purchases WHERE card_id = ? AND status != 'paid'"
        ).get(c.id);
        const localOpen = round2(localRow?.total || 0);
        // Se Digifarma zerou o saldo lá, zera eventual crédito de compensação pendente aqui
        const nextLocalCredit = dfOpen <= 0 ? 0 : Math.min(dfOpen, Number(c.local_credit_balance || 0));
        const realUsed = Math.max(0, round2(dfOpen + localOpen - nextLocalCredit));
        updateUsedStmt.run(realUsed, nextLocalCredit, c.id);
      }

      const duracaoMs = Date.now() - start;
      db.prepare(`
        INSERT OR REPLACE INTO digifarma_sync_metadata (
          tabela, ultima_sincronizacao, total_registros, duracao_ms, status, mensagem_erro
        ) VALUES ('crediario', datetime('now', 'localtime'), ?, ?, 'ok', NULL)
      `).run(insertedItemsCount, duracaoMs);
    })();

    const duracaoMs = Date.now() - start;
    console.log(`[Crediário Unificado] ✅ Sync concluído em ${duracaoMs}ms (${insertedItemsCount} itens em aberto, ${insertedPaymentsCount} pagamentos; clientes com compra desde ${recentCutoffYMD} — histórico completo).`);

    try {
      const unifySummary = unifyDuplicateCustomersAndCards(db);
      if (unifySummary.totalMergedCards > 0 || unifySummary.totalMergedCustomers > 0) {
        console.log(`[Crediário Unificado] 🧹 Unificados automaticamente ${unifySummary.totalMergedCards} cartões e ${unifySummary.totalMergedCustomers} clientes duplicados.`);
      }
    } catch (uErr) {
      console.warn('[Crediário Unificado] Aviso na unificação pós-sync:', uErr.message);
    }

    try {
      await reconcilePendingLocalPurchasesToDigifarma(db, { queryDigifarmaFn });
    } catch (recErr) {
      console.warn('[Crediário Unificado] Aviso na reconciliação pós-sync:', recErr.message);
    }

    // Notificações automáticas opcionais para compras novas do dia (se habilitado nas configurações)
    const config = getCrediarioConfig(db);
    if (notifyNewPurchases && config.autoNotifyNewPurchase && newlyDetectedSales.length > 0) {
      await notifyDetectedSales(db, newlyDetectedSales, config).catch(err =>
        console.warn('[Crediário Unificado] Aviso ao notificar novas compras:', err.message)
      );
    }

    return {
      success: true,
      offline: false,
      itemsCount: insertedItemsCount,
      paymentsCount: insertedPaymentsCount,
      clientsCount: clientesRows.length,
      duracaoMs
    };
  } catch (err) {
    const duracaoMs = Date.now() - start;
    try {
      db.prepare(`
        INSERT OR REPLACE INTO digifarma_sync_metadata (
          tabela, ultima_sincronizacao, total_registros, duracao_ms, status, mensagem_erro
        ) VALUES ('crediario', datetime('now', 'localtime'), 0, ?, 'erro', ?)
      `).run(duracaoMs, String(err.message));
    } catch (_) {}

    console.warn(`[Crediário Unificado] ⚠️ Digifarma inacessível/timeout (${err.message}). Operando com cache SQLite local.`);
    return {
      success: false,
      offline: true,
      error: err.message,
      duracaoMs
    };
  } finally {
    isSyncingDigifarma = false;
  }
}

async function notifyDetectedSales(db, detectedItems, config) {
  const bySaleKey = new Map();
  for (const item of detectedItems) {
    if (!item.clienteId || !item.saleId) continue;
    const k = `${item.clienteId}_${item.saleId}`;
    if (!bySaleKey.has(k)) bySaleKey.set(k, item.clienteId);
  }

  for (const [key, clienteId] of bySaleKey.entries()) {
    const saleId = key.split('_')[1];
    const card = db.prepare('SELECT id, phone, last_purchase_notified_sale_id FROM belafarma_cards WHERE digifarma_cliente_id = ?').get(clienteId);
    if (!card || !card.phone) continue;
    if (card.last_purchase_notified_sale_id === saleId) continue;

    const alreadySent = db.prepare(
      "SELECT id FROM crediario_message_log WHERE card_id = ? AND template_type = 'purchase' AND sale_id = ? AND status = 'sent'"
    ).get(card.id, saleId);
    if (alreadySent) continue;

    const statementData = buildClientStatement(db, card.id);
    if (!statementData) continue;
    const grp = statementData.simpleStatement.purchaseGroups.find(g => String(g.saleId) === String(saleId));
    const msg = renderWhatsAppMessage('purchase', {
      card: statementData.card,
      financials: statementData.financials,
      simpleStatement: statementData.simpleStatement,
      saleGroup: grp,
      config
    });

    const result = await sendCrediarioWhatsApp(db, {
      cardId: card.id,
      phone: card.phone,
      templateType: 'purchase',
      saleId,
      messageText: msg,
      sentBy: 'Automação BelaFarma'
    });

    if (result.sentViaServer) {
      db.prepare('UPDATE belafarma_cards SET last_purchase_notified_sale_id = ? WHERE id = ?').run(saleId, card.id);
    }
  }
}

// ============================================================================
// Consultas de Perfil, Extrato, Carteira e Lançamentos
// ============================================================================
function findCard(db, idOrToken, { tokenOnly = false } = {}) {
  const key = String(idOrToken || '').trim();
  if (!key) return null;
  if (tokenOnly) {
    if (key.length < 16) return null;
    return db.prepare('SELECT * FROM belafarma_cards WHERE portal_token = ?').get(key) || null;
  }
  let card = null;
  if (parseSafeDigifarmaId(key)) {
    card = db.prepare('SELECT * FROM belafarma_cards WHERE id = ?').get(Number(key));
  }
  if (!card) {
    card = db.prepare('SELECT * FROM belafarma_cards WHERE portal_token = ?').get(key);
  }
  if (!card) {
    const safeDf = parseSafeDigifarmaId(key);
    card = db.prepare('SELECT * FROM belafarma_cards WHERE customer_id = ? OR digifarma_cliente_id = ?').get(key, safeDf || -1);
  }
  return card || null;
}

function buildClientStatementByToken(db, token) {
  return buildClientStatement(db, token, { tokenOnly: true });
}

function getDigifarmaDataForCard(db, card) {
  const dfId = parseSafeDigifarmaId(card.digifarma_cliente_id) || parseSafeDigifarmaId(card.customer_id);
  let dfItems = [];
  let dfPayments = [];

  if (dfId) {
    dfItems = db
      .prepare('SELECT * FROM digifarma_crediario_cache WHERE cliente_id = ? ORDER BY data_compra ASC, id ASC')
      .all(dfId);
    dfPayments = db
      .prepare('SELECT * FROM digifarma_crediario_pagamentos_cache WHERE cliente_id = ? ORDER BY data_pag DESC, contrec_id DESC')
      .all(dfId);
  }

  const localPurchases = db
    .prepare('SELECT * FROM crediario_local_purchases WHERE card_id = ? ORDER BY purchased_at ASC')
    .all(card.id);
  const localPayments = db
    .prepare('SELECT * FROM card_payments WHERE card_id = ? ORDER BY paid_at DESC, id DESC')
    .all(card.id);
  return { dfItems, dfPayments, localPurchases, localPayments };
}

function getSyncMetadata(db) {
  try {
    return db.prepare("SELECT * FROM digifarma_sync_metadata WHERE tabela = 'crediario'").get() || null;
  } catch (_) {
    return null;
  }
}

function buildClientStatement(db, idOrToken, opts = {}) {
  ensurePortalTokens(db);
  const card = findCard(db, idOrToken, opts);
  if (!card) return null;

  const config = getCrediarioConfig(db);
  const { dfItems, dfPayments, localPurchases, localPayments } = getDigifarmaDataForCard(db, card);
  const financials = calculateAccountFinancials(card, dfItems, localPurchases, config);
  const paymentEvents = normalizePaymentEvents(dfPayments, localPayments);
  const simpleStatement = buildSimpleStatement(financials, paymentEvents);
  const completeStatement = buildCompleteStatement(financials, paymentEvents, simpleStatement.purchaseGroups);

  let messageHistory = [];
  try {
    messageHistory = db.prepare(
      'SELECT * FROM crediario_message_log WHERE card_id = ? ORDER BY created_at DESC, id DESC LIMIT 30'
    ).all(card.id);
  } catch (_) {}

  const portalUrl = `${config.publicBaseUrl}/minha-conta/${card.portal_token}`;

  let pixBrCode = '';
  if (config.pixKey && financials.totalBalance > 0) {
    try {
      pixBrCode = generatePixBrCode({
        pixKey: config.pixKey,
        merchantName: config.pixMerchantName,
        merchantCity: config.pixMerchantCity,
        amount: financials.totalBalance,
        txid: `BFCREDIARIO${card.id}`
      });
    } catch (_) {}
  }

  const enrichedCard = {
    ...card,
    authorized_buyers: parseAuthorizedBuyers(card.authorized_buyers),
    has_cpf: Boolean(sanitizeDigits(card.cpf).length >= 3),
    has_phone: Boolean(sanitizeDigits(card.phone).length >= 4),
    portal_url: portalUrl
  };

  return {
    card: enrichedCard,
    financials,
    simpleStatement,
    completeStatement,
    messageHistory,
    portalUrl,
    pix: {
      pixKey: config.pixKey,
      merchantName: config.pixMerchantName,
      merchantCity: config.pixMerchantCity,
      brcode: pixBrCode
    },
    configPublic: {
      interestEnabled: config.interestEnabled,
      lateFinePercent: config.lateFinePercent,
      lateInterestMonthlyPercent: config.lateInterestMonthlyPercent,
      graceDays: config.graceDays,
      storeWhatsapp: config.storeWhatsapp
    }
  };
}

function computeMissingRegistrationFields(card = {}) {
  const missing = [];
  const cleanCpf = sanitizeDigits(card.cpf);
  const rawPhoneDigits = sanitizeDigits(card.phone);
  const validBrPhone = isRealBrPhone(card.phone);

  if (cleanCpf.length < 11) {
    missing.push('CPF');
  }
  if (!validBrPhone) {
    missing.push(rawPhoneDigits.length > 0 ? 'Telefone inválido/WhatsApp' : 'Telefone/WhatsApp');
  }

  const addr = String(card.address || '').trim();
  const addrNum = String(card.address_number || '').trim();
  const bairro = String(card.neighborhood || '').trim();
  if (!addr) {
    missing.push('Endereço');
  } else if (!addrNum || addrNum === '0') {
    missing.push('Nº da casa');
  }
  if (!bairro) {
    missing.push('Bairro');
  }
  if (!toLocalDateYMD(card.birth_date)) {
    missing.push('Data de nascimento');
  }
  return missing;
}

function listUnifiedClients(db, { q = '', filter = 'all', onlyRecentPurchases = false, onlyCurrentYear = false } = {}) {
  ensurePortalTokens(db);
  const config = getCrediarioConfig(db);
  const cards = db.prepare('SELECT * FROM belafarma_cards ORDER BY customer_name ASC').all();

  const dfItemsAll = db
    .prepare('SELECT * FROM digifarma_crediario_cache ORDER BY data_compra ASC, id ASC')
    .all();
  const localPurchasesAll = db
    .prepare('SELECT * FROM crediario_local_purchases ORDER BY purchased_at ASC')
    .all();
  const dfPaymentsAll = db
    .prepare('SELECT cliente_id, valor_pago, data_pag, contrec_id FROM digifarma_crediario_pagamentos_cache')
    .all();
  const localPaymentsAll = db
    .prepare('SELECT id, card_id, amount, paid_at, digifarma_contrec_id, payment_method FROM card_payments')
    .all();

  const dfByCli = new Map();
  for (const it of dfItemsAll) {
    if (!it.cliente_id) continue;
    const cid = Number(it.cliente_id);
    if (!dfByCli.has(cid)) dfByCli.set(cid, []);
    dfByCli.get(cid).push(it);
  }

  const localByCard = new Map();
  for (const lp of localPurchasesAll) {
    if (!localByCard.has(lp.card_id)) localByCard.set(lp.card_id, []);
    localByCard.get(lp.card_id).push(lp);
  }

  const localPayByCard = new Map();
  for (const lp of localPaymentsAll) {
    if (!localPayByCard.has(lp.card_id)) localPayByCard.set(lp.card_id, []);
    localPayByCard.get(lp.card_id).push(lp);
  }

  const dfPaidByContrecId = new Map();
  const lastPaymentByCli = new Map();
  for (const p of dfPaymentsAll) {
    if (p.contrec_id) {
      dfPaidByContrecId.set(Number(p.contrec_id), round2(p.valor_pago || 0));
    }
    const cid = Number(p.cliente_id);
    const d = toLocalDateYMD(p.data_pag);
    const prev = lastPaymentByCli.get(cid);
    if (!prev || d > prev.date) {
      lastPaymentByCli.set(cid, { date: d, amount: round2(p.valor_pago) });
    }
  }

  const todayYMD = toLocalDateYMD(new Date());
  const currentYear = todayYMD.slice(0, 4);
  const yearStartYMD = `${currentYear}-01-01`;
  const currentMonthPrefix = todayYMD.slice(0, 7);
  const recentCutoffYMD = getRecentPurchaseCutoffYMD(new Date(), CREDIARIO_ACTIVE_PURCHASE_MONTHS);

  let kpiTotalPrincipal = 0;
  let kpiTotalCharges = 0;
  let kpiTotalOverdue = 0;
  let kpiOverdueClients = 0;
  let kpiActiveOpenClients = 0;

  const computed = cards.map(card => {
    const dfId = parseSafeDigifarmaId(card.digifarma_cliente_id) || parseSafeDigifarmaId(card.customer_id);
    const dfItems = dfId ? (dfByCli.get(dfId) || []) : [];
    const localPurchases = localByCard.get(card.id) || [];
    const localPayments = localPayByCard.get(card.id) || [];
    const fin = calculateAccountFinancials(card, dfItems, localPurchases, config);

    const boughtToday = fin.openItems.some(it => it.purchaseDate === todayYMD);
    let lastPay = dfId ? lastPaymentByCli.get(dfId) || null : null;
    for (const lpay of localPayments) {
      const ld = toLocalDateYMD(lpay.paid_at);
      if (ld && (!lastPay || ld > lastPay.date)) {
        lastPay = { date: ld, amount: round2(lpay.amount || 0) };
      }
    }

    const purchaseDates = [];
    const movementDates = [];
    for (const it of dfItems) {
      const d = toLocalDateYMD(it.data_compra);
      if (d) {
        purchaseDates.push(d);
        movementDates.push(d);
      }
    }
    for (const lp of localPurchases) {
      const d = toLocalDateYMD(lp.purchased_at);
      if (d) {
        purchaseDates.push(d);
        movementDates.push(d);
      }
    }
    if (lastPay?.date) movementDates.push(lastPay.date);
    for (const lpay of localPayments) {
      const d = toLocalDateYMD(lpay.paid_at);
      if (d) movementDates.push(d);
    }
    purchaseDates.sort();
    movementDates.sort();
    const lastPurchaseDate = purchaseDates.length > 0 ? purchaseDates[purchaseDates.length - 1] : '';
    const lastMovementDate = movementDates.length > 0 ? movementDates[movementDates.length - 1] : '';
    const hasRecentPurchase = Boolean(lastPurchaseDate && lastPurchaseDate >= recentCutoffYMD);
    const hasMovementThisYear = Boolean(lastMovementDate && lastMovementDate >= yearStartYMD);

    const cleanCpf = sanitizeDigits(card.cpf);
    const validBrPhone = isRealBrPhone(card.phone);
    const missingContact = cleanCpf.length < 11 || !validBrPhone;
    const missingFields = computeMissingRegistrationFields(card);
    const hasRecentMovement = Boolean(lastMovementDate && lastMovementDate >= recentCutoffYMD);

    return {
      id: card.id,
      digifarma_cliente_id: dfId,
      customer_id: card.customer_id,
      portal_token: card.portal_token,
      portal_url: `${config.publicBaseUrl}/minha-conta/${card.portal_token}`,
      customer_name: card.customer_name,
      nickname: card.nickname || '',
      phone: card.phone || '',
      cpf: card.cpf || '',
      address: card.address || '',
      address_number: card.address_number || '',
      neighborhood: card.neighborhood || '',
      birth_date: card.birth_date || '',
      responsible_name: card.responsible_name || '',
      authorized_buyers: parseAuthorizedBuyers(card.authorized_buyers),
      due_day: card.due_day,
      due_day_mode: card.due_day_mode || 'auto',
      credit_limit: fin.creditLimit,
      principal_balance: fin.principalBalance,
      late_fine: fin.lateFine,
      late_interest: fin.lateInterest,
      total_charges: fin.totalCharges,
      simulated_charges: fin.simulatedCharges,
      total_balance: fin.totalBalance,
      available_credit: fin.availableCredit,
      overdue_principal: fin.overduePrincipal,
      max_days_late: fin.maxDaysLate,
      next_due_date: fin.nextDueDate,
      open_items_count: fin.openItemsCount,
      account_status: fin.accountStatus,
      is_blocked: fin.isBlocked,
      interest_exempt: fin.interestExempt,
      bought_today: boughtToday,
      missing_contact: missingContact,
      missing_fields: missingFields,
      has_recent_purchase: hasRecentPurchase,
      has_recent_movement: hasRecentMovement,
      last_purchase_date: lastPurchaseDate,
      has_movement_this_year: hasMovementThisYear,
      last_movement_date: lastMovementDate,
      last_payment: lastPay
    };
  });

  // Ordenação padrão: vencidos com maior atraso/saldo primeiro, depois quem tem saldo, depois alfabético
  computed.sort((a, b) => {
    if (b.max_days_late !== a.max_days_late) return b.max_days_late - a.max_days_late;
    if (b.total_balance !== a.total_balance) return b.total_balance - a.total_balance;
    return a.customer_name.localeCompare(b.customer_name);
  });

  const activeRecentCount = computed.filter(c => c.has_recent_purchase).length;
  const activeThisYearCount = computed.filter(c => c.has_movement_this_year).length;
  const applyRecentScope =
    Boolean(onlyRecentPurchases || onlyCurrentYear) ||
    filter === 'compra_recente' ||
    filter === 'movimento_ano';
  const scoped = applyRecentScope ? computed.filter(c => c.has_recent_purchase) : computed;

  const scopedDfIds = new Set(
    scoped.map(c => c.digifarma_cliente_id).filter(Boolean).map(Number)
  );
  const scopedCardIds = new Set(scoped.map(c => c.id));

  // Recebido no mês apenas dos clientes incluídos no escopo ativo (Digifarma + local, sem duplicação)
  let paidThisMonth = 0;
  for (const p of dfPaymentsAll) {
    if (applyRecentScope && !scopedDfIds.has(Number(p.cliente_id))) continue;
    if (toLocalDateYMD(p.data_pag).startsWith(currentMonthPrefix)) {
      paidThisMonth = round2(paidThisMonth + Number(p.valor_pago || 0));
    }
  }
  for (const lp of localPaymentsAll) {
    if (applyRecentScope && !scopedCardIds.has(lp.card_id)) continue;
    if (!toLocalDateYMD(lp.paid_at).startsWith(currentMonthPrefix)) continue;

    let amountToAdd = round2(lp.amount || 0);
    if (lp.digifarma_contrec_id && dfPaidByContrecId.has(Number(lp.digifarma_contrec_id))) {
      const dfPaid = dfPaidByContrecId.get(Number(lp.digifarma_contrec_id));
      amountToAdd = Math.max(0, round2(amountToAdd - dfPaid));
    }
    if (amountToAdd > 0.05) {
      paidThisMonth = round2(paidThisMonth + amountToAdd);
    }
  }

  for (const c of scoped) {
    kpiTotalPrincipal = round2(kpiTotalPrincipal + c.principal_balance);
    kpiTotalCharges = round2(kpiTotalCharges + c.total_charges);
    if (c.overdue_principal > 0) {
      kpiTotalOverdue = round2(kpiTotalOverdue + c.overdue_principal + c.total_charges);
      kpiOverdueClients++;
    }
    if (c.principal_balance > 0) kpiActiveOpenClients++;
  }

  const cleanQ = String(q || '').trim().toLowerCase();
  const digitsQ = sanitizeDigits(q);

  const filtered = scoped.filter(c => {
    if (cleanQ) {
      const nameMatch = c.customer_name.toLowerCase().includes(cleanQ) || c.nickname.toLowerCase().includes(cleanQ);
      const buyerMatch = c.authorized_buyers.some(b => String(b).toLowerCase().includes(cleanQ));
      const digitMatch = digitsQ.length >= 2 && (sanitizeDigits(c.phone).includes(digitsQ) || sanitizeDigits(c.cpf).includes(digitsQ));
      if (!nameMatch && !buyerMatch && !digitMatch) return false;
    }

    if (filter === 'compra_recente') return c.has_recent_purchase;
    if (filter === 'movimento_ano') return c.has_movement_this_year;
    if (filter === 'vencidos') return c.overdue_principal > 0;
    if (filter === 'em_dia') return c.principal_balance > 0 && c.overdue_principal <= 0 && !c.is_blocked;
    if (filter === 'compras_hoje') return c.bought_today;
    if (filter === 'bloqueados') return c.is_blocked;
    if (filter === 'incompletos') return c.missing_contact && c.principal_balance > 0;
    if (filter === 'com_saldo') return c.principal_balance > 0;
    return true;
  });

  return {
    clients: filtered,
    kpis: {
      totalPrincipal: kpiTotalPrincipal,
      totalCharges: kpiTotalCharges,
      totalReceivable: round2(kpiTotalPrincipal + kpiTotalCharges),
      totalOverdue: kpiTotalOverdue,
      overdueClientsCount: kpiOverdueClients,
      activeOpenClientsCount: kpiActiveOpenClients,
      activeRecentClientsCount: activeRecentCount,
      activeThisYearClientsCount: activeThisYearCount,
      recentCutoffDate: recentCutoffYMD,
      recentPurchaseMonths: CREDIARIO_ACTIVE_PURCHASE_MONTHS,
      onlyRecentPurchases: applyRecentScope,
      currentYear: Number(currentYear),
      totalClientsCount: scoped.length,
      allClientsCount: computed.length,
      onlyCurrentYear: applyRecentScope,
      paidThisMonth,
      interestEnabled: config.interestEnabled
    },
    sync: getSyncMetadata(db)
  };
}

function listUnifiedTransactions(db, { periodDays = 60, q = '', onlyRecentClients = true } = {}) {
  const numDays = periodDays === undefined || periodDays === null ? 60 : Number(periodDays);
  const effectiveCutoff = !Number.isNaN(numDays) && numDays > 0
    ? addDaysYMD(toLocalDateYMD(new Date()), -numDays)
    : '';
  const recentCutoffYMD = getRecentPurchaseCutoffYMD(new Date(), CREDIARIO_ACTIVE_PURCHASE_MONTHS);
  const cards = db.prepare('SELECT id, digifarma_cliente_id, customer_id, customer_name, phone FROM belafarma_cards').all();
  const cardByDfId = new Map();
  const cardById = new Map();
  for (const c of cards) {
    cardById.set(c.id, c);
    const dfId = parseSafeDigifarmaId(c.digifarma_cliente_id) || parseSafeDigifarmaId(c.customer_id);
    if (dfId) cardByDfId.set(Number(dfId), c);
  }

  const dfItemsAll = db
    .prepare('SELECT * FROM digifarma_crediario_cache ORDER BY data_compra DESC, id ASC')
    .all();
  const localPurchasesAll = db
    .prepare('SELECT * FROM crediario_local_purchases ORDER BY purchased_at DESC')
    .all();
  const dfPaymentsAll = db
    .prepare('SELECT * FROM digifarma_crediario_pagamentos_cache ORDER BY data_pag DESC, contrec_id DESC')
    .all();
  const localPaymentsAll = db
    .prepare('SELECT * FROM card_payments ORDER BY paid_at DESC, id DESC')
    .all();

  let eligibleDfIds = null;
  let eligibleCardIds = null;
  if (onlyRecentClients) {
    eligibleDfIds = new Set();
    eligibleCardIds = new Set();
    for (const it of dfItemsAll) {
      const d = toLocalDateYMD(it.data_compra);
      if (d && d >= recentCutoffYMD && it.cliente_id) {
        const dfId = Number(it.cliente_id);
        eligibleDfIds.add(dfId);
        const card = cardByDfId.get(dfId);
        if (card) eligibleCardIds.add(card.id);
      }
    }
    for (const lp of localPurchasesAll) {
      const d = toLocalDateYMD(lp.purchased_at);
      if (d && d >= recentCutoffYMD && lp.card_id) {
        eligibleCardIds.add(lp.card_id);
        const card = cardById.get(lp.card_id);
        const dfId = parseSafeDigifarmaId(card?.digifarma_cliente_id) || parseSafeDigifarmaId(card?.customer_id);
        if (dfId) eligibleDfIds.add(Number(dfId));
      }
    }
  }

  const purchasesMap = new Map();
  for (const it of dfItemsAll) {
    if (onlyRecentClients && !eligibleDfIds.has(Number(it.cliente_id))) continue;
    const dYMD = toLocalDateYMD(it.data_compra);
    if (effectiveCutoff && dYMD && dYMD < effectiveCutoff) continue;
    const card = cardByDfId.get(Number(it.cliente_id));
    const saleKey = `df_${it.cliente_id}_${it.venda_nota_id || it.id}`;
    if (!purchasesMap.has(saleKey)) {
      purchasesMap.set(saleKey, {
        id: saleKey,
        cardId: card?.id || null,
        clientName: card?.customer_name || it.cliente_nome || 'Cliente',
        phone: card?.phone || it.telefone || '',
        saleId: it.venda_nota_id ? String(it.venda_nota_id) : String(it.id),
        date: dYMD,
        dueDate: toLocalDateYMD(it.data_vencimento),
        buyerName: String(it.comprador || '').trim(),
        source: 'DIGIFARMA',
        totalAmount: 0,
        items: []
      });
    }
    const g = purchasesMap.get(saleKey);
    const qty = Number(it.quantidade || 1);
    const lineVal = round2(Number(it.valor || 0));
    g.totalAmount = round2(g.totalAmount + lineVal);
    g.items.push({
      productName: it.produto_nome || `Item #${it.produto_id || it.id}`,
      quantity: qty,
      amount: lineVal
    });
  }

  for (const lp of localPurchasesAll) {
    if (onlyRecentClients && !eligibleCardIds.has(lp.card_id)) continue;
    const dYMD = toLocalDateYMD(lp.purchased_at);
    if (effectiveCutoff && dYMD && dYMD < effectiveCutoff) continue;
    const card = cardById.get(lp.card_id);
    const key = `loc_${lp.id}`;
    let parsedItems = [];
    try {
      const rawParsed = JSON.parse(lp.items_json || '[]');
      if (Array.isArray(rawParsed) && rawParsed.length > 0) {
        parsedItems = rawParsed.map(it => ({
          productName: it.productName || it.description || lp.description,
          quantity: Number(it.quantity || 1),
          amount: round2(it.amount ?? lp.amount)
        }));
      }
    } catch (_) {}
    if (parsedItems.length === 0) {
      parsedItems = [{ productName: lp.description, quantity: 1, amount: round2(lp.amount) }];
    }
    purchasesMap.set(key, {
      id: key,
      cardId: lp.card_id,
      clientName: card?.customer_name || 'Cliente',
      phone: card?.phone || '',
      saleId: lp.sale_id || lp.id,
      date: dYMD,
      dueDate: toLocalDateYMD(lp.due_date),
      buyerName: lp.buyer_name || '',
      source: 'BELINHA',
      totalAmount: round2(lp.amount),
      items: parsedItems
    });
  }

  const dfPaidByContrecId = new Map();
  for (const dp of dfPaymentsAll) {
    if (dp.contrec_id) dfPaidByContrecId.set(Number(dp.contrec_id), round2(dp.valor_pago || 0));
  }
  const localByContrecId = new Map();
  for (const lp of localPaymentsAll) {
    if (lp.digifarma_contrec_id) localByContrecId.set(Number(lp.digifarma_contrec_id), lp);
  }

  const payments = [];
  for (const p of dfPaymentsAll) {
    if (onlyRecentClients && !eligibleDfIds.has(Number(p.cliente_id))) continue;
    const dYMD = toLocalDateYMD(p.data_pag);
    if (effectiveCutoff && dYMD && dYMD < effectiveCutoff) continue;
    const card = cardByDfId.get(Number(p.cliente_id));
    const linkedLp = localByContrecId.get(Number(p.contrec_id)) || null;
    const method = resolveDigifarmaPaymentMethodLabel(p, linkedLp);

    payments.push({
      id: `df_pag_${p.contrec_id}`,
      cardId: card?.id || null,
      clientName: card?.customer_name || `Cliente #${p.cliente_id}`,
      date: dYMD,
      amount: round2(p.valor_pago),
      debtBefore: round2(p.total_debito),
      isFullSettlement: String(p.tipo_pag || '').toUpperCase() === 'T' || Math.abs(Number(p.total_debito || 0) - Number(p.valor_pago || 0)) <= 0.05,
      method,
      source: 'DIGIFARMA'
    });
  }

  for (const lp of localPaymentsAll) {
    if (onlyRecentClients && !eligibleCardIds.has(lp.card_id)) continue;
    const dYMD = toLocalDateYMD(lp.paid_at || lp.created_at);
    if (effectiveCutoff && dYMD && dYMD < effectiveCutoff) continue;

    let netLocalAmount = round2(lp.amount);
    if (lp.digifarma_contrec_id && dfPaidByContrecId.has(Number(lp.digifarma_contrec_id))) {
      const dfPaid = dfPaidByContrecId.get(Number(lp.digifarma_contrec_id));
      netLocalAmount = round2(netLocalAmount - dfPaid);
      if (netLocalAmount <= 0.05) continue;
    }

    const card = cardById.get(lp.card_id);
    payments.push({
      id: `loc_pag_${lp.id}`,
      cardId: lp.card_id,
      clientName: card?.customer_name || `Conta #${lp.card_id}`,
      date: dYMD,
      amount: netLocalAmount,
      debtBefore: 0,
      isFullSettlement: Boolean(lp.is_full_settlement),
      method: lp.payment_method || 'BALCÃO',
      source: 'BELINHA'
    });
  }

  const term = String(q || '').trim().toLowerCase();
  const purchases = Array.from(purchasesMap.values())
    .filter(p => !term || p.clientName.toLowerCase().includes(term) || p.buyerName.toLowerCase().includes(term) || p.items.some(i => i.productName.toLowerCase().includes(term)))
    .sort((a, b) => b.date.localeCompare(a.date));

  const filteredPayments = payments
    .filter(p => !term || p.clientName.toLowerCase().includes(term) || p.method.toLowerCase().includes(term))
    .sort((a, b) => b.date.localeCompare(a.date));

  return { purchases, payments: filteredPayments };
}

// ============================================================================
// Mensagens WhatsApp & Impressão Térmica 80mm
// ============================================================================
function renderWhatsAppMessage(templateType, { card, financials, simpleStatement, saleGroup, config }) {
  const templates = { ...DEFAULT_TEMPLATES, ...(config?.templates || {}) };
  const template = templates[templateType] || templates.statement;

  const fullName = String(card.customer_name || 'Cliente').trim();
  const firstName = fullName.split(/\s+/)[0] || 'Cliente';
  const portalUrl = `${config.publicBaseUrl || DEFAULT_CONFIG.publicBaseUrl}/minha-conta/${card.portal_token}`;

  const targetGroup = saleGroup || simpleStatement?.purchaseGroups?.[simpleStatement.purchaseGroups.length - 1] || null;
  const valorCompra = targetGroup ? formatCurrency(targetGroup.subtotal) : formatCurrency(financials.principalBalance);

  let itensCompra = '';
  if (targetGroup && targetGroup.items.length > 0) {
    itensCompra = targetGroup.items
      .slice(0, 10)
      .map(it => `• ${it.quantity}x ${it.productName} — ${formatCurrency(it.totalPrice)}`)
      .join('\n');
    if (targetGroup.items.length > 10) {
      itensCompra += `\n... e mais ${targetGroup.items.length - 10} item(ns)`;
    }
    if (targetGroup.buyerName) {
      itensCompra = `_(Retirado por: ${targetGroup.buyerName})_\n${itensCompra}`;
    }
  } else {
    itensCompra = '• Compras registradas no balcão da farmácia';
  }

  const resumoMarco = simpleStatement?.milestone
    ? `📌 *${simpleStatement.milestone.label}*\n${simpleStatement.milestone.sublabel}\n`
    : '';

  let pixBr = '';
  try {
    if (config.pixKey && financials.totalBalance > 0) {
      pixBr = generatePixBrCode({
        pixKey: config.pixKey,
        merchantName: config.pixMerchantName,
        merchantCity: config.pixMerchantCity,
        amount: financials.totalBalance,
        txid: `BFCREDIARIO${card.id}`
      });
    }
  } catch (_) {}

  const replacements = {
    '{nome}': fullName,
    '{primeiro_nome}': firstName,
    '{valor_compra}': valorCompra,
    '{itens_compra}': itensCompra,
    '{resumo_marco}': resumoMarco,
    '{saldo_atual}': formatCurrency(financials.totalBalance),
    '{vencimento}': financials.nextDueDate ? formatDateBR(financials.nextDueDate) : `Todo dia ${card.due_day || 20}`,
    '{link_portal}': portalUrl,
    '{chave_pix}': config.pixKey || '31.144.152/0001-44',
    '{pix_copia_cola}': pixBr || config.pixKey || '31.144.152/0001-44',
    '{dias_atraso}': String(financials.maxDaysLate || 0)
  };

  let output = template;
  for (const [token, val] of Object.entries(replacements)) {
    output = output.split(token).join(val);
  }
  return output;
}

async function sendCrediarioWhatsApp(db, { cardId, phone, templateType = 'statement', saleId = '', messageText, channel = 'auto', sentBy = 'Operador' }) {
  const card = findCard(db, cardId);
  if (!card) throw new Error('Conta de crediário não encontrada.');

  const targetPhone = phone || card.phone;
  const cleanPhone = normalizePhoneBr(targetPhone);
  const waMeUrl = cleanPhone
    ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(messageText)}`
    : `https://wa.me/?text=${encodeURIComponent(messageText)}`;

  // Se o operador apenas registrou envio pelo WhatsApp Web ou Cópia
  if (channel === 'wa_me' || channel === 'copy') {
    db.prepare(`
      INSERT INTO crediario_message_log (card_id, phone, template_type, sale_id, message_text, channel, status, sent_by)
      VALUES (?, ?, ?, ?, ?, ?, 'opened', ?)
    `).run(card.id, cleanPhone || targetPhone || '', templateType, saleId || '', messageText, channel, sentBy);

    return {
      success: true,
      sentViaServer: false,
      channel,
      waMeUrl,
      messageText
    };
  }

  if (!cleanPhone) {
    return {
      success: false,
      sentViaServer: false,
      channel: 'none',
      waMeUrl,
      messageText,
      error: 'Cliente sem número de WhatsApp cadastrado.'
    };
  }

  let sentChannel = null;
  let lastErr = '';

  // 1. Tentar Baileys conectado
  try {
    const baileys = require('../baileys-service');
    const status = typeof baileys.getStatus === 'function' ? baileys.getStatus() : { connected: false };
    if (status && status.connected && typeof baileys.sendText === 'function') {
      await baileys.sendText(cleanPhone, messageText);
      sentChannel = 'baileys';
    } else {
      lastErr = 'WhatsApp do servidor (Baileys) não está conectado.';
    }
  } catch (e) {
    lastErr = e.message;
  }

  // 2. Fallback Evolution API sem gerar arquivo pendente na fila de retry
  if (!sentChannel) {
    try {
      const msgSender = require('./message-sender.service');
      if (msgSender && typeof msgSender.sendMessage === 'function') {
        const resEvo = await msgSender.sendMessage(`+${cleanPhone}`, messageText, true);
        if (resEvo && resEvo.success) {
          sentChannel = 'evolution';
        } else if (resEvo?.error) {
          lastErr = resEvo.error;
        }
      }
    } catch (e) {
      lastErr = e.message;
    }
  }

  db.prepare(`
    INSERT INTO crediario_message_log (card_id, phone, template_type, sale_id, message_text, channel, status, error_message, sent_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    card.id,
    cleanPhone,
    templateType,
    saleId || '',
    messageText,
    sentChannel || 'server',
    sentChannel ? 'sent' : 'failed',
    sentChannel ? null : lastErr,
    sentBy
  );

  return {
    success: Boolean(sentChannel),
    sentViaServer: Boolean(sentChannel),
    channel: sentChannel || 'failed',
    waMeUrl,
    messageText,
    error: sentChannel ? null : `${lastErr} Use o botão "Abrir WhatsApp Web" ou "Copiar Mensagem".`
  };
}

function buildThermalReceiptHtml(statementData, mode = 'simple') {
  const { card, financials, simpleStatement, completeStatement, pix } = statementData;
  const nowStr = new Date().toLocaleString('pt-BR');

  let bodyHtml = '';

  if (mode === 'simple') {
    bodyHtml += `
      <div style="border: 1.5px solid #000; padding: 6px; margin-bottom: 8px; background: #f8fafc;">
        <div style="font-weight: 900; font-size: 12px;">${escapeHtml(simpleStatement.milestone.label)}</div>
        <div style="font-size: 11px; margin-top: 2px;">${escapeHtml(simpleStatement.milestone.sublabel)}</div>
      </div>
      <div style="font-weight: 900; font-size: 11px; margin-bottom: 4px; text-transform: uppercase; border-bottom: 1px solid #000;">
        Compras em Aberto:
      </div>
    `;

    if (simpleStatement.purchaseGroups.length === 0) {
      bodyHtml += `<div style="font-size: 11px; padding: 4px 0;">Nenhum débito em aberto.</div>`;
    } else {
      for (const grp of simpleStatement.purchaseGroups) {
        const buyer = grp.buyerName ? ` (${escapeHtml(grp.buyerName)})` : '';
        bodyHtml += `
          <div style="margin-bottom: 6px; border-bottom: 1px dashed #666; padding-bottom: 4px;">
            <div style="font-weight: 900; font-size: 11px;">${formatDateBR(grp.date)}${buyer}</div>
            ${grp.items.map(it => `
              <div style="display: flex; justify-content: space-between; font-size: 11px; margin-top: 2px;">
                <span>${it.quantity}x ${escapeHtml(it.productName).slice(0, 26)}</span>
                <span style="font-weight: bold;">${formatCurrency(it.totalPrice)}</span>
              </div>
            `).join('')}
            <div style="display: flex; justify-content: space-between; font-size: 11px; font-weight: 900; margin-top: 2px;">
              <span>Subtotal compra:</span>
              <span>${formatCurrency(grp.subtotal)}</span>
            </div>
          </div>
        `;
      }
    }
  } else {
    bodyHtml += `
      <div style="font-weight: 900; font-size: 11px; margin-bottom: 4px; text-transform: uppercase; border-bottom: 1px solid #000;">
        Extrato Completo (Auditoria):
      </div>
    `;
    for (const entry of completeStatement.entries.slice(-30)) {
      const sign = entry.type === 'CREDITO' ? '-' : '+';
      bodyHtml += `
        <div style="display: flex; justify-content: space-between; font-size: 10px; margin-bottom: 3px; border-bottom: 1px dotted #999; padding-bottom: 2px;">
          <span style="max-width: 190px;">${formatDateBR(entry.date)} ${escapeHtml(entry.title).slice(0, 28)}</span>
          <span style="font-weight: bold;">${sign} ${formatCurrency(entry.amount)}</span>
        </div>
      `;
    }
  }

  return `
    <div style="font-family: monospace, sans-serif; width: 280px; font-size: 12px; color: #000; line-height: 1.35; padding: 4px;">
      <div style="text-align: center; border-bottom: 1px dashed #000; padding-bottom: 6px; margin-bottom: 6px;">
        <div style="font-weight: 900; font-size: 15px;">DROGARIA BELAFARMA</div>
        <div style="font-size: 11px; font-weight: bold;">EXTRATO DO CREDIÁRIO (${mode === 'simple' ? 'SIMPLES' : 'COMPLETO'})</div>
        <div style="font-size: 10px;">Emitido em ${nowStr}</div>
      </div>

      <div style="border-bottom: 1px dashed #000; padding-bottom: 6px; margin-bottom: 6px; font-size: 11px;">
        <div><strong>CLIENTE:</strong> ${escapeHtml(card.customer_name)}</div>
        ${card.cpf ? `<div><strong>CPF:</strong> ${escapeHtml(card.cpf)}</div>` : ''}
        ${card.phone ? `<div><strong>WHATSAPP:</strong> ${escapeHtml(card.phone)}</div>` : ''}
        <div><strong>VENCIMENTO:</strong> ${financials.nextDueDate ? formatDateBR(financials.nextDueDate) : `Todo dia ${card.due_day}`}</div>
      </div>

      ${bodyHtml}

      <div style="border-top: 2px solid #000; padding-top: 6px; margin-top: 6px;">
        ${financials.totalCharges > 0 ? `
          <div style="display: flex; justify-content: space-between; font-size: 11px;">
            <span>Compras em aberto:</span>
            <span>${formatCurrency(financials.principalBalance)}</span>
          </div>
          <div style="display: flex; justify-content: space-between; font-size: 11px;">
            <span>Multa e juros atraso:</span>
            <span>${formatCurrency(financials.totalCharges)}</span>
          </div>
        ` : ''}
        <div style="display: flex; justify-content: space-between; font-size: 15px; font-weight: 900; margin-top: 3px;">
          <span>TOTAL A PAGAR:</span>
          <span>${formatCurrency(financials.totalBalance)}</span>
        </div>
      </div>

      <div style="text-align: center; border-top: 1px dashed #000; margin-top: 8px; padding-top: 6px; font-size: 10px;">
        <div><strong>PAGUE VIA PIX (CHAVE):</strong></div>
        <div style="font-weight: 900; font-size: 12px; margin: 2px 0;">${escapeHtml(pix.pixKey || '31.144.152/0001-44')}</div>
        <div>Ou no caixa da Bela Farma. Obrigado!</div>
      </div>
    </div>
  `;
}

// ============================================================================
// Helpers de Cartão Unificado & Integração com FICHARIO (Digifarma Firebird)
// ============================================================================
function findUniqueByNameTokens(queryName, candidates, { getName = c => c.name, preferFn = () => false, allowSingleToken = true } = {}) {
  const normQuery = normalizePersonName(queryName);
  if (!normQuery) return null;

  const exactMatches = candidates.filter(c => normalizePersonName(getName(c)) === normQuery);
  if (exactMatches.length > 0) {
    exactMatches.sort((a, b) => Number(preferFn(b)) - Number(preferFn(a)));
    return exactMatches[0];
  }

  if (isGenericOrNoiseCustomerName(queryName)) return null;

  const qTokens = extractSignificantNameTokens(queryName);
  if (qTokens.length === 0) return null;

  if (qTokens.length >= 2) {
    const tokenMatches = candidates.filter(c => {
      if (isGenericOrNoiseCustomerName(getName(c))) return false;
      const cTokens = extractSignificantNameTokens(getName(c));
      return cTokens.length > 0 && cTokens[0] === qTokens[0] && qTokens.every(t => cTokens.includes(t));
    });
    if (tokenMatches.length === 1) return tokenMatches[0];
    if (tokenMatches.length > 1) {
      const preferred = tokenMatches.filter(preferFn);
      if (preferred.length === 1) return preferred[0];
    }
    return null;
  }

  if (allowSingleToken && qTokens.length === 1 && qTokens[0].length >= 4) {
    const firstTokenMatches = candidates.filter(c => {
      if (isGenericOrNoiseCustomerName(getName(c))) return false;
      const cTokens = extractSignificantNameTokens(getName(c));
      return cTokens.length > 0 && cTokens[0] === qTokens[0];
    });
    if (firstTokenMatches.length === 1) return firstTokenMatches[0];
  }

  return null;
}

function resolveOrCreateBelafarmaCard(db, {
  cardId = null,
  customerId = null,
  digifarmaClienteId = null,
  customerName = '',
  customerCpf = '',
  customerPhone = ''
} = {}) {
  ensureCrediarioUnifiedSchema(db);
  const cleanCpf = sanitizeDigits(customerCpf);
  const cleanPhone = sanitizeDigits(customerPhone);
  const cleanName = String(customerName || '').trim().toUpperCase();
  const candidateDfId = parseSafeDigifarmaId(digifarmaClienteId) || parseSafeDigifarmaId(customerId);

  let card = null;
  if (cardId) {
    card = db.prepare('SELECT * FROM belafarma_cards WHERE id = ?').get(Number(cardId));
  }
  if (!card && candidateDfId) {
    card = db.prepare('SELECT * FROM belafarma_cards WHERE digifarma_cliente_id = ?').get(candidateDfId);
  }
  if (!card && customerId) {
    card = db.prepare('SELECT * FROM belafarma_cards WHERE customer_id = ?').get(String(customerId));
  }
  if (!card && cleanCpf.length >= 11) {
    card = db.prepare("SELECT * FROM belafarma_cards WHERE REPLACE(REPLACE(REPLACE(COALESCE(cpf, ''), '.', ''), '-', ''), ' ', '') = ?").get(cleanCpf);
  }
  if (!card && cleanName) {
    card = db.prepare('SELECT * FROM belafarma_cards WHERE UPPER(TRIM(customer_name)) = ?').get(cleanName);
  }
  if (!card && cleanName && !isGenericOrNoiseCustomerName(cleanName)) {
    const allCards = db.prepare('SELECT * FROM belafarma_cards ORDER BY CASE WHEN digifarma_cliente_id IS NOT NULL AND digifarma_cliente_id > 0 AND digifarma_cliente_id <= 2147483647 THEN 0 ELSE 1 END, id ASC').all();
    card = findUniqueByNameTokens(cleanName, allCards, {
      getName: c => c.customer_name,
      preferFn: c => Boolean(parseSafeDigifarmaId(c.digifarma_cliente_id)),
      allowSingleToken: true
    });
  }

  if (card) {
    const token = card.portal_token || generatePortalToken();
    const safeCardDfId = parseSafeDigifarmaId(card.digifarma_cliente_id);
    const nextDfId = safeCardDfId || candidateDfId || null;
    const hasCorruptDfId = card.digifarma_cliente_id !== null && card.digifarma_cliente_id !== undefined && !safeCardDfId;
    if (!card.portal_token || hasCorruptDfId || (nextDfId && !safeCardDfId)) {
      db.prepare(`
        UPDATE belafarma_cards
        SET portal_token = ?,
            digifarma_cliente_id = ?,
            cpf = COALESCE(NULLIF(TRIM(cpf), ''), NULLIF(?, '')),
            phone = COALESCE(NULLIF(TRIM(phone), ''), ?),
            updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(token, nextDfId, cleanCpf || null, cleanPhone, card.id);
      card = db.prepare('SELECT * FROM belafarma_cards WHERE id = ?').get(card.id);
    }
    return card;
  }

  let custRow = null;
  try {
    if (customerId) {
      custRow = db.prepare('SELECT * FROM customers WHERE id = ?').get(String(customerId));
    }
    if (!custRow && cleanCpf.length >= 11) {
      custRow = db.prepare("SELECT * FROM customers WHERE REPLACE(REPLACE(REPLACE(COALESCE(cpf, ''), '.', ''), '-', ''), ' ', '') = ?").get(cleanCpf);
    }
    if (!custRow && cleanName) {
      custRow = db.prepare('SELECT * FROM customers WHERE UPPER(TRIM(name)) = ?').get(cleanName);
    }
  } catch (_) {}

  const resolvedCustId = customerId ? String(customerId) : (custRow?.id ? String(custRow.id) : (candidateDfId ? String(candidateDfId) : `cust_${Date.now()}`));
  const finalName = cleanName || String(custRow?.name || 'CLIENTE CREDIARIO BALCAO').trim().toUpperCase();
  const finalPhone = cleanPhone || sanitizeDigits(custRow?.phone || '');
  const finalCpf = cleanCpf || sanitizeDigits(custRow?.cpf || '');
  const finalLimit = Number(custRow?.creditLimit || 0) > 0 ? Number(custRow.creditLimit) : 300;
  const custDue = Number(custRow?.dueDay || 0);
  const finalDueDay = custDue >= 1 && custDue <= 28 ? custDue : 20;
  const token = generatePortalToken();
  const cardNumber = generateCardNumber();

  const info = db.prepare(`
    INSERT INTO belafarma_cards (
      customer_id, digifarma_cliente_id, portal_token, customer_name, nickname,
      phone, cpf, address, card_number, credit_limit, used_limit, due_day, due_day_mode,
      closing_offset_days, status, notes, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, 0, ?, 'auto',
      10, 'active', ?, datetime('now', 'localtime'), datetime('now', 'localtime')
    )
  `).run(
    resolvedCustId,
    candidateDfId || null,
    token,
    finalName,
    String(custRow?.nickname || '').trim(),
    finalPhone,
    finalCpf || null,
    String(custRow?.address || '').trim(),
    cardNumber,
    finalLimit,
    finalDueDay,
    String(custRow?.notes || '').trim()
  );

  return db.prepare('SELECT * FROM belafarma_cards WHERE id = ?').get(info.lastInsertRowid);
}

async function resolveDigifarmaClienteId(db, {
  card = null,
  cardId = null,
  customerId = null,
  digifarmaClienteId = null,
  customerName = '',
  customerCpf = ''
} = {}, queryDigifarmaFn = queryDigifarma) {
  let localCard = card;
  if (!localCard && cardId) {
    localCard = findCard(db, cardId);
  }
  if (!localCard && customerId) {
    localCard = db.prepare('SELECT * FROM belafarma_cards WHERE customer_id = ?').get(String(customerId)) || null;
  }

  const candidateId =
    parseSafeDigifarmaId(digifarmaClienteId) ||
    parseSafeDigifarmaId(localCard?.digifarma_cliente_id) ||
    parseSafeDigifarmaId(customerId) ||
    parseSafeDigifarmaId(localCard?.customer_id);

  let found = null;

  // 1. Por CLIENTE_ID numérico direto (apenas INT32 válido 1..2147483647)
  if (candidateId && candidateId >= 1 && candidateId <= MAX_FIREBIRD_INT32) {
    const rows = await queryDigifarmaFn(
      'SELECT FIRST 1 CLIENTE_ID, CLIENTE, CLI_DIA_PAGAMENTO FROM CLIENTES WHERE CLIENTE_ID = ?',
      [candidateId],
      5000
    );
    if (rows && rows.length > 0) found = rows[0];
  }

  // 2. Por CPF limpo (>= 11 dígitos)
  const cleanCpf = sanitizeDigits(customerCpf || localCard?.cpf || '');
  if (!found && cleanCpf.length >= 11) {
    const rows = await queryDigifarmaFn(
      'SELECT FIRST 10 CLIENTE_ID, CLIENTE, CLI_CPF, CLI_DIA_PAGAMENTO FROM CLIENTES WHERE CLI_CPF CONTAINING ?',
      [cleanCpf.slice(-6)],
      5000
    );
    if (Array.isArray(rows)) {
      found = rows.find(r => sanitizeDigits(r.CLI_CPF) === cleanCpf) || null;
    }
  }

  // 3. Por nome exato (uppercase trimmed) ou match inteligente por primeiro nome/tokens
  const cleanName = String(customerName || localCard?.customer_name || '').trim().toUpperCase();
  if (!found && cleanName) {
    const rows = await queryDigifarmaFn(
      'SELECT FIRST 1 CLIENTE_ID, CLIENTE, CLI_DIA_PAGAMENTO FROM CLIENTES WHERE UPPER(TRIM(CLIENTE)) = ?',
      [cleanName],
      5000
    );
    if (rows && rows.length > 0) found = rows[0];
  }

  if (!found && cleanName && !isGenericOrNoiseCustomerName(cleanName)) {
    const tokens = extractSignificantNameTokens(cleanName);
    const firstToken = tokens[0];
    if (firstToken && firstToken.length >= 3) {
      const dfCandidates = await queryDigifarmaFn(
        'SELECT FIRST 25 CLIENTE_ID, CLIENTE, CLI_CPF, CLI_DIA_PAGAMENTO FROM CLIENTES WHERE UPPER(CLIENTE) STARTING WITH ?',
        [firstToken],
        5000
      );
      if (Array.isArray(dfCandidates) && dfCandidates.length > 0) {
        found = findUniqueByNameTokens(cleanName, dfCandidates, {
          getName: c => c.CLIENTE,
          allowSingleToken: tokens.length === 1 && firstToken.length >= 4
        });
      }
    }
  }

  if (!found || !found.CLIENTE_ID) {
    return null;
  }

  const resolvedId = Number(found.CLIENTE_ID);
  if (localCard && !parseSafeDigifarmaId(localCard.digifarma_cliente_id)) {
    try {
      db.prepare("UPDATE belafarma_cards SET digifarma_cliente_id = ?, updated_at = datetime('now', 'localtime') WHERE id = ?")
        .run(resolvedId, localCard.id);
    } catch (_) {}
  }

  return {
    clienteId: resolvedId,
    clienteNome: String(found.CLIENTE || cleanName || 'Cliente').trim().toUpperCase(),
    cliDiaPagamento: found.CLI_DIA_PAGAMENTO ? Number(found.CLI_DIA_PAGAMENTO) : null
  };
}

async function insertItemsIntoDigifarmaFichario(db, {
  clienteId,
  clienteNome = '',
  phone = '',
  vendaNotaId = null,
  items = [],
  totalCrediarioAmount = 0,
  buyerName = '',
  purchaseDateYMD = '',
  dueDateYMD = ''
} = {}, queryDigifarmaFn = queryDigifarma) {
  if (!clienteId || Number(clienteId) <= 0) {
    throw new Error('CLIENTE_ID do Digifarma é obrigatório para gravar no FICHARIO.');
  }
  ensureCrediarioUnifiedSchema(db);

  const pDate = toLocalDateYMD(purchaseDateYMD) || toLocalDateYMD(new Date());
  const dDate = toLocalDateYMD(dueDateYMD) || addDaysYMD(pDate, 30);
  const targetTotal = round2(totalCrediarioAmount);

  let normalized = (Array.isArray(items) && items.length > 0 ? items : [
    {
      itemVendaId: null,
      produtoId: null,
      productName: 'COMPRA CREDIARIO',
      quantity: 1,
      unitPrice: targetTotal > 0 ? targetTotal : 0
    }
  ]).map((it, idx) => {
    const rawProdId = parseInt(it.produtoId ?? it.product_code ?? it.code, 10);
    const produtoId = !isNaN(rawProdId) && rawProdId > 0 ? rawProdId : null;
    const qty = Math.max(0.001, Number(it.quantity) || 1);
    const unitPrice = Math.max(0, round2(it.unitPrice ?? it.unit_price ?? 0));
    return {
      itemVendaId: it.itemVendaId ?? (vendaNotaId ? idx + 1 : null),
      produtoId,
      productName: String(it.productName || it.product_name || it.description || it.name || (produtoId ? `Produto #${produtoId}` : 'ANOTACAO CREDIARIO')).trim(),
      quantity: qty,
      unitPrice,
      lineDiscount: 0
    };
  });

  // Garantir que a soma líquida no FICHARIO (qty * unitPrice - lineDiscount) bata exato com totalCrediarioAmount
  if (targetTotal > 0) {
    let grossTotal = round2(normalized.reduce((acc, it) => acc + round2(it.quantity * it.unitPrice), 0));
    if (grossTotal <= 0) {
      normalized = [{
        itemVendaId: normalized[0]?.itemVendaId ?? null,
        produtoId: normalized[0]?.produtoId ?? null,
        productName: normalized[0]?.productName || 'COMPRA CREDIARIO',
        quantity: 1,
        unitPrice: targetTotal,
        lineDiscount: 0
      }];
      grossTotal = targetTotal;
    }

    if (grossTotal > targetTotal + 0.004) {
      const totalDiscount = round2(grossTotal - targetTotal);
      let allocated = 0;
      for (let i = 0; i < normalized.length; i++) {
        const lineGross = round2(normalized[i].quantity * normalized[i].unitPrice);
        let share = i === normalized.length - 1
          ? round2(totalDiscount - allocated)
          : round2((lineGross / grossTotal) * totalDiscount);
        share = Math.max(0, Math.min(lineGross, share));
        normalized[i].lineDiscount = share;
        allocated = round2(allocated + share);
      }
    } else if (grossTotal < targetTotal - 0.004) {
      const factor = targetTotal / grossTotal;
      for (let i = 0; i < normalized.length; i++) {
        normalized[i].unitPrice = round2(normalized[i].unitPrice * factor);
      }
      const adjustedGross = round2(normalized.reduce((acc, it) => acc + round2(it.quantity * it.unitPrice), 0));
      const diff = round2(targetTotal - adjustedGross);
      if (Math.abs(diff) > 0.004) {
        const last = normalized[normalized.length - 1];
        if (Math.abs(last.quantity - 1) <= 0.001) {
          last.unitPrice = Math.max(0, round2(last.unitPrice + diff));
        } else if (diff < 0) {
          last.lineDiscount = Math.min(round2(last.quantity * last.unitPrice), round2(Math.abs(diff)));
        } else {
          normalized.push({
            itemVendaId: vendaNotaId ? normalized.length + 1 : null,
            produtoId: null,
            productName: 'AJUSTE CREDIARIO',
            quantity: 1,
            unitPrice: diff,
            lineDiscount: 0
          });
        }
      }
    }
  }

  const comprador20 = String(buyerName || clienteNome || '').trim().toUpperCase().slice(0, 20);
  const cleanPhone = sanitizeDigits(phone);
  const ficharioIds = [];

  const insertCacheStmt = db.prepare(`
    INSERT OR REPLACE INTO digifarma_crediario_cache (
      id, cliente_id, cliente_nome, telefone, valor, data_compra, data_vencimento,
      venda_nota_id, produto_id, produto_nome, apresentacao, quantidade, preco_unitario,
      desconto, comprador, atualizado_em
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, datetime('now', 'localtime'))
  `);

  const insertLabelStmt = db.prepare(`
    INSERT OR REPLACE INTO crediario_fichario_labels (fichario_id, description, created_at)
    VALUES (?, ?, datetime('now', 'localtime'))
  `);

  const insertSql = `
    INSERT INTO FICHARIO (
      FICHARIO_ID, ITEM_VENDA_ID, CLIENTE_ID, FICHARIO_QUANTIDADE, FICHARIO_VALOR,
      FICHARIO_SITUACAO, FICHARIO_COMPRADOR, FICHARIO_VENCIMENTO, FICHARIO_DATACOMPRA,
      VENDA_NOTA_ID, PRODUTO_ID, FICHARIOQTDE_PAGA, FICHARIO_DESCONTO,
      FECHAMENTO_CONV_ID, LOJA_ID, FICHARIO_ME, STATUS_TRANSF, LASTUPDATE,
      INTEGRACAO_ID, FICHARIO_FRETE, FECHAMENTO_CONV_ID_ORIGEM, FICHARIO_FRETE_TOTAL
    ) VALUES (
      ?, ?, ?, ?, ?,
      NULL, ?, CAST(? AS TIMESTAMP), CAST(? AS TIMESTAMP),
      ?, ?, NULL, ?,
      NULL, 0, NULL, 'I', CURRENT_TIMESTAMP,
      NULL, 0, NULL, 0
    )
  `;

  for (const it of normalized) {
    const genRows = await queryDigifarmaFn('SELECT GEN_ID(GEN_FICHARIO, 1) AS NEW_ID FROM RDB$DATABASE', [], 5000);
    const ficharioId = Number(genRows?.[0]?.NEW_ID);
    if (!ficharioId || isNaN(ficharioId)) {
      throw new Error('Falha ao obter GEN_FICHARIO no Digifarma.');
    }

    await queryDigifarmaFn(insertSql, [
      ficharioId,
      it.itemVendaId,
      Number(clienteId),
      it.quantity,
      it.unitPrice,
      comprador20,
      dDate,
      pDate,
      vendaNotaId ? Number(vendaNotaId) : null,
      it.produtoId,
      it.lineDiscount
    ], 8000);

    const lineNet = Math.max(0, round2((it.quantity * it.unitPrice) - it.lineDiscount));
    insertCacheStmt.run(
      String(ficharioId),
      Number(clienteId),
      String(clienteNome || comprador20 || `Cliente #${clienteId}`).trim(),
      cleanPhone,
      lineNet,
      pDate,
      dDate,
      vendaNotaId ? Number(vendaNotaId) : null,
      it.produtoId,
      it.productName,
      it.quantity,
      it.unitPrice,
      it.lineDiscount,
      comprador20
    );

    if (!it.produtoId && it.productName) {
      insertLabelStmt.run(String(ficharioId), it.productName);
    }

    ficharioIds.push(ficharioId);
  }

  return {
    success: true,
    clienteId: Number(clienteId),
    ficharioIds,
    insertedCount: ficharioIds.length
  };
}

// ============================================================================
// Lançamento de Compra e Recebimento no Belinha (+ Baixa Digifarma)
// ============================================================================
function createLocalPurchase(db, {
  cardId,
  amount,
  unitPrice,
  quantity = 1,
  description,
  buyerName = '',
  saleId = '',
  dueDate = '',
  createdBy = 'Balcão',
  bypassLock = false,
  isAnnotation = false
}) {
  const card = findCard(db, cardId);
  if (!card) throw new Error('Conta de crediário não encontrada.');

  const cleanDesc = String(description || '').trim();
  if (isAnnotation && !cleanDesc) {
    throw new Error('Informe a descrição do produto ou anotação.');
  }
  const finalDesc = cleanDesc || 'Compra no Balcão';

  const qty = Math.max(1, Number(quantity) || 1);
  let unitVal = 0;
  let val = 0;
  if (unitPrice !== undefined && unitPrice !== null && Number(unitPrice) > 0) {
    unitVal = round2(unitPrice);
    val = round2(qty * unitVal);
  } else {
    val = round2(amount);
    unitVal = qty > 0 ? round2(val / qty) : val;
  }
  if (val <= 0) throw new Error('Informe um preço/valor válido maior que zero.');

  const config = getCrediarioConfig(db);
  const { dfItems, localPurchases } = getDigifarmaDataForCard(db, card);
  const fin = calculateAccountFinancials(card, dfItems, localPurchases, config);

  const isManuallyBlocked = card.status === 'blocked' || card.status === 'blocked_late';
  if ((isAnnotation ? isManuallyBlocked : fin.isBlocked) && !bypassLock) {
    throw new Error('Cliente está com o crediário bloqueado. Apenas Administrador pode liberar.');
  }
  const exceededLimit = val > fin.availableCredit;
  if (!isAnnotation && exceededLimit && !bypassLock) {
    throw new Error(`Limite insuficiente. Disponível: ${formatCurrency(fin.availableCredit)}.`);
  }

  const todayYMD = toLocalDateYMD(new Date());
  const computedDue = dueDate
    ? toLocalDateYMD(dueDate)
    : (card.due_day_mode === 'fixed'
      ? computeFixedDueDate(todayYMD, card.due_day, card.closing_offset_days || 10)
      : addDaysYMD(todayYMD, 30));

  const id = `lp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const itemsJson = JSON.stringify([
    {
      productName: finalDesc,
      description: finalDesc,
      quantity: qty,
      unitPrice: unitVal,
      amount: val
    }
  ]);

  db.prepare(`
    INSERT INTO crediario_local_purchases (
      id, card_id, sale_id, buyer_name, description, items_json, amount, paid_amount, status, purchased_at, due_date, created_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'open', datetime('now', 'localtime'), ?, ?)
  `).run(
    id,
    card.id,
    saleId || `BEL-${Date.now().toString().slice(-6)}`,
    String(buyerName || '').trim().toUpperCase(),
    finalDesc,
    itemsJson,
    val,
    computedDue,
    createdBy
  );

  db.prepare("UPDATE belafarma_cards SET used_limit = used_limit + ?, updated_at = datetime('now', 'localtime') WHERE id = ?")
    .run(val, card.id);

  return {
    success: true,
    purchaseId: id,
    description: finalDesc,
    quantity: qty,
    unitPrice: unitVal,
    amount: val,
    newBalance: round2(fin.totalBalance + val),
    dueDate: computedDue,
    exceededLimit
  };
}

async function createPurchaseWithDigifarmaSync(db, params, { queryDigifarmaFn = queryDigifarma } = {}) {
  const resLocal = createLocalPurchase(db, params);
  const card = findCard(db, params.cardId);

  let digifarmaSynced = false;
  let digifarmaFicharioIds = [];
  let digifarmaClienteId = null;
  let digifarmaWarning = null;

  try {
    const resolved = await resolveDigifarmaClienteId(db, {
      card,
      cardId: params.cardId,
      customerId: card?.customer_id,
      digifarmaClienteId: card?.digifarma_cliente_id,
      customerName: card?.customer_name,
      customerCpf: card?.cpf
    }, queryDigifarmaFn);

    if (!resolved || !resolved.clienteId) {
      digifarmaWarning = 'Cliente sem vínculo no Digifarma — lançamento mantido apenas no Belinha.';
    } else {
      digifarmaClienteId = resolved.clienteId;
      const todayYMD = toLocalDateYMD(new Date());
      const dfRes = await insertItemsIntoDigifarmaFichario(db, {
        clienteId: resolved.clienteId,
        clienteNome: resolved.clienteNome || card?.customer_name || '',
        phone: card?.phone || '',
        vendaNotaId: null,
        items: [
          {
            itemVendaId: null,
            produtoId: null,
            productName: resLocal.description,
            quantity: resLocal.quantity,
            unitPrice: resLocal.unitPrice
          }
        ],
        totalCrediarioAmount: resLocal.amount,
        buyerName: params.buyerName || resLocal.description,
        purchaseDateYMD: todayYMD,
        dueDateYMD: resLocal.dueDate
      }, queryDigifarmaFn);

      // Anti-duplicação: já foi espelhado com o FICHARIO_ID oficial no digifarma_crediario_cache
      db.transaction(() => {
        db.prepare('DELETE FROM crediario_local_purchases WHERE id = ?').run(resLocal.purchaseId);
        const updatedCard = findCard(db, card.id);
        if (updatedCard) {
          const config = getCrediarioConfig(db);
          const { dfItems, localPurchases } = getDigifarmaDataForCard(db, updatedCard);
          const finNow = calculateAccountFinancials(updatedCard, dfItems, localPurchases, config);
          db.prepare("UPDATE belafarma_cards SET used_limit = ?, updated_at = datetime('now', 'localtime') WHERE id = ?")
            .run(finNow.principalBalance, updatedCard.id);
        }
      })();

      digifarmaSynced = true;
      digifarmaFicharioIds = dfRes.ficharioIds;
    }
  } catch (errDf) {
    digifarmaWarning = errDf?.message || 'Digifarma indisponível no momento — lançamento mantido no Belinha.';
  }

  return {
    ...resLocal,
    purchaseId: digifarmaSynced && digifarmaFicharioIds.length > 0 ? `df_${digifarmaFicharioIds[0]}` : resLocal.purchaseId,
    digifarmaSynced,
    digifarmaFicharioIds,
    digifarmaClienteId,
    digifarmaWarning
  };
}

async function deleteLocalPurchase(db, { cardId, purchaseId, isAdmin = false, queryDigifarmaFn = queryDigifarma }) {
  const card = findCard(db, cardId);
  if (!card) throw new Error('Conta de crediário não encontrada.');

  const lp = db
    .prepare('SELECT * FROM crediario_local_purchases WHERE id = ? AND card_id = ?')
    .get(String(purchaseId), card.id);

  if (lp) {
    if (lp.status === 'paid' || Number(lp.paid_amount || 0) > 0) {
      throw new Error('Não é possível excluir uma anotação que já possui pagamento.');
    }

    const todayYMD = toLocalDateYMD(new Date());
    const purchaseYMD = toLocalDateYMD(lp.purchased_at);
    if (!isAdmin && purchaseYMD && purchaseYMD !== todayYMD) {
      const err = new Error('Apenas Administradores podem excluir anotações de dias anteriores.');
      err.code = 'FORBIDDEN_DELETE_OLD_PURCHASE';
      throw err;
    }

    db.transaction(() => {
      db.prepare('DELETE FROM crediario_local_purchases WHERE id = ? AND card_id = ?').run(lp.id, card.id);
      db.prepare("UPDATE belafarma_cards SET used_limit = MAX(0, used_limit - ?), updated_at = datetime('now', 'localtime') WHERE id = ?")
        .run(round2(lp.amount || 0), card.id);
    })();

    return { success: true, deletedId: lp.id };
  }

  // Fallback para anotação manual sincronizada no FICHARIO (df_<fichario_id>)
  const dfId = parseSafeDigifarmaId(card.digifarma_cliente_id) || parseSafeDigifarmaId(card.customer_id);
  const rawDfId = String(purchaseId).replace(/^df_/, '');
  if (!dfId || !/^\d+$/.test(rawDfId)) {
    throw new Error('Anotação/compra não encontrada.');
  }

  const dfRow = db
    .prepare('SELECT * FROM digifarma_crediario_cache WHERE id = ? AND cliente_id = ?')
    .get(rawDfId, dfId);
  if (!dfRow) {
    throw new Error('Anotação/compra não encontrada.');
  }
  if (dfRow.venda_nota_id) {
    throw new Error('Compras de venda PDV no Digifarma não podem ser excluídas diretamente; cancele a venda no caixa.');
  }

  const todayYMD = toLocalDateYMD(new Date());
  const dfPurchaseYMD = toLocalDateYMD(dfRow.data_compra);
  if (!isAdmin && dfPurchaseYMD && dfPurchaseYMD !== todayYMD) {
    const err = new Error('Apenas Administradores podem excluir anotações de dias anteriores.');
    err.code = 'FORBIDDEN_DELETE_OLD_PURCHASE';
    throw err;
  }

  await queryDigifarmaFn('DELETE FROM FICHARIO WHERE FICHARIO_ID = ?', [Number(rawDfId)], 5000);
  db.transaction(() => {
    db.prepare('DELETE FROM digifarma_crediario_cache WHERE id = ?').run(rawDfId);
    try {
      db.prepare('DELETE FROM crediario_fichario_labels WHERE fichario_id = ?').run(rawDfId);
    } catch (_) {}
    db.prepare("UPDATE belafarma_cards SET used_limit = MAX(0, used_limit - ?), updated_at = datetime('now', 'localtime') WHERE id = ?")
      .run(round2(dfRow.valor || 0), card.id);
  })();

  return { success: true, deletedId: `df_${rawDfId}` };
}

async function syncCrediarioPaymentToDigifarma(db, {
  clienteId,
  amount,
  paidCharges = 0,
  paymentMethod = 'DINHEIRO',
  isFullSettlement = false,
  selectedDfIds = [],
  skipCash = false
} = {}, queryDigifarmaFn = queryDigifarma) {
  if (!clienteId || Number(clienteId) <= 0) {
    return { synced: false, notApplicable: true, settledPrincipal: 0, settledCount: 0, partialCount: 0 };
  }

  const principalBudget = Math.max(0, round2(amount));
  const chargesVal = Math.max(0, round2(paidCharges));
  if (principalBudget <= 0 && chargesVal <= 0) {
    return { synced: false, notApplicable: true, settledPrincipal: 0, settledCount: 0, partialCount: 0 };
  }

  // 1. Verificar se há CAIXA aberto no Digifarma (não exigido em baixa retroativa sem caixa)
  let caixaId = null;
  let vendedorId = 11;
  if (!skipCash) {
    const caixas = await queryDigifarmaFn(
      'SELECT FIRST 1 CAIXA_ID, OPERADOR_ABERTURA FROM CAIXA WHERE FECHAMENTO IS NULL AND CAIXA_ID > 0 ORDER BY CAIXA_ID DESC',
      [],
      8000
    );
    if (!caixas || caixas.length === 0 || !caixas[0].CAIXA_ID) {
      return {
        synced: false,
        warning: 'Nenhum caixa aberto no Digifarma no momento. Pagamento salvo no Belinha; abra o caixa no Digifarma e confira a baixa.'
      };
    }
    const caixa = caixas[0];
    caixaId = Number(caixa.CAIXA_ID);
    vendedorId = Number(caixa.OPERADOR_ABERTURA || 11);
  }

  // 2. Consultar itens realmente em aberto no FICHARIO do Digifarma
  const dfRows = await queryDigifarmaFn(`
    SELECT
      FICHARIO_ID, PRODUTO_ID, VENDA_NOTA_ID,
      FICHARIO_QUANTIDADE, FICHARIO_VALOR, FICHARIO_DESCONTO, FICHARIO_FRETE,
      FICHARIO_COMPRADOR, FICHARIO_DATACOMPRA, FICHARIO_VENCIMENTO
    FROM FICHARIO
    WHERE CLIENTE_ID = ?
    ORDER BY FICHARIO_DATACOMPRA ASC, FICHARIO_ID ASC
  `, [Number(clienteId)], 8000);

  if (!dfRows || dfRows.length === 0) {
    return { synced: false, notApplicable: true, settledPrincipal: 0, settledCount: 0, partialCount: 0 };
  }

  const computeRowTotal = (row) => {
    const qty = Number(row.FICHARIO_QUANTIDADE || 1);
    const unitVal = Number(row.FICHARIO_VALOR || 0);
    const discount = Number(row.FICHARIO_DESCONTO || 0);
    const freight = Number(row.FICHARIO_FRETE || 0);
    return {
      qty,
      unitVal,
      discount,
      freight,
      lineTotal: Math.max(0, round2((qty * unitVal) - discount + freight))
    };
  };

  let totalOpenDfPrincipal = 0;
  for (const r of dfRows) {
    totalOpenDfPrincipal = round2(totalOpenDfPrincipal + computeRowTotal(r).lineTotal);
  }

  const selectedSet = Array.isArray(selectedDfIds) && selectedDfIds.length > 0
    ? new Set(selectedDfIds.map(id => String(id).replace(/^df_/, '')))
    : null;
  const targetRows = selectedSet
    ? dfRows.filter(r => selectedSet.has(String(r.FICHARIO_ID)))
    : dfRows;

  if (targetRows.length === 0) {
    return { synced: false, notApplicable: true, settledPrincipal: 0, settledCount: 0, partialCount: 0 };
  }

  // 3. Planejar baixa FIFO / parcial exatamente como o Digifarma opera
  let remainingPrincipal = principalBudget;
  let settledPrincipal = 0;
  let settledCount = 0;
  let partialCount = 0;
  const operations = [];

  for (const row of targetRows) {
    const { qty, unitVal, discount, freight, lineTotal } = computeRowTotal(row);
    if (lineTotal <= 0) continue;
    if (!isFullSettlement && remainingPrincipal <= 0.004) break;

    if (isFullSettlement || remainingPrincipal + 0.01 >= lineTotal) {
      const arqUnitVal = (discount > 0 || freight > 0)
        ? round2(lineTotal / (qty || 1))
        : unitVal;
      operations.push({
        mode: 'full',
        row,
        lineTotal,
        paidQty: qty,
        arqUnitVal
      });
      remainingPrincipal = Math.max(0, round2(remainingPrincipal - lineTotal));
      settledPrincipal = round2(settledPrincipal + lineTotal);
      settledCount++;
    } else if (remainingPrincipal > 0.004) {
      const effectiveUnit = qty > 0 ? (lineTotal / qty) : lineTotal;
      const paidQty = effectiveUnit > 0 ? Number((remainingPrincipal / effectiveUnit).toFixed(6)) : 0;
      const remainingQty = Number(Math.max(0, qty - paidQty).toFixed(6));

      if (remainingQty <= 0.0001) {
        const arqUnitVal = (discount > 0 || freight > 0)
          ? round2(lineTotal / (qty || 1))
          : unitVal;
        operations.push({
          mode: 'full',
          row,
          lineTotal,
          paidQty: qty,
          arqUnitVal
        });
        remainingPrincipal = Math.max(0, round2(remainingPrincipal - lineTotal));
        settledPrincipal = round2(settledPrincipal + lineTotal);
        settledCount++;
      } else {
        const ratio = qty > 0 ? (remainingQty / qty) : 0;
        const newDiscount = round2(discount * ratio);
        const newFreight = round2(freight * ratio);
        const newLineTotal = round2(lineTotal - remainingPrincipal);
        const arqUnitVal = (discount > 0 || freight > 0)
          ? round2(effectiveUnit)
          : unitVal;

        operations.push({
          mode: 'partial',
          row,
          paidQty,
          remainingQty,
          newDiscount,
          newFreight,
          newLineTotal,
          arqUnitVal,
          paidAmount: remainingPrincipal
        });
        settledPrincipal = round2(settledPrincipal + remainingPrincipal);
        remainingPrincipal = 0;
        partialCount++;
        break;
      }
    }
  }

  const dfValorPago = round2(settledPrincipal + chargesVal);
  if (operations.length === 0 || dfValorPago <= 0) {
    return { synced: false, notApplicable: true, settledPrincipal: 0, settledCount: 0, partialCount: 0 };
  }

  const todayYMD = toLocalDateYMD(new Date());
  const totalDebitoBefore = round2(totalOpenDfPrincipal + chargesVal);
  const remainingDfAfter = Math.max(0, round2(totalOpenDfPrincipal - settledPrincipal));
  const tipoPagFlag = remainingDfAfter <= 0.01 ? 'T' : 'P';
  const oldestVencYMD = toLocalDateYMD(targetRows[0]?.FICHARIO_VENCIMENTO) || todayYMD;
  const pm = mapPaymentMethodToDigifarmaRecebimento(paymentMethod, dfValorPago);

  // 4. Gravar no Firebird
  let contrecId = null;
  if (!skipCash) {
    const genRes = await queryDigifarmaFn('SELECT GEN_ID(GEN_CONTAS_RECEBIDAS, 1) AS NEW_ID FROM RDB$DATABASE', [], 5000);
    contrecId = Number(genRes?.[0]?.NEW_ID);
    if (!contrecId || isNaN(contrecId)) {
      throw new Error('Falha ao obter GEN_CONTAS_RECEBIDAS no Firebird.');
    }

    await queryDigifarmaFn(`
      INSERT INTO CONTAS_RECEBIDAS (
        CONTREC_ID, CLIENTE_ID, CONTREC_CONVENIO, CONTREC_TOTALDEBITO,
        CONTREC_VALORPAG, CONTREC_NRECIBO, CONTREC_TIPOPAG, CONTREC_DATAPAG,
        CONTREC_VENCIMENTO, CONTREC_VENDEDOR, CAIXA_ID, CONTREC_VALORLIQ,
        DINHEIRO, CHEQUE, CHEQUE_PRE, LOJA_ID, CARTAO,
        VALOR_CORRECAO, REMESSA, ADM_CARTAO_ID, OUTROS, CONVENIO_ID
      ) VALUES (
        ?, ?, NULL, ?,
        ?, NULL, ?, CURRENT_TIMESTAMP,
        ?, ?, ?, ?,
        ?, ?, ?, 0, ?,
        ?, 0, ?, ?, NULL
      )
    `, [
      contrecId,
      Number(clienteId),
      totalDebitoBefore,
      dfValorPago,
      tipoPagFlag,
      oldestVencYMD,
      vendedorId,
      caixaId,
      dfValorPago,
      pm.dinheiro,
      pm.cheque,
      pm.chequePre,
      pm.cartao,
      chargesVal,
      pm.admCartaoId,
      pm.outros
    ], 8000);

    await queryDigifarmaFn(`
      INSERT INTO CONTAS_RECEBIDAS_FPAGTOS (
        CONTAS_RECEBIDAS_FPAGTO_ID, TIPO_PAGAMENTO_ID, CONTREC_ID,
        ORDEM_ID, NSU, PARCELAS, VALOR, BANDEIRA
      ) VALUES (
        GEN_ID(GEN_CONTAS_RECEBIDAS_FPAGTOS, 1), ?, ?,
        1, '', 1, ?, ?
      )
    `, [
      pm.tipoPagamentoId,
      contrecId,
      dfValorPago,
      pm.bandeira
    ], 8000);
  }

  for (const op of operations) {
    const prodId = op.row.PRODUTO_ID && Number(op.row.PRODUTO_ID) > 0 ? Number(op.row.PRODUTO_ID) : null;
    const notaId = op.row.VENDA_NOTA_ID && Number(op.row.VENDA_NOTA_ID) > 0 ? Number(op.row.VENDA_NOTA_ID) : null;
    const comprador20 = String(op.row.FICHARIO_COMPRADOR || '').trim().slice(0, 20);
    const dataCompraYMD = toLocalDateYMD(op.row.FICHARIO_DATACOMPRA) || todayYMD;

    if (!skipCash && contrecId) {
      // NAO chamar GEN_ID para ARQUIVO_MORTO_ID pois a trigger ARQUIVO_MORTOTRIGGER1 ja gera automaticamente
      await queryDigifarmaFn(`
        INSERT INTO ARQUIVO_MORTO (
          ARQUIVO_MORTO_ID, PRODUTO_ID, CLIENTE_ID, ARQ_NOTA, ARQ_QUANTIDADE,
          ARQ_COMPRADOR, ARQ_VALORPAG, OLD_ITEM, ARQ_DATAPAG, ARQ_DATACOMPRA, CONTREC_ID
        ) VALUES (
          0, ?, ?, ?, ?, ?, ?, NULL, CURRENT_DATE, ?, ?
        )
      `, [
        prodId,
        Number(clienteId),
        notaId,
        op.paidQty,
        comprador20,
        op.arqUnitVal,
        dataCompraYMD,
        contrecId
      ], 8000);
    }

    if (op.mode === 'full') {
      await queryDigifarmaFn('DELETE FROM FICHARIO WHERE FICHARIO_ID = ?', [Number(op.row.FICHARIO_ID)], 8000);
    } else {
      await queryDigifarmaFn(`
        UPDATE FICHARIO
        SET FICHARIO_QUANTIDADE = ?, FICHARIO_DESCONTO = ?, FICHARIO_FRETE = ?
        WHERE FICHARIO_ID = ?
      `, [op.remainingQty, op.newDiscount, op.newFreight, Number(op.row.FICHARIO_ID)], 8000);
    }
  }

  if (!skipCash) {
    if (pm.caixaTotalDelta > 0) {
      await queryDigifarmaFn(`
        UPDATE CAIXA
        SET TOTAL_RECEBIMENTO = COALESCE(TOTAL_RECEBIMENTO, 0) + ?,
            RECEB_DINHEIRO = COALESCE(RECEB_DINHEIRO, 0) + ?,
            RECEB_CHEQUE = COALESCE(RECEB_CHEQUE, 0) + ?,
            RECEB_CARTAO = COALESCE(RECEB_CARTAO, 0) + ?,
            RECEB_OUTROS = COALESCE(RECEB_OUTROS, 0) + ?
        WHERE CAIXA_ID = ?
      `, [
        pm.caixaTotalDelta,
        pm.caixaDinheiroDelta,
        pm.caixaChequeDelta,
        pm.caixaCartaoDelta,
        pm.caixaOutrosDelta,
        caixaId
      ], 8000);
    }

    const existingCaixaFp = await queryDigifarmaFn(`
      SELECT FIRST 1 CAIXA_RECEB_FPAGTO_ID
      FROM CAIXA_RECEB_FPAGTOS
      WHERE CAIXA_ID = ? AND TIPO_PAGAMENTO_ID = ? AND COALESCE(BANDEIRA, '') = ?
    `, [caixaId, pm.tipoPagamentoId, pm.bandeira], 5000);

    if (existingCaixaFp && existingCaixaFp.length > 0 && existingCaixaFp[0].CAIXA_RECEB_FPAGTO_ID) {
      await queryDigifarmaFn(
        'UPDATE CAIXA_RECEB_FPAGTOS SET VALOR = COALESCE(VALOR, 0) + ? WHERE CAIXA_RECEB_FPAGTO_ID = ?',
        [dfValorPago, Number(existingCaixaFp[0].CAIXA_RECEB_FPAGTO_ID)],
        5000
      );
    } else {
      await queryDigifarmaFn(`
        INSERT INTO CAIXA_RECEB_FPAGTOS (
          CAIXA_RECEB_FPAGTO_ID, TIPO_PAGAMENTO_ID, CAIXA_ID, BANDEIRA, VALOR
        ) VALUES (
          GEN_ID(GEN_CAIXA_RECEB_FPAGTO, 1), ?, ?, ?, ?
        )
      `, [pm.tipoPagamentoId, caixaId, pm.bandeira, dfValorPago], 5000);
    }

    try {
      await queryDigifarmaFn(`
        UPDATE FLUXO_CAIXA
        SET CONTAS_RECEBIDAS = COALESCE(CONTAS_RECEBIDAS, 0) + ?
        WHERE CAST(DATA AS DATE) = CURRENT_DATE
      `, [dfValorPago], 5000);
    } catch (fluxoErr) {
      console.warn('[Crediário Unificado] Aviso ao atualizar FLUXO_CAIXA:', fluxoErr.message);
    }
  }

  // 5. Espelhar imediatamente no SQLite local (evita espera do sync e mantém integridade)
  db.transaction(() => {
    for (const op of operations) {
      const fId = String(op.row.FICHARIO_ID);
      if (op.mode === 'full') {
        db.prepare('DELETE FROM digifarma_crediario_cache WHERE id = ?').run(fId);
        try {
          db.prepare('DELETE FROM crediario_fichario_labels WHERE fichario_id = ?').run(fId);
        } catch (_) {}
      } else {
        db.prepare(`
          UPDATE digifarma_crediario_cache
          SET quantidade = ?, valor = ?, desconto = ?, atualizado_em = datetime('now', 'localtime')
          WHERE id = ?
        `).run(op.remainingQty, op.newLineTotal, op.newDiscount, fId);
      }
    }

    db.prepare(`
      INSERT OR REPLACE INTO digifarma_crediario_pagamentos_cache (
        contrec_id, cliente_id, total_debito, valor_pago, tipo_pag, data_pag,
        vencimento, dinheiro, cartao, cheque, outros, vendedor, n_recibo, atualizado_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, datetime('now', 'localtime'))
    `).run(
      contrecId,
      Number(clienteId),
      totalDebitoBefore,
      dfValorPago,
      tipoPagFlag,
      todayYMD,
      oldestVencYMD,
      pm.dinheiro,
      pm.cartao,
      pm.cheque,
      pm.outros,
      vendedorId
    );
  })();

  return {
    synced: true,
    contrecId,
    caixaId,
    tipoPagFlag,
    dfValorPago,
    settledPrincipal,
    totalDebitoBefore,
    settledCount,
    partialCount,
    operationsCount: operations.length
  };
}

async function receiveCrediarioPayment(db, {
  cardId,
  amount,
  paymentMethod = 'DINHEIRO',
  waiveInterest = false,
  waivedInterestAmount = 0,
  itemIds = [],
  notes = '',
  operatorName = 'Balcão',
  isAdmin = false,
  skipCash = false,
  queryDigifarmaFn: payloadQueryFn
}, options = {}) {
  const queryDigifarmaFn = options.queryDigifarmaFn || payloadQueryFn || queryDigifarma;
  const card = findCard(db, cardId);
  if (!card) throw new Error('Conta de crediário não encontrada.');

  const payVal = round2(amount);
  const requestedWaive = waiveInterest || Number(waivedInterestAmount || 0) > 0;
  if ((requestedWaive || skipCash) && !isAdmin) {
    throw new Error('FORBIDDEN_WAIVE_INTEREST');
  }
  if (payVal <= 0 && !requestedWaive) {
    throw new Error('Valor do pagamento deve ser maior que zero.');
  }

  const config = getCrediarioConfig(db);
  const { dfItems, localPurchases } = getDigifarmaDataForCard(db, card);
  const fin = calculateAccountFinancials(card, dfItems, localPurchases, config);

  const chargesDue = fin.totalCharges;
  let waivedAmount = 0;
  if (requestedWaive) {
    waivedAmount = Number(waivedInterestAmount) > 0 ? Math.min(chargesDue, round2(waivedInterestAmount)) : chargesDue;
  }
  const effectiveChargesDue = Math.max(0, round2(chargesDue - waivedAmount));
  const totalRequiredToZero = round2(fin.principalBalance + effectiveChargesDue);
  const isFullSettlement = payVal + 0.05 >= totalRequiredToZero && fin.principalBalance > 0;

  let remainingToAllocate = payVal;
  const paidCharges = Math.min(remainingToAllocate, effectiveChargesDue);
  remainingToAllocate = round2(remainingToAllocate - paidCharges);

  const rawItemIds = Array.isArray(itemIds) ? itemIds.map(id => String(id)) : [];
  const selectedDfIds = rawItemIds
    .filter(id => !id.startsWith('local_'))
    .map(id => id.replace(/^df_/, ''))
    .filter(Boolean);
  const selectedLocalIds = new Set(
    rawItemIds
      .filter(id => id.startsWith('local_') || localPurchases.some(lp => String(lp.id) === id))
      .map(id => id.replace(/^local_/, ''))
  );

  const skipLocalBecauseOnlyDfSelected = selectedDfIds.length > 0 && selectedLocalIds.size === 0;

  // 1. Abater compras locais (selecionadas ou FIFO)
  if (!skipLocalBecauseOnlyDfSelected) {
    db.transaction(() => {
      for (const lp of localPurchases) {
        if (lp.status === 'paid' || remainingToAllocate <= 0) continue;
        if (selectedLocalIds.size > 0 && !selectedLocalIds.has(String(lp.id))) continue;
        const openVal = round2(Number(lp.amount) - Number(lp.paid_amount || 0));
        if (openVal <= 0) continue;

        const payOnLp = Math.min(remainingToAllocate, openVal);
        const nextPaid = round2(Number(lp.paid_amount || 0) + payOnLp);
        const nextStatus = nextPaid >= Number(lp.amount) - 0.01 ? 'paid' : 'partial';

        db.prepare('UPDATE crediario_local_purchases SET paid_amount = ?, status = ? WHERE id = ?')
          .run(nextPaid, nextStatus, lp.id);
        remainingToAllocate = round2(remainingToAllocate - payOnLp);
      }
    })();
  }

  // 2. Sincronizar baixa com Digifarma (FICHARIO + CONTAS_RECEBIDAS + ARQUIVO_MORTO + CAIXA)
  let dfId = parseSafeDigifarmaId(card.digifarma_cliente_id)
    || parseSafeDigifarmaId(dfItems[0]?.cliente_id)
    || parseSafeDigifarmaId(card.customer_id);

  let syncedDigifarmaCount = 0;
  let digifarmaSynced = false;
  let digifarmaNotApplicable = false;
  let digifarmaContrecId = null;
  let digifarmaCaixaId = null;
  let digifarmaOfflineWarning = null;

  const hasDfScope = dfItems.length > 0 || Boolean(dfId);
  if (hasDfScope && (remainingToAllocate > 0.004 || (paidCharges > 0 && dfItems.length > 0))) {
    try {
      if (!dfId) {
        const resolvedCli = await resolveDigifarmaClienteId(db, {
          card,
          cardId: card.id,
          customerId: card.customer_id,
          digifarmaClienteId: card.digifarma_cliente_id,
          customerName: card.customer_name,
          customerCpf: card.cpf
        }, queryDigifarmaFn);
        dfId = resolvedCli?.clienteId || null;
      }

      if (dfId) {
        const syncRes = await syncCrediarioPaymentToDigifarma(db, {
          clienteId: dfId,
          amount: remainingToAllocate,
          paidCharges,
          paymentMethod,
          isFullSettlement,
          selectedDfIds,
          skipCash: Boolean(skipCash)
        }, queryDigifarmaFn);

        if (syncRes.synced) {
          digifarmaSynced = true;
          digifarmaContrecId = syncRes.contrecId;
          digifarmaCaixaId = syncRes.caixaId;
          syncedDigifarmaCount = syncRes.settledCount + syncRes.partialCount;
          remainingToAllocate = Math.max(0, round2(remainingToAllocate - syncRes.settledPrincipal));
        } else if (syncRes.notApplicable) {
          digifarmaNotApplicable = true;
        } else if (syncRes.warning) {
          digifarmaOfflineWarning = syncRes.warning;
        }
      } else {
        digifarmaNotApplicable = true;
      }
    } catch (errDf) {
      digifarmaOfflineWarning = errDf?.message || 'Digifarma indisponível no momento.';
    }
  } else {
    digifarmaNotApplicable = true;
  }

  // 3. Registrar pagamento em card_payments e ajustar local_credit_balance + used_limit
  db.transaction(() => {
    const { dfItems: remDf, localPurchases: remLocal } = getDigifarmaDataForCard(db, card);
    const remDfOpenTotal = round2(remDf.reduce((acc, it) => acc + Number(it.valor || 0), 0));

    let nextLocalCredit = round2(Number(card.local_credit_balance || 0) + remainingToAllocate);
    if (remDfOpenTotal <= 0.01) {
      nextLocalCredit = 0;
    } else if (isFullSettlement && remainingToAllocate <= 0.01 && Number(card.local_credit_balance || 0) <= 0.01) {
      nextLocalCredit = 0;
    }

    db.prepare(`
      INSERT INTO card_payments (
        card_id, invoice_id, amount, payment_method, paid_at, origin, notes,
        interest_amount, waived_interest, operator_name, synced_digifarma, is_full_settlement, digifarma_contrec_id
      ) VALUES (?, NULL, ?, ?, datetime('now', 'localtime'), ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      card.id,
      payVal,
      paymentMethod,
      skipCash ? 'AJUSTE_SEM_CAIXA' : 'BALCAO_CAIXA',
      notes || (skipCash ? `Baixa retroativa sem caixa (${paymentMethod})` : (isFullSettlement ? `Quitação total (${paymentMethod})` : `Pagamento balcão (${paymentMethod})`)),
      paidCharges,
      waivedAmount,
      operatorName,
      digifarmaSynced ? 1 : 0,
      isFullSettlement ? 1 : 0,
      digifarmaContrecId || null
    );

    const updatedCardSnapshot = { ...card, local_credit_balance: nextLocalCredit };
    const nextFin = calculateAccountFinancials(updatedCardSnapshot, remDf, remLocal, config);

    db.prepare(`
      UPDATE belafarma_cards
      SET local_credit_balance = ?,
          used_limit = ?,
          status = CASE WHEN status = 'blocked_late' THEN 'active' ELSE status END,
          updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(nextLocalCredit, nextFin.principalBalance, card.id);
  })();

  const updatedStatement = buildClientStatement(db, card.id);
  return {
    success: true,
    isFullSettlement,
    paidAmount: payVal,
    paidCharges,
    waivedInterest: waivedAmount,
    syncedDigifarmaCount,
    digifarmaSynced,
    digifarmaNotApplicable,
    digifarmaContrecId,
    digifarmaCaixaId,
    digifarmaOfflineWarning,
    statement: updatedStatement
  };
}

/**
 * Automações diárias (executadas apenas quando o Administrador ativar os toggles na Aba 3)
 */
async function runUnifiedDailyNotifications(db) {
  const config = getCrediarioConfig(db);
  if (!config.autoNotifyDueDay && !config.autoNotifyOverdue) {
    return { skipped: true, reason: 'Automações de WhatsApp desligadas nas configurações.' };
  }

  const todayYMD = toLocalDateYMD(new Date());
  const { clients } = listUnifiedClients(db);
  const results = { dueSent: 0, overdueSent: 0, errors: 0 };

  for (const c of clients) {
    if (!c.phone || c.principal_balance <= 0) continue;

    try {
      // 1. Lembrete no dia do vencimento
      if (config.autoNotifyDueDay && c.next_due_date === todayYMD) {
        const already = db.prepare(
          "SELECT id FROM crediario_message_log WHERE card_id = ? AND template_type = 'due_reminder' AND date(created_at) = ? AND status = 'sent'"
        ).get(c.id, todayYMD);
        if (!already) {
          const st = buildClientStatement(db, c.id);
          const msg = renderWhatsAppMessage('due_reminder', {
            card: st.card,
            financials: st.financials,
            simpleStatement: st.simpleStatement,
            config
          });
          const res = await sendCrediarioWhatsApp(db, {
            cardId: c.id,
            phone: c.phone,
            templateType: 'due_reminder',
            messageText: msg,
            sentBy: 'Cron Diário'
          });
          if (res.sentViaServer) results.dueSent++;
        }
      }

      // 2. Avisos amigáveis de atraso (D+1, D+3, D+5)
      if (config.autoNotifyOverdue && [1, 3, 5].includes(c.max_days_late)) {
        const already = db.prepare(
          "SELECT id FROM crediario_message_log WHERE card_id = ? AND template_type = 'overdue' AND date(created_at) = ? AND status = 'sent'"
        ).get(c.id, todayYMD);
        if (!already) {
          const st = buildClientStatement(db, c.id);
          const msg = renderWhatsAppMessage('overdue', {
            card: st.card,
            financials: st.financials,
            simpleStatement: st.simpleStatement,
            config
          });
          const res = await sendCrediarioWhatsApp(db, {
            cardId: c.id,
            phone: c.phone,
            templateType: 'overdue',
            messageText: msg,
            sentBy: 'Cron Diário'
          });
          if (res.sentViaServer) results.overdueSent++;
        }
      }
    } catch (_) {
      results.errors++;
    }
  }

  return results;
}

// ============================================================================
// Unificação Automática de Cadastros Duplicados & Reconciliação p/ Digifarma
// ============================================================================
function hasSqliteTable(db, tableName) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(tableName));
  } catch (_) {
    return false;
  }
}

function getActiveDigifarmaClientStats(db) {
  const stats = new Map();
  const ensure = (cid) => {
    if (!stats.has(cid)) stats.set(cid, { itemsCount: 0, paymentsCount: 0 });
    return stats.get(cid);
  };
  try {
    const itemRows = db.prepare('SELECT cliente_id, COUNT(*) AS cnt FROM digifarma_crediario_cache WHERE cliente_id IS NOT NULL GROUP BY cliente_id').all();
    for (const r of itemRows) {
      const id = parseSafeDigifarmaId(r.cliente_id);
      if (id) ensure(id).itemsCount = Number(r.cnt || 0);
    }
  } catch (_) {}
  try {
    const payRows = db.prepare('SELECT cliente_id, COUNT(*) AS cnt FROM digifarma_crediario_pagamentos_cache WHERE cliente_id IS NOT NULL GROUP BY cliente_id').all();
    for (const r of payRows) {
      const id = parseSafeDigifarmaId(r.cliente_id);
      if (id) ensure(id).paymentsCount = Number(r.cnt || 0);
    }
  } catch (_) {}
  return stats;
}

function canSafelyMergeRecords(dup, canon, activeStatsMap, { allowDifferentPhone = false, allowDifferentDfId = false } = {}) {
  if (!dup || !canon || String(dup.id) === String(canon.id)) return false;

  const cpfDup = sanitizeDigits(dup.cpf);
  const cpfCanon = sanitizeDigits(canon.cpf);
  if (cpfDup.length >= 11 && cpfCanon.length >= 11 && cpfDup !== cpfCanon) {
    return false;
  }

  const dfDup = parseSafeDigifarmaId(dup.dfId);
  const dfCanon = parseSafeDigifarmaId(canon.dfId);
  const sameCpf = cpfDup.length >= 11 && cpfDup === cpfCanon;
  const sameDfId = Boolean(dfDup && dfCanon && dfDup === dfCanon);

  if (!sameCpf && !sameDfId) {
    if (isGenericOrNoiseCustomerName(dup.name) || isGenericOrNoiseCustomerName(canon.name)) {
      return false;
    }
  }

  if (!allowDifferentPhone) {
    const brPhoneDup = isRealBrPhone(dup.phone);
    const brPhoneCanon = isRealBrPhone(canon.phone);
    if (brPhoneDup && brPhoneCanon && brPhoneDup !== brPhoneCanon) {
      return false;
    }
  }

  if (!allowDifferentDfId && dfDup && dfCanon && dfDup !== dfCanon) {
    const stDup = activeStatsMap.get(dfDup);
    const stCanon = activeStatsMap.get(dfCanon);
    const dupHasDfActivity = Boolean(stDup && (stDup.itemsCount > 0 || stDup.paymentsCount > 0));
    const canonHasDfActivity = Boolean(stCanon && (stCanon.itemsCount > 0 || stCanon.paymentsCount > 0));
    if (dupHasDfActivity && canonHasDfActivity) {
      return false;
    }
  }

  return true;
}

function findCanonicalMatch(dup, canonicals, activeStatsMap, { allowSingleTokenFromManual = false } = {}) {
  const safePoolStrong = canonicals.filter(c =>
    canSafelyMergeRecords(dup, c, activeStatsMap, { allowDifferentPhone: true })
  );
  const safePoolStrict = canonicals.filter(c =>
    canSafelyMergeRecords(dup, c, activeStatsMap, { allowDifferentPhone: false })
  );
  if (safePoolStrong.length === 0) return null;

  const scoreCanon = (c) => {
    const dfId = parseSafeDigifarmaId(c.dfId);
    const st = dfId ? activeStatsMap.get(dfId) : null;
    const activity = st ? (st.itemsCount * 10 + st.paymentsCount) : 0;
    return (dfId ? 1000 : 0) + activity + (sanitizeDigits(c.cpf).length >= 11 ? 5 : 0);
  };

  // (a) Mesmo digifarma_cliente_id válido
  const dfDup = parseSafeDigifarmaId(dup.dfId);
  if (dfDup) {
    const m = safePoolStrong.filter(c => parseSafeDigifarmaId(c.dfId) === dfDup);
    if (m.length > 0) {
      m.sort((a, b) => scoreCanon(b) - scoreCanon(a) || Number(a.id) - Number(b.id));
      return { match: m[0], reason: 'SAME_DIGIFARMA_ID' };
    }
  }

  // (b) Mesmo CPF (>= 11 dígitos)
  const cpfDup = sanitizeDigits(dup.cpf);
  if (cpfDup.length >= 11) {
    const m = safePoolStrong.filter(c => sanitizeDigits(c.cpf) === cpfDup);
    if (m.length > 0) {
      m.sort((a, b) => scoreCanon(b) - scoreCanon(a));
      return { match: m[0], reason: 'SAME_CPF' };
    }
  }

  // (c) Nome normalizado exato
  const normDup = normalizePersonName(dup.name);
  if (normDup && !isGenericOrNoiseCustomerName(dup.name)) {
    const exact = safePoolStrong.filter(c => normalizePersonName(c.name) === normDup);
    if (exact.length > 0) {
      exact.sort((a, b) => scoreCanon(b) - scoreCanon(a));
      return { match: exact[0], reason: 'EXACT_NORMALIZED_NAME' };
    }
  }

  if (isGenericOrNoiseCustomerName(dup.name)) return null;

  const dupTokens = extractSignificantNameTokens(dup.name);
  if (dupTokens.length === 0) return null;

  // (d) >= 2 tokens significativos todos contidos no canônico e mesmo 1º nome
  if (dupTokens.length >= 2) {
    const tokenMatches = safePoolStrong.filter(c => {
      const cTokens = extractSignificantNameTokens(c.name);
      return cTokens.length > 0 && cTokens[0] === dupTokens[0] && dupTokens.every(t => cTokens.includes(t));
    });
    if (tokenMatches.length === 1) {
      return { match: tokenMatches[0], reason: 'SUBSET_TOKENS' };
    }
    if (tokenMatches.length > 1) {
      const activeOnly = tokenMatches.filter(c => {
        const dfId = parseSafeDigifarmaId(c.dfId);
        const st = dfId ? activeStatsMap.get(dfId) : null;
        return Boolean(st && (st.itemsCount > 0 || st.paymentsCount > 0));
      });
      if (activeOnly.length === 1) {
        return { match: activeOnly[0], reason: 'SUBSET_TOKENS_ACTIVE' };
      }
    }
    return null;
  }

  // (e) Cadastro manual/sem ID Digifarma nem LID com 1º nome único >= 4 letras (somente se não houver conflito de telefone BR)
  if (allowSingleTokenFromManual && dupTokens.length === 1 && dupTokens[0].length >= 4 && safePoolStrict.length > 0) {
    const firstMatches = safePoolStrict.filter(c => {
      const cTokens = extractSignificantNameTokens(c.name);
      return cTokens.length > 0 && cTokens[0] === dupTokens[0];
    });
    if (firstMatches.length === 1) {
      return { match: firstMatches[0], reason: 'UNIQUE_FIRST_TOKEN_MANUAL' };
    }
    if (firstMatches.length > 1) {
      const novoCadastro = firstMatches.filter(c => normalizePersonName(c.name).includes('NOVO CADASTRO'));
      if (novoCadastro.length === 1) {
        return { match: novoCadastro[0], reason: 'FIRST_TOKEN_NOVO_CADASTRO' };
      }
    }
  }

  return null;
}

function mergeNotesPreservingPhone(canonNotes, dupNotes, extraPhone) {
  const parts = [];
  const base = String(canonNotes || '').trim();
  const secondary = String(dupNotes || '').trim();
  if (base) parts.push(base);
  if (secondary && secondary !== base && !base.includes(secondary)) {
    parts.push(secondary);
  }
  if (extraPhone) {
    const tag = `Tel. adicional: ${extraPhone}`;
    const joined = parts.join(' | ');
    if (!joined.includes(extraPhone)) {
      parts.push(tag);
    }
  }
  return parts.join(' | ').trim();
}

function mergeCardIntoTargetTx(db, dup, canonRef) {
  const canon = db.prepare('SELECT * FROM belafarma_cards WHERE id = ?').get(canonRef.id) || canonRef;
  db.prepare('UPDATE crediario_local_purchases SET card_id = ? WHERE card_id = ?').run(canon.id, dup.id);
  db.prepare('UPDATE card_payments SET card_id = ? WHERE card_id = ?').run(canon.id, dup.id);
  db.prepare('UPDATE card_invoices SET card_id = ?, customer_id = COALESCE(?, customer_id) WHERE card_id = ?')
    .run(canon.id, canon.customer_id || null, dup.id);
  db.prepare('UPDATE card_invoice_items SET card_id = ? WHERE card_id = ?').run(canon.id, dup.id);
  db.prepare('UPDATE crediario_message_log SET card_id = ? WHERE card_id = ?').run(canon.id, dup.id);
  if (hasSqliteTable(db, 'card_legal_signatures')) {
    try {
      db.prepare('UPDATE card_legal_signatures SET card_id = ?, customer_id = COALESCE(?, customer_id) WHERE card_id = ?')
        .run(canon.id, canon.customer_id || null, dup.id);
    } catch (_) {}
  }

  const mergedBuyers = Array.from(new Set([
    ...parseAuthorizedBuyers(canon.authorized_buyers),
    ...parseAuthorizedBuyers(dup.authorized_buyers)
  ]));
  const nextLimit = Math.max(Number(canon.credit_limit || 0), Number(dup.credit_limit || 0), 300);
  const nextLocalCredit = round2(Number(canon.local_credit_balance || 0) + Number(dup.local_credit_balance || 0));

  const dupRealPhone = isRealBrPhone(dup.phone) ? sanitizeDigits(dup.phone) : '';
  const canonRealPhone = isRealBrPhone(canon.phone) ? sanitizeDigits(canon.phone) : '';
  const canonPhoneToSave = canonRealPhone ? canon.phone : dupRealPhone;
  const hasSecondaryPhone = Boolean(dupRealPhone && canonRealPhone && isRealBrPhone(dupRealPhone) !== isRealBrPhone(canonRealPhone));
  const canonFixedEmpty = !String(canon.phone_fixed || '').trim();
  const nextPhoneFixed = sanitizeDigits(canon.phone_fixed) || (hasSecondaryPhone && canonFixedEmpty ? dupRealPhone : '') || sanitizeDigits(dup.phone_fixed) || '';
  const extraPhoneNote = hasSecondaryPhone && !canonFixedEmpty ? dupRealPhone : '';
  const nextNotes = mergeNotesPreservingPhone(canon.notes, dup.notes, extraPhoneNote);

  const canonSafeDf = parseSafeDigifarmaId(canon.digifarma_cliente_id);
  const dupSafeDf = parseSafeDigifarmaId(dup.digifarma_cliente_id);
  const nextDfId = canonSafeDf || dupSafeDf || null;

  db.prepare(`
    UPDATE belafarma_cards
    SET digifarma_cliente_id = ?,
        cpf = COALESCE(NULLIF(TRIM(cpf), ''), NULLIF(?, '')),
        phone = COALESCE(NULLIF(TRIM(phone), ''), ?),
        phone_fixed = ?,
        nickname = COALESCE(NULLIF(TRIM(nickname), ''), ?),
        address = COALESCE(NULLIF(TRIM(address), ''), ?),
        notes = ?,
        authorized_buyers = ?,
        credit_limit = ?,
        local_credit_balance = ?,
        updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(
    nextDfId,
    sanitizeDigits(dup.cpf) || null,
    canonPhoneToSave || '',
    nextPhoneFixed,
    String(dup.nickname || '').trim(),
    String(dup.address || '').trim(),
    nextNotes,
    JSON.stringify(mergedBuyers),
    nextLimit,
    nextLocalCredit,
    canon.id
  );

  db.prepare('DELETE FROM belafarma_cards WHERE id = ?').run(dup.id);

  const refreshed = db.prepare('SELECT * FROM belafarma_cards WHERE id = ?').get(canon.id);
  if (refreshed) {
    const cfg = getCrediarioConfig(db);
    const { dfItems, localPurchases } = getDigifarmaDataForCard(db, refreshed);
    const finNow = calculateAccountFinancials(refreshed, dfItems, localPurchases, cfg);
    db.prepare('UPDATE belafarma_cards SET used_limit = ? WHERE id = ?').run(finNow.principalBalance, refreshed.id);
  }
}

function mergeCustomerIntoTargetTx(db, dup, canonRef) {
  const canon = db.prepare('SELECT * FROM customers WHERE id = ?').get(String(canonRef.id)) || canonRef;
  if (hasSqliteTable(db, 'sales')) {
    try {
      db.prepare(`
        UPDATE sales
        SET customer_id = ?,
            customer_name = CASE
              WHEN customer_name IS NULL OR TRIM(customer_name) = '' OR UPPER(TRIM(customer_name)) = UPPER(TRIM(?))
              THEN ?
              ELSE customer_name
            END
        WHERE customer_id = ?
      `).run(String(canon.id), String(dup.name || ''), String(canon.name || ''), String(dup.id));
    } catch (_) {}
  }
  const tableUpdates = [
    ['customer_debts', 'customerId'],
    ['belafarma_cards', 'customer_id'],
    ['card_invoices', 'customer_id'],
    ['card_legal_signatures', 'customer_id'],
    ['pre_sales', 'customer_id'],
    ['appointments', 'customerId'],
    ['message_log', 'customerId'],
    ['whatsapp_product_history', 'customer_id'],
    ['customer_recipes', 'customer_id'],
    ['customer_address_history', 'customer_id'],
    ['nfc_loyalty_cashback', 'customer_id']
  ];
  for (const [tbl, col] of tableUpdates) {
    if (!hasSqliteTable(db, tbl)) continue;
    try {
      db.prepare(`UPDATE "${tbl}" SET "${col}" = ? WHERE "${col}" = ?`).run(String(canon.id), String(dup.id));
    } catch (_) {}
  }

  const dupBrPhone = isRealBrPhone(dup.phone) ? sanitizeDigits(dup.phone) : '';
  const canonBrPhone = isRealBrPhone(canon.phone) ? sanitizeDigits(canon.phone) : '';
  const nextPhone = canonBrPhone ? canon.phone : (dupBrPhone || canon.phone || null);
  const extraPhoneNote = Boolean(dupBrPhone && canonBrPhone && isRealBrPhone(dupBrPhone) !== isRealBrPhone(canonBrPhone)) ? dupBrPhone : '';
  const nextNotes = mergeNotesPreservingPhone(canon.notes, dup.notes, extraPhoneNote);
  const nextLimit = Math.max(Number(canon.creditLimit || 0), Number(dup.creditLimit || 0));

  try {
    db.prepare(`
      UPDATE customers
      SET cpf = COALESCE(NULLIF(TRIM(cpf), ''), NULLIF(?, '')),
          phone = COALESCE(NULLIF(TRIM(phone), ''), ?),
          email = COALESCE(NULLIF(TRIM(email), ''), ?),
          address = COALESCE(NULLIF(TRIM(address), ''), ?),
          notes = ?,
          creditLimit = ?,
          updatedAt = datetime('now', 'localtime')
      WHERE id = ?
    `).run(
      sanitizeDigits(dup.cpf) || null,
      nextPhone,
      dup.email || null,
      dup.address || null,
      nextNotes || null,
      nextLimit,
      String(canon.id)
    );
  } catch (_) {}

  db.prepare('DELETE FROM customers WHERE id = ?').run(String(dup.id));
}

function saveUnifyReport(db, report) {
  try {
    const payload = {
      executedAt: new Date().toISOString(),
      totalMergedCards: Number(report.totalMergedCards || 0),
      totalMergedCustomers: Number(report.totalMergedCustomers || 0),
      sanitizedCards: Array.isArray(report.sanitizedCards) ? report.sanitizedCards : [],
      mergedCards: Array.isArray(report.mergedCards) ? report.mergedCards : [],
      mergedCustomers: Array.isArray(report.mergedCustomers) ? report.mergedCustomers : []
    };
    db.prepare('INSERT OR REPLACE INTO system_settings (key, value) VALUES (?, ?)')
      .run(UNIFY_REPORT_SETTINGS_KEY, JSON.stringify(payload));
  } catch (_) {}
}

function getLastUnifyReport(db) {
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(UNIFY_REPORT_SETTINGS_KEY);
    return row?.value ? JSON.parse(row.value) : null;
  } catch (_) {
    return null;
  }
}

function unifyDuplicateCustomersAndCards(db, { dryRun = false } = {}) {
  ensureCrediarioUnifiedSchema(db);
  const activeStatsMap = getActiveDigifarmaClientStats(db);

  const report = {
    dryRun: Boolean(dryRun),
    sanitizedCards: [],
    mergedCards: [],
    mergedCustomers: [],
    totalMergedCards: 0,
    totalMergedCustomers: 0
  };

  const applyAll = () => {
    // 0. Sanitização inicial de IDs corrompidos (> MAX_FIREBIRD_INT32) e sequestrados
    const cards0 = db.prepare('SELECT * FROM belafarma_cards ORDER BY id ASC').all();
    for (const c of cards0) {
      const safeDf = parseSafeDigifarmaId(c.digifarma_cliente_id);
      const hasCorruptDf = c.digifarma_cliente_id !== null && c.digifarma_cliente_id !== undefined && !safeDf;
      const safeCustDf = parseSafeDigifarmaId(c.customer_id);

      let restoredDf = safeDf;
      if (safeCustDf && safeDf && safeCustDf !== safeDf) {
        const custStats = activeStatsMap.get(safeCustDf);
        const dfStats = activeStatsMap.get(safeDf);
        const custActive = Boolean(custStats && (custStats.itemsCount > 0 || custStats.paymentsCount > 0));
        const dfActive = Boolean(dfStats && (dfStats.itemsCount > 0 || dfStats.paymentsCount > 0));
        if (custActive && !dfActive) {
          restoredDf = safeCustDf;
        }
      }

      if (hasCorruptDf || (restoredDf && restoredDf !== safeDf)) {
        report.sanitizedCards.push({
          cardId: c.id,
          name: c.customer_name,
          previousDfId: c.digifarma_cliente_id,
          newDfId: hasCorruptDf ? (safeCustDf || null) : restoredDf
        });
        if (!dryRun) {
          db.prepare("UPDATE belafarma_cards SET digifarma_cliente_id = ?, updated_at = datetime('now', 'localtime') WHERE id = ?")
            .run(hasCorruptDf ? (safeCustDf || null) : restoredDf, c.id);
        }
      }
    }

    // 1. FASE A — Unificar belafarma_cards duplicados
    const allCards = db.prepare('SELECT * FROM belafarma_cards ORDER BY id ASC').all().map(c => ({
      ...c,
      name: c.customer_name,
      dfId: parseSafeDigifarmaId(c.digifarma_cliente_id) || parseSafeDigifarmaId(c.customer_id)
    }));

    const scoreCardCanon = (c) => {
      const st = c.dfId ? activeStatsMap.get(c.dfId) : null;
      const dfAct = st ? (st.itemsCount * 20 + st.paymentsCount * 5) : 0;
      return (c.dfId ? 1000 : 0) + dfAct + (parseSafeDigifarmaId(c.digifarma_cliente_id) ? 100 : 0) + (sanitizeDigits(c.cpf).length >= 11 ? 10 : 0);
    };

    const sortedCards = [...allCards].sort((a, b) => scoreCardCanon(b) - scoreCardCanon(a) || a.id - b.id);
    const canonicalCards = [];
    const cardMerges = [];

    for (const cand of sortedCards) {
      if (canonicalCards.length === 0) {
        canonicalCards.push(cand);
        continue;
      }
      const isManualOrUnlinked = !cand.dfId && !(sanitizeDigits(cand.phone).length >= 14 && !String(cand.phone).startsWith('55'));
      const res = findCanonicalMatch(cand, canonicalCards, activeStatsMap, {
        allowSingleTokenFromManual: isManualOrUnlinked
      });
      if (res && res.match) {
        cardMerges.push({ dup: cand, canon: res.match, reason: res.reason });
      } else {
        canonicalCards.push(cand);
      }
    }

    for (const { dup, canon, reason } of cardMerges) {
      report.mergedCards.push({
        fromCardId: dup.id,
        fromName: dup.customer_name,
        fromCustomerId: dup.customer_id,
        toCardId: canon.id,
        toName: canon.customer_name,
        toDigifarmaClienteId: canon.dfId || null,
        reason
      });

      if (!dryRun) {
        mergeCardIntoTargetTx(db, dup, canon);
      }
    }

    // 2. FASE B — Unificar customers duplicados (inclui cadastros manuais, PDV, Central e WhatsApp com telefone BR real)
    if (hasSqliteTable(db, 'customers')) {
      const currentCards = db.prepare('SELECT id, customer_id, digifarma_cliente_id FROM belafarma_cards').all();
      const cardDfByCustId = new Map();
      for (const cc of currentCards) {
        const sDf = parseSafeDigifarmaId(cc.digifarma_cliente_id);
        if (cc.customer_id && sDf) cardDfByCustId.set(String(cc.customer_id), sDf);
      }

      const rawCustomers = db.prepare('SELECT * FROM customers ORDER BY createdAt ASC, id ASC').all().map(c => {
        const safeId = parseSafeDigifarmaId(c.id);
        const safeCustDf = safeId || cardDfByCustId.get(String(c.id)) || parseSafeDigifarmaId(c.digifarma_id);
        const isLidPhone = Boolean(c.whatsapp_lid) || (sanitizeDigits(c.phone).length >= 14 && !String(c.phone).startsWith('55'));
        return {
          ...c,
          dfId: safeCustDf,
          isLidPhone,
          isCanonicalSource: Boolean(safeId || cardDfByCustId.has(String(c.id)))
        };
      });

      const scoreCustomerCanon = (c) => {
        const st = c.dfId ? activeStatsMap.get(c.dfId) : null;
        const dfAct = st ? (st.itemsCount * 20 + st.paymentsCount * 5) : 0;
        return (c.isCanonicalSource ? 2000 : 0) + (c.dfId ? 1000 : 0) + dfAct + (sanitizeDigits(c.cpf).length >= 11 ? 10 : 0) + (extractSignificantNameTokens(c.name).length >= 2 ? 5 : 0);
      };

      const sortedCustomers = [...rawCustomers].sort((a, b) => scoreCustomerCanon(b) - scoreCustomerCanon(a) || String(a.id).localeCompare(String(b.id)));
      const canonicalCusts = [];
      const custMerges = [];

      for (const cand of sortedCustomers) {
        if (canonicalCusts.length === 0) {
          canonicalCusts.push(cand);
          continue;
        }
        const allowSingleToken = !cand.isLidPhone && !cand.dfId;

        const res = findCanonicalMatch(cand, canonicalCusts, activeStatsMap, {
          allowSingleTokenFromManual: allowSingleToken
        });

        if (res && res.match) {
          // Proteção adicional: só mesclar dois IDs numéricos Digifarma se o duplicado estiver 100% vazio
          if (parseSafeDigifarmaId(cand.id) && parseSafeDigifarmaId(res.match.id)) {
            const stCand = activeStatsMap.get(Number(cand.id));
            const candHasDf = Boolean(stCand && (stCand.itemsCount > 0 || stCand.paymentsCount > 0));
            const candDebts = hasSqliteTable(db, 'customer_debts')
              ? db.prepare('SELECT COUNT(*) as n FROM customer_debts WHERE customerId = ?').get(String(cand.id)).n
              : 0;
            const candSales = hasSqliteTable(db, 'sales')
              ? db.prepare('SELECT COUNT(*) as n FROM sales WHERE customer_id = ?').get(String(cand.id)).n
              : 0;
            if (candHasDf || candDebts > 0 || candSales > 0) {
              canonicalCusts.push(cand);
              continue;
            }
          }
          custMerges.push({ dup: cand, canon: res.match, reason: res.reason });
        } else {
          canonicalCusts.push(cand);
        }
      }

      for (const { dup, canon, reason } of custMerges) {
        report.mergedCustomers.push({
          fromId: dup.id,
          fromName: dup.name,
          toId: canon.id,
          toName: canon.name,
          reason
        });

        if (!dryRun) {
          mergeCustomerIntoTargetTx(db, dup, canon);
        }
      }
    }
  };

  if (dryRun) {
    applyAll();
  } else {
    db.transaction(applyAll)();
  }

  report.totalMergedCards = report.mergedCards.length;
  report.totalMergedCustomers = report.mergedCustomers.length;

  if (!dryRun && (report.totalMergedCards > 0 || report.totalMergedCustomers > 0 || report.sanitizedCards.length > 0)) {
    saveUnifyReport(db, report);
  }

  return report;
}

function summarizePairCandidateReasons(a, b) {
  const dfA = parseSafeDigifarmaId(a.dfId);
  const dfB = parseSafeDigifarmaId(b.dfId);
  const cpfA = sanitizeDigits(a.cpf);
  const cpfB = sanitizeDigits(b.cpf);
  const brA = isRealBrPhone(a.phone);
  const brB = isRealBrPhone(b.phone);
  const tokA = extractSignificantNameTokens(a.name);
  const tokB = extractSignificantNameTokens(b.name);

  if (dfA && dfB && dfA !== dfB) {
    return {
      reasonCode: 'BOTH_IN_DIGIFARMA_SAME_NAME',
      reasonLabel: 'Mesmo 1º nome (ambos cadastrados no Digifarma)',
      bothInDigifarma: true
    };
  }
  if (cpfA.length >= 11 && cpfA === cpfB) {
    return { reasonCode: 'SAME_CPF', reasonLabel: 'Mesmo CPF', bothInDigifarma: false };
  }
  if (brA && brB && brA === brB) {
    return { reasonCode: 'SAME_PHONE', reasonLabel: 'Mesmo telefone', bothInDigifarma: false };
  }
  if (brA && brB && brA !== brB) {
    return { reasonCode: 'SIMILAR_NAME_DIFF_PHONE', reasonLabel: 'Nome semelhante com telefones diferentes', bothInDigifarma: false };
  }
  if (tokA.length > 0 && tokB.length > 0 && tokA[0] === tokB[0]) {
    return { reasonCode: 'SAME_FIRST_NAME', reasonLabel: 'Mesmo 1º nome (revisar manualmente)', bothInDigifarma: false };
  }
  return { reasonCode: 'SIMILAR_RECORD', reasonLabel: 'Possível duplicidade', bothInDigifarma: false };
}

function listDuplicateCandidates(db) {
  ensureCrediarioUnifiedSchema(db);
  const autoReport = unifyDuplicateCustomersAndCards(db, { dryRun: true });
  const activeStatsMap = getActiveDigifarmaClientStats(db);
  const lastUnifyReport = getLastUnifyReport(db);

  const openByDfCli = new Map();
  try {
    for (const r of db.prepare('SELECT cliente_id, COALESCE(SUM(valor), 0) AS total FROM digifarma_crediario_cache GROUP BY cliente_id').all()) {
      const id = parseSafeDigifarmaId(r.cliente_id);
      if (id) openByDfCli.set(id, round2(r.total));
    }
  } catch (_) {}

  const openByCardId = new Map();
  try {
    for (const r of db.prepare("SELECT card_id, COALESCE(SUM(amount - COALESCE(paid_amount, 0)), 0) AS total FROM crediario_local_purchases WHERE status != 'paid' GROUP BY card_id").all()) {
      openByCardId.set(Number(r.card_id), round2(r.total));
    }
  } catch (_) {}

  const autoCardFromIds = new Set(autoReport.mergedCards.map(m => Number(m.fromCardId)));
  const rawCards = db.prepare('SELECT * FROM belafarma_cards ORDER BY customer_name ASC, id ASC').all();
  const cardsList = rawCards.map(c => {
    const dfId = parseSafeDigifarmaId(c.digifarma_cliente_id) || parseSafeDigifarmaId(c.customer_id);
    const dfOpen = dfId ? (openByDfCli.get(dfId) || 0) : 0;
    const localOpen = openByCardId.get(Number(c.id)) || 0;
    const principalBalance = Math.max(0, round2(dfOpen + localOpen - Number(c.local_credit_balance || 0)));
    const st = dfId ? activeStatsMap.get(dfId) : null;
    const score = (dfId ? 1000 : 0) + (st ? st.itemsCount * 20 + st.paymentsCount * 5 : 0) + (sanitizeDigits(c.cpf).length >= 11 ? 15 : 0) + (principalBalance > 0 ? 10 : 0);
    return {
      id: Number(c.id),
      customer_id: c.customer_id ? String(c.customer_id) : null,
      digifarma_cliente_id: dfId,
      dfId,
      name: String(c.customer_name || '').trim(),
      nickname: String(c.nickname || '').trim(),
      cpf: String(c.cpf || '').trim(),
      phone: String(c.phone || '').trim(),
      principal_balance: principalBalance,
      credit_limit: Number(c.credit_limit || 0),
      df_items_count: st ? st.itemsCount : 0,
      df_payments_count: st ? st.paymentsCount : 0,
      score
    };
  });

  const buildSuggestedPairs = (items, autoExcludedIds, { minTokenLen = 3, existingCardPairCustKeys = null } = {}) => {
    const pairs = [];
    const seen = new Set();
    const eligible = items.filter(it => !autoExcludedIds.has(String(it.id)) && !isGenericOrNoiseCustomerName(it.name));

    for (let i = 0; i < eligible.length; i++) {
      const a = eligible[i];
      const cpfA = sanitizeDigits(a.cpf);
      const brA = isRealBrPhone(a.phone);
      const tokA = extractSignificantNameTokens(a.name);

      for (let j = i + 1; j < eligible.length; j++) {
        const b = eligible[j];
        const cpfB = sanitizeDigits(b.cpf);
        const brB = isRealBrPhone(b.phone);
        if (cpfA.length >= 11 && cpfB.length >= 11 && cpfA !== cpfB) continue;

        const tokB = extractSignificantNameTokens(b.name);
        const sameDf = Boolean(a.dfId && b.dfId && a.dfId === b.dfId);
        const sameCpf = cpfA.length >= 11 && cpfA === cpfB;
        const samePhone = Boolean(brA && brB && brA === brB);
        const sameFirstToken = Boolean(
          tokA.length > 0 &&
          tokB.length > 0 &&
          tokA[0] === tokB[0] &&
          tokA[0].length >= minTokenLen
        );

        if (!sameDf && !sameCpf && !samePhone && !sameFirstToken) continue;

        const [first, second] = a.score >= b.score ? [a, b] : [b, a];
        const source = second;
        const target = first;

        if (existingCardPairCustKeys && source.id && target.id) {
          const ck = [String(source.id), String(target.id)].sort().join('|');
          if (existingCardPairCustKeys.has(ck)) continue;
        }

        const pairKey = `${source.id}|${target.id}`;
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);

        const meta = summarizePairCandidateReasons(source, target);
        pairs.push({
          key: pairKey,
          source,
          target,
          reasonCode: meta.reasonCode,
          reasonLabel: meta.reasonLabel,
          bothInDigifarma: meta.bothInDigifarma
        });
      }
    }

    return pairs;
  };

  const suggestedCardPairs = buildSuggestedPairs(
    cardsList,
    new Set(Array.from(autoCardFromIds).map(String)),
    { minTokenLen: 3 }
  );

  const cardPairCustKeys = new Set();
  for (const p of suggestedCardPairs) {
    if (p.source.customer_id && p.target.customer_id) {
      cardPairCustKeys.add([String(p.source.customer_id), String(p.target.customer_id)].sort().join('|'));
    }
  }

  let customersList = [];
  let suggestedCustomerPairs = [];
  if (hasSqliteTable(db, 'customers')) {
    const cardByCustId = new Map();
    for (const c of cardsList) {
      if (c.customer_id) cardByCustId.set(String(c.customer_id), c);
    }

    const autoCustFromIds = new Set(autoReport.mergedCustomers.map(m => String(m.fromId)));
    const rawCustomers = db.prepare('SELECT * FROM customers ORDER BY name ASC, id ASC').all();
    customersList = rawCustomers
      .filter(c => !isGenericOrNoiseCustomerName(c.name))
      .map(c => {
        const linkedCard = cardByCustId.get(String(c.id));
        const safeId = parseSafeDigifarmaId(c.id);
        const dfId = safeId || linkedCard?.dfId || parseSafeDigifarmaId(c.digifarma_id);
        const isLidPhone = Boolean(c.whatsapp_lid) || (sanitizeDigits(c.phone).length >= 14 && !String(c.phone).startsWith('55'));
        const st = dfId ? activeStatsMap.get(dfId) : null;
        const score = (dfId ? 1000 : 0) + (linkedCard ? 200 : 0) + (st ? st.itemsCount * 20 + st.paymentsCount * 5 : 0) + (sanitizeDigits(c.cpf).length >= 11 ? 15 : 0);
        return {
          id: String(c.id),
          customer_id: String(c.id),
          card_id: linkedCard ? linkedCard.id : null,
          digifarma_cliente_id: dfId,
          dfId,
          name: String(c.name || '').trim(),
          nickname: String(c.nickname || '').trim(),
          cpf: String(c.cpf || '').trim(),
          phone: isLidPhone ? '' : String(c.phone || '').trim(),
          principal_balance: linkedCard ? linkedCard.principal_balance : 0,
          credit_limit: Number(c.creditLimit || linkedCard?.credit_limit || 0),
          source: String(c.source || ''),
          score
        };
      });

    suggestedCustomerPairs = buildSuggestedPairs(
      customersList,
      autoCustFromIds,
      { minTokenLen: 4, existingCardPairCustKeys: cardPairCustKeys }
    );
  }

  const totalAttentionCount =
    autoReport.totalMergedCards +
    autoReport.totalMergedCustomers +
    suggestedCardPairs.length +
    suggestedCustomerPairs.length;

  return {
    autoReport,
    suggestedCardPairs,
    suggestedCustomerPairs,
    cards: cardsList,
    customers: customersList,
    lastUnifyReport,
    totalAttentionCount
  };
}

async function transferDigifarmaClienteData(db, srcDfId, tgtDfId, targetName, queryDigifarmaFn = queryDigifarma) {
  const fromId = parseSafeDigifarmaId(srcDfId);
  const toId = parseSafeDigifarmaId(tgtDfId);
  if (!fromId || !toId || fromId === toId) {
    return { transferred: false, reason: 'IDs do Digifarma inválidos ou iguais.' };
  }

  await queryDigifarmaFn('UPDATE FICHARIO SET CLIENTE_ID = ? WHERE CLIENTE_ID = ?', [toId, fromId], 15000);
  await queryDigifarmaFn('UPDATE CONTAS_RECEBIDAS SET CLIENTE_ID = ? WHERE CLIENTE_ID = ?', [toId, fromId], 15000);
  await queryDigifarmaFn('UPDATE ARQUIVO_MORTO SET CLIENTE_ID = ? WHERE CLIENTE_ID = ?', [toId, fromId], 15000);
  await queryDigifarmaFn('UPDATE CAB_VENDAS SET CLIENTE_ID = ? WHERE CLIENTE_ID = ?', [toId, fromId], 15000);

  const obsText = `UNIFICADO NO CLIENTE #${toId} (${String(targetName || '').trim().toUpperCase()})`.slice(0, 100);
  await queryDigifarmaFn(
    "UPDATE CLIENTES SET CLI_BLOQUEADO = 'S', CLI_INATIVO = 'S', CLI_OBSERVACAO = ? WHERE CLIENTE_ID = ?",
    [obsText, fromId],
    15000
  );

  try {
    db.transaction(() => {
      db.prepare('UPDATE digifarma_crediario_cache SET cliente_id = ? WHERE cliente_id = ?').run(toId, fromId);
      db.prepare('UPDATE digifarma_crediario_pagamentos_cache SET cliente_id = ? WHERE cliente_id = ?').run(toId, fromId);
    })();
  } catch (_) {}

  return { transferred: true, fromClienteId: fromId, toClienteId: toId, obsText };
}

async function mergeCardsManual(
  db,
  {
    sourceCardId,
    targetCardId,
    alsoMergeDigifarma = false,
    forceDifferentCpf = false,
    queryDigifarmaFn = queryDigifarma
  } = {}
) {
  ensureCrediarioUnifiedSchema(db);
  const srcId = Number(sourceCardId);
  const tgtId = Number(targetCardId);
  if (!Number.isInteger(srcId) || !Number.isInteger(tgtId) || srcId <= 0 || tgtId <= 0) {
    throw new Error('IDs de contas de crediário inválidos para unificação.');
  }
  if (srcId === tgtId) {
    throw new Error('Selecione dois cadastros diferentes para unificar.');
  }

  const srcCard = db.prepare('SELECT * FROM belafarma_cards WHERE id = ?').get(srcId);
  const tgtCard = db.prepare('SELECT * FROM belafarma_cards WHERE id = ?').get(tgtId);
  if (!srcCard || !tgtCard) {
    throw new Error('Uma ou ambas as contas de crediário não foram encontradas.');
  }

  const srcCpf = sanitizeDigits(srcCard.cpf);
  const tgtCpf = sanitizeDigits(tgtCard.cpf);
  if (srcCpf.length >= 11 && tgtCpf.length >= 11 && srcCpf !== tgtCpf && !forceDifferentCpf) {
    throw new Error('As duas contas possuem CPFs diferentes. Confirme que são da mesma pessoa antes de forçar a unificação.');
  }

  const srcDfId = parseSafeDigifarmaId(srcCard.digifarma_cliente_id);
  const tgtDfId = parseSafeDigifarmaId(tgtCard.digifarma_cliente_id);

  let digifarmaMerged = false;
  let digifarmaWarning = null;
  let digifarmaDetail = null;

  if (alsoMergeDigifarma && srcDfId && tgtDfId && srcDfId !== tgtDfId) {
    try {
      digifarmaDetail = await transferDigifarmaClienteData(db, srcDfId, tgtDfId, tgtCard.customer_name, queryDigifarmaFn);
      digifarmaMerged = Boolean(digifarmaDetail?.transferred);
    } catch (dfErr) {
      throw new Error(`Falha ao unificar os lançamentos no Digifarma: ${dfErr.message}`);
    }
  } else if (srcDfId && tgtDfId && srcDfId !== tgtDfId && !alsoMergeDigifarma) {
    digifarmaWarning = `Ambos possuem cadastro no Digifarma (#${srcDfId} e #${tgtDfId}), mas você optou por manter o Digifarma separado.`;
  }

  let customerMerged = null;
  db.transaction(() => {
    mergeCardIntoTargetTx(db, srcCard, tgtCard);

    if (
      hasSqliteTable(db, 'customers') &&
      srcCard.customer_id &&
      tgtCard.customer_id &&
      String(srcCard.customer_id) !== String(tgtCard.customer_id)
    ) {
      const otherCardsOnSrcCust = db
        .prepare('SELECT COUNT(*) AS n FROM belafarma_cards WHERE customer_id = ?')
        .get(String(srcCard.customer_id)).n;
      if (otherCardsOnSrcCust === 0) {
        const dupCust = db.prepare('SELECT * FROM customers WHERE id = ?').get(String(srcCard.customer_id));
        const canonCust = db.prepare('SELECT * FROM customers WHERE id = ?').get(String(tgtCard.customer_id));
        if (dupCust && canonCust) {
          mergeCustomerIntoTargetTx(db, dupCust, canonCust);
          customerMerged = { fromId: dupCust.id, toId: canonCust.id };
        }
      }
    }
  })();

  const prev = getLastUnifyReport(db) || { sanitizedCards: [], mergedCards: [], mergedCustomers: [] };
  const updatedMergedCards = [
    {
      fromCardId: srcCard.id,
      fromName: srcCard.customer_name,
      fromCustomerId: srcCard.customer_id,
      toCardId: tgtCard.id,
      toName: tgtCard.customer_name,
      toDigifarmaClienteId: tgtDfId || srcDfId || null,
      reason: digifarmaMerged ? 'MANUAL_WITH_DIGIFARMA' : 'MANUAL'
    },
    ...(Array.isArray(prev.mergedCards) ? prev.mergedCards : [])
  ].slice(0, 100);

  saveUnifyReport(db, {
    sanitizedCards: prev.sanitizedCards || [],
    mergedCards: updatedMergedCards,
    mergedCustomers: customerMerged
      ? [{ fromId: customerMerged.fromId, fromName: srcCard.customer_name, toId: customerMerged.toId, toName: tgtCard.customer_name, reason: 'MANUAL_LINKED_CARD' }, ...(prev.mergedCustomers || [])].slice(0, 100)
      : (prev.mergedCustomers || []),
    totalMergedCards: updatedMergedCards.length,
    totalMergedCustomers: Array.isArray(prev.mergedCustomers) ? prev.mergedCustomers.length : 0
  });

  return {
    merged: {
      entityType: 'card',
      fromId: srcCard.id,
      fromName: srcCard.customer_name,
      toId: tgtCard.id,
      toName: tgtCard.customer_name,
      customerMerged
    },
    digifarmaMerged,
    digifarmaDetail,
    digifarmaWarning
  };
}

async function mergeCustomersManual(
  db,
  {
    sourceCustomerId,
    targetCustomerId,
    alsoMergeDigifarma = false,
    forceDifferentCpf = false,
    queryDigifarmaFn = queryDigifarma
  } = {}
) {
  ensureCrediarioUnifiedSchema(db);
  if (!hasSqliteTable(db, 'customers')) {
    throw new Error('Tabela de clientes indisponível.');
  }

  const srcId = String(sourceCustomerId || '').trim();
  const tgtId = String(targetCustomerId || '').trim();
  if (!srcId || !tgtId) {
    throw new Error('IDs de clientes inválidos para unificação.');
  }
  if (srcId === tgtId) {
    throw new Error('Selecione dois clientes diferentes para unificar.');
  }

  const srcCust = db.prepare('SELECT * FROM customers WHERE id = ?').get(srcId);
  const tgtCust = db.prepare('SELECT * FROM customers WHERE id = ?').get(tgtId);
  if (!srcCust || !tgtCust) {
    throw new Error('Um ou ambos os clientes não foram encontrados.');
  }

  const srcCpf = sanitizeDigits(srcCust.cpf);
  const tgtCpf = sanitizeDigits(tgtCust.cpf);
  if (srcCpf.length >= 11 && tgtCpf.length >= 11 && srcCpf !== tgtCpf && !forceDifferentCpf) {
    throw new Error('Os dois clientes possuem CPFs diferentes. Confirme que são da mesma pessoa antes de forçar a unificação.');
  }

  const srcCard = db.prepare('SELECT * FROM belafarma_cards WHERE customer_id = ?').get(srcId);
  const tgtCard = db.prepare('SELECT * FROM belafarma_cards WHERE customer_id = ?').get(tgtId);

  if (srcCard && tgtCard && Number(srcCard.id) !== Number(tgtCard.id)) {
    return mergeCardsManual(db, {
      sourceCardId: srcCard.id,
      targetCardId: tgtCard.id,
      alsoMergeDigifarma,
      forceDifferentCpf,
      queryDigifarmaFn
    });
  }

  const srcDfId = parseSafeDigifarmaId(srcCust.id) || parseSafeDigifarmaId(srcCard?.digifarma_cliente_id) || parseSafeDigifarmaId(srcCust.digifarma_id);
  const tgtDfId = parseSafeDigifarmaId(tgtCust.id) || parseSafeDigifarmaId(tgtCard?.digifarma_cliente_id) || parseSafeDigifarmaId(tgtCust.digifarma_id);

  let digifarmaMerged = false;
  let digifarmaDetail = null;
  if (alsoMergeDigifarma && srcDfId && tgtDfId && srcDfId !== tgtDfId) {
    digifarmaDetail = await transferDigifarmaClienteData(db, srcDfId, tgtDfId, tgtCust.name, queryDigifarmaFn);
    digifarmaMerged = Boolean(digifarmaDetail?.transferred);
  }

  db.transaction(() => {
    mergeCustomerIntoTargetTx(db, srcCust, tgtCust);
  })();

  const prev = getLastUnifyReport(db) || { sanitizedCards: [], mergedCards: [], mergedCustomers: [] };
  const updatedMergedCustomers = [
    {
      fromId: srcCust.id,
      fromName: srcCust.name,
      toId: tgtCust.id,
      toName: tgtCust.name,
      reason: digifarmaMerged ? 'MANUAL_WITH_DIGIFARMA' : 'MANUAL'
    },
    ...(Array.isArray(prev.mergedCustomers) ? prev.mergedCustomers : [])
  ].slice(0, 100);

  saveUnifyReport(db, {
    sanitizedCards: prev.sanitizedCards || [],
    mergedCards: prev.mergedCards || [],
    mergedCustomers: updatedMergedCustomers,
    totalMergedCards: Array.isArray(prev.mergedCards) ? prev.mergedCards.length : 0,
    totalMergedCustomers: updatedMergedCustomers.length
  });

  return {
    merged: {
      entityType: 'customer',
      fromId: srcCust.id,
      fromName: srcCust.name,
      toId: tgtCust.id,
      toName: tgtCust.name
    },
    digifarmaMerged,
    digifarmaDetail
  };
}

async function reconcilePendingLocalPurchasesToDigifarma(
  db,
  { queryDigifarmaFn = queryDigifarma, minAgeSeconds = 120 } = {}
) {
  if (isReconcilingPending) {
    return {
      checked: 0,
      syncedToDigifarma: 0,
      alreadyInDigifarma: 0,
      skipped: 0,
      busy: true,
      details: []
    };
  }

  isReconcilingPending = true;
  try {
    ensureCrediarioUnifiedSchema(db);
    const pendingRows = db.prepare(`
      SELECT * FROM crediario_local_purchases
      WHERE status != 'paid' AND (amount - COALESCE(paid_amount, 0)) > 0.01
      ORDER BY purchased_at ASC, id ASC
    `).all();

    const summary = {
      checked: pendingRows.length,
      syncedToDigifarma: 0,
      alreadyInDigifarma: 0,
      skipped: 0,
      details: []
    };

    if (pendingRows.length === 0) return summary;

    const hasSalesTbl = hasSqliteTable(db, 'sales');
    const hasSaleItemsTbl = hasSqliteTable(db, 'sale_items');

    for (const lp of pendingRows) {
      try {
        // Carência mínima para compras com horário (evitar corrida enquanto o checkout ainda grava no Digifarma)
        const rawPurchased = String(lp.purchased_at || '').trim();
        if (rawPurchased.includes(':') && minAgeSeconds > 0) {
          const tsMs = Date.parse(rawPurchased.replace(' ', 'T'));
          if (Number.isFinite(tsMs)) {
            const ageSec = (Date.now() - tsMs) / 1000;
            if (ageSec >= 0 && ageSec < minAgeSeconds) {
              summary.skipped++;
              summary.details.push({ id: lp.id, status: 'too_recent_cooldown', ageSec: Math.round(ageSec) });
              continue;
            }
          }
        }

        const card = findCard(db, lp.card_id);
        if (!card) {
          summary.skipped++;
          continue;
        }

        const resolved = await resolveDigifarmaClienteId(db, {
          card,
          cardId: card.id,
          customerId: card.customer_id,
          digifarmaClienteId: card.digifarma_cliente_id,
          customerName: card.customer_name,
          customerCpf: card.cpf
        }, queryDigifarmaFn);

        if (!resolved || !resolved.clienteId) {
          summary.skipped++;
          continue;
        }

        const openAmt = round2(Number(lp.amount || 0) - Number(lp.paid_amount || 0));
        let saleRow = null;
        let saleItems = [];
        if (hasSalesTbl && lp.sale_id) {
          saleRow = db.prepare('SELECT id, digifarma_venda_id, sale_date, customer_name, total_value FROM sales WHERE id = ?').get(String(lp.sale_id));
          if (saleRow && hasSaleItemsTbl) {
            saleItems = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(String(saleRow.id));
          }
        }

        const vendaNotaId = parseSafeDigifarmaId(saleRow?.digifarma_venda_id);
        // Se tem sale_id (ex.: VND-...) mas ainda não tem digifarma_venda_id oficial, NUNCA gravar no FICHARIO sem VENDA_NOTA_ID:
        // a fila reprocessarVendasPendentesDigifarma é quem envia a venda inteira com VENDA_NOTA_ID.
        if (lp.sale_id && String(lp.sale_id).trim() && !vendaNotaId) {
          summary.skipped++;
          summary.details.push({ id: lp.id, saleId: lp.sale_id, status: 'waiting_pdv_digifarma_sync' });
          continue;
        }

        const purchaseYMD = toLocalDateYMD(saleRow?.sale_date || lp.purchased_at) || toLocalDateYMD(new Date());
        const dueYMD = toLocalDateYMD(lp.due_date) || addDaysYMD(purchaseYMD, 30);

        let existsInDigifarma = false;
        if (vendaNotaId) {
          const fRows = await queryDigifarmaFn('SELECT FIRST 1 FICHARIO_ID FROM FICHARIO WHERE VENDA_NOTA_ID = ?', [vendaNotaId], 10000);
          const aRows = await queryDigifarmaFn('SELECT FIRST 1 ARQUIVO_MORTO_ID FROM ARQUIVO_MORTO WHERE ARQ_NOTA = ?', [vendaNotaId], 10000);
          existsInDigifarma = Boolean((fRows && fRows.length > 0) || (aRows && aRows.length > 0));
        } else {
          const approxRows = await queryDigifarmaFn(`
            SELECT FIRST 1 FICHARIO_ID
            FROM FICHARIO
            WHERE CLIENTE_ID = ?
              AND CAST(FICHARIO_DATACOMPRA AS DATE) = DATE '${purchaseYMD}'
              AND ABS((FICHARIO_QUANTIDADE * FICHARIO_VALOR) - COALESCE(FICHARIO_DESCONTO, 0) - ?) < 0.02
          `, [resolved.clienteId, openAmt], 10000);
          existsInDigifarma = Boolean(approxRows && approxRows.length > 0);
        }

        if (existsInDigifarma) {
          db.transaction(() => {
            db.prepare('DELETE FROM crediario_local_purchases WHERE id = ?').run(lp.id);
            const refreshed = findCard(db, card.id);
            if (refreshed) {
              const cfg = getCrediarioConfig(db);
              const { dfItems, localPurchases } = getDigifarmaDataForCard(db, refreshed);
              const fin = calculateAccountFinancials(refreshed, dfItems, localPurchases, cfg);
              db.prepare("UPDATE belafarma_cards SET used_limit = ?, updated_at = datetime('now', 'localtime') WHERE id = ?")
                .run(fin.principalBalance, refreshed.id);
            }
          })();
          summary.alreadyInDigifarma++;
          summary.details.push({ id: lp.id, vendaNotaId, status: 'already_in_digifarma' });
          continue;
        }

        let itemsToInsert = [];
        if (saleItems.length > 0) {
          itemsToInsert = saleItems.map((it, idx) => ({
            itemVendaId: idx + 1,
            produtoId: parseSafeDigifarmaId(it.product_code),
            productName: it.product_name || `Item #${idx + 1}`,
            quantity: Number(it.quantity) || 1,
            unitPrice: Number(it.unit_price) || 0
          }));
        } else {
          try {
            const parsed = JSON.parse(lp.items_json || '[]');
            if (Array.isArray(parsed) && parsed.length > 0) {
              itemsToInsert = parsed.map((it, idx) => ({
                itemVendaId: vendaNotaId ? idx + 1 : null,
                produtoId: parseSafeDigifarmaId(it.product_code),
                productName: it.productName || it.description || lp.description,
                quantity: Number(it.quantity) || 1,
                unitPrice: Number(it.unitPrice ?? it.amount ?? openAmt)
              }));
            }
          } catch (_) {}
        }

        if (itemsToInsert.length === 0) {
          itemsToInsert = [{
            itemVendaId: vendaNotaId ? 1 : null,
            produtoId: null,
            productName: lp.description || 'ANOTACAO CREDIARIO',
            quantity: 1,
            unitPrice: openAmt
          }];
        }

        await insertItemsIntoDigifarmaFichario(db, {
          clienteId: resolved.clienteId,
          clienteNome: resolved.clienteNome || card.customer_name || '',
          phone: card.phone || '',
          vendaNotaId: vendaNotaId || null,
          items: itemsToInsert,
          totalCrediarioAmount: openAmt,
          buyerName: lp.buyer_name || card.customer_name || '',
          purchaseDateYMD: purchaseYMD,
          dueDateYMD: dueYMD
        }, queryDigifarmaFn);

        db.transaction(() => {
          db.prepare('DELETE FROM crediario_local_purchases WHERE id = ?').run(lp.id);
          const refreshed = findCard(db, card.id);
          if (refreshed) {
            const cfg = getCrediarioConfig(db);
            const { dfItems, localPurchases } = getDigifarmaDataForCard(db, refreshed);
            const fin = calculateAccountFinancials(refreshed, dfItems, localPurchases, cfg);
            db.prepare("UPDATE belafarma_cards SET used_limit = ?, updated_at = datetime('now', 'localtime') WHERE id = ?")
              .run(fin.principalBalance, refreshed.id);
          }
        })();

        summary.syncedToDigifarma++;
        summary.details.push({ id: lp.id, vendaNotaId, clienteId: resolved.clienteId, amount: openAmt, status: 'synced' });
      } catch (err) {
        summary.skipped++;
        summary.details.push({ id: lp.id, error: err.message, status: 'error' });
      }
    }

    return summary;
  } finally {
    isReconcilingPending = false;
  }
}

module.exports = {
  CONFIG_KEY,
  CREDIARIO_ACTIVE_PURCHASE_MONTHS,
  getRecentPurchaseCutoffYMD,
  DEFAULT_CONFIG,
  DEFAULT_TEMPLATES,
  round2,
  formatCurrency,
  sanitizeDigits,
  normalizePhoneBr,
  parseSafeDigifarmaId,
  normalizePersonName,
  toLocalDateYMD,
  formatDateBR,
  addDaysYMD,
  diffCalendarDays,
  computeFixedDueDate,
  ensureCrediarioUnifiedSchema,
  getCrediarioConfig,
  saveCrediarioConfig,
  ensurePortalTokens,
  calculateAccountFinancials,
  buildClientStatement,
  buildClientStatementByToken,
  listUnifiedClients,
  listUnifiedTransactions,
  syncAllFromDigifarma,
  renderWhatsAppMessage,
  sendCrediarioWhatsApp,
  buildThermalReceiptHtml,
  createLocalPurchase,
  createPurchaseWithDigifarmaSync,
  resolveOrCreateBelafarmaCard,
  resolveDigifarmaClienteId,
  insertItemsIntoDigifarmaFichario,
  mapPaymentMethodToDigifarmaRecebimento,
  syncCrediarioPaymentToDigifarma,
  unifyDuplicateCustomersAndCards,
  listDuplicateCandidates,
  mergeCardsManual,
  mergeCustomersManual,
  reconcilePendingLocalPurchasesToDigifarma,
  deleteLocalPurchase,
  receiveCrediarioPayment,
  runUnifiedDailyNotifications
};
