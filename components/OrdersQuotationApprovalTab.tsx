import React, { useState, useEffect } from 'react';
import { 
  ShoppingCart, 
  CheckCircle2, 
  AlertTriangle, 
  TrendingDown, 
  TrendingUp, 
  Layers, 
  RefreshCw, 
  Send, 
  Package, 
  Building2, 
  DollarSign, 
  Clock, 
  Check, 
  Info,
  Edit2
} from 'lucide-react';
import { useToast } from './ToastContext';

export interface ConferenciaItem {
  id: number;
  sessao_id: string;
  ean: string;
  descricao: string;
  laboratorio?: string;
  categoria?: string;
  distribuidora: string;
  preco_cotado: number;
  preco_ult_compra: number | null;
  fornecedor_ult_compra?: string;
  data_ult_compra?: string;
  saldo_loja: number;
  vendas_30d: number;
  qtd_sugerida: number;
  qtd_aprovada: number;
  aprovado: number;
  adicionado_carrinho: number;
  detalhes_carrinho?: string;
  observacao?: string;
  economia_unitaria: number;
  economia_percentual: number;
  subtotal: number;
}

export interface DistribuidoraResumo {
  distribuidora: string;
  pedidoMinimo: number;
  totalAprovado: number;
  totalCotado: number;
  qtdItensTotal: number;
  qtdItensAprovados: number;
  atingiuMinimo: boolean;
  faltaParaMinimo: number;
  itens: ConferenciaItem[];
}

export const OrdersQuotationApprovalTab: React.FC = () => {
  const { addToast } = useToast();
  const [distribuidoras, setDistribuidoras] = useState<DistribuidoraResumo[]>([]);
  const [itens, setItens] = useState<ConferenciaItem[]>([]);
  const [carregando, setCarregando] = useState(false);
  const [filtroDistribuidora, setFiltroDistribuidora] = useState<string>('TODAS');
  const [enviandoCarrinho, setEnviandoCarrinho] = useState<string | null>(null);

  const carregarDados = async () => {
    setCarregando(true);
    try {
      const res = await fetch('/api/orders/conferencia-cotacao');
      const data = await res.json();
      if (data.success) {
        setDistribuidoras(data.distribuidoras || []);
        setItens(data.itens || []);
      } else {
        addToast(data.error || 'Erro ao carregar cotações', 'error');
      }
    } catch (err: any) {
      addToast('Erro ao conectar à API de cotação: ' + err.message, 'error');
    } finally {
      setCarregando(false);
    }
  };

  useEffect(() => {
    carregarDados();
  }, []);

  const handleToggleAprovado = async (item: ConferenciaItem) => {
    const novoStatus = item.aprovado ? 0 : 1;
    try {
      const res = await fetch(`/api/orders/conferencia-cotacao/item/${item.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aprovado: novoStatus })
      });
      const data = await res.json();
      if (data.success) {
        carregarDados();
      }
    } catch (_) {}
  };

  const handleAtualizarQtd = async (item: ConferenciaItem, novaQtdStr: string) => {
    const novaQtd = Math.max(1, parseInt(novaQtdStr, 10) || 1);
    try {
      const res = await fetch(`/api/orders/conferencia-cotacao/item/${item.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ qtd_aprovada: novaQtd })
      });
      const data = await res.json();
      if (data.success) {
        carregarDados();
      }
    } catch (_) {}
  };

  const handleAprovarLote = async (distribuidora: string, aprovado: boolean) => {
    try {
      const res = await fetch('/api/orders/conferencia-cotacao/aprovar-lote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ distribuidora, aprovado })
      });
      const data = await res.json();
      if (data.success) {
        addToast(`Itens da ${distribuidora} ${aprovado ? 'aprovados' : 'desmarcados'} com sucesso!`, 'success');
        carregarDados();
      }
    } catch (err: any) {
      addToast('Erro ao atualizar lote: ' + err.message, 'error');
    }
  };

  const handleEnviarParaCarrinho = async (distribuidora: string, itemIds?: number[]) => {
    setEnviandoCarrinho(distribuidora);
    try {
      addToast(`Robô BelaPed iniciando envio para o carrinho da ${distribuidora}...`, 'info');
      const res = await fetch('/api/orders/conferencia-cotacao/enviar-carrinho', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ distribuidora, itemIds })
      });
      const data = await res.json();
      if (data.success) {
        addToast(
          `Sucesso! ${data.itensAdicionados || 0} produto(s) adicionados ao carrinho da ${distribuidora}.`,
          'success'
        );
        carregarDados();
      } else {
        addToast(data.motivo || 'Falha ao adicionar no carrinho', 'error');
      }
    } catch (err: any) {
      addToast('Erro ao executar robô: ' + err.message, 'error');
    } finally {
      setEnviandoCarrinho(null);
    }
  };

  const itensExibidos = itens.filter(it => {
    if (filtroDistribuidora === 'TODAS') return true;
    return it.distribuidora.toUpperCase() === filtroDistribuidora.toUpperCase();
  });

  return (
    <div className="space-y-6">
      {/* CABEÇALHO DA ABA */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-2 border-b border-gray-100">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-bold text-gray-900 tracking-tight flex items-center gap-2">
              <ShoppingCart className="w-5 h-5 text-indigo-600" />
              Conferência de Cotações & Aprovação de Carrinho
            </h2>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-indigo-50 text-indigo-700 border border-indigo-100">
              Robôs BelaPed
            </span>
          </div>
          <p className="text-xs text-gray-500 mt-1">
            Compare o valor cotado com sua última compra no Digifarma, confira o atingimento do pedido mínimo e envie os produtos aprovados direto para o carrinho do robô.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={carregarDados}
            disabled={carregando}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-semibold text-gray-600 bg-white hover:bg-gray-50 transition shadow-sm"
            title="Atualizar cotações e status"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${carregando ? 'animate-spin' : ''}`} />
            Atualizar
          </button>
        </div>
      </div>

      {/* CARDS NO TOPO: TOTAL APROVADO VS PEDIDO MÍNIMO */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {distribuidoras.map(d => {
          const progresso = Math.min(100, Math.round((d.totalAprovado / d.pedidoMinimo) * 100));
          const estaEnviando = enviandoCarrinho === d.distribuidora;

          return (
            <div
              key={d.distribuidora}
              className={`rounded-xl border p-4 bg-white shadow-sm transition-all ${
                d.atingiuMinimo 
                  ? 'border-emerald-200 ring-1 ring-emerald-500/10' 
                  : 'border-amber-200 ring-1 ring-amber-500/10'
              }`}
            >
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-2">
                  <span className="p-1.5 rounded-lg bg-gray-100 text-gray-700">
                    <Building2 className="w-4 h-4" />
                  </span>
                  <span className="font-bold text-sm text-gray-900 tracking-tight">
                    {d.distribuidora}
                  </span>
                </div>

                {d.atingiuMinimo ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-emerald-100 text-emerald-800">
                    <CheckCircle2 className="w-3 h-3" /> Mínimo OK
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-amber-100 text-amber-800">
                    <AlertTriangle className="w-3 h-3" /> Faltam R$ {d.faltaParaMinimo.toFixed(2)}
                  </span>
                )}
              </div>

              {/* Valores Financeiros */}
              <div className="grid grid-cols-2 gap-2 my-3 py-2 px-3 bg-gray-50/80 rounded-lg">
                <div>
                  <span className="text-[10px] font-medium text-gray-400 block uppercase tracking-wider">Aprovado</span>
                  <span className="text-base font-black text-gray-900">
                    R$ {d.totalAprovado.toFixed(2)}
                  </span>
                  <span className="text-[10px] text-gray-500 block">
                    {d.qtdItensAprovados} de {d.qtdItensTotal} itens
                  </span>
                </div>
                <div className="text-right">
                  <span className="text-[10px] font-medium text-gray-400 block uppercase tracking-wider">Pedido Mínimo</span>
                  <span className="text-base font-bold text-gray-600">
                    R$ {d.pedidoMinimo.toFixed(2)}
                  </span>
                  <span className="text-[10px] text-gray-400 block">
                    {progresso}% atingido
                  </span>
                </div>
              </div>

              {/* Barra de Progresso */}
              <div className="w-full bg-gray-100 h-1.5 rounded-full overflow-hidden mb-3">
                <div 
                  className={`h-full transition-all duration-500 ${d.atingiuMinimo ? 'bg-emerald-500' : 'bg-amber-500'}`}
                  style={{ width: `${progresso}%` }}
                />
              </div>

              {/* Ações Rápidas por Distribuidora */}
              <div className="flex items-center gap-2 pt-1 border-t border-gray-100">
                <button
                  onClick={() => handleAprovarLote(d.distribuidora, d.qtdItensAprovados < d.qtdItensTotal)}
                  className="flex-1 py-1.5 px-2 text-[11px] font-semibold rounded-lg border border-gray-200 text-gray-700 bg-white hover:bg-gray-50 transition text-center"
                >
                  {d.qtdItensAprovados < d.qtdItensTotal ? 'Marcar Todos' : 'Desmarcar Todos'}
                </button>

                <button
                  onClick={() => handleEnviarParaCarrinho(d.distribuidora)}
                  disabled={d.qtdItensAprovados === 0 || estaEnviando}
                  className={`flex-1 py-1.5 px-2 text-[11px] font-bold rounded-lg transition inline-flex items-center justify-center gap-1.5 ${
                    d.qtdItensAprovados > 0 && !estaEnviando
                      ? 'bg-indigo-600 text-white hover:bg-indigo-700 shadow-sm'
                      : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                  }`}
                  title="Executar robô BelaPed para adicionar todos os itens aprovados desta distribuidora"
                >
                  <Send className={`w-3 h-3 ${estaEnviando ? 'animate-bounce' : ''}`} />
                  {estaEnviando ? 'Enviando...' : 'Colocar no Carrinho'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* FILTROS E ABAS DE DISTRIBUIDORA */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-1.5 bg-gray-100 p-1 rounded-xl">
          <button
            onClick={() => setFiltroDistribuidora('TODAS')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
              filtroDistribuidora === 'TODAS'
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-500 hover:text-gray-900'
            }`}
          >
            Todas ({itens.length})
          </button>
          {distribuidoras.map(d => (
            <button
              key={d.distribuidora}
              onClick={() => setFiltroDistribuidora(d.distribuidora)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                filtroDistribuidora === d.distribuidora
                  ? 'bg-white text-gray-900 shadow-sm'
                  : 'text-gray-500 hover:text-gray-900'
              }`}
            >
              {d.distribuidora} ({d.qtdItensTotal})
            </button>
          ))}
        </div>

        <div className="text-xs text-gray-400">
          Mostrando <strong className="text-gray-700">{itensExibidos.length}</strong> itens cotados
        </div>
      </div>

      {/* TABELA DE ALTA DENSIDADE */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-gray-50/80 border-b border-gray-200 text-[11px] font-bold text-gray-500 uppercase tracking-wider">
                <th className="py-2.5 px-3 w-10 text-center whitespace-nowrap">OK</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Produto / Laboratório</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-center">Est. Loja / Vendas</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-right">Última Compra</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-right">Preço Cotado</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-center">Vantagem</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-center w-24">Qtd</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-right">Subtotal</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-center">Status / Ação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 text-xs">
              {itensExibidos.map((it) => {
                const temEconomia = it.economia_unitaria > 0;
                const estaNoCarrinho = it.adicionado_carrinho === 1;

                return (
                  <tr 
                    key={it.id} 
                    className={`hover:bg-gray-50/70 transition-colors ${it.aprovado ? 'bg-indigo-50/20' : ''}`}
                  >
                    {/* Checkbox Aprovar */}
                    <td className="py-2 px-3 text-center">
                      <input
                        type="checkbox"
                        checked={Boolean(it.aprovado)}
                        onChange={() => handleToggleAprovado(it)}
                        className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer"
                      />
                    </td>

                    {/* Produto (1 linha compacta + metadados complementares) */}
                    <td className="py-2 px-3">
                      <div className="font-semibold text-gray-900 truncate max-w-md">
                        {it.descricao}
                      </div>
                      <div className="inline-flex items-center gap-2 text-[10px] text-gray-400 mt-0.5">
                        <span className="font-mono bg-gray-100 px-1 py-0.5 rounded text-gray-600">
                          {it.ean}
                        </span>
                        {it.laboratorio && (
                          <span>• {it.laboratorio}</span>
                        )}
                        <span className="text-indigo-600 font-bold uppercase">
                          • {it.distribuidora}
                        </span>
                      </div>
                    </td>

                    {/* Estoque e Giro */}
                    <td className="py-2 px-3 text-center whitespace-nowrap">
                      <span className={`inline-block font-bold ${it.saldo_loja <= 0 ? 'text-rose-600' : 'text-gray-800'}`}>
                        {it.saldo_loja} un
                      </span>
                      <span className="text-[10px] text-gray-400 block">
                        Giro: {it.vendas_30d}/mês
                      </span>
                    </td>

                    {/* Última Compra */}
                    <td className="py-2 px-3 text-right whitespace-nowrap">
                      {it.preco_ult_compra ? (
                        <div>
                          <span className="font-semibold text-gray-700">
                            R$ {it.preco_ult_compra.toFixed(2)}
                          </span>
                          <span className="text-[10px] text-gray-400 block truncate max-w-[120px]">
                            {it.fornecedor_ult_compra || 'Digifarma'}
                          </span>
                        </div>
                      ) : (
                        <span className="text-gray-300 italic text-[11px]">—</span>
                      )}
                    </td>

                    {/* Preço Cotado Atual */}
                    <td className="py-2 px-3 text-right whitespace-nowrap">
                      <span className="font-bold text-gray-900 text-sm">
                        R$ {it.preco_cotado.toFixed(2)}
                      </span>
                      <span className="text-[10px] text-indigo-600 block font-semibold uppercase">
                        {it.distribuidora}
                      </span>
                    </td>

                    {/* Vantagem / Economia */}
                    <td className="py-2 px-3 text-center whitespace-nowrap">
                      {it.preco_ult_compra && temEconomia ? (
                        <span className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10px] font-black bg-emerald-100 text-emerald-800">
                          <TrendingDown className="w-3 h-3" />
                          -{it.economia_percentual}% (R$ {it.economia_unitaria.toFixed(2)})
                        </span>
                      ) : it.preco_ult_compra && it.economia_unitaria < 0 ? (
                        <span className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-700">
                          <TrendingUp className="w-3 h-3" />
                          +{Math.abs(it.economia_percentual)}%
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-gray-100 text-gray-500">
                          Preço de Tabela
                        </span>
                      )}
                    </td>

                    {/* Quantidade Editável */}
                    <td className="py-2 px-3 text-center whitespace-nowrap">
                      <input
                        type="number"
                        min="1"
                        value={it.qtd_aprovada}
                        onChange={(e) => handleAtualizarQtd(it, e.target.value)}
                        className="w-16 py-1 px-1.5 text-center text-xs font-bold border border-gray-200 rounded-lg focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500 bg-white"
                      />
                    </td>

                    {/* Subtotal */}
                    <td className="py-2 px-3 text-right whitespace-nowrap font-bold text-gray-900">
                      R$ {it.subtotal.toFixed(2)}
                    </td>

                    {/* Ação / Status do Carrinho */}
                    <td className="py-2 px-3 text-center whitespace-nowrap">
                      {estaNoCarrinho ? (
                        <span 
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200/60"
                          title={it.detalhes_carrinho || 'Produto já inserido no carrinho da distribuidora'}
                        >
                          <Check className="w-3.5 h-3.5 text-emerald-600" /> No Carrinho
                        </span>
                      ) : (
                        <button
                          onClick={() => handleEnviarParaCarrinho(it.distribuidora, [it.id])}
                          disabled={enviandoCarrinho === it.distribuidora}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white border border-gray-200 text-gray-700 hover:bg-indigo-50 hover:text-indigo-600 hover:border-indigo-200 transition shadow-sm"
                          title="Enviar este produto individual para o carrinho do robô"
                        >
                          <ShoppingCart className="w-3.5 h-3.5" /> Colocar
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
