/**
 * backend/scripts/recalcular-preco-crediario.js
 *
 * Script CLI para padronização imediata dos preços de crediário no Digifarma e Belinha.
 * Delega o cálculo (+20% arredondado para cima terminando em ,00 / ,50 / ,75),
 * backup automático, atualização em lotes Firebird, atualização SQLite e rollback
 * ao serviço central backend/services/crediario-price-guard.service.js.
 *
 * Uso:
 *   node backend/scripts/recalcular-preco-crediario.js            (--dry-run padrão)
 *   node backend/scripts/recalcular-preco-crediario.js --dry-run
 *   node backend/scripts/recalcular-preco-crediario.js --execute
 *   node backend/scripts/recalcular-preco-crediario.js --rollback <caminho_backup.json>
 */

const path = require('path');
const fs = require('fs');
const { createRequire } = require('module');

const backendRequire = createRequire(path.join(__dirname, '../package.json'));
const dotenv = backendRequire('dotenv');
dotenv.config({ path: path.join(__dirname, '../../.env') });

const Database = backendRequire('better-sqlite3');
const config = require('../config');
const priceGuard = require('../services/crediario-price-guard.service');

function formatStamp(date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}

function printSummary(res) {
  const { stats, updates, anomalies } = res;
  console.log('\n==================== RESUMO DO RECÁLCULO DE CREDIÁRIO ====================');
  console.log(`Total de produtos analisados no escopo:       ${stats.totalAnalisados}`);
  console.log(`  • Com estoque positivo (PROD_SALDO > 0):    ${stats.comSaldoPositivo}`);
  console.log(`  • Zerados c/ crediário ou promo ativos:     ${stats.zeradosComCredOuPromo}`);
  console.log('--------------------------------------------------------------------------');
  console.log(`- Base no Preço Promocional (+20%):           ${stats.basePromocional}`);
  console.log(`- Base no Preço de Venda Normal (+20%):       ${stats.baseVendaNormal}`);
  console.log(`- Base no Preço de Venda (Promo > Venda):     ${stats.baseVendaPorAnomaliaPromo}`);
  console.log(`- Base Promocional (proteção venda < R$ 1):   ${stats.basePromoProtecaoVendaBaixa}`);
  console.log(`- Ignorados (sem preço base cadastrado):      ${stats.totalSemPreco}`);
  console.log('--------------------------------------------------------------------------');
  console.log(`Total que SERÃO ALTERADOS:                    ${stats.totalAtualizaveis}`);
  console.log(`  • Novos (antes eram R$ 0 ou NULL):          ${stats.novosDoZero}`);
  console.log(`  • Aumentos de preço:                        ${stats.aumentos}`);
  console.log(`  • Reduções de preço:                        ${stats.reducoes}`);
  console.log(`Total sem mudança (já estavam no padrão):     ${stats.totalSemAlteracao}`);
  console.log('--------------------------------------------------------------------------');
  console.log(
    `Auditoria centavos (,00 / ,50 / ,75 / inv):   ${stats.terminacoes.c00} / ${stats.terminacoes.c50} / ${stats.terminacoes.c75} / ${stats.terminacoes.invalido}`
  );
  console.log('==========================================================================\n');

  const topAumentos = [...updates]
    .filter(u => u.direcao === 'AUMENTO')
    .sort((a, b) => b.diferenca - a.diferenca)
    .slice(0, 8);
  const topReducoes = [...updates]
    .filter(u => u.direcao === 'REDUCAO')
    .sort((a, b) => a.diferenca - b.diferenca)
    .slice(0, 8);

  if (topAumentos.length > 0) {
    console.log('--- TOP 8 MAIORES AUMENTOS ---');
    console.table(
      topAumentos.map(u => ({
        ID: u.produtoId,
        Produto: u.nome.slice(0, 34),
        Saldo: u.saldo,
        Base: `R$ ${u.precoBase.toFixed(2)}`,
        Antes: `R$ ${(u.precoCrediarioAnterior || 0).toFixed(2)}`,
        Depois: `R$ ${u.precoCrediarioNovo.toFixed(2)}`,
        Diff: `+R$ ${u.diferenca.toFixed(2)}`
      }))
    );
  }

  if (topReducoes.length > 0) {
    console.log('--- TOP 8 MAIORES REDUÇÕES ---');
    console.table(
      topReducoes.map(u => ({
        ID: u.produtoId,
        Produto: u.nome.slice(0, 34),
        Saldo: u.saldo,
        Base: `R$ ${u.precoBase.toFixed(2)}`,
        Antes: `R$ ${(u.precoCrediarioAnterior || 0).toFixed(2)}`,
        Depois: `R$ ${u.precoCrediarioNovo.toFixed(2)}`,
        Diff: `-R$ ${Math.abs(u.diferenca).toFixed(2)}`
      }))
    );
  }

  if (anomalies.length > 0) {
    console.log(`--- ANOMALIAS (PROD_PRPROMOCAO > PROD_PRVENDA): ${anomalies.length} item(ns) ---`);
    console.table(
      anomalies.slice(0, 15).map(a => ({
        ID: a.produtoId,
        Produto: a.nome.slice(0, 32),
        Venda: `R$ ${a.precoVenda.toFixed(2)}`,
        Promo: `R$ ${a.precoPromocao.toFixed(2)}`,
        BaseUsada: a.origemBase === 'PROMOCAO_PROTECAO_VENDA_BAIXA' ? 'Promo (prot.)' : 'Venda',
        CredNovo: `R$ ${a.precoCrediarioNovo.toFixed(2)}`
      }))
    );
  }
}

async function runCli() {
  const args = process.argv.slice(2);
  const isExecute = args.includes('--execute');
  const rollbackIdx = args.indexOf('--rollback');
  const rollbackFile = rollbackIdx >= 0 ? args[rollbackIdx + 1] : null;

  let sqliteDb = null;
  if (fs.existsSync(config.dbPath)) {
    sqliteDb = new Database(config.dbPath);
  }

  try {
    if (rollbackFile) {
      console.log(`↩️ [Rollback] Restaurando a partir de ${rollbackFile}...`);
      const res = await priceGuard.rollbackCrediarioPricesFromBackup(sqliteDb, rollbackFile);
      console.log(
        `✅ [Rollback Concluído] Digifarma restaurado: ${res.restoredFirebird}/${res.totalRestoredRecords} | Belinha products: ${res.sqliteResult.updatedProducts}, cache: ${res.sqliteResult.updatedCache}.`
      );
      if (res.sqliteBackupFile) {
        console.log(`💾 Backup pré-rollback SQLite: ${res.sqliteBackupFile}`);
      }
      return;
    }

    const res = await priceGuard.runCrediarioPriceGuard(sqliteDb, {
      execute: isExecute,
      trigger: 'cli',
      backupDir: config.backupDir
    });

    printSummary(res);

    if (res.anomalyCsvPath) {
      console.log(`📄 CSV de anomalias (${res.anomalies.length}): ${res.anomalyCsvPath}`);
    }

    if (!isExecute) {
      const previewPath = path.join(config.backupDir, `crediario_precos_preview_${formatStamp(new Date())}.json`);
      fs.writeFileSync(
        previewPath,
        JSON.stringify(
          {
            mode: 'DRY_RUN',
            generatedAt: new Date().toISOString(),
            rule: 'BASE + 20% arredondado p/ cima (,00 / ,50 / ,75)',
            stats: res.stats,
            anomalies: res.anomalies,
            updates: res.updates
          },
          null,
          2
        ),
        'utf-8'
      );
      console.log(`🔎 [DRY-RUN] Prévia salva em: ${previewPath}`);
      console.log('ℹ️  NENHUM banco foi alterado. Para aplicar com backup automático, execute com --execute.');
      return;
    }

    if (res.backupJsonPath) {
      console.log(`💾 [Backup Digifarma JSON]: ${res.backupJsonPath}`);
    }
    if (res.backupCsvPath) {
      console.log(`💾 [Backup Digifarma CSV]:  ${res.backupCsvPath}`);
    }
    if (res.sqliteBackupFile) {
      console.log(`💾 [Backup Belinha SQLite]: ${res.sqliteBackupFile}`);
    }
    console.log(
      `✅ [Aplicado com Sucesso] Digifarma atualizado: ${res.updatedFirebird} produto(s) | Belinha products: ${res.sqliteResult.updatedProducts}, cache: ${res.sqliteResult.updatedCache}.`
    );
    if (res.backupJsonPath) {
      console.log(
        `\n🛡️  Para desfazer se necessário:\n    node backend/scripts/recalcular-preco-crediario.js --rollback "${res.backupJsonPath}"`
      );
    }
  } finally {
    if (sqliteDb) {
      try {
        sqliteDb.close();
      } catch (_) {}
    }
  }
}

if (require.main === module) {
  runCli()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('❌ Erro fatal no recálculo de crediário:', err.message);
      process.exit(1);
    });
}

module.exports = {
  roundCrediario: priceGuard.roundCrediario,
  isPromoActive: priceGuard.isPromoActive,
  buildCrediarioPlan: priceGuard.buildCrediarioPlan
};
