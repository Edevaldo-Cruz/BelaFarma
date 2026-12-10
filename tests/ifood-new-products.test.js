/**
 * tests/ifood-new-products.test.js
 *
 * Issue #25 — iFood Direto (Fase 4): Descoberta de produtos novos por EAN,
 * limpeza de títulos e fila de revisão:
 * backend/services/ifood-new-products.service.js
 * backend/ifood-direct-endpoints.js (GET /catalog/pendentes,
 * POST /catalog/descobrir-novos, POST /catalog/:id/aprovar,
 * POST /catalog/:id/rejeitar — rotas novas; o router em si não é testado
 * aqui, só o serviço)
 *
 * Testes unitários isolados, 100% offline (sem credenciais reais, sem
 * chamadas ao iFood e sem chamadas externas): o gancho de enriquecimento
 * por IA só é exercitado quando o próprio teste o injeta, e o SQLite é
 * `:memory:`. Nenhum teste abre o banco real.
 *
 * Como rodar só esta suíte:
 *   npm run test:ifood
 *   node --experimental-strip-types --test tests/ifood-new-products.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - limpeza determinística de nome comercial (abreviações, dosagens,
 *    "C/20", conectores, entrada vazia);
 *  - descoberta de elegíveis nas três fontes (compras_estoque_cache,
 *    products, digifarma_products_cache) com dedupe por EAN;
 *  - exclusão de controlados, antimicrobianos, sem EAN/EAN inválido,
 *    já mapeados, sem estoque e sem preço;
 *  - dry_run sem gravar, re-descoberta idempotente, estoque mínimo da
 *    configuração, gancho de IA (sucesso e falha) e payload GS1;
 *  - fila de revisão: listar pendentes, aprovar, rejeitar (com motivo),
 *    erros 400/404.
 *
 * Os testes de SQLite precisam do better-sqlite3 do backend; se ele não for
 * resolvido neste ambiente, são pulados com aviso (mesmo padrão de
 * tests/ifood-catalog-import.test.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const novosProdutos = require('../backend/services/ifood-new-products.service.js');
const ifoodSchema = require('../backend/services/ifood-schema.js');

const {
  descobrirNovosProdutos,
  listarPendentes,
  aprovarCandidato,
  rejeitarCandidato,
  limparTituloComercial,
  prepararPayloadCatalogoGlobal,
  normalizarEan
} = novosProdutos;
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

// EANs válidos (dígito verificador GS1 conferido pela trava regulatória):
// 4006381333931, 5901234123457, 7890000000017, 7890000000024,
// 7890000000031, 7890000000048, 7890000000055 e 7890000000062 (EAN-13),
// 96385074 e 12345670 (EAN-8). 5901234123458 tem o dígito verificador
// errado (deveria ser 7).
const EAN_DIPIRONA = '4006381333931';
const EAN_CLONAZEPAM = '5901234123457';
const EAN_MAPEADO = '7890000000017';
const EAN_SEM_PRECO = '7890000000024';
const EAN_SHAMPOO = '7890000000031';
const EAN_AMOXICILINA = '7890000000048';
const EAN_SEM_ESTOQUE = '7890000000055';
const EAN_VITAMINA_C = '7890000000062';
const EAN_SABONETE = '96385074';
const EAN_INVALIDO = '5901234123458';

function criarBancoTeste() {
  if (!Database) return null;
  const db = new Database(':memory:');
  criarTabelasIfood(db);
  garantirSeedIfoodConfig(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS compras_estoque_cache (
      produto_id TEXT PRIMARY KEY,
      descricao TEXT,
      apresentacao TEXT,
      ean TEXT,
      saldo REAL,
      preco_venda_vigente REAL
    );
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
  const inserirCache = db.prepare(
    `INSERT INTO compras_estoque_cache
       (produto_id, descricao, apresentacao, ean, saldo, preco_venda_vigente)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  inserirCache.run('DIP001', 'DIPIRONA 500MG COMP C/20', 'Comprimido', EAN_DIPIRONA, 10, 12.9);
  inserirCache.run('CLO001', 'Clonazepam 2mg COMP', 'Comprimido', EAN_CLONAZEPAM, 8, 25.0);
  inserirCache.run('AMO001', 'Amoxicilina 500mg CAP', 'Cápsula', EAN_AMOXICILINA, 6, 18.0);
  inserirCache.run('PAR001', 'Paracetamol 750mg COMP', 'Comprimido', EAN_SEM_PRECO, 5, 0);
  inserirCache.run('SHA001', 'SHAMP JOHNSONS BABY 200ML', 'Frasco', EAN_SHAMPOO, 5, 18.5);
  inserirCache.run('CRE001', 'Creme Hidratante 200g', 'Pote', null, 9, 9.9);
  inserirCache.run('VITD01', 'Vitamina D 2000UI CAP', 'Cápsula', EAN_SEM_ESTOQUE, 0, 9.9);
  inserirCache.run('PAR002', 'Paracetamol 500mg COMP', 'Comprimido', EAN_MAPEADO, 20, 15.0);
  inserirCache.run('INV001', 'Produto EAN inválido', 'Caixa', EAN_INVALIDO, 4, 7.5);
  db.prepare(
    `INSERT INTO products (code, barcode, name, presentation, sale_price, stock_qty)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run('P100', EAN_VITAMINA_C, 'VITAMINA C 1G COMP', 'Comprimido', 22.0, 7);
  // Dipirona duplicada em products: o cache vence no dedupe por EAN.
  db.prepare(
    `INSERT INTO products (code, barcode, name, presentation, sale_price, stock_qty)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run('P101', EAN_DIPIRONA, 'Dipirona 500mg duplicada', 'Comprimido', 12.9, 10);
  db.prepare(
    `INSERT INTO digifarma_products_cache
       (codigo_barras, produto_id, descricao, estoque_atual, preco_venda)
     VALUES (?, ?, ?, ?, ?)`
  ).run(EAN_SABONETE, 'D200', 'SABONETE LIQ 250ML', 12, 8.5);
  // Shampoo duplicado no cache do Digifarma: o cache de estoque vence.
  db.prepare(
    `INSERT INTO digifarma_products_cache
       (codigo_barras, produto_id, descricao, estoque_atual, preco_venda)
     VALUES (?, ?, ?, ?, ?)`
  ).run(EAN_SHAMPOO, 'D201', 'Shampoo duplicado', 5, 18.5);
  // Um produto já mapeado (qualquer status exclui da descoberta).
  db.prepare(
    `INSERT INTO ifood_catalog_map
       (id, product_code, ean, titulo_ifood, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'PENDENTE_REVISAO', ?, ?)`
  ).run(EAN_MAPEADO, 'P-ANTIGO', EAN_MAPEADO, 'Paracetamol 500mg', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
  return db;
}

function pularSemBanco() {
  console.warn('[SKIP] better-sqlite3 não resolvido — pulando testes de SQLite.');
}

// ---------------------------------------------------------------------------
// limparTituloComercial
// ---------------------------------------------------------------------------

describe('limparTituloComercial — limpeza determinística do nome comercial', () => {
  it('expande abreviações de farmácia e capitaliza', () => {
    assert.equal(limparTituloComercial('DIPIRONA 500MG COMP C/20'), 'Dipirona 500mg Comprimido com 20');
    assert.equal(limparTituloComercial('AMOXICILINA 500MG CAP'), 'Amoxicilina 500mg Cápsula');
    assert.equal(limparTituloComercial('SHAMP JOHNSONS BABY 200ML'), 'Shampoo Johnsons Baby 200ml');
    assert.equal(limparTituloComercial('SABONETE LIQ 250ML'), 'Sabonete Líquido 250ml');
    assert.equal(limparTituloComercial('GEL ANTISSEPTICO 70% 500ML'), 'Gel Antisseptico 70% 500ml');
  });

  it('mantém dosagens e números em minúsculo', () => {
    assert.equal(limparTituloComercial('VITAMINA C 1G COMP'), 'Vitamina C 1g Comprimido');
    assert.equal(limparTituloComercial('DIPIRONA 500MG/ML 20ML'), 'Dipirona 500mg/ml 20ml');
  });

  it('"C/20" vira "com 20" e conectores ficam em minúsculo', () => {
    assert.equal(limparTituloComercial('CAIXA DE COMP C/10'), 'Caixa de Comprimido com 10');
    assert.equal(limparTituloComercial('OLEO DE AMENDOAS 100ML'), 'Oleo de Amendoas 100ml');
  });

  it('devolve string vazia para entrada ausente ou vazia', () => {
    assert.equal(limparTituloComercial(null), '');
    assert.equal(limparTituloComercial(undefined), '');
    assert.equal(limparTituloComercial(''), '');
    assert.equal(limparTituloComercial('   '), '');
  });

  it('não expande palavras desconhecidas — só capitaliza', () => {
    assert.equal(limparTituloComercial('XYZ 100MG'), 'Xyz 100mg');
  });
});

// ---------------------------------------------------------------------------
// normalizarEan (alinhado à trava regulatória, não à Fase 2)
// ---------------------------------------------------------------------------

describe('normalizarEan — alinhado à trava regulatória', () => {
  it('aceita EAN-13 e EAN-8 válidos', () => {
    assert.equal(normalizarEan('4006381333931'), '4006381333931');
    assert.equal(normalizarEan('96385074'), '96385074');
    assert.equal(normalizarEan('12345670'), '12345670');
  });

  it('rejeita o EAN-8 que a Fase 2 aceitava por engano', () => {
    // '12345678' tem dígito verificador errado (o correto seria 0);
    // a Fase 2 o aceitava por pesar os dígitos da esquerda para a direita.
    assert.equal(normalizarEan('12345678'), null);
    assert.equal(normalizarEan('5901234123458'), null);
  });
});

// ---------------------------------------------------------------------------
// descobrirNovosProdutos
// ---------------------------------------------------------------------------

describe('descobrirNovosProdutos — descoberta de produtos novos por EAN', () => {
  it('descobre elegíveis das três fontes e dedupa por EAN', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const relatorio = await descobrirNovosProdutos(db, { dryRun: false });
      // 9 EANs únicos no local + 2 sem EAN = 11 linhas locais.
      assert.equal(relatorio.total_locais, 11);
      assert.equal(relatorio.ja_mapeados, 1);
      assert.equal(relatorio.sem_ean_valido, 2);
      assert.equal(relatorio.bloqueados_regulatorio, 3);
      assert.equal(relatorio.sem_estoque, 1);
      assert.equal(relatorio.novos_candidatos, 4);
      assert.equal(relatorio.inseridos, 4);

      const eans = relatorio.candidatos.map((c) => c.ean).sort();
      assert.deepEqual(eans, [EAN_DIPIRONA, EAN_SABONETE, EAN_SHAMPOO, EAN_VITAMINA_C].sort());

      const dipirona = relatorio.candidatos.find((c) => c.ean === EAN_DIPIRONA);
      assert.equal(dipirona.titulo_limpo, 'Dipirona 500mg Comprimido com 20');
      assert.equal(dipirona.fonte, 'compras_estoque_cache');
      assert.equal(dipirona.product_code, 'DIP001');

      const linhas = db.prepare('SELECT * FROM ifood_catalog_map ORDER BY ean').all();
      // 1 pré-mapeado + 4 novos = 5 linhas.
      assert.equal(linhas.length, 5);
      const inserida = db
        .prepare('SELECT * FROM ifood_catalog_map WHERE ean = ?')
        .get(EAN_DIPIRONA);
      assert.equal(inserida.id, EAN_DIPIRONA);
      assert.equal(inserida.status, 'PENDENTE_REVISAO');
      assert.equal(inserida.titulo_ifood, 'Dipirona 500mg Comprimido com 20');
    } finally {
      db.close();
    }
  });

  it('exclui controlados e antimicrobianos com o motivo da trava', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const relatorio = await descobrirNovosProdutos(db, { dryRun: true });
      assert.equal(relatorio.motivos_bloqueio.MEDICAMENTO_CONTROLADO, 1);
      assert.equal(relatorio.motivos_bloqueio.ANTIMICROBIANO_RETENCAO_RECEITA, 1);
      assert.equal(relatorio.motivos_bloqueio.PRECO_INVALIDO, 1);
      const motivos = relatorio.exemplos_bloqueados.map((e) => e.motivo_bloqueio);
      assert.ok(motivos.includes('MEDICAMENTO_CONTROLADO'));
      assert.ok(motivos.includes('ANTIMICROBIANO_RETENCAO_RECEITA'));
    } finally {
      db.close();
    }
  });

  it('exclui sem EAN e EAN inválido', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const relatorio = await descobrirNovosProdutos(db, { dryRun: true });
      assert.equal(relatorio.sem_ean_valido, 2);
      const eans = relatorio.candidatos.map((c) => c.ean);
      assert.ok(!eans.includes(EAN_INVALIDO));
    } finally {
      db.close();
    }
  });

  it('exclui já mapeados (qualquer status)', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const relatorio = await descobrirNovosProdutos(db, { dryRun: true });
      assert.equal(relatorio.ja_mapeados, 1);
      const eans = relatorio.candidatos.map((c) => c.ean);
      assert.ok(!eans.includes(EAN_MAPEADO));
    } finally {
      db.close();
    }
  });

  it('exclui sem estoque (saldo <= estoque mínimo de segurança)', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const relatorio = await descobrirNovosProdutos(db, { dryRun: true });
      assert.equal(relatorio.sem_estoque, 1);
      assert.equal(relatorio.estoque_minimo_seguranca, 1);
      const eans = relatorio.candidatos.map((c) => c.ean);
      assert.ok(!eans.includes(EAN_SEM_ESTOQUE));
    } finally {
      db.close();
    }
  });

  it('dry_run calcula o relatório sem gravar nada', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const relatorio = await descobrirNovosProdutos(db, { dryRun: true });
      assert.equal(relatorio.dry_run, true);
      assert.equal(relatorio.novos_candidatos, 4);
      assert.equal(relatorio.inseridos, 0);
      const total = db.prepare('SELECT COUNT(*) AS n FROM ifood_catalog_map').get().n;
      assert.equal(total, 1); // só o pré-mapeado
      const logs = db.prepare('SELECT COUNT(*) AS n FROM ifood_sync_log').get().n;
      assert.equal(logs, 1); // auditoria gravada mesmo em dry_run
    } finally {
      db.close();
    }
  });

  it('re-descoberta é idempotente: não duplica EAN', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      await descobrirNovosProdutos(db, { dryRun: false });
      const segunda = await descobrirNovosProdutos(db, { dryRun: false });
      assert.equal(segunda.novos_candidatos, 0);
      assert.equal(segunda.inseridos, 0);
      assert.equal(segunda.ja_mapeados, 5); // 1 pré-mapeado + 4 da 1ª rodada
      const total = db.prepare('SELECT COUNT(*) AS n FROM ifood_catalog_map').get().n;
      assert.equal(total, 5);
    } finally {
      db.close();
    }
  });

  it('respeita o estoque_minimo_seguranca da configuração', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      db.prepare('UPDATE ifood_config SET estoque_minimo_seguranca = 5').run();
      const relatorio = await descobrirNovosProdutos(db, { dryRun: true });
      assert.equal(relatorio.estoque_minimo_seguranca, 5);
      // Shampoo (saldo 5) sai; ficam Dipirona (10), Vitamina C (7) e Sabonete (12).
      assert.equal(relatorio.novos_candidatos, 3);
      assert.equal(relatorio.sem_estoque, 2);
      const eans = relatorio.candidatos.map((c) => c.ean);
      assert.ok(!eans.includes(EAN_SHAMPOO));
    } finally {
      db.close();
    }
  });

  it('gancho de IA injetável enriquece o título; gancho que falha mantém o título limpo', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const enriquecer = async (titulo) => `${titulo} [IA]`;
      const relatorio = await descobrirNovosProdutos(db, {
        dryRun: true,
        enriquecerTitulo: enriquecer
      });
      const dipirona = relatorio.candidatos.find((c) => c.ean === EAN_DIPIRONA);
      assert.equal(dipirona.titulo_limpo, 'Dipirona 500mg Comprimido com 20 [IA]');

      const quebrado = async () => {
        throw new Error('IA fora do ar');
      };
      const relatorio2 = await descobrirNovosProdutos(db, {
        dryRun: true,
        enriquecerTitulo: quebrado
      });
      const dipirona2 = relatorio2.candidatos.find((c) => c.ean === EAN_DIPIRONA);
      assert.equal(dipirona2.titulo_limpo, 'Dipirona 500mg Comprimido com 20');
    } finally {
      db.close();
    }
  });

  it('payload GS1 acompanha cada candidato', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const relatorio = await descobrirNovosProdutos(db, { dryRun: true });
      for (const candidato of relatorio.candidatos) {
        assert.equal(candidato.payload_gs1.gtin, candidato.ean);
        assert.equal(candidato.payload_gs1.nome, candidato.titulo_limpo);
        assert.equal(candidato.payload_gs1.origem, 'descoberta-local');
      }
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Fila de revisão: listarPendentes / aprovarCandidato / rejeitarCandidato
// ---------------------------------------------------------------------------

describe('fila de revisão — pendentes, aprovar e rejeitar', () => {
  it('listarPendentes devolve só PENDENTE_REVISAO e respeita o limit', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      await descobrirNovosProdutos(db, { dryRun: false });
      db.prepare(
        `UPDATE ifood_catalog_map SET status = 'APROVADO' WHERE ean = ?`
      ).run(EAN_DIPIRONA);
      const todos = listarPendentes(db, 50);
      assert.equal(todos.length, 4); // 1 pré-mapeado + 3 novos (dipirona aprovada sai)
      assert.ok(todos.every((item) => item.status === 'PENDENTE_REVISAO'));
      const um = listarPendentes(db, 1);
      assert.equal(um.length, 1);
      assert.equal(um[0].status, 'PENDENTE_REVISAO');
    } finally {
      db.close();
    }
  });

  it('aprovar muda para APROVADO e a segunda aprovação falha', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      const aprovado = aprovarCandidato(db, EAN_MAPEADO);
      assert.equal(aprovado.status, 'APROVADO');
      assert.equal(aprovado.ean, EAN_MAPEADO);
      assert.throws(() => aprovarCandidato(db, EAN_MAPEADO), /não está PENDENTE_REVISAO/);
    } finally {
      db.close();
    }
  });

  it('rejeitar exige motivo e grava o motivo em last_error', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      assert.throws(() => rejeitarCandidato(db, EAN_MAPEADO, ''), /exige um motivo/);
      assert.throws(() => rejeitarCandidato(db, EAN_MAPEADO, '   '), /exige um motivo/);
      const rejeitado = rejeitarCandidato(db, EAN_MAPEADO, 'Foto ruim, cadastrar depois');
      assert.equal(rejeitado.status, 'REJEITADO');
      assert.equal(rejeitado.lastError, 'Foto ruim, cadastrar depois');
      const linha = db
        .prepare('SELECT status, last_error FROM ifood_catalog_map WHERE id = ?')
        .get(EAN_MAPEADO);
      assert.equal(linha.status, 'REJEITADO');
      assert.equal(linha.last_error, 'Foto ruim, cadastrar depois');
    } finally {
      db.close();
    }
  });

  it('aprovar candidato inexistente falha com 404', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      assert.throws(
        () => aprovarCandidato(db, '0000000000000'),
        (erro) => erro.statusHttp === 404
      );
      assert.throws(
        () => rejeitarCandidato(db, '0000000000000', 'motivo'),
        (erro) => erro.statusHttp === 404
      );
    } finally {
      db.close();
    }
  });

  it('rejeitar candidato já aprovado falha', async () => {
    const db = criarBancoTeste();
    if (!db) return pularSemBanco();
    try {
      aprovarCandidato(db, EAN_MAPEADO);
      assert.throws(
        () => rejeitarCandidato(db, EAN_MAPEADO, 'tarde demais'),
        /não está PENDENTE_REVISAO/
      );
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// prepararPayloadCatalogoGlobal
// ---------------------------------------------------------------------------

describe('prepararPayloadCatalogoGlobal — payload EAN para o Catálogo Global/GS1', () => {
  it('monta gtin, nome e descrição a partir do candidato', () => {
    const payload = prepararPayloadCatalogoGlobal({
      ean: EAN_DIPIRONA,
      titulo_limpo: 'Dipirona 500mg Comprimido com 20',
      titulo_original: 'DIPIRONA 500MG COMP C/20'
    });
    assert.equal(payload.gtin, EAN_DIPIRONA);
    assert.equal(payload.nome, 'Dipirona 500mg Comprimido com 20');
    assert.equal(payload.descricao, 'Dipirona 500mg Comprimido com 20');
    assert.equal(payload.origem, 'descoberta-local');
  });
});
