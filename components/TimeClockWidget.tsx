import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Loader2, X } from 'lucide-react';
import { User } from '../types';
import { useToast } from './ToastContext';

// Registro de Ponto do funcionário (Issue #66):
// - abre a modal automaticamente ao logar/abrir quando há batida pendente;
// - "Bater depois" fecha e mantém botão fixo no topo para reabrir;
// - atraso ou saldo negativo: alerta vermelho + "Estou ciente" obrigatório.

interface Batida { id: string; tipo: string; hora: string; origem: string }
interface MePayload {
  ativo: boolean;
  config: {
    entrada: string; saida_intervalo: string; retorno_intervalo: string;
    saida: string; dias_ativos: number[]; tolerancia_min: number;
  };
  hoje: {
    data: string; horaAtual: string; diaAtivo: boolean; abonado: boolean;
    batidas: Batida[]; proximaBatida: string | null; proximaBatidaLabel: string | null;
    pendente: boolean; atrasoDiaMin: number; atrasoAgoraMin: number;
    extraDiaMin: number; faltosaDiaMin: number; saldoDiaMin: number;
    trabalhadoMin: number; esperadoMin: number; status: string;
  };
  saldoAcumuladoMin: number;
  precisaCiencia: boolean;
  alerta: { tipo: string; atrasoMin: number; saldoAcumuladoMin: number } | null;
}

const LABELS: Record<string, string> = {
  entrada: 'Entrada',
  saida_intervalo: 'Saída p/ Intervalo',
  retorno_intervalo: 'Retorno do Intervalo',
  saida: 'Saída'
};
const BOTAO_LABELS: Record<string, string> = {
  entrada: 'Registrar Entrada',
  saida_intervalo: 'Saída p/ Intervalo',
  retorno_intervalo: 'Retorno do Intervalo',
  saida: 'Registrar Saída'
};

export function fmtMin(total: number): string {
  const v = Math.round(Number(total) || 0);
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  const abs = Math.abs(v);
  return `${sign}${Math.floor(abs / 60)}h${String(abs % 60).padStart(2, '0')}`;
}

function relogioBRT(): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).format(new Date());
}

export const TimeClockWidget: React.FC<{ user: User }> = ({ user }) => {
  const { addToast } = useToast();
  const [me, setMe] = useState<MePayload | null>(null);
  const [aberta, setAberta] = useState(false);
  const [ciente, setCiente] = useState(false);
  const [justificativa, setJustificativa] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [relogio, setRelogio] = useState(relogioBRT());
  // Não reabrir sozinha depois de "Bater depois" para a mesma batida.
  const dispensadaRef = useRef<string | null>(null);

  const carregar = useCallback(async () => {
    try {
      const res = await fetch('/api/time-clock/me');
      if (!res.ok) return;
      const json = await res.json();
      if (!json.success) return;
      setMe(json as MePayload);
      const chave = json.hoje?.pendente ? `${json.hoje.data}:${json.hoje.proximaBatida}` : null;
      if (chave && dispensadaRef.current !== chave) setAberta(true);
    } catch {
      // Silencioso: ponto não pode travar o uso do sistema.
    }
  }, []);

  useEffect(() => { carregar(); }, [carregar, user.id]);
  useEffect(() => {
    const t = setInterval(carregar, 60000);
    return () => clearInterval(t);
  }, [carregar]);
  useEffect(() => {
    if (!aberta) return;
    const t = setInterval(() => setRelogio(relogioBRT()), 1000);
    return () => clearInterval(t);
  }, [aberta]);

  if (!me || !me.ativo) return null;

  const { hoje, config } = me;
  const precisaCiencia = me.precisaCiencia;
  const podeBater = Boolean(hoje.pendente) && (!precisaCiencia || ciente) && !enviando;

  const baterDepois = () => {
    dispensadaRef.current = `${hoje.data}:${hoje.proximaBatida}`;
    setAberta(false);
  };

  const registrar = async () => {
    if (!hoje.proximaBatida) return;
    setEnviando(true);
    try {
      const res = await fetch('/api/time-clock/punch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tipo: hoje.proximaBatida,
          ciente: precisaCiencia ? ciente : undefined,
          justificativa: justificativa.trim() || undefined
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        addToast(json.error || 'Não foi possível registrar a batida.', 'error');
        if (json.requiresAcknowledgement) await carregar();
        return;
      }
      addToast(`${json.batida.label} registrada às ${String(json.batida.hora).slice(0, 5)}.`, 'success');
      setCiente(false);
      setJustificativa('');
      // Fecha a modal após o registro bem-sucedido e só volta a abrir sozinha
      // quando o usuário reabrir pelo botão fixo ou em nova abertura/login.
      const nextKey = json.hoje?.pendente
        ? `${json.hoje.data}:${json.hoje.proximaBatida}`
        : null;
      dispensadaRef.current = nextKey;
      setMe(json as MePayload);
      setAberta(false);
    } catch {
      addToast('Erro de conexão ao registrar a batida.', 'error');
    } finally {
      setEnviando(false);
    }
  };

  return (
    <>
      {/* Botão fixo no topo para reabrir a modal ("Bater depois") */}
      <button
        type="button"
        onClick={() => { setAberta(true); carregar(); }}
        title="Registro de ponto"
        className={`fixed bottom-4 right-4 z-40 flex items-center gap-1.5 px-3 py-2 rounded-full text-xs font-bold shadow-lg border transition-colors ${
          hoje.pendente
            ? 'bg-red-600 hover:bg-red-700 text-white border-red-700 animate-pulse'
            : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-600'
        }`}
      >
        <Clock className="w-4 h-4" />
        Ponto{hoje.pendente && hoje.proximaBatidaLabel ? `: ${hoje.proximaBatidaLabel}` : ''}
      </button>

      {aberta && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl border border-slate-200 dark:border-slate-700 overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3 bg-red-600 text-white">
              <div className="flex items-center gap-2 font-bold">
                <Clock className="w-5 h-5" /> Registro de Ponto
              </div>
              <button type="button" onClick={baterDepois} title="Fechar" className="p-1 rounded hover:bg-red-700">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="px-5 py-4 space-y-4">
              <div className="text-center">
                <div className="text-4xl font-black tabular-nums">{relogio}</div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  {user.name} · jornada {config.entrada}–{config.saida} ·
                  intervalo {config.saida_intervalo}–{config.retorno_intervalo}
                </div>
              </div>

              {!hoje.diaAtivo && (
                <p className="text-sm text-center text-slate-500">Hoje não é dia ativo da sua jornada.</p>
              )}
              {hoje.abonado && (
                <p className="text-sm text-center text-emerald-600 font-semibold">Dia abonado (atestado/falta justificada).</p>
              )}

              <div className="grid grid-cols-4 gap-2 text-center">
                {Object.keys(LABELS).map((tipo) => {
                  const b = hoje.batidas.find((x) => x.tipo === tipo);
                  const prevista = (config as unknown as Record<string, string>)[tipo];
                  return (
                    <div
                      key={tipo}
                      className={`rounded-lg border px-1 py-2 ${
                        b
                          ? 'border-emerald-300 bg-emerald-50 dark:bg-emerald-900/30 dark:border-emerald-700'
                          : tipo === hoje.proximaBatida
                            ? 'border-red-300 bg-red-50 dark:bg-red-900/30 dark:border-red-700'
                            : 'border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      <div className="text-[10px] font-bold uppercase whitespace-nowrap">{LABELS[tipo]}</div>
                      <div className="text-sm font-black tabular-nums">
                        {b ? String(b.hora).slice(0, 5) : '--:--'}
                      </div>
                      <div className="text-[10px] text-slate-400 tabular-nums">prev. {prevista}</div>
                    </div>
                  );
                })}
              </div>

              <div className="grid grid-cols-4 gap-2 text-center text-xs">
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 py-2">
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Atraso hoje</div>
                  <div className="font-black text-red-600">{fmtMin(-hoje.atrasoDiaMin)}</div>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 py-2">
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Extra hoje</div>
                  <div className="font-black text-emerald-600">{fmtMin(hoje.extraDiaMin)}</div>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 py-2">
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Faltosas</div>
                  <div className="font-black text-red-600">{fmtMin(-hoje.faltosaDiaMin)}</div>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 py-2">
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Banco total</div>
                  <div className={`font-black ${me.saldoAcumuladoMin < 0 ? 'text-red-600' : 'text-emerald-600'}`}>
                    {fmtMin(me.saldoAcumuladoMin)}
                  </div>
                </div>
              </div>

              {precisaCiencia && hoje.pendente && (
                <div className="rounded-xl border-2 border-red-600 bg-red-50 dark:bg-red-950/60 p-3 space-y-2">
                  <div className="flex items-start gap-2 text-red-700 dark:text-red-300 font-bold text-sm">
                    <AlertTriangle className="w-5 h-5 shrink-0" />
                    <span>
                      Atenção: {hoje.atrasoAgoraMin > 0
                        ? (hoje.proximaBatida === 'saida_intervalo' || hoje.proximaBatida === 'saida'
                            ? `você está registrando saída antecipada em ${fmtMin(hoje.atrasoAgoraMin).replace('+', '')}`
                            : `você está com ${fmtMin(hoje.atrasoAgoraMin).replace('+', '')} de atraso nesta batida`)
                        : 'seu banco de horas está negativo'}
                      {me.saldoAcumuladoMin < 0
                        ? ` e há ${fmtMin(me.saldoAcumuladoMin)} faltando no banco de horas.`
                        : '.'}
                    </span>
                  </div>
                  <textarea
                    value={justificativa}
                    onChange={(e) => setJustificativa(e.target.value)}
                    placeholder="Justificativa (opcional)"
                    rows={2}
                    className="w-full rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 px-2 py-1.5 text-sm"
                  />
                  <label className="flex items-center gap-2 font-bold text-red-700 dark:text-red-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={ciente}
                      onChange={(e) => setCiente(e.target.checked)}
                      className="w-5 h-5 accent-red-600"
                    />
                    Estou ciente
                  </label>
                </div>
              )}

              {hoje.pendente && hoje.proximaBatida ? (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={registrar}
                    disabled={!podeBater}
                    className="flex-1 flex items-center justify-center gap-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-black py-3"
                  >
                    {enviando ? <Loader2 className="w-5 h-5 animate-spin" /> : <CheckCircle2 className="w-5 h-5" />}
                    {BOTAO_LABELS[hoje.proximaBatida]}
                  </button>
                  <button
                    type="button"
                    onClick={baterDepois}
                    className="rounded-xl border border-slate-300 dark:border-slate-600 px-4 font-bold hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    Bater depois
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 text-emerald-600 font-bold py-1">
                  <CheckCircle2 className="w-5 h-5" />
                  {hoje.diaAtivo && !hoje.abonado ? 'Batidas de hoje completas. Obrigado!' : 'Nenhuma batida pendente hoje.'}
                </div>
              )}
              {precisaCiencia && hoje.pendente && !ciente && (
                <p className="text-center text-xs font-bold text-red-600">
                  Marque "Estou ciente" para liberar o registro.
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
