import React, { useState, useEffect, useRef } from 'react';
import {
  Stethoscope,
  Send,
  RotateCcw,
  ShoppingCart,
  Plus,
  Pill,
  AlertTriangle,
  CheckCircle2,
  Sparkles,
  ChevronRight,
  ArrowLeft,
  Info,
  Package,
  RefreshCw,
  ShieldAlert,
  HelpCircle,
  Trophy,
  TrendingDown,
  Zap,
  ClipboardPlus
} from 'lucide-react';
import { useToast } from '../ToastContext';
import { PosologyProductRef } from './ProductPosologyModal';

interface QuickSymptom {
  id: string;
  label: string;
  category: string;
}

interface TriageHistoryItem {
  question: string;
  answer: string;
}

interface TriageStockProduct {
  code: string;
  barcode: string;
  name: string;
  presentation?: string;
  stock_qty: number;
  sale_price: number;
  promo_price: number;
  effective_price: number;
  crediario_price: number;
  promo_vista?: string;
  cost_price: number;
  vendas_30d?: number;
  vendas_10m?: number;
  active_ingredient?: string;
  has_posology?: boolean;
  requires_guidance?: boolean;
  spotlight?: 'TOP_SELLER' | 'SLOW_MOVER' | null;
  rawProduct: any;
}

interface TriageCandidate {
  active_ingredient: string;
  therapeutic_role: string;
  why_recommended: string;
  dosage_tip: string;
  caution: string;
  requires_guidance?: boolean;
  stock_products: TriageStockProduct[];
}

interface TriageQuestionResponse {
  mode?: 'LOCAL_TREE' | 'AI_DYNAMIC';
  status: 'question';
  step_number: number;
  estimated_total_steps: number;
  red_flag: boolean;
  red_flag_message: string;
  question: string;
  hint: string;
  options: string[];
}

interface TriageRecommendationResponse {
  mode?: 'LOCAL_TREE' | 'AI_DYNAMIC';
  status: 'recommendation';
  red_flag: boolean;
  red_flag_message: string;
  clinical_summary: string;
  pharmacist_guidance: string[];
  recommendations: TriageCandidate[];
  unavailable_recommendations: TriageCandidate[];
  complementary: TriageCandidate[];
  total_in_stock_matches: number;
  refinement_suggestions: string[];
}

type TriageResponse = TriageQuestionResponse | TriageRecommendationResponse;

interface SymptomTriageTabProps {
  operatorName?: string;
  onAddProductToCart: (rawProduct: any, quantity?: number, switchToPdv?: boolean) => void;
  onOpenPosology: (prod: PosologyProductRef) => void;
}

const FALLBACK_QUICK_SYMPTOMS: QuickSymptom[] = [
  { id: 'tosse_seca', label: 'Tosse seca', category: 'Respiratório' },
  { id: 'tosse_catarro', label: 'Tosse com catarro', category: 'Respiratório' },
  { id: 'dor_garganta', label: 'Dor de garganta', category: 'Respiratório' },
  { id: 'gripe_resfriado', label: 'Gripe / Resfriado', category: 'Respiratório' },
  { id: 'nariz_entupido', label: 'Nariz entupido / Rinite', category: 'Respiratório' },
  { id: 'dor_cabeca', label: 'Dor de cabeça / Enxaqueca', category: 'Dor & Febre' },
  { id: 'febre_dor_corpo', label: 'Febre / Dor no corpo', category: 'Dor & Febre' },
  { id: 'dor_muscular', label: 'Dor muscular / Coluna', category: 'Dor & Febre' },
  { id: 'azia_estomago', label: 'Azia / Queimação / Má digestão', category: 'Digestivo' },
  { id: 'diarreia_colica', label: 'Diarreia / Dor de barriga', category: 'Digestivo' },
  { id: 'nausea_enjoo', label: 'Enjoo / Náusea / Vômito', category: 'Digestivo' },
  { id: 'constipacao', label: 'Intestino preso / Prisão de ventre', category: 'Digestivo' },
  { id: 'alergia_pele', label: 'Alergia / Coceira na pele', category: 'Alergia & Pele' },
  { id: 'colica_menstrual', label: 'Cólica menstrual', category: 'Saúde da Mulher' },
  { id: 'afta_boca', label: 'Afta / Ferida na boca', category: 'Outros' }
];

function formatBRL(value: number): string {
  return Number(value || 0).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL'
  });
}

export const SymptomTriageTab: React.FC<SymptomTriageTabProps> = ({
  operatorName = 'PDV',
  onAddProductToCart,
  onOpenPosology
}) => {
  const { addToast } = useToast();
  const symptomInputRef = useRef<HTMLInputElement>(null);
  const customAnswerRef = useRef<HTMLInputElement>(null);
  const refinementRef = useRef<HTMLInputElement>(null);

  const [quickSymptoms, setQuickSymptoms] = useState<QuickSymptom[]>(FALLBACK_QUICK_SYMPTOMS);
  const [symptomInput, setSymptomInput] = useState('');
  const [activeSymptom, setActiveSymptom] = useState('');
  const [history, setHistory] = useState<TriageHistoryItem[]>([]);
  const [currentResult, setCurrentResult] = useState<TriageResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [customAnswer, setCustomAnswer] = useState('');
  const [refinementInput, setRefinementInput] = useState('');
  const [addedCodes, setAddedCodes] = useState<Record<string, number>>({});
  const [registeredShortages, setRegisteredShortages] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let mounted = true;
    fetch('/api/erp/triage/quick-symptoms')
      .then((r) => r.json())
      .then((data) => {
        if (mounted && data?.success && Array.isArray(data.symptoms) && data.symptoms.length > 0) {
          setQuickSymptoms(data.symptoms);
        }
      })
      .catch(() => {});
    setTimeout(() => symptomInputRef.current?.focus(), 80);
    return () => {
      mounted = false;
    };
  }, []);

  const callTriageApi = async (
    symptomText: string,
    nextHistory: TriageHistoryItem[],
    refinementText = ''
  ) => {
    setIsLoading(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/erp/triage/step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symptom: symptomText,
          history: nextHistory,
          refinement: refinementText
        })
      });
      const rawText = await res.text();
      let json: any = null;
      try {
        json = rawText ? JSON.parse(rawText) : null;
      } catch {
        throw new Error(`Servidor retornou resposta inválida (HTTP ${res.status}).`);
      }
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `Erro HTTP ${res.status} ao consultar triagem.`);
      }
      setCurrentResult(json.data);
      setCustomAnswer('');
      setRefinementInput('');
    } catch (err: any) {
      const msg = err?.message || 'Erro de comunicação com o assistente de triagem.';
      setErrorMsg(msg);
      addToast(msg, 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleStartTriage = (symptomText?: string) => {
    const clean = String(symptomText ?? symptomInput).trim();
    if (!clean) {
      addToast('Digite ou selecione o sintoma relatado pelo cliente.', 'warning');
      symptomInputRef.current?.focus();
      return;
    }
    setActiveSymptom(clean);
    setSymptomInput(clean);
    setHistory([]);
    setCurrentResult(null);
    setAddedCodes({});
    setRegisteredShortages({});
    callTriageApi(clean, []);
  };

  const handleAnswerQuestion = (answerText: string) => {
    if (!currentResult || currentResult.status !== 'question') return;
    const cleanAnswer = String(answerText || '').trim();
    if (!cleanAnswer) return;

    const nextHistory: TriageHistoryItem[] = [
      ...history,
      { question: currentResult.question, answer: cleanAnswer }
    ];
    setHistory(nextHistory);
    callTriageApi(activeSymptom, nextHistory);
  };

  const handleSkipToRecommendation = () => {
    if (!activeSymptom) return;
    callTriageApi(
      activeSymptom,
      history,
      'Cliente com pressa: gerar recomendação agora com base nas informações já coletadas.'
    );
  };

  const handleRefineRecommendation = (text?: string) => {
    const clean = String(text ?? refinementInput).trim();
    if (!clean || !activeSymptom) return;
    const nextHistory: TriageHistoryItem[] = [
      ...history,
      { question: 'Ajuste solicitado no balcão', answer: clean }
    ];
    setHistory(nextHistory);
    callTriageApi(activeSymptom, nextHistory, clean);
  };

  const handleGoBackStep = () => {
    if (isLoading || !activeSymptom) return;
    if (history.length === 0) {
      handleReset();
      return;
    }
    const prevHistory = history.slice(0, -1);
    setHistory(prevHistory);
    callTriageApi(activeSymptom, prevHistory);
  };

  const handleReset = () => {
    setActiveSymptom('');
    setSymptomInput('');
    setHistory([]);
    setCurrentResult(null);
    setErrorMsg('');
    setCustomAnswer('');
    setRefinementInput('');
    setAddedCodes({});
    setRegisteredShortages({});
    setTimeout(() => symptomInputRef.current?.focus(), 60);
  };

  const handleAddProduct = (prod: TriageStockProduct, goToPdv: boolean) => {
    onAddProductToCart(prod.rawProduct || prod, 1, goToPdv);
    setAddedCodes((prev) => ({
      ...prev,
      [prod.code]: (prev[prod.code] || 0) + 1
    }));
  };

  const handleRegisterShortage = async (activeIngredient: string) => {
    if (!activeIngredient || registeredShortages[activeIngredient]) return;
    try {
      const payload = {
        id: `triage_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        productName: activeIngredient.toUpperCase(),
        type: 'Medicamento',
        clientInquiry: true,
        notes: `Falta identificada na Triagem PDV (Sintoma: ${activeSymptom})`,
        createdAt: new Date().toISOString(),
        userName: operatorName || 'PDV',
        purchased: false,
        ordered: false
      };
      const res = await fetch('/api/shortages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw new Error('Falha ao registrar falta.');
      setRegisteredShortages((prev) => ({ ...prev, [activeIngredient]: true }));
      addToast(`📋 Falta registrada em Compras: ${activeIngredient}`, 'success');
    } catch (err: any) {
      addToast(err?.message || 'Não foi possível registrar a falta.', 'error');
    }
  };

  const renderStockTable = (products: TriageStockProduct[]) => (
    <div className="overflow-x-auto border border-slate-200 rounded-lg bg-white">
      <table className="w-full text-left text-xs border-collapse">
        <thead>
          <tr className="bg-slate-100 text-slate-600 border-b border-slate-200">
            <th className="py-1.5 px-2.5 font-bold whitespace-nowrap">Medicamento em Estoque</th>
            <th className="py-1.5 px-2 font-bold text-center whitespace-nowrap w-20">Estoque</th>
            <th className="py-1.5 px-2 font-bold text-center whitespace-nowrap w-20">Giro 30d</th>
            <th className="py-1.5 px-2 font-bold text-right whitespace-nowrap w-24">À Vista</th>
            <th className="py-1.5 px-2 font-bold text-right whitespace-nowrap w-24">Crediário</th>
            <th className="py-1.5 px-2.5 font-bold text-right whitespace-nowrap w-40">Ações</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {products.map((prod) => {
            const qtyAdded = addedCodes[prod.code] || 0;
            const hasPromo = prod.promo_price > 0 && prod.promo_price < prod.sale_price;
            const crediarioDisplay =
              prod.crediario_price > 0
                ? Math.max(prod.effective_price, prod.crediario_price)
                : prod.promo_vista === 'S' && prod.sale_price > prod.effective_price
                ? prod.sale_price
                : prod.effective_price;

            const rowHighlight =
              prod.spotlight === 'TOP_SELLER'
                ? 'bg-amber-50/60 hover:bg-amber-50'
                : prod.spotlight === 'SLOW_MOVER'
                ? 'bg-sky-50/60 hover:bg-sky-50'
                : 'hover:bg-teal-50/50';

            return (
              <tr key={prod.code} className={`${rowHighlight} transition-colors`}>
                <td className="py-1.5 px-2.5">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold text-slate-800 leading-tight">{prod.name}</span>
                    {prod.spotlight === 'TOP_SELLER' && (
                      <span
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-amber-100 border border-amber-300 text-amber-900 font-black text-[10px] whitespace-nowrap"
                        title="Item mais vendido da loja entre os equivalentes em estoque"
                      >
                        <Trophy size={10} className="text-amber-600" />
                        Campeão de Vendas
                      </span>
                    )}
                    {prod.spotlight === 'SLOW_MOVER' && (
                      <span
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-sky-100 border border-sky-300 text-sky-900 font-black text-[10px] whitespace-nowrap"
                        title="Equivalente com menor giro em estoque — boa oportunidade para girar prateleira"
                      >
                        <TrendingDown size={10} className="text-sky-600" />
                        Menor Giro (Girar Estoque)
                      </span>
                    )}
                    {prod.requires_guidance && (
                      <span
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-orange-100 border border-orange-300 text-orange-900 font-bold text-[10px] whitespace-nowrap"
                        title="Tarja Vermelha sem retenção: exige orientação farmacêutica / receita"
                      >
                        Orientação / Receita
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 text-[10px] text-slate-500 mt-0.5 flex-wrap">
                    <span className="font-mono">Cód: {prod.code}</span>
                    {prod.barcode && <span className="font-mono">• EAN: {prod.barcode}</span>}
                  </div>
                </td>
                <td className="py-1.5 px-2 text-center whitespace-nowrap">
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold text-[11px]">
                    <Package size={11} />
                    {prod.stock_qty} un
                  </span>
                </td>
                <td className="py-1.5 px-2 text-center whitespace-nowrap">
                  <span
                    className={`font-bold text-[11px] ${
                      (prod.vendas_30d || 0) === 0
                        ? 'text-sky-700'
                        : 'text-slate-700'
                    }`}
                  >
                    {prod.vendas_30d || 0} un
                  </span>
                </td>
                <td className="py-1.5 px-2 text-right whitespace-nowrap">
                  <div className="font-black text-emerald-700 text-xs">
                    {formatBRL(prod.effective_price)}
                  </div>
                  {hasPromo && (
                    <div className="text-[10px] text-slate-400 line-through">
                      {formatBRL(prod.sale_price)}
                    </div>
                  )}
                </td>
                <td className="py-1.5 px-2 text-right whitespace-nowrap font-semibold text-slate-600">
                  {formatBRL(crediarioDisplay)}
                </td>
                <td className="py-1.5 px-2.5 text-right whitespace-nowrap">
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        onOpenPosology({
                          code: prod.code,
                          barcode: prod.barcode,
                          name: prod.name
                        })
                      }
                      className="p-1.5 rounded-md border border-slate-200 bg-slate-50 hover:bg-indigo-50 hover:border-indigo-300 text-indigo-700 transition cursor-pointer"
                      title="Ver Bula, Posologia e Contraindicações"
                    >
                      <Pill size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddProduct(prod, false)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-teal-600 hover:bg-teal-700 text-white font-bold text-[11px] transition cursor-pointer shadow-xs"
                      title="Adicionar ao carrinho do PDV e continuar nesta tela"
                    >
                      <Plus size={12} />
                      <span>{qtyAdded > 0 ? `+1 (${qtyAdded})` : 'Carrinho'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddProduct(prod, true)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] transition cursor-pointer shadow-xs"
                      title="Adicionar e abrir o PDV / Caixa para finalizar venda"
                    >
                      <ShoppingCart size={12} />
                      <span>Vender</span>
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-2.5 p-2.5 overflow-hidden bg-[#e8eef5] min-h-0">
      {/* COLUNA ESQUERDA (4/12): QUEIXA INICIAL, HISTÓRICO DA TRIAGEM E ORIENTAÇÕES */}
      <section className="lg:col-span-4 flex flex-col gap-2.5 min-h-0 overflow-hidden">
        <div className="bg-white rounded-xl border border-slate-300 shadow-sm flex flex-col min-h-0 overflow-hidden flex-1">
          {/* Cabeçalho */}
          <div className="px-3.5 py-2.5 bg-gradient-to-r from-teal-700 to-emerald-700 text-white flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2">
              <Stethoscope size={18} className="text-teal-200" />
              <div>
                <h2 className="text-sm font-black leading-tight">Indicação por Sintomas</h2>
                <p className="text-[10px] text-teal-100">Híbrido (Árvore 0ms + IA) • Estoque Real</p>
              </div>
            </div>
            {activeSymptom && (
              <button
                type="button"
                onClick={handleReset}
                disabled={isLoading}
                className="flex items-center gap-1 px-2 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white text-[11px] font-bold transition cursor-pointer disabled:opacity-50"
                title="Iniciar um novo atendimento de triagem"
              >
                <RotateCcw size={12} />
                <span>Novo</span>
              </button>
            )}
          </div>

          {/* Corpo da coluna esquerda */}
          <div className="p-3 flex-1 overflow-y-auto space-y-3 min-h-0">
            {!activeSymptom ? (
              <>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleStartTriage();
                  }}
                  className="space-y-2"
                >
                  <label className="block text-xs font-bold text-slate-700">
                    Qual sintoma o cliente relatou?
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      ref={symptomInputRef}
                      type="text"
                      value={symptomInput}
                      onChange={(e) => setSymptomInput(e.target.value)}
                      placeholder="Ex: tosse seca, dor de garganta, azia..."
                      className="flex-1 px-3 py-2 rounded-lg border border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                      disabled={isLoading}
                    />
                    <button
                      type="submit"
                      disabled={isLoading || !symptomInput.trim()}
                      className="px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                    >
                      <Send size={13} />
                      <span>Iniciar</span>
                    </button>
                  </div>
                </form>

                {/* Chips de Sintomas Frequentes */}
                <div className="pt-1">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                      15 Sintomas Campeões (Instantâneo)
                    </span>
                    <Zap size={12} className="text-amber-500" />
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {quickSymptoms.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        disabled={isLoading}
                        onClick={() => handleStartTriage(item.label)}
                        className="text-left px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-teal-50 hover:border-teal-400 hover:text-teal-900 transition cursor-pointer group"
                      >
                        <div className="text-xs font-bold text-slate-800 group-hover:text-teal-900 truncate">
                          {item.label}
                        </div>
                        <div className="text-[10px] text-slate-500">{item.category}</div>
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <>
                {/* Queixa Ativa */}
                <div className="p-2.5 rounded-lg bg-teal-50 border border-teal-200 flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[10px] font-bold uppercase text-teal-700 tracking-wide">
                      Queixa Inicial do Cliente
                    </div>
                    <div className="text-sm font-black text-teal-950 mt-0.5">{activeSymptom}</div>
                  </div>
                  {currentResult?.mode && (
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                        currentResult.mode === 'LOCAL_TREE'
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-indigo-100 text-indigo-800'
                      }`}
                    >
                      {currentResult.mode === 'LOCAL_TREE' ? (
                        <>
                          <Zap size={10} /> Instantâneo
                        </>
                      ) : (
                        <>
                          <Sparkles size={10} /> IA Clínica
                        </>
                      )}
                    </span>
                  )}
                </div>

                {/* Trilha de Perguntas & Respostas */}
                {history.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase text-slate-500 tracking-wide">
                        Respostas Coletadas ({history.length})
                      </span>
                      <button
                        type="button"
                        onClick={handleGoBackStep}
                        disabled={isLoading}
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-600 hover:text-teal-700 cursor-pointer disabled:opacity-50"
                      >
                        <ArrowLeft size={12} />
                        <span>Voltar etapa</span>
                      </button>
                    </div>
                    <div className="space-y-1.5">
                      {history.map((h, idx) => (
                        <div
                          key={idx}
                          className="p-2 rounded-lg bg-slate-50 border border-slate-200 text-xs"
                        >
                          <div className="text-[11px] text-slate-500 leading-snug">
                            <span className="font-bold text-slate-600">{idx + 1}.</span> {h.question}
                          </div>
                          <div className="font-bold text-slate-800 mt-0.5 flex items-center gap-1">
                            <ChevronRight size={12} className="text-teal-600 shrink-0" />
                            <span>{h.answer}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Orientações do Farmacêutico (quando chegou na recomendação) */}
                {currentResult?.status === 'recommendation' && (
                  <>
                    {currentResult.clinical_summary && (
                      <div className="p-2.5 rounded-lg bg-indigo-50 border border-indigo-200">
                        <div className="text-[10px] font-bold uppercase text-indigo-700 tracking-wide mb-0.5">
                          Resumo do Quadro
                        </div>
                        <p className="text-xs text-indigo-950 leading-relaxed">
                          {currentResult.clinical_summary}
                        </p>
                      </div>
                    )}

                    {currentResult.pharmacist_guidance.length > 0 && (
                      <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 space-y-1.5">
                        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase text-amber-800 tracking-wide">
                          <Info size={13} />
                          <span>O que orientar ao cliente</span>
                        </div>
                        <ul className="space-y-1 text-xs text-amber-950 list-disc pl-4">
                          {currentResult.pharmacist_guidance.map((tip, i) => (
                            <li key={i} className="leading-snug">
                              {tip}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Refinamento Pós-Recomendação */}
                    <div className="pt-1 border-t border-slate-200 space-y-2">
                      <div className="text-[11px] font-bold uppercase text-slate-500 tracking-wide">
                        Ajustar recomendação
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {currentResult.refinement_suggestions.map((sug, i) => (
                          <button
                            key={i}
                            type="button"
                            disabled={isLoading}
                            onClick={() => handleRefineRecommendation(sug)}
                            className="px-2 py-1 rounded-md border border-teal-200 bg-teal-50 hover:bg-teal-100 text-teal-900 text-[11px] font-semibold transition cursor-pointer disabled:opacity-50"
                          >
                            {sug}
                          </button>
                        ))}
                      </div>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleRefineRecommendation();
                        }}
                        className="flex gap-1.5"
                      >
                        <input
                          ref={refinementRef}
                          type="text"
                          value={refinementInput}
                          onChange={(e) => setRefinementInput(e.target.value)}
                          placeholder="Ex: prefere gotas, tem diabetes, mais barato..."
                          className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:ring-2 focus:ring-teal-500"
                          disabled={isLoading}
                        />
                        <button
                          type="submit"
                          disabled={isLoading || !refinementInput.trim()}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold transition cursor-pointer disabled:opacity-50"
                        >
                          Refinar
                        </button>
                      </form>
                    </div>
                  </>
                )}
              </>
            )}
          </div>

          {/* Rodapé de Boas Práticas */}
          <div className="px-3 py-2 bg-slate-50 border-t border-slate-200 text-[10px] text-slate-500 flex items-start gap-1.5 shrink-0">
            <ShieldAlert size={13} className="text-teal-600 shrink-0 mt-0.5" />
            <span>
              Exibe <strong>MIPs + Tarja Vermelha sem retenção</strong> (com aviso de orientação). Psicotrópicos e antibióticos são bloqueados automaticamente.
            </span>
          </div>
        </div>
      </section>

      {/* COLUNA DIREITA (8/12): PERGUNTA ATIVA OU RECOMENDAÇÕES EM ESTOQUE REAL */}
      <section className="lg:col-span-8 flex flex-col min-h-0 overflow-hidden">
        <div className="bg-white rounded-xl border border-slate-300 shadow-sm flex flex-col flex-1 min-h-0 overflow-hidden">
          {/* Estado Inicial */}
          {!activeSymptom && !isLoading && (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center max-w-2xl mx-auto">
              <div className="w-14 h-14 rounded-2xl bg-teal-100 text-teal-700 flex items-center justify-center mb-3 shadow-xs">
                <Stethoscope size={30} />
              </div>
              <h3 className="text-lg font-black text-slate-800">
                Assistente de Indicação Clínica no Balcão
              </h3>
              <p className="text-xs sm:text-sm text-slate-600 mt-1.5 leading-relaxed">
                Descreva o sintoma do cliente ao lado (como <strong>&ldquo;tosse seca&rdquo;</strong>). O sistema conduz perguntas rápidas e mostra os medicamentos <strong>disponíveis no estoque da farmácia</strong>, destacando o{' '}
                <strong className="text-amber-700">🏆 Campeão de Vendas</strong> e o{' '}
                <strong className="text-sky-700">🔄 Menor Giro (Girar Estoque)</strong>.
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 mt-5 w-full text-left">
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="text-xs font-black text-teal-700 mb-1">1. Instantâneo ou Livre</div>
                  <p className="text-[11px] text-slate-600">
                    15 sintomas campeões respondem em 0ms; sintomas diferentes acionam IA clínica.
                  </p>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="text-xs font-black text-teal-700 mb-1">2. Campeão + Menor Giro</div>
                  <p className="text-[11px] text-slate-600">
                    Veja lado a lado o mais vendido e o equivalente parado para girar estoque.
                  </p>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="text-xs font-black text-teal-700 mb-1">3. Ação Direta no PDV</div>
                  <p className="text-[11px] text-slate-600">
                    Consulte bula, adicione ao carrinho com complementares ou clique em Vender.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Carregando */}
          {isLoading && (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
              <RefreshCw size={32} className="text-teal-600 animate-spin mb-3" />
              <div className="text-sm font-black text-slate-800">
                Analisando quadro clínico e cruzando com o estoque da Bela Farma...
              </div>
              <p className="text-xs text-slate-500 mt-1">
                Buscando Campeão de Vendas, Menor Giro e itens complementares disponíveis
              </p>
            </div>
          )}

          {/* Banner de erro (visível mesmo se houver etapa anterior na tela) */}
          {!isLoading && errorMsg && (
            <div className="mx-4 mt-4 p-3.5 rounded-xl bg-rose-50 border-2 border-rose-300 text-rose-950 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <AlertTriangle size={20} className="text-rose-600 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-xs font-black uppercase text-rose-700">
                    Erro ao processar esta etapa da triagem
                  </div>
                  <div className="text-xs text-rose-900 mt-0.5 break-words">{errorMsg}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => callTriageApi(activeSymptom, history)}
                className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer shrink-0"
              >
                Tentar novamente
              </button>
            </div>
          )}

          {/* MODO PERGUNTA ATIVA */}
          {!isLoading && currentResult?.status === 'question' && (
            <div className="flex-1 flex flex-col p-5 overflow-y-auto min-h-0">
              <div className="flex items-center justify-between mb-4">
                <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-teal-100 text-teal-800 text-xs font-black">
                  <HelpCircle size={14} />
                  <span>
                    Pergunta {currentResult.step_number} de {currentResult.estimated_total_steps}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleSkipToRecommendation}
                  className="text-xs font-bold text-slate-500 hover:text-teal-700 underline cursor-pointer"
                >
                  Ver recomendações agora →
                </button>
              </div>

              <div className="w-full h-1.5 bg-slate-200 rounded-full overflow-hidden mb-5">
                <div
                  className="h-full bg-teal-600 transition-all duration-300"
                  style={{
                    width: `${Math.min(
                      95,
                      Math.round(
                        (currentResult.step_number /
                          Math.max(currentResult.estimated_total_steps, 1)) *
                          100
                      )
                    )}%`
                  }}
                />
              </div>

              {currentResult.red_flag && currentResult.red_flag_message && (
                <div className="mb-4 p-3 rounded-xl bg-rose-50 border-2 border-rose-300 text-rose-900 flex items-start gap-2.5">
                  <AlertTriangle size={20} className="text-rose-600 shrink-0 mt-0.5" />
                  <div>
                    <div className="text-xs font-black uppercase">Atenção — Sinal de Alerta</div>
                    <p className="text-xs mt-0.5 leading-relaxed">
                      {currentResult.red_flag_message}
                    </p>
                  </div>
                </div>
              )}

              <div className="max-w-2xl">
                <h3 className="text-lg sm:text-xl font-black text-slate-900 leading-snug">
                  {currentResult.question}
                </h3>
                {currentResult.hint && (
                  <p className="text-xs text-slate-500 mt-1.5 flex items-center gap-1.5">
                    <Sparkles size={13} className="text-teal-600 shrink-0" />
                    <span>{currentResult.hint}</span>
                  </p>
                )}

                {currentResult.options.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-5">
                    {currentResult.options.map((opt, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => handleAnswerQuestion(opt)}
                        className="flex items-center justify-between gap-2 text-left px-4 py-3 rounded-xl border-2 border-slate-200 bg-slate-50 hover:bg-teal-50 hover:border-teal-500 hover:shadow-sm transition cursor-pointer group"
                      >
                        <span className="text-sm font-bold text-slate-800 group-hover:text-teal-950">
                          {opt}
                        </span>
                        <ChevronRight
                          size={16}
                          className="text-slate-400 group-hover:text-teal-600 shrink-0"
                        />
                      </button>
                    ))}
                  </div>
                )}

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAnswerQuestion(customAnswer);
                  }}
                  className="mt-5 pt-4 border-t border-slate-200"
                >
                  <label className="block text-[11px] font-bold text-slate-500 uppercase mb-1.5">
                    Ou digite outra resposta do cliente:
                  </label>
                  <div className="flex gap-2">
                    <input
                      ref={customAnswerRef}
                      type="text"
                      value={customAnswer}
                      onChange={(e) => setCustomAnswer(e.target.value)}
                      placeholder="Ex: tem 4 anos, toma remédio para pressão, tosse há 2 dias..."
                      className="flex-1 px-3 py-2 rounded-lg border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-teal-500"
                    />
                    <button
                      type="submit"
                      disabled={!customAnswer.trim()}
                      className="px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                    >
                      <Send size={13} />
                      <span>Responder</span>
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* MODO RECOMENDAÇÃO FINAL COM ESTOQUE REAL */}
          {!isLoading && currentResult?.status === 'recommendation' && (
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2">
                  <CheckCircle2 size={18} className="text-emerald-600" />
                  <div>
                    <h3 className="text-sm font-black text-slate-900">
                      Medicamentos Recomendados em Estoque
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      {currentResult.total_in_stock_matches > 0
                        ? `${currentResult.total_in_stock_matches} opção(ões) disponível(is) • Destaque: Campeão de Vendas + Menor Giro`
                        : 'Nenhuma correspondência direta com estoque positivo para este filtro'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleReset}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold transition cursor-pointer"
                >
                  <RotateCcw size={13} />
                  <span>Novo Atendimento</span>
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-4 min-h-0">
                {/* Banner de Red Flag */}
                {currentResult.red_flag && (
                  <div className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-400 text-rose-950 flex items-start gap-3">
                    <AlertTriangle size={22} className="text-rose-600 shrink-0 mt-0.5" />
                    <div>
                      <div className="text-xs font-black uppercase text-rose-700">
                        Sinal de Alerta — Orientar Avaliação Médica
                      </div>
                      <p className="text-xs sm:text-sm mt-0.5 leading-relaxed font-medium">
                        {currentResult.red_flag_message ||
                          'Os sintomas relatados sugerem necessidade de avaliação médica antes da automedicação.'}
                      </p>
                    </div>
                  </div>
                )}

                {/* Recomendações Principais em Estoque */}
                {currentResult.recommendations.length > 0 ? (
                  currentResult.recommendations.map((rec, idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2.5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-teal-600 text-white text-[11px] font-black">
                              {idx + 1}
                            </span>
                            <h4 className="text-sm font-black text-slate-900">
                              {rec.active_ingredient}
                            </h4>
                            {rec.therapeutic_role && (
                              <span className="px-2 py-0.5 rounded-full bg-teal-100 text-teal-800 text-[10px] font-bold">
                                {rec.therapeutic_role}
                              </span>
                            )}
                            {rec.requires_guidance && (
                              <span className="px-2 py-0.5 rounded-full bg-orange-100 border border-orange-300 text-orange-900 text-[10px] font-bold">
                                Orientação Farmacêutica / Receita
                              </span>
                            )}
                          </div>
                          {rec.why_recommended && (
                            <p className="text-xs text-slate-700 mt-1">{rec.why_recommended}</p>
                          )}
                        </div>
                      </div>

                      {(rec.dosage_tip || rec.caution) && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px]">
                          {rec.dosage_tip && (
                            <div className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700">
                              <span className="font-bold text-slate-900">Posologia usual: </span>
                              {rec.dosage_tip}
                            </div>
                          )}
                          {rec.caution && (
                            <div className="px-2.5 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900">
                              <span className="font-bold">Atenção: </span>
                              {rec.caution}
                            </div>
                          )}
                        </div>
                      )}

                      {renderStockTable(rec.stock_products)}
                    </div>
                  ))
                ) : (
                  <div className="p-5 rounded-xl bg-amber-50 border border-amber-200 text-center">
                    <div className="text-sm font-bold text-amber-900">
                      Não encontramos produtos com estoque positivo para os ativos principais.
                    </div>
                    <p className="text-xs text-amber-800 mt-1">
                      Você pode usar os botões de ajuste à esquerda ou registrar a falta abaixo.
                    </p>
                  </div>
                )}

                {/* Alívio Complementar em Estoque */}
                {currentResult.complementary.length > 0 && (
                  <div className="space-y-2.5 pt-2 border-t border-slate-200">
                    <div className="flex items-center gap-1.5 text-xs font-black uppercase text-indigo-700 tracking-wide">
                      <Sparkles size={14} />
                      <span>Alívio Complementar em Estoque</span>
                    </div>
                    {currentResult.complementary.map((comp, idx) => (
                      <div
                        key={idx}
                        className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-3 space-y-2"
                      >
                        <div>
                          <div className="text-xs font-black text-indigo-950">
                            {comp.active_ingredient}{' '}
                            {comp.therapeutic_role && (
                              <span className="font-semibold text-indigo-700">
                                — {comp.therapeutic_role}
                              </span>
                            )}
                          </div>
                          {comp.why_recommended && (
                            <p className="text-[11px] text-slate-700 mt-0.5">
                              {comp.why_recommended}
                            </p>
                          )}
                        </div>
                        {renderStockTable(comp.stock_products)}
                      </div>
                    ))}
                  </div>
                )}

                {/* Aviso discreto de itens sem estoque com botão Registrar Falta */}
                {currentResult.unavailable_recommendations.length > 0 && (
                  <div className="p-3 rounded-xl bg-slate-100 border border-slate-200 text-xs text-slate-600">
                    <div className="font-bold text-slate-700 mb-2">
                      Opções indicadas sem estoque no momento na loja:
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {currentResult.unavailable_recommendations.map((u, idx) => {
                        const alreadyLogged = Boolean(registeredShortages[u.active_ingredient]);
                        return (
                          <div
                            key={idx}
                            className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-white border border-slate-300"
                          >
                            <span className="text-[11px] font-semibold text-slate-700">
                              {u.active_ingredient}
                            </span>
                            <button
                              type="button"
                              disabled={alreadyLogged}
                              onClick={() => handleRegisterShortage(u.active_ingredient)}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold transition cursor-pointer ${
                                alreadyLogged
                                  ? 'bg-emerald-100 text-emerald-800 cursor-default'
                                  : 'bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200'
                              }`}
                              title="Registrar falta na lista de compras da farmácia"
                            >
                              <ClipboardPlus size={11} />
                              <span>{alreadyLogged ? 'Falta Registrada' : 'Registrar Falta'}</span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    </main>
  );
};
