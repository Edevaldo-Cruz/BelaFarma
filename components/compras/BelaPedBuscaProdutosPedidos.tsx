import React, { useState, useEffect, useCallback } from 'react';
import {
  Search,
  RefreshCw,
  AlertTriangle,
  ExternalLink,
  Eye,
  Package,
  Truck,
  ShoppingCart,
  CheckCircle2,
  X,
  Trophy
} from 'lucide-react';
import { useToast } from '../ToastContext';

export interface ProdutoPedidoResultado {
  uid: string;
  origem: 'CARRINHO' | 'PEDIDO_BELAPED' | 'NF_RECEBIDA';
  pedido_id: string | null;
  invoice_id?: string | null;
  ean: string;
  descricao: string;
  distribuidora: string;
  status: string;
  em_transito: boolean;
  em_carrinho: boolean;
  data_pedido: string | null;
  prazo_previsto: string | null;
  prazo_escolhido: string | null;
  numero_pedido_portal: string | null;
  nf: string | null;
  comprovante_url: string | null;
  qtd_pedida: number;
  qtd_faturada: number | null;
  teve_corte: boolean;
  qtd_cortada: number;
  preco_unitario: number;
  total_item: number;
  estoque_atual: number | null;
  ja_pedido_em_transito: boolean;
  cotacao_comparativo: {
    primeiro: { fornecedor: string; preco: number } | null;
    segundo: { fornecedor: string; preco: number } | null;
    total_cotados: number;
    economia_unit: number | null;
    economia_pct: number | null;
  } | null;
}

interface ResumoBusca {
  total_encontrados: number;
  em_transito: number;
  em_carrinho: number;
  recebidos: number;
  com_corte: number;
  cancelados: number;
}

interface BelaPedBuscaProdutosPedidosProps {
  initialQuery?: string;
  onAbrirPedido?: (pedidoId: string) => void;
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  RASCUNHO: { label: 'Rascunho', cls: 'bg-slate-800 text-slate-300 border-slate-700' },
  CARRINHO_GERADO: { label: 'Carrinho aberto', cls: 'bg-amber-900/40 text-amber-300 border-amber-700' },
  EM_ANDAMENTO: { label: 'Em andamento', cls: 'bg-amber-900/40 text-amber-300 border-amber-700' },
  AGUARDANDO_CONFIRMACAO_MANUAL: { label: 'Aguard. confirmação', cls: 'bg-rose-900/40 text-rose-300 border-rose-700' },
  FINALIZADO_PELO_ROBO: { label: 'Finalizado (robô)', cls: 'bg-emerald-900/40 text-emerald-300 border-emerald-700' },
  FINALIZADO_PELO_USUARIO: { label: 'Finalizado', cls: 'bg-blue-900/40 text-blue-300 border-blue-700' },
  ERRO_COMPRA: { label: 'Erro na compra', cls: 'bg-rose-950/60 text-rose-300 border-rose-800' },
  FATURADO: { label: 'Faturado', cls: 'bg-cyan-900/40 text-cyan-300 border-cyan-700' },
  RECEBIDO: { label: 'Recebido', cls: 'bg-emerald-900/40 text-emerald-300 border-emerald-700' },
  NF_RECEBIDA: { label: 'NF Recebida', cls: 'bg-teal-900/40 text-teal-300 border-teal-700' },
  CANCELADO: { label: 'Cancelado', cls: 'bg-slate-800 text-slate-400 border-slate-700' }
};

const PERIODOS: Array<{ value: string; label: string }> = [
  { value: '15', label: '15d' },
  { value: '30', label: '30d' },
  { value: '60', label: '60d' },
  { value: '90', label: '90d' },
  { value: 'all', label: 'Tudo' }
];

const formatarDataCurta = (valor: string | null) => {
  if (!valor) return '—';
  const iso = valor.slice(0, 10);
  const partes = iso.split('-');
  if (partes.length === 3) return `${partes[2]}/${partes[1]}/${partes[0]}`;
  return valor;
};

const formatarBrl = (valor: number) =>
  'R$ ' + (Number(valor) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const BelaPedBuscaProdutosPedidos: React.FC<BelaPedBuscaProdutosPedidosProps> = ({
  initialQuery = '',
  onAbrirPedido
}) => {
  const { addToast } = useToast();
  const [query, setQuery] = useState(initialQuery);
  const [dias, setDias] = useState<string>('30');
  const [statusFiltro, setStatusFiltro] = useState<'todos' | 'abertos'>('todos');
  const [loading, setLoading] = useState(false);
  const [jaBuscou, setJaBuscou] = useState(Boolean(initialQuery));
  const [itens, setItens] = useState<ProdutoPedidoResultado[]>([]);
  const [resumo, setResumo] = useState<ResumoBusca | null>(null);

  const executarBusca = useCallback(
    async (termo: string, periodo: string, filtroStatus: 'todos' | 'abertos') => {
      setLoading(true);
      setJaBuscou(true);
      try {
        const params = new URLSearchParams({
          q: termo.trim(),
          dias: periodo,
          status: filtroStatus,
          limit: '100'
        });
        const res = await fetch(`/api/belaped/produtos-pedidos?${params.toString()}`);
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || 'Erro ao buscar produtos pedidos.');
        }
        setItens(data.itens || []);
        setResumo(data.resumo || null);
      } catch (err: any) {
        addToast(err.message || 'Falha ao consultar produtos pedidos.', 'error');
      } finally {
        setLoading(false);
      }
    },
    [addToast]
  );

  // Sincroniza quando uma busca global do topo do BelaPed envia um novo termo
  useEffect(() => {
    if (initialQuery && initialQuery.trim() !== '') {
      setQuery(initialQuery);
      executarBusca(initialQuery, dias, statusFiltro);
    }
  }, [initialQuery, dias, statusFiltro, executarBusca]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    executarBusca(query, dias, statusFiltro);
  };

  const handleMudarPeriodo = (novoPeriodo: string) => {
    setDias(novoPeriodo);
    if (jaBuscou || query.trim()) {
      executarBusca(query, novoPeriodo, statusFiltro);
    }
  };

  const handleMudarStatus = (novoStatus: 'todos' | 'abertos') => {
    setStatusFiltro(novoStatus);
    if (jaBuscou || query.trim()) {
      executarBusca(query, dias, novoStatus);
    }
  };

  const limparBusca = () => {
    setQuery('');
    setItens([]);
    setResumo(null);
    setJaBuscou(false);
  };

  return (
    <div className="bg-slate-900/90 border border-cyan-900/50 rounded-2xl p-4 space-y-3 shadow-lg">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-black text-white flex items-center gap-2">
            <Search className="w-4 h-4 text-cyan-400" />
            Rastrear Produto Pedido (Pedidos BelaPed + Carrinhos + NFs Recebidas)
          </h3>
          <p className="text-xs text-slate-400">
            Digite o nome, EAN ou princípio ativo (ex.: <span className="text-cyan-300 font-semibold">tadalafila</span>) para ver quem ganhou, data, status, corte e estoque atual.
          </p>
        </div>

        {/* Filtros rápidos: Status + Período */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg bg-slate-950 border border-slate-800 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => handleMudarStatus('todos')}
              className={`px-2.5 py-1 rounded-md font-semibold transition-colors ${
                statusFiltro === 'todos' ? 'bg-cyan-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Todos
            </button>
            <button
              type="button"
              onClick={() => handleMudarStatus('abertos')}
              className={`px-2.5 py-1 rounded-md font-semibold transition-colors ${
                statusFiltro === 'abertos' ? 'bg-amber-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Só em aberto
            </button>
          </div>

          <div className="inline-flex rounded-lg bg-slate-950 border border-slate-800 p-0.5 text-[11px]">
            {PERIODOS.map((p) => (
              <button
                key={p.value}
                type="button"
                onClick={() => handleMudarPeriodo(p.value)}
                className={`px-2 py-1 rounded-md font-semibold transition-colors ${
                  dias === p.value ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Barra de pesquisa */}
      <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Pesquisar produto pedido por nome, princípio ativo ou EAN (ex.: tadalafila, dipirona, 789...)"
            className="w-full pl-9 pr-9 py-2 bg-slate-950 border border-slate-700 rounded-xl text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
          />
          {query && (
            <button
              type="button"
              onClick={limparBusca}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
              title="Limpar pesquisa"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
        <button
          type="submit"
          disabled={loading}
          className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 whitespace-nowrap transition-colors"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          {loading ? 'Pesquisando...' : 'Buscar Produto'}
        </button>
      </form>

      {/* Resumo dos resultados */}
      {jaBuscou && resumo && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 font-semibold border border-slate-700">
            {resumo.total_encontrados} registro(s)
          </span>
          {resumo.em_transito > 0 && (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-950/60 text-blue-300 border border-blue-800/70 font-semibold">
              <Truck className="w-3.5 h-3.5" /> {resumo.em_transito} em trânsito
            </span>
          )}
          {resumo.em_carrinho > 0 && (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-950/60 text-amber-300 border border-amber-800/70 font-semibold">
              <ShoppingCart className="w-3.5 h-3.5" /> {resumo.em_carrinho} em carrinho
            </span>
          )}
          {resumo.recebidos > 0 && (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-950/60 text-emerald-300 border border-emerald-800/70 font-semibold">
              <CheckCircle2 className="w-3.5 h-3.5" /> {resumo.recebidos} recebido(s)/NF
            </span>
          )}
          {resumo.com_corte > 0 && (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-950/60 text-rose-300 border border-rose-800/70 font-semibold">
              <AlertTriangle className="w-3.5 h-3.5" /> {resumo.com_corte} com corte
            </span>
          )}
        </div>
      )}

      {/* Tabela de resultados */}
      {jaBuscou && (
        <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/60">
          {loading ? (
            <div className="py-8 text-center text-xs text-slate-400">
              <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-cyan-400" />
              Buscando em pedidos BelaPed, carrinhos e NFs...
            </div>
          ) : itens.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              Nenhum produto pedido encontrado para <strong className="text-white">"{query || 'todos'}"</strong> no período selecionado.
            </div>
          ) : (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-900/90 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800">
                  <th className="py-2 px-3 whitespace-nowrap">Produto / EAN / Estoque</th>
                  <th className="py-2 px-3 whitespace-nowrap">Quem Ganhou / Cotação</th>
                  <th className="py-2 px-3 whitespace-nowrap">Data / Previsão</th>
                  <th className="py-2 px-3 whitespace-nowrap text-center">Status</th>
                  <th className="py-2 px-3 whitespace-nowrap">Nº Portal / NF</th>
                  <th className="py-2 px-3 whitespace-nowrap text-right">Qtd (Ped/Fat)</th>
                  <th className="py-2 px-3 whitespace-nowrap text-right">Unit.</th>
                  <th className="py-2 px-3 whitespace-nowrap text-right">Total</th>
                  <th className="py-2 px-3 whitespace-nowrap text-center">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {itens.map((it) => {
                  const badge = STATUS_BADGE[it.status] || {
                    label: it.status,
                    cls: 'bg-slate-800 text-slate-300 border-slate-700'
                  };
                  const comp = it.cotacao_comparativo;
                  return (
                    <tr key={it.uid} className="hover:bg-slate-900/70 transition-colors">
                      <td className="py-2 px-3 max-w-[300px]">
                        <div className="font-semibold text-white truncate" title={it.descricao}>
                          {it.descricao || 'Produto sem descrição'}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400 mt-0.5">
                          {it.ean && <span className="font-mono text-slate-500">{it.ean}</span>}
                          {it.estoque_atual != null && (
                            <span
                              className={`inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded font-semibold ${
                                it.estoque_atual <= 0
                                  ? 'bg-rose-950/70 text-rose-300'
                                  : 'bg-slate-800 text-slate-300'
                              }`}
                              title="Estoque atual na farmácia"
                            >
                              <Package className="w-2.5 h-2.5" /> Est: {it.estoque_atual}
                            </span>
                          )}
                          {it.ja_pedido_em_transito && (
                            <span className="px-1.5 py-0.2 rounded bg-cyan-950/80 text-cyan-300 border border-cyan-800/70 font-bold">
                              JÁ PEDIDO / EM TRÂNSITO
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="py-2 px-3 whitespace-nowrap">
                        <div className="font-bold text-slate-100">{it.distribuidora || '—'}</div>
                        {comp?.primeiro && comp?.segundo && (
                          <div
                            className="text-[10px] text-emerald-400/90 inline-flex items-center gap-1 mt-0.5"
                            title={`1º: ${comp.primeiro.fornecedor} (${formatarBrl(comp.primeiro.preco)}) | 2º: ${comp.segundo.fornecedor} (${formatarBrl(comp.segundo.preco)})`}
                          >
                            <Trophy className="w-2.5 h-2.5 shrink-0" />
                            <span>
                              1º {comp.primeiro.fornecedor} ({formatarBrl(comp.primeiro.preco)}) vs 2º {comp.segundo.fornecedor} ({formatarBrl(comp.segundo.preco)})
                            </span>
                          </div>
                        )}
                      </td>

                      <td className="py-2 px-3 whitespace-nowrap text-slate-300">
                        <div>{formatarDataCurta(it.data_pedido)}</div>
                        {(it.prazo_previsto || it.prazo_escolhido) && (
                          <div className="text-[10px] text-slate-400">
                            {it.prazo_previsto ? `Prev: ${formatarDataCurta(it.prazo_previsto)}` : it.prazo_escolhido}
                          </div>
                        )}
                      </td>

                      <td className="py-2 px-3 whitespace-nowrap text-center">
                        <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold border ${badge.cls}`}>
                          {badge.label}
                        </span>
                      </td>

                      <td className="py-2 px-3 whitespace-nowrap font-mono text-[11px] text-slate-300">
                        {it.numero_pedido_portal ? (
                          <div title="Número do pedido no portal">Ped #{it.numero_pedido_portal}</div>
                        ) : null}
                        {it.nf ? <div title="Número da Nota Fiscal">NF {it.nf}</div> : null}
                        {!it.numero_pedido_portal && !it.nf && <span className="text-slate-600">—</span>}
                      </td>

                      <td className="py-2 px-3 whitespace-nowrap text-right font-mono">
                        <span className="text-white font-semibold">{it.qtd_pedida}</span>
                        {it.qtd_faturada != null && (
                          <span className="text-slate-400"> / {it.qtd_faturada}</span>
                        )}
                        {it.teve_corte && (
                          <div
                            className="text-[10px] text-rose-400 font-bold inline-flex items-center gap-0.5 ml-1"
                            title={`Corte de ${it.qtd_cortada} unidade(s)`}
                          >
                            <AlertTriangle className="w-3 h-3" /> -{it.qtd_cortada}
                          </div>
                        )}
                      </td>

                      <td className="py-2 px-3 whitespace-nowrap text-right font-mono text-slate-300">
                        {formatarBrl(it.preco_unitario)}
                      </td>

                      <td className="py-2 px-3 whitespace-nowrap text-right font-mono font-bold text-emerald-300">
                        {formatarBrl(it.total_item)}
                      </td>

                      <td className="py-2 px-3 whitespace-nowrap text-center">
                        <div className="inline-flex items-center gap-1">
                          {it.pedido_id && onAbrirPedido && (
                            <button
                              type="button"
                              onClick={() => onAbrirPedido(it.pedido_id!)}
                              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 hover:text-white transition-colors"
                              title="Abrir pedido completo para conferência"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {it.comprovante_url && (
                            <a
                              href={it.comprovante_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 hover:text-white transition-colors"
                              title="Ver comprovante / screenshot do portal"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                          {!it.pedido_id && !it.comprovante_url && (
                            <span className="text-slate-600 text-[10px]">—</span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
};

export default BelaPedBuscaProdutosPedidos;
