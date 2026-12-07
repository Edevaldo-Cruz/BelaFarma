import React, { useState, useEffect, useCallback } from 'react';
import {
  PiggyBank,
  TrendingDown,
  TrendingUp,
  DollarSign,
  RefreshCw,
  Download,
  Search,
  Building2,
  Calendar,
  ShieldCheck,
  Filter
} from 'lucide-react';
import {
  ResponsiveContainer,
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend
} from 'recharts';
import { useToast } from '../ToastContext';

interface ItemEconomiaRetro {
  cabNotaId: number;
  dataEmissao: string;
  mesRef: string;
  notaFiscal: string;
  fornecedor: string;
  produtoId: number;
  ean: string;
  descricao: string;
  qtd: number;
  precoPago: number;
  subtotalPago: number;
  precoAnterior: number;
  subtotalAnterior: number;
  dataAnterior: string;
  fornecedorAnterior: string;
  notaAnterior: string;
  diffUnit: number;
  economiaLote: number;
  pctVar: number;
  status: 'ECONOMIA' | 'REAJUSTE' | 'IGUAL';
}

interface ResumoRetro {
  totalComprado: number;
  totalSeFosseAnterior: number;
  economiaBruta: number;
  reajustesBrutos: number;
  saldoLiquido: number;
  saldoPct: number;
  totalItensComparados: number;
  qtdMaisBaratos: number;
  qtdIguais: number;
  qtdMaisCaros: number;
  qtdExpurgadosEmbalagem: number;
  qtdSemHistoricoAnterior: number;
}

interface MesEvolucao {
  mes: string;
  comprado: number;
  economiaBruta: number;
  reajustes: number;
  saldoLiquido: number;
  qtdItens: number;
}

interface RankDist {
  fornecedor: string;
  comprado: number;
  economiaBruta: number;
  reajustes: number;
  saldoLiquido: number;
  qtdItens: number;
  qtdEconomias: number;
  qtdReajustes: number;
  pctSaldo: number;
}

const getAuthHeaders = (): Record<string, string> => {
  const token = localStorage.getItem('token') || localStorage.getItem('belinha_token') || '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
};

const fmtBRL = (v: number | null | undefined) =>
  `R$ ${Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const fmtDataBR = (iso: string | null | undefined) => {
  if (!iso || iso.length < 10) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};

const toIso = (dt: Date) => {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export const BelaPedEconomiaRetroativaTab: React.FC<{ theme?: 'light' | 'dark' }> = ({ theme = 'dark' }) => {
  const { addToast } = useToast();
  const isDark = theme === 'dark';

  const hojeIso = toIso(new Date());
  const d90 = new Date();
  d90.setDate(d90.getDate() - 90);

  const [dataInicio, setDataInicio] = useState<string>(toIso(d90));
  const [dataFim, setDataFim] = useState<string>(hojeIso);
  const [presetAtivo, setPresetAtivo] = useState<string>('90d');
  const [distribuidora, setDistribuidora] = useState<string>('TODAS');
  const [tipo, setTipo] = useState<'TODOS' | 'ECONOMIA' | 'REAJUSTE'>('TODOS');
  const [busca, setBusca] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);

  const [resumo, setResumo] = useState<ResumoRetro | null>(null);
  const [evolucao, setEvolucao] = useState<MesEvolucao[]>([]);
  const [ranking, setRanking] = useState<RankDist[]>([]);
  const [distribuidoras, setDistribuidoras] = useState<string[]>([]);
  const [itens, setItens] = useState<ItemEconomiaRetro[]>([]);
  const [totalFiltrados, setTotalFiltrados] = useState<number>(0);

  const carregarDados = useCallback(async (forcar = false) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        dataInicio,
        dataFim,
        distribuidora,
        tipo,
        busca,
        limite: '400'
      });
      if (forcar) params.append('forcar', 'true');

      const res = await fetch(`/api/belaped/economia-retroativa?${params.toString()}`, {
        headers: getAuthHeaders()
      });
      if (!res.ok) throw new Error('Falha ao consultar economia retroativa no Digifarma.');
      const data = await res.json();
      if (!data?.success) throw new Error(data?.error || 'Erro desconhecido.');

      setResumo(data.resumo || null);
      setEvolucao(data.evolucaoMensal || []);
      setRanking(data.rankingDistribuidoras || []);
      setDistribuidoras(data.distribuidorasDisponiveis || []);
      setItens(data.itens || []);
      setTotalFiltrados(data.totalItensFiltrados || 0);
    } catch (err: any) {
      addToast(err.message || 'Erro ao carregar economia retroativa.', 'error');
    } finally {
      setLoading(false);
    }
  }, [dataInicio, dataFim, distribuidora, tipo, busca, addToast]);

  useEffect(() => {
    carregarDados(false);
  }, [carregarDados]);

  const aplicarPreset = (dias: number, tag: string) => {
    const fim = new Date();
    const ini = new Date();
    ini.setDate(ini.getDate() - dias);
    setPresetAtivo(tag);
    setDataInicio(toIso(ini));
    setDataFim(toIso(fim));
  };

  const exportarCSV = () => {
    if (itens.length === 0) {
      addToast('Nenhum item para exportar.', 'info');
      return;
    }
    const header = [
      'Data NF', 'NF', 'Distribuidora', 'EAN', 'Produto', 'Qtd',
      'Preco Pago', 'Preco Anterior', 'Data Anterior', 'Forn Anterior',
      'Economia Lote (R$)', 'Variacao (%)', 'Status'
    ].join(';');
    const linhas = itens.map(it => [
      fmtDataBR(it.dataEmissao),
      it.notaFiscal,
      `"${it.fornecedor.replace(/"/g, '""')}"`,
      it.ean,
      `"${it.descricao.replace(/"/g, '""')}"`,
      it.qtd,
      it.precoPago.toFixed(2).replace('.', ','),
      it.precoAnterior.toFixed(2).replace('.', ','),
      fmtDataBR(it.dataAnterior),
      `"${(it.fornecedorAnterior || '').replace(/"/g, '""')}"`,
      it.economiaLote.toFixed(2).replace('.', ','),
      it.pctVar.toFixed(1).replace('.', ','),
      it.status
    ].join(';'));

    const csv = '\uFEFF' + [header, ...linhas].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `economia-real-compras-${dataInicio}_a_${dataFim}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    addToast(`Exportado CSV com ${itens.length} itens!`, 'success');
  };

  const saldoPositivo = (resumo?.saldoLiquido || 0) >= 0;

  return (
    <div className={`space-y-4 ${isDark ? 'text-slate-100' : 'text-slate-800'}`}>
      {/* Cabeçalho e Filtros de Período */}
      <div className={`rounded-xl border p-4 space-y-3 ${isDark ? 'bg-slate-900/80 border-slate-800' : 'bg-white border-slate-200'}`}>
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <PiggyBank className="w-5 h-5 text-emerald-400" />
              <h2 className="text-lg font-bold">Economia Real nas Compras (Retroativo por NF)</h2>
            </div>
            <p className={`text-xs mt-0.5 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
              Compara cada item das Notas Fiscais de Entrada do Digifarma com a compra imediatamente anterior do mesmo produto (expurgando automaticamente distorções de embalagem).
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={exportarCSV}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
                isDark ? 'border-slate-700 hover:bg-slate-800 text-slate-200' : 'border-slate-300 hover:bg-slate-100 text-slate-700'
              }`}
            >
              <Download className="w-3.5 h-3.5" />
              Exportar CSV
            </button>
            <button
              type="button"
              onClick={() => carregarDados(true)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Recalcular
            </button>
          </div>
        </div>

        {/* Barra de presets + datas + filtros */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/70">
          <div className="inline-flex items-center gap-1">
            {[
              { tag: '30d', label: '30 dias', dias: 30 },
              { tag: '90d', label: '90 dias', dias: 90 },
              { tag: '180d', label: '6 meses', dias: 180 },
              { tag: '365d', label: '1 ano', dias: 365 }
            ].map(p => (
              <button
                key={p.tag}
                type="button"
                onClick={() => aplicarPreset(p.dias, p.tag)}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer transition-colors ${
                  presetAtivo === p.tag
                    ? 'bg-cyan-600 text-white'
                    : isDark
                      ? 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center gap-1.5 text-xs">
            <Calendar className="w-3.5 h-3.5 text-slate-400" />
            <input
              type="date"
              value={dataInicio}
              onChange={(e) => { setPresetAtivo('custom'); setDataInicio(e.target.value); }}
              className={`px-2 py-1 rounded-md border text-xs ${isDark ? 'bg-slate-800 border-slate-700 text-slate-100' : 'bg-white border-slate-300'}`}
            />
            <span className="text-slate-400">até</span>
            <input
              type="date"
              value={dataFim}
              onChange={(e) => { setPresetAtivo('custom'); setDataFim(e.target.value); }}
              className={`px-2 py-1 rounded-md border text-xs ${isDark ? 'bg-slate-800 border-slate-700 text-slate-100' : 'bg-white border-slate-300'}`}
            />
          </div>

          <select
            value={distribuidora}
            onChange={(e) => setDistribuidora(e.target.value)}
            className={`px-2.5 py-1 rounded-md border text-xs max-w-[220px] ${isDark ? 'bg-slate-800 border-slate-700 text-slate-100' : 'bg-white border-slate-300'}`}
          >
            <option value="TODAS">Todas as Distribuidoras</option>
            {distribuidoras.map(d => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>

          <div className="inline-flex items-center gap-1">
            {(['TODOS', 'ECONOMIA', 'REAJUSTE'] as const).map(t => (
              <button
                key={t}
                type="button"
                onClick={() => setTipo(t)}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                  tipo === t
                    ? t === 'ECONOMIA' ? 'bg-emerald-600 text-white' : t === 'REAJUSTE' ? 'bg-rose-600 text-white' : 'bg-slate-600 text-white'
                    : isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-700'
                }`}
              >
                {t === 'TODOS' ? 'Todos' : t === 'ECONOMIA' ? 'Só Economias' : 'Só Reajustes'}
              </button>
            ))}
          </div>

          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Buscar produto, EAN ou NF..."
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              className={`w-full pl-8 pr-3 py-1 rounded-md border text-xs ${isDark ? 'bg-slate-800 border-slate-700 text-slate-100 placeholder:text-slate-500' : 'bg-white border-slate-300'}`}
            />
          </div>
        </div>
      </div>

      {/* 4 Cards Executivos */}
      {resumo && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className={`rounded-xl border p-3.5 ${isDark ? 'bg-slate-900/80 border-slate-800' : 'bg-white border-slate-200'}`}>
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>Total Comprado (Comparável)</span>
              <DollarSign className="w-4 h-4 text-cyan-400" />
            </div>
            <div className="text-xl font-black mt-1 tabular-nums">{fmtBRL(resumo.totalComprado)}</div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              {resumo.totalItensComparados} itens • {resumo.qtdExpurgadosEmbalagem} emb. expurgadas
            </div>
          </div>

          <div className={`rounded-xl border p-3.5 ${isDark ? 'bg-slate-900/80 border-emerald-500/30' : 'bg-emerald-50/50 border-emerald-200'}`}>
            <div className="flex items-center justify-between text-xs text-emerald-400">
              <span>Economia Bruta (Mais Baratos)</span>
              <TrendingDown className="w-4 h-4" />
            </div>
            <div className="text-xl font-black mt-1 text-emerald-400 tabular-nums">
              {fmtBRL(resumo.economiaBruta)}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              {resumo.qtdMaisBaratos} itens comprados mais baratos
            </div>
          </div>

          <div className={`rounded-xl border p-3.5 ${isDark ? 'bg-slate-900/80 border-rose-500/30' : 'bg-rose-50/50 border-rose-200'}`}>
            <div className="flex items-center justify-between text-xs text-rose-400">
              <span>Reajustes de Tabela (Subiram)</span>
              <TrendingUp className="w-4 h-4" />
            </div>
            <div className="text-xl font-black mt-1 text-rose-400 tabular-nums">
              {fmtBRL(resumo.reajustesBrutos)}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              {resumo.qtdMaisCaros} itens com alta • {resumo.qtdIguais} iguais
            </div>
          </div>

          <div className={`rounded-xl border p-3.5 ${
            saldoPositivo
              ? isDark ? 'bg-emerald-950/40 border-emerald-500/50' : 'bg-emerald-50 border-emerald-300'
              : isDark ? 'bg-rose-950/40 border-rose-500/50' : 'bg-rose-50 border-rose-300'
          }`}>
            <div className="flex items-center justify-between text-xs">
              <span className={saldoPositivo ? 'text-emerald-300 font-semibold' : 'text-rose-300 font-semibold'}>
                Saldo Líquido Real
              </span>
              <ShieldCheck className={`w-4 h-4 ${saldoPositivo ? 'text-emerald-400' : 'text-rose-400'}`} />
            </div>
            <div className={`text-xl font-black mt-1 tabular-nums ${saldoPositivo ? 'text-emerald-400' : 'text-rose-400'}`}>
              {saldoPositivo ? '+' : ''}{fmtBRL(resumo.saldoLiquido)}
            </div>
            <div className={`text-[11px] mt-0.5 font-semibold ${saldoPositivo ? 'text-emerald-300' : 'text-rose-300'}`}>
              {saldoPositivo ? `Economia líquida de ${resumo.saldoPct}%` : `Aumento líquido de ${Math.abs(resumo.saldoPct)}%`}
            </div>
          </div>
        </div>
      )}

      {/* Gráfico Evolução Mensal + Ranking Distribuidoras */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className={`lg:col-span-7 rounded-xl border p-4 ${isDark ? 'bg-slate-900/80 border-slate-800' : 'bg-white border-slate-200'}`}>
          <h3 className="text-sm font-bold mb-3">Evolução Mensal — Economia vs. Reajustes (R$)</h3>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={evolucao}>
                <CartesianGrid strokeDasharray="3 3" stroke={isDark ? '#1e293b' : '#e2e8f0'} />
                <XAxis dataKey="mes" stroke={isDark ? '#94a3b8' : '#64748b'} fontSize={11} />
                <YAxis stroke={isDark ? '#94a3b8' : '#64748b'} fontSize={11} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: isDark ? '#0f172a' : '#ffffff',
                    borderColor: isDark ? '#334155' : '#cbd5e1',
                    fontSize: '12px'
                  }}
                  formatter={(v: any) => fmtBRL(Number(v))}
                />
                <Legend wrapperStyle={{ fontSize: '11px' }} />
                <Bar dataKey="economiaBruta" name="Economia Bruta" fill="#10b981" radius={[4, 4, 0, 0]} />
                <Bar dataKey="reajustes" name="Reajustes" fill="#f43f5e" radius={[4, 4, 0, 0]} />
                <Line type="monotone" dataKey="saldoLiquido" name="Saldo Líquido" stroke="#38bdf8" strokeWidth={2.5} dot={{ r: 4 }} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className={`lg:col-span-5 rounded-xl border overflow-hidden flex flex-col ${isDark ? 'bg-slate-900/80 border-slate-800' : 'bg-white border-slate-200'}`}>
          <div className={`px-4 py-3 border-b flex items-center justify-between ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
            <div className="flex items-center gap-1.5">
              <Building2 className="w-4 h-4 text-cyan-400" />
              <h3 className="text-sm font-bold">Ranking por Distribuidora</h3>
            </div>
            {distribuidora !== 'TODAS' && (
              <button
                type="button"
                onClick={() => setDistribuidora('TODAS')}
                className="text-[11px] text-cyan-400 hover:underline cursor-pointer"
              >
                Limpar filtro
              </button>
            )}
          </div>
          <div className="overflow-y-auto max-h-64">
            <table className="w-full text-xs">
              <thead>
                <tr className={`border-b text-[10px] uppercase ${isDark ? 'bg-slate-950/60 border-slate-800 text-slate-400' : 'bg-slate-50 border-slate-200 text-slate-500'}`}>
                  <th className="py-2 px-3 text-left whitespace-nowrap">Distribuidora</th>
                  <th className="py-2 px-2 text-right whitespace-nowrap">Comprado</th>
                  <th className="py-2 px-3 text-right whitespace-nowrap">Saldo Líq.</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${isDark ? 'divide-slate-800/70' : 'divide-slate-100'}`}>
                {ranking.slice(0, 15).map(r => (
                  <tr
                    key={r.fornecedor}
                    onClick={() => setDistribuidora(r.fornecedor === distribuidora ? 'TODAS' : r.fornecedor)}
                    className={`cursor-pointer ${
                      distribuidora === r.fornecedor
                        ? 'bg-cyan-500/15'
                        : isDark ? 'hover:bg-slate-800/50' : 'hover:bg-slate-50'
                    }`}
                  >
                    <td className="py-2 px-3 max-w-[180px]">
                      <div className="font-semibold truncate" title={r.fornecedor}>{r.fornecedor}</div>
                      <div className="text-[10px] text-slate-400">{r.qtdEconomias} econ. • {r.qtdReajustes} reaj.</div>
                    </td>
                    <td className="py-2 px-2 text-right whitespace-nowrap tabular-nums text-slate-300">
                      {fmtBRL(r.comprado)}
                    </td>
                    <td className={`py-2 px-3 text-right whitespace-nowrap font-bold tabular-nums ${r.saldoLiquido >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {r.saldoLiquido >= 0 ? '+' : ''}{fmtBRL(r.saldoLiquido)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Tabela Detalhada de Alta Densidade */}
      <div className={`rounded-xl border overflow-hidden ${isDark ? 'bg-slate-900/80 border-slate-800' : 'bg-white border-slate-200'}`}>
        <div className={`px-4 py-2.5 border-b flex items-center justify-between text-xs ${isDark ? 'border-slate-800 text-slate-400' : 'border-slate-200 text-slate-500'}`}>
          <span className="inline-flex items-center gap-1.5 font-semibold">
            <Filter className="w-3.5 h-3.5 text-cyan-400" />
            Exibindo {itens.length} de {totalFiltrados} itens (ordenados por maior impacto em R$)
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className={`border-b text-[11px] uppercase tracking-wider ${isDark ? 'bg-slate-950/60 border-slate-800 text-slate-400' : 'bg-slate-50 border-slate-200 text-slate-500'}`}>
                <th className="py-2 px-3 text-left whitespace-nowrap">Data / NF</th>
                <th className="py-2 px-3 text-left whitespace-nowrap">Produto / Metadados</th>
                <th className="py-2 px-2.5 text-right whitespace-nowrap">Qtd</th>
                <th className="py-2 px-2.5 text-right whitespace-nowrap">Pago</th>
                <th className="py-2 px-2.5 text-right whitespace-nowrap">Anterior</th>
                <th className="py-2 px-2.5 text-right whitespace-nowrap">Var %</th>
                <th className="py-2 px-3 text-right whitespace-nowrap">Economia / Reajuste</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${isDark ? 'divide-slate-800/70' : 'divide-slate-100'}`}>
              {loading && itens.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">Calculando histórico real de compras no Digifarma...</td>
                </tr>
              ) : itens.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">Nenhum item encontrado para os filtros selecionados.</td>
                </tr>
              ) : (
                itens.map((it, idx) => (
                  <tr key={`${it.cabNotaId}-${it.produtoId}-${idx}`} className={isDark ? 'hover:bg-slate-800/40' : 'hover:bg-slate-50'}>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <div className="font-semibold tabular-nums">{fmtDataBR(it.dataEmissao)}</div>
                      <div className="text-[10px] text-slate-400">NF {it.notaFiscal || '—'}</div>
                    </td>
                    <td className="py-2 px-3 max-w-[340px]">
                      <div className="font-semibold truncate" title={it.descricao}>{it.descricao}</div>
                      <div className="inline-flex items-center gap-1.5 text-[10px] text-slate-400 truncate max-w-full">
                        <span>{it.ean || 'S/EAN'}</span>
                        <span>•</span>
                        <span className="truncate max-w-[140px]" title={it.fornecedor}>{it.fornecedor}</span>
                        <span>•</span>
                        <span>Ant.: {fmtDataBR(it.dataAnterior)}</span>
                      </div>
                    </td>
                    <td className="py-2 px-2.5 text-right whitespace-nowrap tabular-nums">{it.qtd}</td>
                    <td className="py-2 px-2.5 text-right whitespace-nowrap font-semibold tabular-nums">{fmtBRL(it.precoPago)}</td>
                    <td className="py-2 px-2.5 text-right whitespace-nowrap tabular-nums text-slate-400">{fmtBRL(it.precoAnterior)}</td>
                    <td className={`py-2 px-2.5 text-right whitespace-nowrap font-semibold tabular-nums ${
                      it.pctVar < 0 ? 'text-emerald-400' : it.pctVar > 0 ? 'text-rose-400' : 'text-slate-400'
                    }`}>
                      {it.pctVar > 0 ? '+' : ''}{it.pctVar.toFixed(1)}%
                    </td>
                    <td className={`py-2 px-3 text-right whitespace-nowrap font-bold tabular-nums ${
                      it.economiaLote > 0 ? 'text-emerald-400' : it.economiaLote < 0 ? 'text-rose-400' : 'text-slate-400'
                    }`}>
                      {it.economiaLote > 0 ? '+' : ''}{fmtBRL(it.economiaLote)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
