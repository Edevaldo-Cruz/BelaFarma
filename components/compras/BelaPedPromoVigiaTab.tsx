import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Flame,
  RefreshCw,
  ShoppingCart,
  CheckCircle2,
  AlertTriangle,
  Clock,
  ShieldCheck,
  X,
  TrendingDown,
  Package,
  Play,
  Trash2
} from 'lucide-react';
import { useToast } from '../ToastContext';

interface PromoItem {
  id: number;
  campanha_id: number;
  ean: string;
  produto_id: number | null;
  descricao: string;
  laboratorio: string;
  grupo: 'FALTA' | 'OPORTUNIDADE';
  saldo_atual: number;
  v30: number;
  v90: number;
  preco_promo: number;
  ult_compra: number;
  diff_ult_pct: number;
  melhor_concorrente_portal: string | null;
  melhor_concorrente_preco: number | null;
  economia_unitaria: number;
  qtd_sugerida: number;
  subtotal: number;
  aprovado: number;
  motivo_rejeicao: string | null;
  enviado_carrinho: number;
}

interface PromoCampanha {
  id: number;
  portal: string;
  portal_id: string;
  titulo: string;
  banner_url: string | null;
  status: string;
  total_itens_capturados: number;
  total_itens_aprovados: number;
  qtd_faltas: number;
  qtd_oportunidades: number;
  valor_total_sugerido: number;
  economia_estimada: number;
  pedido_minimo_portal: number;
  atinge_minimo: number;
  alertado_belinha_em: string | null;
  criado_em: string;
  itens: PromoItem[];
}

interface EstadoExecucao {
  emAndamento: boolean;
  iniciadoEm: string | null;
  finalizadoEm: string | null;
  portalAtual: string | null;
  progresso: string;
  ultimoErro: string | null;
}

const getAuthHeaders = (): Record<string, string> => {
  const token = localStorage.getItem('token') || localStorage.getItem('belinha_token') || '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
};

const fmtBRL = (v: number | null | undefined) =>
  `R$ ${Number(v || 0).toFixed(2).replace('.', ',')}`;

export const BelaPedPromoVigiaTab: React.FC<{ theme?: 'light' | 'dark' }> = ({ theme = 'dark' }) => {
  const { addToast } = useToast();
  const isDark = theme === 'dark';

  const [campanhas, setCampanhas] = useState<PromoCampanha[]>([]);
  const [estado, setEstado] = useState<EstadoExecucao>({
    emAndamento: false,
    iniciadoEm: null,
    finalizadoEm: null,
    portalAtual: null,
    progresso: '',
    ultimoErro: null
  });
  const [loading, setLoading] = useState<boolean>(true);
  const [campanhaAtivaId, setCampanhaAtivaId] = useState<number | null>(null);
  const [filtroGrupo, setFiltroGrupo] = useState<'TODOS' | 'FALTA' | 'OPORTUNIDADE' | 'REJEITADOS'>('TODOS');
  const [selecionados, setSelecionados] = useState<Record<number, boolean>>({});
  const [quantidades, setQuantidades] = useState<Record<number, number>>({});
  const [modalConfirmacao, setModalConfirmacao] = useState<PromoCampanha | null>(null);
  const [enviandoCarrinho, setEnviandoCarrinho] = useState<boolean>(false);

  const carregarDados = useCallback(async (silencioso = false) => {
    try {
      if (!silencioso) setLoading(true);
      const res = await fetch('/api/belaped/promocoes-vigia?limite=25', {
        headers: getAuthHeaders()
      });
      if (!res.ok) throw new Error('Falha ao carregar Radar de Promoções.');
      const data = await res.json();
      if (data?.success) {
        const lista: PromoCampanha[] = data.campanhas || [];
        setCampanhas(lista);
        if (data.estado) setEstado(data.estado);

        // Seleciona automaticamente a 1ª campanha se nenhuma estiver selecionada
        setCampanhaAtivaId(prev => {
          if (prev && lista.some(c => c.id === prev)) return prev;
          return lista.length > 0 ? lista[0].id : null;
        });

        // Inicializa checkboxes e quantidades
        const sel: Record<number, boolean> = {};
        const qtds: Record<number, number> = {};
        for (const c of lista) {
          for (const it of (c.itens || [])) {
            sel[it.id] = it.aprovado === 1 && it.enviado_carrinho === 0;
            qtds[it.id] = it.qtd_sugerida || 2;
          }
        }
        setSelecionados(prev => (Object.keys(prev).length > 0 ? { ...sel, ...prev } : sel));
        setQuantidades(prev => (Object.keys(prev).length > 0 ? { ...qtds, ...prev } : qtds));
      }
    } catch (err: any) {
      if (!silencioso) addToast(err.message || 'Erro ao carregar promoções.', 'error');
    } finally {
      if (!silencioso) setLoading(false);
    }
  }, [addToast]);

  useEffect(() => {
    carregarDados();
  }, [carregarDados]);

  // Polling enquanto a varredura estiver em andamento
  useEffect(() => {
    if (!estado.emAndamento) return;
    const t = setInterval(() => carregarDados(true), 4000);
    return () => clearInterval(t);
  }, [estado.emAndamento, carregarDados]);

  const handleVarrerAgora = async () => {
    try {
      const res = await fetch('/api/belaped/promocoes-vigia/varrer', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ forcarReanalise: true })
      });
      const data = await res.json();
      if (data?.success) {
        addToast(data.message || 'Vigia de Promoções iniciado!', 'info');
        if (data.estado) setEstado(data.estado);
        setTimeout(() => carregarDados(true), 2000);
      } else {
        addToast(data?.error || 'Não foi possível iniciar a varredura.', 'error');
      }
    } catch (err: any) {
      addToast(err.message || 'Erro ao iniciar varredura.', 'error');
    }
  };

  const handleDispensarCampanha = async (campId: number) => {
    try {
      const res = await fetch(`/api/belaped/promocoes-vigia/${campId}/dispensar`, {
        method: 'POST',
        headers: getAuthHeaders()
      });
      const data = await res.json();
      if (data?.success) {
        addToast('Alerta de campanha dispensado.', 'info');
        carregarDados(true);
      }
    } catch (err: any) {
      addToast(err.message || 'Erro ao dispensar campanha.', 'error');
    }
  };

  const campanhaAtiva = useMemo(
    () => campanhas.find(c => c.id === campanhaAtivaId) || null,
    [campanhas, campanhaAtivaId]
  );

  const itensFiltrados = useMemo(() => {
    if (!campanhaAtiva) return [];
    return (campanhaAtiva.itens || []).filter(it => {
      if (filtroGrupo === 'REJEITADOS') return it.aprovado === 0;
      if (it.aprovado === 0) return false;
      if (filtroGrupo === 'FALTA') return it.grupo === 'FALTA';
      if (filtroGrupo === 'OPORTUNIDADE') return it.grupo === 'OPORTUNIDADE';
      return true;
    });
  }, [campanhaAtiva, filtroGrupo]);

  const resumoSelecao = useMemo(() => {
    if (!campanhaAtiva) return { qtdItens: 0, total: 0, economia: 0, itensPayload: [] as any[] };
    const escolhidos = (campanhaAtiva.itens || []).filter(it => it.aprovado === 1 && selecionados[it.id]);
    let total = 0;
    let economia = 0;
    const itensPayload = escolhidos.map(it => {
      const q = Math.max(1, Number(quantidades[it.id] ?? it.qtd_sugerida ?? 1));
      total += it.preco_promo * q;
      economia += (it.economia_unitaria || 0) * q;
      return { id: it.id, ean: it.ean, qtd: q, descricao: it.descricao };
    });
    return { qtdItens: escolhidos.length, total, economia, itensPayload };
  }, [campanhaAtiva, selecionados, quantidades]);

  const confirmarEnvioCarrinho = async () => {
    if (!modalConfirmacao || resumoSelecao.itensPayload.length === 0) return;
    setEnviandoCarrinho(true);
    try {
      const res = await fetch(`/api/belaped/promocoes-vigia/${modalConfirmacao.id}/enviar-carrinho`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ itens: resumoSelecao.itensPayload })
      });
      const data = await res.json();
      if (data?.success) {
        addToast(
          `✅ ${data.ok}/${resumoSelecao.itensPayload.length} itens enviados ao carrinho da ${data.portal}! (${data.falhas || 0} falhas)`,
          'success'
        );
        setModalConfirmacao(null);
        carregarDados(true);
      } else {
        addToast(data?.erro || data?.error || 'Falha ao enviar itens ao carrinho.', 'error');
      }
    } catch (err: any) {
      addToast(err.message || 'Erro de comunicação ao montar carrinho.', 'error');
    } finally {
      setEnviandoCarrinho(false);
    }
  };

  return (
    <div className={`space-y-4 ${isDark ? 'text-slate-100' : 'text-slate-800'}`}>
      {/* Cabeçalho & Controles */}
      <div className={`rounded-xl border p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-3 ${
        isDark ? 'bg-slate-900/80 border-slate-700/80' : 'bg-white border-slate-200'
      }`}>
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Flame className="w-5 h-5 text-orange-500" />
            <h2 className="text-lg font-bold">Vigia de Promoções & Banners (7 Portais)</h2>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
              <Clock className="w-3 h-3" /> Auto: 08:15 e 13:30 (Seg–Sáb)
            </span>
          </div>
          <p className={`text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
            Caça banners/feirões em Profarma, DPC, Oriente, Distrimed, Divimed, MG Med e Orgafarma, valida contra última compra + concorrentes e bloqueia duplicidades dos últimos 7 dias.
          </p>
          {estado.emAndamento && (
            <div className="inline-flex items-center gap-2 text-xs text-amber-400 font-medium pt-1">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>{estado.progresso || `Varrendo ${estado.portalAtual || 'portais'}...`}</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => carregarDados()}
            disabled={loading}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
              isDark ? 'border-slate-700 hover:bg-slate-800 text-slate-200' : 'border-slate-300 hover:bg-slate-100 text-slate-700'
            }`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Atualizar
          </button>
          <button
            type="button"
            onClick={handleVarrerAgora}
            disabled={estado.emAndamento}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white transition-colors cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            {estado.emAndamento ? 'Varrendo Portais...' : 'Varrer Portais Agora'}
          </button>
        </div>
      </div>

      {/* Lista de Campanhas + Tabela Detalhada */}
      {loading && campanhas.length === 0 ? (
        <div className={`rounded-xl border p-8 text-center text-sm ${isDark ? 'bg-slate-900/60 border-slate-800 text-slate-400' : 'bg-white border-slate-200 text-slate-500'}`}>
          Carregando campanhas detectadas pelo Vigia...
        </div>
      ) : campanhas.length === 0 ? (
        <div className={`rounded-xl border p-10 text-center space-y-2 ${isDark ? 'bg-slate-900/60 border-slate-800' : 'bg-white border-slate-200'}`}>
          <ShieldCheck className="w-10 h-10 mx-auto text-emerald-500 opacity-80" />
          <p className="font-semibold">Nenhuma campanha promocional relevante detectada ainda.</p>
          <p className={`text-xs max-w-md mx-auto ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
            O Vigia roda automaticamente às 08:15 e 13:30 (Seg–Sáb) e só gera alerta quando encontra ≥ 3 itens validados ou ≥ R$ 30,00 de economia real. Clique em <strong>Varrer Portais Agora</strong> para fazer uma busca imediata.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Coluna Esquerda: Campanhas */}
          <div className="lg:col-span-4 space-y-2.5">
            {campanhas.map(c => {
              const ativa = c.id === campanhaAtivaId;
              return (
                <div
                  key={c.id}
                  onClick={() => setCampanhaAtivaId(c.id)}
                  className={`rounded-xl border p-3 cursor-pointer transition-all ${
                    ativa
                      ? 'border-orange-500 bg-orange-500/10 shadow-sm'
                      : isDark
                        ? 'border-slate-800 bg-slate-900/60 hover:border-slate-700'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-orange-500/20 text-orange-400">
                          {c.portal}
                        </span>
                        <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                          c.status === 'ENVIADA_CARRINHO'
                            ? 'bg-emerald-500/20 text-emerald-400'
                            : c.status === 'DISPENSADA'
                              ? 'bg-slate-600/30 text-slate-400'
                              : 'bg-amber-500/20 text-amber-300'
                        }`}>
                          {c.status}
                        </span>
                      </div>
                      <h3 className="font-bold text-sm mt-1 truncate">{c.titulo}</h3>
                      <p className={`text-[11px] mt-0.5 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                        {c.criado_em}
                      </p>
                    </div>
                    {c.status !== 'DISPENSADA' && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleDispensarCampanha(c.id); }}
                        title="Dispensar alerta"
                        className="p-1 rounded hover:bg-slate-700/50 text-slate-400 hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  <div className="mt-2.5 flex items-center justify-between text-xs pt-2 border-t border-slate-700/40">
                    <span className="inline-flex items-center gap-1 text-emerald-400 font-bold">
                      <TrendingDown className="w-3.5 h-3.5" />
                      Econ. {fmtBRL(c.economia_estimada)}
                    </span>
                    <span className={isDark ? 'text-slate-300' : 'text-slate-600'}>
                      <strong>{c.qtd_faltas}</strong> faltas • <strong>{c.qtd_oportunidades}</strong> oport.
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Coluna Direita: Tabela Comparativa da Campanha Selecionada */}
          <div className="lg:col-span-8">
            {campanhaAtiva && (
              <div className={`rounded-xl border overflow-hidden ${isDark ? 'bg-slate-900/80 border-slate-800' : 'bg-white border-slate-200'}`}>
                {/* Barra superior da campanha */}
                <div className={`p-3.5 border-b flex flex-wrap items-center justify-between gap-2 ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {(['TODOS', 'FALTA', 'OPORTUNIDADE', 'REJEITADOS'] as const).map(g => (
                      <button
                        key={g}
                        type="button"
                        onClick={() => setFiltroGrupo(g)}
                        className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                          filtroGrupo === g
                            ? 'bg-orange-600 text-white'
                            : isDark
                              ? 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                              : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                        }`}
                      >
                        {g === 'TODOS' ? `Aprovados (${campanhaAtiva.total_itens_aprovados})` :
                         g === 'FALTA' ? `Faltas (${campanhaAtiva.qtd_faltas})` :
                         g === 'OPORTUNIDADE' ? `Oportunidades (${campanhaAtiva.qtd_oportunidades})` :
                         `Rejeitados (${(campanhaAtiva.itens || []).filter(x => x.aprovado === 0).length})`}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-3">
                    <div className="text-right text-xs">
                      <div className="font-bold">
                        Selecionado: {fmtBRL(resumoSelecao.total)}
                        <span className={`ml-1.5 text-[11px] ${resumoSelecao.total >= campanhaAtiva.pedido_minimo_portal ? 'text-emerald-400' : 'text-amber-400'}`}>
                          (mín. {fmtBRL(campanhaAtiva.pedido_minimo_portal)})
                        </span>
                      </div>
                      <div className="text-[11px] text-emerald-400">
                        Economia: {fmtBRL(resumoSelecao.economia)}
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={resumoSelecao.qtdItens === 0 || enviandoCarrinho}
                      onClick={() => setModalConfirmacao(campanhaAtiva)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white transition-colors cursor-pointer"
                    >
                      <ShoppingCart className="w-3.5 h-3.5" />
                      Enviar ao Carrinho ({resumoSelecao.qtdItens})
                    </button>
                  </div>
                </div>

                {/* Tabela Alta Densidade */}
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className={`border-b text-[11px] uppercase tracking-wider ${
                        isDark ? 'bg-slate-950/60 border-slate-800 text-slate-400' : 'bg-slate-50 border-slate-200 text-slate-500'
                      }`}>
                        <th className="py-2 px-2.5 text-center whitespace-nowrap w-8">Sel</th>
                        <th className="py-2 px-2.5 text-left whitespace-nowrap">Produto / Metadados</th>
                        <th className="py-2 px-2.5 text-center whitespace-nowrap">Tipo</th>
                        <th className="py-2 px-2.5 text-right whitespace-nowrap">Saldo / V90</th>
                        <th className="py-2 px-2.5 text-right whitespace-nowrap">Promo</th>
                        <th className="py-2 px-2.5 text-right whitespace-nowrap">Últ. Compra</th>
                        <th className="py-2 px-2.5 text-right whitespace-nowrap">2º Melhor</th>
                        <th className="py-2 px-2.5 text-center whitespace-nowrap w-20">Qtd</th>
                        <th className="py-2 px-2.5 text-right whitespace-nowrap">Subtotal</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${isDark ? 'divide-slate-800/70' : 'divide-slate-100'}`}>
                      {itensFiltrados.map(it => {
                        const q = Math.max(1, Number(quantidades[it.id] ?? it.qtd_sugerida ?? 1));
                        return (
                          <tr key={it.id} className={isDark ? 'hover:bg-slate-800/40' : 'hover:bg-slate-50'}>
                            <td className="py-2 px-2.5 text-center">
                              {it.aprovado === 1 ? (
                                <input
                                  type="checkbox"
                                  checked={Boolean(selecionados[it.id])}
                                  onChange={(e) => setSelecionados(prev => ({ ...prev, [it.id]: e.target.checked }))}
                                  className="rounded border-slate-600 cursor-pointer"
                                />
                              ) : (
                                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 mx-auto" title={it.motivo_rejeicao || 'Rejeitado'} />
                              )}
                            </td>
                            <td className="py-2 px-2.5 max-w-[280px]">
                              <div className="font-semibold truncate" title={it.descricao}>{it.descricao}</div>
                              <div className={`inline-flex items-center gap-1.5 text-[10px] ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                                <span>{it.ean}</span>
                                {it.laboratorio && <><span>•</span><span className="truncate max-w-[120px]">{it.laboratorio}</span></>}
                                {it.enviado_carrinho === 1 && (
                                  <span className="inline-flex items-center gap-0.5 text-emerald-400 font-semibold">
                                    • <CheckCircle2 className="w-3 h-3" /> No carrinho
                                  </span>
                                )}
                                {it.motivo_rejeicao && (
                                  <span className="text-amber-400">• {it.motivo_rejeicao}</span>
                                )}
                              </div>
                            </td>
                            <td className="py-2 px-2.5 text-center whitespace-nowrap">
                              <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                it.grupo === 'FALTA'
                                  ? 'bg-rose-500/20 text-rose-400'
                                  : 'bg-emerald-500/20 text-emerald-400'
                              }`}>
                                {it.grupo === 'FALTA' ? 'FALTA' : 'OPORT.'}
                              </span>
                            </td>
                            <td className="py-2 px-2.5 text-right whitespace-nowrap tabular-nums">
                              <span className={it.saldo_atual <= 0 ? 'text-rose-400 font-bold' : ''}>{it.saldo_atual}</span>
                              <span className="text-slate-500"> / {it.v90}</span>
                            </td>
                            <td className="py-2 px-2.5 text-right whitespace-nowrap font-bold text-emerald-400 tabular-nums">
                              {fmtBRL(it.preco_promo)}
                            </td>
                            <td className="py-2 px-2.5 text-right whitespace-nowrap tabular-nums">
                              <div>{fmtBRL(it.ult_compra)}</div>
                              <div className={`text-[10px] ${it.diff_ult_pct <= 0 ? 'text-emerald-400' : 'text-amber-400'}`}>
                                {it.diff_ult_pct > 0 ? '+' : ''}{it.diff_ult_pct}%
                              </div>
                            </td>
                            <td className="py-2 px-2.5 text-right whitespace-nowrap tabular-nums">
                              {it.melhor_concorrente_preco ? (
                                <div>
                                  <div>{fmtBRL(it.melhor_concorrente_preco)}</div>
                                  <div className="text-[10px] text-slate-400">{it.melhor_concorrente_portal}</div>
                                </div>
                              ) : (
                                <span className="text-slate-500">—</span>
                              )}
                            </td>
                            <td className="py-2 px-2.5 text-center whitespace-nowrap">
                              <input
                                type="number"
                                min={1}
                                max={99}
                                value={q}
                                disabled={it.aprovado === 0}
                                onChange={(e) => setQuantidades(prev => ({ ...prev, [it.id]: Math.max(1, parseInt(e.target.value, 10) || 1) }))}
                                className={`w-14 px-1.5 py-0.5 rounded border text-center tabular-nums ${
                                  isDark ? 'bg-slate-800 border-slate-700 text-white' : 'bg-white border-slate-300 text-slate-800'
                                }`}
                              />
                            </td>
                            <td className="py-2 px-2.5 text-right whitespace-nowrap font-semibold tabular-nums">
                              {fmtBRL(it.preco_promo * q)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modal de Confirmação Segura (Sem limpar carrinho!) */}
      {modalConfirmacao && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className={`w-full max-w-md rounded-xl border p-5 space-y-4 shadow-2xl ${
            isDark ? 'bg-slate-900 border-slate-700 text-slate-100' : 'bg-white border-slate-200 text-slate-800'
          }`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Package className="w-5 h-5 text-emerald-500" />
                <h3 className="font-bold text-base">Enviar para o Carrinho ({modalConfirmacao.portal})</h3>
              </div>
              <button
                type="button"
                onClick={() => !enviandoCarrinho && setModalConfirmacao(null)}
                className="p-1 rounded hover:bg-slate-800 text-slate-400 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-sm space-y-2">
              <p>
                Confirma o envio de <strong>{resumoSelecao.qtdItens} itens</strong> ({fmtBRL(resumoSelecao.total)}) da campanha <strong>{modalConfirmacao.titulo}</strong> para o carrinho da <strong>{modalConfirmacao.portal}</strong>?
              </p>
              <p className={`text-xs p-2.5 rounded-lg border ${
                isDark ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300' : 'bg-emerald-50 border-emerald-200 text-emerald-700'
              }`}>
                🛡️ <strong>Modo seguro:</strong> o robô NÃO limpa itens já existentes no carrinho e NÃO finaliza o pedido — você revisa e finaliza no portal.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={enviandoCarrinho}
                onClick={() => setModalConfirmacao(null)}
                className={`px-3.5 py-2 rounded-lg text-xs font-semibold border cursor-pointer ${
                  isDark ? 'border-slate-700 hover:bg-slate-800' : 'border-slate-300 hover:bg-slate-100'
                }`}
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={enviandoCarrinho}
                onClick={confirmarEnvioCarrinho}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white cursor-pointer"
              >
                {enviandoCarrinho ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    Adicionando...
                  </>
                ) : (
                  <>
                    <ShoppingCart className="w-3.5 h-3.5" />
                    Confirmar Envio
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
