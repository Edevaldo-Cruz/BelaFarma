/**
 * tests/ifood-delta-sync.test.js
 *
 * Issue #23 — iFood Direto (Fase 3):
 * backend/services/ifood-regulatory-filter.service.js
 * backend/services/ifood-delta-sync.service.js
 * (trava regulatória fail-closed, preço iFood com markup + degraus
 * .00/.25/.50/.90 + teto PMC, pausa por estoque de segurança, delta por
 * hash SHA-256, dry_run e auditoria em ifood_sync_log).
 * Testes unitários isolados, 100% offline (SQLite :memory:).
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/ifood-delta-sync.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - validação de EAN-8/EAN-13 com dígito verificador GS1;
 *  - bloqueio regulatório (controlados, antimicrobianos, tarja preta,
 *    flags cadastrais, sem EAN, preço <= 0) e liberações documentadas
 *    (tarja vermelha sem retenção, exige_receita sozinho);
 *  - regra de preço + degrau + teto PMC + PMC abaixo do mínimo;
 *  - pausa por estoque de segurança (padrão 1) e status ATIVO;
 *  - hash de delta (idêntico para mesma entrada, diferente se muda);
 *  - idempotência de delta (2ª execução com 0 mudanças envia 0 itens);
 *  - dry-run (nada enviado, tudo registrado como DRY_RUN);
 *  - gravação em ifood_sync_log e fallback do log em memória quando a
 *    tabela não existe;
 *  - config padrão fail-closed (dry_run true) quando ifood_config não
 *    existe e PENDENTE_INTEGRACAO quando ifood-api.service.js (Fase 1)
 *    ainda não existe.
 *
 * Os testes de sync precisam do better-sqlite3 do backend; se ele não
 * for resolvido neste ambiente, são pulados com aviso (mesmo padrão de
 * tests/asymmetric-pricing.test.js e tests/ruptura-critica.test.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const filtro = require('../backend/services/ifood-regulatory-filter.service.js');
const delta = require('../backend/services/ifood-delta-sync.service.js');

const {
  validarEan,
  digitoVerificadorEan,
  avaliarElegibilidadeIfood,
  filtrarProdutosElegiveis
} = filtro;

const {
  carregarConfigIfood,
  calcularPrecoIfood,
  calcularEstoqueDisponivel,
  determinarStatus,
  calcularHashDelta,
  montarItemDelta,
  executarSyncDelta,
  obterLogsEmMemoria,
  limparLogsEmMemoria
} = delta;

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

// EANs válidos conhecidos (dígito verificador GS1 conferido à mão).
const EAN13_VALIDO = '4006381333931';
const EAN8_VALIDO = '96385074';

/** Gera um EAN-13 válido a partir de 12 dígitos base. */
function gerarEan13(base12) {
  return base12 + String(digitoVerificadorEan(base12));
}

function produtoValido(sobreposicao = {}) {
  return {
    ean: EAN13_VALIDO,
    descricao: 'Paracetamol 750mg',
    apresentacao: 'Caixa com 20 comprimidos',
    preco_venda_vigente: 12.0,
    saldo: 10,
    ...sobreposicao
  };
}

// ---------------------------------------------------------------- EAN ---

describe('validarEan — EAN-8/EAN-13 com dígito verificador GS1', () => {
  it('EAN-13 válido conhecido passa', () => {
    assert.equal(validarEan(EAN13_VALIDO), true);
  });

  it('EAN-8 válido conhecido passa', () => {
    assert.equal(validarEan(EAN8_VALIDO), true);
  });

  it('EAN-13 gerado a partir da base passa', () => {
    assert.equal(validarEan(gerarEan13('789123456789')), true);
    assert.equal(validarEan(gerarEan13('789600470021')), true);
  });

  it('dígito verificador errado reprova', () => {
    assert.equal(validarEan('4006381333932'), false);
    assert.equal(validarEan('96385075'), false);
  });

  it('tamanho errado reprova (7, 9, 12 e 14 dígitos)', () => {
    assert.equal(validarEan('1234567'), false);
    assert.equal(validarEan('123456789'), false);
    assert.equal(validarEan('400638133393'), false);
    assert.equal(validarEan('40063813339311'), false);
  });

  it('letras, vazio e null reprovam', () => {
    assert.equal(validarEan('abcdefghijklm'), false);
    assert.equal(validarEan(''), false);
    assert.equal(validarEan(null), false);
    assert.equal(validarEan(undefined), false);
  });

  it('espaços e hífens ao redor são tolerados', () => {
    assert.equal(validarEan(' 4006381333931 '), true);
  });
});

// ------------------------------------------------- trava regulatória ---

describe('avaliarElegibilidadeIfood — trava regulatória fail-closed', () => {
  it('produto comum (MIP) é elegível', () => {
    const r = avaliarElegibilidadeIfood(produtoValido());
    assert.deepEqual(r, { elegivel: true, motivo_bloqueio: null });
  });

  it('controlado por palavra-chave (clonazepam) bloqueia', () => {
    const r = avaliarElegibilidadeIfood(
      produtoValido({ descricao: 'Clonazepam 2mg', ean: gerarEan13('789123456780') })
    );
    assert.deepEqual(r, { elegivel: false, motivo_bloqueio: 'MEDICAMENTO_CONTROLADO' });
  });

  it('antimicrobiano por palavra-chave (amoxicilina) bloqueia', () => {
    const r = avaliarElegibilidadeIfood(
      produtoValido({ descricao: 'Amoxicilina 500mg', ean: gerarEan13('789123456781') })
    );
    assert.deepEqual(r, {
      elegivel: false,
      motivo_bloqueio: 'ANTIMICROBIANO_RETENCAO_RECEITA'
    });
  });

  it('flag tarja preta bloqueia mesmo sem palavra-chave na descrição', () => {
    const r = avaliarElegibilidadeIfood(
      produtoValido({ descricao: 'Produto X 10mg', tarja: 'PRETA' })
    );
    assert.deepEqual(r, { elegivel: false, motivo_bloqueio: 'TARJA_PRETA' });
  });

  it('flag controlado bloqueia', () => {
    const r = avaliarElegibilidadeIfood(produtoValido({ controlado: true }));
    assert.deepEqual(r, { elegivel: false, motivo_bloqueio: 'MEDICAMENTO_CONTROLADO' });
  });

  it('flag antimicrobiano bloqueia', () => {
    const r = avaliarElegibilidadeIfood(produtoValido({ antimicrobiano: true }));
    assert.deepEqual(r, {
      elegivel: false,
      motivo_bloqueio: 'ANTIMICROBIANO_RETENCAO_RECEITA'
    });
  });

  it('flag retencao_receita bloqueia', () => {
    const r = avaliarElegibilidadeIfood(produtoValido({ retencao_receita: true }));
    assert.deepEqual(r, { elegivel: false, motivo_bloqueio: 'RETENCAO_DE_RECEITA' });
  });

  it('sem EAN bloqueia com EAN_INVALIDO', () => {
    const r = avaliarElegibilidadeIfood(produtoValido({ ean: '123' }));
    assert.deepEqual(r, { elegivel: false, motivo_bloqueio: 'EAN_INVALIDO' });
  });

  it('preço zero bloqueia com PRECO_INVALIDO', () => {
    const r = avaliarElegibilidadeIfood(produtoValido({ preco_venda_vigente: 0 }));
    assert.deepEqual(r, { elegivel: false, motivo_bloqueio: 'PRECO_INVALIDO' });
  });

  it('tarja vermelha SEM retenção é elegível (decisão documentada)', () => {
    const r = avaliarElegibilidadeIfood(
      produtoValido({ descricao: 'Losartana potassica 50mg', tarja: 'VERMELHA' })
    );
    assert.deepEqual(r, { elegivel: true, motivo_bloqueio: null });
  });

  it('exige_receita sozinho não bloqueia (só retenção bloqueia)', () => {
    const r = avaliarElegibilidadeIfood(produtoValido({ exige_receita: true }));
    assert.deepEqual(r, { elegivel: true, motivo_bloqueio: null });
  });

  it('filtrarProdutosElegiveis separa elegíveis e bloqueados com motivo', () => {
    const { elegiveis, bloqueados } = filtrarProdutosElegiveis([
      produtoValido(),
      produtoValido({ descricao: 'Clonazepam 2mg', ean: gerarEan13('789123456782') }),
      produtoValido({ descricao: 'Amoxicilina 500mg', ean: gerarEan13('789123456783') })
    ]);
    assert.equal(elegiveis.length, 1);
    assert.equal(bloqueados.length, 2);
    assert.deepEqual(
      bloqueados.map((b) => b.motivo_bloqueio).sort(),
      ['ANTIMICROBIANO_RETENCAO_RECEITA', 'MEDICAMENTO_CONTROLADO']
    );
  });
});

// ---------------------------------------------------------- preço ---

describe('calcularPrecoIfood — markup + degrau + teto PMC', () => {
  it('markup 10% sobre R$ 10,00 → R$ 11,00', () => {
    assert.deepEqual(calcularPrecoIfood(10.0, 10), {
      precoIfood: 11.0,
      motivoBloqueio: null
    });
  });

  it('sem markup, R$ 10,01 arredonda para cima → R$ 10,25', () => {
    assert.deepEqual(calcularPrecoIfood(10.01, 0), {
      precoIfood: 10.25,
      motivoBloqueio: null
    });
  });

  it('R$ 10,26 sem markup → R$ 10,50', () => {
    assert.deepEqual(calcularPrecoIfood(10.26, 0), {
      precoIfood: 10.5,
      motivoBloqueio: null
    });
  });

  it('PMC 21,00 limita preço de R$ 22,00 ao teto (degrau .00)', () => {
    assert.deepEqual(calcularPrecoIfood(20.0, 10, 21.0), {
      precoIfood: 21.0,
      motivoBloqueio: null
    });
  });

  it('PMC 20,90 limita preço de R$ 22,00 ao maior degrau <= teto', () => {
    assert.deepEqual(calcularPrecoIfood(20.0, 10, 20.9), {
      precoIfood: 20.9,
      motivoBloqueio: null
    });
  });

  it('PMC abaixo do menor degrau bloqueia (PMC_ABAIXO_DO_MINIMO)', () => {
    assert.deepEqual(calcularPrecoIfood(10.0, 0, 0.1), {
      precoIfood: null,
      motivoBloqueio: 'PMC_ABAIXO_DO_MINIMO'
    });
  });

  it('preço zero ou negativo bloqueia (PRECO_INVALIDO)', () => {
    assert.deepEqual(calcularPrecoIfood(0, 0), {
      precoIfood: null,
      motivoBloqueio: 'PRECO_INVALIDO'
    });
    assert.deepEqual(calcularPrecoIfood(-5, 0), {
      precoIfood: null,
      motivoBloqueio: 'PRECO_INVALIDO'
    });
  });
});

// ------------------------------------------- estoque / status / hash ---

describe('estoque de segurança, status e hash de delta', () => {
  it('saldo 1 com mínimo 1 → PAUSADO', () => {
    assert.equal(determinarStatus(1, 1), 'PAUSADO');
  });

  it('saldo 0 com mínimo 1 → PAUSADO', () => {
    assert.equal(determinarStatus(0, 1), 'PAUSADO');
  });

  it('saldo 2 com mínimo 1 → ATIVO', () => {
    assert.equal(determinarStatus(2, 1), 'ATIVO');
  });

  it('calcularEstoqueDisponivel arredonda para baixo e nunca negativiza', () => {
    assert.equal(calcularEstoqueDisponivel(7.9), 7);
    assert.equal(calcularEstoqueDisponivel(-3), 0);
    assert.equal(calcularEstoqueDisponivel(null), 0);
  });

  it('mesma entrada gera o mesmo hash', () => {
    const a = calcularHashDelta({ precoIfood: 13.25, estoqueDisponivel: 10, status: 'ATIVO' });
    const b = calcularHashDelta({ precoIfood: 13.25, estoqueDisponivel: 10, status: 'ATIVO' });
    assert.equal(a, b);
    assert.equal(a.length, 64);
  });

  it('preço, estoque ou status diferente muda o hash', () => {
    const base = { precoIfood: 13.25, estoqueDisponivel: 10, status: 'ATIVO' };
    const hashBase = calcularHashDelta(base);
    assert.notEqual(calcularHashDelta({ ...base, precoIfood: 13.5 }), hashBase);
    assert.notEqual(calcularHashDelta({ ...base, estoqueDisponivel: 9 }), hashBase);
    assert.notEqual(calcularHashDelta({ ...base, status: 'PAUSADO' }), hashBase);
  });

  it('montarItemDelta aplica trava, preço, status e hash juntos', () => {
    const item = montarItemDelta(produtoValido(), {
      markup_ifood_pct: 10,
      estoque_minimo_seguranca: 1,
      dry_run: true
    });
    assert.equal(item.elegivel, true);
    assert.equal(item.preco_ifood, 13.25);
    assert.equal(item.estoque_disponivel, 10);
    assert.equal(item.status, 'ATIVO');
    assert.equal(typeof item.hash, 'string');
  });

  it('montarItemDelta pausa com saldo no mínimo e respeita PMC do produto', () => {
    const item = montarItemDelta(
      produtoValido({ saldo: 1, preco_venda_vigente: 20.0, pmc: 21.0 }),
      { markup_ifood_pct: 10, estoque_minimo_seguranca: 1, dry_run: true }
    );
    assert.equal(item.status, 'PAUSADO');
    assert.equal(item.preco_ifood, 21.0);
  });
});

// ------------------------------------------------------------- sync ---

describe('executarSyncDelta — delta, dry-run e auditoria (SQLite :memory:)', () => {
  function criarBanco() {
    if (!Database) {
      console.warn('[ifood-delta-sync.test] better-sqlite3 não resolvido — pulando teste.');
      return null;
    }
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE compras_estoque_cache (
        produto_id INTEGER PRIMARY KEY,
        descricao TEXT NOT NULL,
        apresentacao TEXT,
        ean TEXT,
        saldo REAL DEFAULT 0,
        preco_venda_vigente REAL DEFAULT 0
      );
      CREATE TABLE ifood_config (
        chave TEXT PRIMARY KEY,
        valor TEXT
      );
      CREATE TABLE ifood_catalog_map (
        ean TEXT PRIMARY KEY,
        last_sync_hash TEXT,
        status TEXT,
        atualizado_em TEXT
      );
      CREATE TABLE ifood_sync_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ean TEXT,
        descricao TEXT,
        preco_ifood REAL,
        estoque_disponivel INTEGER,
        status TEXT,
        acao TEXT,
        hash_anterior TEXT,
        hash_novo TEXT,
        dry_run INTEGER,
        motivo TEXT,
        criado_em TEXT
      );
    `);
    return db;
  }

  function semearBanco(db) {
    db.prepare(
      "INSERT INTO ifood_config (chave, valor) VALUES ('markup_ifood_pct', '10')"
    ).run();
    db.prepare(
      "INSERT INTO ifood_config (chave, valor) VALUES ('estoque_minimo_seguranca', '1')"
    ).run();
    db.prepare(
      "INSERT INTO ifood_config (chave, valor) VALUES ('dry_run', 'false')"
    ).run();
    const inserir = db.prepare(
      `INSERT INTO compras_estoque_cache
         (produto_id, descricao, apresentacao, ean, saldo, preco_venda_vigente)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    // 1 — elegível, ATIVO (12,00 + 10% = 13,20 → degrau 13,25)
    inserir.run(1, 'Paracetamol 750mg', 'Caixa com 20 comprimidos', EAN13_VALIDO, 10, 12.0);
    // 2 — bloqueado: controlado
    inserir.run(2, 'Clonazepam 2mg', 'Caixa com 30 comprimidos', gerarEan13('789123456780'), 5, 25.0);
    // 3 — bloqueado: antimicrobiano
    inserir.run(3, 'Amoxicilina 500mg', 'Caixa com 21 capsulas', gerarEan13('789123456781'), 8, 18.0);
    // 4 — elegível, PAUSADO (saldo 1 <= mínimo 1; 8,00 + 10% = 8,80 → 8,90)
    inserir.run(4, 'Dipirona 500mg/ml', 'Frasco 20ml', gerarEan13('789123456782'), 1, 8.0);
    // 5 — bloqueado: EAN inválido
    inserir.run(5, 'Vitamina C 1g', 'Caixa com 10 comprimidos', '123', 20, 15.0);
    // 6 — bloqueado: preço zero
    inserir.run(6, 'Omeprazol 20mg', 'Caixa com 28 capsulas', gerarEan13('789123456783'), 3, 0);
  }

  it('dry-run: 2 com mudança, 0 enviados, 4 bloqueados, tudo auditado', async () => {
    const db = criarBanco();
    if (!db) return;
    semearBanco(db);
    const resumo = await executarSyncDelta(db, { dryRun: true });
    assert.equal(resumo.dry_run, true);
    assert.equal(resumo.total_avaliados, 6);
    assert.equal(resumo.elegiveis, 2);
    assert.equal(resumo.bloqueados, 4);
    assert.equal(resumo.com_mudanca, 2);
    assert.equal(resumo.enviados, 0);
    assert.equal(resumo.dry_run_pulados, 2);
    assert.equal(resumo.pausados, 1);
    assert.equal(resumo.ativos, 1);
    assert.equal(resumo.itens.filter((i) => i.acao === 'DRY_RUN').length, 2);
    const log = db.prepare('SELECT COUNT(*) AS n FROM ifood_sync_log').get();
    assert.equal(log.n, 6);
    const logDry = db
      .prepare("SELECT COUNT(*) AS n FROM ifood_sync_log WHERE acao = 'DRY_RUN'")
      .get();
    assert.equal(logDry.n, 2);
  });

  it('idempotência: 2ª execução com 0 mudanças envia 0 itens', async () => {
    const db = criarBanco();
    if (!db) return;
    semearBanco(db);
    const chamadas = [];
    const stub = async (item) => {
      chamadas.push(item.ean);
      return { enviado: true };
    };
    const primeira = await executarSyncDelta(db, {
      dryRun: false,
      enviarAtualizacao: stub
    });
    assert.equal(primeira.enviados, 2);
    assert.equal(chamadas.length, 2);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM ifood_catalog_map').get().n,
      2
    );

    const segunda = await executarSyncDelta(db, {
      dryRun: false,
      enviarAtualizacao: stub
    });
    assert.equal(segunda.com_mudanca, 0);
    assert.equal(segunda.enviados, 0);
    assert.equal(segunda.sem_mudanca, 2);
    assert.equal(chamadas.length, 2);
  });

  it('mudança de preço ou estoque reabre o delta só do item alterado', async () => {
    const db = criarBanco();
    if (!db) return;
    semearBanco(db);
    const stub = async () => ({ enviado: true });
    await executarSyncDelta(db, { dryRun: false, enviarAtualizacao: stub });
    db.prepare(
      'UPDATE compras_estoque_cache SET preco_venda_vigente = 15.0 WHERE produto_id = 1'
    ).run();
    const resumo = await executarSyncDelta(db, {
      dryRun: false,
      enviarAtualizacao: stub
    });
    assert.equal(resumo.com_mudanca, 1);
    assert.equal(resumo.enviados, 1);
    assert.equal(resumo.itens.find((i) => i.acao === 'ENVIADO').ean, EAN13_VALIDO);
  });

  it('sem ifood_config, o padrão fail-closed é dry_run true', () => {
    const db = criarBanco();
    if (!db) return;
    // Apaga a tabela de config para simular a Fase 1 ainda ausente.
    db.exec('DROP TABLE ifood_config');
    const config = carregarConfigIfood(db);
    assert.equal(config.dry_run, true);
    assert.equal(config.markup_ifood_pct, 0);
    assert.equal(config.estoque_minimo_seguranca, 1);
  });

  it('sem ifood_sync_log, a auditoria cai para o log em memória', async () => {
    const db = criarBanco();
    if (!db) return;
    semearBanco(db);
    db.exec('DROP TABLE ifood_sync_log');
    db.exec('DROP TABLE ifood_catalog_map');
    limparLogsEmMemoria();
    const resumo = await executarSyncDelta(db, { dryRun: true });
    assert.equal(resumo.total_avaliados, 6);
    assert.equal(obterLogsEmMemoria().length, 6);
    assert.equal(
      obterLogsEmMemoria().filter((l) => l.acao === 'DRY_RUN').length,
      2
    );
  });

  it('sem ifood-api.service.js, o envio fica PENDENTE_INTEGRACAO sem avançar o hash', async () => {
    let apiAusente = false;
    try {
      require('../backend/services/ifood-api.service.js');
    } catch (e) {
      apiAusente = true;
    }
    if (!apiAusente) {
      console.warn(
        '[ifood-delta-sync.test] ifood-api.service.js existe (Fase 1 mergeada) — pulando teste de PENDENTE_INTEGRACAO.'
      );
      return;
    }
    const db = criarBanco();
    if (!db) return;
    semearBanco(db);
    const resumo = await executarSyncDelta(db, { dryRun: false });
    assert.equal(resumo.enviados, 0);
    assert.equal(resumo.pendentes_integracao, 2);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM ifood_catalog_map').get().n,
      0
    );
    // 2ª execução tenta de novo (o hash não avançou).
    const resumo2 = await executarSyncDelta(db, { dryRun: false });
    assert.equal(resumo2.com_mudanca, 2);
    assert.equal(resumo2.pendentes_integracao, 2);
  });

  it('cache ausente devolve erro CACHE_INDISPONIVEL sem lançar exceção', async () => {
    const db = criarBanco();
    if (!db) return;
    db.exec('DROP TABLE compras_estoque_cache');
    const resumo = await executarSyncDelta(db, { dryRun: true });
    assert.equal(resumo.erro, 'CACHE_INDISPONIVEL');
    assert.equal(resumo.total_avaliados, 0);
  });
});
