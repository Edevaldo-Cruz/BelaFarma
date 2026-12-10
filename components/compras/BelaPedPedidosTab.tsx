import React, { useEffect, useState, useCallback } from 'react';
import { ClipboardList, RefreshCw, AlertTriangle, TrendingDown, Sparkles, CheckCircle2, Ban, ExternalLink } from 'lucide-react';
import BelaPedEconomiaModal from './BelaPedEconomiaModal';
import BelaPedConfirmacaoModal from './BelaPedConfirmacaoModal';
import BelaPedBuscaProdutosPedidos from './BelaPedBuscaProdutosPedidos';
import { useToast } from '../ToastContext';

interface Pedido {
  id: string;
  distribuidora: string;
  status: string;
  total: number;
  qtd_itens: number;
  qtd_unidades: number;
  prazo_previsto: string | null;
  nf: string | null;
  numero_pedido_portal?: string | null;
  comprovante_url?: string | null;
  observacoes?: string | null;
  prazo_escolhido?: string | null;
  created_at: string;
  updated_at?: string;
}

const STATUS_LABEL: Record<string, string> = {
  RASCUNHO: 'Rascunho',
  CARRINHO_GERADO: 'Carrinho gerado',
  EM_ANDAMENTO: 'Em andamento',
  AGUARDANDO_CONFIRMACAO_MANUAL: 'Aguardando confirmação manual',
  FINALIZADO_PELO_ROBO: 'Finalizado pelo robô',
  FINALIZADO_PELO_USUARIO: 'Finalizado por você',
  ERRO_COMPRA: 'Erro na compra',
  FATURADO: 'Faturado',
  RECEBIDO: 'Recebido',
  CANCELADO: 'Cancelado'
};

const STATUS_COR: Record<string, string> = {
  CARRINHO_GERADO: 'bg-amber-900/40 text-amber-300 border-amber-700',
  EM_ANDAMENTO: 'bg-amber-900/40 text-amber-300 border-amber-700',
  AGUARDANDO_CONFIRMACAO_MANUAL: 'bg-rose-900/40 text-rose-300 border-rose-700',
  FINALIZADO_PELO_ROBO: 'bg-emerald-900/40 text-emerald-300 border-emerald-700',
  FINALIZADO_PELO_USUARIO: 'bg-blue-900/40 text-blue-300 border-blue-700',
  ERRO_COMPRA: 'bg-rose-950/60 text-rose-300 border-rose-800',
  FATURADO: 'bg-cyan-900/40 text-cyan-300 border-cyan-700',
  RECEBIDO: 'bg-emerald-900/40 text-emerald-300 border-emerald-700',
  CANCELADO: 'bg-slate-800 text-slate-400 border-slate-700',
  RASCUNHO: 'bg-slate-800 text-slate-300 border-slate-700'
};

// Issue #12: EM_ANDAMENTO travado = em execução há mais de 15 min sem
// confirmação do robô; pode ser resolvido manualmente pelo operador.
const MINUTOS_TRAVADO = 15;

const isEmAndamentoTravado = (p: Pedido): boolean => {
  if (p.status !== 'EM_ANDAMENTO' || !p.created_at) return false;
  const criado = new Date(p.created_at.replace(' ', 'T') + 'Z').getTime();
  if (Number.isNaN(criado)) return false;
  return Date.now() - criado > MINUTOS_TRAVADO * 60 * 1000;
};

const precisaResolucaoManual = (p: Pedido): boolean =>
  p.status === 'AGUARDANDO_CONFIRMACAO_MANUAL' || isEmAndamentoTravado(p);

const brl = (v: number) => 'R$ ' + (v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 });

interface PedidosTabProps {
  initialBuscaProduto?: string;
}

const PedidosTab: React.FC<PedidosTabProps> = ({ initialBuscaProduto = '' }) => {
  const { addToast } = useToast();
  const [pedidos, setPedidos] = useState<Pedido[]>([]);
  const [totais, setTotais] = useState<Record<string, number>>({});
  const [alertas, setAlertas] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  // Issue #31 (Fase 5): guias por distribuidora — "Todas" + cada portal
  // cadastrado, com badge de pedidos em aberto e últimas NFs do Digifarma.
  const [portais, setPortais] = useState<{ nome: string; is_ativo?: number }[]>([]);
  const [guiaDistribuidora, setGuiaDistribuidora] = useState('TODAS');
  const [nfsDistribuidora, setNfsDistribuidora] = useState<any[]>([]);
  const [carregandoNfs, setCarregandoNfs] = useState(false);
  const [economiaModalOpen, setEconomiaModalOpen] = useState(false);
  const [salvandoConferencia, setSalvandoConferencia] = useState(false);
  const [mudandoStatus, setMudandoStatus] = useState(false);
  const [statusPendente, setStatusPendente] = useState<{ pedido: Pedido; status: string } | null>(null);
  const [nfPendente, setNfPendente] = useState('');

  const carregar = useCallback(async () => {
    setLoading(true);
    try {
      const [rp, ra, rpo] = await Promise.all([fetch('/api/belaped/pedidos'), fetch('/api/belaped/alertas'), fetch('/api/belaped/portais')]);
      if (rp.ok) {
        const d = await rp.json();
        setPedidos(d.pedidos || []);
        setTotais(d.totais_por_distribuidora || {});
      }
      if (ra.ok) setAlertas((await ra.json()).alertas || []);
      if (rpo.ok) {
        const d = await rpo.json();
        setPortais((d.portais || []).filter((p: any) => p && p.nome));
      }
    } catch (e: any) {
      addToast('Erro ao carregar pedidos: ' + e.message, 'error');
    } finally {
      setLoading(false);
    }
  }, [addToast]);

  useEffect(() => { carregar(); }, [carregar]);

  // Últimas NFs do Digifarma da distribuidora selecionada no guia.
  useEffect(() => {
    if (guiaDistribuidora === 'TODAS') { setNfsDistribuidora([]); return; }
    let cancelado = false;
    setCarregandoNfs(true);
    fetch(`/api/erp/invoices?limit=5&search=${encodeURIComponent(guiaDistribuidora)}`)
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (!cancelado) setNfsDistribuidora(d?.data || []); })
      .catch(() => { if (!cancelado) setNfsDistribuidora([]); })
      .finally(() => { if (!cancelado) setCarregandoNfs(false); });
    return () => { cancelado = true; };
  }, [guiaDistribuidora]);

  // Conferência de recebimento (quantidade faturada / preço cobrado vs. pedido)
  const [confId, setConfId] = useState<string | null>(null);
  const [confItens, setConfItens] = useState<any[]>([]);
  const [confResultado, setConfResultado] = useState<any>(null);

  const abrirConferencia = async (id: string) => {
    if (confId === id) { setConfId(null); return; }
    const r = await fetch(`/api/belaped/pedidos/${id}`);
    if (!r.ok) { addToast('Falha ao abrir pedido.', 'error'); return; }
    const d = await r.json();
    setConfItens((d.itens || []).map((i: any) => ({
      ...i,
      qtd_faturada: i.qtd_faturada ?? i.qtd_pedida,
      preco_cobrado: i.preco_cobrado ?? i.preco_cotado
    })));
    setConfResultado(null);
    setConfId(id);
  };

  const salvarConferencia = async () => {
    if (!confId || salvandoConferencia) return;
    setSalvandoConferencia(true);
    try {
      const r = await fetch(`/api/belaped/pedidos/${confId}/conferencia`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          itens: confItens.map(i => ({ ean: i.ean, qtd_faturada: Number(i.qtd_faturada), preco_cobrado: Number(i.preco_cobrado) }))
        })
      });
      if (r.ok) {
        setConfResultado(await r.json());
        addToast('Conferência salva.', 'success');
      } else {
        addToast('Falha ao salvar conferência.', 'error');
      }
    } catch {
      addToast('Falha ao salvar conferência.', 'error');
    } finally {
      setSalvandoConferencia(false);
    }
  };

  const executarMudancaStatus = async (id: string, status: string, nf?: string) => {
    if (mudandoStatus) return;
    setMudandoStatus(true);
    try {
      const r = await fetch(`/api/belaped/pedidos/${id}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, nf })
      });
      if (r.ok) { addToast('Status atualizado.', 'success'); carregar(); }
      else addToast('Falha ao atualizar status.', 'error');
    } catch {
      addToast('Falha ao atualizar status.', 'error');
    } finally {
      setMudandoStatus(false);
    }
  };

  // CANCELADO, FATURADO e RECEBIDO passam pela modal de confirmação; os demais seguem direto.
  const mudarStatus = (pedido: Pedido, status: string) => {
    if (status === 'CANCELADO' || status === 'FATURADO' || status === 'RECEBIDO') {
      setNfPendente('');
      setStatusPendente({ pedido, status });
      return;
    }
    executarMudancaStatus(pedido.id, status);
  };

  const confirmarMudancaStatus = async () => {
    if (!statusPendente) return;
    await executarMudancaStatus(
      statusPendente.pedido.id,
      statusPendente.status,
      statusPendente.status === 'FATURADO' || statusPendente.status === 'RECEBIDO'
        ? (nfPendente.trim() || undefined)
        : undefined
    );
    setStatusPendente(null);
  };

  // ── Issue #12: resolução manual (confirmar nº real / cancelar) ──────────
  const [confirmarManual, setConfirmarManual] = useState<Pedido | null>(null);
  const [numeroPortal, setNumeroPortal] = useState('');
  const [cancelarManual, setCancelarManual] = useState<Pedido | null>(null);
  const [motivoCancelamento, setMotivoCancelamento] = useState('');
  const [resolvendo, setResolvendo] = useState(false);

  const abrirConfirmacaoManual = (pedido: Pedido) => {
    setNumeroPortal(pedido.numero_pedido_portal || '');
    setConfirmarManual(pedido);
  };

  const abrirCancelamentoManual = (pedido: Pedido) => {
    setMotivoCancelamento('');
    setCancelarManual(pedido);
  };

  const lerErroResposta = async (r: Response): Promise<string> => {
    try {
      const d = await r.json();
      return d.error || 'Falha na operação.';
    } catch {
      return 'Falha na operação.';
    }
  };

  const executarConfirmacaoManual = async () => {
    if (!confirmarManual || resolvendo) return;
    const numero = numeroPortal.trim();
    if (!numero) { addToast('Informe o número real do pedido no portal.', 'error'); return; }
    setResolvendo(true);
    try {
      const r = await fetch(`/api/belaped/pedidos/${confirmarManual.id}/confirmar-manual`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numeroPedido: numero })
      });
      if (r.ok) {
        addToast(`Pedido confirmado manualmente com o nº ${numero} e lançado na guia Pedidos.`, 'success');
        setConfirmarManual(null);
        setNumeroPortal('');
        carregar();
      } else {
        addToast('Falha ao confirmar pedido: ' + (await lerErroResposta(r)), 'error');
      }
    } catch {
      addToast('Falha ao confirmar pedido.', 'error');
    } finally {
      setResolvendo(false);
    }
  };

  const executarCancelamentoManual = async () => {
    if (!cancelarManual || resolvendo) return;
    const motivo = motivoCancelamento.trim();
    if (motivo.length < 3) { addToast('Informe o motivo do cancelamento.', 'error'); return; }
    setResolvendo(true);
    try {
      const r = await fetch(`/api/belaped/pedidos/${cancelarManual.id}/cancelar-manual`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ motivo })
      });
      if (r.ok) {
        addToast('Pedido cancelado. Nenhum valor foi lançado.', 'success');
        setCancelarManual(null);
        setMotivoCancelamento('');
        carregar();
      } else {
        addToast('Falha ao cancelar pedido: ' + (await lerErroResposta(r)), 'error');
      }
    } catch {
      addToast('Falha ao cancelar pedido.', 'error');
    } finally {
      setResolvendo(false);
    }
  };

  const pendentesResolucao = pedidos.filter(precisaResolucaoManual).length;

  // Issue #31 (Fase 5): guia por distribuidora. "Em aberto" = status que
  // ainda não chegou a um estado final (FATURADO, RECEBIDO ou CANCELADO).
  const STATUS_FINAIS_GUIA = ['FATURADO', 'RECEBIDO', 'CANCELADO'];
  const pedidoEmAbertoGuia = (status: string) => !STATUS_FINAIS_GUIA.includes(String(status || '').toUpperCase());
  const abertosPorDistribuidora: Record<string, number> = {};
  for (const p of pedidos) {
    if (pedidoEmAbertoGuia(p.status)) abertosPorDistribuidora[p.distribuidora] = (abertosPorDistribuidora[p.distribuidora] || 0) + 1;
  }
  const distribuidorasGuia = portais.length > 0
    ? portais.map(p => p.nome)
    : [...new Set(pedidos.map(p => p.distribuidora))].sort();
  const pedidosFiltrados = guiaDistribuidora === 'TODAS'
    ? pedidos
    : pedidos.filter(p => p.distribuidora === guiaDistribuidora);

  return (
    <div className="space-y-4">
      <BelaPedBuscaProdutosPedidos
        initialQuery={initialBuscaProduto}
        onAbrirPedido={(pedidoId) => abrirConferencia(pedidoId)}
      />

      <div className="bg-amber-950/30 border border-amber-800/60 rounded-xl p-3 text-xs text-amber-200">
        🔒 O BelaPed <b>nunca finaliza compras sozinho</b>. Ele só monta o carrinho; você confere e finaliza no portal da distribuidora e depois marca aqui como "Finalizado por você".
      </div>

      {pendentesResolucao > 0 && (
        <div className="flex items-start gap-2 p-3 rounded-xl border text-sm bg-rose-950/40 border-rose-800 text-rose-200">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            <b>{pendentesResolucao} {pendentesResolucao === 1 ? 'pedido' : 'pedidos'} aguardando confirmação manual</b> — o robô não confirmou a compra no portal.
            Confira o pedido no portal da distribuidora e use <b>Confirmar Manualmente</b> (com o nº real do pedido) ou <b>Cancelar Pedido</b>. Nenhum valor foi lançado até a confirmação.
          </span>
        </div>
      )}

      {alertas.length > 0 && (
        <div className="space-y-2">
          {alertas.map((a, i) => (
            <div key={i} className={`flex items-start gap-2 p-3 rounded-xl border text-sm ${a.nivel === 'danger' ? 'bg-rose-950/40 border-rose-800 text-rose-200' : 'bg-amber-950/40 border-amber-800 text-amber-200'}`}>
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{a.mensagem}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {Object.entries(totais).map(([dist, tot]) => (
          <div key={dist} className="px-3 py-2 rounded-xl bg-[#0e1626] border border-slate-800">
            <span className="text-[11px] font-black uppercase text-emerald-300 block">{dist}</span>
            <span className="text-sm font-black text-white">{brl(Number(tot))}</span>
          </div>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <button
            onClick={() => setEconomiaModalOpen(true)}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-950/60 hover:bg-emerald-900 border border-emerald-700 text-emerald-300 text-xs font-black cursor-pointer shadow-sm transition-all"
          >
            <TrendingDown className="w-4 h-4 text-emerald-400" />
            <span>Painel de Economia</span>
          </button>
          <button onClick={carregar} disabled={loading} className="flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-300 text-xs font-bold cursor-pointer">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Atualizar
          </button>
        </div>
      </div>

      {/* Issue #31 (Fase 5): guias por distribuidora — Todas + cada portal, com
          badge de pedidos em aberto. A tabela abaixo é filtrada pelo guia. */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          onClick={() => setGuiaDistribuidora('TODAS')}
          className={`px-3 py-1.5 rounded-xl text-xs font-black cursor-pointer border transition-all ${guiaDistribuidora === 'TODAS' ? 'bg-cyan-600 text-white border-cyan-400' : 'bg-[#0e1626] text-slate-300 border-slate-800 hover:border-slate-600'}`}
          title="Mostrar pedidos de todas as distribuidoras"
        >
          Todas
          <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-black/30 text-[10px]">{Object.values(abertosPorDistribuidora).reduce((a, b) => a + b, 0)} em aberto</span>
        </button>
        {distribuidorasGuia.map((dist) => {
          const abertos = abertosPorDistribuidora[dist] || 0;
          const ativo = guiaDistribuidora === dist;
          return (
            <button
              key={dist}
              onClick={() => setGuiaDistribuidora(ativo ? 'TODAS' : dist)}
              className={`px-3 py-1.5 rounded-xl text-xs font-black cursor-pointer border transition-all ${ativo ? 'bg-cyan-600 text-white border-cyan-400' : 'bg-[#0e1626] text-slate-300 border-slate-800 hover:border-slate-600'}`}
              title={`Guia ${dist}: pedidos recentes e últimas NFs do Digifarma`}
            >
              {dist}
              {abertos > 0 && (
                <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-amber-500/90 text-[10px] text-amber-950">{abertos} em aberto</span>
              )}
            </button>
          );
        })}
      </div>

      {/* Últimas NFs do Digifarma da distribuidora selecionada no guia */}
      {guiaDistribuidora !== 'TODAS' && (
        <div className="bg-[#0e1626] rounded-2xl border border-slate-800 p-3">
          <div className="text-[11px] font-black uppercase tracking-wider text-slate-400 mb-2">
            Últimas NFs do Digifarma — {guiaDistribuidora}
          </div>
          {carregandoNfs ? (
            <p className="text-xs text-slate-500">Carregando notas…</p>
          ) : nfsDistribuidora.length === 0 ? (
            <p className="text-xs text-slate-500">Nenhuma NF de entrada encontrada para esta distribuidora.</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-[11px] uppercase text-slate-400 border-b border-slate-800">
                  <th className="px-2 py-1 text-left whitespace-nowrap">NF</th>
                  <th className="px-2 py-1 text-left whitespace-nowrap">Fornecedor</th>
                  <th className="px-2 py-1 text-left whitespace-nowrap">Emissão</th>
                  <th className="px-2 py-1 text-right whitespace-nowrap">Total</th>
                </tr>
              </thead>
              <tbody>
                {nfsDistribuidora.map((nf: any) => (
                  <tr key={nf.id || nf.invoice_number} className="border-b border-slate-800/60">
                    <td className="px-2 py-1 whitespace-nowrap font-bold text-white">{nf.invoice_number || '—'}</td>
                    <td className="px-2 py-1 text-slate-300">{nf.supplier_name || '—'}</td>
                    <td className="px-2 py-1 whitespace-nowrap text-slate-400">{nf.issue_date ? new Date(nf.issue_date + 'T00:00:00').toLocaleDateString('pt-BR') : '—'}</td>
                    <td className="px-2 py-1 text-right font-bold text-white whitespace-nowrap">{brl(Number(nf.total_value || 0))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="bg-[#0e1626] rounded-2xl border border-slate-800 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] uppercase text-slate-400 border-b border-slate-800">
              <th className="px-3 py-2 text-left whitespace-nowrap">Data</th>
              <th className="px-3 py-2 text-left whitespace-nowrap">Distribuidora</th>
              <th className="px-3 py-2 text-right whitespace-nowrap">Itens</th>
              <th className="px-3 py-2 text-right whitespace-nowrap">Unid.</th>
              <th className="px-3 py-2 text-right whitespace-nowrap">Total</th>
              <th className="px-3 py-2 text-left whitespace-nowrap">Prazo</th>
              <th className="px-3 py-2 text-left whitespace-nowrap">NF</th>
              <th className="px-3 py-2 text-left whitespace-nowrap">Status</th>
              <th className="px-3 py-2 text-left whitespace-nowrap">Ação</th>
            </tr>
          </thead>
          <tbody>
            {pedidosFiltrados.length === 0 && (
              <tr><td colSpan={9} className="px-3 py-8 text-center text-slate-500">
                <ClipboardList className="w-6 h-6 mx-auto mb-2" />{guiaDistribuidora === 'TODAS' ? 'Nenhum pedido registrado ainda.' : `Nenhum pedido de ${guiaDistribuidora} ainda.`}
              </td></tr>
            )}
            {pedidosFiltrados.map(p => (
              <React.Fragment key={p.id}>
              <tr className={`border-b border-slate-800/60 hover:bg-slate-900/40 ${precisaResolucaoManual(p) ? 'bg-amber-950/25' : ''}`}>
                <td className="px-3 py-2 whitespace-nowrap text-slate-300">{new Date(p.created_at + 'Z').toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</td>
                <td className="px-3 py-2 whitespace-nowrap font-bold text-white">{p.distribuidora}</td>
                <td className="px-3 py-2 text-right text-slate-300">{p.qtd_itens}</td>
                <td className="px-3 py-2 text-right text-slate-300">{p.qtd_unidades}</td>
                <td className="px-3 py-2 text-right font-black text-white whitespace-nowrap">{brl(p.total)}</td>
                <td className="px-3 py-2 whitespace-nowrap text-slate-400">{p.prazo_previsto || '—'}</td>
                <td className="px-3 py-2 whitespace-nowrap text-slate-400">{p.nf || '—'}</td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className={`px-2 py-0.5 rounded-full border text-[11px] font-bold ${STATUS_COR[p.status] || STATUS_COR.RASCUNHO}`}>{STATUS_LABEL[p.status] || p.status}</span>
                  {p.numero_pedido_portal && (
                    <span className="block text-[11px] text-slate-400 mt-0.5">Portal #{p.numero_pedido_portal}</span>
                  )}
                  {p.comprovante_url && (
                    <a
                      href={p.comprovante_url}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-0.5 inline-flex items-center gap-1 text-[11px] font-bold text-cyan-300 hover:text-cyan-200"
                      title="Ver comprovante/screenshot da compra no portal"
                    >
                      <ExternalLink className="w-3 h-3" /> Ver comprovante
                    </a>
                  )}
                </td>
                <td className="px-3 py-2">
                  {precisaResolucaoManual(p) ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => abrirConfirmacaoManual(p)}
                        disabled={resolvendo}
                        className="p-1.5 rounded-lg bg-emerald-950/60 hover:bg-emerald-900 border border-emerald-700 text-emerald-300 cursor-pointer disabled:opacity-50"
                        title="Confirmar manualmente — informar o nº real do pedido no portal"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => abrirCancelamentoManual(p)}
                        disabled={resolvendo}
                        className="p-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900 border border-rose-700 text-rose-300 cursor-pointer disabled:opacity-50"
                        title="Cancelar pedido — informar o motivo (nenhum valor é lançado)"
                      >
                        <Ban className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => abrirConferencia(p.id)}
                        className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 text-xs font-bold cursor-pointer whitespace-nowrap"
                        title="Conferir quantidades faturadas e preços cobrados"
                      >
                        {confId === p.id ? 'Fechar' : 'Conferir'}
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => abrirConferencia(p.id)}
                        className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 text-xs font-bold cursor-pointer whitespace-nowrap"
                        title="Conferir quantidades faturadas e preços cobrados"
                      >
                        {confId === p.id ? 'Fechar' : 'Conferir'}
                      </button>
                      <select
                        value=""
                        onChange={e => e.target.value && mudarStatus(p, e.target.value)}
                        className="bg-[#080d18] border border-slate-700 rounded-lg text-xs text-slate-200 px-2 py-1 cursor-pointer"
                      >
                        <option value="">Marcar como…</option>
                        {['FINALIZADO_PELO_USUARIO', 'FATURADO', 'RECEBIDO', 'CANCELADO'].map(s => (
                          <option key={s} value={s}>{STATUS_LABEL[s]}</option>
                        ))}
                      </select>
                    </div>
                  )}
                </td>
              </tr>
              {confId === p.id && (
                <tr className="bg-[#080d18]">
                  <td colSpan={9} className="px-4 py-3">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-slate-400 uppercase">
                          <th className="text-left px-2 py-1 whitespace-nowrap">Produto</th>
                          <th className="text-right px-2 py-1 whitespace-nowrap">Pedido</th>
                          <th className="text-right px-2 py-1 whitespace-nowrap">Faturado</th>
                          <th className="text-right px-2 py-1 whitespace-nowrap">Preço cotado</th>
                          <th className="text-right px-2 py-1 whitespace-nowrap">Preço cobrado</th>
                        </tr>
                      </thead>
                      <tbody>
                        {confItens.map((it, idx) => {
                          const corte = Number(it.qtd_faturada) < Number(it.qtd_pedida);
                          const caro = Number(it.preco_cobrado) > Number(it.preco_cotado) * 1.005;
                          return (
                            <tr key={it.id} className="border-t border-slate-800/60">
                              <td className="px-2 py-1 text-slate-200">{it.descricao || it.ean}</td>
                              <td className="px-2 py-1 text-right text-slate-300">{it.qtd_pedida}</td>
                              <td className="px-2 py-1 text-right">
                                <input type="number" min={0} value={it.qtd_faturada}
                                  onChange={e => setConfItens(prev => prev.map((x, i) => i === idx ? { ...x, qtd_faturada: e.target.value } : x))}
                                  className={`w-20 text-right bg-[#0e1626] border rounded px-1 py-0.5 ${corte ? 'border-amber-500 text-amber-300' : 'border-slate-700 text-white'}`} />
                              </td>
                              <td className="px-2 py-1 text-right text-slate-300">{brl(it.preco_cotado)}</td>
                              <td className="px-2 py-1 text-right">
                                <input type="number" step="0.01" min={0} value={it.preco_cobrado}
                                  onChange={e => setConfItens(prev => prev.map((x, i) => i === idx ? { ...x, preco_cobrado: e.target.value } : x))}
                                  className={`w-24 text-right bg-[#0e1626] border rounded px-1 py-0.5 ${caro ? 'border-rose-500 text-rose-300' : 'border-slate-700 text-white'}`} />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    <div className="flex items-center gap-3 mt-3">
                      <button onClick={salvarConferencia} disabled={salvandoConferencia} className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black cursor-pointer disabled:opacity-50">
                        {salvandoConferencia ? 'Salvando...' : 'Salvar conferência'}
                      </button>
                      {confResultado && (
                        <span className="text-xs text-slate-300">
                          Atendimento: <b className="text-white">{confResultado.taxa_atendimento_pct}%</b> •{' '}
                          {confResultado.divergencias.length === 0
                            ? <b className="text-emerald-400">sem divergências</b>
                            : <b className="text-amber-400">{confResultado.divergencias.length} divergência(s): {confResultado.divergencias.filter((d: any) => d.tipo === 'CORTE').length} corte(s), {confResultado.divergencias.filter((d: any) => d.tipo === 'PRECO_MAIOR').length} preço(s) acima do cotado</b>}
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {statusPendente && (
        <BelaPedConfirmacaoModal
          aberto={statusPendente !== null}
          variante={statusPendente.status === 'CANCELADO' ? 'cancelar-pedido' : 'lancar-pedido'}
          titulo={statusPendente.status === 'CANCELADO' ? 'Cancelar pedido' : `Marcar como ${STATUS_LABEL[statusPendente.status] || statusPendente.status}`}
          distribuidora={statusPendente.pedido.distribuidora}
          itens={[]}
          total={statusPendente.pedido.total}
          aviso={`Pedido com ${statusPendente.pedido.qtd_itens} ${statusPendente.pedido.qtd_itens === 1 ? 'item' : 'itens'} • Status atual: ${STATUS_LABEL[statusPendente.pedido.status] || statusPendente.pedido.status}. ${statusPendente.status === 'CANCELADO' ? 'O pedido será marcado como cancelado.' : 'Confirme para atualizar o status do pedido.'}`}
          textoConfirmar={statusPendente.status === 'CANCELADO' ? 'Confirmar cancelamento' : `Marcar como ${STATUS_LABEL[statusPendente.status] || statusPendente.status}`}
          enviando={mudandoStatus}
          onCancelar={() => setStatusPendente(null)}
          onConfirmar={confirmarMudancaStatus}
          campoNF={(statusPendente.status === 'FATURADO' || statusPendente.status === 'RECEBIDO') ? { valor: nfPendente, onChange: setNfPendente } : undefined}
        />
      )}

      {confirmarManual && (
        <BelaPedConfirmacaoModal
          aberto={confirmarManual !== null}
          variante="lancar-pedido"
          titulo="Confirmar pedido manualmente"
          distribuidora={confirmarManual.distribuidora}
          itens={[]}
          total={confirmarManual.total}
          aviso={`Pedido com ${confirmarManual.qtd_itens} ${confirmarManual.qtd_itens === 1 ? 'item' : 'itens'} • Status atual: ${STATUS_LABEL[confirmarManual.status] || confirmarManual.status}. Confira o pedido no portal da distribuidora e informe abaixo o número REAL do pedido — ele será lançado na guia Pedidos com esse número e não pode ser inventado.`}
          textoConfirmar="Confirmar com nº do portal"
          enviando={resolvendo}
          confirmarDesabilitado={numeroPortal.trim() === ''}
          onCancelar={() => setConfirmarManual(null)}
          onConfirmar={executarConfirmacaoManual}
          campoTexto={{ label: 'Número real do pedido no portal (obrigatório)', valor: numeroPortal, onChange: setNumeroPortal, placeholder: 'Ex.: 987654' }}
        />
      )}

      {cancelarManual && (
        <BelaPedConfirmacaoModal
          aberto={cancelarManual !== null}
          variante="cancelar-pedido"
          titulo="Cancelar pedido"
          distribuidora={cancelarManual.distribuidora}
          itens={[]}
          total={cancelarManual.total}
          aviso={`Pedido com ${cancelarManual.qtd_itens} ${cancelarManual.qtd_itens === 1 ? 'item' : 'itens'} • Status atual: ${STATUS_LABEL[cancelarManual.status] || cancelarManual.status}. O pedido será marcado como cancelado e nenhum valor será lançado na guia Pedidos. O motivo ficará registrado nas observações.`}
          textoConfirmar="Confirmar cancelamento"
          enviando={resolvendo}
          confirmarDesabilitado={motivoCancelamento.trim().length < 3}
          onCancelar={() => setCancelarManual(null)}
          onConfirmar={executarCancelamentoManual}
          campoTexto={{ label: 'Motivo do cancelamento (obrigatório)', valor: motivoCancelamento, onChange: setMotivoCancelamento, placeholder: 'Ex.: pedido duplicado no portal' }}
        />
      )}
    </div>
  );
};

export default PedidosTab;
