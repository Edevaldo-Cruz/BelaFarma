// time-clock-endpoints.js
// Registro de Ponto e Banco de Horas (Issue #66).
// - Funcionário: consulta/registra/dá ciência apenas nos próprios registros.
// - ADM: configuração, ativar/desativar, ajuste manual com motivo + auditoria,
//   abono/atestado, espelho por período e ciências "Estou ciente".
// Data/hora sempre em America/Sao_Paulo (BRT), minutos inteiros.

const express = require('express');
const crypto = require('crypto');
const security = require('./security.js');
const calc = require('./time-clock-calc.js');

const {
  PUNCH_TYPES, PUNCH_LABELS, DEFAULT_CONFIG,
  isVitoriaUser, isValidTime, isValidDateStr, addDays,
  sanitizeConfig, isActiveDay, nextPunchType, punchDeviationMinutes,
  computeDay, sumBalance, brtNowParts
} = calc;

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
}

module.exports = (db) => {
  const router = express.Router();

  db.exec(`
    CREATE TABLE IF NOT EXISTS time_clock_configs (
      id TEXT PRIMARY KEY,
      entrada TEXT NOT NULL DEFAULT '08:00',
      saida_intervalo TEXT NOT NULL DEFAULT '12:00',
      retorno_intervalo TEXT NOT NULL DEFAULT '14:00',
      saida TEXT NOT NULL DEFAULT '18:00',
      dias_ativos TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
      tolerancia_min INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      updated_by TEXT
    );
    CREATE TABLE IF NOT EXISTS time_clock_user_configs (
      user_id TEXT PRIMARY KEY,
      ativo INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      updated_by TEXT
    );
    CREATE TABLE IF NOT EXISTS time_clock_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      data TEXT NOT NULL,
      tipo TEXT NOT NULL,
      hora TEXT NOT NULL,
      origem TEXT NOT NULL DEFAULT 'funcionario',
      created_at TEXT NOT NULL,
      UNIQUE(user_id, data, tipo)
    );
    CREATE TABLE IF NOT EXISTS time_clock_abonos (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      data TEXT NOT NULL,
      motivo TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, data)
    );
    CREATE TABLE IF NOT EXISTS time_clock_acknowledgements (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      data TEXT NOT NULL,
      tipo_alerta TEXT NOT NULL,
      minutos INTEGER NOT NULL DEFAULT 0,
      justificativa TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS time_clock_audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      acao TEXT NOT NULL,
      data_ref TEXT,
      valor_anterior TEXT,
      valor_novo TEXT,
      motivo TEXT,
      alterado_por TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_time_clock_records_user_data
      ON time_clock_records(user_id, data);
    CREATE INDEX IF NOT EXISTS idx_time_clock_ack_user_data
      ON time_clock_acknowledgements(user_id, data);
  `);

  function getConfig() {
    const row = db.prepare('SELECT * FROM time_clock_configs WHERE id = ?').get('default');
    if (!row) {
      db.prepare(`
        INSERT INTO time_clock_configs
          (id, entrada, saida_intervalo, retorno_intervalo, saida, dias_ativos, tolerancia_min)
        VALUES ('default', ?, ?, ?, ?, ?, ?)
      `).run(
        DEFAULT_CONFIG.entrada, DEFAULT_CONFIG.saida_intervalo,
        DEFAULT_CONFIG.retorno_intervalo, DEFAULT_CONFIG.saida,
        JSON.stringify(DEFAULT_CONFIG.dias_ativos), DEFAULT_CONFIG.tolerancia_min
      );
      return { ...DEFAULT_CONFIG };
    }
    return sanitizeConfig(row);
  }

  // Seed seguro: ativa o ponto para a usuária "Vitoria" se ela existir e
  // ainda não tiver configuração própria (não reativa se o admin desativou).
  function seedVitoria() {
    try {
      const users = db.prepare('SELECT id, name FROM users').all();
      for (const u of users) {
        if (!isVitoriaUser(u.name)) continue;
        const existing = db.prepare(
          'SELECT user_id FROM time_clock_user_configs WHERE user_id = ?'
        ).get(String(u.id));
        if (!existing) {
          db.prepare(`
            INSERT INTO time_clock_user_configs (user_id, ativo, updated_at, updated_by)
            VALUES (?, 1, ?, 'seed')
          `).run(String(u.id), new Date().toISOString());
        }
      }
    } catch (err) {
      console.error('[TIME CLOCK] Seed Vitoria:', err.message);
    }
  }

  getConfig();
  seedVitoria();

  function isUserActive(userId) {
    const row = db.prepare(
      'SELECT ativo FROM time_clock_user_configs WHERE user_id = ?'
    ).get(String(userId));
    return Boolean(row && Number(row.ativo) === 1);
  }

  function recordsOf(userId, inicio, fim) {
    return db.prepare(`
      SELECT * FROM time_clock_records
      WHERE user_id = ? AND data >= ? AND data <= ?
      ORDER BY data ASC, hora ASC
    `).all(String(userId), inicio, fim);
  }

  function abonosOf(userId, inicio, fim) {
    return db.prepare(`
      SELECT * FROM time_clock_abonos
      WHERE user_id = ? AND data >= ? AND data <= ?
    `).all(String(userId), inicio, fim);
  }

  // Primeira data com batida ou abono do funcionário (evita cobrar faltas
  // retroativas de antes de o módulo existir para ele).
  function firstActivityDate(userId) {
    const first = db.prepare(`
      SELECT MIN(data) AS d FROM (
        SELECT data FROM time_clock_records WHERE user_id = ?
        UNION ALL
        SELECT data FROM time_clock_abonos WHERE user_id = ?
      )
    `).get(String(userId), String(userId));
    return first && first.d ? first.d : null;
  }

  // Espelho dia a dia entre inicio e fim (inclusive), com teto de segurança.
  function buildDays(userId, config, inicio, fim, hoje, firstDate = undefined) {
    const primeiraData = firstDate === undefined ? firstActivityDate(userId) : firstDate;
    const records = recordsOf(userId, inicio, fim);
    const abonos = new Set(abonosOf(userId, inicio, fim).map((a) => a.data));
    const byDate = new Map();
    for (const r of records) {
      if (!byDate.has(r.data)) byDate.set(r.data, []);
      byDate.get(r.data).push(r);
    }
    const days = [];
    let cursor = inicio;
    let guard = 0;
    while (cursor <= fim && guard < 800) {
      const temRegistroOuAbono = byDate.has(cursor) || abonos.has(cursor);
      if (!temRegistroOuAbono && (!primeiraData || cursor < primeiraData)) {
        days.push({
          data: cursor,
          diaAtivo: false,
          abonado: false,
          batidas: {},
          qtdBatidas: 0,
          proximaBatida: null,
          esperadoMin: 0,
          trabalhadoMin: 0,
          saldoDiaMin: 0,
          atrasoMin: 0,
          extraMin: 0,
          faltosaMin: 0,
          provisorio: false,
          status: 'inativo'
        });
      } else {
        days.push(computeDay({
          config, data: cursor, records: byDate.get(cursor) || [],
          abonado: abonos.has(cursor), hoje
        }));
      }
      cursor = addDays(cursor, 1);
      guard += 1;
    }
    return days;
  }

  // Saldo acumulado desde o primeiro registro/abono do funcionário
  // (não cobra falta de antes de o módulo existir para ele).
  function accumulatedBalance(userId, config, hoje, firstDate = undefined) {
    const primeiraData = firstDate === undefined ? firstActivityDate(userId) : firstDate;
    if (!primeiraData) return 0;
    const inicio = primeiraData < hoje ? primeiraData : hoje;
    return sumBalance(buildDays(userId, config, inicio, hoje, hoje, primeiraData));
  }

  function audit({ userId, acao, dataRef, anterior, novo, motivo, por }) {
    db.prepare(`
      INSERT INTO time_clock_audit_logs
        (id, user_id, acao, data_ref, valor_anterior, valor_novo, motivo, alterado_por, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newId(), userId ? String(userId) : null, acao, dataRef || null,
      anterior === undefined || anterior === null ? null : String(anterior),
      novo === undefined || novo === null ? null : String(novo),
      motivo || null, por || null, new Date().toISOString()
    );
  }

  function mePayload(user) {
    seedVitoria();
    const config = getConfig();
    const { data: hoje, hora } = brtNowParts();
    const ativo = isUserActive(user.id);
    const recordsHoje = recordsOf(user.id, hoje, hoje);
    const abonadoHoje = abonosOf(user.id, hoje, hoje).length > 0;
    const dia = computeDay({ config, data: hoje, records: recordsHoje, abonado: abonadoHoje, hoje });
    const saldoAcumuladoMin = ativo ? accumulatedBalance(user.id, config, hoje) : 0;
    const proxima = dia.proximaBatida;
    const desvioAgora = proxima ? punchDeviationMinutes(config, proxima, hora) : 0;
    const atrasoAgoraMin = desvioAgora > 0 ? desvioAgora : 0;
    const precisaCiencia = Boolean(
      ativo && dia.diaAtivo && proxima && (atrasoAgoraMin > 0 || saldoAcumuladoMin < 0)
    );
    return {
      ativo,
      isAdmin: security.isAdminUser(user),
      config,
      hoje: {
        data: hoje,
        horaAtual: hora,
        diaAtivo: dia.diaAtivo,
        abonado: abonadoHoje,
        batidas: recordsHoje.map((r) => ({ id: r.id, tipo: r.tipo, hora: r.hora, origem: r.origem })),
        proximaBatida: proxima,
        proximaBatidaLabel: proxima ? PUNCH_LABELS[proxima] : null,
        pendente: Boolean(ativo && dia.diaAtivo && !abonadoHoje && proxima),
        atrasoDiaMin: dia.atrasoMin,
        atrasoAgoraMin,
        extraDiaMin: dia.extraMin,
        faltosaDiaMin: dia.faltosaMin,
        saldoDiaMin: dia.saldoDiaMin,
        trabalhadoMin: dia.trabalhadoMin,
        esperadoMin: dia.esperadoMin,
        status: dia.status
      },
      saldoAcumuladoMin,
      precisaCiencia,
      alerta: precisaCiencia
        ? {
            tipo: atrasoAgoraMin > 0 ? 'atraso' : 'saldo_negativo',
            atrasoMin: atrasoAgoraMin,
            saldoAcumuladoMin
          }
        : null
    };
  }

  // -------------------------------------------------------------------------
  // Funcionário (somente os próprios registros)
  // -------------------------------------------------------------------------
  router.get('/me', (req, res) => {
    try {
      res.json({ success: true, ...mePayload(req.user) });
    } catch (err) {
      console.error('[TIME CLOCK] /me:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao carregar o registro de ponto.' });
    }
  });

  router.post('/punch', (req, res) => {
    try {
      const user = req.user;
      seedVitoria();
      if (!isUserActive(user.id)) {
        return res.status(403).json({ success: false, error: 'Controle de ponto não está ativo para o seu usuário.' });
      }
      const config = getConfig();
      const { data: hoje, hora } = brtNowParts();
      if (!isActiveDay(config, hoje)) {
        return res.status(400).json({ success: false, error: 'Hoje não é dia ativo da jornada.' });
      }
      if (abonosOf(user.id, hoje, hoje).length > 0) {
        return res.status(400).json({ success: false, error: 'O dia de hoje está abonado.' });
      }
      const recordsHoje = recordsOf(user.id, hoje, hoje);
      const proxima = nextPunchType(recordsHoje);
      if (!proxima) {
        return res.status(400).json({ success: false, error: 'Todas as batidas de hoje já foram registradas.' });
      }
      const tipoPedido = req.body && req.body.tipo;
      if (tipoPedido && tipoPedido !== proxima) {
        return res.status(400).json({
          success: false,
          error: `A próxima batida esperada é ${PUNCH_LABELS[proxima]}.`
        });
      }

      const desvio = punchDeviationMinutes(config, proxima, hora);
      const atrasoMin = desvio > 0 ? desvio : 0;
      const saldoAcumuladoMin = accumulatedBalance(user.id, config, hoje);
      const precisaCiencia = atrasoMin > 0 || saldoAcumuladoMin < 0;
      const ciente = Boolean(req.body && req.body.ciente);
      if (precisaCiencia && !ciente) {
        return res.status(409).json({
          success: false,
          requiresAcknowledgement: true,
          error: 'Há atraso/horas faltando. Confirme "Estou ciente" para registrar.',
          alerta: {
            tipo: atrasoMin > 0 ? 'atraso' : 'saldo_negativo',
            atrasoMin,
            saldoAcumuladoMin
          }
        });
      }

      const justificativa = req.body && req.body.justificativa
        ? String(req.body.justificativa).trim().slice(0, 500)
        : null;
      const nowIso = new Date().toISOString();
      const tx = db.transaction(() => {
        if (precisaCiencia && ciente) {
          db.prepare(`
            INSERT INTO time_clock_acknowledgements
              (id, user_id, data, tipo_alerta, minutos, justificativa, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(
            newId(), String(user.id), hoje,
            atrasoMin > 0 ? 'atraso' : 'saldo_negativo',
            atrasoMin > 0 ? atrasoMin : Math.abs(saldoAcumuladoMin),
            justificativa, nowIso
          );
        }
        db.prepare(`
          INSERT INTO time_clock_records (id, user_id, data, tipo, hora, origem, created_at)
          VALUES (?, ?, ?, ?, ?, 'funcionario', ?)
        `).run(newId(), String(user.id), hoje, proxima, hora, nowIso);
      });
      tx();

      res.json({
        success: true,
        batida: { tipo: proxima, label: PUNCH_LABELS[proxima], data: hoje, hora },
        ...mePayload(user)
      });
    } catch (err) {
      console.error('[TIME CLOCK] /punch:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao registrar a batida.' });
    }
  });

  router.post('/acknowledge', (req, res) => {
    try {
      const user = req.user;
      if (!isUserActive(user.id)) {
        return res.status(403).json({ success: false, error: 'Controle de ponto não está ativo para o seu usuário.' });
      }
      const { data: hoje } = brtNowParts();
      const config = getConfig();
      const saldoAcumuladoMin = accumulatedBalance(user.id, config, hoje);
      const minutos = Math.max(0, Math.round(Number(req.body && req.body.minutos) || 0));
      db.prepare(`
        INSERT INTO time_clock_acknowledgements
          (id, user_id, data, tipo_alerta, minutos, justificativa, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId(), String(user.id), hoje,
        saldoAcumuladoMin < 0 ? 'saldo_negativo' : 'atraso',
        minutos || Math.abs(Math.min(0, saldoAcumuladoMin)),
        req.body && req.body.justificativa ? String(req.body.justificativa).trim().slice(0, 500) : null,
        new Date().toISOString()
      );
      res.json({ success: true, ...mePayload(user) });
    } catch (err) {
      console.error('[TIME CLOCK] /acknowledge:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao registrar a ciência.' });
    }
  });

  // -------------------------------------------------------------------------
  // Administração (somente ADM)
  // -------------------------------------------------------------------------
  router.get('/admin/overview', security.requireAdmin, (req, res) => {
    try {
      seedVitoria();
      const config = getConfig();
      const { data: hoje } = brtNowParts();
      const fim = isValidDateStr(req.query.fim) ? req.query.fim : hoje;
      const inicio = isValidDateStr(req.query.inicio) ? req.query.inicio : addDays(fim, -29);
      if (inicio > fim) {
        return res.status(400).json({ success: false, error: 'Período inválido.' });
      }
      const users = db.prepare('SELECT id, name, role, jobRole FROM users ORDER BY name ASC').all();
      const funcionarios = users.map((u) => {
        const ativo = isUserActive(u.id);
        const firstDate = firstActivityDate(u.id);
        const dias = buildDays(u.id, config, inicio, fim, hoje, firstDate);
        return {
          id: String(u.id),
          name: u.name,
          role: u.role,
          jobRole: u.jobRole || null,
          ativo,
          saldoPeriodoMin: sumBalance(dias),
          saldoAcumuladoMin: accumulatedBalance(u.id, config, hoje, firstDate),
          dias
        };
      });
      const ciencias = db.prepare(`
        SELECT a.*, u.name AS user_name
        FROM time_clock_acknowledgements a
        LEFT JOIN users u ON u.id = a.user_id
        WHERE a.data >= ? AND a.data <= ?
        ORDER BY a.created_at DESC
        LIMIT 200
      `).all(inicio, fim);
      const auditoria = db.prepare(`
        SELECT * FROM time_clock_audit_logs ORDER BY created_at DESC LIMIT 100
      `).all();
      const abonos = db.prepare(`
        SELECT ab.*, u.name AS user_name
        FROM time_clock_abonos ab
        LEFT JOIN users u ON u.id = ab.user_id
        WHERE ab.data >= ? AND ab.data <= ?
        ORDER BY ab.data DESC
      `).all(inicio, fim);
      res.json({
        success: true, config, periodo: { inicio, fim }, hoje,
        funcionarios, ciencias, auditoria, abonos
      });
    } catch (err) {
      console.error('[TIME CLOCK] /admin/overview:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao carregar o controle de ponto.' });
    }
  });

  router.put('/admin/config', security.requireAdmin, (req, res) => {
    try {
      const body = req.body || {};
      for (const tipo of PUNCH_TYPES) {
        if (!isValidTime(body[tipo])) {
          return res.status(400).json({ success: false, error: `Horário inválido: ${PUNCH_LABELS[tipo]}.` });
        }
      }
      const cfg = sanitizeConfig(body);
      if (cfg.dias_ativos.length === 0) {
        return res.status(400).json({ success: false, error: 'Selecione ao menos um dia ativo da semana.' });
      }
      const ordem = PUNCH_TYPES.map((t) => calc.timeToMinutes(cfg[t]));
      if (!(ordem[0] < ordem[1] && ordem[1] < ordem[2] && ordem[2] < ordem[3])) {
        return res.status(400).json({
          success: false,
          error: 'Os horários devem estar em ordem: entrada < saída intervalo < retorno < saída.'
        });
      }
      const anterior = getConfig();
      db.prepare(`
        INSERT INTO time_clock_configs
          (id, entrada, saida_intervalo, retorno_intervalo, saida, dias_ativos, tolerancia_min, updated_at, updated_by)
        VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          entrada = excluded.entrada,
          saida_intervalo = excluded.saida_intervalo,
          retorno_intervalo = excluded.retorno_intervalo,
          saida = excluded.saida,
          dias_ativos = excluded.dias_ativos,
          tolerancia_min = excluded.tolerancia_min,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by
      `).run(
        cfg.entrada, cfg.saida_intervalo, cfg.retorno_intervalo, cfg.saida,
        JSON.stringify(cfg.dias_ativos), cfg.tolerancia_min,
        new Date().toISOString(), req.user.name || 'Administrador'
      );
      audit({
        acao: 'config', anterior: JSON.stringify(anterior), novo: JSON.stringify(cfg),
        por: req.user.name
      });
      res.json({ success: true, config: getConfig() });
    } catch (err) {
      console.error('[TIME CLOCK] /admin/config:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao salvar a configuração.' });
    }
  });

  router.put('/admin/users/:id', security.requireAdmin, (req, res) => {
    try {
      const target = db.prepare('SELECT id, name FROM users WHERE id = ?').get(String(req.params.id));
      if (!target) return res.status(404).json({ success: false, error: 'Usuário não encontrado.' });
      const ativo = Boolean(req.body && req.body.ativo) ? 1 : 0;
      const anterior = isUserActive(target.id) ? 1 : 0;
      db.prepare(`
        INSERT INTO time_clock_user_configs (user_id, ativo, updated_at, updated_by)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          ativo = excluded.ativo, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `).run(String(target.id), ativo, new Date().toISOString(), req.user.name || 'Administrador');
      audit({
        userId: target.id, acao: ativo ? 'ativar_ponto' : 'desativar_ponto',
        anterior, novo: ativo, por: req.user.name
      });
      res.json({ success: true, userId: String(target.id), ativo: Boolean(ativo) });
    } catch (err) {
      console.error('[TIME CLOCK] /admin/users:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao atualizar o usuário.' });
    }
  });

  // Ajuste/inserção manual de batida com motivo obrigatório + auditoria.
  router.post('/admin/records', security.requireAdmin, (req, res) => {
    try {
      const { userId, data, tipo, hora, motivo } = req.body || {};
      if (!motivo || !String(motivo).trim()) {
        return res.status(400).json({ success: false, error: 'Motivo é obrigatório no ajuste manual.' });
      }
      if (!isValidDateStr(data)) {
        return res.status(400).json({ success: false, error: 'Data inválida.' });
      }
      if (!PUNCH_TYPES.includes(tipo)) {
        return res.status(400).json({ success: false, error: 'Tipo de batida inválido.' });
      }
      if (!isValidTime(hora)) {
        return res.status(400).json({ success: false, error: 'Hora inválida.' });
      }
      const target = db.prepare('SELECT id, name FROM users WHERE id = ?').get(String(userId || ''));
      if (!target) return res.status(404).json({ success: false, error: 'Usuário não encontrado.' });

      const existing = db.prepare(`
        SELECT * FROM time_clock_records WHERE user_id = ? AND data = ? AND tipo = ?
      `).get(String(target.id), data, tipo);
      const horaNorm = String(hora).length === 5 ? `${hora}:00` : String(hora);
      const nowIso = new Date().toISOString();
      if (existing) {
        db.prepare('UPDATE time_clock_records SET hora = ?, origem = ? WHERE id = ?')
          .run(horaNorm, 'admin', existing.id);
      } else {
        db.prepare(`
          INSERT INTO time_clock_records (id, user_id, data, tipo, hora, origem, created_at)
          VALUES (?, ?, ?, ?, ?, 'admin', ?)
        `).run(newId(), String(target.id), data, tipo, horaNorm, nowIso);
      }
      audit({
        userId: target.id, acao: existing ? 'ajustar_batida' : 'inserir_batida',
        dataRef: data,
        anterior: existing ? `${tipo} ${existing.hora}` : null,
        novo: `${tipo} ${horaNorm}`,
        motivo: String(motivo).trim(), por: req.user.name
      });
      res.json({ success: true });
    } catch (err) {
      console.error('[TIME CLOCK] /admin/records:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao ajustar a batida.' });
    }
  });

  router.delete('/admin/records/:id', security.requireAdmin, (req, res) => {
    try {
      const motivo = req.body && req.body.motivo;
      if (!motivo || !String(motivo).trim()) {
        return res.status(400).json({ success: false, error: 'Motivo é obrigatório.' });
      }
      const existing = db.prepare('SELECT * FROM time_clock_records WHERE id = ?').get(String(req.params.id));
      if (!existing) return res.status(404).json({ success: false, error: 'Batida não encontrada.' });
      db.prepare('DELETE FROM time_clock_records WHERE id = ?').run(existing.id);
      audit({
        userId: existing.user_id, acao: 'excluir_batida', dataRef: existing.data,
        anterior: `${existing.tipo} ${existing.hora}`, novo: null,
        motivo: String(motivo).trim(), por: req.user.name
      });
      res.json({ success: true });
    } catch (err) {
      console.error('[TIME CLOCK] DELETE /admin/records:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao excluir a batida.' });
    }
  });

  router.post('/admin/abonos', security.requireAdmin, (req, res) => {
    try {
      const { userId, data, motivo } = req.body || {};
      if (!motivo || !String(motivo).trim()) {
        return res.status(400).json({ success: false, error: 'Motivo/observação do abono é obrigatório.' });
      }
      if (!isValidDateStr(data)) {
        return res.status(400).json({ success: false, error: 'Data inválida.' });
      }
      const target = db.prepare('SELECT id, name FROM users WHERE id = ?').get(String(userId || ''));
      if (!target) return res.status(404).json({ success: false, error: 'Usuário não encontrado.' });
      db.prepare(`
        INSERT INTO time_clock_abonos (id, user_id, data, motivo, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, data) DO UPDATE SET
          motivo = excluded.motivo, created_by = excluded.created_by, created_at = excluded.created_at
      `).run(newId(), String(target.id), data, String(motivo).trim(),
        req.user.name || 'Administrador', new Date().toISOString());
      audit({
        userId: target.id, acao: 'abonar_dia', dataRef: data,
        novo: String(motivo).trim(), motivo: String(motivo).trim(), por: req.user.name
      });
      res.json({ success: true });
    } catch (err) {
      console.error('[TIME CLOCK] /admin/abonos:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao abonar o dia.' });
    }
  });

  router.delete('/admin/abonos/:id', security.requireAdmin, (req, res) => {
    try {
      const motivo = req.body && req.body.motivo;
      if (!motivo || !String(motivo).trim()) {
        return res.status(400).json({ success: false, error: 'Motivo é obrigatório.' });
      }
      const existing = db.prepare('SELECT * FROM time_clock_abonos WHERE id = ?').get(String(req.params.id));
      if (!existing) return res.status(404).json({ success: false, error: 'Abono não encontrado.' });
      db.prepare('DELETE FROM time_clock_abonos WHERE id = ?').run(existing.id);
      audit({
        userId: existing.user_id, acao: 'remover_abono', dataRef: existing.data,
        anterior: existing.motivo, novo: null,
        motivo: String(motivo).trim(), por: req.user.name
      });
      res.json({ success: true });
    } catch (err) {
      console.error('[TIME CLOCK] DELETE /admin/abonos:', err.message);
      res.status(500).json({ success: false, error: 'Erro ao remover o abono.' });
    }
  });

  return router;
};
