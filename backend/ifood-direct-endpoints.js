/**
 * backend/ifood-direct-endpoints.js
 *
 * Issue #23 — iFood Direto (Fase 3): endpoint do Delta Sync.
 *
 * POST /api/ifood-direct/sync-delta
 *   Corpo: { dryRun?: boolean, limit?: number }
 *   - dryRun omitido: usa `dry_run` de `ifood_config` (padrão true,
 *     fail-closed, enquanto a Fase 1 não existe).
 *   - limit omitido: 100 (teto 1000).
 *   Devolve { success: true, data: <resumo do executarSyncDelta> }.
 *
 * ATENÇÃO — conflito de nome previsto: a Fase 1 (Issue #20) também prevê
 * um arquivo com este mesmo nome para config/logs do iFood Direto. Quando
 * a Fase 1 for mergeada, o Antigravity precisa resolver o merge: manter
 * este endpoint e somar as rotas de config/logs da Fase 1 no mesmo router
 * (ou renomear). Registrado também no corpo da PR #23.
 */
const express = require('express');
const { executarSyncDelta } = require('./services/ifood-delta-sync.service');

module.exports = function (db) {
  const router = express.Router();

  /**
   * POST /api/ifood-direct/sync-delta
   * Executa o Delta Sync (trava regulatória + preço iFood + delta por hash).
   */
  router.post('/sync-delta', async (req, res) => {
    try {
      const body = req.body || {};
      const dryRun = body.dryRun !== undefined ? !!body.dryRun : undefined;
      const limiteBruto = Number(body.limit);
      const limit = Number.isFinite(limiteBruto) ? limiteBruto : undefined;
      const resumo = await executarSyncDelta(db, { dryRun, limit });
      res.json({ success: true, data: resumo });
    } catch (err) {
      console.error('[iFood Direct] Erro no sync-delta:', err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
