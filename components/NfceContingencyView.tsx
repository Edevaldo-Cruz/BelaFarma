import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Receipt,
  RefreshCw,
  Send,
  Wrench,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  Pencil,
  KeyRound,
  Search,
  Sparkles,
  X,
  Save,
  Clock,
  Info,
  FolderSync,
} from 'lucide-react';

interface NfceItem {
  itemVendaId: number;
  produtoId: number;
  produto: string;
  codBarras: string;
  ncm: string;
  cest: string;
  quantidade: number;
  precoVenda: number;
  gtinValid: boolean;
  ncmValid: boolean;
}

interface NfceDiagnostico {
  code: string;
  label: string;
  severity: 'error' | 'warning' | 'info';
  autoFixable: boolean;
  hint: string;
}

interface NfceRecord {
  nfceId: number;
  nfId: number;
  vendaId: number;
  status: string;
  chave: string;
  recibo: string;
  protocolo: string;
  dataOperacao: string | null;
  dataEnvio: string | null;
  dataAutorizacao: string | null;
  erro: string;
  tentativas: number;
  valorTotal: number;
  cpf: string;
  cancelada: boolean;
  diagnostico: NfceDiagnostico;
  itens: NfceItem[];
}

interface NfceSummary {
  online: boolean;
  contingencyCount: number;
  rejected7dCount: number;
  invalidEanCount: number;
  digifarmaMonitor?: {
    ENVIA_CTG_IP?: string;
    ENVIA_CTG_DATA?: string;
    AMBIENTE?: string;
  } | null;
  xmlMirror?: {
    available: boolean;
    baseDir?: string;
    reason?: string;
  };
  belinha?: {
    lastRunAt?: string | null;
    lastAutoFixedEans?: number;
    lastRequeuedNotes?: number;
  };
}

interface ToastState {
  type: 'success' | 'error' | 'info';
  message: string;
}

interface NfceContingencyViewProps {
  onCountChange?: (count: number) => void;
}

export const NfceContingencyView: React.FC<NfceContingencyViewProps> = ({ onCountChange }) => {
  const [statusFilter, setStatusFilter] = useState<'T' | 'P' | 'ALL' | 'A'>('T');
  const [search, setSearch] = useState('');
  const [notas, setNotas] = useState<NfceRecord[]>([]);
  const [summary, setSummary] = useState<NfceSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  // Modal de edição de produto
  const [editingItem, setEditingItem] = useState<NfceItem | null>(null);
  const [editCodBarras, setEditCodBarras] = useState('');
  const [editNcm, setEditNcm] = useState('');
  const [editCest, setEditCest] = useState('');

  // Modal de restaurar chave/recibo (duplicidade)
  const [restoringNote, setRestoringNote] = useState<NfceRecord | null>(null);
  const [restoreChave, setRestoreChave] = useState('');
  const [restoreRecibo, setRestoreRecibo] = useState('');

  const showToast = useCallback((type: ToastState['type'], message: string) => {
    setToast({ type, message });
    setTimeout(() => {
      setToast(prev => (prev?.message === message ? null : prev));
    }, 4500);
  }, []);

  const fetchData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [listRes, sumRes] = await Promise.all([
        fetch(`/api/nfce-contingency/list?status=${statusFilter}&days=14`),
        fetch('/api/nfce-contingency/summary'),
      ]);

      if (sumRes.ok) {
        const sumData: NfceSummary = await sumRes.json();
        setSummary(sumData);
        if (onCountChange) onCountChange(sumData.contingencyCount || 0);
      }

      if (listRes.ok) {
        const listData = await listRes.json();
        setNotas(listData.notas || []);
        setSelectedIds(prev => prev.filter(id => (listData.notas || []).some((n: NfceRecord) => n.nfceId === id && n.status !== 'A')));
      } else {
        const errData = await listRes.json().catch(() => ({}));
        if (!silent) showToast('error', errData.error || 'Erro ao consultar notas no Digifarma.');
      }
    } catch {
      if (!silent) showToast('error', 'Não foi possível conectar ao servidor do BelaFarma.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [statusFilter, onCountChange, showToast]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => fetchData(true), 15000);
    return () => clearInterval(timer);
  }, [autoRefresh, fetchData]);

  const filteredNotas = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return notas;
    return notas.filter(n =>
      String(n.nfId).includes(q) ||
      String(n.vendaId).includes(q) ||
      n.chave.toLowerCase().includes(q) ||
      n.erro.toLowerCase().includes(q) ||
      n.diagnostico.label.toLowerCase().includes(q) ||
      n.itens.some(it => it.produto.toLowerCase().includes(q) || it.codBarras.toLowerCase().includes(q))
    );
  }, [notas, search]);

  const selectableNotas = useMemo(
    () => filteredNotas.filter(n => n.status !== 'A'),
    [filteredNotas]
  );

  const toggleSelectAll = () => {
    if (selectedIds.length === selectableNotas.length && selectableNotas.length > 0) {
      setSelectedIds([]);
    } else {
      setSelectedIds(selectableNotas.map(n => n.nfceId));
    }
  };

  const toggleSelect = (id: number) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const handleAutoFixEans = async () => {
    setActionLoading(true);
    try {
      const res = await fetch('/api/nfce-contingency/fix-eans', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Falha ao corrigir EANs.');
      showToast(
        'success',
        data.fixedCount > 0
          ? `${data.fixedCount} produto(s) com código de barras inválido corrigidos no Digifarma.`
          : 'Nenhum produto com código de barras inválido encontrado.'
      );
      await fetchData(true);
    } catch (err: any) {
      showToast('error', err.message || 'Erro ao executar autocorreção.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleSyncXmls = async () => {
    setActionLoading(true);
    try {
      const res = await fetch('/api/nfce-contingency/sync-xmls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.reason || data.error || 'Pasta de XMLs do Digifarma indisponível no servidor.');
      }
      showToast(
        'success',
        `XMLs ${data.competencia}: ${data.copied} copiado(s), ${data.alreadyExists} já existiam${data.duplicateBlocked ? `, ${data.duplicateBlocked} bloqueado(s) por duplicidade` : ''}.`
      );
      await fetchData(true);
    } catch (err: any) {
      showToast('error', err.message || 'Erro ao espelhar XMLs.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleRequeue = async (ids: number[]) => {
    if (ids.length === 0) return;
    setActionLoading(true);
    try {
      const res = await fetch('/api/nfce-contingency/requeue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nfceIds: ids, autoFixEans: true }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Falha ao reenfileirar notas.');
      showToast('success', data.message || `${ids.length} nota(s) enviadas para a fila do Digifarma.`);
      setSelectedIds([]);
      await fetchData(true);
    } catch (err: any) {
      showToast('error', err.message || 'Erro ao reenfileirar notas.');
    } finally {
      setActionLoading(false);
    }
  };

  const openEditProduct = (item: NfceItem) => {
    setEditingItem(item);
    setEditCodBarras(item.codBarras || '');
    setEditNcm(item.ncm || '');
    setEditCest(item.cest || '');
  };

  const handleSaveProduct = async () => {
    if (!editingItem) return;
    setActionLoading(true);
    try {
      const res = await fetch('/api/nfce-contingency/edit-product', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          produtoId: editingItem.produtoId,
          codBarras: editCodBarras.trim(),
          ncm: editNcm.trim(),
          cest: editCest.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Erro ao atualizar produto.');
      showToast('success', `Produto ${editingItem.produto} atualizado no Digifarma.`);
      setEditingItem(null);
      await fetchData(true);
    } catch (err: any) {
      showToast('error', err.message || 'Erro ao salvar produto.');
    } finally {
      setActionLoading(false);
    }
  };

  const openRestoreKey = (nota: NfceRecord) => {
    setRestoringNote(nota);
    setRestoreChave(nota.chave || '');
    const matchRec = nota.erro.match(/nRec:\s*(\d+)/i);
    setRestoreRecibo(nota.recibo || (matchRec ? matchRec[1] : ''));
  };

  const handleSaveRestoreKey = async () => {
    if (!restoringNote) return;
    setActionLoading(true);
    try {
      const res = await fetch('/api/nfce-contingency/restore-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nfceId: restoringNote.nfceId,
          chave: restoreChave.trim(),
          recibo: restoreRecibo.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Erro ao restaurar chave/recibo.');
      showToast('success', `Chave/recibo da NF ${restoringNote.nfId} atualizados. Agora use "Recuperar XML" no Digifarma.`);
      setRestoringNote(null);
      await fetchData(true);
    } catch (err: any) {
      showToast('error', err.message || 'Erro ao salvar chave/recibo.');
    } finally {
      setActionLoading(false);
    }
  };

  const formatMoney = (v: number) =>
    new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v || 0);

  const formatDate = (iso: string | null) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('pt-BR');
  };

  const formatDateTime = (iso?: string | null) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  };

  const renderDiagBadge = (nota: NfceRecord) => {
    if (nota.status === 'A') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 whitespace-nowrap">
          <CheckCircle2 size={12} /> Autorizada
        </span>
      );
    }
    const { severity, label } = nota.diagnostico;
    if (severity === 'error') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300 whitespace-nowrap">
          <AlertCircle size={12} /> {label}
        </span>
      );
    }
    if (severity === 'warning') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 whitespace-nowrap">
          <AlertTriangle size={12} /> {label}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300 whitespace-nowrap">
        <Clock size={12} /> {label}
      </span>
    );
  };

  return (
    <div className="p-4 md:p-6 max-w-7xl mx-auto space-y-5">
      {/* Toast Discreto */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-2.5 px-4 py-3 rounded-xl shadow-xl border text-sm font-semibold max-w-md transition-all ${
            toast.type === 'success'
              ? 'bg-emerald-600 text-white border-emerald-500'
              : toast.type === 'error'
              ? 'bg-red-600 text-white border-red-500'
              : 'bg-slate-800 text-white border-slate-700'
          }`}
        >
          {toast.type === 'success' ? <CheckCircle2 size={18} /> : toast.type === 'error' ? <AlertCircle size={18} /> : <Info size={18} />}
          <span className="flex-1">{toast.message}</span>
          <button onClick={() => setToast(null)} className="opacity-80 hover:opacity-100" aria-label="Fechar aviso">
            <X size={16} />
          </button>
        </div>
      )}

      {/* Cabeçalho */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div>
          <h1 className="text-xl md:text-2xl font-black text-slate-900 dark:text-white flex items-center gap-2.5">
            <span className="p-2 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <Receipt size={22} />
            </span>
            Contingência &amp; Reenvio NFC-e
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Monitoramento automático da Belinha sobre o Digifarma — autocorreção de códigos de barras e fila de reenvio.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 px-3 py-2 rounded-xl cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
            />
            Auto (15s)
          </label>

          <button
            onClick={() => fetchData(false)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            Atualizar
          </button>

          <button
            onClick={handleSyncXmls}
            disabled={actionLoading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-sky-600 hover:bg-sky-700 text-white shadow-sm transition-colors disabled:opacity-50"
            title={summary?.xmlMirror?.available ? `Espelhar XMLs autorizados do Belinha para ${summary.xmlMirror.baseDir} (anti-duplicidade)` : (summary?.xmlMirror?.reason || 'Espelhar XMLs do mês para o Digifarma')}
          >
            <FolderSync size={14} />
            Espelhar XMLs
          </button>

          <button
            onClick={handleAutoFixEans}
            disabled={actionLoading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-violet-600 hover:bg-violet-700 text-white shadow-sm transition-colors disabled:opacity-50"
            title="Limpar códigos de barras inválidos (EXP...) em todos os produtos do Digifarma"
          >
            <Wrench size={14} />
            Corrigir EANs ({summary?.invalidEanCount ?? 0})
          </button>

          <button
            onClick={() => handleRequeue(selectedIds)}
            disabled={actionLoading || selectedIds.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm transition-colors disabled:opacity-40"
          >
            <Send size={14} />
            Reenviar Selecionadas ({selectedIds.length})
          </button>
        </div>
      </div>

      {/* Cards de Resumo */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Em Contingência (T)</div>
          <div className="mt-1 flex items-baseline justify-between">
            <span className={`text-2xl font-black ${(summary?.contingencyCount || 0) > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
              {summary?.contingencyCount ?? '—'}
            </span>
            <span className="text-[10px] font-semibold text-slate-400">
              {(summary?.contingencyCount || 0) === 0 ? 'Tudo em dia' : 'Aguardando SEFAZ'}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Rejeitadas (7 dias)</div>
          <div className="mt-1 flex items-baseline justify-between">
            <span className="text-2xl font-black text-red-600 dark:text-red-400">
              {summary?.rejected7dCount ?? '—'}
            </span>
            <span className="text-[10px] font-semibold text-slate-400">Status P</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Produtos c/ EAN Inválido</div>
          <div className="mt-1 flex items-baseline justify-between">
            <span className={`text-2xl font-black ${(summary?.invalidEanCount || 0) > 0 ? 'text-violet-600 dark:text-violet-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
              {summary?.invalidEanCount ?? '—'}
            </span>
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-violet-500">
              <Sparkles size={11} /> Belinha 30min
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Monitor Digifarma</div>
          <div className="mt-1 flex flex-col">
            <span className="text-xs font-black text-slate-800 dark:text-slate-100">
              {summary?.online ? `Online (${summary.digifarmaMonitor?.ENVIA_CTG_IP || '192.168.1.7'})` : 'Offline'}
            </span>
            <span className="text-[10px] text-slate-400 mt-0.5">
              Último pulso: {formatDateTime(summary?.digifarmaMonitor?.ENVIA_CTG_DATA)}
            </span>
          </div>
        </div>
      </div>

      {/* Barra de Filtros */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'T', label: 'Contingência (T)' },
            { id: 'P', label: 'Rejeitadas (P)' },
            { id: 'ALL', label: 'Todas Pendentes' },
            { id: 'A', label: 'Autorizadas (14d)' },
          ].map(tab => (
            <button
              key={tab.id}
              onClick={() => setStatusFilter(tab.id as any)}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-colors ${
                statusFilter === tab.id
                  ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-72">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar Nº NF, venda, produto ou erro..."
            className="w-full pl-8 pr-3 py-1.5 text-xs rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500/40"
          />
        </div>
      </div>

      {/* Tabela de Alta Densidade */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-sm">
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="nfce-table-caption"
          className="overflow-auto max-h-[62vh]"
        >
          <table className="w-full text-left border-separate border-spacing-0">
            <caption id="nfce-table-caption" className="sr-only">
              Listagem de Notas Fiscais de Consumidor Eletrônica (NFC-e) em contingência e rejeitadas no Digifarma
            </caption>
            <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-800/95 backdrop-blur border-b border-slate-200 dark:border-slate-700">
              <tr className="text-[11px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <th className="py-2.5 px-3 w-9 whitespace-nowrap border-b border-slate-200 dark:border-slate-700">
                  <input
                    type="checkbox"
                    checked={selectableNotas.length > 0 && selectedIds.length === selectableNotas.length}
                    onChange={toggleSelectAll}
                    aria-label="Selecionar todas as notas pendentes"
                    className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                </th>
                <th className="py-2.5 px-3 whitespace-nowrap border-b border-slate-200 dark:border-slate-700">NF / Venda</th>
                <th className="py-2.5 px-3 whitespace-nowrap border-b border-slate-200 dark:border-slate-700">Data</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-right border-b border-slate-200 dark:border-slate-700">Valor</th>
                <th className="py-2.5 px-3 whitespace-nowrap border-b border-slate-200 dark:border-slate-700">Diagnóstico</th>
                <th className="py-2.5 px-3 whitespace-nowrap border-b border-slate-200 dark:border-slate-700">Retorno / Detalhe</th>
                <th className="py-2.5 px-3 whitespace-nowrap text-right border-b border-slate-200 dark:border-slate-700">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {loading && notas.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-slate-400">
                    <RefreshCw size={20} className="animate-spin mx-auto mb-2" />
                    Consultando notas no Digifarma...
                  </td>
                </tr>
              ) : filteredNotas.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-slate-400">
                    <CheckCircle2 size={24} className="mx-auto mb-2 text-emerald-500" />
                    Nenhuma nota encontrada neste filtro.
                  </td>
                </tr>
              ) : (
                filteredNotas.map(nota => {
                  const isExpanded = expandedId === nota.nfceId;
                  const isSelected = selectedIds.includes(nota.nfceId);
                  return (
                    <React.Fragment key={nota.nfceId}>
                      <tr className={`hover:bg-slate-50/90 dark:hover:bg-slate-800/50 transition-colors ${isSelected ? 'bg-emerald-50/50 dark:bg-emerald-950/20' : ''}`}>
                        <td className="py-2 px-3 align-middle">
                          <input
                            type="checkbox"
                            disabled={nota.status === 'A'}
                            checked={isSelected}
                            onChange={() => toggleSelect(nota.nfceId)}
                            aria-label={`Selecionar NF ${nota.nfId}`}
                            className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 disabled:opacity-30"
                          />
                        </td>
                        <td className="py-2 px-3 align-middle whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <span className="font-black text-slate-900 dark:text-white">NF {nota.nfId}</span>
                            <span className="text-slate-300 dark:text-slate-600">•</span>
                            <span className="text-slate-500 dark:text-slate-400 font-medium">Venda {nota.vendaId}</span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 font-bold">
                              {nota.itens.length} {nota.itens.length === 1 ? 'item' : 'itens'}
                            </span>
                          </div>
                        </td>
                        <td className="py-2 px-3 align-middle whitespace-nowrap text-slate-600 dark:text-slate-300">
                          {formatDate(nota.dataOperacao)}
                        </td>
                        <td className="py-2 px-3 align-middle whitespace-nowrap text-right font-bold tabular-nums text-slate-900 dark:text-white">
                          {formatMoney(nota.valorTotal)}
                        </td>
                        <td className="py-2 px-3 align-middle whitespace-nowrap">
                          {renderDiagBadge(nota)}
                        </td>
                        <td className="py-2 px-3 align-middle max-w-xs">
                          <div
                            className="truncate text-slate-600 dark:text-slate-300"
                            title={nota.erro || nota.diagnostico.hint}
                          >
                            {nota.status === 'A'
                              ? `Protocolo: ${nota.protocolo || 'OK'}`
                              : nota.erro || nota.diagnostico.hint}
                          </div>
                        </td>
                        <td className="py-2 px-3 align-middle whitespace-nowrap text-right">
                          <div className="inline-flex items-center gap-1">
                            <button
                              onClick={() => setExpandedId(isExpanded ? null : nota.nfceId)}
                              className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-white transition-colors"
                              title="Ver itens e detalhes da nota"
                              aria-label="Ver itens e detalhes da nota"
                            >
                              {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                            </button>

                            {nota.status !== 'A' && (
                              <button
                                onClick={() => handleRequeue([nota.nfceId])}
                                disabled={actionLoading}
                                className="p-1.5 rounded-lg text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 transition-colors disabled:opacity-40"
                                title="Limpar erro e recolocar na fila de envio do Digifarma"
                                aria-label={`Reenviar NF ${nota.nfId}`}
                              >
                                <RotateCcw size={15} />
                              </button>
                            )}

                            {nota.status !== 'A' && nota.diagnostico.code === 'DUPLICIDADE' && (
                              <button
                                onClick={() => openRestoreKey(nota)}
                                className="p-1.5 rounded-lg text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/40 transition-colors"
                                title="Informar Chave/Recibo para Recuperar XML no Digifarma"
                                aria-label={`Restaurar chave da NF ${nota.nfId}`}
                              >
                                <KeyRound size={15} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-slate-50/70 dark:bg-slate-800/30">
                          <td colSpan={7} className="px-4 py-3">
                            <div className="space-y-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2">
                                <div>
                                  <span className="font-bold text-slate-800 dark:text-white">Orientação: </span>
                                  {nota.diagnostico.hint}
                                </div>
                                {nota.chave && (
                                  <span className="font-mono text-[10px] text-slate-500">Chave: {nota.chave}</span>
                                )}
                              </div>

                              <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
                                <table className="w-full text-[11px]">
                                  <thead>
                                    <tr className="bg-slate-100/80 dark:bg-slate-800 text-slate-500 uppercase font-bold">
                                      <th className="py-1.5 px-2.5 text-left whitespace-nowrap">Produto</th>
                                      <th className="py-1.5 px-2.5 text-left whitespace-nowrap">EAN / GTIN</th>
                                      <th className="py-1.5 px-2.5 text-left whitespace-nowrap">NCM</th>
                                      <th className="py-1.5 px-2.5 text-left whitespace-nowrap">CEST</th>
                                      <th className="py-1.5 px-2.5 text-right whitespace-nowrap">Qtd</th>
                                      <th className="py-1.5 px-2.5 text-right whitespace-nowrap">Preço</th>
                                      <th className="py-1.5 px-2.5 text-right whitespace-nowrap">Editar</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                                    {nota.itens.map(item => (
                                      <tr key={item.itemVendaId}>
                                        <td className="py-1.5 px-2.5 font-semibold text-slate-800 dark:text-slate-100">
                                          <span className="text-slate-400 mr-1.5">#{item.produtoId}</span>
                                          {item.produto}
                                        </td>
                                        <td className="py-1.5 px-2.5 font-mono">
                                          <span className={item.gtinValid ? 'text-slate-600 dark:text-slate-300' : 'text-red-600 font-bold bg-red-50 dark:bg-red-950/50 px-1.5 py-0.5 rounded'}>
                                            {item.codBarras || 'SEM GTIN'}
                                          </span>
                                        </td>
                                        <td className="py-1.5 px-2.5 font-mono">
                                          <span className={item.ncmValid ? 'text-slate-600 dark:text-slate-300' : 'text-red-600 font-bold bg-red-50 px-1.5 py-0.5 rounded'}>
                                            {item.ncm || 'VAZIO'}
                                          </span>
                                        </td>
                                        <td className="py-1.5 px-2.5 font-mono text-slate-500">{item.cest || '—'}</td>
                                        <td className="py-1.5 px-2.5 text-right tabular-nums">{item.quantidade}</td>
                                        <td className="py-1.5 px-2.5 text-right tabular-nums font-semibold">{formatMoney(item.precoVenda)}</td>
                                        <td className="py-1.5 px-2.5 text-right">
                                          <button
                                            onClick={() => openEditProduct(item)}
                                            className="p-1 rounded text-slate-500 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/40"
                                            title="Editar EAN, NCM e CEST no Digifarma"
                                            aria-label={`Editar produto ${item.produto}`}
                                          >
                                            <Pencil size={13} />
                                          </button>
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal: Editar Produto no Digifarma */}
      {editingItem && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-black text-slate-900 dark:text-white">
                Editar Cadastro no Digifarma
              </h2>
              <button onClick={() => setEditingItem(null)} className="text-slate-400 hover:text-slate-600">
                <X size={18} />
              </button>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 font-semibold">
              #{editingItem.produtoId} — {editingItem.produto}
            </p>
            <div className="space-y-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                  Código de Barras / GTIN (deixe vazio para SEM GTIN)
                </label>
                <input
                  type="text"
                  value={editCodBarras}
                  onChange={(e) => setEditCodBarras(e.target.value)}
                  placeholder="Somente números (8, 12, 13 ou 14 dígitos)"
                  className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">NCM (8 dígitos)</label>
                  <input
                    type="text"
                    value={editNcm}
                    onChange={(e) => setEditNcm(e.target.value.replace(/\D/g, '').slice(0, 8))}
                    className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">CEST (7 dígitos)</label>
                  <input
                    type="text"
                    value={editCest}
                    onChange={(e) => setEditCest(e.target.value.replace(/\D/g, '').slice(0, 7))}
                    className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setEditingItem(null)}
                className="px-3.5 py-2 text-xs font-bold rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                Cancelar
              </button>
              <button
                onClick={handleSaveProduct}
                disabled={actionLoading}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-50"
              >
                <Save size={14} /> Salvar no Digifarma
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Restaurar Chave/Recibo para Duplicidade */}
      {restoringNote && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-black text-slate-900 dark:text-white">
                Restaurar Chave / Recibo — NF {restoringNote.nfId}
              </h2>
              <button onClick={() => setRestoringNote(null)} className="text-slate-400 hover:text-slate-600">
                <X size={18} />
              </button>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Para casos de <strong>Duplicidade</strong> onde a chave foi limpa, informe a chave de 44 dígitos e/ou recibo para depois clicar em <strong>Recuperar XML</strong> no Digifarma.
            </p>
            <div className="space-y-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">Chave de Acesso (44 dígitos)</label>
                <input
                  type="text"
                  value={restoreChave}
                  onChange={(e) => setRestoreChave(e.target.value.replace(/\D/g, '').slice(0, 44))}
                  className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">Recibo (nRec)</label>
                <input
                  type="text"
                  value={restoreRecibo}
                  onChange={(e) => setRestoreRecibo(e.target.value.replace(/\D/g, ''))}
                  className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setRestoringNote(null)}
                className="px-3.5 py-2 text-xs font-bold rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                Cancelar
              </button>
              <button
                onClick={handleSaveRestoreKey}
                disabled={actionLoading}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-xl bg-amber-600 hover:bg-amber-700 text-white disabled:opacity-50"
              >
                <Save size={14} /> Salvar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
