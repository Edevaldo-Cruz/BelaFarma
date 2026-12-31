import React, { useState, useEffect, useCallback } from 'react';
import {
  Tag,
  RefreshCw,
  Search,
  Filter,
  ArrowUpDown,
  Clock,
  CheckCircle2,
  PauseCircle,
  XCircle,
  HelpCircle,
  AlertTriangle,
  ShoppingCart,
  ShieldCheck,
  Store
} from 'lucide-react';
import { useToast } from './ToastContext';

interface RodadaResumo {
  id: string;
  rodadaChave: string;
  dataHora: string;
  origem: string;
  totalOfertas: number;
  resumoVereditos: {
    VALE: number;
    SEGURAR: number;
    'NÃO VALE': number;
    'SEM COMPRA REGISTRADA': number;
  };
}

interface OfertaFornecedor {
  id: string;
  rodadaId: string;
  rodadaDataHora: string | null;
  oferta: string;
  produtoCasado: string | null;
  eanCasado: string | null;
  fornecedor: string;
  remetenteData: string | null;
  numeroWhatsapp: string | null;
  precoPromocao: number | null;
  precoPromocaoTexto: string | null;
  condicao: string | null;
  ultimaCompra: {
    registrada: boolean;
    precoUnitario: number | null;
    data: string | null;
    fornecedor: string | null;
    quantidade: number | null;
    textoOriginal: string | null;
  };
  ultimoPagoReal: number | null;
  diferencaPercentual: number | null;
  diferencaPercentualTexto: string | null;
  estoque: number | null;
  giro90d: number | null;
  veredito: 'VALE' | 'SEGURAR' | 'NÃO VALE' | 'SEM COMPRA REGISTRADA';
  itemCarrinho: string | null;
  observacao: string | null;
}

const formatBRL = (val: number | null | undefined) => {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val);
};

const formatDateTimeBr = (iso: string | null | undefined) => {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(iso));
  } catch {
    return iso;
  }
};

export const BelaPromocoesPanel: React.FC = () => {
  const { addToast } = useToast();

  const [rodadas, setRodadas] = useState<RodadaResumo[]>([]);
  const [rodadaSelecionada, setRodadaSelecionada] = useState<string>('latest');
  const [ultimaAtualizacao, setUltimaAtualizacao] = useState<string | null>(null);
  const [fornecedores, setFornecedores] = useState<string[]>([]);
  const [fornecedorFiltro, setFornecedorFiltro] = useState<string>('TODOS');
  const [vereditoFiltro, setVereditoFiltro] = useState<string>('TODOS');
  const [busca, setBusca] = useState<string>('');
  const [sortBy, setSortBy] = useState<'diferenca_asc' | 'diferenca_desc' | 'data_desc'>('diferenca_asc');
  const [resumo, setResumo] = useState({
    VALE: 0,
    SEGURAR: 0,
    'NÃO VALE': 0,
    'SEM COMPRA REGISTRADA': 0
  });
  const [ofertas, setOfertas] = useState<OfertaFornecedor[]>([]);
  const [loading, setLoading] = useState<boolean>(false);

  const carregarOfertas = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        rodadaId: rodadaSelecionada,
        veredito: vereditoFiltro,
        fornecedor: fornecedorFiltro === 'TODOS' ? '' : fornecedorFiltro,
        q: busca.trim(),
        sortBy,
        limit: '500'
      });
      const res = await fetch(`/api/bela-promocoes/ofertas?${params.toString()}`, {
        cache: 'no-store'
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Falha ao carregar promoções de fornecedores.');
      }
      setRodadas(Array.isArray(json.rodadas) ? json.rodadas : []);
      setUltimaAtualizacao(json.ultimaAtualizacao || null);
      setFornecedores(Array.isArray(json.fornecedoresDisponiveis) ? json.fornecedoresDisponiveis : []);
      setResumo(json.resumoVereditos || { VALE: 0, SEGURAR: 0, 'NÃO VALE': 0, 'SEM COMPRA REGISTRADA': 0 });
      setOfertas(Array.isArray(json.ofertas) ? json.ofertas : []);
    } catch (err: any) {
      addToast(err?.message || 'Erro ao buscar promoções da Bela.', 'error');
    } finally {
      setLoading(false);
    }
  }, [rodadaSelecionada, vereditoFiltro, fornecedorFiltro, busca, sortBy, addToast]);

  useEffect(() => {
    const timer = setTimeout(() => {
      carregarOfertas();
    }, busca ? 250 : 0);
    return () => clearTimeout(timer);
  }, [carregarOfertas, busca]);

  const totalResumo =
    resumo.VALE + resumo.SEGURAR + resumo['NÃO VALE'] + resumo['SEM COMPRA REGISTRADA'];

  const renderVereditoBadge = (v: OfertaFornecedor['veredito']) => {
    if (v === 'VALE') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-black whitespace-nowrap shadow-xs">
          <CheckCircle2 className="w-3 h-3" />
          VALE
        </span>
      );
    }
    if (v === 'SEGURAR') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300 text-[10px] font-black whitespace-nowrap">
          <PauseCircle className="w-3 h-3" />
          SEGURAR
        </span>
      );
    }
    if (v === 'NÃO VALE') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-300 text-[10px] font-black whitespace-nowrap">
          <XCircle className="w-3 h-3" />
          NÃO VALE
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-300 text-[10px] font-bold whitespace-nowrap">
        <HelpCircle className="w-3 h-3" />
        SEM COMPRA
      </span>
    );
  };

  return (
    <div className="space-y-4">
      {/* Cabeçalho */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shadow-sm shrink-0">
            <Tag className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-lg font-black text-slate-900 leading-tight">
              Promoções de Fornecedores — Bela (WhatsApp)
            </h1>
            <p className="text-xs text-slate-500 flex flex-wrap items-center gap-2 mt-0.5">
              <span className="inline-flex items-center gap-1 text-emerald-700 font-bold">
                <ShieldCheck className="w-3.5 h-3.5" />
                Somente consulta e decisão (não compra nem altera carrinho)
              </span>
              <span className="text-slate-300">•</span>
              <span className="inline-flex items-center gap-1">
                <Clock className="w-3.5 h-3.5 text-slate-400" />
                Última atualização: <strong className="text-slate-700">{formatDateTimeBr(ultimaAtualizacao)}</strong>
              </span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={rodadaSelecionada}
            onChange={e => setRodadaSelecionada(e.target.value)}
            className="px-3 py-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold text-slate-800 cursor-pointer"
            title="Selecionar rodada histórica"
          >
            <option value="latest">Rodada mais recente</option>
            <option value="todas">Todas as rodadas ({rodadas.length})</option>
            {rodadas.map(r => (
              <option key={r.id} value={r.id}>
                {formatDateTimeBr(r.dataHora)} — {r.totalOfertas} ofertas ({r.resumoVereditos.VALE} VALE)
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={carregarOfertas}
            disabled={loading}
            className="px-3 py-2 rounded-xl bg-[#0b2545] hover:bg-[#164985] text-white text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            title="Recarregar promoções"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Atualizar</span>
          </button>
        </div>
      </div>

      {/* Filtros e Resumo por Veredito */}
      <div className="bg-white rounded-2xl border border-slate-200 p-3.5 shadow-sm space-y-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {([
            { id: 'TODOS', label: `Todas (${totalResumo})`, active: 'bg-slate-900 text-white border-slate-900' },
            { id: 'VALE', label: `VALE (${resumo.VALE})`, active: 'bg-emerald-600 text-white border-emerald-700' },
            { id: 'SEGURAR', label: `SEGURAR (${resumo.SEGURAR})`, active: 'bg-amber-500 text-white border-amber-600' },
            { id: 'NÃO VALE', label: `NÃO VALE (${resumo['NÃO VALE']})`, active: 'bg-rose-600 text-white border-rose-700' },
            { id: 'SEM COMPRA REGISTRADA', label: `Sem Compra (${resumo['SEM COMPRA REGISTRADA']})`, active: 'bg-slate-600 text-white border-slate-700' }
          ] as const).map(chip => (
            <button
              key={chip.id}
              type="button"
              onClick={() => setVereditoFiltro(chip.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-black border transition cursor-pointer ${
                vereditoFiltro === chip.id
                  ? chip.active
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              {chip.label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
          <div className="md:col-span-6 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={busca}
              onChange={e => setBusca(e.target.value)}
              placeholder="Buscar por produto, oferta, EAN ou fornecedor..."
              className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-300 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div className="md:col-span-3 flex items-center gap-1.5">
            <Filter className="w-4 h-4 text-slate-400 shrink-0" />
            <select
              value={fornecedorFiltro}
              onChange={e => setFornecedorFiltro(e.target.value)}
              className="w-full px-2.5 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-800 cursor-pointer"
            >
              <option value="TODOS">Todos os fornecedores</option>
              {fornecedores.map(f => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>
          </div>

          <div className="md:col-span-3 flex items-center gap-1.5">
            <ArrowUpDown className="w-4 h-4 text-slate-400 shrink-0" />
            <select
              value={sortBy}
              onChange={e => setSortBy(e.target.value as any)}
              className="w-full px-2.5 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-800 cursor-pointer"
            >
              <option value="diferenca_asc">Ordenar: Menor Dif. % (melhor)</option>
              <option value="diferenca_desc">Ordenar: Maior Dif. %</option>
              <option value="data_desc">Ordenar: Data da rodada</option>
            </select>
          </div>
        </div>
      </div>

      {/* Tabela de Alta Densidade */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-slate-900 text-white uppercase text-[10px] tracking-wider">
              <tr>
                <th className="px-3 py-2.5 whitespace-nowrap">Oferta / Produto</th>
                <th className="px-3 py-2.5 whitespace-nowrap">Fornecedor / Remetente</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Preço Promo</th>
                <th className="px-3 py-2.5 whitespace-nowrap">Condição / Mín.</th>
                <th className="px-3 py-2.5 whitespace-nowrap">Última Compra</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Dif. %</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Estoque</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Giro 90d</th>
                <th className="px-3 py-2.5 text-center whitespace-nowrap">Veredito</th>
                <th className="px-3 py-2.5 text-center whitespace-nowrap">Carrinho</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Rodada</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && ofertas.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-4 py-10 text-center text-slate-500 font-bold">
                    Carregando promoções de fornecedores...
                  </td>
                </tr>
              ) : ofertas.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-4 py-12 text-center text-slate-500 space-y-1">
                    <div className="font-black text-slate-700 text-sm">Nenhuma promoção encontrada neste filtro.</div>
                    <div className="text-xs text-slate-400">
                      Quando a Bela enviar uma nova rodada via <code className="px-1 py-0.5 bg-slate-100 rounded">POST /api/caju/promocoes-fornecedores/rodada</code>, as ofertas aparecerão aqui automaticamente.
                    </div>
                  </td>
                </tr>
              ) : (
                ofertas.map(of => {
                  const isVale = of.veredito === 'VALE';
                  const isLowStock = of.estoque !== null && of.estoque <= 0;
                  const diffNegativa = of.diferencaPercentual !== null && of.diferencaPercentual < 0;
                  const diffPositiva = of.diferencaPercentual !== null && of.diferencaPercentual > 0;

                  return (
                    <tr
                      key={of.id}
                      className={`transition-colors ${
                        isVale
                          ? 'bg-emerald-50/60 hover:bg-emerald-50'
                          : 'hover:bg-slate-50'
                      }`}
                    >
                      {/* Oferta / Produto */}
                      <td className="px-3 py-2 max-w-[290px]">
                        <div className="font-bold text-slate-900 truncate" title={of.oferta}>
                          {of.oferta}
                        </div>
                        <div className="inline-flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500 mt-0.5">
                          {of.produtoCasado && (
                            <span className="text-indigo-700 font-semibold truncate max-w-[190px]" title={of.produtoCasado}>
                              {of.produtoCasado}
                            </span>
                          )}
                          {of.eanCasado && (
                            <span className="font-mono text-slate-400">{of.eanCasado}</span>
                          )}
                          {of.observacao && (
                            <span className="text-amber-700 font-semibold truncate max-w-[180px]" title={of.observacao}>
                              • {of.observacao}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Fornecedor */}
                      <td className="px-3 py-2 max-w-[180px]">
                        <div className="inline-flex items-center gap-1 font-bold text-slate-800 truncate">
                          <Store className="w-3 h-3 text-slate-400 shrink-0" />
                          <span className="truncate" title={of.fornecedor}>{of.fornecedor}</span>
                        </div>
                        {(of.remetenteData || of.numeroWhatsapp) && (
                          <div className="text-[10px] text-slate-400 truncate" title={`${of.remetenteData || ''} ${of.numeroWhatsapp || ''}`}>
                            {of.remetenteData || of.numeroWhatsapp}
                          </div>
                        )}
                      </td>

                      {/* Preço Promo */}
                      <td className="px-3 py-2 text-right font-mono font-black text-slate-900 whitespace-nowrap">
                        {of.precoPromocao !== null ? formatBRL(of.precoPromocao) : (of.precoPromocaoTexto || '—')}
                      </td>

                      {/* Condição */}
                      <td className="px-3 py-2 max-w-[170px] text-slate-700">
                        <div className="truncate" title={of.condicao || ''}>
                          {of.condicao || '—'}
                        </div>
                      </td>

                      {/* Última Compra */}
                      <td className="px-3 py-2 whitespace-nowrap">
                        {of.ultimaCompra.registrada || of.ultimaCompra.precoUnitario !== null ? (
                          <div>
                            <div className="font-mono font-bold text-slate-800">
                              {formatBRL(of.ultimaCompra.precoUnitario)}
                            </div>
                            <div className="text-[10px] text-slate-500">
                              {[
                                of.ultimaCompra.data || '',
                                of.ultimaCompra.fornecedor || '',
                                of.ultimaCompra.quantidade !== null ? `${of.ultimaCompra.quantidade}un` : ''
                              ].filter(Boolean).join(' • ') || of.ultimaCompra.textoOriginal || 'Registrada'}
                            </div>
                          </div>
                        ) : (
                          <span className="text-[10px] text-slate-400 italic">Sem registro</span>
                        )}
                      </td>

                      {/* Dif % */}
                      <td className="px-3 py-2 text-right font-mono font-black whitespace-nowrap">
                        {of.diferencaPercentual !== null ? (
                          <span
                            className={`px-1.5 py-0.5 rounded ${
                              diffNegativa
                                ? 'bg-emerald-100 text-emerald-800'
                                : diffPositiva
                                  ? 'bg-rose-100 text-rose-800'
                                  : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {of.diferencaPercentual > 0 ? '+' : ''}{of.diferencaPercentual.toFixed(1)}%
                          </span>
                        ) : (
                          <span className="text-slate-400 font-normal">{of.diferencaPercentualTexto || '—'}</span>
                        )}
                      </td>

                      {/* Estoque */}
                      <td className="px-3 py-2 text-right font-mono whitespace-nowrap">
                        {of.estoque === null ? (
                          <span className="text-slate-400">—</span>
                        ) : isLowStock ? (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-600 text-white font-black" title="Estoque zerado ou negativo">
                            <AlertTriangle className="w-3 h-3" />
                            {of.estoque}
                          </span>
                        ) : (
                          <span className="font-bold text-slate-800">{of.estoque}</span>
                        )}
                      </td>

                      {/* Giro 90d */}
                      <td className="px-3 py-2 text-right font-mono font-bold text-slate-700 whitespace-nowrap">
                        {of.giro90d !== null ? of.giro90d : '—'}
                      </td>

                      {/* Veredito */}
                      <td className="px-3 py-2 text-center whitespace-nowrap">
                        {renderVereditoBadge(of.veredito)}
                      </td>

                      {/* Carrinho */}
                      <td className="px-3 py-2 text-center whitespace-nowrap">
                        {of.itemCarrinho ? (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-800 border border-indigo-200 text-[10px] font-bold" title={of.itemCarrinho}>
                            <ShoppingCart className="w-3 h-3" />
                            {of.itemCarrinho}
                          </span>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>

                      {/* Rodada */}
                      <td className="px-3 py-2 text-right text-[10px] text-slate-500 whitespace-nowrap font-mono">
                        {formatDateTimeBr(of.rodadaDataHora)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
