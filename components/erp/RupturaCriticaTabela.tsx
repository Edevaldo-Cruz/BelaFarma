import React, { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  AlertOctagon,
  Clock,
  Download,
  RefreshCw,
  PackageX
} from 'lucide-react';
import { useToast } from '../ToastContext';

type Severidade = 'RUPTURA_TOTAL' | 'CRITICO_3D' | 'ATENCAO_7D';
type Curva = 'A' | 'B' | 'C' | 'TODAS';
type SeveridadeFiltro = Severidade | 'TODAS';

interface RupturaItem {
  produtoId: number;
  descricao: string;
  ean: string;
  curvaAbc: string;
  estoqueAtual: number;
  vendaMediaDiaria: number;
  coberturaDias: number;
  estoqueSeguranca: number;
  estoqueMinimoCalculado: number;
  precoVenda: number;
  perdaDiariaEstimada: number;
  severidade: Severidade;
}

interface RupturaResumo {
  rupturaTotal: number;
  critico3d: number;
  atencao7d: number;
  perdaDiariaTotal: number;
}

interface RupturaResposta {
  success: boolean;
  itens: RupturaItem[];
  total: number;
  resumo: RupturaResumo;
  atualizadoEm: string | null;
  error?: string;
}

const SEVERIDADE_ROTULO: Record<Severidade, string> = {
  RUPTURA_TOTAL: 'Ruptura total',
  CRITICO_3D: 'Crítico ≤ 3d',
  ATENCAO_7D: 'Atenção ≤ 7d'
};

const SEVERIDADE_ESTILO: Record<Severidade, string> = {
  RUPTURA_TOTAL: 'bg-red-500/15 text-red-300 border-red-500/30',
  CRITICO_3D: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
  ATENCAO_7D: 'bg-yellow-500/15 text-yellow-300 border-yellow-500/30'
};

function formatarMoeda(valor: number): string {
  return valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatarNumero(valor: number, casas = 2): string {
  return valor.toLocaleString('pt-BR', {
    minimumFractionDigits: casas,
    maximumFractionDigits: casas
  });
}

/**
 * RupturaCriticaTabela — Issue #14
 *
 * Tabela compacta de alta densidade com os produtos de alto giro em
 * ruptura crítica (Curva A/B), alimentada por
 * GET /api/erp/estoque/ruptura-critica. Filtros por curva e severidade,
 * ordenação por perda diária estimada e exportação CSV via blob.
 * Sem alert(): avisos vão por toast.
 */
export const RupturaCriticaTabela: React.FC = () => {
  const { addToast } = useToast();
  const [itens, setItens] = useState<RupturaItem[]>([]);
  const [resumo, setResumo] = useState<RupturaResumo | null>(null);
  const [total, setTotal] = useState(0);
  const [atualizadoEm, setAtualizadoEm] = useState<string | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [curva, setCurva] = useState<Curva>('A');
  const [severidade, setSeveridade] = useState<SeveridadeFiltro>('TODAS');

  const carregar = useCallback(async () => {
    setCarregando(true);
    try {
      const params = new URLSearchParams({
        curva,
        severidade,
        limit: '100'
      });
      const res = await fetch(`/api/erp/estoque/ruptura-critica?${params.toString()}`);
      const data: RupturaResposta = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Falha ao carregar ruptura crítica.');
      }
      setItens(data.itens || []);
      setResumo(data.resumo || null);
      setTotal(data.total || 0);
      setAtualizadoEm(data.atualizadoEm || null);
    } catch (err) {
      console.error('[Ruptura Crítica] Erro ao carregar:', err);
      addToast('Erro ao carregar ruptura crítica de estoque.', 'error');
    } finally {
      setCarregando(false);
    }
  }, [curva, severidade, addToast]);

  useEffect(() => {
    carregar();
  }, [carregar]);

  const exportarCSV = () => {
    if (itens.length === 0) {
      addToast('Nenhum item para exportar.', 'warning');
      return;
    }
    const headers = [
      'Produto_ID',
      'Descricao',
      'EAN',
      'Curva',
      'Severidade',
      'Estoque_Atual',
      'Venda_Media_Diaria',
      'Cobertura_Dias',
      'Estoque_Seguranca',
      'Preco_Venda',
      'Perda_Diaria_Estimada'
    ];
    const rows = itens.map((item) => [
      item.produtoId,
      `"${item.descricao.replace(/"/g, '""')}"`,
      `"${item.ean}"`,
      item.curvaAbc,
      item.severidade,
      item.estoqueAtual,
      formatarNumero(item.vendaMediaDiaria, 4).replace(',', '.'),
      formatarNumero(item.coberturaDias).replace(',', '.'),
      formatarNumero(item.estoqueSeguranca).replace(',', '.'),
      formatarNumero(item.precoVenda).replace(',', '.'),
      formatarNumero(item.perdaDiariaEstimada).replace(',', '.')
    ].join(';'));

    const csvContent = '\uFEFF' + [headers.join(';'), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute(
      'download',
      `Ruptura_Critica_Curva_${curva}_${new Date().toISOString().slice(0, 10)}.csv`
    );
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    addToast('Planilha exportada com sucesso!', 'success');
  };

  return (
    <div className="bg-slate-950/90 border border-slate-800 rounded-3xl p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-3 justify-between mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <PackageX className="w-5 h-5 text-red-400 shrink-0" />
          <h2 className="text-base font-semibold text-slate-100 truncate">
            Ruptura Crítica — Curva A/B
          </h2>
          {resumo && (
            <span className="text-xs text-slate-400 whitespace-nowrap">
              {total} {total === 1 ? 'item' : 'itens'} · perda estimada{' '}
              {formatarMoeda(resumo.perdaDiariaTotal)}/dia
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-xs text-slate-400">
            Curva
            <select
              value={curva}
              onChange={(e) => setCurva(e.target.value as Curva)}
              className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-100"
            >
              <option value="A">A</option>
              <option value="B">B</option>
              <option value="C">C</option>
              <option value="TODAS">Todas</option>
            </select>
          </label>
          <label className="flex items-center gap-1 text-xs text-slate-400">
            Severidade
            <select
              value={severidade}
              onChange={(e) => setSeveridade(e.target.value as SeveridadeFiltro)}
              className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-100"
            >
              <option value="TODAS">Todas</option>
              <option value="RUPTURA_TOTAL">Ruptura total</option>
              <option value="CRITICO_3D">Crítico ≤ 3d</option>
              <option value="ATENCAO_7D">Atenção ≤ 7d</option>
            </select>
          </label>
          <button
            type="button"
            onClick={carregar}
            disabled={carregando}
            title="Atualizar lista"
            className="p-1.5 rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${carregando ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={exportarCSV}
            title="Exportar CSV"
            className="flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-700 text-xs text-slate-200 hover:bg-slate-800"
          >
            <Download className="w-4 h-4" />
            CSV
          </button>
        </div>
      </div>

      {resumo && (
        <div className="flex flex-wrap gap-2 mb-3">
          <span className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-full border bg-red-500/15 text-red-300 border-red-500/30">
            <AlertOctagon className="w-3.5 h-3.5" />
            Ruptura total: {resumo.rupturaTotal}
          </span>
          <span className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-full border bg-orange-500/15 text-orange-300 border-orange-500/30">
            <AlertTriangle className="w-3.5 h-3.5" />
            Crítico ≤ 3d: {resumo.critico3d}
          </span>
          <span className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-full border bg-yellow-500/15 text-yellow-300 border-yellow-500/30">
            <Clock className="w-3.5 h-3.5" />
            Atenção ≤ 7d: {resumo.atencao7d}
          </span>
          {atualizadoEm && (
            <span className="text-xs text-slate-500 self-center">
              Cache atualizado em {atualizadoEm}
            </span>
          )}
        </div>
      )}

      {carregando && itens.length === 0 ? (
        <p className="text-sm text-slate-400 py-6 text-center">Carregando ruptura crítica…</p>
      ) : itens.length === 0 ? (
        <p className="text-sm text-slate-400 py-6 text-center">
          Nenhum produto em ruptura crítica para os filtros selecionados.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-slate-400 border-b border-slate-800">
                <th className="whitespace-nowrap px-2 py-1.5 font-medium">Produto</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium text-center">Curva</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium text-center">Severidade</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium text-right">Estoque</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium text-right">VMD</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium text-right">Cobertura (dias)</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium text-right">Est. segurança</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium text-right">Preço venda</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium text-right">Perda/dia</th>
              </tr>
            </thead>
            <tbody>
              {itens.map((item) => (
                <tr
                  key={item.produtoId}
                  className="border-b border-slate-800/60 hover:bg-slate-900/60"
                >
                  <td className="px-2 py-1.5 max-w-[320px] truncate" title={item.descricao}>
                    <span className="text-slate-100">{item.descricao}</span>
                    {item.ean && (
                      <span className="text-slate-500 text-xs ml-2">{item.ean}</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-center text-slate-300">
                    {item.curvaAbc}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-center">
                    <span
                      className={`inline-block text-xs px-2 py-0.5 rounded-full border ${SEVERIDADE_ESTILO[item.severidade]}`}
                    >
                      {SEVERIDADE_ROTULO[item.severidade]}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-slate-100">
                    {formatarNumero(item.estoqueAtual, 0)}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-slate-300">
                    {formatarNumero(item.vendaMediaDiaria)}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-slate-300">
                    {formatarNumero(item.coberturaDias, 1)}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-slate-300">
                    {formatarNumero(item.estoqueSeguranca, 0)}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-slate-300">
                    {formatarMoeda(item.precoVenda)}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums font-medium text-red-300">
                    {formatarMoeda(item.perdaDiariaEstimada)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

export default RupturaCriticaTabela;
