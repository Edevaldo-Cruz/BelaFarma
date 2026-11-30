import React, { useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  FileUp,
  Globe,
  Layers,
  ListPlus,
  Loader2,
  RefreshCw,
  Search,
  ShoppingCart,
  Trash2,
  XCircle,
} from 'lucide-react';

export interface CotacaoExternaOferta {
  portal: string;
  preco: number;
  precoSemSt?: number;
  lab?: string;
  val?: string;
  linha?: string;
  estPortal?: number;
  fatorEmbalagem?: number;
}

export interface CotacaoExternaItem {
  ean: string;
  eanChave?: string;
  produto: string;
  apresentacao?: string;
  grupo: string;
  tipo: 'MEDICAMENTO' | 'PERFUMARIA' | string;
  subtipo?: string;
  c1?: boolean;
  est: number;
  v30: number;
  v90: number;
  giroMensal: number;
  sug: number;
  cmv: number;
  ult: number;
  refCost: number;
  prVenda: number;
  ultimaCompraData?: string | null;
  ultimaCompraFornecedor?: string | null;
  cadastradoNaLoja?: boolean;
  notaOrigem?: string;
  ofertas: CotacaoExternaOferta[];
}

export interface CotacaoExternaDecisao {
  comprar: boolean;
  portalIndex: number;
  qtd: number;
  obs: string;
}

export interface CotacaoExternaSessaoResumo {
  id: string;
  titulo: string;
  origem: string;
  descricao: string;
  criadoEm: string;
  atualizadoEm: string;
  portaisResumo: Record<string, number>;
  totalItens: number;
  totalSelecionados: number;
  totalValorSelecionado: number;
}

export interface CotacaoExternaSessaoDetalhe {
  id: string;
  titulo: string;
  origem: string;
  descricao: string;
  criadoEm: string;
  atualizadoEm: string;
  portaisResumo: Record<string, number>;
  itens: CotacaoExternaItem[];
}

interface RobotCartState {
  emAndamento: boolean;
  atual: number;
  total: number;
  sucessos: number;
  erros: number;
  doneMsg?: string;
}

export interface CotacaoListaPortalStatus {
  status: 'aguardando' | 'buscando' | 'concluido' | 'erro' | 'cancelado';
  termosProcessados: number;
  totalTermos: number;
  ofertas: number;
  erro: string | null;
}

export interface CotacaoListaJobState {
  id: string;
  status: 'em_andamento' | 'concluida' | 'erro' | 'cancelada';
  termos: string[];
  modo: 'nova' | 'mesclar';
  titulo: string;
  portaisStatus: Record<string, CotacaoListaPortalStatus>;
  sessaoIdGerada: string | null;
  totalItensEncontrados: number;
  erro: string | null;
}

interface Props {
  sessoes: CotacaoExternaSessaoResumo[];
  sessaoAtiva: CotacaoExternaSessaoDetalhe | null;
  decisoes: Record<string, CotacaoExternaDecisao>;
  loading: boolean;
  recotando: boolean;
  cotacaoListaJob: CotacaoListaJobState | null;
  iniciandoCotacaoLista: boolean;
  approvedFaltasEanKeys: Set<string>;
  robotStates: Record<string, RobotCartState>;
  portalHasRobot: (portal: string) => boolean;
  onSelecionarSessao: (id: string) => void;
  onImportarSessao: (payload: any) => Promise<void>;
  onExcluirSessao: (id: string) => Promise<void>;
  onRecarregar: () => void;
  onRecotarSessao: () => void;
  onIniciarCotacaoLista: (payload: {
    texto: string;
    titulo: string;
    modo: 'nova' | 'mesclar';
    portais: string[];
  }) => Promise<void>;
  onCancelarCotacaoLista: (jobId: string) => void;
  onUpdateDecisao: (ean: string, patch: Partial<CotacaoExternaDecisao>, debounceObs?: boolean) => void;
  onUpdateDecisoesLote: (nextMap: Record<string, CotacaoExternaDecisao>) => void;
  onRequestCartPortalExterna: (portal: string) => void;
  onRequestCartAllExterna: () => void;
  onCopyExternaSelecionados: () => void;
}

const fmtBRL = (val: number) =>
  Number(val || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function formatarDataCurta(dataIso?: string | null): string {
  if (!dataIso) return '';
  const m = String(dataIso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1].slice(2)}`;
  try {
    return new Date(dataIso).toLocaleDateString('pt-BR');
  } catch {
    return String(dataIso);
  }
}

export function normalizeExternaEanKey(ean?: string | null): string {
  const digits = String(ean || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.replace(/^0+/, '') || digits;
}

const EXEMPLO_JSON_IMPORT = `{
  "titulo": "Minha Lista de Cotação",
  "origem": "Antigravity",
  "itens": [
    {
      "ean": "7891150101630",
      "produto": "KIT SEDA SHAMPOO 300ML+COND 190ML",
      "grupo": "Perfumaria",
      "distribuidora": "Distrimed",
      "preco_cotado": 13.36,
      "qtd": 2,
      "observacao": "Opcional"
    }
  ]
}`;

export const TriagemCotacaoExternaTab: React.FC<Props> = ({
  sessoes,
  sessaoAtiva,
  decisoes,
  loading,
  recotando,
  cotacaoListaJob,
  iniciandoCotacaoLista,
  approvedFaltasEanKeys,
  robotStates,
  portalHasRobot,
  onSelecionarSessao,
  onImportarSessao,
  onExcluirSessao,
  onRecarregar,
  onRecotarSessao,
  onIniciarCotacaoLista,
  onCancelarCotacaoLista,
  onUpdateDecisao,
  onUpdateDecisoesLote,
  onRequestCartPortalExterna,
  onRequestCartAllExterna,
  onCopyExternaSelecionados,
}) => {
  const [filterGrupo, setFilterGrupo] = useState<string>('TODOS');
  const [filterStatus, setFilterStatus] = useState<string>('TODOS');
  const [filterPortal, setFilterPortal] = useState<string>('TODOS');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [showAllRows, setShowAllRows] = useState<boolean>(false);

  const [importTitulo, setImportTitulo] = useState<string>('');
  const [importJsonText, setImportJsonText] = useState<string>('');
  const [importError, setImportError] = useState<string>('');
  const [importando, setImportando] = useState<boolean>(false);
  const [excluindo, setExcluindo] = useState<boolean>(false);

  // Painel de Cotar Lista de Produtos de Uma Vez
  const [painelListaAberto, setPainelListaAberto] = useState<boolean>(true);
  const [listaTexto, setListaTexto] = useState<string>('');
  const [listaTitulo, setListaTitulo] = useState<string>('');
  const [listaModo, setListaModo] = useState<'nova' | 'mesclar'>('nova');
  const [listaPortais, setListaPortais] = useState<string[]>(['Distrimed', 'DPC', 'MG Med', 'Divimed', 'Oriente']);

  const linhasValidasCount = useMemo(() => {
    return listaTexto
      .split(/\r?\n/)
      .map((l) => l.replace(/^[\s\-•*·\d.)]+(?=[a-zA-ZÀ-ÿ0-9])/, '').trim())
      .filter((l) => l.length >= 2).length;
  }, [listaTexto]);

  const toggleListaPortal = (portal: string) => {
    setListaPortais((prev) =>
      prev.includes(portal) ? (prev.length > 1 ? prev.filter((p) => p !== portal) : prev) : [...prev, portal]
    );
  };

  const handleSubmitCotarLista = async (e: React.FormEvent) => {
    e.preventDefault();
    if (linhasValidasCount === 0 || iniciandoCotacaoLista || cotacaoListaJob?.status === 'em_andamento') return;
    await onIniciarCotacaoLista({
      texto: listaTexto,
      titulo: listaTitulo,
      modo: listaModo === 'mesclar' && sessaoAtiva ? 'mesclar' : 'nova',
      portais: listaPortais,
    });
  };

  const importDialogRef = useRef<HTMLDialogElement | null>(null);
  const deleteDialogRef = useRef<HTMLDialogElement | null>(null);

  const itens = sessaoAtiva?.itens || [];

  const getSelectedOffer = (it: CotacaoExternaItem): CotacaoExternaOferta | null => {
    if (!it.ofertas?.length) return null;
    const dec = decisoes[it.ean];
    return it.ofertas[dec?.portalIndex || 0] || it.ofertas[0];
  };

  // Grupos dinâmicos da sessão ativa
  const gruposDisponiveis = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const it of itens) {
      const g = it.grupo || 'Geral';
      counts[g] = (counts[g] || 0) + 1;
    }
    return Object.entries(counts)
      .map(([grupo, count]) => ({ grupo, count }))
      .sort((a, b) => a.grupo.localeCompare(b.grupo, undefined, { numeric: true }));
  }, [itens]);

  // Portais cotados na sessão ativa + selecionados por portal
  const portaisResumoAtivo = useMemo(() => {
    const counts: Record<string, { cotados: number; selecionados: number; un: number; total: number }> = {};

    for (const it of itens) {
      const dec = decisoes[it.ean];
      const offer = getSelectedOffer(it);
      const seenInItem = new Set<string>();

      for (const o of it.ofertas || []) {
        if (!o.portal || seenInItem.has(o.portal)) continue;
        seenInItem.add(o.portal);
        if (!counts[o.portal]) counts[o.portal] = { cotados: 0, selecionados: 0, un: 0, total: 0 };
        counts[o.portal].cotados += 1;
      }

      if (dec?.comprar && offer) {
        if (!counts[offer.portal]) counts[offer.portal] = { cotados: 0, selecionados: 0, un: 0, total: 0 };
        counts[offer.portal].selecionados += 1;
        counts[offer.portal].un += Math.max(1, dec.qtd || 1);
        counts[offer.portal].total += Number(offer.preco || 0) * Math.max(1, dec.qtd || 1);
      }
    }

    return Object.entries(counts)
      .map(([portal, st]) => ({ portal, ...st }))
      .sort((a, b) => b.selecionados - a.selecionados || b.cotados - a.cotados);
  }, [itens, decisoes]);

  // Resumo da lista externa ativa
  const listaSummary = useMemo(() => {
    let selecionados = 0;
    let totalUn = 0;
    let totalValor = 0;
    let totalEco = 0;

    for (const it of itens) {
      const dec = decisoes[it.ean];
      const offer = getSelectedOffer(it);
      if (dec?.comprar && offer) {
        const qtd = Math.max(1, dec.qtd || 1);
        selecionados += 1;
        totalUn += qtd;
        totalValor += offer.preco * qtd;
        if (it.refCost > 0) {
          totalEco += (it.refCost - offer.preco) * qtd;
        }
      }
    }

    return { selecionados, totalUn, totalValor, totalEco };
  }, [itens, decisoes]);

  // Itens filtrados
  const visibleItems = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();

    return itens.filter((it) => {
      if (filterGrupo !== 'TODOS' && (it.grupo || 'Geral') !== filterGrupo) return false;

      if (filterPortal !== 'TODOS' && !it.ofertas.some((o) => o.portal === filterPortal)) return false;

      const dec = decisoes[it.ean];
      const offer = getSelectedOffer(it);

      if (filterStatus === 'COMPRAR' && !dec?.comprar) return false;
      if (filterStatus === 'NAO_COMPRAR' && dec?.comprar) return false;
      if (filterStatus === 'MULTIPLAS_OFERTAS' && (it.ofertas?.length || 0) < 2) return false;
      if (filterStatus === 'ESTOQUE_BAIXO' && it.est > 0) return false;
      if (filterStatus === 'COM_GIRO' && it.v30 <= 0 && it.giroMensal <= 0) return false;
      if (filterStatus === 'ECONOMIA') {
        if (!offer || !(it.refCost > 0) || offer.preco > it.refCost) return false;
      }

      if (q) {
        const hay = [
          it.produto,
          it.ean,
          it.grupo,
          it.notaOrigem,
          dec?.obs || '',
          ...it.ofertas.map((o) => `${o.portal} ${o.lab || ''}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [itens, decisoes, filterGrupo, filterPortal, filterStatus, searchTerm]);

  const MAX_INITIAL_ROWS = 120;
  const displayedItems = showAllRows ? visibleItems : visibleItems.slice(0, MAX_INITIAL_ROWS);

  const handleSelecionarVisiveis = () => {
    if (visibleItems.length === 0) return;
    const next: Record<string, CotacaoExternaDecisao> = { ...decisoes };
    for (const it of visibleItems) {
      if (!it.ofertas.length) continue;
      const cur = next[it.ean] || { comprar: false, portalIndex: 0, qtd: Math.max(1, it.sug || 1), obs: it.notaOrigem || '' };
      next[it.ean] = { ...cur, comprar: true };
    }
    onUpdateDecisoesLote(next);
  };

  const handleSelecionarEconomicos = () => {
    const next: Record<string, CotacaoExternaDecisao> = { ...decisoes };
    for (const it of itens) {
      const cur = next[it.ean] || { comprar: false, portalIndex: 0, qtd: Math.max(1, it.sug || 1), obs: it.notaOrigem || '' };
      const offer = it.ofertas[cur.portalIndex || 0] || it.ofertas[0];
      if (offer && it.refCost > 0 && offer.preco <= it.refCost) {
        next[it.ean] = { ...cur, comprar: true };
      } else {
        next[it.ean] = { ...cur, comprar: false };
      }
    }
    onUpdateDecisoesLote(next);
  };

  const handleDesmarcarTodos = () => {
    const next: Record<string, CotacaoExternaDecisao> = { ...decisoes };
    for (const it of itens) {
      const cur = next[it.ean] || { comprar: false, portalIndex: 0, qtd: Math.max(1, it.sug || 1), obs: it.notaOrigem || '' };
      next[it.ean] = { ...cur, comprar: false };
    }
    onUpdateDecisoesLote(next);
  };

  const handleAbrirImportar = () => {
    setImportTitulo('');
    setImportJsonText('');
    setImportError('');
    importDialogRef.current?.showModal();
  };

  const handleConfirmarImportacao = async (e: React.FormEvent) => {
    e.preventDefault();
    setImportError('');
    let parsed: any;
    try {
      parsed = JSON.parse(importJsonText);
    } catch {
      setImportError('JSON inválido. Verifique a formatação e tente novamente.');
      return;
    }

    const payload = Array.isArray(parsed)
      ? { titulo: importTitulo.trim() || `Cotação Importada ${new Date().toLocaleDateString('pt-BR')}`, itens: parsed }
      : {
          ...parsed,
          titulo: importTitulo.trim() || parsed?.titulo || `Cotação Importada ${new Date().toLocaleDateString('pt-BR')}`,
        };

    if (!Array.isArray(payload.itens) || payload.itens.length === 0) {
      setImportError('O JSON precisa conter um array "itens" com pelo menos 1 produto.');
      return;
    }

    setImportando(true);
    try {
      await onImportarSessao(payload);
      importDialogRef.current?.close();
    } catch (err: any) {
      setImportError(err?.message || 'Erro ao importar lista.');
    } finally {
      setImportando(false);
    }
  };

  const handleConfirmarExclusao = async () => {
    if (!sessaoAtiva) return;
    setExcluindo(true);
    try {
      await onExcluirSessao(sessaoAtiva.id);
      deleteDialogRef.current?.close();
    } finally {
      setExcluindo(false);
    }
  };

  const anyRobotRunning = portaisResumoAtivo.some(
    (p) => p.selecionados > 0 && portalHasRobot(p.portal) && robotStates[p.portal]?.emAndamento
  );

  const jobEmAndamento = cotacaoListaJob?.status === 'em_andamento';
  const jobPortaisEntries = Object.entries(cotacaoListaJob?.portaisStatus || {});
  const jobTotalPassos = jobPortaisEntries.reduce((acc, [, s]) => acc + (s.totalTermos || 1), 0);
  const jobPassosFeitos = jobPortaisEntries.reduce((acc, [, s]) => acc + (s.termosProcessados || 0), 0);

  return (
    <div className="space-y-4">
      {/* Espaço para Colar / Digitar Lista de Produtos e Cotar de Uma Vez */}
      <section
        aria-label="Cotar lista de produtos em lote"
        className="bg-[var(--bf-card-bg)] border border-[var(--bf-card-border)] rounded-xl p-3.5 shadow-sm space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ListPlus className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <h2 className="text-xs font-bold text-slate-800 dark:text-slate-100">
              Cotar Lista de Produtos de Uma Vez
            </h2>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Digite ou cole 1 produto ou EAN por linha para cotar automaticamente nas distribuidoras
            </span>
          </div>
          <button
            type="button"
            onClick={() => setPainelListaAberto((v) => !v)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold cursor-pointer"
          >
            {painelListaAberto ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            {painelListaAberto ? 'Ocultar' : 'Abrir Lista'}
          </button>
        </div>

        {painelListaAberto && (
          <form onSubmit={handleSubmitCotarLista} className="space-y-3">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
              <div className="lg:col-span-7 space-y-1">
                <textarea
                  rows={4}
                  value={listaTexto}
                  disabled={jobEmAndamento}
                  onChange={(e) => setListaTexto(e.target.value)}
                  placeholder={'Cole ou digite 1 produto ou EAN por linha, exemplo:\naparelho venus\ntalco herbissimo\nshampoo seda\n7891010256746'}
                  className="w-full p-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs leading-relaxed disabled:opacity-60"
                />
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span className="tabular-nums font-semibold">
                    {linhasValidasCount} {linhasValidasCount === 1 ? 'produto/EAN' : 'produtos/EANs'} pronto(s) para cotar (máx. 50)
                  </span>
                  {listaTexto.trim() && !jobEmAndamento && (
                    <button
                      type="button"
                      onClick={() => setListaTexto('')}
                      className="text-red-600 dark:text-red-400 hover:underline font-semibold cursor-pointer"
                    >
                      Limpar campo
                    </button>
                  )}
                </div>
              </div>

              <div className="lg:col-span-5 flex flex-col justify-between gap-2.5">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex rounded-lg border border-slate-300 dark:border-slate-700 p-0.5 bg-slate-100 dark:bg-slate-800">
                      <button
                        type="button"
                        disabled={jobEmAndamento}
                        onClick={() => setListaModo('nova')}
                        className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                          listaModo === 'nova'
                            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Criar nova lista
                      </button>
                      <button
                        type="button"
                        disabled={jobEmAndamento || !sessaoAtiva}
                        onClick={() => setListaModo('mesclar')}
                        className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer disabled:opacity-45 ${
                          listaModo === 'mesclar'
                            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Adicionar na lista atual
                      </button>
                    </div>
                  </div>

                  {listaModo === 'nova' && (
                    <input
                      type="text"
                      value={listaTitulo}
                      disabled={jobEmAndamento}
                      onChange={(e) => setListaTitulo(e.target.value)}
                      placeholder="Nome da nova lista (opcional, ex: Pedido Perfumaria 30/11)"
                      className="w-full h-8 px-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs"
                    />
                  )}

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Portais:</span>
                    {['Distrimed', 'DPC', 'MG Med', 'Divimed', 'Oriente'].map((portal) => {
                      const active = listaPortais.includes(portal);
                      return (
                        <button
                          key={portal}
                          type="button"
                          disabled={jobEmAndamento}
                          onClick={() => toggleListaPortal(portal)}
                          aria-pressed={active}
                          className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border cursor-pointer transition-colors ${
                            active
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700'
                          }`}
                        >
                          {portal}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={linhasValidasCount === 0 || iniciandoCotacaoLista || jobEmAndamento}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer shadow-xs disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    {iniciandoCotacaoLista || jobEmAndamento ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Globe className="w-4 h-4" />
                    )}
                    {jobEmAndamento
                      ? `Cotando lista (${jobPassosFeitos}/${jobTotalPassos || 1})...`
                      : `Cotar ${linhasValidasCount > 0 ? `${linhasValidasCount} Item(ns)` : 'Lista'} de Uma Vez`}
                  </button>

                  {jobEmAndamento && cotacaoListaJob && (
                    <button
                      type="button"
                      onClick={() => onCancelarCotacaoLista(cotacaoListaJob.id)}
                      className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 text-xs font-bold cursor-pointer"
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      Cancelar
                    </button>
                  )}
                </div>
              </div>
            </div>

            {jobEmAndamento && cotacaoListaJob && (
              <div className="p-2.5 rounded-lg bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-blue-800 dark:text-blue-200 inline-flex items-center gap-1.5">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Cotando {cotacaoListaJob.termos.length} item(ns) ao vivo nas distribuidoras...
                  </span>
                  <span className="tabular-nums text-blue-700 dark:text-blue-300 font-semibold">
                    {jobPassosFeitos}/{jobTotalPassos || 1} consultas
                  </span>
                </div>
                <progress
                  className="triagem-progress w-full"
                  max={Math.max(1, jobTotalPassos)}
                  value={jobPassosFeitos}
                />
                <div className="flex flex-wrap gap-1.5">
                  {jobPortaisEntries.map(([portal, st]) => (
                    <span
                      key={portal}
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold tabular-nums ${
                        st.status === 'concluido'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200'
                          : st.status === 'erro'
                          ? 'bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300'
                          : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {portal}: {st.termosProcessados}/{st.totalTermos} ({st.ofertas} ofertas)
                    </span>
                  ))}
                </div>
              </div>
            )}
          </form>
        )}
      </section>

      {/* Barra de Seleção de Listas / Histórico + Importar */}
      <section
        aria-label="Listas de cotações externas"
        className="bg-[var(--bf-card-bg)] border border-[var(--bf-card-border)] rounded-xl p-3.5 shadow-sm space-y-3"
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
            <label htmlFor="externa-sessao-select" className="text-xs font-bold text-slate-700 dark:text-slate-200 whitespace-nowrap inline-flex items-center gap-1.5">
              <Layers className="w-4 h-4 text-red-600 dark:text-red-400" />
              Lista de Cotação:
            </label>
            <select
              id="externa-sessao-select"
              value={sessaoAtiva?.id || ''}
              onChange={(e) => {
                setFilterGrupo('TODOS');
                setFilterPortal('TODOS');
                setShowAllRows(false);
                onSelecionarSessao(e.target.value);
              }}
              className="h-9 flex-1 min-w-[260px] max-w-2xl px-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-semibold"
            >
              {sessoes.length === 0 ? (
                <option value="">Nenhuma lista externa cadastrada</option>
              ) : (
                sessoes.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.titulo} ({s.totalItens} itens · {s.totalSelecionados} sel. · {formatarDataCurta(s.atualizadoEm)})
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {sessaoAtiva && (
              <button
                type="button"
                disabled={recotando || loading}
                onClick={onRecotarSessao}
                title="Recotar ao vivo os preços desta lista na Distrimed, DPC, MG Med, Divimed e Oriente"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer shadow-xs disabled:opacity-50"
              >
                {recotando ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Globe className="w-3.5 h-3.5" />}
                {recotando ? 'Recotando Portais...' : 'Atualizar Cotação (Portais)'}
              </button>
            )}

            <button
              type="button"
              onClick={onRecarregar}
              disabled={recotando}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Recarregar
            </button>

            <button
              type="button"
              onClick={handleAbrirImportar}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50 text-xs font-semibold cursor-pointer"
            >
              <FileUp className="w-3.5 h-3.5" />
              Importar JSON
            </button>

            {sessaoAtiva && (
              <button
                type="button"
                onClick={() => deleteDialogRef.current?.showModal()}
                title="Excluir lista selecionada"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40 text-xs font-semibold cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Excluir Lista
              </button>
            )}
          </div>
        </div>

        {sessaoAtiva && (
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 pt-2.5 border-t border-slate-200 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <span className="font-bold text-slate-800 dark:text-slate-100 tabular-nums">
                Lista: {listaSummary.selecionados} sel. ({listaSummary.totalUn} un) ·{' '}
                <span className="text-blue-700 dark:text-blue-400">{fmtBRL(listaSummary.totalValor)}</span>
              </span>
              {listaSummary.selecionados > 0 && (
                <span
                  className={`font-semibold tabular-nums ${
                    listaSummary.totalEco >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {listaSummary.totalEco >= 0
                    ? `Economia ref. últ. compra: ${fmtBRL(listaSummary.totalEco)}`
                    : `Variação ref. últ. compra: +${fmtBRL(Math.abs(listaSummary.totalEco))}`}
                </span>
              )}
              {sessaoAtiva.descricao && (
                <span className="text-slate-500 dark:text-slate-400">{sessaoAtiva.descricao}</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {portaisResumoAtivo
                .filter((p) => p.selecionados > 0 && portalHasRobot(p.portal))
                .map((p) => {
                  const rState = robotStates[p.portal];
                  return (
                    <button
                      key={p.portal}
                      type="button"
                      disabled={Boolean(rState?.emAndamento)}
                      onClick={() => onRequestCartPortalExterna(p.portal)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      {rState?.emAndamento ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ShoppingCart className="w-3.5 h-3.5" />
                      )}
                      Carrinho {p.portal} ({p.selecionados}) · {fmtBRL(p.total)}
                    </button>
                  );
                })}

              {portaisResumoAtivo.filter((p) => p.selecionados > 0 && portalHasRobot(p.portal)).length > 1 && (
                <button
                  type="button"
                  disabled={anyRobotRunning}
                  onClick={onRequestCartAllExterna}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  <ShoppingCart className="w-3.5 h-3.5" />
                  Colocar Todos nos Carrinhos
                </button>
              )}

              <button
                type="button"
                disabled={listaSummary.selecionados === 0}
                onClick={onCopyExternaSelecionados}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold cursor-pointer disabled:opacity-45"
              >
                <Copy className="w-3.5 h-3.5" />
                Copiar Selecionados
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Barra de Filtros + Ações em Lote */}
      {sessaoAtiva && (
        <section
          aria-label="Filtros da cotação externa"
          className="bg-[var(--bf-card-bg)] border border-[var(--bf-card-border)] rounded-xl p-3.5 space-y-2.5 shadow-sm"
        >
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filtrar por grupo ou categoria"
                value={filterGrupo}
                onChange={(e) => {
                  setFilterGrupo(e.target.value);
                  setShowAllRows(false);
                }}
                className="h-9 max-w-[260px] px-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-medium"
              >
                <option value="TODOS">Todos os grupos ({itens.length})</option>
                {gruposDisponiveis.map((g) => (
                  <option key={g.grupo} value={g.grupo}>
                    {g.grupo} ({g.count})
                  </option>
                ))}
              </select>

              <select
                aria-label="Filtrar por situação"
                value={filterStatus}
                onChange={(e) => {
                  setFilterStatus(e.target.value);
                  setShowAllRows(false);
                }}
                className="h-9 px-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-medium"
              >
                <option value="TODOS">Todas as situações</option>
                <option value="COMPRAR">Somente selecionados p/ comprar</option>
                <option value="NAO_COMPRAR">Não selecionados</option>
                <option value="ECONOMIA">Mais baratos/empate que últ. compra</option>
                <option value="MULTIPLAS_OFERTAS">Cotados em 2+ distribuidoras</option>
                <option value="ESTOQUE_BAIXO">Estoque zerado/negativo na loja</option>
                <option value="COM_GIRO">Com vendas nos últimos 30 dias</option>
              </select>

              <button
                type="button"
                onClick={handleSelecionarEconomicos}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 text-xs font-semibold cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Só Abaixo/Empate Últ. Compra
              </button>

              <button
                type="button"
                onClick={handleSelecionarVisiveis}
                disabled={visibleItems.length === 0}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold cursor-pointer disabled:opacity-45"
              >
                Selecionar visíveis ({visibleItems.length})
              </button>

              <button
                type="button"
                onClick={handleDesmarcarTodos}
                disabled={listaSummary.selecionados === 0}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold cursor-pointer disabled:opacity-45"
              >
                Desmarcar todos
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 sm:flex-initial">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  aria-label="Buscar na cotação externa"
                  value={searchTerm}
                  onChange={(e) => {
                    setSearchTerm(e.target.value);
                    setShowAllRows(false);
                  }}
                  placeholder="Buscar produto, EAN, grupo ou lab..."
                  className="h-9 w-full sm:w-64 pl-8 pr-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs"
                />
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap tabular-nums">
                {visibleItems.length} de {itens.length} itens
              </span>
            </div>
          </div>

          {portaisResumoAtivo.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                Distribuidoras nesta lista:
              </span>
              <button
                type="button"
                aria-pressed={filterPortal === 'TODOS'}
                onClick={() => setFilterPortal('TODOS')}
                className={`px-2.5 py-1 rounded-full text-xs font-semibold border cursor-pointer transition-colors ${
                  filterPortal === 'TODOS'
                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                    : 'bg-slate-50 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                }`}
              >
                Todas ({itens.length})
              </button>
              {portaisResumoAtivo.map((p) => {
                const active = filterPortal === p.portal;
                return (
                  <button
                    key={p.portal}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilterPortal(active ? 'TODOS' : p.portal)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border cursor-pointer transition-colors ${
                      active
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'bg-slate-50 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    <span>{p.portal}</span>
                    <span className={`px-1.5 rounded-full text-xs tabular-nums ${active ? 'bg-blue-500 text-white' : 'bg-slate-200 dark:bg-slate-700'}`}>
                      {p.cotados}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Tabela de Alta Densidade */}
      <div tabIndex={0} role="region" aria-label="Tabela de itens da cotação externa" className="triagem-table-wrapper shadow-sm">
        <table className="triagem-table text-xs">
          <thead>
            <tr>
              <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-left w-24">
                Comprar
              </th>
              <th scope="col" className="col-produto whitespace-nowrap px-3 py-2.5 text-left">
                Produto / Estoque &amp; Giro Digifarma
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-right w-32">
                Últ. Compra
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-left min-w-[270px]">
                Distribuidora &amp; Preço (1 clique)
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-right w-20">
                Qtd
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-right w-28">
                Subtotal
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-left min-w-[250px]">
                Observação / Nota
              </th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={7} className="p-8 text-center text-xs text-slate-500">
                  <span className="inline-flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Carregando lista de cotação externa...
                  </span>
                </td>
              </tr>
            ) : !sessaoAtiva ? (
              <tr>
                <td colSpan={7} className="p-8 text-center text-xs text-slate-500">
                  Nenhuma lista de cotação selecionada. Clique em <strong>Importar JSON</strong> ou peça ao Antigravity para enviar uma cotação.
                </td>
              </tr>
            ) : displayedItems.length === 0 ? (
              <tr>
                <td colSpan={7} className="p-8 text-center text-xs text-slate-500">
                  Nenhum produto encontrado para os filtros atuais.
                </td>
              </tr>
            ) : (
              displayedItems.map((it) => {
                const dec = decisoes[it.ean] || {
                  comprar: false,
                  portalIndex: 0,
                  qtd: Math.max(1, it.sug || 1),
                  obs: it.notaOrigem || '',
                };
                const offer = getSelectedOffer(it);
                const hasOffer = (it.ofertas?.length || 0) > 0;
                const sub = dec.comprar && offer ? offer.preco * dec.qtd : 0;
                const eanKey = normalizeExternaEanKey(it.eanChave || it.ean);
                const jaEmFaltas = Boolean(eanKey && approvedFaltasEanKeys.has(eanKey));

                let ecoNode: React.ReactNode = <span className="text-xs text-slate-400">—</span>;
                if (offer && it.refCost > 0) {
                  const diff = offer.preco - it.refCost;
                  const pct = (diff / it.refCost) * 100;
                  if (diff <= -0.01) {
                    ecoNode = (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300 text-xs font-semibold tabular-nums">
                        {pct.toFixed(0)}% vs últ.
                      </span>
                    );
                  } else if (diff <= it.refCost * 0.05) {
                    ecoNode = (
                      <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 text-xs font-semibold tabular-nums">
                        Empate
                      </span>
                    );
                  } else {
                    ecoNode = (
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 text-xs font-semibold tabular-nums">
                        +{pct.toFixed(0)}% vs últ.
                      </span>
                    );
                  }
                }

                return (
                  <tr
                    key={it.ean}
                    className={dec.comprar ? 'triagem-row-selected' : 'triagem-row-excluded'}
                  >
                    <td className="px-3 py-2">
                      <label className="inline-flex items-center gap-2 cursor-pointer select-none font-semibold whitespace-nowrap">
                        <input
                          type="checkbox"
                          checked={dec.comprar}
                          disabled={!hasOffer}
                          onChange={(e) => onUpdateDecisao(it.ean, { comprar: e.target.checked })}
                          className="w-4 h-4 accent-red-600 cursor-pointer"
                        />
                        <span>{dec.comprar ? 'Pedir' : 'Fora'}</span>
                      </label>
                    </td>

                    <th scope="row" className="col-produto px-3 py-2 text-left font-normal">
                      <div className="font-bold leading-snug">{it.produto}</div>
                      <div className="mt-0.5 inline-flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-medium text-slate-700 dark:text-slate-300">
                          {it.grupo || 'Geral'}
                        </span>
                        <span className="font-mono">{it.ean}</span>
                        <span>·</span>
                        <span className={it.est <= 0 && it.cadastradoNaLoja ? 'text-red-600 dark:text-red-400 font-bold' : 'font-semibold'}>
                          Est: {it.cadastradoNaLoja ? it.est : '—'}
                        </span>
                        <span>·</span>
                        <span className="tabular-nums">V30d: {it.v30}</span>
                        {it.c1 && (
                          <span className="px-1.5 py-0.2 rounded bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300 font-semibold">
                            C1
                          </span>
                        )}
                        {jaEmFaltas && (
                          <span className="px-1.5 py-0.2 rounded bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 font-semibold">
                            Já em Faltas
                          </span>
                        )}
                      </div>
                    </th>

                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                      <div className="font-semibold">{it.refCost > 0 ? fmtBRL(it.refCost) : '—'}</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[140px] ml-auto" title={it.ultimaCompraFornecedor || ''}>
                        {it.ultimaCompraData
                          ? `${formatarDataCurta(it.ultimaCompraData)}${it.ultimaCompraFornecedor ? ` · ${it.ultimaCompraFornecedor.split(' ')[0]}` : ''}`
                          : it.prVenda > 0
                          ? `Vnd ${fmtBRL(it.prVenda)}`
                          : 'Sem histórico'}
                      </div>
                    </td>

                    <td className="px-3 py-2">
                      {hasOffer && offer ? (
                        <div className="space-y-1">
                          <div className="flex flex-wrap gap-1.5">
                            {it.ofertas.map((o, idx) => {
                              const isSelected = dec.comprar && idx === dec.portalIndex;
                              const isHighlighted = filterPortal !== 'TODOS' && o.portal === filterPortal;
                              return (
                                <button
                                  key={`${o.portal}-${idx}`}
                                  type="button"
                                  aria-pressed={isSelected}
                                  onClick={() => onUpdateDecisao(it.ean, { comprar: true, portalIndex: idx })}
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-semibold tabular-nums cursor-pointer transition-colors ${
                                    isSelected
                                      ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                                      : isHighlighted
                                      ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-400'
                                      : idx === 0
                                      ? 'bg-emerald-50/70 dark:bg-emerald-950/30 text-slate-800 dark:text-slate-200 border-emerald-300 dark:border-emerald-800 hover:bg-emerald-100'
                                      : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-100'
                                  }`}
                                >
                                  {isSelected && <Check className="w-3 h-3 shrink-0" />}
                                  <span>{o.portal}</span>
                                  <span>·</span>
                                  <span>{fmtBRL(o.preco)}</span>
                                </button>
                              );
                            })}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {ecoNode}
                            {offer.lab && <span className="text-[11px] text-slate-500 dark:text-slate-400">{offer.lab}</span>}
                            {offer.fatorEmbalagem && offer.fatorEmbalagem > 1 && (
                              <span className="text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                                Emb. c/{offer.fatorEmbalagem}
                              </span>
                            )}
                          </div>
                        </div>
                      ) : (
                        <span className="text-slate-400">Sem ofertas</span>
                      )}
                    </td>

                    <td className="px-3 py-2 text-right tabular-nums">
                      <input
                        type="number"
                        min={1}
                        max={999}
                        disabled={!hasOffer || !dec.comprar}
                        aria-label={`Quantidade de ${it.produto}`}
                        value={dec.qtd}
                        onChange={(e) =>
                          onUpdateDecisao(it.ean, { qtd: Math.max(1, parseInt(e.target.value, 10) || 1) })
                        }
                        className="w-16 h-8 px-2 text-right rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold tabular-nums disabled:opacity-50"
                      />
                    </td>

                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap font-bold">
                      {dec.comprar && offer ? fmtBRL(sub) : <span className="text-slate-400 font-normal">—</span>}
                    </td>

                    <td className="px-3 py-2">
                      <input
                        type="text"
                        aria-label={`Observação de ${it.produto}`}
                        value={dec.obs}
                        onChange={(e) => onUpdateDecisao(it.ean, { obs: e.target.value }, true)}
                        placeholder={it.notaOrigem || 'Observação opcional...'}
                        className="w-full h-8 px-2.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs"
                      />
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {!showAllRows && visibleItems.length > MAX_INITIAL_ROWS && (
        <div className="flex items-center justify-center pt-1">
          <button
            type="button"
            onClick={() => setShowAllRows(true)}
            className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-[var(--bf-card-bg)] hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-bold cursor-pointer"
          >
            Exibir todos os {visibleItems.length} itens filtrados (mostrando {MAX_INITIAL_ROWS})
          </button>
        </div>
      )}

      {/* Modal Importar JSON */}
      <dialog
        ref={importDialogRef}
        className="triagem-modal triagem-modal-sm"
        aria-labelledby="externa-import-title"
        {...({ closedby: 'any' } as any)}
      >
        <form onSubmit={handleConfirmarImportacao}>
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900">
            <h1 id="externa-import-title" className="text-base font-bold">
              Importar Lista de Cotação (JSON)
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Os itens serão enriquecidos automaticamente com estoque, giro e última compra do Digifarma.
            </p>
          </div>
          <div className="p-5 space-y-3 text-xs">
            <div>
              <label htmlFor="import-titulo-input" className="block font-bold mb-1">
                Título da Lista (opcional se já estiver no JSON)
              </label>
              <input
                id="import-titulo-input"
                type="text"
                value={importTitulo}
                onChange={(e) => setImportTitulo(e.target.value)}
                placeholder="Ex: Cotação Perfumaria 30/11"
                className="w-full h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
              />
            </div>
            <div>
              <label htmlFor="import-json-textarea" className="block font-bold mb-1">
                Conteúdo JSON
              </label>
              <textarea
                id="import-json-textarea"
                rows={9}
                required
                value={importJsonText}
                onChange={(e) => setImportJsonText(e.target.value)}
                placeholder={EXEMPLO_JSON_IMPORT}
                className="w-full p-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 font-mono text-[11px]"
              />
            </div>
            {importError && (
              <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 font-semibold">
                {importError}
              </div>
            )}
          </div>
          <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => importDialogRef.current?.close()}
              className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={importando}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
            >
              {importando && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Salvar e Carregar Lista
            </button>
          </div>
        </form>
      </dialog>

      {/* Modal Confirmar Exclusão de Lista */}
      <dialog
        ref={deleteDialogRef}
        className="triagem-modal triagem-modal-sm"
        aria-labelledby="externa-delete-title"
        {...({ closedby: 'any' } as any)}
      >
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900">
          <h1 id="externa-delete-title" className="text-base font-bold">
            Excluir Lista de Cotação
          </h1>
        </div>
        <div className="p-5 text-xs space-y-2">
          <p>
            Tem certeza que deseja excluir a lista <strong>{sessaoAtiva?.titulo}</strong>?
          </p>
          <p className="text-slate-500 dark:text-slate-400">
            As marcações e observações salvas nesta lista serão removidas permanentemente do histórico.
          </p>
        </div>
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => deleteDialogRef.current?.close()}
            className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={excluindo}
            onClick={handleConfirmarExclusao}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            {excluindo && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Excluir Definitivamente
          </button>
        </div>
      </dialog>
    </div>
  );
};
