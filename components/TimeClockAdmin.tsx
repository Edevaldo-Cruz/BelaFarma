import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, CalendarCheck, Check, Clock, Loader2, Pencil, Plus,
  Save, ShieldCheck, Trash2, X
} from 'lucide-react';
import { User } from '../types';
import { useToast } from './ToastContext';
import { fmtMin } from './TimeClockWidget';

// Tela administrativa de Controle de Ponto (Issue #66) — somente ADM:
// ativar/desativar por usuário, configurar jornada/dias, espelho por
// período com saldo, ajuste manual com motivo + auditoria, abono e ciências.

interface Dia {
  data: string; diaAtivo: boolean; abonado: boolean; status: string;
  batidas: Record<string, string>; trabalhadoMin: number; esperadoMin: number;
  saldoDiaMin: number; atrasoMin: number; extraMin: number; faltosaMin: number;
  provisorio: boolean;
}
interface Funcionario {
  id: string; name: string; role: string; jobRole: string | null; ativo: boolean;
  saldoPeriodoMin: number; saldoAcumuladoMin: number; dias: Dia[];
}
interface Overview {
  config: {
    entrada: string; saida_intervalo: string; retorno_intervalo: string;
    saida: string; dias_ativos: number[]; tolerancia_min: number;
  };
  periodo: { inicio: string; fim: string };
  hoje: string;
  funcionarios: Funcionario[];
  ciencias: Array<{
    id: string; user_id: string; user_name: string | null; data: string;
    tipo_alerta: string; minutos: number; justificativa: string | null; created_at: string;
  }>;
  auditoria: Array<{
    id: string; user_id: string | null; acao: string; data_ref: string | null;
    valor_anterior: string | null; valor_novo: string | null; motivo: string | null;
    alterado_por: string | null; created_at: string;
  }>;
  abonos: Array<{
    id: string; user_id: string; user_name: string | null; data: string;
    motivo: string; created_by: string | null;
  }>;
}

const TIPOS = [
  { id: 'entrada', label: 'Entrada' },
  { id: 'saida_intervalo', label: 'Saída Intervalo' },
  { id: 'retorno_intervalo', label: 'Retorno Intervalo' },
  { id: 'saida', label: 'Saída' }
];
const DIAS_SEMANA = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const STATUS_LABEL: Record<string, string> = {
  completo: 'Completo', incompleto: 'Incompleto', falta: 'Falta',
  abonado: 'Abonado', inativo: 'Dia inativo', futuro: 'Futuro', ok: 'OK'
};

function hojeBRT(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}
function menosDias(data: string, dias: number): string {
  const d = new Date(`${data}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - dias);
  return d.toISOString().slice(0, 10);
}
function fmtData(data: string): string {
  const [y, m, d] = data.split('-');
  return `${d}/${m}/${y}`;
}
function diaSemana(data: string): string {
  return DIAS_SEMANA[new Date(`${data}T12:00:00Z`).getUTCDay()];
}

const thCls = 'px-2 py-1.5 text-left text-[11px] font-black uppercase whitespace-nowrap text-slate-500 dark:text-slate-400';
const tdCls = 'px-2 py-1 text-sm whitespace-nowrap';
const inputCls = 'rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1.5 text-sm';

export const TimeClockAdmin: React.FC<{ user: User }> = () => {
  const { addToast } = useToast();
  const [data, setData] = useState<Overview | null>(null);
  const [carregando, setCarregando] = useState(true);
  const [inicio, setInicio] = useState(() => menosDias(hojeBRT(), 29));
  const [fim, setFim] = useState(() => hojeBRT());
  const [funcSel, setFuncSel] = useState<string>('');
  const [cfgForm, setCfgForm] = useState<Overview['config'] | null>(null);
  const [salvandoCfg, setSalvandoCfg] = useState(false);
  // Modal de ajuste/abono/exclusão (motivo obrigatório)
  const [acao, setAcao] = useState<null | {
    kind: 'ajuste' | 'abono' | 'excluir-abono';
    userId: string; userName: string; data: string; tipo?: string;
    hora?: string; abonoId?: string; titulo: string;
  }>(null);
  const [acaoHora, setAcaoHora] = useState('08:00');
  const [acaoTipo, setAcaoTipo] = useState('entrada');
  const [acaoMotivo, setAcaoMotivo] = useState('');
  const [acaoEnviando, setAcaoEnviando] = useState(false);

  const carregar = useCallback(async () => {
    setCarregando(true);
    try {
      const res = await fetch(`/api/time-clock/admin/overview?inicio=${inicio}&fim=${fim}`);
      const json = await res.json();
      if (!res.ok || !json.success) {
        addToast(json.error || 'Erro ao carregar o controle de ponto.', 'error');
        return;
      }
      setData(json as Overview);
      setCfgForm(json.config);
      setFuncSel((prev) => {
        if (prev && json.funcionarios.some((f: Funcionario) => f.id === prev)) return prev;
        const ativo = json.funcionarios.find((f: Funcionario) => f.ativo);
        return ativo ? ativo.id : (json.funcionarios[0]?.id || '');
      });
    } catch {
      addToast('Erro de conexão ao carregar o controle de ponto.', 'error');
    } finally {
      setCarregando(false);
    }
  }, [inicio, fim, addToast]);

  useEffect(() => { carregar(); }, [carregar]);

  const funcionario = useMemo(
    () => data?.funcionarios.find((f) => f.id === funcSel) || null,
    [data, funcSel]
  );

  const toggleAtivo = async (f: Funcionario) => {
    try {
      const res = await fetch(`/api/time-clock/admin/users/${f.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ativo: !f.ativo })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        addToast(json.error || 'Erro ao atualizar.', 'error');
        return;
      }
      addToast(`Ponto de ${f.name} ${!f.ativo ? 'ativado' : 'desativado'}.`, 'success');
      carregar();
    } catch {
      addToast('Erro de conexão.', 'error');
    }
  };

  const salvarConfig = async () => {
    if (!cfgForm) return;
    setSalvandoCfg(true);
    try {
      const res = await fetch('/api/time-clock/admin/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cfgForm)
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        addToast(json.error || 'Erro ao salvar a configuração.', 'error');
        return;
      }
      addToast('Jornada de ponto salva.', 'success');
      carregar();
    } catch {
      addToast('Erro de conexão.', 'error');
    } finally {
      setSalvandoCfg(false);
    }
  };

  const abrirAjuste = (f: Funcionario, dia: Dia, tipo?: string) => {
    setAcao({
      kind: 'ajuste', userId: f.id, userName: f.name, data: dia.data,
      titulo: `Ajustar batida — ${f.name} · ${fmtData(dia.data)}`
    });
    setAcaoTipo(tipo || 'entrada');
    setAcaoHora(tipo && dia.batidas[tipo] ? String(dia.batidas[tipo]).slice(0, 5) : '08:00');
    setAcaoMotivo('');
  };

  const confirmarAcao = async () => {
    if (!acao) return;
    if (!acaoMotivo.trim()) {
      addToast('Motivo é obrigatório.', 'warning');
      return;
    }
    setAcaoEnviando(true);
    try {
      let res: Response;
      if (acao.kind === 'ajuste') {
        res = await fetch('/api/time-clock/admin/records', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: acao.userId, data: acao.data, tipo: acaoTipo,
            hora: acaoHora, motivo: acaoMotivo.trim()
          })
        });
      } else if (acao.kind === 'abono') {
        res = await fetch('/api/time-clock/admin/abonos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: acao.userId, data: acao.data, motivo: acaoMotivo.trim() })
        });
      } else {
        res = await fetch(`/api/time-clock/admin/abonos/${acao.abonoId}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ motivo: acaoMotivo.trim() })
        });
      }
      const json = await res.json();
      if (!res.ok || !json.success) {
        addToast(json.error || 'Erro ao salvar.', 'error');
        return;
      }
      addToast('Registrado com sucesso.', 'success');
      setAcao(null);
      carregar();
    } catch {
      addToast('Erro de conexão.', 'error');
    } finally {
      setAcaoEnviando(false);
    }
  };

  if (carregando && !data) {
    return (
      <div className="h-[50vh] flex items-center justify-center gap-3 text-slate-500">
        <Loader2 className="w-6 h-6 animate-spin" /> Carregando controle de ponto...
      </div>
    );
  }
  if (!data || !cfgForm) return null;

  const saldoCls = (v: number) => v < 0 ? 'text-red-600 font-black' : v > 0 ? 'text-emerald-600 font-black' : 'font-bold';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-black flex items-center gap-2">
          <Clock className="w-7 h-7 text-red-600" /> Controle de Ponto
        </h1>
        <span className="text-xs font-bold px-2 py-1 rounded-full bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300 flex items-center gap-1">
          <ShieldCheck className="w-3.5 h-3.5" /> Somente ADM
        </span>
        <div className="ml-auto flex items-end gap-2">
          <label className="text-xs font-bold text-slate-500">
            De
            <input type="date" value={inicio} onChange={(e) => setInicio(e.target.value)} className={`${inputCls} block mt-0.5`} />
          </label>
          <label className="text-xs font-bold text-slate-500">
            Até
            <input type="date" value={fim} onChange={(e) => setFim(e.target.value)} className={`${inputCls} block mt-0.5`} />
          </label>
        </div>
      </div>

      {/* Configuração da jornada */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4">
        <h2 className="font-black mb-3">Jornada padrão</h2>
        <div className="flex flex-wrap items-end gap-3">
          {TIPOS.map((t) => (
            <label key={t.id} className="text-xs font-bold text-slate-500">
              {t.label}
              <input
                type="time"
                value={(cfgForm as unknown as Record<string, string>)[t.id]}
                onChange={(e) => setCfgForm({ ...cfgForm, [t.id]: e.target.value })}
                className={`${inputCls} block mt-0.5`}
              />
            </label>
          ))}
          <label className="text-xs font-bold text-slate-500">
            Tolerância (min)
            <input
              type="number" min={0} max={120}
              value={cfgForm.tolerancia_min}
              onChange={(e) => setCfgForm({ ...cfgForm, tolerancia_min: Number(e.target.value) || 0 })}
              className={`${inputCls} block mt-0.5 w-24`}
            />
          </label>
          <div>
            <div className="text-xs font-bold text-slate-500 mb-1">Dias ativos</div>
            <div className="flex gap-1">
              {DIAS_SEMANA.map((label, idx) => {
                const ativo = cfgForm.dias_ativos.includes(idx);
                return (
                  <button
                    key={label} type="button" title={label}
                    onClick={() => setCfgForm({
                      ...cfgForm,
                      dias_ativos: ativo
                        ? cfgForm.dias_ativos.filter((d) => d !== idx)
                        : [...cfgForm.dias_ativos, idx].sort()
                    })}
                    className={`px-2 py-1.5 rounded-lg text-xs font-black border ${
                      ativo
                        ? 'bg-red-600 text-white border-red-600'
                        : 'border-slate-300 dark:border-slate-600 text-slate-500'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
          <button
            type="button" onClick={salvarConfig} disabled={salvandoCfg}
            className="flex items-center gap-1.5 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-black px-4 py-2"
          >
            {salvandoCfg ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            Salvar jornada
          </button>
        </div>
        <p className="text-xs text-slate-400 mt-2">
          Padrão inicial: 08:00–18:00 com intervalo 12:00–14:00 (8h trabalhadas), tolerância 0 min —
          qualquer minuto a mais ou a menos entra no banco de horas.
        </p>
      </section>

      {/* Funcionários */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 overflow-x-auto">
        <h2 className="font-black mb-2">Funcionários e banco de horas</h2>
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b border-slate-200 dark:border-slate-700">
              <th className={thCls}>Funcionário</th>
              <th className={thCls}>Perfil</th>
              <th className={thCls}>Ponto ativo</th>
              <th className={`${thCls} text-right`}>Saldo no período</th>
              <th className={`${thCls} text-right`}>Banco acumulado</th>
              <th className={thCls}>Espelho</th>
            </tr>
          </thead>
          <tbody>
            {data.funcionarios.map((f) => (
              <tr key={f.id} className={`border-b border-slate-100 dark:border-slate-800 ${f.id === funcSel ? 'bg-red-50 dark:bg-red-950/30' : ''}`}>
                <td className={`${tdCls} font-bold`}>{f.name}</td>
                <td className={tdCls}>{f.jobRole || f.role}</td>
                <td className={tdCls}>
                  <button
                    type="button"
                    onClick={() => toggleAtivo(f)}
                    title={f.ativo ? 'Desativar ponto' : 'Ativar ponto'}
                    className={`px-2.5 py-1 rounded-full text-xs font-black ${
                      f.ativo ? 'bg-emerald-600 text-white' : 'bg-slate-200 dark:bg-slate-700 text-slate-500'
                    }`}
                  >
                    {f.ativo ? 'Ativo' : 'Inativo'}
                  </button>
                </td>
                <td className={`${tdCls} text-right tabular-nums ${saldoCls(f.saldoPeriodoMin)}`}>{fmtMin(f.saldoPeriodoMin)}</td>
                <td className={`${tdCls} text-right tabular-nums ${saldoCls(f.saldoAcumuladoMin)}`}>{fmtMin(f.saldoAcumuladoMin)}</td>
                <td className={tdCls}>
                  <button
                    type="button" title="Ver espelho de batidas"
                    onClick={() => setFuncSel(f.id)}
                    className="p-1.5 rounded-lg border border-slate-300 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    <CalendarCheck className="w-4 h-4" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {/* Espelho do funcionário selecionado */}
      {funcionario && (
        <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 overflow-x-auto">
          <h2 className="font-black mb-2">
            Espelho de batidas — {funcionario.name}
            <span className="ml-2 text-sm font-bold text-slate-400">
              {fmtData(data.periodo.inicio)} a {fmtData(data.periodo.fim)} · saldo do período{' '}
              <span className={saldoCls(funcionario.saldoPeriodoMin)}>{fmtMin(funcionario.saldoPeriodoMin)}</span>
            </span>
          </h2>
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-700">
                <th className={thCls}>Data</th>
                {TIPOS.map((t) => <th key={t.id} className={thCls}>{t.label}</th>)}
                <th className={`${thCls} text-right`}>Trabalhado</th>
                <th className={`${thCls} text-right`}>Atraso</th>
                <th className={`${thCls} text-right`}>Extra</th>
                <th className={`${thCls} text-right`}>Faltosas</th>
                <th className={`${thCls} text-right`}>Saldo do dia</th>
                <th className={thCls}>Status</th>
                <th className={thCls}>Ações</th>
              </tr>
            </thead>
            <tbody>
              {[...funcionario.dias].reverse().map((dia) => (
                <tr key={dia.data} className="border-b border-slate-100 dark:border-slate-800">
                  <td className={`${tdCls} font-bold tabular-nums`}>{fmtData(dia.data)} {diaSemana(dia.data)}</td>
                  {TIPOS.map((t) => (
                    <td key={t.id} className={`${tdCls} tabular-nums`}>
                      {dia.batidas[t.id] ? String(dia.batidas[t.id]).slice(0, 5) : '--:--'}
                    </td>
                  ))}
                  <td className={`${tdCls} text-right tabular-nums`}>{fmtMin(dia.trabalhadoMin).replace('+', '')}</td>
                  <td className={`${tdCls} text-right tabular-nums ${dia.atrasoMin > 0 ? 'text-red-600 font-bold' : ''}`}>{fmtMin(-dia.atrasoMin)}</td>
                  <td className={`${tdCls} text-right tabular-nums ${dia.extraMin > 0 ? 'text-emerald-600 font-bold' : ''}`}>{fmtMin(dia.extraMin)}</td>
                  <td className={`${tdCls} text-right tabular-nums ${dia.faltosaMin > 0 ? 'text-red-600 font-bold' : ''}`}>{fmtMin(-dia.faltosaMin)}</td>
                  <td className={`${tdCls} text-right tabular-nums ${saldoCls(dia.saldoDiaMin)}`}>
                    {fmtMin(dia.saldoDiaMin)}{dia.provisorio ? ' *' : ''}
                  </td>
                  <td className={tdCls}>
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-black ${
                      dia.status === 'completo' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                      : dia.status === 'abonado' ? 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300'
                      : dia.status === 'falta' || dia.status === 'incompleto' ? 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
                      : 'bg-slate-100 text-slate-500 dark:bg-slate-800'
                    }`}>
                      {STATUS_LABEL[dia.status] || dia.status}
                    </span>
                  </td>
                  <td className={tdCls}>
                    <div className="flex gap-1">
                      <button
                        type="button" title="Ajustar/inserir batida (motivo obrigatório)"
                        onClick={() => abrirAjuste(funcionario, dia)}
                        className="p-1.5 rounded-lg border border-slate-300 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      {!dia.abonado ? (
                        <button
                          type="button" title="Abonar dia / atestado"
                          onClick={() => {
                            setAcao({
                              kind: 'abono', userId: funcionario.id, userName: funcionario.name,
                              data: dia.data, titulo: `Abonar dia — ${funcionario.name} · ${fmtData(dia.data)}`
                            });
                            setAcaoMotivo('');
                          }}
                          className="p-1.5 rounded-lg border border-slate-300 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      ) : (
                        <button
                          type="button" title="Remover abono"
                          onClick={() => {
                            const ab = data.abonos.find((a) => a.user_id === funcionario.id && a.data === dia.data);
                            if (!ab) return;
                            setAcao({
                              kind: 'excluir-abono', userId: funcionario.id, userName: funcionario.name,
                              data: dia.data, abonoId: ab.id,
                              titulo: `Remover abono — ${funcionario.name} · ${fmtData(dia.data)}`
                            });
                            setAcaoMotivo('');
                          }}
                          className="p-1.5 rounded-lg border border-slate-300 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-xs text-slate-400 mt-2">* Saldo provisório do dia atual (ainda faltam batidas).</p>
        </section>
      )}

      {/* Ciências "Estou ciente" */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 overflow-x-auto">
        <h2 className="font-black mb-2 flex items-center gap-2">
          <AlertTriangle className="w-5 h-5 text-red-600" /> Confirmações "Estou ciente"
        </h2>
        {data.ciencias.length === 0 ? (
          <p className="text-sm text-slate-400">Nenhuma ciência registrada no período.</p>
        ) : (
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-700">
                <th className={thCls}>Data/Hora</th>
                <th className={thCls}>Funcionário</th>
                <th className={thCls}>Alerta</th>
                <th className={`${thCls} text-right`}>Minutos em aberto</th>
                <th className={thCls}>Justificativa</th>
              </tr>
            </thead>
            <tbody>
              {data.ciencias.map((c) => (
                <tr key={c.id} className="border-b border-slate-100 dark:border-slate-800">
                  <td className={`${tdCls} tabular-nums`}>
                    {fmtData(c.data)} {new Date(c.created_at).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })}
                  </td>
                  <td className={`${tdCls} font-bold`}>{c.user_name || c.user_id}</td>
                  <td className={tdCls}>{c.tipo_alerta === 'atraso' ? 'Atraso na batida' : 'Saldo negativo'}</td>
                  <td className={`${tdCls} text-right tabular-nums text-red-600 font-bold`}>{fmtMin(-c.minutos)}</td>
                  <td className={`${tdCls} whitespace-normal`}>{c.justificativa || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* Auditoria */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 overflow-x-auto">
        <h2 className="font-black mb-2">Auditoria de ajustes</h2>
        {data.auditoria.length === 0 ? (
          <p className="text-sm text-slate-400">Nenhum ajuste registrado.</p>
        ) : (
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-700">
                <th className={thCls}>Quando</th>
                <th className={thCls}>Ação</th>
                <th className={thCls}>Data ref.</th>
                <th className={thCls}>Anterior</th>
                <th className={thCls}>Novo</th>
                <th className={thCls}>Motivo</th>
                <th className={thCls}>Quem alterou</th>
              </tr>
            </thead>
            <tbody>
              {data.auditoria.map((a) => (
                <tr key={a.id} className="border-b border-slate-100 dark:border-slate-800">
                  <td className={`${tdCls} tabular-nums`}>
                    {new Date(a.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}
                  </td>
                  <td className={`${tdCls} font-bold`}>{a.acao}</td>
                  <td className={`${tdCls} tabular-nums`}>{a.data_ref ? fmtData(a.data_ref) : '—'}</td>
                  <td className={tdCls}>{a.valor_anterior || '—'}</td>
                  <td className={tdCls}>{a.valor_novo || '—'}</td>
                  <td className={`${tdCls} whitespace-normal`}>{a.motivo || '—'}</td>
                  <td className={tdCls}>{a.alterado_por || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* Modal de ajuste/abono */}
      {acao && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl border border-slate-200 dark:border-slate-700 overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3 bg-red-600 text-white">
              <div className="font-bold">{acao.titulo}</div>
              <button type="button" onClick={() => setAcao(null)} title="Fechar" className="p-1 rounded hover:bg-red-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="px-5 py-4 space-y-3">
              {acao.kind === 'ajuste' && (
                <div className="flex gap-2">
                  <label className="text-xs font-bold text-slate-500 flex-1">
                    Batida
                    <select value={acaoTipo} onChange={(e) => setAcaoTipo(e.target.value)} className={`${inputCls} block mt-0.5 w-full`}>
                      {TIPOS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                    </select>
                  </label>
                  <label className="text-xs font-bold text-slate-500">
                    Hora
                    <input type="time" value={acaoHora} onChange={(e) => setAcaoHora(e.target.value)} className={`${inputCls} block mt-0.5`} />
                  </label>
                </div>
              )}
              <label className="text-xs font-bold text-slate-500 block">
                Motivo (obrigatório)
                <textarea
                  value={acaoMotivo}
                  onChange={(e) => setAcaoMotivo(e.target.value)}
                  rows={3}
                  placeholder={acao.kind === 'abono' ? 'Ex.: atestado médico, falta justificada...' : 'Ex.: esqueceu de bater, erro de registro...'}
                  className={`${inputCls} block mt-0.5 w-full`}
                />
              </label>
              <div className="flex gap-2">
                <button
                  type="button" onClick={confirmarAcao} disabled={acaoEnviando || !acaoMotivo.trim()}
                  className="flex-1 flex items-center justify-center gap-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-40 text-white font-black py-2.5"
                >
                  {acaoEnviando ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  Confirmar
                </button>
                <button
                  type="button" onClick={() => setAcao(null)}
                  className="rounded-xl border border-slate-300 dark:border-slate-600 px-4 font-bold hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Cancelar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
