/**
 * backend/services/crediario-price-guard.service.js
 *
 * Motor e Robô Fiscalizador de Preços do Crediário:
 * - Regra padrão: acréscimo de +20% (preço promocional vigente; se não houver, preço de venda)
 *   arredondado PARA CIMA terminando em ,00 / ,50 / ,75 centavos.
 * - Atualiza Digifarma (PRODUTOS.PROD_PRCREDIARIO) em lotes transacionais de 250 itens
 *   e sincroniza Belinha (products.crediario_price + digifarma_products_cache.preco_crediario).
 * - Pode subir ou baixar preços existentes para manter padrão único na loja.
 * - Roda automaticamente a cada 3 dias (72h), com backup automático pré-execução e suporte a rollback.
 */

const path = require('path');
const fs = require('fs');
const firebird = require('node-firebird');
const config = require('../config');

const PRICE_GUARD_SETTINGS_KEY = 'crediario_price_guard_state';
const PRICE_GUARD_INTERVAL_DAYS = 3;
const PRICE_GUARD_INTERVAL_MS = PRICE_GUARD_INTERVAL_DAYS * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 250;
const MAX_GUARD_BACKUPS = 15;

let isRunningGuard = false;
let guardTimerStarted = false;

const SELECT_SCOPE_SQL = `
  SELECT
    PRODUTO_ID,
    PRODUTO,
    APRESENTACAO,
    COD_BARRAS,
    PROD_PRCOMPRA,
    PROD_PRVENDA,
    PROD_PRPROMOCAO,
    PROD_PRCREDIARIO,
    PROD_SALDO,
    TIPO_PRECO,
    PROMOCAO_PERMANENTE,
    INICIO_PROMOCAO,
    TERMINO_PROMOCAO,
    PROMOCAO_VISTA
  FROM PRODUTOS
  WHERE PROD_ATIVO = 'S'
    AND (
      COALESCE(PROD_SALDO, 0) > 0
      OR COALESCE(PROD_PRCREDIARIO, 0) > 0
      OR COALESCE(PROD_PRPROMOCAO, 0) > 0
    )
  ORDER BY PRODUTO_ID ASC
`;

function getFirebirdOpts() {
  return {
    host: process.env.DIGIFARMA_HOST || '192.168.1.10',
    port: parseInt(process.env.DIGIFARMA_PORT || '3050', 10),
    database: process.env.DIGIFARMA_DB_PATH || 'C:\\Digifarma\\Dados\\digifarma6.fdb',
    user: process.env.DIGIFARMA_USER || 'SYSDBA',
    password: process.env.DIGIFARMA_PASSWORD || 'masterkey',
    lowercase_keys: false,
    role: null,
    pageSize: 4096
  };
}

function round2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

/**
 * Aplica +20% sobre o preço base e arredonda PARA CIMA terminando em ,00, ,50 ou ,75 centavos.
 */
function roundCrediario(baseVal) {
  const num = Number(baseVal);
  if (!Number.isFinite(num) || num <= 0) return 0;

  const raw = num * 1.2;
  const exactCents = Math.round(raw * 10000) / 100;
  const cents = Math.ceil(exactCents - 1e-9);

  const reais = Math.floor(cents / 100);
  const rem = cents % 100;

  let targetCents;
  if (rem === 0) {
    targetCents = reais * 100;
  } else if (rem <= 50) {
    targetCents = reais * 100 + 50;
  } else if (rem <= 75) {
    targetCents = reais * 100 + 75;
  } else {
    targetCents = (reais + 1) * 100;
  }

  return Number((targetCents / 100).toFixed(2));
}

function toDateYMD(input) {
  if (!input) return '';
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return '';
    const y = input.getFullYear();
    const m = String(input.getMonth() + 1).padStart(2, '0');
    const d = String(input.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(input).trim();
  const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymd) return `${ymd[1]}-${ymd[2]}-${ymd[3]}`;
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return '';
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function isPromoActive(row, now = new Date()) {
  const promo = Number(row.PROD_PRPROMOCAO || 0);
  if (!Number.isFinite(promo) || promo <= 0) return false;
  if (String(row.PROMOCAO_PERMANENTE || '').trim().toUpperCase() === 'S') return true;

  const nowYMD = toDateYMD(now);
  const inicioYMD = toDateYMD(row.INICIO_PROMOCAO);
  const terminoYMD = toDateYMD(row.TERMINO_PROMOCAO);

  if (inicioYMD && nowYMD < inicioYMD) return false;
  if (terminoYMD && nowYMD > terminoYMD) return false;
  return true;
}

function buildCrediarioPlan(rows, now = new Date()) {
  const items = [];
  const updates = [];
  const anomalies = [];

  const stats = {
    totalAnalisados: rows.length,
    comSaldoPositivo: 0,
    zeradosComCredOuPromo: 0,
    totalAtualizaveis: 0,
    totalSemAlteracao: 0,
    totalSemPreco: 0,
    basePromocional: 0,
    baseVendaNormal: 0,
    baseVendaPorAnomaliaPromo: 0,
    basePromoProtecaoVendaBaixa: 0,
    novosDoZero: 0,
    aumentos: 0,
    reducoes: 0,
    anomaliasPromoMaior: 0,
    terminacoes: { c00: 0, c50: 0, c75: 0, invalido: 0 }
  };

  for (const r of rows) {
    const produtoId = Number(r.PRODUTO_ID);
    const nome = String(r.PRODUTO || '').trim();
    const apresentacao = String(r.APRESENTACAO || '').trim();
    const ean = String(r.COD_BARRAS || '').trim();
    const saldo = round2(r.PROD_SALDO || 0);
    const tipoPreco = String(r.TIPO_PRECO || '').trim().toUpperCase() || null;

    if (saldo > 0) stats.comSaldoPositivo++;
    else stats.zeradosComCredOuPromo++;

    const precoVenda = round2(r.PROD_PRVENDA || 0);
    const precoPromocao = round2(r.PROD_PRPROMOCAO || 0);
    const rawCredAnterior = r.PROD_PRCREDIARIO;
    const precoCrediarioAnterior =
      rawCredAnterior === null || rawCredAnterior === undefined ? null : round2(rawCredAnterior);
    const credAnteriorNum = precoCrediarioAnterior || 0;

    const promoAtiva = isPromoActive(r, now);
    let precoBase = 0;
    let origemBase = 'SEM_PRECO';
    let isAnomaliaPromoMaior = false;

    if (promoAtiva) {
      if (precoVenda > 0 && precoPromocao > precoVenda + 0.004) {
        isAnomaliaPromoMaior = true;
        stats.anomaliasPromoMaior++;
        if (precoVenda < 1.0 && precoPromocao >= precoVenda * 5) {
          precoBase = precoPromocao;
          origemBase = 'PROMOCAO_PROTECAO_VENDA_BAIXA';
          stats.basePromoProtecaoVendaBaixa++;
        } else {
          precoBase = precoVenda;
          origemBase = 'VENDA_ANOMALIA_PROMO_MAIOR';
          stats.baseVendaPorAnomaliaPromo++;
        }
      } else {
        precoBase = precoPromocao;
        origemBase = 'PROMOCIONAL';
        stats.basePromocional++;
      }
    } else if (precoVenda > 0) {
      precoBase = precoVenda;
      origemBase = 'VENDA_NORMAL';
      stats.baseVendaNormal++;
    } else {
      stats.totalSemPreco++;
    }

    const precoCrediarioNovo = precoBase > 0 ? roundCrediario(precoBase) : 0;
    const diferenca = precoCrediarioNovo > 0 ? round2(precoCrediarioNovo - credAnteriorNum) : 0;

    let direcao = 'SEM_PRECO';
    if (precoCrediarioNovo > 0) {
      const rem = Math.round(precoCrediarioNovo * 100) % 100;
      if (rem === 0) stats.terminacoes.c00++;
      else if (rem === 50) stats.terminacoes.c50++;
      else if (rem === 75) stats.terminacoes.c75++;
      else stats.terminacoes.invalido++;

      if (Math.abs(diferenca) < 0.005) {
        direcao = 'IGUAL';
        stats.totalSemAlteracao++;
      } else if (credAnteriorNum <= 0) {
        direcao = 'NOVO';
        stats.novosDoZero++;
        stats.totalAtualizaveis++;
      } else if (diferenca > 0) {
        direcao = 'AUMENTO';
        stats.aumentos++;
        stats.totalAtualizaveis++;
      } else {
        direcao = 'REDUCAO';
        stats.reducoes++;
        stats.totalAtualizaveis++;
      }
    }

    const entry = {
      produtoId,
      nome,
      apresentacao,
      ean,
      saldo,
      tipoPreco,
      precoVenda,
      precoPromocao,
      promoAtiva,
      precoCrediarioAnterior,
      precoBase,
      origemBase,
      precoCrediarioNovo,
      diferenca,
      direcao,
      isAnomaliaPromoMaior
    };

    items.push(entry);
    if (isAnomaliaPromoMaior) {
      anomalies.push(entry);
    }
    if (direcao === 'NOVO' || direcao === 'AUMENTO' || direcao === 'REDUCAO') {
      updates.push(entry);
    }
  }

  return { items, updates, anomalies, stats };
}

function ensureSettingsTable(db) {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);
  } catch (_) {}
}

function getPriceGuardState(db) {
  try {
    ensureSettingsTable(db);
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(PRICE_GUARD_SETTINGS_KEY);
    return row?.value ? JSON.parse(row.value) : null;
  } catch (_) {
    return null;
  }
}

function savePriceGuardState(db, patch = {}) {
  try {
    ensureSettingsTable(db);
    const prev = getPriceGuardState(db) || {};
    const next = { ...prev, ...patch };
    db.prepare('INSERT OR REPLACE INTO system_settings (key, value) VALUES (?, ?)')
      .run(PRICE_GUARD_SETTINGS_KEY, JSON.stringify(next));
    return next;
  } catch (_) {
    return null;
  }
}

function isRunDue(state, now = new Date(), intervalMs = PRICE_GUARD_INTERVAL_MS) {
  if (!state || !state.lastRunAt) return true;
  const lastMs = Date.parse(state.lastRunAt);
  if (!Number.isFinite(lastMs)) return true;
  return now.getTime() - lastMs >= intervalMs;
}

function formatTimestampFile(date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (s.includes(';') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function formatBrNum(val) {
  if (val === null || val === undefined) return '';
  return Number(val).toFixed(2).replace('.', ',');
}

function writeCsv(filePath, headers, rows) {
  const lines = [
    headers.map(escapeCsvCell).join(';'),
    ...rows.map(r => r.map(escapeCsvCell).join(';'))
  ];
  fs.writeFileSync(filePath, '\uFEFF' + lines.join('\r\n'), 'utf-8');
}

function saveAnomalyCsv(anomalies, backupDir, stamp) {
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
  const anomalyCsvPath = path.join(backupDir, `crediario_precos_anomalias_${stamp}.csv`);
  writeCsv(
    anomalyCsvPath,
    [
      'PRODUTO_ID',
      'PRODUTO',
      'APRESENTACAO',
      'EAN',
      'ESTOQUE',
      'TIPO_PRECO',
      'PRECO_VENDA',
      'PRECO_PROMOCAO',
      'ORIGEM_BASE_USADA',
      'PRECO_BASE_USADO',
      'CREDIARIO_ANTERIOR',
      'CREDIARIO_CALCULADO_20PCT'
    ],
    anomalies.map(a => [
      a.produtoId,
      a.nome,
      a.apresentacao,
      a.ean,
      a.saldo,
      a.tipoPreco || '',
      formatBrNum(a.precoVenda),
      formatBrNum(a.precoPromocao),
      a.origemBase,
      formatBrNum(a.precoBase),
      formatBrNum(a.precoCrediarioAnterior),
      formatBrNum(a.precoCrediarioNovo)
    ])
  );
  return anomalyCsvPath;
}

function saveFullBackupFiles(plan, backupDir, stamp, { writeCsvFiles = true } = {}) {
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
  const backupJsonPath = path.join(backupDir, `crediario_precos_backup_${stamp}.json`);
  fs.writeFileSync(
    backupJsonPath,
    JSON.stringify(
      {
        mode: 'BACKUP_PRE_EXECUTE',
        createdAt: new Date().toISOString(),
        host: getFirebirdOpts().host,
        rule: 'BASE + 20% arredondado p/ cima (,00 / ,50 / ,75)',
        stats: plan.stats,
        items: plan.items
      },
      null,
      2
    ),
    'utf-8'
  );

  let backupCsvPath = null;
  if (writeCsvFiles) {
    backupCsvPath = path.join(backupDir, `crediario_precos_backup_${stamp}.csv`);
    writeCsv(
      backupCsvPath,
      [
        'PRODUTO_ID',
        'PRODUTO',
        'EAN',
        'ESTOQUE',
        'TIPO_PRECO',
        'PRECO_VENDA',
        'PRECO_PROMOCAO',
        'ORIGEM_BASE',
        'PRECO_BASE',
        'CREDIARIO_ANTERIOR',
        'CREDIARIO_NOVO',
        'DIFERENCA',
        'DIRECAO'
      ],
      plan.items.map(it => [
        it.produtoId,
        it.nome,
        it.ean,
        it.saldo,
        it.tipoPreco || '',
        formatBrNum(it.precoVenda),
        formatBrNum(it.precoPromocao),
        it.origemBase,
        formatBrNum(it.precoBase),
        formatBrNum(it.precoCrediarioAnterior),
        formatBrNum(it.precoCrediarioNovo),
        formatBrNum(it.diferenca),
        it.direcao
      ])
    );
  }

  return { backupJsonPath, backupCsvPath };
}

function rotateOldGuardBackups(backupDir, prefix = 'crediario_precos_backup_', keep = MAX_GUARD_BACKUPS) {
  try {
    if (!fs.existsSync(backupDir)) return 0;
    const files = fs
      .readdirSync(backupDir)
      .filter(f => f.startsWith(prefix) && f.endsWith('.json'))
      .sort();
    if (files.length <= keep) return 0;
    const toRemove = files.slice(0, files.length - keep);
    let removed = 0;
    for (const f of toRemove) {
      try {
        fs.unlinkSync(path.join(backupDir, f));
        removed++;
      } catch (_) {}
    }
    return removed;
  } catch (_) {
    return 0;
  }
}

function attachFirebird() {
  return new Promise((resolve, reject) => {
    firebird.attach(getFirebirdOpts(), (err, fbDb) => {
      if (err) return reject(err);
      resolve(fbDb);
    });
  });
}

async function fetchScopeRowsFromFirebird() {
  const fbDb = await attachFirebird();
  try {
    return await new Promise((resolve, reject) => {
      fbDb.query(SELECT_SCOPE_SQL, [], (err, result) => {
        if (err) return reject(err);
        resolve(result || []);
      });
    });
  } finally {
    try {
      fbDb.detach();
    } catch (_) {}
  }
}

async function applyUpdatesToFirebirdInBatches(records, getValueFn, { batchSize = BATCH_SIZE, onBatchDone } = {}) {
  if (!Array.isArray(records) || records.length === 0) return 0;
  const fbDb = await attachFirebird();
  let totalUpdated = 0;
  const totalBatches = Math.ceil(records.length / batchSize);

  try {
    const updateSql =
      'UPDATE PRODUTOS SET PROD_PRCREDIARIO = ?, LASTUPDATE = CURRENT_TIMESTAMP WHERE PRODUTO_ID = ?';

    for (let i = 0; i < records.length; i += batchSize) {
      const batchIndex = Math.floor(i / batchSize) + 1;
      const chunk = records.slice(i, i + batchSize);
      const batchUpdated = await new Promise((resolve, reject) => {
        fbDb.transaction(firebird.ISOLATION_READ_COMMITTED, async (err, tr) => {
          if (err) return reject(err);
          try {
            let count = 0;
            for (const rec of chunk) {
              const val = getValueFn(rec);
              await new Promise((resQ, rejQ) => {
                tr.query(updateSql, [val, rec.produtoId], errQ => {
                  if (errQ) return rejQ(errQ);
                  count++;
                  resQ();
                });
              });
            }
            tr.commit(errCommit => {
              if (errCommit) return tr.rollback(() => reject(errCommit));
              resolve(count);
            });
          } catch (execErr) {
            tr.rollback(() => reject(execErr));
          }
        });
      });

      totalUpdated += batchUpdated;
      if (typeof onBatchDone === 'function') {
        try {
          onBatchDone({ batchIndex, totalBatches, totalUpdated, totalRecords: records.length });
        } catch (_) {}
      }
      if (i + batchSize < records.length) {
        await new Promise(r => setTimeout(r, 15));
      }
    }
    return totalUpdated;
  } finally {
    try {
      fbDb.detach();
    } catch (_) {}
  }
}

function saveSqlitePricesSnapshot(db, backupDir, stamp, label = 'execute') {
  if (!db) return null;
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });

  const hasProducts = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='products'").get()
  );
  const hasCache = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='digifarma_products_cache'").get()
  );

  const productsRows = hasProducts
    ? db.prepare('SELECT code, crediario_price FROM products').all()
    : [];
  const cacheRows = hasCache
    ? db.prepare('SELECT produto_id, preco_crediario FROM digifarma_products_cache').all()
    : [];

  const filePath = path.join(backupDir, `belafarma_pre_crediario_${label}_${stamp}.json`);
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        label,
        productsCount: productsRows.length,
        cacheCount: cacheRows.length,
        products: productsRows,
        digifarmaProductsCache: cacheRows
      },
      null,
      2
    ),
    'utf-8'
  );
  return filePath;
}

function updateBelinhaSqlitePrices(db, records, getValueFn) {
  if (!db || !Array.isArray(records) || records.length === 0) {
    return { updatedProducts: 0, updatedCache: 0 };
  }

  const hasProducts = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='products'").get()
  );
  const hasCache = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='digifarma_products_cache'").get()
  );

  let updatedProducts = 0;
  let updatedCache = 0;

  db.transaction(() => {
    const updProd = hasProducts
      ? db.prepare("UPDATE products SET crediario_price = ?, updated_at = datetime('now', 'localtime') WHERE code = ?")
      : null;
    const updCache = hasCache
      ? db.prepare(
          "UPDATE digifarma_products_cache SET preco_crediario = ?, atualizado_em = datetime('now', 'localtime') WHERE produto_id = ?"
        )
      : null;

    for (const rec of records) {
      const val = getValueFn(rec);
      const numVal = val === null || val === undefined ? 0 : Number(val);
      const codeStr = String(rec.produtoId);
      if (updProd) {
        updatedProducts += updProd.run(numVal, codeStr).changes;
      }
      if (updCache) {
        updatedCache += updCache.run(numVal, codeStr).changes;
      }
    }
  })();

  return { updatedProducts, updatedCache };
}

async function runCrediarioPriceGuard(
  db,
  {
    execute = true,
    trigger = 'cron',
    backupDir = config.backupDir,
    backupSqlitePath = null,
    fetchRowsFn = fetchScopeRowsFromFirebird,
    applyFirebirdFn = applyUpdatesToFirebirdInBatches,
    now = new Date()
  } = {}
) {
  if (isRunningGuard) {
    return { success: false, busy: true, message: 'Fiscalização de preços de crediário já está em andamento.' };
  }

  isRunningGuard = true;
  const startMs = Date.now();
  const stamp = formatTimestampFile(now);

  try {
    const rows = await fetchRowsFn();
    const plan = buildCrediarioPlan(rows, now);

    if (plan.stats.terminacoes.invalido > 0) {
      throw new Error(`Falha de auditoria: ${plan.stats.terminacoes.invalido} preço(s) com terminação inválida!`);
    }

    let backupJsonPath = null;
    let backupCsvPath = null;
    let anomalyCsvPath = null;
    let sqliteBackupFile = null;
    let updatedFirebird = 0;
    let sqliteResult = { updatedProducts: 0, updatedCache: 0 };

    if (trigger === 'cli' || trigger === 'manual') {
      anomalyCsvPath = saveAnomalyCsv(plan.anomalies, backupDir, stamp);
    }

    if (execute && plan.updates.length > 0) {
      const bkp = saveFullBackupFiles(plan, backupDir, stamp, {
        writeCsvFiles: trigger === 'cli' || trigger === 'manual'
      });
      backupJsonPath = bkp.backupJsonPath;
      backupCsvPath = bkp.backupCsvPath;

      if (db && (trigger === 'cli' || trigger === 'manual')) {
        sqliteBackupFile =
          backupSqlitePath || saveSqlitePricesSnapshot(db, backupDir, stamp, trigger);
      }

      updatedFirebird = await applyFirebirdFn(plan.updates, r => r.precoCrediarioNovo, {
        batchSize: BATCH_SIZE,
        onBatchDone: trigger === 'cli'
          ? ({ batchIndex, totalBatches, totalUpdated, totalRecords }) => {
              console.log(`  ⏳ [Digifarma Lote ${batchIndex}/${totalBatches}] ${totalUpdated}/${totalRecords} atualizados...`);
            }
          : undefined
      });
      sqliteResult = updateBelinhaSqlitePrices(db, plan.updates, r => r.precoCrediarioNovo);

      if (trigger === 'cron') {
        rotateOldGuardBackups(backupDir, 'crediario_precos_backup_', MAX_GUARD_BACKUPS);
      }
    }

    if (execute && db) {
      const nextRunAt = new Date(now.getTime() + PRICE_GUARD_INTERVAL_MS).toISOString();
      savePriceGuardState(db, {
        lastRunAt: now.toISOString(),
        nextRunAt,
        lastTrigger: trigger,
        lastStatus: 'ok',
        lastError: null,
        lastUpdatedCount: plan.updates.length,
        lastUpdatedFirebird: updatedFirebird,
        lastUpdatedBelinhaProducts: sqliteResult.updatedProducts,
        lastUpdatedBelinhaCache: sqliteResult.updatedCache,
        lastAnomaliesCount: plan.anomalies.length,
        lastBackupPath: backupJsonPath,
        lastSummary: plan.stats,
        anomaliesSample: plan.anomalies.slice(0, 50).map(a => ({
          produtoId: a.produtoId,
          nome: a.nome,
          precoVenda: a.precoVenda,
          precoPromocao: a.precoPromocao,
          origemBase: a.origemBase,
          precoCrediarioNovo: a.precoCrediarioNovo
        }))
      });
    }

    return {
      success: true,
      executed: Boolean(execute),
      trigger,
      durationMs: Date.now() - startMs,
      stats: plan.stats,
      anomalies: plan.anomalies,
      updates: plan.updates,
      items: plan.items,
      updatedFirebird,
      sqliteResult,
      backupJsonPath,
      backupCsvPath,
      anomalyCsvPath,
      sqliteBackupFile
    };
  } catch (err) {
    if (execute && db) {
      savePriceGuardState(db, {
        lastAttemptAt: now.toISOString(),
        lastStatus: 'error',
        lastError: err.message
      });
    }
    throw err;
  } finally {
    isRunningGuard = false;
  }
}

async function rollbackCrediarioPricesFromBackup(
  db,
  backupFilePath,
  { applyFirebirdFn = applyUpdatesToFirebirdInBatches, backupDir = config.backupDir } = {}
) {
  if (!backupFilePath || !fs.existsSync(backupFilePath)) {
    throw new Error(`Arquivo de backup não encontrado: ${backupFilePath}`);
  }
  const payload = JSON.parse(fs.readFileSync(backupFilePath, 'utf-8'));
  const records = Array.isArray(payload.items) ? payload.items : [];
  if (records.length === 0) {
    throw new Error('Backup sem registros válidos para restaurar.');
  }

  let sqliteBackupFile = null;
  if (db) {
    sqliteBackupFile = saveSqlitePricesSnapshot(db, backupDir, formatTimestampFile(new Date()), 'rollback');
  }

  const restoredFirebird = await applyFirebirdFn(records, r => r.precoCrediarioAnterior, { batchSize: BATCH_SIZE });
  const sqliteResult = updateBelinhaSqlitePrices(db, records, r => r.precoCrediarioAnterior);

  return {
    success: true,
    totalRestoredRecords: records.length,
    restoredFirebird,
    sqliteResult,
    sqliteBackupFile
  };
}

function initCrediarioPriceGuardCron(db) {
  if (guardTimerStarted) return;
  guardTimerStarted = true;

  const checkAndRun = async () => {
    try {
      const state = getPriceGuardState(db);
      if (!isRunDue(state, new Date(), PRICE_GUARD_INTERVAL_MS)) {
        return;
      }
      console.log('🤖 [Price Guard Crediário] Iniciando verificação programada (ciclo de 3 dias)...');
      const res = await runCrediarioPriceGuard(db, { execute: true, trigger: 'cron' });
      console.log(
        `✅ [Price Guard Crediário] Concluído em ${res.durationMs}ms: ${res.stats.totalAtualizaveis} ajustado(s) (${res.stats.aumentos} aumentos, ${res.stats.reducoes} reduções, ${res.stats.novosDoZero} novos), ${res.stats.totalSemAlteracao} já padronizados.`
      );
    } catch (err) {
      console.warn(`⚠️ [Price Guard Crediário] Falha na checagem programada (tentará na próxima hora): ${err.message}`);
    }
  };

  setTimeout(checkAndRun, 45 * 1000);
  setInterval(checkAndRun, 60 * 60 * 1000);
}

module.exports = {
  PRICE_GUARD_SETTINGS_KEY,
  PRICE_GUARD_INTERVAL_DAYS,
  PRICE_GUARD_INTERVAL_MS,
  BATCH_SIZE,
  MAX_GUARD_BACKUPS,
  SELECT_SCOPE_SQL,
  roundCrediario,
  toDateYMD,
  isPromoActive,
  buildCrediarioPlan,
  getPriceGuardState,
  savePriceGuardState,
  isRunDue,
  fetchScopeRowsFromFirebird,
  applyUpdatesToFirebirdInBatches,
  updateBelinhaSqlitePrices,
  rotateOldGuardBackups,
  runCrediarioPriceGuard,
  rollbackCrediarioPricesFromBackup,
  initCrediarioPriceGuardCron
};
