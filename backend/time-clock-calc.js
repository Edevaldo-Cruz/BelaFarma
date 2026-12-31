// time-clock-calc.js
// Motor puro de cálculo do Registro de Ponto / Banco de Horas (Issue #66).
// Sem acesso a banco nem rede: recebe config + batidas e devolve minutos
// inteiros, para ser testável isoladamente (tests/time-clock.test.js).
//
// Regras definidas com o usuário:
// - 4 batidas/dia: entrada, saida_intervalo, retorno_intervalo, saida.
// - Jornada padrão: 08:00–18:00, intervalo 12:00–14:00 (8h trabalhadas).
// - Tolerância padrão 0 min: qualquer minuto a mais/menos entra no banco.
// - Dia inativo na semana ou dia abonado (atestado) não gera débito.

const PUNCH_TYPES = ['entrada', 'saida_intervalo', 'retorno_intervalo', 'saida'];

const PUNCH_LABELS = {
  entrada: 'Entrada',
  saida_intervalo: 'Saída p/ Intervalo',
  retorno_intervalo: 'Retorno do Intervalo',
  saida: 'Saída'
};

const DEFAULT_CONFIG = {
  entrada: '08:00',
  saida_intervalo: '12:00',
  retorno_intervalo: '14:00',
  saida: '18:00',
  // 0=domingo ... 6=sábado (getUTCDay). Padrão seg–sex, editável pelo admin.
  dias_ativos: [1, 2, 3, 4, 5],
  tolerancia_min: 0
};

function normalizeName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

// Ativação inicial: usuária cujo primeiro nome é "Vitoria" (sem acento/caixa).
function isVitoriaUser(name) {
  const first = normalizeName(name).split(/\s+/)[0];
  return first === 'vitoria';
}

// 'HH:MM' ou 'HH:MM:SS' -> minutos inteiros desde 00:00 (null se inválido).
function timeToMinutes(value) {
  if (value === null || value === undefined) return null;
  const m = String(value).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = m[3] ? Number(m[3]) : 0;
  if (h > 23 || min > 59 || sec > 59) return null;
  // Segundos arredondam para o minuto mais próximo, sem ponto flutuante solto.
  return Math.round(h * 60 + min + sec / 60);
}

function isValidTime(value) {
  return timeToMinutes(value) !== null;
}

function isValidDateStr(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const d = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// Dia da semana de uma data 'YYYY-MM-DD' sem depender do fuso do servidor.
function dayOfWeek(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function sanitizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG, ...(raw || {}) };
  for (const tipo of PUNCH_TYPES) {
    if (!isValidTime(cfg[tipo])) cfg[tipo] = DEFAULT_CONFIG[tipo];
  }
  let dias = cfg.dias_ativos;
  if (typeof dias === 'string') {
    try { dias = JSON.parse(dias); } catch { dias = DEFAULT_CONFIG.dias_ativos; }
  }
  dias = Array.isArray(dias)
    ? [...new Set(dias.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
    : [...DEFAULT_CONFIG.dias_ativos];
  cfg.dias_ativos = dias;
  const tol = Math.round(Number(cfg.tolerancia_min));
  cfg.tolerancia_min = Number.isFinite(tol) && tol > 0 ? tol : 0;
  return cfg;
}

// Minutos trabalhados esperados no dia (bloco manhã + bloco tarde).
function expectedWorkedMinutes(config) {
  const cfg = sanitizeConfig(config);
  const manha = timeToMinutes(cfg.saida_intervalo) - timeToMinutes(cfg.entrada);
  const tarde = timeToMinutes(cfg.saida) - timeToMinutes(cfg.retorno_intervalo);
  return Math.max(0, Math.round(manha)) + Math.max(0, Math.round(tarde));
}

function isActiveDay(config, dateStr) {
  const cfg = sanitizeConfig(config);
  return cfg.dias_ativos.includes(dayOfWeek(dateStr));
}

// Próxima batida esperada a partir das já registradas (null = dia completo).
function nextPunchType(records) {
  const done = new Set((records || []).map((r) => r.tipo));
  for (const tipo of PUNCH_TYPES) {
    if (!done.has(tipo)) return tipo;
  }
  return null;
}

// Minutos de "desvio desfavorável" de uma batida feita em `hora`:
// entrada/retorno atrasados ou saída/saída-intervalo antecipadas.
// Positivo = atraso/falta; negativo = adiantado (extra potencial).
function punchDeviationMinutes(config, tipo, hora) {
  const cfg = sanitizeConfig(config);
  const previsto = timeToMinutes(cfg[tipo]);
  const real = timeToMinutes(hora);
  if (previsto === null || real === null) return 0;
  if (tipo === 'entrada' || tipo === 'retorno_intervalo') return real - previsto;
  return previsto - real;
}

/**
 * Calcula um dia.
 * @param {object} args
 * @param {object} args.config  jornada configurada
 * @param {string} args.data    'YYYY-MM-DD'
 * @param {Array}  args.records batidas do dia [{tipo, hora}]
 * @param {boolean} args.abonado dia abonado/atestado
 * @param {string} args.hoje    'YYYY-MM-DD' (BRT) para saber se é passado/hoje/futuro
 * Retorna minutos inteiros: trabalhado, esperado, saldoDia (pode ser
 * provisório no dia atual), atrasoMin, extraMin, faltosaMin e status.
 */
function computeDay({ config, data, records = [], abonado = false, hoje }) {
  const cfg = sanitizeConfig(config);
  const esperado = expectedWorkedMinutes(cfg);
  const byTipo = {};
  for (const r of records || []) {
    if (PUNCH_TYPES.includes(r.tipo) && isValidTime(r.hora)) byTipo[r.tipo] = r.hora;
  }
  const feitas = PUNCH_TYPES.filter((t) => byTipo[t]);
  const base = {
    data,
    diaAtivo: isActiveDay(cfg, data),
    abonado: Boolean(abonado),
    batidas: byTipo,
    qtdBatidas: feitas.length,
    proximaBatida: nextPunchType(records),
    esperadoMin: esperado,
    trabalhadoMin: 0,
    saldoDiaMin: 0,
    atrasoMin: 0,
    extraMin: 0,
    faltosaMin: 0,
    provisorio: false,
    status: 'ok'
  };

  if (!base.diaAtivo) return { ...base, status: 'inativo', esperadoMin: 0 };
  if (base.abonado) return { ...base, status: 'abonado', esperadoMin: 0 };
  if (hoje && data > hoje) return { ...base, status: 'futuro', esperadoMin: 0 };

  // Blocos trabalhados concluídos (manhã e tarde).
  let trabalhado = 0;
  let blocosCompletos = 0;
  const blocos = [
    ['entrada', 'saida_intervalo'],
    ['retorno_intervalo', 'saida']
  ];
  for (const [ini, fim] of blocos) {
    if (byTipo[ini] && byTipo[fim]) {
      trabalhado += Math.max(0, timeToMinutes(byTipo[fim]) - timeToMinutes(byTipo[ini]));
      blocosCompletos += 1;
    }
  }
  trabalhado = Math.round(trabalhado);

  // Atraso: desvios desfavoráveis das batidas de entrada/retorno e
  // saídas antecipadas já registradas.
  let atraso = 0;
  for (const tipo of feitas) {
    const dev = punchDeviationMinutes(cfg, tipo, byTipo[tipo]);
    if (dev > 0) atraso += dev;
  }

  const diaCompleto = feitas.length === 4 && blocosCompletos === 2;
  const ehHoje = hoje ? data === hoje : false;
  let saldo;
  let provisorio = false;

  if (diaCompleto) {
    saldo = trabalhado - esperado;
  } else if (ehHoje) {
    // Provisório: blocos concluídos comparados ao esperado deles +
    // desvio da batida de abertura do bloco em andamento.
    provisorio = true;
    const esperadoManha = Math.max(0, timeToMinutes(cfg.saida_intervalo) - timeToMinutes(cfg.entrada));
    const esperadoTarde = Math.max(0, timeToMinutes(cfg.saida) - timeToMinutes(cfg.retorno_intervalo));
    saldo = 0;
    if (byTipo.entrada && byTipo.saida_intervalo) {
      saldo += (timeToMinutes(byTipo.saida_intervalo) - timeToMinutes(byTipo.entrada)) - esperadoManha;
    } else if (byTipo.entrada) {
      saldo += timeToMinutes(cfg.entrada) - timeToMinutes(byTipo.entrada);
    }
    if (byTipo.retorno_intervalo && byTipo.saida) {
      saldo += (timeToMinutes(byTipo.saida) - timeToMinutes(byTipo.retorno_intervalo)) - esperadoTarde;
    } else if (byTipo.retorno_intervalo) {
      saldo += timeToMinutes(cfg.retorno_intervalo) - timeToMinutes(byTipo.retorno_intervalo);
    }
  } else {
    // Dia passado incompleto/sem batidas: falta o que não foi trabalhado.
    saldo = trabalhado - esperado;
  }

  saldo = Math.round(saldo);
  if (Math.abs(saldo) <= cfg.tolerancia_min) saldo = 0;

  return {
    ...base,
    trabalhadoMin: trabalhado,
    saldoDiaMin: saldo,
    atrasoMin: Math.round(atraso),
    extraMin: saldo > 0 ? saldo : 0,
    faltosaMin: saldo < 0 ? -saldo : 0,
    provisorio,
    status: diaCompleto ? 'completo' : (feitas.length === 0 ? 'falta' : 'incompleto')
  };
}

// Soma o saldo de uma lista de dias já calculados (inteiros, sem NaN).
function sumBalance(days) {
  return (days || []).reduce((acc, d) => acc + (Math.round(Number(d && d.saldoDiaMin)) || 0), 0);
}

// Partes da data/hora atual em America/Sao_Paulo, independente do fuso do Pi.
function brtNowParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false
  });
  const parts = {};
  for (const p of fmt.formatToParts(now)) parts[p.type] = p.value;
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    data: `${parts.year}-${parts.month}-${parts.day}`,
    hora: `${hour}:${parts.minute}:${parts.second}`,
    horaMin: `${hour}:${parts.minute}`
  };
}

// Formata minutos como '+1h30' / '-0h45' / '0h00' para exibição.
function formatMinutes(total) {
  const v = Math.round(Number(total) || 0);
  const sign = v > 0 ? '+' : (v < 0 ? '-' : '');
  const abs = Math.abs(v);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${h}h${String(m).padStart(2, '0')}`;
}

module.exports = {
  PUNCH_TYPES,
  PUNCH_LABELS,
  DEFAULT_CONFIG,
  normalizeName,
  isVitoriaUser,
  timeToMinutes,
  isValidTime,
  isValidDateStr,
  dayOfWeek,
  addDays,
  sanitizeConfig,
  expectedWorkedMinutes,
  isActiveDay,
  nextPunchType,
  punchDeviationMinutes,
  computeDay,
  sumBalance,
  brtNowParts,
  formatMinutes
};
