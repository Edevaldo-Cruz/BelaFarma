/**
 * ================================================================================
 * Belinha — Schema SQLite do iFood Direto (Fase 1) — Issue #20
 * ================================================================================
 *
 * Fonte única do DDL das tabelas do iFood Direto:
 *  - `backend/database.js` executa `criarTabelasIfood(db)` + `garantirSeedIfoodConfig(db)`
 *    na inicialização (dentro de `createTables()`);
 *  - os testes (`tests/ifood-api.test.js`) usam este mesmo módulo contra um
 *    SQLite `:memory:`, sem abrir o banco real (`belafarma.db`).
 *
 * Tabelas:
 *  - `ifood_config` — uma linha (`id = 'primary'`) com a configuração da
 *    integração. Seed: `enabled = 0, dry_run = 1` (integração desligada e em
 *    modo simulação até o Edevaldo liberar explicitamente).
 *  - `ifood_catalog_map` — mapa entre produtos Belinha (EAN / código interno)
 *    e itens do catálogo iFood. `ean` tem índice UNIQUE; `product_code` tem
 *    índice simples. `status` começa em `PENDENTE_REVISAO`: nada é publicado
 *    no iFood sem revisão manual (Fases 2–3).
 *  - `ifood_sync_log` — um registro por execução de sincronização (Fase 3),
 *    com contadores e resumo JSON.
 *
 * Migrações seguras: `CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT
 * EXISTS`. Bancos já existentes ganham as tabelas/índices sem perder dados.
 * Nenhuma credencial é guardada aqui — só nomes de variáveis de ambiente
 * (`IFOOD_CLIENT_ID`, `IFOOD_CLIENT_SECRET`, `IFOOD_API_BASE_URL`).
 */
'use strict';

const IFOOD_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ifood_config (
    id TEXT PRIMARY KEY DEFAULT 'primary',
    enabled INTEGER DEFAULT 0,
    dry_run INTEGER DEFAULT 1,
    merchant_id TEXT,
    markup_ifood_pct REAL DEFAULT 0,
    estoque_minimo_seguranca INTEGER DEFAULT 1,
    sync_interval_min INTEGER DEFAULT 5,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ifood_catalog_map (
    id TEXT PRIMARY KEY,
    product_code TEXT,
    ean TEXT NOT NULL,
    ifood_item_id TEXT,
    ifood_sku TEXT,
    ifood_category_id TEXT,
    titulo_ifood TEXT,
    foto_url TEXT,
    status TEXT DEFAULT 'PENDENTE_REVISAO',
    last_price_sent REAL,
    last_stock_sent REAL,
    last_sync_hash TEXT,
    last_synced_at TEXT,
    last_error TEXT,
    created_at TEXT,
    updated_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_ifood_catalog_map_ean ON ifood_catalog_map(ean);
  CREATE INDEX IF NOT EXISTS idx_ifood_catalog_map_product_code ON ifood_catalog_map(product_code);

  CREATE TABLE IF NOT EXISTS ifood_sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT,
    finished_at TEXT,
    dry_run INTEGER DEFAULT 1,
    trigger_source TEXT,
    items_checked INTEGER DEFAULT 0,
    items_updated INTEGER DEFAULT 0,
    items_paused INTEGER DEFAULT 0,
    items_blocked INTEGER DEFAULT 0,
    errors_count INTEGER DEFAULT 0,
    summary_json TEXT
  );
`;

/**
 * Cria as tabelas e índices do iFood Direto (idempotente).
 * @param {object} db handle better-sqlite3 (precisa de `exec`).
 */
function criarTabelasIfood(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new Error('criarTabelasIfood exige um handle better-sqlite3 (db.exec).');
  }
  db.exec(IFOOD_SCHEMA_SQL);
}

/**
 * Garante a linha de configuração `'primary'` (seed).
 * Não sobrescreve uma linha já existente.
 * @param {object} db handle better-sqlite3.
 * @returns {boolean} true quando inseriu o seed, false quando já existia.
 */
function garantirSeedIfoodConfig(db) {
  const existente = db.prepare('SELECT id FROM ifood_config WHERE id = ?').get('primary');
  if (existente) return false;
  db.prepare(
    `INSERT INTO ifood_config
       (id, enabled, dry_run, merchant_id, markup_ifood_pct,
        estoque_minimo_seguranca, sync_interval_min, updated_at)
     VALUES ('primary', 0, 1, NULL, 0, 1, 5, ?)`
  ).run(new Date().toISOString());
  return true;
}

/**
 * Lê a linha de configuração `'primary'`.
 * @param {object} db handle better-sqlite3.
 * @returns {object|null} linha crua do SQLite ou null.
 */
function obterIfoodConfig(db) {
  return db.prepare('SELECT * FROM ifood_config WHERE id = ?').get('primary') || null;
}

// Campos que o POST /api/ifood-direct/config aceita alterar.
const CAMPOS_CONFIG_PERMITIDOS = new Set([
  'enabled',
  'dry_run',
  'merchant_id',
  'markup_ifood_pct',
  'estoque_minimo_seguranca',
  'sync_interval_min'
]);

function erroValidacao(mensagem) {
  const erro = new Error(`iFood config: ${mensagem}`);
  erro.statusHttp = 400;
  return erro;
}

function ehInteiro(valor) {
  return Number.isInteger(valor);
}

function normalizarBooleano(valor, campo) {
  if (valor === true) return 1;
  if (valor === false) return 0;
  if (valor === 0 || valor === 1) return valor;
  throw erroValidacao(`"${campo}" deve ser 0 ou 1 (ou true/false).`);
}

/**
 * Valida um patch de configuração (POST /api/ifood-direct/config) com
 * validação estrita. Não toca no banco; devolve o patch normalizado
 * (somente campos permitidos, booleanos como 0/1).
 *
 * Regras (Issue #20): `markup_ifood_pct >= 0`,
 * `estoque_minimo_seguranca >= 0` (inteiro), `sync_interval_min >= 1`
 * (inteiro). `merchant_id` é string (ou null para limpar).
 *
 * @param {object} patch corpo recebido no POST.
 * @returns {object} patch normalizado.
 * @throws {Error} com `statusHttp = 400` quando inválido.
 */
function validarPatchIfoodConfig(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw erroValidacao('corpo deve ser um objeto JSON com os campos a alterar.');
  }
  const normalizado = {};
  for (const [campo, valor] of Object.entries(patch)) {
    if (!CAMPOS_CONFIG_PERMITIDOS.has(campo)) {
      throw erroValidacao(`campo desconhecido: "${campo}".`);
    }
    if (campo === 'enabled' || campo === 'dry_run') {
      normalizado[campo] = normalizarBooleano(valor, campo);
    } else if (campo === 'merchant_id') {
      if (valor !== null && typeof valor !== 'string') {
        throw erroValidacao('"merchant_id" deve ser uma string ou null.');
      }
      normalizado[campo] = valor === null ? null : valor.trim();
    } else if (campo === 'markup_ifood_pct') {
      if (typeof valor !== 'number' || !Number.isFinite(valor) || valor < 0) {
        throw erroValidacao('"markup_ifood_pct" deve ser um número >= 0.');
      }
      normalizado[campo] = valor;
    } else if (campo === 'estoque_minimo_seguranca') {
      if (!ehInteiro(valor) || valor < 0) {
        throw erroValidacao('"estoque_minimo_seguranca" deve ser um inteiro >= 0.');
      }
      normalizado[campo] = valor;
    } else if (campo === 'sync_interval_min') {
      if (!ehInteiro(valor) || valor < 1) {
        throw erroValidacao('"sync_interval_min" deve ser um inteiro >= 1.');
      }
      normalizado[campo] = valor;
    }
  }
  if (Object.keys(normalizado).length === 0) {
    throw erroValidacao('nenhum campo válido para alterar.');
  }
  return normalizado;
}

module.exports = {
  IFOOD_SCHEMA_SQL,
  criarTabelasIfood,
  garantirSeedIfoodConfig,
  obterIfoodConfig,
  validarPatchIfoodConfig,
  CAMPOS_CONFIG_PERMITIDOS
};
