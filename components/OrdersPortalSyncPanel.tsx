import React, { useEffect, useState } from 'react';
import { RefreshCw, CheckCircle2, AlertTriangle, ShieldAlert, Clock, WifiOff } from 'lucide-react';
import './OrdersPortalSyncPanel.css';

export interface PortalOrderSyncRow {
  portal_id: string;
  portal_nome: string;
  transporte: string;
  ultimo_inicio: string | null;
  ultimo_fim: string | null;
  status: 'nunca' | 'rodando' | 'ok' | '2fa' | 'offline' | 'erro' | string;
  pedidos_encontrados: number;
  pedidos_novos: number;
  pedidos_atualizados: number;
  faltas_baixadas: number;
  mensagem: string;
  origem: string;
}

export interface PortalOrdersSyncState {
  emAndamento: boolean;
  inicioExecucaoAtual: string | null;
  ultimaSincronizacao: string | null;
  resumo: {
    totalPortais: number;
    ok: number;
    atencao: number;
    novos: number;
    atualizados: number;
  };
  portais: PortalOrderSyncRow[];
}

interface OrdersPortalSyncPanelProps {
  statusData: PortalOrdersSyncState | null;
  carregandoStatus: boolean;
  onSyncAll: () => void;
  onSyncPortal: (portalId: string) => void;
}

function formatarHoraLocal(iso: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function renderStatusBadge(status: string) {
  switch (status) {
    case 'ok':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-emerald-100 text-emerald-800">
          <CheckCircle2 className="w-3 h-3" aria-hidden="true" /> OK
        </span>
      );
    case 'rodando':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-blue-100 text-blue-800">
          <RefreshCw className="w-3 h-3 animate-spin" aria-hidden="true" /> Sincronizando
        </span>
      );
    case '2fa':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-amber-100 text-amber-800">
          <ShieldAlert className="w-3 h-3" aria-hidden="true" /> 2FA / Login
        </span>
      );
    case 'offline':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-slate-200 text-slate-700">
          <WifiOff className="w-3 h-3" aria-hidden="true" /> Offline
        </span>
      );
    case 'erro':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-rose-100 text-rose-800">
          <AlertTriangle className="w-3 h-3" aria-hidden="true" /> Erro
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-slate-100 text-slate-600">
          <Clock className="w-3 h-3" aria-hidden="true" /> Aguardando
        </span>
      );
  }
}

export const OrdersPortalSyncPanel: React.FC<OrdersPortalSyncPanelProps> = ({
  statusData,
  carregandoStatus,
  onSyncAll,
  onSyncPortal
}) => {
  const portais = statusData?.portais || [];
  const resumo = statusData?.resumo || {
    totalPortais: 12,
    ok: 0,
    atencao: 0,
    novos: 0,
    atualizados: 0
  };
  const emAndamento = Boolean(statusData?.emAndamento);
  const temAtencao = resumo.atencao > 0;
  const [painelAberto, setPainelAberto] = useState(false);

  useEffect(() => {
    if (emAndamento || temAtencao) {
      setPainelAberto(true);
    }
  }, [emAndamento, temAtencao]);

  return (
    <details
      className="portal-sync-panel"
      open={painelAberto}
      onToggle={(e) => setPainelAberto(e.currentTarget.open)}
    >
      <summary className="portal-sync-summary">
        <span className="portal-sync-summary-title">
          Sincronização Automática dos 12 Portais • 21h30 (Seg–Sáb)
        </span>

        <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
          {emAndamento && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-800">
              <RefreshCw className="w-3 h-3 animate-spin" aria-hidden="true" />
              Sincronizando agora
            </span>
          )}
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
            {resumo.ok}/{resumo.totalPortais} OK
          </span>
          {(resumo.novos > 0 || resumo.atualizados > 0) && (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-200 text-slate-800">
              +{resumo.novos} novos / {resumo.atualizados} atualiz.
            </span>
          )}
          {temAtencao && (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800">
              <AlertTriangle className="w-3 h-3" aria-hidden="true" />
              {resumo.atencao} atenção (2FA/Erro)
            </span>
          )}
          <span className="text-[11px] text-slate-500 font-semibold">
            Última: {formatarHoraLocal(statusData?.ultimaSincronizacao || null)}
          </span>
        </div>
      </summary>

      <div className="p-4 border-t border-slate-200 space-y-3 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-slate-500 font-medium">
            Busca últimos 15 dias (Portal + Vendas), atualiza NF/itens/faltas e não gera boletos automáticos.
          </p>
          <button
            type="button"
            onClick={onSyncAll}
            disabled={emAndamento || carregandoStatus}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-bold transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${emAndamento ? 'animate-spin' : ''}`} aria-hidden="true" />
            {emAndamento ? 'Sincronizando...' : 'Sincronizar Todos (12)'}
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2.5">
          {portais.map((portal) => {
            const rodandoPortal = portal.status === 'rodando';
            const precisaAtencao = portal.status === '2fa' || portal.status === 'erro' || portal.status === 'offline';

            return (
              <div
                key={portal.portal_id}
                className={`p-3 rounded-xl border text-xs flex flex-col justify-between gap-2 ${
                  precisaAtencao
                    ? 'border-amber-200 bg-amber-50/40'
                    : 'border-slate-200 bg-slate-50/60'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-black text-slate-900 truncate">{portal.portal_nome}</div>
                    <div className="text-[11px] text-slate-500 font-medium">
                      {formatarHoraLocal(portal.ultimo_fim || portal.ultimo_inicio)}
                    </div>
                  </div>
                  {renderStatusBadge(portal.status)}
                </div>

                <p className="text-[11px] text-slate-600 font-medium line-clamp-2" title={portal.mensagem}>
                  {portal.mensagem || 'Aguardando sincronização'}
                </p>

                <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-200/70">
                  <span className="text-[10px] font-bold text-slate-500">
                    {portal.pedidos_encontrados > 0
                      ? `${portal.pedidos_encontrados} ped. (+${portal.pedidos_novos} / ${portal.pedidos_atualizados} at.)`
                      : '0 pedidos'}
                  </span>
                  <button
                    type="button"
                    onClick={() => onSyncPortal(portal.portal_id)}
                    disabled={rodandoPortal}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 text-[11px] font-bold disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${rodandoPortal ? 'animate-spin' : ''}`} aria-hidden="true" />
                    Sincronizar
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </details>
  );
};
