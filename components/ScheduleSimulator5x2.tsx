import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  Clock,
  Download,
  Edit3,
  Info,
  Pencil,
  Printer,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Sun,
  Moon,
  Users,
  X,
} from 'lucide-react';
import { useToast } from './ToastContext';
import {
  applyLunchPresetToState,
  buildDayTimeline,
  buildPresetState,
  DAY_NAMES_FULL,
  DAY_NAMES_SHORT,
  DEFAULT_CLT_PLACEHOLDER,
  exportScheduleToCSV,
  formatDuration,
  formatMinToHHMM,
  getDisplayCltName,
  getShiftNetMinutes,
  LUNCH_PRESETS,
  LunchPresetId,
  makePartnerCellForDay,
  parseTimeToMin,
  PersonId,
  PresetId,
  RegimeMode,
  runScheduleAudit,
  SCHEDULE_PRESETS,
  ShiftCell,
  SimulatorState,
  STORAGE_KEY_5X2,
  STORE_HOURS,
} from '../utils/scheduleSimulator5x2';

interface EditingTarget {
  weekIndex: number;
  personId: PersonId;
  dayIndex: number;
}

function loadInitialState(): SimulatorState {
  if (typeof window !== 'undefined') {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_5X2);
      if (raw) {
        const parsed = JSON.parse(raw) as SimulatorState;
        if (
          parsed &&
          Array.isArray(parsed.weeks) &&
          parsed.weeks.length === 4 &&
          parsed.weeks.every(
            (w) =>
              w &&
              Array.isArray(w.nayane) &&
              w.nayane.length === 7 &&
              Array.isArray(w.edevaldo) &&
              w.edevaldo.length === 7 &&
              Array.isArray(w.clt) &&
              w.clt.length === 7
          )
        ) {
          return {
            cltName: typeof parsed.cltName === 'string' ? parsed.cltName : '',
            regime: parsed.regime === '42h' ? '42h' : '40h',
            lunchPreset: parsed.lunchPreset in LUNCH_PRESETS ? parsed.lunchPreset : '12:00-14:00',
            activePreset: parsed.activePreset || 'padrao-10-20',
            weeks: parsed.weeks,
          };
        }
      }
    } catch {
      // ignora erro de parse e usa padrão
    }
  }
  return buildPresetState('padrao-10-20', '');
}

const PERSON_META: Record<
  PersonId,
  { badge: string; accentBg: string; accentText: string; barColor: string; dotColor: string }
> = {
  nayane: {
    badge: 'Sócia A',
    accentBg: 'bg-violet-50 border-violet-200',
    accentText: 'text-violet-700',
    barColor: 'bg-violet-500',
    dotColor: 'bg-violet-500',
  },
  edevaldo: {
    badge: 'Sócio B',
    accentBg: 'bg-sky-50 border-sky-200',
    accentText: 'text-sky-700',
    barColor: 'bg-sky-500',
    dotColor: 'bg-sky-500',
  },
  clt: {
    badge: 'CLT 5x2',
    accentBg: 'bg-emerald-50 border-emerald-200',
    accentText: 'text-emerald-700',
    barColor: 'bg-emerald-500',
    dotColor: 'bg-emerald-500',
  },
};

export const ScheduleSimulator5x2: React.FC = () => {
  const { addToast } = useToast();
  const [state, setState] = useState<SimulatorState>(() => loadInitialState());
  const [selectedTimeline, setSelectedTimeline] = useState<{ weekIndex: number; dayIndex: number }>({
    weekIndex: 0,
    dayIndex: 0,
  });
  const [editing, setEditing] = useState<EditingTarget | null>(null);
  const [draftCell, setDraftCell] = useState<ShiftCell>({ off: true });
  const [autoAdjustPartners, setAutoAdjustPartners] = useState<boolean>(true);
  const [showResetModal, setShowResetModal] = useState<boolean>(false);
  const [restFilter, setRestFilter] = useState<'all' | 'offs' | 'errors'>('offs');

  const cltInputRef = useRef<HTMLInputElement>(null);
  const timelineSectionRef = useRef<HTMLDivElement>(null);

  // Persistência automática no localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_5X2, JSON.stringify(state));
    } catch {
      // ignora quota excedida
    }
  }, [state]);

  const cltDisplayName = useMemo(() => getDisplayCltName(state.cltName), [state.cltName]);
  const audit = useMemo(() => runScheduleAudit(state), [state]);

  const timelineSlots = useMemo(
    () => buildDayTimeline(state.weeks[selectedTimeline.weekIndex], selectedTimeline.dayIndex),
    [state.weeks, selectedTimeline]
  );

  const filteredRestRows = useMemo(() => {
    if (restFilter === 'errors') return audit.restRows.filter((r) => !r.compliant);
    if (restFilter === 'offs') return audit.restRows.filter((r) => r.offDays >= 1 || !r.compliant);
    return audit.restRows;
  }, [audit.restRows, restFilter]);

  const personLabel = (pid: PersonId): string => {
    if (pid === 'nayane') return 'Nayane';
    if (pid === 'edevaldo') return 'Edevaldo';
    return cltDisplayName;
  };

  const handleLoadPreset = (presetId: PresetId) => {
    const next = buildPresetState(presetId, state.cltName);
    setState(next);
    const meta = SCHEDULE_PRESETS.find((p) => p.id === presetId);
    addToast(`Preset carregado: ${meta?.label || presetId}`, 'success');
  };

  const handleLunchPresetChange = (lunchId: LunchPresetId) => {
    setState((prev) => applyLunchPresetToState(prev, lunchId));
    addToast(`Janela de almoço atualizada para ${LUNCH_PRESETS[lunchId].label}`, 'info');
  };

  const handleRegimeChange = (regime: RegimeMode) => {
    setState((prev) => ({ ...prev, regime }));
    addToast(
      regime === '40h'
        ? 'Regime alterado para 40h/sem (EC 141/2026 definitivo · máx 8h/dia)'
        : 'Regime alterado para 42h/sem (EC 141/2026 transição · máx 8h24/dia)',
      'info'
    );
  };

  const handleOpenCellEditor = (weekIndex: number, personId: PersonId, dayIndex: number) => {
    const current = state.weeks[weekIndex][personId][dayIndex];
    setEditing({ weekIndex, personId, dayIndex });
    setDraftCell({ ...current });
    setAutoAdjustPartners(personId === 'clt' && dayIndex >= 1 && dayIndex <= 3);
  };

  const handleSaveCell = () => {
    if (!editing) return;
    const { weekIndex, personId, dayIndex } = editing;

    if (!draftCell.off) {
      const s = parseTimeToMin(draftCell.start);
      const e = parseTimeToMin(draftCell.end);
      if (s === null || e === null || e <= s) {
        addToast('Informe horários válidos de Entrada e Saída (Saída maior que Entrada).', 'error');
        return;
      }
      const brk = Math.max(0, Number(draftCell.breakMin ?? 0));
      if (brk >= e - s) {
        addToast('O intervalo não pode ser maior ou igual à duração total do turno.', 'error');
        return;
      }
    }

    setState((prev) => {
      const nextWeeks = prev.weeks.map((w, idx) => {
        if (idx !== weekIndex) return w;
        const updatedWeek = {
          nayane: [...w.nayane],
          edevaldo: [...w.edevaldo],
          clt: [...w.clt],
        };
        updatedWeek[personId][dayIndex] = draftCell.off
          ? { off: true }
          : {
              off: false,
              start: draftCell.start || '10:00',
              end: draftCell.end || '20:00',
              breakMin: Math.max(0, Number(draftCell.breakMin ?? 0)),
              breakStart: draftCell.breakMin && draftCell.breakMin > 0 ? draftCell.breakStart : undefined,
              breakEnd: draftCell.breakMin && draftCell.breakMin > 0 ? draftCell.breakEnd : undefined,
            };

        // Ajuste automático opcional dos sócios em Ter/Qua/Qui quando CLT alterna folga/trabalho
        if (personId === 'clt' && autoAdjustPartners && dayIndex >= 1 && dayIndex <= 3) {
          updatedWeek.nayane[dayIndex] = makePartnerCellForDay('nayane', dayIndex, draftCell.off);
          updatedWeek.edevaldo[dayIndex] = makePartnerCellForDay('edevaldo', dayIndex, draftCell.off);
        }
        return updatedWeek;
      }) as SimulatorState['weeks'];

      return {
        ...prev,
        activePreset: 'custom',
        weeks: nextWeeks,
      };
    });

    setEditing(null);
    addToast(
      `Turno de ${personLabel(personId)} atualizado (Sem ${weekIndex + 1} · ${DAY_NAMES_SHORT[dayIndex]}).`,
      'success'
    );
  };

  const handleConfirmReset = () => {
    const fresh = buildPresetState('padrao-10-20', '');
    setState(fresh);
    setShowResetModal(false);
    addToast('Simulador restaurado para o padrão inicial.', 'info');
  };

  const handleExportCsv = () => {
    const csv = exportScheduleToCSV(state);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeName = cltDisplayName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    a.href = url;
    a.download = `escala-5x2-belafarma-${safeName}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    addToast('Arquivo CSV exportado com sucesso!', 'success');
  };

  const handlePrint = () => {
    window.print();
  };

  const focusDayTimeline = (weekIndex: number, dayIndex: number) => {
    setSelectedTimeline({ weekIndex, dayIndex });
    timelineSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  // Turnos rápidos no modal conforme pessoa/dia
  const getQuickShifts = (personId: PersonId, dayIndex: number): Array<{ label: string; cell: ShiftCell }> => {
    if (personId === 'clt') {
      if (dayIndex === 6) {
        return [
          {
            label: 'Domingo 07:30–13:00 (15m pausa · 5h15)',
            cell: { off: false, start: '07:30', end: '13:00', breakMin: 15, breakStart: '10:15', breakEnd: '10:30' },
          },
        ];
      }
      return [
        {
          label: 'Padrão 10:00–20:00 · Almoço 12:00–14:00 (8h)',
          cell: { off: false, start: '10:00', end: '20:00', breakMin: 120, breakStart: '12:00', breakEnd: '14:00' },
        },
        {
          label: 'Padrão 10:00–20:00 · Almoço 13:00–15:00 (8h)',
          cell: { off: false, start: '10:00', end: '20:00', breakMin: 120, breakStart: '13:00', breakEnd: '15:00' },
        },
        {
          label: 'Padrão 10:00–20:00 · Almoço 11:30–13:30 (8h)',
          cell: { off: false, start: '10:00', end: '20:00', breakMin: 120, breakStart: '11:30', breakEnd: '13:30' },
        },
        {
          label: 'Transição 42h · 10:00–20:00 · Almoço 12:30–14:06 (8h24)',
          cell: { off: false, start: '10:00', end: '20:00', breakMin: 96, breakStart: '12:30', breakEnd: '14:06' },
        },
      ];
    }
    if (personId === 'nayane') {
      return [
        { label: 'Normal (11:00–20:00)', cell: { off: false, start: '11:00', end: '20:00', breakMin: 0 } },
        { label: 'Folga CLT meio semana (09:00–20:00)', cell: { off: false, start: '09:00', end: '20:00', breakMin: 0 } },
        { label: 'Integral Sex/Sáb (07:30–20:00)', cell: { off: false, start: '07:30', end: '20:00', breakMin: 0 } },
      ];
    }
    return [
      { label: 'Normal (07:30–16:00)', cell: { off: false, start: '07:30', end: '16:00', breakMin: 0 } },
      { label: 'Folga CLT meio semana (07:30–19:00)', cell: { off: false, start: '07:30', end: '19:00', breakMin: 0 } },
      { label: 'Integral Segunda (07:30–20:00)', cell: { off: false, start: '07:30', end: '20:00', breakMin: 0 } },
      { label: 'Domingo (07:30–13:00)', cell: { off: false, start: '07:30', end: '13:00', breakMin: 0 } },
    ];
  };

  // Recalcula janela de intervalo quando usuário muda breakStart ou breakMin no modal
  const updateDraftBreak = (patch: { breakMin?: number; breakStart?: string; breakEnd?: string }) => {
    setDraftCell((prev) => {
      const next = { ...prev, ...patch };
      if (patch.breakStart !== undefined && patch.breakEnd === undefined && next.breakMin && next.breakMin > 0) {
        const bs = parseTimeToMin(patch.breakStart);
        if (bs !== null) next.breakEnd = formatMinToHHMM(bs + next.breakMin);
      } else if (patch.breakMin !== undefined && next.breakStart) {
        const bs = parseTimeToMin(next.breakStart);
        if (bs !== null && patch.breakMin > 0) next.breakEnd = formatMinToHHMM(bs + patch.breakMin);
      } else if (patch.breakEnd !== undefined && next.breakStart) {
        const bs = parseTimeToMin(next.breakStart);
        const be = parseTimeToMin(patch.breakEnd);
        if (bs !== null && be !== null && be > bs) {
          next.breakMin = be - bs;
        }
      }
      return next;
    });
  };

  const nayaneSum = audit.summaries.nayane;
  const edevaldoSum = audit.summaries.edevaldo;
  const cltSum = audit.summaries.clt;

  const dom15Ok = !audit.issues.some((i) => i.category === 'sunday-15-15');

  return (
    <div className="sim5x2-root space-y-5 pb-12 max-w-[1440px] mx-auto">
      {/* Estilo dedicado de impressão em paisagem A4 */}
      <style>{`
        @media print {
          @page {
            size: A4 landscape;
            margin: 8mm;
          }
          body {
            background: #ffffff !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          aside, nav, header, .no-print {
            display: none !important;
          }
          main {
            padding: 0 !important;
            margin: 0 !important;
            overflow: visible !important;
          }
          .sim5x2-root {
            max-width: 100% !important;
            padding: 0 !important;
            margin: 0 !important;
          }
          .print-break-avoid {
            break-inside: avoid;
            page-break-inside: avoid;
          }
          .print-compact-table th,
          .print-compact-table td {
            padding: 4px 5px !important;
            font-size: 10px !important;
          }
        }
      `}</style>

      {/* Cabeçalho Principal */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 md:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-emerald-600 to-teal-700 text-white flex items-center justify-center shrink-0 shadow-sm">
              <CalendarDays className="w-6 h-6" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl md:text-2xl font-extrabold text-slate-900 tracking-tight">
                  Simulador de Escala 5x2
                </h1>
                <span className="px-2 py-0.5 text-[11px] font-bold rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200">
                  EC 141/2026 · Art. 386 CLT
                </span>
                {audit.errorCount === 0 ? (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 text-[11px] font-bold rounded-full bg-green-100 text-green-800 border border-green-200">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    Escala Conforme
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 text-[11px] font-bold rounded-full bg-red-100 text-red-800 border border-red-200">
                    <ShieldAlert className="w-3.5 h-3.5" />
                    {audit.errorCount} erro(s) crítico(s)
                  </span>
                )}
              </div>
              <p className="text-xs md:text-sm text-slate-500 mt-0.5">
                Loja Seg–Sáb 07:30–20:00 · Dom 07:30–13:00 · Entregas 10:00–19:00 (mín. 2 pessoas) · CLT nunca sozinha
              </p>
            </div>
          </div>

          {/* Campo Nome da Funcionária + Ações */}
          <div className="flex flex-wrap items-center gap-2 no-print">
            <div className="flex items-center gap-1.5 bg-emerald-50/70 border border-emerald-200 rounded-xl px-2.5 py-1.5">
              <Edit3 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
              <label htmlFor="clt-name-input" className="text-[11px] font-bold text-emerald-800 whitespace-nowrap">
                Funcionária CLT:
              </label>
              <input
                ref={cltInputRef}
                id="clt-name-input"
                type="text"
                value={state.cltName}
                onChange={(e) => setState((prev) => ({ ...prev, cltName: e.target.value }))}
                placeholder={DEFAULT_CLT_PLACEHOLDER}
                maxLength={32}
                className="w-36 sm:w-44 bg-white border border-emerald-200 rounded-lg px-2 py-1 text-xs font-semibold text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>

            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 transition cursor-pointer"
              title="Exportar grade de 4 semanas em CSV"
            >
              <Download className="w-3.5 h-3.5" />
              CSV
            </button>

            <button
              type="button"
              onClick={handlePrint}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-slate-800 hover:bg-slate-900 text-white transition cursor-pointer"
              title="Imprimir em paisagem A4"
            >
              <Printer className="w-3.5 h-3.5" />
              Imprimir A4
            </button>

            <button
              type="button"
              onClick={() => setShowResetModal(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-white hover:bg-red-50 text-red-600 border border-red-200 transition cursor-pointer"
              title="Restaurar escala padrão"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Restaurar
            </button>
          </div>
        </div>

        {/* Barra de Presets de 1 Clique + Regime + Almoço */}
        <div className="mt-4 pt-4 border-t border-slate-100 space-y-3 no-print">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 inline-flex items-center gap-1 mr-1">
              <Sparkles className="w-3.5 h-3.5 text-amber-500" />
              Presets:
            </span>
            {SCHEDULE_PRESETS.map((preset) => {
              const isActive = state.activePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handleLoadPreset(preset.id)}
                  title={preset.description}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer ${
                    isActive
                      ? 'bg-emerald-600 text-white border-emerald-700 shadow-sm'
                      : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Seletor rápido de janela de almoço */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mr-1">
                Almoço CLT (Seg–Sáb):
              </span>
              {(Object.keys(LUNCH_PRESETS) as LunchPresetId[]).map((lid) => {
                const lp = LUNCH_PRESETS[lid];
                const active = state.lunchPreset === lid;
                return (
                  <button
                    key={lid}
                    type="button"
                    onClick={() => handleLunchPresetChange(lid)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                      active
                        ? 'bg-amber-100 text-amber-900 border-amber-300'
                        : 'bg-white hover:bg-slate-50 text-slate-600 border-slate-200'
                    }`}
                  >
                    {lp.label}
                  </button>
                );
              })}
            </div>

            {/* Seletor Regime EC 141/2026 */}
            <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl border border-slate-200">
              <button
                type="button"
                onClick={() => handleRegimeChange('40h')}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                  state.regime === '40h'
                    ? 'bg-white text-emerald-700 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Definitivo 40h (8h/dia)
              </button>
              <button
                type="button"
                onClick={() => handleRegimeChange('42h')}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                  state.regime === '42h'
                    ? 'bg-white text-amber-700 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Transição 42h (8h24/dia)
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 3 Cards de Resumo no Topo (exatamente 3 cards: Nayane, Edevaldo, Funcionária CLT) */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 print-break-avoid">
        {/* Card 1: Nayane */}
        <div className="bg-white rounded-2xl border border-violet-200/80 shadow-sm p-4 relative overflow-hidden">
          <div className="flex items-center justify-between mb-3">
            <div>
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-violet-100 text-violet-800">
                Sócia A · Folga Dom/Seg
              </span>
              <h2 className="text-lg font-extrabold text-slate-900 mt-1">Nayane</h2>
            </div>
            <div className="w-10 h-10 rounded-xl bg-violet-100 text-violet-700 flex items-center justify-center">
              <Moon className="w-5 h-5" />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100">
            <div>
              <p className="text-[10px] font-bold uppercase text-slate-400">Horas (4 sem)</p>
              <p className="text-lg font-extrabold text-slate-900">{formatDuration(nayaneSum.totalMinutes)}</p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase text-slate-400">Folgas no mês</p>
              <p className="text-lg font-extrabold text-slate-900">{nayaneSum.totalOffDays}d</p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase text-violet-600">Fech. às 20h</p>
              <p className="text-lg font-extrabold text-violet-700">{nayaneSum.closings20h}x</p>
            </div>
          </div>
        </div>

        {/* Card 2: Edevaldo */}
        <div className="bg-white rounded-2xl border border-sky-200/80 shadow-sm p-4 relative overflow-hidden">
          <div className="flex items-center justify-between mb-3">
            <div>
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-100 text-sky-800">
                Sócio B · Folga Sex/Sáb
              </span>
              <h2 className="text-lg font-extrabold text-slate-900 mt-1">Edevaldo</h2>
            </div>
            <div className="w-10 h-10 rounded-xl bg-sky-100 text-sky-700 flex items-center justify-center">
              <Sun className="w-5 h-5" />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100">
            <div>
              <p className="text-[10px] font-bold uppercase text-slate-400">Horas (4 sem)</p>
              <p className="text-lg font-extrabold text-slate-900">{formatDuration(edevaldoSum.totalMinutes)}</p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase text-slate-400">Folgas no mês</p>
              <p className="text-lg font-extrabold text-slate-900">{edevaldoSum.totalOffDays}d</p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase text-sky-600">Abert. 07h30</p>
              <p className="text-lg font-extrabold text-sky-700">{edevaldoSum.openings0730}x</p>
            </div>
          </div>
        </div>

        {/* Card 3: Funcionária CLT */}
        <div className="bg-white rounded-2xl border border-emerald-200/80 shadow-sm p-4 relative overflow-hidden">
          <div className="flex items-center justify-between mb-3">
            <div className="min-w-0">
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                CLT 5x2 · {state.regime} · Máx {audit.maxConsecutiveClt}d seg.
              </span>
              <div className="flex items-center gap-1.5 mt-1">
                <h2 className="text-lg font-extrabold text-slate-900 truncate">{cltDisplayName}</h2>
                <button
                  type="button"
                  onClick={() => cltInputRef.current?.focus()}
                  title="Editar nome da funcionária"
                  className="p-1 rounded-lg hover:bg-emerald-50 text-emerald-600 transition cursor-pointer no-print"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
              <Users className="w-5 h-5" />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100">
            <div>
              <p className="text-[10px] font-bold uppercase text-slate-400">Horas (4 sem)</p>
              <p className="text-lg font-extrabold text-slate-900">{formatDuration(cltSum.totalMinutes)}</p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase text-slate-400">Folgas no mês</p>
              <p className="text-lg font-extrabold text-slate-900">{cltSum.totalOffDays}d</p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase text-emerald-600">Dom. Folga 15/15</p>
              <p className={`text-lg font-extrabold ${dom15Ok ? 'text-emerald-700' : 'text-red-600'}`}>
                {cltSum.sundayOffs}/4 {dom15Ok ? '✓' : '!'}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Grade Mensal de 4 Semanas — EXATAMENTE 8 COLUNAS (Colaborador/Sócio + Seg..Dom, SEM total semanal) */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70">
          <div>
            <h2 className="text-sm font-extrabold text-slate-900">
              Grade Mensal — Ciclo de 4 Semanas (28 dias)
            </h2>
            <p className="text-[11px] text-slate-500 no-print">
              Clique em qualquer célula para editar turno/folga · Clique no cabeçalho de um dia para abrir a Linha do Tempo (07:30–20:00)
            </p>
          </div>
          <div className="flex items-center gap-3 text-[11px] font-semibold text-slate-500 no-print">
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-full bg-red-500" /> Erro Crítico
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-full bg-amber-400" /> Aviso Entregas
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left print-compact-table">
            <thead>
              <tr className="bg-slate-100/90 border-b border-slate-200">
                <th className="py-2.5 px-3 text-[11px] font-extrabold uppercase tracking-wider text-slate-600 whitespace-nowrap w-44">
                  Colaborador / Sócio
                </th>
                {DAY_NAMES_FULL.map((dayName, dayIdx) => (
                  <th
                    key={dayName}
                    className="py-2.5 px-2 text-center text-[11px] font-extrabold uppercase tracking-wider text-slate-600 whitespace-nowrap min-w-[116px]"
                  >
                    <button
                      type="button"
                      onClick={() => focusDayTimeline(selectedTimeline.weekIndex, dayIdx)}
                      className="inline-flex flex-col items-center hover:text-emerald-700 transition cursor-pointer"
                      title={`Ver linha do tempo de ${dayName} (Sem ${selectedTimeline.weekIndex + 1})`}
                    >
                      <span>{dayName}</span>
                      <span className="text-[9px] font-semibold text-slate-400 normal-case">
                        {dayIdx === 6 ? '07:30–13:00' : '07:30–20:00'}
                      </span>
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {state.weeks.map((week, weekIdx) => (
                <React.Fragment key={`week-${weekIdx}`}>
                  {/* Faixa de separação da semana com botões rápidos por dia */}
                  <tr className="bg-slate-800 text-white">
                    <td className="py-1.5 px-3 text-xs font-extrabold whitespace-nowrap">
                      Semana {weekIdx + 1}
                    </td>
                    {DAY_NAMES_SHORT.map((shortDay, dayIdx) => {
                      const dIssues = audit.dayErrors[`${weekIdx}-${dayIdx}`] || [];
                      const hasErr = dIssues.some((i) => i.severity === 'error');
                      const hasWarn = !hasErr && dIssues.some((i) => i.severity === 'warning');
                      const isSelected =
                        selectedTimeline.weekIndex === weekIdx && selectedTimeline.dayIndex === dayIdx;

                      return (
                        <td key={`w${weekIdx}-hd${dayIdx}`} className="py-1 px-1.5 text-center">
                          <button
                            type="button"
                            onClick={() => focusDayTimeline(weekIdx, dayIdx)}
                            title={`Inspecionar Linha do Tempo — Sem ${weekIdx + 1} · ${DAY_NAMES_FULL[dayIdx]}`}
                            className={`w-full py-0.5 px-1.5 rounded text-[10px] font-bold transition cursor-pointer inline-flex items-center justify-center gap-1 ${
                              isSelected
                                ? 'bg-emerald-500 text-white'
                                : hasErr
                                ? 'bg-red-500/90 text-white hover:bg-red-500'
                                : hasWarn
                                ? 'bg-amber-400/90 text-slate-900 hover:bg-amber-400'
                                : 'bg-slate-700/80 text-slate-200 hover:bg-slate-600'
                            }`}
                          >
                            <Clock className="w-2.5 h-2.5 shrink-0 no-print" />
                            <span>
                              S{weekIdx + 1}·{shortDay}
                            </span>
                          </button>
                        </td>
                      );
                    })}
                  </tr>

                  {/* Linhas das 3 pessoas */}
                  {(['nayane', 'edevaldo', 'clt'] as PersonId[]).map((pid) => {
                    const meta = PERSON_META[pid];
                    return (
                      <tr
                        key={`w${weekIdx}-${pid}`}
                        className="border-b border-slate-100 hover:bg-slate-50/60 transition"
                      >
                        <td className="py-2 px-3 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span className={`w-2 h-2 rounded-full shrink-0 ${meta.dotColor}`} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1">
                                <span className="text-xs font-bold text-slate-900 truncate max-w-[115px]">
                                  {personLabel(pid)}
                                </span>
                                {pid === 'clt' && (
                                  <button
                                    type="button"
                                    onClick={() => cltInputRef.current?.focus()}
                                    title="Alterar nome da funcionária"
                                    className="text-slate-400 hover:text-emerald-600 cursor-pointer no-print"
                                  >
                                    <Pencil className="w-3 h-3" />
                                  </button>
                                )}
                              </div>
                              <span className="text-[10px] font-semibold text-slate-400">{meta.badge}</span>
                            </div>
                          </div>
                        </td>

                        {week[pid].map((cell, dayIdx) => {
                          const cIssues = audit.cellErrors[`${weekIdx}-${pid}-${dayIdx}`] || [];
                          const dIssues = audit.dayErrors[`${weekIdx}-${dayIdx}`] || [];
                          const hasStoreUncovered = dIssues.some((i) => i.category === 'store-uncovered');
                          const hasCellErr = cIssues.some((i) => i.severity === 'error') || hasStoreUncovered;
                          const hasCellWarn =
                            !hasCellErr &&
                            (cIssues.some((i) => i.severity === 'warning') ||
                              (pid === 'clt' && dIssues.some((i) => i.category === 'delivery-coverage')));

                          const netMin = getShiftNetMinutes(cell);

                          return (
                            <td key={`cell-${weekIdx}-${pid}-${dayIdx}`} className="p-1.5 align-middle">
                              <button
                                type="button"
                                onClick={() => handleOpenCellEditor(weekIdx, pid, dayIdx)}
                                title={
                                  cIssues.length > 0
                                    ? cIssues.map((i) => i.message).join(' | ')
                                    : `Clique para editar ${personLabel(pid)} — Sem ${weekIdx + 1} ${DAY_NAMES_FULL[dayIdx]}`
                                }
                                className={`w-full rounded-xl border px-2 py-1.5 text-center transition cursor-pointer relative ${
                                  hasCellErr
                                    ? 'bg-red-50 border-red-400 ring-1 ring-red-300 text-red-900 hover:bg-red-100'
                                    : hasCellWarn
                                    ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
                                    : cell.off
                                    ? 'bg-slate-50 border-slate-200/80 text-slate-400 hover:bg-slate-100 hover:text-slate-600'
                                    : `${meta.accentBg} ${meta.accentText} hover:brightness-95`
                                }`}
                              >
                                {hasCellErr && (
                                  <AlertTriangle className="w-3 h-3 text-red-600 absolute top-1 right-1" />
                                )}
                                {cell.off ? (
                                  <div className="py-1 text-[11px] font-extrabold tracking-wide uppercase">
                                    FOLGA
                                  </div>
                                ) : (
                                  <div className="leading-tight">
                                    <div className="text-[11px] font-extrabold whitespace-nowrap">
                                      {cell.start}–{cell.end}
                                    </div>
                                    <div className="text-[10px] opacity-80 whitespace-nowrap mt-0.5">
                                      {cell.breakMin && cell.breakMin > 0
                                        ? `Int ${cell.breakStart && cell.breakEnd ? `${cell.breakStart}–${cell.breakEnd}` : `${cell.breakMin}m`}`
                                        : 'Direto'}{' '}
                                      · <span className="font-bold">{formatDuration(netMin)}</span>
                                    </div>
                                  </div>
                                )}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Linha do Tempo Diária (07:30–20:00 em blocos de 15 minutos) */}
      <div
        ref={timelineSectionRef}
        className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 md:p-5 print-break-avoid"
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
          <div>
            <h2 className="text-sm font-extrabold text-slate-900 flex items-center gap-2">
              <Clock className="w-4 h-4 text-emerald-600" />
              Linha do Tempo Diária (Blocos de 15 min) — Semana {selectedTimeline.weekIndex + 1} ·{' '}
              {DAY_NAMES_FULL[selectedTimeline.dayIndex]}
            </h2>
            <p className="text-[11px] text-slate-500 mt-0.5">
              {selectedTimeline.dayIndex === 6
                ? 'Domingo: expediente da loja das 07:30 às 13:00'
                : 'Seg–Sáb: expediente 07:30–20:00 · Faixa destacada: janela de entregas 10:00–19:00'}
            </p>
          </div>

          {/* Seletor rápido de semana e dia para a linha do tempo */}
          <div className="flex flex-wrap items-center gap-1.5 no-print">
            {[0, 1, 2, 3].map((w) => (
              <button
                key={`tl-w-${w}`}
                type="button"
                onClick={() => setSelectedTimeline((prev) => ({ ...prev, weekIndex: w }))}
                className={`px-2 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                  selectedTimeline.weekIndex === w
                    ? 'bg-slate-800 text-white border-slate-800'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                S{w + 1}
              </button>
            ))}
            <span className="text-slate-300 mx-0.5">|</span>
            {DAY_NAMES_SHORT.map((dLabel, dIdx) => (
              <button
                key={`tl-d-${dIdx}`}
                type="button"
                onClick={() => setSelectedTimeline((prev) => ({ ...prev, dayIndex: dIdx }))}
                className={`px-2 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                  selectedTimeline.dayIndex === dIdx
                    ? 'bg-emerald-600 text-white border-emerald-600'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {dLabel}
              </button>
            ))}
          </div>
        </div>

        {/* Barras visuais em blocos de 15 minutos */}
        <div className="overflow-x-auto">
          <div className="min-w-[760px] space-y-2">
            {/* Régua de horas */}
            <div className="flex items-center">
              <div className="w-32 shrink-0 text-[10px] font-bold text-slate-400 uppercase">Horário</div>
              <div className="flex-1 flex">
                {timelineSlots.map((slot, idx) => (
                  <div
                    key={`tick-${slot.minute}`}
                    className={`flex-1 text-[9px] font-bold text-center border-l ${
                      slot.minute % 60 === 0
                        ? 'border-slate-300 text-slate-600'
                        : 'border-slate-100 text-transparent'
                    } ${slot.isDeliveryWindow ? 'bg-sky-50/50' : ''}`}
                    title={slot.label}
                  >
                    {slot.minute % 60 === 0 || idx === 0 ? slot.label.slice(0, 2) + 'h' : '·'}
                  </div>
                ))}
              </div>
            </div>

            {/* Linhas por pessoa */}
            {(['nayane', 'edevaldo', 'clt'] as PersonId[]).map((pid) => (
              <div key={`tl-row-${pid}`} className="flex items-center">
                <div className="w-32 shrink-0 pr-2 flex items-center gap-1.5">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${PERSON_META[pid].dotColor}`} />
                  <span className="text-xs font-bold text-slate-700 truncate">{personLabel(pid)}</span>
                </div>
                <div className="flex-1 flex h-6 rounded-lg overflow-hidden border border-slate-200 bg-slate-50">
                  {timelineSlots.map((slot) => {
                    const st = slot[pid];
                    const isCltAloneBlock = pid === 'clt' && slot.cltAlone;
                    let cls = 'bg-slate-100/60';
                    if (isCltAloneBlock) cls = 'bg-red-600 animate-pulse';
                    else if (st === 'work') cls = PERSON_META[pid].barColor;
                    else if (st === 'break') cls = 'bg-amber-300';

                    return (
                      <div
                        key={`tl-${pid}-${slot.minute}`}
                        className={`flex-1 border-r border-white/30 ${cls}`}
                        title={`${personLabel(pid)} · ${slot.label}–${formatMinToHHMM(slot.minute + 15)}: ${
                          isCltAloneBlock
                            ? 'ERRO: CLT SOZINHA!'
                            : st === 'work'
                            ? 'Trabalhando'
                            : st === 'break'
                            ? 'Intervalo / Almoço'
                            : 'Fora do turno / Folga'
                        }`}
                      />
                    );
                  })}
                </div>
              </div>
            ))}

            {/* Linha de Cobertura Simultânea */}
            <div className="flex items-center pt-1 border-t border-slate-100">
              <div className="w-32 shrink-0 pr-2 text-xs font-extrabold text-slate-800">
                Cobertura (Ativos)
              </div>
              <div className="flex-1 flex h-7 rounded-lg overflow-hidden border border-slate-200">
                {timelineSlots.map((slot) => {
                  let bg = 'bg-slate-200 text-slate-700';
                  if (slot.storeUncovered || slot.cltAlone) bg = 'bg-red-600 text-white';
                  else if (slot.deliveryShortfall) bg = 'bg-amber-400 text-slate-900';
                  else if (slot.lunchException) bg = 'bg-amber-100 text-amber-800';
                  else if (slot.activeCount >= 3) bg = 'bg-emerald-600 text-white';
                  else if (slot.activeCount === 2) bg = 'bg-emerald-400 text-emerald-950';
                  else bg = 'bg-sky-200 text-sky-900';

                  return (
                    <div
                      key={`cov-${slot.minute}`}
                      className={`flex-1 flex items-center justify-center text-[9px] font-extrabold border-r border-white/30 ${bg}`}
                      title={`${slot.label}–${formatMinToHHMM(slot.minute + 15)} · ${slot.activeCount} pessoa(s) ativa(s)${
                        slot.cltAlone
                          ? ' · ERRO: CLT SOZINHA'
                          : slot.storeUncovered
                          ? ' · ERRO: LOJA DESCOBERTA'
                          : slot.lunchException
                          ? ' · Exceção almoço CLT (1 sócio)'
                          : slot.deliveryShortfall
                          ? ' · Aviso: entregas com apenas 1 pessoa'
                          : ''
                      }`}
                    >
                      {slot.activeCount}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Legenda */}
            <div className="flex flex-wrap items-center gap-4 pt-2 text-[11px] font-semibold text-slate-600">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-amber-300 border border-amber-400" /> Intervalo / Almoço
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-emerald-400" /> 2 pessoas (ideal entregas)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-emerald-600" /> 3 pessoas (pico)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-amber-100 border border-amber-300" /> Exceção almoço CLT (1 sócio)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-amber-400" /> Aviso: 1 pessoa na janela entregas
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-red-600" /> Crítico: CLT sozinha ou loja descoberta
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Auditoria em Tempo Real + Tabela de Descansos Contínuos */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 print-break-avoid">
        {/* Painel de Auditoria */}
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 md:p-5 flex flex-col">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h2 className="text-sm font-extrabold text-slate-900 flex items-center gap-2">
              {audit.errorCount === 0 ? (
                <ShieldCheck className="w-4 h-4 text-emerald-600" />
              ) : (
                <ShieldAlert className="w-4 h-4 text-red-600" />
              )}
              Auditoria em Tempo Real (15 min + CLT)
            </h2>
            <div className="flex items-center gap-1.5 text-[11px] font-bold">
              <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-700">
                {audit.errorCount} erro(s)
              </span>
              <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
                {audit.warningCount} aviso(s)
              </span>
            </div>
          </div>

          {audit.issues.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center p-6 rounded-xl bg-emerald-50/70 border border-emerald-200">
              <CheckCircle2 className="w-10 h-10 text-emerald-600 mb-2" />
              <p className="text-sm font-extrabold text-emerald-900">
                Escala 100% aprovada em todas as regras!
              </p>
              <p className="text-xs text-emerald-700 mt-1">
                Zero períodos com {cltDisplayName} sozinha, loja sempre coberta, teto {state.regime} respeitado,
                domingos 15/15 (Art. 386 CLT), máx. {audit.maxConsecutiveClt} dias seguidos e todos os descansos
                11h/35h/59h cumpridos.
              </p>
            </div>
          ) : (
            <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
              {audit.issues.map((issue) => (
                <div
                  key={issue.id}
                  onClick={() => {
                    if (issue.weekIndex !== undefined && issue.dayIndex !== undefined) {
                      focusDayTimeline(issue.weekIndex, issue.dayIndex);
                    }
                  }}
                  className={`p-2.5 rounded-xl border text-xs transition ${
                    issue.weekIndex !== undefined && issue.dayIndex !== undefined ? 'cursor-pointer hover:brightness-95' : ''
                  } ${
                    issue.severity === 'error'
                      ? 'bg-red-50 border-red-200 text-red-900'
                      : 'bg-amber-50 border-amber-200 text-amber-900'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {issue.severity === 'error' ? (
                      <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                    ) : (
                      <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    )}
                    <div>
                      <p className="font-bold leading-snug">{issue.message}</p>
                      {issue.detail && <p className="text-[11px] opacity-80 mt-0.5">{issue.detail}</p>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Tabela de Descansos Contínuos da CLT */}
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 md:p-5 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div>
              <h2 className="text-sm font-extrabold text-slate-900">
                Tabela de Descansos Contínuos — {cltDisplayName}
              </h2>
              <p className="text-[11px] text-slate-500">
                Mínimos CLT: 11h interjornada · 35h folga simples · 59h folga dupla (ciclo 28 dias)
              </p>
            </div>
            <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg text-[10px] font-bold no-print">
              <button
                type="button"
                onClick={() => setRestFilter('offs')}
                className={`px-2 py-1 rounded-md cursor-pointer ${
                  restFilter === 'offs' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                Folgas (35h/59h)
              </button>
              <button
                type="button"
                onClick={() => setRestFilter('all')}
                className={`px-2 py-1 rounded-md cursor-pointer ${
                  restFilter === 'all' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                Todos ({audit.restRows.length})
              </button>
              <button
                type="button"
                onClick={() => setRestFilter('errors')}
                className={`px-2 py-1 rounded-md cursor-pointer ${
                  restFilter === 'errors' ? 'bg-white text-red-700 shadow-sm' : 'text-slate-600'
                }`}
              >
                Erros
              </button>
            </div>
          </div>

          <div className="overflow-x-auto max-h-80 overflow-y-auto border border-slate-100 rounded-xl">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 bg-slate-100 border-b border-slate-200">
                <tr>
                  <th className="py-2 px-2.5 font-extrabold text-slate-600 whitespace-nowrap">Transição</th>
                  <th className="py-2 px-2.5 font-extrabold text-slate-600 whitespace-nowrap">Tipo</th>
                  <th className="py-2 px-2.5 font-extrabold text-slate-600 whitespace-nowrap text-right">Real</th>
                  <th className="py-2 px-2.5 font-extrabold text-slate-600 whitespace-nowrap text-right">Mín.</th>
                  <th className="py-2 px-2.5 font-extrabold text-slate-600 whitespace-nowrap text-center">Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredRestRows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-slate-400 font-semibold">
                      Nenhum registro encontrado para este filtro.
                    </td>
                  </tr>
                ) : (
                  filteredRestRows.map((row) => (
                    <tr
                      key={row.id}
                      className={`border-b border-slate-100 ${!row.compliant ? 'bg-red-50/70' : 'hover:bg-slate-50'}`}
                    >
                      <td className="py-1.5 px-2.5 whitespace-nowrap font-semibold text-slate-700">
                        S{row.fromWeek + 1} {DAY_NAMES_SHORT[row.fromDay]} ({row.fromEnd}) → S{row.toWeek + 1}{' '}
                        {DAY_NAMES_SHORT[row.toDay]} ({row.toStart})
                        {row.wrapsCycle && (
                          <span className="ml-1 text-[9px] px-1 py-0.5 rounded bg-slate-200 text-slate-600">
                            virada
                          </span>
                        )}
                      </td>
                      <td className="py-1.5 px-2.5 whitespace-nowrap text-slate-600">{row.typeLabel}</td>
                      <td className="py-1.5 px-2.5 whitespace-nowrap text-right font-extrabold text-slate-900">
                        {formatDuration(row.restMinutes)}
                      </td>
                      <td className="py-1.5 px-2.5 whitespace-nowrap text-right text-slate-500">
                        {formatDuration(row.requiredMinutes)}
                      </td>
                      <td className="py-1.5 px-2.5 whitespace-nowrap text-center">
                        {row.compliant ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                            OK
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-100 text-red-800">
                            Abaixo
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Modal de Edição Interativa de Célula */}
      {editing && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 no-print"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-edit-title"
          onClick={() => setEditing(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50">
              <div>
                <h3 id="modal-edit-title" className="text-base font-extrabold text-slate-900">
                  Editar Turno — {personLabel(editing.personId)}
                </h3>
                <p className="text-xs text-slate-500">
                  Semana {editing.weekIndex + 1} · {DAY_NAMES_FULL[editing.dayIndex]}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="p-1.5 rounded-lg hover:bg-slate-200 text-slate-500 cursor-pointer"
                aria-label="Fechar modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              {/* Toggle Trabalho vs FOLGA */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (draftCell.off) {
                      const quick = getQuickShifts(editing.personId, editing.dayIndex)[0];
                      setDraftCell(quick ? { ...quick.cell } : { off: false, start: '10:00', end: '20:00', breakMin: 120, breakStart: '12:00', breakEnd: '14:00' });
                    }
                  }}
                  className={`py-2.5 rounded-xl text-xs font-extrabold border transition cursor-pointer ${
                    !draftCell.off
                      ? 'bg-emerald-600 text-white border-emerald-700 shadow-sm'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  Escalado (Trabalho)
                </button>
                <button
                  type="button"
                  onClick={() => setDraftCell({ off: true })}
                  className={`py-2.5 rounded-xl text-xs font-extrabold border transition cursor-pointer ${
                    draftCell.off
                      ? 'bg-slate-800 text-white border-slate-900 shadow-sm'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  FOLGA
                </button>
              </div>

              {/* Turnos rápidos predefinidos */}
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                  Turnos Rápidos
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {getQuickShifts(editing.personId, editing.dayIndex).map((q) => (
                    <button
                      key={q.label}
                      type="button"
                      onClick={() => setDraftCell({ ...q.cell })}
                      className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-slate-100 hover:bg-emerald-50 hover:text-emerald-800 hover:border-emerald-300 border border-slate-200 text-slate-700 transition cursor-pointer"
                    >
                      {q.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Campos personalizados quando não é FOLGA */}
              {!draftCell.off && (
                <div className="space-y-3 pt-2 border-t border-slate-100">
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">Entrada</label>
                      <input
                        type="time"
                        value={draftCell.start || '10:00'}
                        onChange={(e) => setDraftCell((prev) => ({ ...prev, start: e.target.value }))}
                        className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs font-bold text-slate-900 focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">Saída</label>
                      <input
                        type="time"
                        value={draftCell.end || '20:00'}
                        onChange={(e) => setDraftCell((prev) => ({ ...prev, end: e.target.value }))}
                        className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs font-bold text-slate-900 focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">Intervalo (min)</label>
                      <input
                        type="number"
                        min={0}
                        max={240}
                        step={1}
                        value={draftCell.breakMin ?? 0}
                        onChange={(e) => updateDraftBreak({ breakMin: Math.max(0, Number(e.target.value) || 0) })}
                        className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs font-bold text-slate-900 focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                      />
                    </div>
                  </div>

                  {(draftCell.breakMin ?? 0) > 0 && (
                    <div className="grid grid-cols-2 gap-3 bg-amber-50/70 p-3 rounded-xl border border-amber-200/80">
                      <div>
                        <label className="block text-[11px] font-bold text-amber-900 mb-1">
                          Início da Janela de Intervalo
                        </label>
                        <input
                          type="time"
                          value={draftCell.breakStart || '12:00'}
                          onChange={(e) => updateDraftBreak({ breakStart: e.target.value })}
                          className="w-full rounded-xl border border-amber-300 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-900"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-amber-900 mb-1">
                          Fim da Janela de Intervalo
                        </label>
                        <input
                          type="time"
                          value={draftCell.breakEnd || '14:00'}
                          onChange={(e) => updateDraftBreak({ breakEnd: e.target.value })}
                          className="w-full rounded-xl border border-amber-300 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-900"
                        />
                      </div>
                    </div>
                  )}

                  <div className="flex items-center justify-between text-xs bg-slate-50 px-3 py-2 rounded-xl border border-slate-200">
                    <span className="font-semibold text-slate-600">Carga líquida deste dia:</span>
                    <span className="font-extrabold text-emerald-700">
                      {formatDuration(getShiftNetMinutes(draftCell))}
                    </span>
                  </div>
                </div>
              )}

              {/* Opção de ajuste automático dos sócios em Ter/Qua/Qui */}
              {editing.personId === 'clt' && editing.dayIndex >= 1 && editing.dayIndex <= 3 && (
                <label className="flex items-start gap-2 text-xs text-slate-700 bg-sky-50/70 border border-sky-200 rounded-xl p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoAdjustPartners}
                    onChange={(e) => setAutoAdjustPartners(e.target.checked)}
                    className="mt-0.5 rounded text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>
                    <strong>Ajustar sócios automaticamente neste dia</strong> (Nayane{' '}
                    {draftCell.off ? '09:00–20:00' : '11:00–20:00'} e Edevaldo{' '}
                    {draftCell.off ? '07:30–19:00' : '07:30–16:00'}).
                  </span>
                </label>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-100 bg-slate-50 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-200 transition cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleSaveCell}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm transition cursor-pointer"
              >
                Salvar Turno
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Confirmação para Restaurar Padrão (sem alert/confirm) */}
      {showResetModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 no-print"
          role="dialog"
          aria-modal="true"
          onClick={() => setShowResetModal(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-red-100 text-red-600 flex items-center justify-center shrink-0">
                <RotateCcw className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-extrabold text-slate-900">Restaurar escala padrão?</h3>
                <p className="text-xs text-slate-600 mt-1">
                  Todas as edições manuais das 4 semanas e o nome salvo da funcionária serão redefinidos para o preset
                  inicial <strong>Padrão 10h–20h (Dom 15/15 + 1 Sáb)</strong>.
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowResetModal(false)}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-100 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmReset}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-red-600 hover:bg-red-700 text-white cursor-pointer"
              >
                Sim, Restaurar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
