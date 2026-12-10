/**
 * ================================================================================
 * Belinha — Endpoints REST do iFood Direto (Fases 1–4) — Issues #20, #22, #23 e #25
 * ================================================================================
 *
 * Base HTTP da integração direta Belinha ↔ API oficial do iFood. Fase 1 cobre
 * só configuração e logs — nenhuma chamada ao iFood acontece aqui (o cliente
 * OAuth2 de `backend/services/ifood-api.service.js` só é usado a partir da
 * Fase 2, sempre com `dryRun: true` por padrão). Fase 2 acrescenta a
 * importação do catálogo atual (somente leitura na API do iFood + gravação
 * local em `ifood_catalog_map`). Fase 4 acrescenta a descoberta de
 * produtos novos por EAN e a fila de revisão — nada é publicado
 * automaticamente: candidatos entram como `PENDENTE_REVISAO` e só vão
 * para o iFood depois de aprovados e sincronizados pelo Delta Sync.
 *
 * Rotas (montadas em `backend/server.js` sob `/api/ifood-direct`):
 *  - GET  /config — lê a linha `primary` de `ifood_config`.
 *  - POST /config — atualiza a configuração (validação estrita; UPSERT
 *    preservando os demais campos).
 *  - GET  /logs?limit=20 — últimos registros de `ifood_sync_log`.
 *  - POST /importar-catalogo — importa o catálogo atual do iFood e
 *    concilia por EAN com a base local (Fase 2, Issue #22).
 *  - POST /sync-delta — Delta Sync da Fase 3 (Issue #23): trava
 *    regulatória + preço iFood + delta por hash. Corpo:
 *    { dryRun?: boolean, limit?: number }. Sem `dryRun`, usa `dry_run`
 *    de `ifood_config` (padrão true, fail-closed). `limit` padrão 100
 *    (teto 1000). Devolve { success: true, data: <resumo> }.
 *  - GET  /catalog/pendentes?limit=50 — candidatos aguardando revisão
 *    (Fase 4, Issue #25).
 *  - POST /catalog/descobrir-novos — descobre produtos novos elegíveis
 *    e os insere como `PENDENTE_REVISAO` (Fase 4). Corpo:
 *    { dryRun?: boolean, limit?: number }.
 *  - POST /catalog/:id/aprovar — aprova um candidato (Fase 4).
 *  - POST /catalog/:id/rejeitar — rejeita um candidato com motivo
 *    (Fase 4). Corpo: { motivo: string }.
 *
 * Padrão seguido: mesmo formato dos demais módulos `*-endpoints.js`
 * (`module.exports = function (db) { ... return router; }`).
 */
const express = require('express');
const {
  obterIfoodConfig,
  validarPatchIfoodConfig
} = require('./services/ifood-schema.js');
const { executarSyncDelta } = require('./services/ifood-delta-sync.service');
const { importarCatalogoIfood } = require('./services/ifood-catalog-import.service.js');
const {
  descobrirNovosProdutos,
  listarPendentes,
  aprovarCandidato,
  rejeitarCandidato
} = require('./services/ifood-new-products.service.js');

function normalizarConfig(linha) {
  return {
    id: linha.id,
    enabled: linha.enabled === 1,
    dryRun: linha.dry_run === 1,
    merchantId: linha.merchant_id || null,
    markupIfoodPct: linha.markup_ifood_pct,
    estoqueMinimoSeguranca: linha.estoque_minimo_seguranca,
    syncIntervalMin: linha.sync_interval_min,
    updatedAt: linha.updated_at || null
  };
}

module.exports = function (db) {
  const router = express.Router();

  /**
   * GET /api/ifood-direct/config
   * Retorna a configuração atual do iFood Direto.
   */
  router.get('/config', (req, res) => {
    try {
      const linha = obterIfoodConfig(db);
      if (!linha) {
        return res.status(404).json({ error: 'Configuração do iFood não encontrada.' });
      }
      res.json({ success: true, data: normalizarConfig(linha) });
    } catch (err) {
      console.error('[iFood Direto API] Erro ao obter config:', err);
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/ifood-direct/config
   * Atualiza a configuração (validação estrita em
   * `validarPatchIfoodConfig`: `markup_ifood_pct >= 0`,
   * `estoque_minimo_seguranca >= 0`, `sync_interval_min >= 1`).
   * Campos não enviados são preservados.
   */
  router.post('/config', (req, res) => {
    try {
      const patch = validarPatchIfoodConfig(req.body || {});
      const atual = obterIfoodConfig(db) || { id: 'primary' };
      const novo = {
        id: 'primary',
        enabled: patch.enabled !== undefined ? patch.enabled : atual.enabled || 0,
        dry_run: patch.dry_run !== undefined ? patch.dry_run : atual.dry_run ?? 1,
        merchant_id: patch.merchant_id !== undefined ? patch.merchant_id : atual.merchant_id || null,
        markup_ifood_pct:
          patch.markup_ifood_pct !== undefined ? patch.markup_ifood_pct : atual.markup_ifood_pct ?? 0,
        estoque_minimo_seguranca:
          patch.estoque_minimo_seguranca !== undefined
            ? patch.estoque_minimo_seguranca
            : atual.estoque_minimo_seguranca ?? 1,
        sync_interval_min:
          patch.sync_interval_min !== undefined ? patch.sync_interval_min : atual.sync_interval_min ?? 5,
        updated_at: new Date().toISOString()
      };
      db.prepare(
        `INSERT INTO ifood_config
           (id, enabled, dry_run, merchant_id, markup_ifood_pct,
            estoque_minimo_seguranca, sync_interval_min, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           dry_run = excluded.dry_run,
           merchant_id = excluded.merchant_id,
           markup_ifood_pct = excluded.markup_ifood_pct,
           estoque_minimo_seguranca = excluded.estoque_minimo_seguranca,
           sync_interval_min = excluded.sync_interval_min,
           updated_at = excluded.updated_at`
      ).run(
        novo.id,
        novo.enabled,
        novo.dry_run,
        novo.merchant_id,
        novo.markup_ifood_pct,
        novo.estoque_minimo_seguranca,
        novo.sync_interval_min,
        novo.updated_at
      );
      res.json({ success: true, data: normalizarConfig(obterIfoodConfig(db)) });
    } catch (err) {
      if (err && err.statusHttp) {
        return res.status(err.statusHttp).json({ error: err.message });
      }
      console.error('[iFood Direto API] Erro ao salvar config:', err);
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * GET /api/ifood-direct/logs?limit=20
   * Últimos registros de sincronização (mais recentes primeiro).
   */
  router.get('/logs', (req, res) => {
    try {
      const pedido = Number.parseInt(req.query.limit, 10);
      const limit = Number.isFinite(pedido) ? Math.min(Math.max(pedido, 1), 100) : 20;
      const linhas = db
        .prepare('SELECT * FROM ifood_sync_log ORDER BY id DESC LIMIT ?')
        .all(limit);
      const data = linhas.map((linha) => {
        let resumo = null;
        if (linha.summary_json) {
          try {
            resumo = JSON.parse(linha.summary_json);
          } catch (_e) {
            resumo = linha.summary_json;
          }
        }
        return {
          id: linha.id,
          startedAt: linha.started_at || null,
          finishedAt: linha.finished_at || null,
          dryRun: linha.dry_run === 1,
          triggerSource: linha.trigger_source || null,
          itemsChecked: linha.items_checked,
          itemsUpdated: linha.items_updated,
          itemsPaused: linha.items_paused,
          itemsBlocked: linha.items_blocked,
          errorsCount: linha.errors_count,
          summary: resumo
        };
      });
      res.json({ success: true, data });
    } catch (err) {
      console.error('[iFood Direto API] Erro ao listar logs:', err);
      res.status(500).json({ error: err.message });
    }
  });


  /**
   * POST /api/ifood-direct/sync-delta (Fase 3 — Issue #23)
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


  /**
   * POST /api/ifood-direct/importar-catalogo
   * Importa o catálogo atual do iFood e concilia por EAN com a base local
   * (Fase 2, Issue #22). Somente leitura na API do iFood + gravação local
   * em `ifood_catalog_map` (e auditoria em `ifood_sync_log`).
   *
   * Corpo (tudo opcional):
   *  - `merchantId` — sem ele, usa o `merchant_id` de `ifood_config`;
   *    sem nenhum dos dois, devolve 400.
   *  - `catalogId` — importa só este catálogo; sem ele, importa todos.
   *  - `dryRun` — quando definido, vence o `dry_run` da configuração;
   *    com `dryRun: true` o relatório é calculado sem gravar nada.
   */
  router.post('/importar-catalogo', async (req, res) => {
    try {
      const corpo = req.body || {};
      const config = obterIfoodConfig(db);
      const merchantId =
        typeof corpo.merchantId === 'string' && corpo.merchantId.trim() !== ''
          ? corpo.merchantId.trim()
          : config && config.merchant_id
            ? config.merchant_id
            : null;
      if (!merchantId) {
        return res.status(400).json({
          error:
            'iFood: merchantId é obrigatório para importar o catálogo (passe merchantId ou configure merchant_id em ifood_config).'
        });
      }
      const dryRun =
        corpo.dryRun !== undefined ? !!corpo.dryRun : config ? config.dry_run !== 0 : true;
      const catalogId =
        typeof corpo.catalogId === 'string' && corpo.catalogId.trim() !== ''
          ? corpo.catalogId.trim()
          : undefined;
      const relatorio = await importarCatalogoIfood(db, {
        merchantId,
        catalogId,
        dryRun
      });
      res.json({ success: true, data: relatorio });
    } catch (err) {
      console.error('[iFood Direto API] Erro ao importar catálogo:', err);
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * GET /api/ifood-direct/catalog/pendentes?limit=50 (Fase 4 — Issue #25)
   * Candidatos aguardando revisão (`PENDENTE_REVISAO`), mais recentes
   * primeiro. `limit` padrão 50 (teto 500).
   */
  router.get('/catalog/pendentes', (req, res) => {
    try {
      const pedido = Number.parseInt(req.query.limit, 10);
      const limit = Number.isFinite(pedido) ? pedido : 50;
      res.json({ success: true, data: listarPendentes(db, limit) });
    } catch (err) {
      console.error('[iFood Direto API] Erro ao listar pendentes:', err);
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/ifood-direct/catalog/descobrir-novos (Fase 4 — Issue #25)
   * Descobre produtos novos elegíveis no catálogo local e os insere em
   * `ifood_catalog_map` como `PENDENTE_REVISAO`. Nada é publicado:
   * a publicação depende da aprovação manual + Delta Sync da Fase 3.
   *
   * Corpo (tudo opcional):
   *  - `dryRun` — quando definido, vence o `dry_run` da configuração;
   *    com `dryRun: true` o relatório é calculado sem gravar nada.
   *  - `limit` — teto de linhas lidas por fonte (padrão 1000, teto 5000).
   *  - `estoqueMinimo` — vence o `estoque_minimo_seguranca` da config.
   */
  router.post('/catalog/descobrir-novos', async (req, res) => {
    try {
      const corpo = req.body || {};
      const config = obterIfoodConfig(db);
      const dryRun =
        corpo.dryRun !== undefined ? !!corpo.dryRun : config ? config.dry_run !== 0 : true;
      const limiteBruto = Number(corpo.limit);
      const limit = Number.isFinite(limiteBruto) ? limiteBruto : undefined;
      const minimoBruto = Number(corpo.estoqueMinimo);
      const estoqueMinimo = Number.isFinite(minimoBruto) ? minimoBruto : undefined;
      const relatorio = await descobrirNovosProdutos(db, { dryRun, limit, estoqueMinimo });
      res.json({ success: true, data: relatorio });
    } catch (err) {
      console.error('[iFood Direto API] Erro ao descobrir produtos novos:', err);
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/ifood-direct/catalog/:id/aprovar (Fase 4 — Issue #25)
   * Aprova um candidato (`PENDENTE_REVISAO` -> `APROVADO`). `:id` é o
   * `id` da linha em `ifood_catalog_map` (igual ao EAN).
   */
  router.post('/catalog/:id/aprovar', (req, res) => {
    try {
      const atualizado = aprovarCandidato(db, req.params.id);
      res.json({ success: true, data: atualizado });
    } catch (err) {
      if (err && err.statusHttp) {
        return res.status(err.statusHttp).json({ error: err.message });
      }
      console.error('[iFood Direto API] Erro ao aprovar candidato:', err);
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/ifood-direct/catalog/:id/rejeitar (Fase 4 — Issue #25)
   * Rejeita um candidato (`PENDENTE_REVISAO` -> `REJEITADO`) com motivo
   * obrigatório. Corpo: { motivo: string }.
   */
  router.post('/catalog/:id/rejeitar', (req, res) => {
    try {
      const corpo = req.body || {};
      const atualizado = rejeitarCandidato(db, req.params.id, corpo.motivo);
      res.json({ success: true, data: atualizado });
    } catch (err) {
      if (err && err.statusHttp) {
        return res.status(err.statusHttp).json({ error: err.message });
      }
      console.error('[iFood Direto API] Erro ao rejeitar candidato:', err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
