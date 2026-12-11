import React, { useEffect, useState } from 'react';
import { X, AlertTriangle, CheckCircle2, Truck, PackageCheck } from 'lucide-react';

export interface BelaPedDuplicidadeItem {
  ean: string;
  descricao: string;
  quantidade: number;
  status: 'em_transito' | 'recem_chegado' | 'livre';
  duplicado: boolean;
  forcado: boolean;
  match_tipo: 'ean_exato' | 'equivalente' | 'regra_ja_pedido' | null;
  distribuidora: string | null;
  data: string | null;
  quantidade_encontrada: number | null;
  numero_pedido: string | null;
  numero_pedido_portal: string | null;
  numero_nf: string | null;
  data_chegada: string | null;
  evidencias: any[];
}

export interface BelaPedDuplicidadeRelatorio {
  janela_dias: number;
  janela_inicio: string;
  total_itens: number;
  total_duplicados: number;
  total_pendentes: number;
  tem_duplicados: boolean;
  duplicados: BelaPedDuplicidadeItem[];
  duplicados_pendentes: BelaPedDuplicidadeItem[];
  livres: string[];
  fontes: Record<string, string>;
}

export interface BelaPedDuplicidadeModalProps {
  aberto: boolean;
  relatorio: BelaPedDuplicidadeRelatorio | null;
  enviando: boolean;
  onCancelar: () => void;
  onConfirmar: (eansForcados: string[]) => void;
}

const formatarDataBR = (iso: string | null) => {
  if (!iso) return '—';
  const partes = String(iso).slice(0, 10).split('-');
  if (partes.length !== 3) return String(iso);
  return `${partes[2]}/${partes[1]}/${partes[0]}`;
};

const rotuloStatus = (status: string) =>
  status === 'em_transito' ? 'A caminho' : status === 'recem_chegado' ? 'Chegou recentemente' : 'Livre';

const rotuloMatch = (matchTipo: string | null) =>
  matchTipo === 'equivalente'
    ? 'Equivalente'
    : matchTipo === 'regra_ja_pedido'
      ? 'Marcado como já pedido'
      : 'Mesmo EAN';

/**
 * Modal de alerta de duplicidade (Fase 4 — Issue #37).
 *
 * Os itens duplicados começam DESMARCADOS: por padrão eles NÃO entram no
 * carrinho. O comprador marca só os que quer forçar mesmo assim e confirma;
 * os demais são removidos da montagem pelo backend.
 */
const BelaPedDuplicidadeModal: React.FC<BelaPedDuplicidadeModalProps> = ({
  aberto,
  relatorio,
  enviando,
  onCancelar,
  onConfirmar
}) => {
  const [selecionados, setSelecionados] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (aberto) setSelecionados(new Set());
  }, [aberto]);

  if (!aberto || !relatorio) return null;

  const pendentes = relatorio.duplicados_pendentes || relatorio.duplicados || [];

  const alternar = (ean: string) => {
    setSelecionados((anterior) => {
      const proximo = new Set(anterior);
      if (proximo.has(ean)) proximo.delete(ean);
      else proximo.add(ean);
      return proximo;
    });
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-[#0b1322] border border-amber-800/80 rounded-2xl max-w-2xl w-full p-6 shadow-2xl space-y-4 animate-scaleUp max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-amber-950 text-amber-400 border border-amber-700/60">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-black uppercase text-white">Itens já pedidos ou recém-chegados</h3>
              <span className="text-xs text-slate-400 font-medium">
                Janela de {relatorio.janela_dias} dias (desde {formatarDataBR(relatorio.janela_inicio)}).
                Os itens abaixo já estão cobertos — por padrão eles não entram no carrinho.
              </span>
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

        {relatorio.fontes?.digifarma === 'indisponivel' && (
          <p className="text-xs text-amber-300/90 bg-amber-950/50 border border-amber-800/50 rounded-lg px-3 py-2">
            Aviso: não foi possível consultar as notas no Digifarma — a verificação usou só os pedidos e NFs do Belinha.
          </p>
        )}

        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase text-slate-400 border-b border-slate-700/60">
              <th className="whitespace-nowrap py-2 pr-2 w-8">Forçar</th>
              <th className="whitespace-nowrap py-2 pr-2">Produto</th>
              <th className="whitespace-nowrap py-2 pr-2">Situação</th>
              <th className="whitespace-nowrap py-2 pr-2">Evidência</th>
              <th className="whitespace-nowrap py-2 text-right">Qtd. pedida</th>
            </tr>
          </thead>
          <tbody>
            {pendentes.map((item) => (
              <tr key={item.ean} className="border-b border-slate-800/60 align-top">
                <td className="py-2 pr-2">
                  <input
                    type="checkbox"
                    checked={selecionados.has(item.ean)}
                    onChange={() => alternar(item.ean)}
                    disabled={enviando}
                    title="Forçar este item mesmo assim"
                    className="w-4 h-4 accent-amber-500 cursor-pointer"
                  />
                </td>
                <td className="py-2 pr-2">
                  <div className="text-slate-100 font-medium leading-tight">{item.descricao || item.ean}</div>
                  <div className="text-xs text-slate-400">EAN {item.ean}</div>
                </td>
                <td className="py-2 pr-2 whitespace-nowrap">
                  <span
                    className={
                      item.status === 'em_transito'
                        ? 'inline-flex items-center gap-1 text-xs font-bold text-sky-300'
                        : 'inline-flex items-center gap-1 text-xs font-bold text-emerald-300'
                    }
                  >
                    {item.status === 'em_transito' ? <Truck className="w-3.5 h-3.5" /> : <PackageCheck className="w-3.5 h-3.5" />}
                    {rotuloStatus(item.status)}
                  </span>
                  <div className="text-xs text-slate-400">{rotuloMatch(item.match_tipo)}</div>
                </td>
                <td className="py-2 pr-2 text-xs text-slate-300 leading-snug">
                  {item.distribuidora ? <div>{item.distribuidora}</div> : null}
                  {item.data ? <div>{formatarDataBR(item.data)}</div> : null}
                  {item.numero_nf ? <div>NF {item.numero_nf}</div> : null}
                  {item.numero_pedido_portal ? <div>Pedido portal {item.numero_pedido_portal}</div> : null}
                  {!item.distribuidora && !item.data && !item.numero_nf ? <span>—</span> : null}
                </td>
                <td className="py-2 text-right text-slate-100 whitespace-nowrap">
                  {item.quantidade_encontrada != null ? Number(item.quantidade_encontrada) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <p className="text-xs text-slate-400 leading-relaxed">
          {selecionados.size === 0
            ? 'Nenhum item marcado: ao confirmar, só os itens livres entram no carrinho e os duplicados ficam de fora.'
            : `${selecionados.size} ${selecionados.size === 1 ? 'item marcado' : 'itens marcados'} para entrar no carrinho mesmo assim; os demais duplicados ficam de fora.`}
        </p>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancelar}
            disabled={enviando}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Cancelar montagem
          </button>
          <button
            type="button"
            onClick={() => onConfirmar([...selecionados])}
            disabled={enviando}
            title="Confirmar montagem com os itens marcados (os demais duplicados ficam de fora)"
            className="px-4 py-2 rounded-xl bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 text-white text-sm font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-2"
          >
            <CheckCircle2 className="w-4 h-4" />
            {enviando ? 'Montando...' : 'Confirmar montagem'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default BelaPedDuplicidadeModal;
