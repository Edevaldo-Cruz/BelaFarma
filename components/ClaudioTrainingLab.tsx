import React, { useEffect, useState, useCallback } from 'react';
import {
  Bot,
  ThumbsUp,
  ThumbsDown,
  Sparkles,
  RefreshCw,
  Image as ImageIcon,
  MessageSquare,
  FileText,
  Download,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  Copy,
  Cpu
} from 'lucide-react';
import { useToast } from './ToastContext';

interface TrainingStats {
  total: number;
  pendentes: number;
  positivas: number;
  negativas: number;
  comFoto: number;
  simuladas: number;
  respondidasClaudio?: number;
  contextoPiMontado?: number;
}

interface TrainingSummary {
  id: string;
  clientHash: string;
  startedAt: string;
  endedAt: string;
  messageCount: number;
  hasMedia: boolean;
  preview: string;
  simulated: boolean;
  simulatedAt: string | null;
  simulationModel?: string | null;
  respondidoPeloClaudio?: boolean;
  contextoPiMontado?: boolean;
  contextModel?: string | null;
  rating: 'positive' | 'negative' | null;
  opinion: string;
  evaluatedAt: string | null;
}

interface TrainingMessage {
  id: string;
  type: string;
  text: string;
  mediaUrl: string | null;
  timestamp: string;
}

interface TrainingSimulation {
  modo?: string;
  lacunasDetectadas?: string[];
  turnos: Array<{ cliente: string; claudio: string }>;
  acoesRecomendadas?: string[];
  observacaoClaudio?: string;
}

interface TrainingContextPi {
  resumoSolicitacao?: string;
  intencaoPrincipal?: string;
  lacunasDetectadas?: string[];
  conversaReconstruida?: Array<{ papel: string; texto: string }>;
}

interface TrainingDetail extends TrainingSummary {
  evaluatedBy: string | null;
  simulationModel: string | null;
  simulation: TrainingSimulation | null;
  contextPi?: TrainingContextPi | null;
  contextModel?: string | null;
  contextGeneratedAt?: string | null;
  messages: TrainingMessage[];
}

function formatDateBr(iso: string) {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export const ClaudioTrainingLab: React.FC = () => {
  const { addToast } = useToast();
  const [stats, setStats] = useState<TrainingStats>({
    total: 0,
    pendentes: 0,
    positivas: 0,
    negativas: 0,
    comFoto: 0,
    simuladas: 0,
    respondidasClaudio: 0,
    contextoPiMontado: 0
  });
  const [filter, setFilter] = useState<'todas' | 'aguardando_claudio' | 'claudio_real' | 'pendentes' | 'positivas' | 'negativas' | 'com_foto'>('todas');
  const [list, setList] = useState<TrainingSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TrainingDetail | null>(null);
  const [activeTab, setActiveTab] = useState<'conversa' | 'opiniao'>('conversa');

  const [ratingDraft, setRatingDraft] = useState<'positive' | 'negative' | null>(null);
  const [opinionDraft, setOpinionDraft] = useState('');

  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [buildingContext, setBuildingContext] = useState(false);
  const [buildingContextBatch, setBuildingContextBatch] = useState(false);
  const [importing, setImporting] = useState(false);
  const [savingEval, setSavingEval] = useState(false);
  const [rulesMarkdown, setRulesMarkdown] = useState<string | null>(null);

  const loadList = useCallback(async (f = filter) => {
    setLoadingList(true);
    try {
      const res = await fetch(`/api/claudio-training/conversations?filter=${encodeURIComponent(f)}&limit=100`, {
        cache: 'no-store'
      });
      if (!res.ok) return;
      const json = await res.json();
      if (json.success) {
        setStats(json.stats);
        setList(json.conversations || []);
        if (!selectedId && json.conversations?.length > 0) {
          setSelectedId(json.conversations[0].id);
        }
      }
    } catch {
      addToast('Erro ao carregar conversas de treinamento.', 'error');
    } finally {
      setLoadingList(false);
    }
  }, [filter, selectedId, addToast]);

  const loadDetail = useCallback(async (id: string) => {
    setLoadingDetail(true);
    try {
      const res = await fetch(`/api/claudio-training/conversations/${encodeURIComponent(id)}`, {
        cache: 'no-store'
      });
      if (!res.ok) return;
      const json = await res.json();
      if (json.success) {
        setDetail(json.conversation);
        setRatingDraft(json.conversation.rating || null);
        setOpinionDraft(json.conversation.opinion || '');
      }
    } catch {
      addToast('Erro ao carregar detalhes da conversa.', 'error');
    } finally {
      setLoadingDetail(false);
    }
  }, [addToast]);

  useEffect(() => {
    loadList(filter);
  }, [filter]);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const handleImportExisting = async () => {
    setImporting(true);
    try {
      const res = await fetch('/api/claudio-training/import-existing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days: 90 })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        addToast(`Importadas ${json.ingested} falas em ${json.conversationsTouched} conversas relevantes (90 dias).`, 'success');
        await loadList(filter);
      } else {
        addToast(json.error || 'Erro ao importar histórico.', 'error');
      }
    } catch {
      addToast('Erro de rede ao importar histórico.', 'error');
    } finally {
      setImporting(false);
    }
  };

  const handleBuildContextBatch = async () => {
    setBuildingContextBatch(true);
    try {
      const res = await fetch('/api/claudio-training/montar-contexto-lote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        addToast(`IA do Pi montou o contexto de ${json.sucesso}/${json.processadas} conversa(s)!`, 'success');
        await loadList(filter);
        if (selectedId) await loadDetail(selectedId);
      } else {
        addToast(json.error || 'Falha ao montar contexto no Raspberry Pi.', 'error');
      }
    } catch {
      addToast('Erro de rede ao acionar IA local do Pi.', 'error');
    } finally {
      setBuildingContextBatch(false);
    }
  };

  const handleBuildContextOne = async (force = false) => {
    if (!detail) return;
    setBuildingContext(true);
    try {
      const res = await fetch(`/api/claudio-training/conversations/${encodeURIComponent(detail.id)}/montar-contexto`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setDetail(json.conversation);
        addToast('Conversa montada e lacunas preenchidas pela IA do Raspberry Pi!', 'success');
        await loadList(filter);
      } else {
        addToast(json.error || 'Não foi possível montar esta conversa na IA local.', 'error');
      }
    } catch {
      addToast('Erro de rede ao acionar IA do Raspberry Pi.', 'error');
    } finally {
      setBuildingContext(false);
    }
  };

  const handleSimulateBatch = async () => {
    setBatchRunning(true);
    try {
      const res = await fetch('/api/claudio-training/simulate-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 10 })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        addToast(`Lote concluído: ${json.sucesso}/${json.processadas} conversas simuladas com IA!`, 'success');
        await loadList(filter);
        if (selectedId) await loadDetail(selectedId);
      } else {
        addToast(json.error || 'Falha ao simular lote.', 'error');
      }
    } catch {
      addToast('Erro de rede ao simular lote.', 'error');
    } finally {
      setBatchRunning(false);
    }
  };

  const handleSimulateOne = async (withOpinion = false) => {
    if (!detail) return;
    setSimulating(true);
    try {
      const res = await fetch(`/api/claudio-training/conversations/${encodeURIComponent(detail.id)}/simulate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          feedbackAdicional: withOpinion ? opinionDraft.trim() : ''
        })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setDetail(json.conversation);
        setActiveTab('conversa');
        addToast(withOpinion ? 'Conversa re-simulada aplicando sua opinião!' : 'Simulação gerada com sucesso!', 'success');
        await loadList(filter);
      } else {
        addToast(json.error || 'Não foi possível simular esta conversa.', 'error');
      }
    } catch {
      addToast('Erro de rede ao simular conversa.', 'error');
    } finally {
      setSimulating(false);
    }
  };

  const handleSaveEvaluation = async (forcedRating?: 'positive' | 'negative') => {
    if (!detail) return;
    const finalRating = forcedRating || ratingDraft;
    if (!finalRating) {
      addToast('Escolha Positivo (👍) ou Negativo (👎) antes de salvar.', 'warning');
      return;
    }
    setSavingEval(true);
    try {
      const res = await fetch(`/api/claudio-training/conversations/${encodeURIComponent(detail.id)}/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rating: finalRating,
          opinion: opinionDraft.trim()
        })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setDetail(json.conversation);
        setRatingDraft(finalRating);
        addToast(
          finalRating === 'positive'
            ? 'Avaliação Positiva 👍 salva no treinamento do Claudio!'
            : 'Avaliação Negativa 👎 + opinião salvas para corrigir o Claudio!',
          'success'
        );
        await loadList(filter);
      } else {
        addToast(json.error || 'Erro ao salvar avaliação.', 'error');
      }
    } catch {
      addToast('Erro de rede ao salvar avaliação.', 'error');
    } finally {
      setSavingEval(false);
    }
  };

  const handleConsolidateRules = async () => {
    try {
      const res = await fetch('/api/claudio-training/consolidate-rules', { method: 'POST' });
      const json = await res.json();
      if (res.ok && json.success) {
        setRulesMarkdown(json.markdown);
        addToast(`Regras consolidadas a partir de ${json.sourceCount} avaliações e já disponíveis em /api/caju/treinamento!`, 'success');
      } else {
        addToast(json.error || 'Erro ao consolidar regras.', 'error');
      }
    } catch {
      addToast('Erro de rede ao consolidar regras.', 'error');
    }
  };

  return (
    <div className="space-y-4">
      {/* Cabeçalho */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shadow-sm">
            <Bot className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-lg font-black text-slate-900">
              Treinamento do Claudio — Conversas Reais (90 dias)
            </h1>
            <p className="text-xs text-slate-500 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              <span>Sandbox do Claudio: somente falas e fotos dos clientes (anonimizadas; zero envio no WhatsApp real).</span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={importing}
            onClick={handleImportExisting}
            className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Download className={`w-3.5 h-3.5 ${importing ? 'animate-bounce' : ''}`} />
            <span>Importar Histórico (90d)</span>
          </button>
          <button
            type="button"
            disabled={buildingContextBatch}
            onClick={handleBuildContextBatch}
            className="px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
          >
            <Cpu className={`w-3.5 h-3.5 ${buildingContextBatch ? 'animate-spin' : ''}`} />
            <span>
              {buildingContextBatch
                ? 'Montando na IA Pi...'
                : `Preencher Lacunas (IA Pi${stats.contextoPiMontado ? ` · ${stats.contextoPiMontado}` : ''})`}
            </span>
          </button>
          <button
            type="button"
            disabled={batchRunning}
            onClick={handleSimulateBatch}
            className="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
          >
            <Sparkles className={`w-3.5 h-3.5 ${batchRunning ? 'animate-spin' : ''}`} />
            <span>{batchRunning ? 'Simulando lote...' : 'Simular próximos 10 (IA)'}</span>
          </button>
          <button
            type="button"
            onClick={handleConsolidateRules}
            className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Consolidar Regras</span>
          </button>
        </div>
      </div>

      {/* KPIs + Filtros */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {([
            { id: 'todas', label: `Todas (${stats.total})` },
            { id: 'aguardando_claudio', label: 'Aguardando Claudio' },
            { id: 'claudio_real', label: `🤖 Claudio Real (${stats.respondidasClaudio || 0})` },
            { id: 'pendentes', label: `Pendentes Avaliação (${stats.pendentes})` },
            { id: 'positivas', label: `👍 Positivas (${stats.positivas})` },
            { id: 'negativas', label: `👎 Negativas (${stats.negativas})` },
            { id: 'com_foto', label: `📷 Com Foto (${stats.comFoto})` }
          ] as const).map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-black border transition cursor-pointer ${
                filter === tab.id
                  ? 'bg-[#0b2545] text-white border-[#0b2545]'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => loadList(filter)}
          className="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-bold text-slate-600 flex items-center gap-1 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
          <span>Atualizar</span>
        </button>
      </div>

      {/* Painel Principal: Lista (4 cols) + Conversa/Opinião (8 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Lista de Conversas */}
        <div className="lg:col-span-4 bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden flex flex-col max-h-[72vh]">
          <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-black text-slate-700 uppercase tracking-wide">
            Conversas Coletadas ({list.length})
          </div>
          <div className="overflow-y-auto divide-y divide-slate-100 flex-1">
            {list.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400 space-y-2">
                <p>Nenhuma conversa neste filtro ainda.</p>
                <p>Conecte o WhatsApp Principal em <strong>Configurações</strong> (no modo Somente Leitura 🔒) ou clique em <strong>Importar Histórico (90d)</strong>.</p>
              </div>
            ) : (
              list.map(c => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setSelectedId(c.id)}
                  className={`w-full text-left p-3 transition cursor-pointer ${
                    selectedId === c.id ? 'bg-indigo-50/80 border-l-4 border-l-indigo-600' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-black text-slate-800">{c.clientHash}</span>
                    <div className="flex items-center gap-1">
                      {c.hasMedia && <ImageIcon className="w-3.5 h-3.5 text-blue-600" />}
                      {c.contextoPiMontado && (
                        <span title="Lacunas preenchidas pela IA do Raspberry Pi">
                          <Cpu className="w-3.5 h-3.5 text-amber-600" />
                        </span>
                      )}
                      {(c.respondidoPeloClaudio || c.simulationModel === 'claudio-caju') ? (
                        <span title="Respondida pelo Claudio (Caju) no Sandbox">
                          <Bot className="w-3.5 h-3.5 text-emerald-600" />
                        </span>
                      ) : c.simulated ? (
                        <span title="Simulação local por IA">
                          <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
                        </span>
                      ) : null}
                      {c.rating === 'positive' && <ThumbsUp className="w-3.5 h-3.5 text-emerald-600" />}
                      {c.rating === 'negative' && <ThumbsDown className="w-3.5 h-3.5 text-rose-600" />}
                    </div>
                  </div>
                  <div className="text-xs text-slate-700 truncate mt-1">{c.preview || '[Foto enviada]'}</div>
                  <div className="text-[10px] text-slate-400 flex items-center justify-between mt-1">
                    <span>{c.messageCount} fala(s) do cliente</span>
                    <span>{formatDateBr(c.endedAt)}</span>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Detalhe + Abas Conversa / Opinião */}
        <div className="lg:col-span-8 bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden flex flex-col max-h-[72vh]">
          {!detail || loadingDetail ? (
            <div className="p-12 text-center text-xs text-slate-400">
              {loadingDetail ? 'Carregando conversa...' : 'Selecione uma conversa à esquerda para revisar e dar sua opinião.'}
            </div>
          ) : (
            <>
              {/* Barra Superior da Conversa com Abas */}
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-black text-slate-900">{detail.clientHash}</span>
                  <span className="text-[11px] text-slate-500">{formatDateBr(detail.startedAt)}</span>
                  {detail.rating === 'positive' && (
                    <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-black">
                      👍 Aprovada
                    </span>
                  )}
                  {detail.rating === 'negative' && (
                    <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[10px] font-black">
                      👎 Precisa melhorar
                    </span>
                  )}
                </div>

                {/* Abas da Conversa */}
                <div className="inline-flex rounded-xl bg-slate-200/70 p-0.5 text-xs font-black">
                  <button
                    type="button"
                    onClick={() => setActiveTab('conversa')}
                    className={`px-3 py-1 rounded-lg flex items-center gap-1.5 cursor-pointer ${
                      activeTab === 'conversa' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                    }`}
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>Conversa & Simulação</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('opiniao')}
                    className={`px-3 py-1 rounded-lg flex items-center gap-1.5 cursor-pointer ${
                      activeTab === 'opiniao' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-600'
                    }`}
                  >
                    <ThumbsUp className="w-3.5 h-3.5" />
                    <span>Minha Opinião (👍/👎)</span>
                  </button>
                </div>
              </div>

              {/* Conteúdo das Abas */}
              <div className="p-4 overflow-y-auto flex-1 space-y-4">
                {activeTab === 'conversa' ? (
                  <>
                    {/* Falas e Fotos originais do Cliente */}
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-black uppercase text-slate-500">
                          Falas e fotos originais do cliente (suas respostas ignoradas)
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={buildingContext}
                            onClick={() => handleBuildContextOne(Boolean(detail.contextPi))}
                            className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                          >
                            <Cpu className={`w-3.5 h-3.5 ${buildingContext ? 'animate-spin' : ''}`} />
                            <span>
                              {buildingContext
                                ? 'Montando...'
                                : detail.contextPi
                                  ? 'Remontar (IA Pi)'
                                  : 'Montar Conversa (IA Pi)'}
                            </span>
                          </button>
                          <button
                            type="button"
                            disabled={simulating}
                            onClick={() => handleSimulateOne(false)}
                            className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                          >
                            <Sparkles className={`w-3.5 h-3.5 ${simulating ? 'animate-spin' : ''}`} />
                            <span>{simulating ? 'Simulando...' : detail.simulation ? 'Re-simular com IA' : 'Simular com IA'}</span>
                          </button>
                        </div>
                      </div>

                      <div className="space-y-2 bg-slate-50 border border-slate-200 rounded-xl p-3">
                        {detail.messages.map(m => (
                          <div key={m.id} className="bg-white border border-slate-200 rounded-xl p-2.5 text-xs space-y-1.5">
                            <div className="flex items-center justify-between text-[10px] text-slate-400">
                              <span className="font-bold uppercase text-slate-600">Cliente ({m.type})</span>
                              <span>{formatDateBr(m.timestamp)}</span>
                            </div>
                            <div className="text-slate-900 whitespace-pre-wrap">{m.text}</div>
                            {m.mediaUrl && (
                              <img
                                src={m.mediaUrl}
                                alt="Foto enviada pelo cliente"
                                className="max-h-56 rounded-lg border border-slate-200 object-contain bg-slate-100"
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Conversa Montada & Lacunas Preenchidas (IA local do Raspberry Pi) */}
                    {detail.contextPi && (
                      <div className="bg-amber-50/70 border border-amber-200 rounded-2xl p-3 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="text-[11px] font-black uppercase text-amber-800 flex items-center gap-1.5">
                            <Cpu className="w-3.5 h-3.5" />
                            <span>
                              Conversa Montada & Lacunas Preenchidas (IA do Raspberry Pi{detail.contextModel ? ` · ${detail.contextModel}` : ''})
                            </span>
                          </div>
                          {detail.contextPi.intencaoPrincipal && (
                            <span className="px-2 py-0.5 rounded-full bg-amber-200/80 text-amber-900 text-[10px] font-black uppercase">
                              {detail.contextPi.intencaoPrincipal.replace(/_/g, ' ')}
                            </span>
                          )}
                        </div>

                        {detail.contextPi.resumoSolicitacao && (
                          <div className="text-xs text-slate-800 bg-white/90 border border-amber-200/80 rounded-xl px-3 py-2">
                            <strong className="text-amber-900">Resumo:</strong> {detail.contextPi.resumoSolicitacao}
                          </div>
                        )}

                        {detail.contextPi.lacunasDetectadas && detail.contextPi.lacunasDetectadas.length > 0 && (
                          <div className="text-xs text-amber-950 space-y-0.5">
                            <strong className="block text-[11px] uppercase text-amber-800">Lacunas inferidas pela IA do Pi:</strong>
                            {detail.contextPi.lacunasDetectadas.map((lac, idx) => (
                              <div key={idx}>• {lac}</div>
                            ))}
                          </div>
                        )}

                        {detail.contextPi.conversaReconstruida && detail.contextPi.conversaReconstruida.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            {detail.contextPi.conversaReconstruida.map((passo, idx) => (
                              <div
                                key={idx}
                                className={`rounded-xl px-3 py-2 text-xs border ${
                                  passo.papel === 'lacuna_inferida'
                                    ? 'bg-amber-100/80 border-amber-300 text-amber-950 ml-4'
                                    : 'bg-white border-slate-200 text-slate-800 mr-4'
                                }`}
                              >
                                <div className="text-[10px] font-black uppercase mb-0.5 text-slate-500">
                                  {passo.papel === 'lacuna_inferida' ? 'Lacuna inferida (IA Pi)' : 'Cliente'}
                                </div>
                                {passo.texto}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Resposta do Claudio (Caju Sandbox) ou Simulação local da IA */}
                    {detail.simulation ? (
                      <div className="space-y-2.5">
                        {detail.simulationModel === 'claudio-caju' ? (
                          <div className="text-[11px] font-black uppercase text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-1.5 inline-flex items-center gap-1.5">
                            <Bot className="w-3.5 h-3.5" />
                            <span>Resposta REAL do Claudio (Caju) — Modo Sandbox (sem envio WhatsApp)</span>
                          </div>
                        ) : (
                          <div className="text-[11px] font-black uppercase text-indigo-700 flex items-center gap-1.5">
                            <Sparkles className="w-3.5 h-3.5" />
                            <span>Simulação local (IA) — {detail.simulationModel || 'IA'}</span>
                          </div>
                        )}

                        {detail.simulation.observacaoClaudio && (
                          <div className="bg-sky-50 border border-sky-200 rounded-xl p-2.5 text-xs text-sky-900">
                            <strong className="block mb-0.5">Observação do Claudio (raciocínio / estoque):</strong>
                            {detail.simulation.observacaoClaudio}
                          </div>
                        )}

                        {detail.simulation.lacunasDetectadas && detail.simulation.lacunasDetectadas.length > 0 && (
                          <div className="bg-amber-50 border border-amber-200 rounded-xl p-2.5 text-xs text-amber-900">
                            <strong className="block mb-1">Lacunas preenchidas:</strong>
                            {detail.simulation.lacunasDetectadas.map((l, idx) => (
                              <div key={idx}>• {l}</div>
                            ))}
                          </div>
                        )}

                        <div className="space-y-2">
                          {detail.simulation.turnos.map((t, idx) => (
                            <div key={idx} className="space-y-1.5">
                              <div className="flex justify-start">
                                <div className="max-w-[85%] bg-slate-100 border border-slate-200 rounded-2xl rounded-tl-sm px-3 py-2 text-xs text-slate-800">
                                  <div className="text-[10px] font-bold text-slate-500 mb-0.5">Cliente</div>
                                  {t.cliente}
                                </div>
                              </div>
                              <div className="flex justify-end">
                                <div className="max-w-[85%] bg-emerald-50 border border-emerald-200 rounded-2xl rounded-tr-sm px-3 py-2 text-xs text-emerald-950">
                                  <div className="text-[10px] font-black text-emerald-700 mb-0.5">
                                    {detail.simulationModel === 'claudio-caju' ? 'Claudio (Caju - Sandbox)' : 'Claudio (Simulado)'}
                                  </div>
                                  {t.claudio}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>

                        {/* Atalho rápido de avaliação no rodapé da conversa */}
                        <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-bold text-slate-600">O que achou desse atendimento?</span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={savingEval}
                              onClick={() => handleSaveEvaluation('positive')}
                              className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                            >
                              <ThumbsUp className="w-3.5 h-3.5" />
                              <span>Positivo</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRatingDraft('negative');
                                setActiveTab('opiniao');
                              }}
                              className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                            >
                              <ThumbsDown className="w-3.5 h-3.5" />
                              <span>Negativo + Dar Opinião</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="p-6 rounded-xl border-2 border-dashed border-slate-200 text-center text-xs text-slate-500 space-y-1.5">
                        <div>
                          Esta conversa está na fila do <strong>Claudio (Caju)</strong> (<code className="px-1 py-0.5 bg-slate-100 rounded text-[11px]">GET /api/caju/treinamento/pendentes</code>) para ele responder aqui no Sandbox sem enviar nada no WhatsApp real.
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Se quiser testar rápido agora, você também pode clicar em <strong>Simular com IA</strong> acima.
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  /* ABA MINHA OPINIÃO (👍 / 👎) */
                  <div className="space-y-4">
                    <div className="grid grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => setRatingDraft('positive')}
                        className={`p-4 rounded-2xl border-2 font-black text-sm flex items-center justify-center gap-2 transition cursor-pointer ${
                          ratingDraft === 'positive'
                            ? 'bg-emerald-600 border-emerald-700 text-white shadow-md'
                            : 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                        }`}
                      >
                        <ThumbsUp className="w-5 h-5" />
                        <span>Positivo (Bom Atendimento)</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setRatingDraft('negative')}
                        className={`p-4 rounded-2xl border-2 font-black text-sm flex items-center justify-center gap-2 transition cursor-pointer ${
                          ratingDraft === 'negative'
                            ? 'bg-rose-600 border-rose-700 text-white shadow-md'
                            : 'bg-rose-50 border-rose-200 text-rose-800 hover:bg-rose-100'
                        }`}
                      >
                        <ThumbsDown className="w-5 h-5" />
                        <span>Negativo (Precisa Melhorar)</span>
                      </button>
                    </div>

                    <div className="space-y-1.5">
                      <label className="block text-xs font-black text-slate-800 uppercase">
                        Sua Opinião / Orientação para o Claudio:
                      </label>
                      <p className="text-[11px] text-slate-500">
                        Ao salvar como <strong>Negativo (Precisa Melhorar)</strong> com sua opinião, a conversa volta automaticamente para a fila prioritária do Claudio (Caju) refazer o atendimento seguindo sua orientação.
                      </p>
                      <textarea
                        rows={5}
                        value={opinionDraft}
                        onChange={e => setOpinionDraft(e.target.value)}
                        placeholder="Ex: Aqui deveria ter oferecido o genérico mais em conta, travado a quantidade pelo estoque, ou chamado um humano para mandar a foto..."
                        className="w-full rounded-xl border border-slate-300 p-3 text-xs text-slate-900 focus:outline-none focus:border-indigo-500"
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={savingEval || !ratingDraft}
                        onClick={() => handleSaveEvaluation()}
                        className="px-4 py-2.5 rounded-xl bg-[#0b2545] hover:bg-[#164985] disabled:opacity-40 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Salvar Avaliação</span>
                      </button>

                      <button
                        type="button"
                        disabled={simulating || !opinionDraft.trim()}
                        onClick={() => handleSimulateOne(true)}
                        className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                      >
                        <Sparkles className={`w-4 h-4 ${simulating ? 'animate-spin' : ''}`} />
                        <span>Re-simular aplicando minha opinião</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Modal de Regras Consolidadas */}
      {rulesMarkdown && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-300 shadow-2xl max-w-2xl w-full p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black text-slate-900">Regras Consolidadas (já ativas em /api/caju/treinamento)</h3>
              <button
                type="button"
                onClick={() => setRulesMarkdown(null)}
                className="text-xs font-bold text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                Fechar
              </button>
            </div>
            <pre className="bg-slate-950 text-emerald-300 p-3 rounded-xl text-xs whitespace-pre-wrap max-h-80 overflow-y-auto">
              {rulesMarkdown}
            </pre>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(rulesMarkdown);
                  addToast('Regras copiadas!', 'success');
                }}
                className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>Copiar Markdown</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
