/**
 * tests/ifood-catalog-import.test.js
 *
 * Issue #22 — iFood Direto (Fase 2): Importador do catálogo atual do iFood
 * e conciliação por EAN:
 * backend/services/ifood-catalog-import.service.js
 * backend/ifood-direct-endpoints.js (POST /api/ifood-direct/importar-catalogo
 * — rota nova; o router em si não é testado aqui, só o serviço)
 *
 * Testes unitários isolados, 100% offline (sem credenciais reais nem
 * chamadas ao iFood): o cliente iFood é injetável (`opcoes.cliente`) com
 * `listarCatalogos` / `listarItensCatalogo` mockados, e o SQLite é
 * `:memory:`. Nenhum teste abre o banco real.
 *
 * Como rodar só esta suíte:
 *   npm run test:ifood
 *   node --experimental-strip-types --test tests/ifood-catalog-import.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - normalização de EAN-8/EAN-13 (só dígitos + dígito verificador GS1);
 *  - extração tolerante dos campos do item iFood (ean/gtin/barcode/
 *    externalCode/sku, título, foto, categoria, status ativo/inativo);
 *  - conciliação exata por EAN (`products.barcode` e
 *    `digifarma_products_cache.codigo_barras`);
 *  - itens sem match local, itens sem EAN válido e duplicados no iFood;
 *  - re-importação idempotente (sem duplicar EAN, sem resetar `status`);
 *  - `dry_run = 1` calcula o relatório sem gravar nada;
 *  - catálogo único, vários catálogos, nenhum catálogo e merchantId ausente.
 *
 * Os testes de SQLite precisam do better-sqlite3 do backend; se ele não for
 * resolvido neste ambiente, são pulados com aviso (mesmo padrão de
 * tests/ifood-api.test.js e tests/ruptura-critica.test.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const catalogoImport = require('../backend/services/ifood-catalog-import.service.js');
const ifoodSchema = require('../backend/services/ifood-schema.js');

const {
  importarCatalogoIfood,
  normalizarEan,
  extrairItemCatalogo,
  extrairCatalogos,
  extrairItens
} = catalogoImport;
const { criarTabelasIfood, garantirSeedIfoodConfig } = ifoodSchema;

let Database = null;
try {
  Database = require('../backend/node_modules/better-sqlite3');
} catch (errBackend) {
  try {
    Database = require('better-sqlite3');
  } catch (errRoot) {
    Database = null;
  }
}

// EANs válidos (dígito verificador GS1 conferido):
// 4006381333931 e 5901234123457 (EAN-13), 96385074 e 12345678 (EAN-8),
// 7890000000017 e 7890000000024 (EAN-13). 5901234123458 tem o dígito
// verificador errado (deveria ser 7).
const EAN_DIPIRONA = '4006381333931';
const EAN_VITAMINA_C = '5901234123457';
const EAN_SABONETE = '96385074';
const EAN_PARA = '7890000000017';
const EAN_SHAMPOO = '7890000000024';
const EAN_INVALIDO = '5901234123458';

function criarBancoTeste() {
  if (!Database) return null;
  const db = new Database(':memory:');
  criarTabelasIfood(db);
  garantirSeedIfoodConfig(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      code TEXT PRIMARY KEY,
      barcode TEXT,
      name TEXT NOT NULL,
      presentation TEXT,
      category_id INTEGER,
      sale_price REAL NOT NULL DEFAULT 0,
      stock_qty REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS digifarma_products_cache (
      codigo_barras TEXT PRIMARY KEY,
      produto_id TEXT,
      descricao TEXT NOT NULL,
      estoque_atual REAL,
      preco_venda REAL,
      atualizado_em TEXT
    );
  `);
  db.prepare("INSERT INTO products (code, barcode, name) VALUES ('P001', ?, 'Dipirona 500mg')").run(
    EAN_DIPIRONA
  );
  db.prepare("INSERT INTO products (code, barcode, name) VALUES ('P002', ?, 'Paracetamol 750mg')").run(
    EAN_PARA
  );
  db.prepare(
    'INSERT INTO digifarma_products_cache (codigo_barras, produto_id, descricao) VALUES (?, ?, ?)'
  ).run(EAN_VITAMINA_C, 'D100', 'Vitamina C 1g');
  return db;
}

/** Cliente iFood mockado: catálogos e itens fixos por catalogId. */
function criarClienteMock(catalogos, itensPorCatalogo) {
  return {
    listarCatalogos: async () => catalogos,
    listarItensCatalogo: async (_merchantId, catalogId) => itensPorCatalogo[catalogId] || []
  };
}

const CATALOGOS_MOCK = [
  { id: 'cat-1', name: 'Catálogo principal' },
  { id: 'cat-2', name: 'Perfumaria' }
];

function itensMock() {
  return {
    'cat-1': [
      {
        id: 'item-1',
        name: 'Dipirona Sódica 500mg/ml 20ml',
        ean: EAN_DIPIRONA,
        sku: EAN_DIPIRONA,
        categoryId: 'cat-med',
        imageUrl: 'https://exemplo.com/foto-dipirona.jpg',
        status: 'AVAILABLE'
      },
      {
        id: 'item-2',
        name: 'Vitamina C 1g',
        externalCode: EAN_VITAMINA_C,
        categoryId: 'cat-vit'
      },
      { id: 'item-3', name: 'Produto sem EAN', sku: 'SKU-SEM-EAN' },
      { id: 'item-4', name: 'EAN inválido', ean: EAN_INVALIDO },
      { id: 'item-5', name: 'Dipirona duplicada', ean: EAN_DIPIRONA },
      {
        id: 'item-6',
        name: 'Shampoo sem match',
        ean: EAN_SHAMPOO,
        imageUrl: 'https://exemplo.com/foto-shampoo.jpg'
      }
    ],
    'cat-2': [
      { id: 'item-7', name: 'Sabonete', gtin: EAN_SABONETE },
      { id: 'item-8', name: 'Paracetamol', ean: EAN_PARA, status: 'UNAVAILABLE' }
    ]
  };
}

// ---------------------------------------------------------------------------
// normalizarEan
// ---------------------------------------------------------------------------

describe('normalizarEan — EAN-8/EAN-13 com dígito verificador GS1', () => {
  it('aceita EAN-13 válido', () => {
    assert.equal(normalizarEan('4006381333931'), '4006381333931');
    assert.equal(normalizarEan('5901234123457'), '5901234123457');
  });

  it('aceita EAN-8 válido', () => {
    assert.equal(normalizarEan('96385074'), '96385074');
    assert.equal(normalizarEan('12345678'), '12345678');
  });

  it('remove formatação (espaços, traços) antes de validar', () => {
    assert.equal(normalizarEan('4006 3813 3393 1'), '4006381333931');
    assert.equal(normalizarEan('5901-2341-2345-7'), '5901234123457');
  });

  it('rejeita dígito verificador errado', () => {
    assert.equal(normalizarEan('5901234123458'), null);
    assert.equal(normalizarEan('96385075'), null);
  });

  it('rejeita tamanhos que não são 8 nem 13 dígitos', () => {
    assert.equal(normalizarEan('123456789'), null);
    assert.equal(normalizarEan('123456789012'), null);
    assert.equal(normalizarEan('12345678901234'), null);
  });

  it('rejeita ausente, vazio e sem dígitos', () => {
    assert.equal(normalizarEan(null), null);
    assert.equal(normalizarEan(undefined), null);
    assert.equal(normalizarEan(''), null);
    assert.equal(normalizarEan('SKU-SEM-EAN'), null);
  });
});

// ---------------------------------------------------------------------------
// extrairItemCatalogo / extrairCatalogos / extrairItens
// ---------------------------------------------------------------------------

describe('extrairItemCatalogo — extração tolerante do item iFood', () => {
  it('extrai todos os campos do formato canônico', () => {
    const extraido = extrairItemCatalogo({
      id: 'item-1',
      name: 'Dipirona Sódica 500mg/ml 20ml',
      ean: EAN_DIPIRONA,
      sku: 'SKU-1',
      categoryId: 'cat-med',
      imageUrl: 'https://exemplo.com/foto.jpg',
      status: 'AVAILABLE'
    });
    assert.equal(extraido.ean, EAN_DIPIRONA);
    assert.equal(extraido.ifood_item_id, 'item-1');
    assert.equal(extraido.ifood_sku, 'SKU-1');
    assert.equal(extraido.ifood_category_id, 'cat-med');
    assert.equal(extraido.titulo_ifood, 'Dipirona Sódica 500mg/ml 20ml');
    assert.equal(extraido.foto_url, 'https://exemplo.com/foto.jpg');
    assert.equal(extraido.ativo, true);
  });

  it('acha o EAN em gtin/barcode/externalCode/sku quando não há campo ean', () => {
    assert.equal(extrairItemCatalogo({ gtin: EAN_SABONETE }).ean, EAN_SABONETE);
    assert.equal(extrairItemCatalogo({ barcode: EAN_DIPIRONA }).ean, EAN_DIPIRONA);
    assert.equal(extrairItemCatalogo({ externalCode: EAN_VITAMINA_C }).ean, EAN_VITAMINA_C);
    assert.equal(extrairItemCatalogo({ sku: EAN_PARA }).ean, EAN_PARA);
  });

  it('status UNAVAILABLE vira inativo; sem status, presume ativo', () => {
    assert.equal(extrairItemCatalogo({ ean: EAN_DIPIRONA, status: 'UNAVAILABLE' }).ativo, false);
    assert.equal(extrairItemCatalogo({ ean: EAN_DIPIRONA, status: 'INACTIVE' }).ativo, false);
    assert.equal(extrairItemCatalogo({ ean: EAN_DIPIRONA }).ativo, true);
    assert.equal(extrairItemCatalogo({ ean: EAN_DIPIRONA, available: false }).ativo, false);
  });

  it('item sem EAN em nenhum campo fica com ean null', () => {
    const extraido = extrairItemCatalogo({ id: 'x', name: 'Sem EAN', sku: 'SKU-1' });
    assert.equal(extraido.ean, null);
    assert.equal(extraido.ifood_item_id, 'x');
  });
});

describe('extrairCatalogos / extrairItens — formatos de resposta', () => {
  it('aceita lista pura, { catalogs } e { data }', () => {
    assert.equal(extrairCatalogos([{ id: 'c1', name: 'A' }]).length, 1);
    assert.equal(extrairCatalogos({ catalogs: [{ id: 'c1' }] }).length, 1);
    assert.equal(extrairCatalogos({ data: [{ id: 'c1' }] }).length, 1);
    assert.equal(extrairCatalogos({}).length, 0);
    assert.equal(extrairCatalogos(null).length, 0);
  });

  it('aceita lista pura, { items } e { data } para itens', () => {
    assert.equal(extrairItens([{ ean: EAN_DIPIRONA }]).length, 1);
    assert.equal(extrairItens({ items: [{ ean: EAN_DIPIRONA }] }).length, 1);
    assert.equal(extrairItens({ data: [{ ean: EAN_DIPIRONA }] }).length, 1);
    assert.equal(extrairItens({}).length, 0);
  });
});

// ---------------------------------------------------------------------------
// importarCatalogoIfood — conciliação e persistência
// ---------------------------------------------------------------------------

describe('importarCatalogoIfood — conciliação por EAN', () => {
  it('concilia por EAN, conta sem match/sem EAN/duplicados e grava o mapa', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      const cliente = criarClienteMock(CATALOGOS_MOCK, itensMock());
      const relatorio = await importarCatalogoIfood(db, {
        merchantId: 'merchant-1',
        cliente,
        dryRun: false
      });
      assert.equal(relatorio.catalogos_importados, 2);
      assert.equal(relatorio.total_ifood, 8);
      assert.equal(relatorio.vinculados_automaticamente, 3);
      assert.equal(relatorio.sem_match_local, 2);
      assert.equal(relatorio.sem_ean_valido, 2);
      assert.equal(relatorio.duplicados_ifood, 1);
      assert.equal(relatorio.dry_run, false);

      const linhas = db.prepare('SELECT * FROM ifood_catalog_map ORDER BY ean').all();
      // 8 itens - 2 sem EAN - 1 duplicado = 5 linhas (EAN é UNIQUE).
      assert.equal(linhas.length, 5);

      const dipirona = db
        .prepare('SELECT * FROM ifood_catalog_map WHERE ean = ?')
        .get(EAN_DIPIRONA);
      assert.equal(dipirona.id, EAN_DIPIRONA);
      assert.equal(dipirona.product_code, 'P001');
      assert.equal(dipirona.titulo_ifood, 'Dipirona Sódica 500mg/ml 20ml');
      assert.equal(dipirona.foto_url, 'https://exemplo.com/foto-dipirona.jpg');
      assert.equal(dipirona.ifood_category_id, 'cat-med');
      assert.equal(dipirona.status, 'PENDENTE_REVISAO');

      const vitamina = db
        .prepare('SELECT * FROM ifood_catalog_map WHERE ean = ?')
        .get(EAN_VITAMINA_C);
      assert.equal(vitamina.product_code, 'D100');

      const shampoo = db
        .prepare('SELECT * FROM ifood_catalog_map WHERE ean = ?')
        .get(EAN_SHAMPOO);
      assert.equal(shampoo.product_code, null);
      assert.equal(shampoo.titulo_ifood, 'Shampoo sem match');
    } finally {
      db.close();
    }
  });

  it('dry_run = 1 calcula o relatório sem gravar nada', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      const cliente = criarClienteMock(CATALOGOS_MOCK, itensMock());
      const relatorio = await importarCatalogoIfood(db, {
        merchantId: 'merchant-1',
        cliente,
        dryRun: true
      });
      assert.equal(relatorio.total_ifood, 8);
      assert.equal(relatorio.vinculados_automaticamente, 3);
      assert.equal(relatorio.dry_run, true);
      const total = db.prepare('SELECT COUNT(*) AS n FROM ifood_catalog_map').get().n;
      assert.equal(total, 0);
    } finally {
      db.close();
    }
  });

  it('re-importação é idempotente: não duplica EAN e atualiza título/foto', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      const cliente = criarClienteMock(CATALOGOS_MOCK, itensMock());
      const primeira = await importarCatalogoIfood(db, {
        merchantId: 'merchant-1',
        cliente,
        dryRun: false
      });
      const segunda = await importarCatalogoIfood(db, {
        merchantId: 'merchant-1',
        cliente,
        dryRun: false
      });
      assert.deepEqual(
        {
          total_ifood: segunda.total_ifood,
          vinculados_automaticamente: segunda.vinculados_automaticamente,
          sem_match_local: segunda.sem_match_local,
          sem_ean_valido: segunda.sem_ean_valido,
          duplicados_ifood: segunda.duplicados_ifood
        },
        {
          total_ifood: primeira.total_ifood,
          vinculados_automaticamente: primeira.vinculados_automaticamente,
          sem_match_local: primeira.sem_match_local,
          sem_ean_valido: primeira.sem_ean_valido,
          duplicados_ifood: primeira.duplicados_ifood
        }
      );
      const total = db.prepare('SELECT COUNT(*) AS n FROM ifood_catalog_map').get().n;
      assert.equal(total, 5);

      // Título/foto novos no iFood atualizam a linha existente.
      const itensNovos = itensMock();
      itensNovos['cat-1'][0] = {
        ...itensNovos['cat-1'][0],
        name: 'Dipirona Sódica 500mg/ml 20ml (novo título)',
        imageUrl: 'https://exemplo.com/foto-nova.jpg'
      };
      await importarCatalogoIfood(db, {
        merchantId: 'merchant-1',
        cliente: criarClienteMock(CATALOGOS_MOCK, itensNovos),
        dryRun: false
      });
      const dipirona = db
        .prepare('SELECT * FROM ifood_catalog_map WHERE ean = ?')
        .get(EAN_DIPIRONA);
      assert.equal(dipirona.titulo_ifood, 'Dipirona Sódica 500mg/ml 20ml (novo título)');
      assert.equal(dipirona.foto_url, 'https://exemplo.com/foto-nova.jpg');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ifood_catalog_map').get().n, 5);
    } finally {
      db.close();
    }
  });

  it('re-importação não reseta o status de uma linha já revisada', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      const cliente = criarClienteMock(CATALOGOS_MOCK, itensMock());
      await importarCatalogoIfood(db, { merchantId: 'merchant-1', cliente, dryRun: false });
      db.prepare("UPDATE ifood_catalog_map SET status = 'ATIVO' WHERE ean = ?").run(EAN_DIPIRONA);
      await importarCatalogoIfood(db, { merchantId: 'merchant-1', cliente, dryRun: false });
      const dipirona = db
        .prepare('SELECT * FROM ifood_catalog_map WHERE ean = ?')
        .get(EAN_DIPIRONA);
      assert.equal(dipirona.status, 'ATIVO');
    } finally {
      db.close();
    }
  });

  it('catalogId importa só aquele catálogo', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      const cliente = criarClienteMock(CATALOGOS_MOCK, itensMock());
      const relatorio = await importarCatalogoIfood(db, {
        merchantId: 'merchant-1',
        cliente,
        catalogId: 'cat-2',
        dryRun: false
      });
      assert.equal(relatorio.catalogos_importados, 1);
      assert.equal(relatorio.total_ifood, 2);
      assert.equal(relatorio.vinculados_automaticamente, 1);
      assert.equal(relatorio.sem_match_local, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ifood_catalog_map').get().n, 2);
    } finally {
      db.close();
    }
  });

  it('sem catálogos, devolve relatório com erro e não quebra', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      const cliente = criarClienteMock([], {});
      const relatorio = await importarCatalogoIfood(db, {
        merchantId: 'merchant-1',
        cliente,
        dryRun: false
      });
      assert.equal(relatorio.total_ifood, 0);
      assert.equal(relatorio.erro, 'NENHUM_CATALOGO_ENCONTRADO');
    } finally {
      db.close();
    }
  });

  it('sem merchantId (nem opção nem config), rejeita com erro claro', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      const cliente = criarClienteMock(CATALOGOS_MOCK, itensMock());
      await assert.rejects(() => importarCatalogoIfood(db, { cliente, dryRun: true }), (erro) =>
        /merchantId é obrigatório/.test(erro.message)
      );
    } finally {
      db.close();
    }
  });

  it('usa o merchant_id da config quando a opção não é passada', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      db.prepare("UPDATE ifood_config SET merchant_id = 'merchant-config' WHERE id = 'primary'").run();
      let merchantUsado = null;
      const cliente = {
        listarCatalogos: async (merchantId) => {
          merchantUsado = merchantId;
          return [];
        },
        listarItensCatalogo: async () => []
      };
      await importarCatalogoIfood(db, { cliente, dryRun: true });
      assert.equal(merchantUsado, 'merchant-config');
    } finally {
      db.close();
    }
  });

  it('grava auditoria em ifood_sync_log visível no GET /logs', async () => {
    const db = criarBancoTeste();
    if (!db) {
      console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
      return;
    }
    try {
      const cliente = criarClienteMock(CATALOGOS_MOCK, itensMock());
      await importarCatalogoIfood(db, { merchantId: 'merchant-1', cliente, dryRun: false });
      const log = db
        .prepare("SELECT * FROM ifood_sync_log WHERE trigger_source = 'importar-catalogo'")
        .get();
      assert.ok(log);
      assert.equal(log.items_checked, 8);
      assert.equal(log.items_updated, 3);
      const resumo = JSON.parse(log.summary_json);
      assert.equal(resumo.total_ifood, 8);
      assert.equal(resumo.vinculados_automaticamente, 3);
    } finally {
      db.close();
    }
  });
});
