export type PersonId = 'nayane' | 'edevaldo' | 'clt';
export type RegimeMode = '40h' | '42h';
export type PresetId = 'padrao-10-20' | 'fds-completo-sem4' | 'cobertura-sabados' | 'transicao-42h';
export type LunchPresetId = '12:00-14:00' | '13:00-15:00' | '11:30-13:30' | '12:30-14:06';

export interface ShiftCell {
  off: boolean;
  start?: string;      // HH:MM
  end?: string;        // HH:MM
  breakMin?: number;   // duração do intervalo em minutos
  breakStart?: string; // HH:MM (início da janela do intervalo)
  breakEnd?: string;   // HH:MM (fim da janela do intervalo)
}

export interface WeekSchedule {
  nayane: ShiftCell[];   // 7 dias: 0=Seg .. 6=Dom
  edevaldo: ShiftCell[]; // 7 dias: 0=Seg .. 6=Dom
  clt: ShiftCell[];      // 7 dias: 0=Seg .. 6=Dom
}

export interface SimulatorState {
  cltName: string;
  regime: RegimeMode;
  lunchPreset: LunchPresetId;
  activePreset: PresetId | 'custom';
  weeks: [WeekSchedule, WeekSchedule, WeekSchedule, WeekSchedule];
}

export interface AuditIssue {
  id: string;
  severity: 'error' | 'warning';
  category:
    | 'clt-alone'
    | 'store-uncovered'
    | 'delivery-coverage'
    | 'weekly-limit'
    | 'daily-limit'
    | 'weekly-offs'
    | 'sunday-15-15'
    | 'saturday-month'
    | 'consecutive-days'
    | 'rest-period';
  weekIndex?: number; // 0..3
  dayIndex?: number;  // 0..6
  personId?: PersonId;
  message: string;
  detail?: string;
}

export interface RestPeriodRow {
  id: string;
  fromWeek: number; // 0..3
  fromDay: number;  // 0..6
  fromEnd: string;
  toWeek: number;   // 0..3
  toDay: number;    // 0..6
  toStart: string;
  offDays: number;  // 0=interjornada, 1=folga simples, 2=folga dupla, 3+=múltipla
  typeLabel: string;
  restMinutes: number;
  requiredMinutes: number;
  compliant: boolean;
  wrapsCycle: boolean;
}

export interface TimelineSlot {
  minute: number;      // ex: 450 (07:30)
  label: string;       // ex: "07:30"
  isDeliveryWindow: boolean;
  nayane: 'work' | 'break' | 'off';
  edevaldo: 'work' | 'break' | 'off';
  clt: 'work' | 'break' | 'off';
  activeCount: number;
  cltAlone: boolean;
  storeUncovered: boolean;
  deliveryShortfall: boolean;
  lunchException: boolean;
}

export interface PersonSummary {
  personId: PersonId;
  totalMinutes: number;
  totalOffDays: number;
  closings20h: number;
  openings0730: number;
  sundayOffs: number;
  saturdayOffs: number;
  weeklyMinutes: [number, number, number, number];
  weeklyOffs: [number, number, number, number];
}

export interface AuditResult {
  issues: AuditIssue[];
  errorCount: number;
  warningCount: number;
  cellErrors: Record<string, AuditIssue[]>; // key: `${weekIndex}-${personId}-${dayIndex}`
  dayErrors: Record<string, AuditIssue[]>;  // key: `${weekIndex}-${dayIndex}`
  restRows: RestPeriodRow[];
  maxConsecutiveClt: number;
  summaries: Record<PersonId, PersonSummary>;
}

export const DAY_NAMES_FULL = [
  'Segunda',
  'Terça',
  'Quarta',
  'Quinta',
  'Sexta',
  'Sábado',
  'Domingo',
] as const;

export const DAY_NAMES_SHORT = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'] as const;

export const STORE_HOURS = {
  weekdayOpen: 7 * 60 + 30,  // 07:30 (450)
  weekdayClose: 20 * 60,     // 20:00 (1200)
  sundayOpen: 7 * 60 + 30,   // 07:30 (450)
  sundayClose: 13 * 60,      // 13:00 (780)
  deliveryStart: 10 * 60,    // 10:00 (600)
  deliveryEnd: 19 * 60,      // 19:00 (1140)
} as const;

export const LUNCH_PRESETS: Record<
  LunchPresetId,
  { id: LunchPresetId; label: string; breakStart: string; breakEnd: string; breakMin: number; netLabel: string }
> = {
  '12:00-14:00': {
    id: '12:00-14:00',
    label: '12:00–14:00 (2h00)',
    breakStart: '12:00',
    breakEnd: '14:00',
    breakMin: 120,
    netLabel: '8h00/dia',
  },
  '13:00-15:00': {
    id: '13:00-15:00',
    label: '13:00–15:00 (2h00)',
    breakStart: '13:00',
    breakEnd: '15:00',
    breakMin: 120,
    netLabel: '8h00/dia',
  },
  '11:30-13:30': {
    id: '11:30-13:30',
    label: '11:30–13:30 (2h00)',
    breakStart: '11:30',
    breakEnd: '13:30',
    breakMin: 120,
    netLabel: '8h00/dia',
  },
  '12:30-14:06': {
    id: '12:30-14:06',
    label: '12:30–14:06 (1h36 · 42h)',
    breakStart: '12:30',
    breakEnd: '14:06',
    breakMin: 96,
    netLabel: '8h24/dia',
  },
};

export const SCHEDULE_PRESETS: Array<{
  id: PresetId;
  label: string;
  shortLabel: string;
  description: string;
  regime: RegimeMode;
  lunchPreset: LunchPresetId;
}> = [
  {
    id: 'padrao-10-20',
    label: 'Padrão 10h–20h (Dom 15/15 + 1 Sáb)',
    shortLabel: 'Padrão 10h–20h',
    description: '40h/sem · Folga Dom nas Sem 2 e 4 + 1 Sábado na Sem 3 · Almoço 2h00',
    regime: '40h',
    lunchPreset: '12:00-14:00',
  },
  {
    id: 'fds-completo-sem4',
    label: 'FDS Completo na Sem 4 (Sáb+Dom)',
    shortLabel: 'FDS Completo Sem 4',
    description: '40h/sem · Sábado+Domingo seguidos na Sem 4 (62h descanso) · Máx 6 dias seguidos',
    regime: '40h',
    lunchPreset: '12:00-14:00',
  },
  {
    id: 'cobertura-sabados',
    label: 'Cobertura Total de Sábados',
    shortLabel: 'Cobertura Sábados',
    description: '40h/sem · CLT presente em todos os 4 sábados · Dom 15/15 preservado',
    regime: '40h',
    lunchPreset: '12:00-14:00',
  },
  {
    id: 'transicao-42h',
    label: 'Transição 42h (Almoço 1h36)',
    shortLabel: 'Transição 42h',
    description: '42h/sem EC 141/2026 · Intervalo 12:30–14:06 (1h36 -> 8h24/dia) · Dom 15/15 + 1 Sáb',
    regime: '42h',
    lunchPreset: '12:30-14:06',
  },
];

export const DEFAULT_CLT_PLACEHOLDER = 'Funcionária C';
export const STORAGE_KEY_5X2 = 'belafarma_simulador_escala_5x2_v1';

export function parseTimeToMin(hhmm?: string): number | null {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 24 || min < 0 || min > 59 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

export function formatMinToHHMM(totalMin: number): string {
  const safe = Math.max(0, Math.round(totalMin));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatDuration(totalMin: number): string {
  const safe = Math.max(0, Math.round(totalMin));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  if (m === 0) return `${h}h`;
  return `${h}h${String(m).padStart(2, '0')}`;
}

export function getDisplayCltName(cltName: string): string {
  const trimmed = (cltName || '').trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_CLT_PLACEHOLDER;
}

export function getShiftNetMinutes(cell: ShiftCell): number {
  if (cell.off) return 0;
  const s = parseTimeToMin(cell.start);
  const e = parseTimeToMin(cell.end);
  if (s === null || e === null || e <= s) return 0;
  const brk = Math.max(0, Number(cell.breakMin ?? 0));
  return Math.max(0, e - s - brk);
}

export function getEffectiveBreakWindow(cell: ShiftCell): { start: number; end: number } | null {
  if (cell.off) return null;
  const s = parseTimeToMin(cell.start);
  const e = parseTimeToMin(cell.end);
  if (s === null || e === null || e <= s) return null;
  const brk = Math.max(0, Number(cell.breakMin ?? 0));
  if (brk <= 0) return null;

  const bs = parseTimeToMin(cell.breakStart);
  const be = parseTimeToMin(cell.breakEnd);
  if (bs !== null && be !== null && be > bs) {
    return { start: bs, end: be };
  }
  if (bs !== null) {
    return { start: bs, end: Math.min(e, bs + brk) };
  }
  // Fallback: centraliza o intervalo no meio do turno
  const mid = Math.round((s + e) / 2);
  const start = Math.max(s, mid - Math.floor(brk / 2));
  return { start, end: Math.min(e, start + brk) };
}

export function getPersonStatusAtSlot(cell: ShiftCell, slotStartMin: number): 'work' | 'break' | 'off' {
  if (cell.off) return 'off';
  const s = parseTimeToMin(cell.start);
  const e = parseTimeToMin(cell.end);
  if (s === null || e === null || e <= s) return 'off';

  const slotEndMin = slotStartMin + 15;
  // Está dentro do expediente se há sobreposição com [s, e)
  if (slotStartMin >= e || slotEndMin <= s) return 'off';

  const brkWin = getEffectiveBreakWindow(cell);
  if (brkWin) {
    // Considera em intervalo se a maior parte do bloco de 15 min cai na janela de intervalo
    const overlap = Math.min(slotEndMin, brkWin.end) - Math.max(slotStartMin, brkWin.start);
    if (overlap >= 8) {
      return 'break';
    }
  }
  return 'work';
}

export function makeOffCell(): ShiftCell {
  return { off: true };
}

export function makePartnerCellForDay(
  person: 'nayane' | 'edevaldo',
  dayIndex: number,
  cltIsOff: boolean
): ShiftCell {
  if (person === 'nayane') {
    // Nayane: folga fixa Dom (6) e Seg (0); sempre fecha às 20:00
    if (dayIndex === 0 || dayIndex === 6) return makeOffCell();
    if (dayIndex === 4 || dayIndex === 5) {
      return { off: false, start: '07:30', end: '20:00', breakMin: 0 };
    }
    // Ter, Qua, Qui
    return cltIsOff
      ? { off: false, start: '09:00', end: '20:00', breakMin: 0 }
      : { off: false, start: '11:00', end: '20:00', breakMin: 0 };
  } else {
    // Edevaldo: folga fixa Sex (4) e Sáb (5); sempre abre às 07:30
    if (dayIndex === 4 || dayIndex === 5) return makeOffCell();
    if (dayIndex === 0) return { off: false, start: '07:30', end: '20:00', breakMin: 0 };
    if (dayIndex === 6) return { off: false, start: '07:30', end: '13:00', breakMin: 0 };
    // Ter, Qua, Qui
    return cltIsOff
      ? { off: false, start: '07:30', end: '19:00', breakMin: 0 }
      : { off: false, start: '07:30', end: '16:00', breakMin: 0 };
  }
}

export function makeCltCellForDay(dayIndex: number, off: boolean, lunchPreset: LunchPresetId): ShiftCell {
  if (off) return makeOffCell();
  if (dayIndex === 6) {
    // Domingo: 07:30–13:00 com 15 min de pausa (5h15 líquidas)
    return {
      off: false,
      start: '07:30',
      end: '13:00',
      breakMin: 15,
      breakStart: '10:15',
      breakEnd: '10:30',
    };
  }
  const lp = LUNCH_PRESETS[lunchPreset];
  return {
    off: false,
    start: '10:00',
    end: '20:00',
    breakMin: lp.breakMin,
    breakStart: lp.breakStart,
    breakEnd: lp.breakEnd,
  };
}

function buildWeekFromCltOffDays(offDays: number[], lunchPreset: LunchPresetId): WeekSchedule {
  const offSet = new Set(offDays);
  const nayane: ShiftCell[] = [];
  const edevaldo: ShiftCell[] = [];
  const clt: ShiftCell[] = [];

  for (let d = 0; d < 7; d++) {
    const cltOff = offSet.has(d);
    clt.push(makeCltCellForDay(d, cltOff, lunchPreset));
    nayane.push(makePartnerCellForDay('nayane', d, cltOff));
    edevaldo.push(makePartnerCellForDay('edevaldo', d, cltOff));
  }
  return { nayane, edevaldo, clt };
}

export function buildPresetState(
  presetId: PresetId,
  cltName: string = '',
  overrideLunch?: LunchPresetId
): SimulatorState {
  const meta = SCHEDULE_PRESETS.find((p) => p.id === presetId) ?? SCHEDULE_PRESETS[0];
  const lunch = overrideLunch ?? meta.lunchPreset;

  // Índices dos dias: 0=Seg, 1=Ter, 2=Qua, 3=Qui, 4=Sex, 5=Sáb, 6=Dom
  let offMatrix: [number[], number[], number[], number[]];

  switch (presetId) {
    case 'fds-completo-sem4':
      // Sem 1: Dom trabalha (folgas Qua+Qui)
      // Sem 2: Dom folga (folgas Qua+Dom)
      // Sem 3: Dom trabalha + Sáb folga (folgas Ter+Sáb) -> termina com 1 dia (Dom), permitindo Seg..Sex + Sáb+Dom na Sem 4 sem passar de 6 dias!
      // Sem 4: FDS completo (folgas Sáb+Dom)
      offMatrix = [
        [2, 3],
        [2, 6],
        [1, 5],
        [5, 6],
      ];
      break;
    case 'cobertura-sabados':
      // Trabalha todos os 4 sábados; folgas Dom 15/15 (Sem 2 e 4)
      offMatrix = [
        [2, 3],
        [2, 6],
        [2, 3],
        [2, 6],
      ];
      break;
    case 'transicao-42h':
      // Dom 15/15 + 1 Sábado (Sem 3), almoço 1h36 (8h24/dia)
      offMatrix = [
        [2, 3],
        [2, 6],
        [1, 5],
        [2, 6],
      ];
      break;
    case 'padrao-10-20':
    default:
      // Dom 15/15 (Sem 2 e 4) + 1 Sábado (Sem 3), máx 5 dias consecutivos
      offMatrix = [
        [2, 3],
        [2, 6],
        [1, 5],
        [2, 6],
      ];
      break;
  }

  return {
    cltName,
    regime: meta.regime,
    lunchPreset: lunch,
    activePreset: presetId,
    weeks: [
      buildWeekFromCltOffDays(offMatrix[0], lunch),
      buildWeekFromCltOffDays(offMatrix[1], lunch),
      buildWeekFromCltOffDays(offMatrix[2], lunch),
      buildWeekFromCltOffDays(offMatrix[3], lunch),
    ],
  };
}

export function applyLunchPresetToState(state: SimulatorState, lunchPreset: LunchPresetId): SimulatorState {
  const lp = LUNCH_PRESETS[lunchPreset];
  const nextWeeks = state.weeks.map((week) => ({
    nayane: week.nayane.map((c) => ({ ...c })),
    edevaldo: week.edevaldo.map((c) => ({ ...c })),
    clt: week.clt.map((c, dayIdx) => {
      if (c.off || dayIdx === 6) return { ...c };
      return {
        ...c,
        breakMin: lp.breakMin,
        breakStart: lp.breakStart,
        breakEnd: lp.breakEnd,
      };
    }),
  })) as [WeekSchedule, WeekSchedule, WeekSchedule, WeekSchedule];

  return {
    ...state,
    lunchPreset,
    regime: lunchPreset === '12:30-14:06' ? '42h' : state.regime,
    weeks: nextWeeks,
  };
}

export function buildDayTimeline(week: WeekSchedule, dayIndex: number): TimelineSlot[] {
  const isSunday = dayIndex === 6;
  const openMin = isSunday ? STORE_HOURS.sundayOpen : STORE_HOURS.weekdayOpen;
  const closeMin = isSunday ? STORE_HOURS.sundayClose : STORE_HOURS.weekdayClose;

  const nayCell = week.nayane[dayIndex];
  const edeCell = week.edevaldo[dayIndex];
  const cltCell = week.clt[dayIndex];

  const slots: TimelineSlot[] = [];

  for (let m = openMin; m < closeMin; m += 15) {
    const nay = getPersonStatusAtSlot(nayCell, m);
    const ede = getPersonStatusAtSlot(edeCell, m);
    const clt = getPersonStatusAtSlot(cltCell, m);

    const activeCount = (nay === 'work' ? 1 : 0) + (ede === 'work' ? 1 : 0) + (clt === 'work' ? 1 : 0);
    const partnersWorking = (nay === 'work' ? 1 : 0) + (ede === 'work' ? 1 : 0);
    const cltAlone = clt === 'work' && partnersWorking === 0;
    const storeUncovered = activeCount === 0;
    const isDeliveryWindow = !isSunday && m >= STORE_HOURS.deliveryStart && m < STORE_HOURS.deliveryEnd;

    // Exceção de entregas: janela 10:00–19:00 permite 1 pessoa durante o almoço da CLT quando há apenas 1 sócio no plantão
    const lunchException = isDeliveryWindow && activeCount === 1 && clt === 'break' && partnersWorking === 1;
    const deliveryShortfall = isDeliveryWindow && activeCount < 2 && !lunchException && !storeUncovered;

    slots.push({
      minute: m,
      label: formatMinToHHMM(m),
      isDeliveryWindow,
      nayane: nay,
      edevaldo: ede,
      clt,
      activeCount,
      cltAlone,
      storeUncovered,
      deliveryShortfall,
      lunchException,
    });
  }

  return slots;
}

export function runScheduleAudit(state: SimulatorState): AuditResult {
  const cltLabel = getDisplayCltName(state.cltName);
  const issues: AuditIssue[] = [];
  const cellErrors: Record<string, AuditIssue[]> = {};
  const dayErrors: Record<string, AuditIssue[]> = {};

  const pushIssue = (issue: AuditIssue) => {
    issues.push(issue);
    if (issue.weekIndex !== undefined && issue.dayIndex !== undefined) {
      const dk = `${issue.weekIndex}-${issue.dayIndex}`;
      if (!dayErrors[dk]) dayErrors[dk] = [];
      dayErrors[dk].push(issue);

      if (issue.personId) {
        const ck = `${issue.weekIndex}-${issue.personId}-${issue.dayIndex}`;
        if (!cellErrors[ck]) cellErrors[ck] = [];
        cellErrors[ck].push(issue);
      }
    }
  };

  const weeklyLimitMin = state.regime === '42h' ? 42 * 60 : 40 * 60;
  const dailyLimitMin = state.regime === '42h' ? 8 * 60 + 24 : 8 * 60;

  // 1. Sumários base
  const initSummary = (personId: PersonId): PersonSummary => ({
    personId,
    totalMinutes: 0,
    totalOffDays: 0,
    closings20h: 0,
    openings0730: 0,
    sundayOffs: 0,
    saturdayOffs: 0,
    weeklyMinutes: [0, 0, 0, 0],
    weeklyOffs: [0, 0, 0, 0],
  });

  const summaries: Record<PersonId, PersonSummary> = {
    nayane: initSummary('nayane'),
    edevaldo: initSummary('edevaldo'),
    clt: initSummary('clt'),
  };

  // 2. Auditoria dia a dia (blocos de 15 min) + limites diários e semanais
  for (let w = 0; w < 4; w++) {
    const week = state.weeks[w];

    (['nayane', 'edevaldo', 'clt'] as PersonId[]).forEach((pid) => {
      let wMin = 0;
      let wOffs = 0;
      for (let d = 0; d < 7; d++) {
        const cell = week[pid][d];
        if (cell.off) {
          wOffs += 1;
          summaries[pid].totalOffDays += 1;
          if (d === 6) summaries[pid].sundayOffs += 1;
          if (d === 5) summaries[pid].saturdayOffs += 1;
        } else {
          const net = getShiftNetMinutes(cell);
          wMin += net;
          summaries[pid].totalMinutes += net;

          const startMin = parseTimeToMin(cell.start);
          const endMin = parseTimeToMin(cell.end);
          if (startMin !== null && startMin <= STORE_HOURS.weekdayOpen) {
            summaries[pid].openings0730 += 1;
          }
          if (d < 6 && endMin !== null && endMin >= STORE_HOURS.weekdayClose) {
            summaries[pid].closings20h += 1;
          }

          if (pid === 'clt' && net > dailyLimitMin) {
            pushIssue({
              id: `daily-limit-${w}-${d}`,
              severity: 'error',
              category: 'daily-limit',
              weekIndex: w,
              dayIndex: d,
              personId: 'clt',
              message: `Sem ${w + 1} · ${DAY_NAMES_SHORT[d]}: ${cltLabel} excede o limite diário (${formatDuration(net)} > ${formatDuration(dailyLimitMin)}).`,
            });
          }
        }
      }
      summaries[pid].weeklyMinutes[w] = wMin;
      summaries[pid].weeklyOffs[w] = wOffs;

      if (pid === 'clt') {
        if (wMin > weeklyLimitMin) {
          pushIssue({
            id: `weekly-limit-${w}`,
            severity: 'error',
            category: 'weekly-limit',
            weekIndex: w,
            personId: 'clt',
            message: `Semana ${w + 1}: ${cltLabel} excede o teto semanal de ${formatDuration(weeklyLimitMin)} (${formatDuration(wMin)}).`,
          });
        }
        if (wOffs < 2) {
          pushIssue({
            id: `weekly-offs-${w}`,
            severity: 'error',
            category: 'weekly-offs',
            weekIndex: w,
            personId: 'clt',
            message: `Semana ${w + 1}: ${cltLabel} tem apenas ${wOffs} folga(s) (mínimo 2 folgas na escala 5x2).`,
          });
        }
      }
    });

    // Blocos de 15 min de cada dia
    for (let d = 0; d < 7; d++) {
      const slots = buildDayTimeline(week, d);
      const cltAloneSlots = slots.filter((s) => s.cltAlone);
      const uncoveredSlots = slots.filter((s) => s.storeUncovered);
      const deliveryShortSlots = slots.filter((s) => s.deliveryShortfall);

      if (cltAloneSlots.length > 0) {
        const first = cltAloneSlots[0].label;
        const last = formatMinToHHMM(cltAloneSlots[cltAloneSlots.length - 1].minute + 15);
        pushIssue({
          id: `clt-alone-${w}-${d}`,
          severity: 'error',
          category: 'clt-alone',
          weekIndex: w,
          dayIndex: d,
          personId: 'clt',
          message: `Sem ${w + 1} · ${DAY_NAMES_SHORT[d]}: ${cltLabel} fica SOZINHA na loja (${first}–${last}).`,
          detail: 'Regra crítica de segurança: a funcionária iniciante nunca pode ficar sem um sócio.',
        });
      }

      if (uncoveredSlots.length > 0) {
        const first = uncoveredSlots[0].label;
        const last = formatMinToHHMM(uncoveredSlots[uncoveredSlots.length - 1].minute + 15);
        pushIssue({
          id: `store-uncovered-${w}-${d}`,
          severity: 'error',
          category: 'store-uncovered',
          weekIndex: w,
          dayIndex: d,
          message: `Sem ${w + 1} · ${DAY_NAMES_SHORT[d]}: Loja DESCOBERTA sem ninguém (${first}–${last}).`,
        });
      }

      if (deliveryShortSlots.length > 0) {
        const first = deliveryShortSlots[0].label;
        const last = formatMinToHHMM(deliveryShortSlots[deliveryShortSlots.length - 1].minute + 15);
        pushIssue({
          id: `delivery-cov-${w}-${d}`,
          severity: 'warning',
          category: 'delivery-coverage',
          weekIndex: w,
          dayIndex: d,
          message: `Sem ${w + 1} · ${DAY_NAMES_SHORT[d]}: Janela de entregas com apenas 1 pessoa (${first}–${last}).`,
          detail: 'Das 10:00 às 19:00 (Seg–Sáb) recomenda-se mínimo de 2 pessoas ativas.',
        });
      }
    }
  }

  // 3. Regra Art. 386 CLT: Folga de domingo de 15 em 15 dias (nunca 2 domingos seguidos no ciclo de 4 semanas)
  for (let w = 0; w < 4; w++) {
    const nextW = (w + 1) % 4;
    const worksCurr = !state.weeks[w].clt[6].off;
    const worksNext = !state.weeks[nextW].clt[6].off;
    if (worksCurr && worksNext) {
      pushIssue({
        id: `sun-15-15-${w}-${nextW}`,
        severity: 'error',
        category: 'sunday-15-15',
        weekIndex: nextW,
        dayIndex: 6,
        personId: 'clt',
        message: `Art. 386 CLT: ${cltLabel} trabalha 2 domingos seguidos (Sem ${w + 1} e Sem ${nextW + 1}).`,
        detail: 'É obrigatória a folga aos domingos de 15 em 15 dias.',
      });
    }
  }

  // 4. Meta de pelo menos 1 sábado de folga no mês
  if (summaries.clt.saturdayOffs < 1) {
    pushIssue({
      id: 'sat-month-0',
      severity: 'warning',
      category: 'saturday-month',
      personId: 'clt',
      message: `${cltLabel} está sem nenhum sábado de folga nas 4 semanas (recomendado 1 sábado/mês).`,
    });
  }

  // 5. Máximo de 6 dias consecutivos de trabalho (validação cíclica de 28 dias)
  const flatClt: Array<{ weekIndex: number; dayIndex: number; cell: ShiftCell }> = [];
  for (let w = 0; w < 4; w++) {
    for (let d = 0; d < 7; d++) {
      flatClt.push({ weekIndex: w, dayIndex: d, cell: state.weeks[w].clt[d] });
    }
  }

  let maxConsecutiveClt = 0;
  const allWork = flatClt.every((item) => !item.cell.off);
  if (allWork) {
    maxConsecutiveClt = 28;
    pushIssue({
      id: 'consecutive-all-28',
      severity: 'error',
      category: 'consecutive-days',
      weekIndex: 0,
      dayIndex: 0,
      personId: 'clt',
      message: `${cltLabel} não possui nenhuma folga no ciclo de 28 dias (máx 6 dias seguidos).`,
    });
  } else {
    const firstOffIdx = flatClt.findIndex((item) => item.cell.off);
    let streak = 0;
    let streakStartGlobal = -1;
    for (let step = 0; step < 28; step++) {
      const idx = (firstOffIdx + step) % 28;
      const entry = flatClt[idx];
      if (!entry.cell.off) {
        if (streak === 0) streakStartGlobal = idx;
        streak += 1;
        if (streak > maxConsecutiveClt) maxConsecutiveClt = streak;
        if (streak === 7) {
          const startItem = flatClt[streakStartGlobal];
          pushIssue({
            id: `consecutive-7-${entry.weekIndex}-${entry.dayIndex}`,
            severity: 'error',
            category: 'consecutive-days',
            weekIndex: entry.weekIndex,
            dayIndex: entry.dayIndex,
            personId: 'clt',
            message: `Sem ${entry.weekIndex + 1} · ${DAY_NAMES_SHORT[entry.dayIndex]}: ${cltLabel} atinge 7+ dias consecutivos sem folga (desde Sem ${startItem.weekIndex + 1} ${DAY_NAMES_SHORT[startItem.dayIndex]}).`,
            detail: 'A CLT e a escala 5x2 limitam a no máximo 6 dias seguidos de trabalho (incluindo virada Sem 4 → Sem 1).',
          });
        }
      } else {
        streak = 0;
        streakStartGlobal = -1;
      }
    }
  }

  // 6. Tabela de Descansos Contínuos da CLT (interjornada 11h, folga simples 35h, folga dupla 59h)
  const restRows: RestPeriodRow[] = [];
  const workedIndices: number[] = [];
  for (let i = 0; i < 28; i++) {
    if (!flatClt[i].cell.off) workedIndices.push(i);
  }

  if (workedIndices.length >= 2) {
    for (let k = 0; k < workedIndices.length; k++) {
      const currIdx = workedIndices[k];
      const nextIdx = workedIndices[(k + 1) % workedIndices.length];
      const wrapsCycle = nextIdx <= currIdx;
      const dayGap = wrapsCycle ? 28 - currIdx + nextIdx : nextIdx - currIdx;
      const offDays = dayGap - 1;

      const curr = flatClt[currIdx];
      const next = flatClt[nextIdx];
      const endMin = parseTimeToMin(curr.cell.end);
      const startMin = parseTimeToMin(next.cell.start);
      if (endMin === null || startMin === null) continue;

      const restMinutes = dayGap * 1440 - endMin + startMin;
      const requiredMinutes = (11 + 24 * offDays) * 60;
      const compliant = restMinutes >= requiredMinutes;

      const typeLabel =
        offDays === 0
          ? 'Interjornada (11h)'
          : offDays === 1
          ? 'Folga Simples (35h)'
          : offDays === 2
          ? 'Folga Dupla (59h)'
          : `${offDays} Folgas (${11 + 24 * offDays}h)`;

      restRows.push({
        id: `rest-${curr.weekIndex}-${curr.dayIndex}-to-${next.weekIndex}-${next.dayIndex}`,
        fromWeek: curr.weekIndex,
        fromDay: curr.dayIndex,
        fromEnd: curr.cell.end || '',
        toWeek: next.weekIndex,
        toDay: next.dayIndex,
        toStart: next.cell.start || '',
        offDays,
        typeLabel,
        restMinutes,
        requiredMinutes,
        compliant,
        wrapsCycle,
      });

      if (!compliant) {
        pushIssue({
          id: `rest-fail-${curr.weekIndex}-${curr.dayIndex}`,
          severity: 'error',
          category: 'rest-period',
          weekIndex: next.weekIndex,
          dayIndex: next.dayIndex,
          personId: 'clt',
          message: `Descanso insuficiente (${typeLabel}): Sem ${curr.weekIndex + 1} ${DAY_NAMES_SHORT[curr.dayIndex]} (${curr.cell.end}) → Sem ${next.weekIndex + 1} ${DAY_NAMES_SHORT[next.dayIndex]} (${next.cell.start}) = ${formatDuration(restMinutes)} (mínimo ${formatDuration(requiredMinutes)}).`,
        });
      }
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  return {
    issues,
    errorCount,
    warningCount,
    cellErrors,
    dayErrors,
    restRows,
    maxConsecutiveClt,
    summaries,
  };
}

export function exportScheduleToCSV(state: SimulatorState): string {
  const cltLabel = getDisplayCltName(state.cltName);
  const sep = ';';
  const rows: string[] = [];

  rows.push(['Semana', 'Colaborador / Sócio', ...DAY_NAMES_FULL].join(sep));

  const formatCellCsv = (cell: ShiftCell): string => {
    if (cell.off) return 'FOLGA';
    const net = getShiftNetMinutes(cell);
    const brk = cell.breakMin && cell.breakMin > 0
      ? ` (Int ${cell.breakStart && cell.breakEnd ? `${cell.breakStart}-${cell.breakEnd}` : `${cell.breakMin}m`})`
      : '';
    return `${cell.start}-${cell.end}${brk} [${formatDuration(net)}]`;
  };

  const people: Array<{ id: PersonId; name: string }> = [
    { id: 'nayane', name: 'Nayane (Sócia A)' },
    { id: 'edevaldo', name: 'Edevaldo (Sócio B)' },
    { id: 'clt', name: `${cltLabel} (CLT)` },
  ];

  for (let w = 0; w < 4; w++) {
    for (const p of people) {
      const cells = state.weeks[w][p.id].map(formatCellCsv);
      rows.push([`Semana ${w + 1}`, p.name, ...cells].join(sep));
    }
  }

  return '\uFEFF' + rows.join('\r\n');
}
