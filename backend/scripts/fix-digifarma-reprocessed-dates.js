/**
 * Corrige no Digifarma (CAB_VENDAS) a VENDA_DATA_HORA e DATA_ENCERRAMENTO das vendas
 * antigas do Belinha que foram reprocessadas em lote com CURRENT_TIMESTAMP.
 * Uso no servidor de produção:
 *   node backend/scripts/fix-digifarma-reprocessed-dates.js
 */
const { db } = require('../modules/erp/erp-database');
const { queryDigifarma } = require('../services/digifarma.service');

function getTodayLocalYmd() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function buildTimestamp(saleDate, saleTime) {
  const dateStr = String(saleDate || '').trim().slice(0, 10);
  const rawTime = String(saleTime || '').trim();
  const timeStr = /^\d{2}:\d{2}:\d{2}$/.test(rawTime)
    ? rawTime
    : (/^\d{2}:\d{2}$/.test(rawTime) ? `${rawTime}:00` : '12:00:00');
  return `${dateStr} ${timeStr}`;
}

async function run() {
  const targetDate = process.argv[2] || getTodayLocalYmd();
  const antigasSincronizadas = db.prepare(`
    SELECT id, sale_date, sale_time, total_value, digifarma_venda_nota_id
    FROM sales
    WHERE status = 'CONCLUIDA'
      AND digifarma_venda_nota_id IS NOT NULL
      AND digifarma_venda_nota_id > 0
      AND sale_date < ?
    ORDER BY digifarma_venda_nota_id DESC
  `).all(targetDate);

  console.log(`[FixDates] Vendas locais anteriores a ${targetDate} com VENDA_NOTA_ID: ${antigasSincronizadas.length}`);
  if (antigasSincronizadas.length === 0) {
    process.exit(0);
  }

  const notasHoje = await queryDigifarma(`
    SELECT VENDA_NOTA_ID, VENDA_DATA_HORA, SIGN
    FROM CAB_VENDAS
    WHERE CAST(VENDA_DATA_HORA AS DATE) >= ?
      AND SIGN = 'CHK-010701'
  `, [targetDate], 10000);

  const mapHoje = new Map((notasHoje || []).map(r => [Number(r.VENDA_NOTA_ID), r]));
  let corrigidas = 0;

  for (const s of antigasSincronizadas) {
    const notaId = Number(s.digifarma_venda_nota_id);
    if (!mapHoje.has(notaId)) continue;

    const tsOriginal = buildTimestamp(s.sale_date, s.sale_time);
    await queryDigifarma(`
      UPDATE CAB_VENDAS
      SET VENDA_DATA_HORA = ?,
          DATA_ENCERRAMENTO = ?
      WHERE VENDA_NOTA_ID = ?
        AND SIGN = 'CHK-010701'
    `, [tsOriginal, tsOriginal, notaId], 8000);

    corrigidas++;
    console.log(`[FixDates] Corrigida Venda #${notaId} (${s.id}): ${targetDate} -> ${tsOriginal} (R$ ${Number(s.total_value || 0).toFixed(2)})`);
  }

  console.log(`[FixDates] Concluido! Total de vendas corrigidas no Digifarma: ${corrigidas}`);
  process.exit(0);
}

run().catch(err => {
  console.error('[FixDates] Erro:', err.message);
  process.exit(1);
});
