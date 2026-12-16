import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
const Database = backendRequire('better-sqlite3');
const express = backendRequire('express');

const security = require('../backend/security.js');
const priceGuard = require('../backend/services/crediario-price-guard.service.js');
const cliModule = require('../backend/scripts/recalcular-preco-crediario.js');
const createUnifiedCrediarioEndpoints = require('../backend/crediario-unified-endpoints.js');

describe('Recálculo e Robô Fiscalizador de Preços do Crediário (+20% final ,00 / ,50 / ,75)', () => {
  it('RCR-01: roundCrediario aplica +20% e arredonda para cima terminando em ,00, ,50 ou ,75 (inclui 1000 casos aleatórios)', () => {
    assert.strictEqual(priceGuard.roundCrediario(0), 0);
    assert.strictEqual(priceGuard.roundCrediario(-5), 0);
    assert.strictEqual(cliModule.roundCrediario(10.0), 12.0);
    assert.strictEqual(priceGuard.roundCrediario(10.01), 12.5);
    assert.strictEqual(priceGuard.roundCrediario(12.08), 14.5);
    assert.strictEqual(priceGuard.roundCrediario(12.09), 14.75);
    assert.strictEqual(priceGuard.roundCrediario(12.29), 14.75);
    assert.strictEqual(priceGuard.roundCrediario(12.3), 15.0);
    assert.strictEqual(priceGuard.roundCrediario(13.99), 17.0);
    assert.strictEqual(priceGuard.roundCrediario(1.0), 1.5);

    for (let i = 1; i <= 1000; i++) {
      const base = Number((i * 0.17 + 0.03).toFixed(2));
      const res = priceGuard.roundCrediario(base);
      const rem = Math.round(res * 100) % 100;
      assert.ok(rem === 0 || rem === 50 || rem === 75, `Base ${base} -> ${res} teve centavos inválidos (${rem})`);
      assert.ok(res + 1e-9 >= base * 1.2, `Base ${base} -> ${res} ficou abaixo de +20% (${base * 1.2})`);
    }
  });

  it('RCR-02: isPromoActive respeita PROMOCAO_PERMANENTE e janela de datas sem desvio UTC', () => {
    const refNow = new Date('2026-12-16T09:00:00');
    assert.strictEqual(priceGuard.isPromoActive({ PROD_PRPROMOCAO: 0 }, refNow), false);
    assert.strictEqual(
      priceGuard.isPromoActive({ PROD_PRPROMOCAO: 10, PROMOCAO_PERMANENTE: 'S', TERMINO_PROMOCAO: '2025-01-01' }, refNow),
      true
    );
    assert.strictEqual(priceGuard.isPromoActive({ PROD_PRPROMOCAO: 10, TERMINO_PROMOCAO: '2026-12-15' }, refNow), false);
    assert.strictEqual(priceGuard.isPromoActive({ PROD_PRPROMOCAO: 10, TERMINO_PROMOCAO: '2026-12-16' }, refNow), true);
    assert.strictEqual(priceGuard.isPromoActive({ PROD_PRPROMOCAO: 10, INICIO_PROMOCAO: '2026-12-20' }, refNow), false);
  });

  it('RCR-03: buildCrediarioPlan aplica aumentos, reduções, novos, sem teto M e protege venda corrompida (< R$ 1 vs promo 5x+)', () => {
    const refNow = new Date('2026-12-16T09:00:00');
    const rows = [
      // 1) Monitorado (M) com promoção vigente -> 139.90 * 1.2 = 167.88 -> 17.00? 168.00! (AUMENTO)
      {
        PRODUTO_ID: 28726,
        PRODUTO: 'TRAMAL RETARD',
        PROD_PRVENDA: 149.24,
        PROD_PRPROMOCAO: 139.9,
        PROD_PRCREDIARIO: 145.0,
        PROD_SALDO: 1,
        TIPO_PRECO: 'M'
      },
      // 2) Produto com crediário antigo alto demais -> REDUCAO (10 * 1.2 = 12.00)
      {
        PRODUTO_ID: 100,
        PRODUTO: 'PRODUTO CARO NO CREDIARIO',
        PROD_PRVENDA: 20.0,
        PROD_PRPROMOCAO: 10.0,
        PROD_PRCREDIARIO: 18.0,
        PROD_SALDO: 3,
        TIPO_PRECO: 'L'
      },
      // 3) Anomalia normal: promo > venda (26.90 > 21.50) -> usa venda 21.50 * 1.2 = 25.80 -> 26.00
      {
        PRODUTO_ID: 2332,
        PRODUTO: 'ESC DENTE COLGATE',
        PROD_PRVENDA: 21.5,
        PROD_PRPROMOCAO: 26.9,
        PROD_PRCREDIARIO: 22.5,
        PROD_SALDO: 2,
        TIPO_PRECO: 'L'
      },
      // 4) Anomalia extrema (venda R$ 0.10 corrompida vs promo R$ 14.99) -> usa promo 14.99 * 1.2 = 17.988 -> 18.00
      {
        PRODUTO_ID: 31481,
        PRODUTO: 'CHUP CLEAN CAPA SIL',
        PROD_PRVENDA: 0.1,
        PROD_PRPROMOCAO: 14.99,
        PROD_PRCREDIARIO: 17.99,
        PROD_SALDO: 1,
        TIPO_PRECO: 'L'
      },
      // 5) Zerado em estoque mas com crediário antigo -> entra no escopo e gera NOVO/REDUCAO/AUMENTO (12.50 * 1.2 = 15.00)
      {
        PRODUTO_ID: 200,
        PRODUTO: 'PRODUTO ZERADO COM CREDIARIO',
        PROD_PRVENDA: 12.5,
        PROD_PRPROMOCAO: 0,
        PROD_PRCREDIARIO: 14.0,
        PROD_SALDO: 0,
        TIPO_PRECO: 'L'
      },
      // 6) Já exatamente no padrão (12.50 * 1.2 = 15.00) -> IGUAL
      {
        PRODUTO_ID: 300,
        PRODUTO: 'JA NO PADRAO',
        PROD_PRVENDA: 12.5,
        PROD_PRPROMOCAO: 0,
        PROD_PRCREDIARIO: 15.0,
        PROD_SALDO: 1,
        TIPO_PRECO: 'L'
      },
      // 7) Sem preço -> SEM_PRECO
      {
        PRODUTO_ID: 400,
        PRODUTO: 'SEM PRECO',
        PROD_PRVENDA: 0,
        PROD_PRPROMOCAO: 0,
        PROD_PRCREDIARIO: 0,
        PROD_SALDO: 1,
        TIPO_PRECO: 'L'
      }
    ];

    const plan = priceGuard.buildCrediarioPlan(rows, refNow);

    assert.strictEqual(plan.stats.totalAnalisados, 7);
    assert.strictEqual(plan.stats.comSaldoPositivo, 6);
    assert.strictEqual(plan.stats.zeradosComCredOuPromo, 1);
    assert.strictEqual(plan.stats.totalAtualizaveis, 5);
    assert.strictEqual(plan.stats.totalSemAlteracao, 1);
    assert.strictEqual(plan.stats.totalSemPreco, 1);
    assert.strictEqual(plan.stats.aumentos, 4); // 28726, 2332, 31481, 200
    assert.strictEqual(plan.stats.reducoes, 1); // 100
    assert.strictEqual(plan.stats.anomaliasPromoMaior, 2);
    assert.strictEqual(plan.stats.basePromoProtecaoVendaBaixa, 1);
    assert.strictEqual(plan.stats.terminacoes.invalido, 0);

    const tramal = plan.items.find(i => i.produtoId === 28726);
    assert.strictEqual(tramal.precoCrediarioNovo, 168.0);

    const chup = plan.items.find(i => i.produtoId === 31481);
    assert.strictEqual(chup.origemBase, 'PROMOCAO_PROTECAO_VENDA_BAIXA');
    assert.strictEqual(chup.precoCrediarioNovo, 18.0);
  });

  it('RCR-04: runCrediarioPriceGuard grava backup, atualiza Digifarma (mock) + SQLite Belinha e rollback restaura tudo', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'belinha-pguard-'));
    const memDb = new Database(':memory:');
    memDb.exec(`
      CREATE TABLE products (
        code TEXT PRIMARY KEY,
        name TEXT,
        sale_price REAL,
        promo_price REAL,
        crediario_price REAL DEFAULT 0,
        updated_at TEXT
      );
      CREATE TABLE digifarma_products_cache (
        produto_id TEXT PRIMARY KEY,
        descricao TEXT,
        preco_crediario REAL DEFAULT 0,
        atualizado_em TEXT
      );
    `);
    memDb.prepare("INSERT INTO products (code, name, sale_price, promo_price, crediario_price) VALUES ('10', 'ITEM A', 10, 0, 11.0)").run();
    memDb.prepare("INSERT INTO products (code, name, sale_price, promo_price, crediario_price) VALUES ('20', 'ITEM B', 20, 15, 25.0)").run();
    memDb.prepare("INSERT INTO digifarma_products_cache (produto_id, descricao, preco_crediario) VALUES ('10', 'ITEM A', 11.0)").run();
    memDb.prepare("INSERT INTO digifarma_products_cache (produto_id, descricao, preco_crediario) VALUES ('20', 'ITEM B', 25.0)").run();

    const mockFbPrices = new Map([
      [10, 11.0],
      [20, 25.0]
    ]);
    const mockRows = [
      { PRODUTO_ID: 10, PRODUTO: 'ITEM A', PROD_PRVENDA: 10.0, PROD_PRPROMOCAO: 0, PROD_PRCREDIARIO: 11.0, PROD_SALDO: 2 },
      { PRODUTO_ID: 20, PRODUTO: 'ITEM B', PROD_PRVENDA: 20.0, PROD_PRPROMOCAO: 15.0, PROD_PRCREDIARIO: 25.0, PROD_SALDO: 1 }
    ];

    try {
      const res = await priceGuard.runCrediarioPriceGuard(memDb, {
        execute: true,
        trigger: 'manual',
        backupDir: tmpDir,
        fetchRowsFn: async () => mockRows,
        applyFirebirdFn: async (recs, getValFn) => {
          for (const r of recs) mockFbPrices.set(r.produtoId, getValFn(r));
          return recs.length;
        }
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.updatedFirebird, 2);
      assert.ok(fs.existsSync(res.backupJsonPath));
      assert.strictEqual(mockFbPrices.get(10), 12.0); // 10 * 1.2 = 12.00
      assert.strictEqual(mockFbPrices.get(20), 18.0); // 15 * 1.2 = 18.00
      assert.strictEqual(memDb.prepare("SELECT crediario_price FROM products WHERE code = '10'").get().crediario_price, 12.0);
      assert.strictEqual(memDb.prepare("SELECT crediario_price FROM products WHERE code = '20'").get().crediario_price, 18.0);
      assert.strictEqual(
        memDb.prepare("SELECT preco_crediario FROM digifarma_products_cache WHERE produto_id = '20'").get().preco_crediario,
        18.0
      );

      const savedState = priceGuard.getPriceGuardState(memDb);
      assert.strictEqual(savedState.lastStatus, 'ok');
      assert.strictEqual(savedState.lastUpdatedCount, 2);

      // Testar rollback completo
      const rb = await priceGuard.rollbackCrediarioPricesFromBackup(memDb, res.backupJsonPath, {
        applyFirebirdFn: async (recs, getValFn) => {
          for (const r of recs) mockFbPrices.set(r.produtoId, getValFn(r));
          return recs.length;
        },
        backupDir: tmpDir
      });

      assert.strictEqual(rb.success, true);
      assert.strictEqual(mockFbPrices.get(10), 11.0);
      assert.strictEqual(mockFbPrices.get(20), 25.0);
      assert.strictEqual(memDb.prepare("SELECT crediario_price FROM products WHERE code = '10'").get().crediario_price, 11.0);
      assert.strictEqual(memDb.prepare("SELECT crediario_price FROM products WHERE code = '20'").get().crediario_price, 25.0);
    } finally {
      memDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('RCR-05: isRunDue respeita intervalo de 3 dias (72 horas)', () => {
    const now = new Date('2026-12-16T12:00:00Z');
    assert.strictEqual(priceGuard.isRunDue(null, now), true);
    assert.strictEqual(priceGuard.isRunDue({ lastRunAt: '2026-12-14T12:00:00Z' }, now), false); // 48h
    assert.strictEqual(priceGuard.isRunDue({ lastRunAt: '2026-12-13T12:00:01Z' }, now), false); // 71h59m59s
    assert.strictEqual(priceGuard.isRunDue({ lastRunAt: '2026-12-13T12:00:00Z' }, now), true); // 72h exatas
  });

  it('RCR-06: endpoints GET /price-guard/status e POST /price-guard/run exigem Admin (403 Operador, 200 Admin)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'belinha-pguard-api-'));
    const memDb = new Database(':memory:');
    memDb.exec(`
      CREATE TABLE products (code TEXT PRIMARY KEY, crediario_price REAL DEFAULT 0, updated_at TEXT);
      CREATE TABLE digifarma_products_cache (produto_id TEXT PRIMARY KEY, preco_crediario REAL DEFAULT 0, atualizado_em TEXT);
    `);

    const app = express();
    app.use(express.json());
    app.use('/api', security.apiAuthMiddleware);
    app.use(
      '/api/crediario-v2',
      createUnifiedCrediarioEndpoints(memDb, {
        queryDigifarmaFn: async () => [],
        priceGuardFetchRowsFn: async () => [
          { PRODUTO_ID: 1, PRODUTO: 'ITEM', PROD_PRVENDA: 10, PROD_PRPROMOCAO: 0, PROD_PRCREDIARIO: 0, PROD_SALDO: 1 }
        ],
        priceGuardApplyFirebirdFn: async recs => recs.length,
        priceGuardBackupDir: tmpDir
      })
    );

    const opToken = security.signToken({ id: 'op-pg', name: 'Operador', role: 'Operador' });
    const admToken = security.signToken({ id: 'adm-pg', name: 'Admin', role: 'Administrador' });

    let srv;
    let url;
    await new Promise(resolve => {
      srv = app.listen(0, '127.0.0.1', () => {
        url = `http://127.0.0.1:${srv.address().port}`;
        resolve();
      });
    });

    try {
      const rOpGet = await fetch(`${url}/api/crediario-v2/price-guard/status`, {
        headers: { Authorization: `Bearer ${opToken}` }
      });
      assert.strictEqual(rOpGet.status, 403);

      const rOpPost = await fetch(`${url}/api/crediario-v2/price-guard/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
        body: JSON.stringify({ dryRun: true })
      });
      assert.strictEqual(rOpPost.status, 403);

      const rAdmPost = await fetch(`${url}/api/crediario-v2/price-guard/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
        body: JSON.stringify({ dryRun: false })
      });
      assert.strictEqual(rAdmPost.status, 200);
      const runJson = await rAdmPost.json();
      assert.strictEqual(runJson.success, true);
      assert.strictEqual(runJson.updatedFirebird, 1);

      const rAdmGet = await fetch(`${url}/api/crediario-v2/price-guard/status`, {
        headers: { Authorization: `Bearer ${admToken}` }
      });
      assert.strictEqual(rAdmGet.status, 200);
      const stJson = await rAdmGet.json();
      assert.strictEqual(stJson.success, true);
      assert.strictEqual(stJson.intervalDays, 3);
      assert.strictEqual(stJson.isDue, false);
      assert.strictEqual(stJson.state.lastStatus, 'ok');
    } finally {
      await new Promise(resolve => srv.close(resolve));
      memDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
