import React from 'react';
import { X, ShoppingCart, AlertTriangle, CheckCircle2, Ban, Layers } from 'lucide-react';

export type BelaPedConfirmacaoVariante = 'comprar' | 'montar-carrinho' | 'montar-todos' | 'lancar-pedido' | 'cancelar-pedido';

export interface BelaPedConfirmacaoItem {
  ean: string;
  descricao: string;
  quantidade: number;
  precoUnitario: number;
  subtotal: number;
}

export interface BelaPedConfirmacaoParcela {
  numero: number;
  prazoDias: number;
  valor: number;
  dataVencimentoBR: string;
}

export interface BelaPedConfirmacaoResumoDistribuidora {
  distribuidora: string;
  qtdItens: number;
  total: number;
}

export interface BelaPedConfirmacaoModalProps {
  aberto: boolean;
  variante: BelaPedConfirmacaoVariante;
  titulo: string;
  distribuidora?: string;
  itens: BelaPedConfirmacaoItem[];
  total: number;
  prazo?: string;
  vencimento?: string;
  pedidoMinimo?: number;
  faltaParaMinimo?: number;
  atingiuMinimo?: boolean;
  parcelas?: BelaPedConfirmacaoParcela[];
  resumoPorDistribuidora?: BelaPedConfirmacaoResumoDistribuidora[];
  aviso?: string;
  textoConfirmar: string;
  enviando: boolean;
  onCancelar: () => void;
  onConfirmar: () => void;
  campoNF?: { valor: string; onChange: (v: string) => void };
  campoTexto?: { label: string; valor: string; onChange: (v: string) => void; placeholder?: string };
  confirmarDesabilitado?: boolean;
}

const brl = (v: number) => 'R$ ' + (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 });

const BelaPedConfirmacaoModal: React.FC<BelaPedConfirmacaoModalProps> = ({
  aberto,
  variante,
  titulo,
  distribuidora,
  itens,
  total,
  prazo,
  vencimento,
  pedidoMinimo,
  faltaParaMinimo,
  atingiuMinimo,
  parcelas,
  resumoPorDistribuidora,
  aviso,
  textoConfirmar,
  enviando,
  onCancelar,
  onConfirmar,
  campoNF,
  campoTexto,
  confirmarDesabilitado
}) => {
  if (!aberto) return null;

  const icone =
    variante === 'cancelar-pedido' ? <Ban className="w-5 h-5" /> :
    variante === 'lancar-pedido' ? <CheckCircle2 className="w-5 h-5" /> :
    variante === 'montar-todos' ? <Layers className="w-5 h-5" /> :
    <ShoppingCart className="w-5 h-5" />;

  const corIcone =
    variante === 'cancelar-pedido'
      ? 'bg-rose-950 text-rose-400 border border-rose-700/60'
      : variante === 'lancar-pedido'
        ? 'bg-indigo-950 text-indigo-400 border border-indigo-700/60'
        : 'bg-cyan-950 text-cyan-400 border border-cyan-700/60';

  const corBotaoConfirmar =
    variante === 'cancelar-pedido'
      ? 'bg-gradient-to-r from-rose-600 to-red-600 hover:from-rose-500 hover:to-red-500'
      : variante === 'lancar-pedido'
        ? 'bg-indigo-600 hover:bg-indigo-500'
        : 'bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500';

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-[#0b1322] border border-cyan-800/80 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 animate-scaleUp max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className={`p-2 rounded-xl ${corIcone}`}>
              {icone}
            </div>
            <div>
              <h3 className="text-sm font-black uppercase text-white">{titulo}</h3>
              {distribuidora && (
                <span className="text-xs text-slate-400 font-medium">{distribuidora}</span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onCancelar}
            disabled={enviando}
            title="Fechar"
            className="p-1 text-slate-400 hover:text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {resumoPorDistribuidora && resumoPorDistribuidora.length > 0 && (
          <div className="bg-[#070e1c] p-3 rounded-xl border border-slate-800 space-y-1 text-xs">
            {resumoPorDistribuidora.map((r) => (
              <div key={r.distribuidora} className="flex justify-between gap-2">
                <span className="text-slate-300 truncate">{r.distribuidora} <span className="text-slate-500">({r.qtdItens} {r.qtdItens === 1 ? 'item' : 'itens'})</span></span>
                <b className="text-white whitespace-nowrap">{brl(r.total)}</b>
              </div>
            ))}
          </div>
        )}

        {itens && itens.length > 0 && (
          <div className="bg-[#070e1c] rounded-xl border border-slate-800 overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-[10px] uppercase text-slate-400 border-b border-slate-800">
                  <th className="px-2 py-1.5 text-left whitespace-nowrap">Produto</th>
                  <th className="px-2 py-1.5 text-right whitespace-nowrap">Qtd</th>
                  <th className="px-2 py-1.5 text-right whitespace-nowrap">Preço un.</th>
                  <th className="px-2 py-1.5 text-right whitespace-nowrap">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {itens.map((it, idx) => (
                  <tr key={`${it.ean}-${idx}`} className="border-t border-slate-800/60">
                    <td className="px-2 py-1.5 text-slate-200">
                      <span className="block font-medium">{it.descricao}</span>
                      <span className="font-mono text-[10px] text-slate-500">{it.ean}</span>
                    </td>
                    <td className="px-2 py-1.5 text-right text-white font-bold whitespace-nowrap">{it.quantidade} un</td>
                    <td className="px-2 py-1.5 text-right text-slate-300 whitespace-nowrap">{brl(it.precoUnitario)}</td>
                    <td className="px-2 py-1.5 text-right text-white font-black whitespace-nowrap">{brl(it.subtotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="bg-[#070e1c] p-3 rounded-xl border border-slate-800 space-y-1 text-xs">
          {(prazo || vencimento) && (
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Prazo:</span>
              <b className="text-emerald-300 text-right">{prazo || '—'}{vencimento ? ` • Venc: ${vencimento}` : ''}</b>
            </div>
          )}
          {pedidoMinimo !== undefined && (
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Pedido mínimo:</span>
              <b className="text-white text-right">
                {brl(pedidoMinimo)}
                {atingiuMinimo !== undefined && (atingiuMinimo ? ' • Atingido' : (faltaParaMinimo !== undefined ? ` • Faltam ${brl(faltaParaMinimo)}` : ''))}
              </b>
            </div>
          )}
          <div className="flex justify-between border-t border-slate-800 pt-1">
            <span className="text-slate-400">Total:</span>
            <b className="text-emerald-400 font-black text-sm">{brl(total)}</b>
          </div>
        </div>

        {parcelas && parcelas.length > 0 && (
          <div className="bg-[#070e1c] p-3 rounded-xl border border-slate-800 space-y-1 text-xs">
            <span className="text-[11px] font-black uppercase text-slate-400">Parcelas / boletos</span>
            {parcelas.map((p) => (
              <div key={p.numero} className="flex justify-between gap-2">
                <span className="text-slate-300">{p.numero}ª parcela ({p.prazoDias} DDL) • Venc: {p.dataVencimentoBR}</span>
                <b className="text-white whitespace-nowrap">{brl(p.valor)}</b>
              </div>
            ))}
          </div>
        )}

        {aviso && (
          <div className="p-3.5 rounded-xl bg-amber-950/40 border border-amber-600/70 text-xs text-amber-200 space-y-1.5">
            <span className="font-black flex items-center gap-1.5 text-amber-300 uppercase text-[11px]">
              <AlertTriangle className="w-4 h-4" />
              Atenção
            </span>
            <p className="text-[11px] text-amber-200/90 leading-relaxed font-medium">{aviso}</p>
          </div>
        )}

        {campoTexto && (
          <div className="space-y-1">
            <label className="text-[11px] font-black uppercase text-slate-400">{campoTexto.label}</label>
            <input
              type="text"
              value={campoTexto.valor}
              onChange={(e) => campoTexto.onChange(e.target.value)}
              disabled={enviando}
              placeholder={campoTexto.placeholder || ''}
              className="w-full bg-[#070e1c] border border-slate-700 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-cyan-600 disabled:opacity-40"
            />
          </div>
        )}

        {campoNF && (
          <div className="space-y-1">
            <label className="text-[11px] font-black uppercase text-slate-400">Número da NF (opcional)</label>
            <input
              type="text"
              value={campoNF.valor}
              onChange={(e) => campoNF.onChange(e.target.value)}
              disabled={enviando}
              placeholder="Ex.: 123456"
              className="w-full bg-[#070e1c] border border-slate-700 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-cyan-600 disabled:opacity-40"
            />
          </div>
        )}

        <div className="flex flex-col sm:flex-row items-center gap-2 pt-2">
          <button
            type="button"
            disabled={enviando}
            onClick={onCancelar}
            className="w-full py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-black uppercase border border-slate-700 cursor-pointer transition-all active:scale-95 disabled:opacity-40"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={enviando || confirmarDesabilitado}
            onClick={onConfirmar}
            className={`w-full py-2.5 px-4 rounded-xl text-white text-xs font-black uppercase shadow-md cursor-pointer transition-all active:scale-95 disabled:opacity-40 ${corBotaoConfirmar}`}
          >
            {enviando ? 'Processando...' : textoConfirmar}
          </button>
        </div>
      </div>
    </div>
  );
};

export default BelaPedConfirmacaoModal;
