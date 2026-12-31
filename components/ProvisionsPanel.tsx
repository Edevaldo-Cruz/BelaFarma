import React, { useState, useEffect, useMemo } from 'react';
import { 
  PiggyBank, 
  Landmark, 
  ShieldCheck, 
  Calendar as CalendarIcon, 
  TrendingUp, 
  CheckCircle2, 
  Clock, 
  Layers, 
  Info, 
  RefreshCw, 
  Filter, 
  XCircle, 
  Scale, 
  Sparkles, 
  UserCheck, 
  DollarSign, 
  Sliders, 
  ChevronDown, 
  ChevronUp, 
  Calculator, 
  ArrowRight,
  Building2,
  Package,
  Barcode,
  Plus,
  Trash2,
  Download,
  X,
  Send,
  List
} from 'lucide-react';
import { CashClosingRecord, FixedAccount } from '../types';
import { useToast } from './ToastContext';

import { getLocalDateKey } from '../utils';
import { computePeriodDistribution, isActivePeriod, shouldShowPeriodControls } from '../utils/periodAllocation';

interface PricingAverages {
  totalModifiedProducts: number;
  simpleAverages: {
    proLabore1Pct: number;
    proLabore2Pct: number;
    proLaboreTotalPct: number;
    custoFixoPct: number;
    impostoPct: number;
    taxaCartaoPct: number;
    custosVariaveisPct: number;
    margemLiquidaPct: number;
    markupDivisor: number;
    markupMultiplicador: number;
  };
  weightedAverages: {
    proLaboreTotalPct: number;
    custoFixoPct: number;
    impostoPct: number;
    taxaCartaoPct: number;
    custosVariaveisPct: number;
    margemLiquidaPct: number;
    totalEstoqueValor: number;
  };
  items: any[];
}

export interface SalesMixCustomItem {
  produtoId: number;
  descricao: string;
  vendas: number;
  qtd: number;
  prolaborePct: number;
  prolaboreValor: number;
}

export interface SalesMixDailyRecord {
  date: string;
  sales: number;
  prolabore: number;
  socio1: number;
  socio2: number;
  lucro: number;
  impostos: number;
  effectiveProlaborePct: number;
  effectiveSocio1Pct: number;
  effectiveSocio2Pct: number;
  effectiveLucroPct: number;
  effectiveImpostosPct: number;
  customCount: number;
  totalItems: number;
  customItems: SalesMixCustomItem[];
  crediarioReceived?: number;
  crediarioPayments?: Array<{ id: number; cliente: string; valor: number }>;
  totalDiscounts?: number;
}

export interface SalesMixResponse {
  success: boolean;
  monthSummary: {
    totalSales: number;
    totalProlabore: number;
    totalSocio1: number;
    totalSocio2: number;
    totalLucro: number;
    totalImpostos: number;
    effectiveProlaborePct: number;
    effectiveSocio1Pct: number;
    effectiveSocio2Pct: number;
    effectiveLucroPct: number;
    effectiveImpostosPct: number;
    totalCustomItemsCount: number;
    totalCrediarioReceived?: number;
    totalDiscounts?: number;
  };
  dailyBreakdown: Record<string, SalesMixDailyRecord>;
  totalDays: number;
}

interface ProvisionsPanelProps {
  cashClosings: CashClosingRecord[];
  fixedAccounts?: FixedAccount[];
}

const formatBRL = (val: number) => 
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val || 0);

const getDateKey = (rawDate: string): string => {
  return getLocalDateKey(rawDate);
};

const formatClosingDate = (rawDate: string): { dateFormatted: string; weekday: string } => {
  if (!rawDate) return { dateFormatted: '--/--/----', weekday: '' };
  const dateOnly = getLocalDateKey(rawDate);
  const parts = dateOnly.split('-');
  if (parts.length !== 3) return { dateFormatted: rawDate, weekday: '' };
  const [y, m, d] = parts.map(Number);
  const dateFormatted = `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
  const dt = new Date(y, m - 1, d);
  const weekdays = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
  const weekday = weekdays[dt.getDay()] || '';
  return { dateFormatted, weekday };
};

export const ProvisionsPanel: React.FC<ProvisionsPanelProps> = ({ cashClosings }) => {
  const { addToast } = useToast();
  const [selectedMonth, setSelectedMonth] = useState(new Date().getMonth());
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear());
  const [paidProvisionsDates, setPaidProvisionsDates] = useState<string[]>([]);
  const [isUpdating, setIsUpdating] = useState(false);
  const [filterMode, setFilterMode] = useState<'provisioned' | 'all' | 'pending'>('provisioned');

  // Integração com as Médias da Gestão de Preço / Precificação e Mix de Vendas
  const [pricingAverages, setPricingAverages] = useState<PricingAverages | null>(null);
  const [isLoadingAverages, setIsLoadingAverages] = useState(false);
  const [salesMixData, setSalesMixData] = useState<SalesMixResponse | null>(null);
  const [isLoadingMix, setIsLoadingMix] = useState(false);

  const [provisionRateMode, setProvisionRateMode] = useState<'mix' | 'pricing' | 'standard'>(() => {
    try {
      const saved = localStorage.getItem('belafarma_provision_rate_mode') as any;
      if (saved === 'mix' || saved === 'pricing' || saved === 'standard') return saved;
      return 'mix';
    } catch (e) {
      return 'mix';
    }
  });
  const [isPricingExpanded, setIsPricingExpanded] = useState(true);
  const [simClosingValue, setSimClosingValue] = useState<string>('');
  const [creditCardInvoice, setCreditCardInvoice] = useState<number>(1511.66);

  // Busca o valor da fatura do cartão para o mês
  const fetchCreditCardInvoice = async () => {
    try {
      const monthStr = String(selectedMonth + 1).padStart(2, '0');
      const res = await fetch(`/api/settings/credit_card_invoice_${selectedYear}_${monthStr}`);
      if (res.ok) {
        const d = await res.json();
        if (d && d.value && Number(d.value) > 0) {
          setCreditCardInvoice(Number(d.value));
          return;
        }
      }
      const resCur = await fetch('/api/settings/credit_card_current_invoice');
      if (resCur.ok) {
        const dCur = await resCur.json();
        if (dCur && dCur.value && Number(dCur.value) > 0) {
          setCreditCardInvoice(Number(dCur.value));
        }
      }
    } catch (e) {}
  };

  // Busca configurações de datas de provisões pagas
  const fetchPaidDates = async () => {
    try {
      const res = await fetch('/api/settings/paid_provisions_dates');
      if (res.ok) {
        const d = await res.json();
        if (d && d.value) {
          try {
            const parsed = JSON.parse(d.value);
            if (Array.isArray(parsed)) setPaidProvisionsDates(parsed);
          } catch(e) {}
        }
      }
    } catch (err) {
      console.error('Erro ao buscar status de provisões pagas:', err);
    }
  };

  // Busca as médias calculadas pelo Gestão de Preço
  const fetchPricingAverages = async () => {
    setIsLoadingAverages(true);
    try {
      const res = await fetch('/api/price-manager/customizations/averages');
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setPricingAverages(data);
        }
      }
    } catch (err) {
      console.error('Erro ao buscar médias de precificação:', err);
    } finally {
      setIsLoadingAverages(false);
    }
  };

  // Busca o mix ponderado de vendas item a item sem crediário
  const fetchSalesMix = async () => {
    setIsLoadingMix(true);
    try {
      const res = await fetch(`/api/provisions/sales-mix?year=${selectedYear}&month=${selectedMonth}`);
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setSalesMixData(data);
        }
      }
    } catch (err) {
      console.error('Erro ao buscar mix de vendas:', err);
    } finally {
      setIsLoadingMix(false);
    }
  };

  // Contabilização de Pró-labore & Cálculo de INSS
  const [prolaboreInssSummary, setProlaboreInssSummary] = useState<any | null>(null);
  const [isLoadingInss, setIsLoadingInss] = useState(false);

  // Histórico de Envios / Retiradas de Pró-labore (Edevaldo & Nayane)
  interface WithdrawalItem {
    id: string;
    partner: 'Edevaldo' | 'Nayane';
    amount: number;
    withdrawal_date: string;
    competencia: string;
    source_account: string;
    description: string;
    external_tx_id?: string | null;
    created_by?: string | null;
    created_at: string;
  }
  const [withdrawals, setWithdrawals] = useState<WithdrawalItem[]>([]);
  const [withdrawalsSummary, setWithdrawalsSummary] = useState<{ count: number; totalEdevaldo: number; totalNayane: number; totalGeral: number }>({
    count: 0,
    totalEdevaldo: 0,
    totalNayane: 0,
    totalGeral: 0
  });
  const [isLoadingWithdrawals, setIsLoadingWithdrawals] = useState(false);
  const [isSyncingWithdrawals, setIsSyncingWithdrawals] = useState(false);
  const [isAddWithdrawalOpen, setIsAddWithdrawalOpen] = useState(false);
  const [isTransfersModalOpen, setIsTransfersModalOpen] = useState(false);
  const [transfersModalFilter, setTransfersModalFilter] = useState<'ALL' | 'Edevaldo' | 'Nayane'>('ALL');
  const [isSavingWithdrawal, setIsSavingWithdrawal] = useState(false);
  const [deleteWithdrawalTarget, setDeleteWithdrawalTarget] = useState<WithdrawalItem | null>(null);
  const [newWithdrawalPartner, setNewWithdrawalPartner] = useState<'Edevaldo' | 'Nayane'>('Edevaldo');
  const [newWithdrawalDate, setNewWithdrawalDate] = useState<string>(() => getLocalDateKey(new Date().toISOString()));
  const [newWithdrawalAmount, setNewWithdrawalAmount] = useState<string>('');
  const [newWithdrawalSource, setNewWithdrawalSource] = useState<string>('Mercado Pago');
  const [newWithdrawalDesc, setNewWithdrawalDesc] = useState<string>('');

  const fetchWithdrawals = async () => {
    setIsLoadingWithdrawals(true);
    try {
      const comp = `${selectedYear}-${String(selectedMonth + 1).padStart(2, '0')}`;
      const res = await fetch(`/api/provisions/withdrawals?competencia=${comp}`);
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setWithdrawals(Array.isArray(data.items) ? data.items : []);
          if (data.summary) setWithdrawalsSummary(data.summary);
        }
      }
    } catch (err) {
      console.error('Erro ao buscar histórico de envios de pró-labore:', err);
    } finally {
      setIsLoadingWithdrawals(false);
    }
  };

  const handleSyncWithdrawals = async (options?: { silent?: boolean }) => {
    const silent = Boolean(options?.silent);
    if (isSyncingWithdrawals) return;
    setIsSyncingWithdrawals(true);
    try {
      const comp = `${selectedYear}-${String(selectedMonth + 1).padStart(2, '0')}`;
      const res = await fetch('/api/provisions/withdrawals/sync-open-finance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bankFilter: 'all', competencia: comp })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        if (silent) return;
        throw new Error(data.error || 'Falha ao importar dos bancos via Open Finance');
      }
      if (!silent) {
        const contasCount = Number(data.accountsScanned || 0);
        const txCount = Number(data.totalTransactionsScanned || 0);
        const avisoErros = Array.isArray(data.errors) && data.errors.length > 0
          ? ` (falha em ${data.errors.length} conta(s))`
          : '';
        addToast(
          data.imported > 0
            ? `${data.imported} envio(s) importado(s) de ${contasCount} conta(s) (${txCount} lançamentos lidos, ${data.skipped || 0} já existente(s))${avisoErros}.`
            : `Nenhum envio novo encontrado em ${contasCount} conta(s) (${txCount} lançamentos lidos, ${data.skipped || 0} já registrado(s))${avisoErros}.`,
          data.imported > 0 ? 'success' : 'info'
        );
      }
      if (!silent || Number(data.imported || 0) > 0) {
        await fetchWithdrawals();
      }
    } catch (err: any) {
      if (!silent) {
        addToast(err?.message || 'Erro ao importar dos bancos via Open Finance', 'error');
      }
    } finally {
      setIsSyncingWithdrawals(false);
    }
  };

  const handleSaveWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault();
    const valNum = Number(String(newWithdrawalAmount).replace(',', '.'));
    if (!Number.isFinite(valNum) || valNum <= 0) {
      addToast('Informe um valor válido maior que zero.', 'error');
      return;
    }
    setIsSavingWithdrawal(true);
    try {
      const res = await fetch('/api/provisions/withdrawals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partner: newWithdrawalPartner,
          amount: valNum,
          withdrawal_date: newWithdrawalDate,
          source_account: newWithdrawalSource,
          description: newWithdrawalDesc
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Falha ao registrar envio');
      }
      addToast(`Envio de ${formatBRL(valNum)} para ${newWithdrawalPartner} registrado!`, 'success');
      setIsAddWithdrawalOpen(false);
      setNewWithdrawalAmount('');
      setNewWithdrawalDesc('');
      await fetchWithdrawals();
    } catch (err: any) {
      addToast(err?.message || 'Erro ao registrar envio', 'error');
    } finally {
      setIsSavingWithdrawal(false);
    }
  };

  const handleConfirmDeleteWithdrawal = async () => {
    if (!deleteWithdrawalTarget) return;
    try {
      const res = await fetch(`/api/provisions/withdrawals/${encodeURIComponent(deleteWithdrawalTarget.id)}`, {
        method: 'DELETE'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Falha ao excluir lançamento');
      }
      addToast('Lançamento removido do histórico.', 'success');
      setDeleteWithdrawalTarget(null);
      await fetchWithdrawals();
    } catch (err: any) {
      addToast(err?.message || 'Erro ao excluir lançamento', 'error');
    }
  };

  const fetchProlaboreInssSummary = async () => {
    setIsLoadingInss(true);
    try {
      const comp = `${selectedYear}-${String(selectedMonth + 1).padStart(2, '0')}`;
      const res = await fetch(`/api/provisions/prolabore-inss-summary?competencia=${comp}`);
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setProlaboreInssSummary(data);
        }
      }
    } catch (err) {
      console.error('Erro ao buscar resumo de pró-labore e INSS:', err);
    } finally {
      setIsLoadingInss(false);
    }
  };

  const handleToggleRateMode = (mode: 'mix' | 'pricing' | 'standard') => {
    setProvisionRateMode(mode);
    try {
      localStorage.setItem('belafarma_provision_rate_mode', mode);
      window.dispatchEvent(new CustomEvent('belafarma_provision_mode_changed', { detail: mode }));
    } catch (e) {}
    addToast(
      mode === 'mix'
        ? '⚡ Caixinhas agora calculam sobre o mix real dos itens vendidos no dia (excluindo crediário)!'
        : mode === 'pricing' 
          ? '📊 Caixinhas agora utilizam as médias salvas na Gestão de Preço!' 
          : '📋 Caixinhas retornaram ao padrão fixo (12% / 4% / 1%).', 
      'info'
    );
  };

  useEffect(() => {
    fetchPaidDates();
    fetchPricingAverages();
  }, []);

  useEffect(() => {
    fetchSalesMix();
    fetchProlaboreInssSummary();
    fetchCreditCardInvoice();
    fetchWithdrawals().finally(() => {
      handleSyncWithdrawals({ silent: true });
    });
  }, [selectedMonth, selectedYear]);

  useEffect(() => {
    const handleProvisionsUpdated = (e: any) => {
      if (e.detail && Array.isArray(e.detail)) {
        setPaidProvisionsDates(e.detail);
      } else {
        fetchPaidDates();
      }
    };

    const handleModeChanged = (e: any) => {
      if (e.detail && (e.detail === 'mix' || e.detail === 'pricing' || e.detail === 'standard')) {
        setProvisionRateMode(e.detail);
      }
    };

    const handleCCUpdated = (e: any) => {
      if (e.detail && e.detail.value) {
        setCreditCardInvoice(Number(e.detail.value));
      } else {
        fetchCreditCardInvoice();
      }
    };

    window.addEventListener('belafarma_provisions_updated', handleProvisionsUpdated);
    window.addEventListener('belafarma_provision_mode_changed', handleModeChanged);
    window.addEventListener('belafarma_credit_card_updated', handleCCUpdated);
    return () => {
      window.removeEventListener('belafarma_provisions_updated', handleProvisionsUpdated);
      window.removeEventListener('belafarma_provision_mode_changed', handleModeChanged);
      window.removeEventListener('belafarma_credit_card_updated', handleCCUpdated);
    };
  }, []);

  // Data de início oficial das provisões das caixinhas (ignora fechamentos anteriores a 31/08/2026)
  const PROVISION_START_DATE = '2026-08-31';

  // Fechamentos filtrados para o mês/ano selecionado a partir de 31/08/2026
  const monthClosings = useMemo(() => {
    return cashClosings
      .filter(c => {
        if (!c.date) return false;
        const dateOnly = getDateKey(c.date);
        if (dateOnly < PROVISION_START_DATE) return false;
        const [y, m] = dateOnly.split('-');
        return parseInt(y) === selectedYear && parseInt(m) - 1 === selectedMonth;
      })
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }, [cashClosings, selectedMonth, selectedYear]);

  // Faturamento total do mês selecionado excluindo crediário
  const totalMonthNetSales = useMemo(() => {
    return monthClosings.reduce((sum, c) => {
      const cred = Number(c.totalCrediario) || 0;
      return sum + Math.max(0, (Number(c.totalSales) || 0) - cred);
    }, 0);
  }, [monthClosings]);

  const totalMonthGrossSales = useMemo(() => {
    return monthClosings.reduce((sum, c) => sum + (Number(c.totalSales) || 0), 0);
  }, [monthClosings]);

  const totalMonthCrediario = useMemo(() => {
    return monthClosings.reduce((sum, c) => sum + (Number(c.totalCrediario) || 0), 0);
  }, [monthClosings]);

  // Faturamento base para provisões do mês: sempre a soma dos fechamentos de caixa do Belinha (líquido sem crediário)
  const totalMonthSales = useMemo(() => {
    return totalMonthNetSales;
  }, [totalMonthNetSales]);

  // Taxas ativas (dinâmicas conforme Mix de Vendas, Gestão de Preço ou Padrão)
  const activeRates = useMemo(() => {
    const defaultCustoFixoPct = (pricingAverages?.simpleAverages.custoFixoPct && pricingAverages.simpleAverages.custoFixoPct > 0)
      ? pricingAverages.simpleAverages.custoFixoPct
      : 28.6; // ~28.6% para cobrir as contas fixas da farmácia

    if (provisionRateMode === 'mix' && salesMixData?.monthSummary) {
      const summary = salesMixData.monthSummary;
      const prolabore = (summary.effectiveProlaborePct || 12) / 100;
      const socio1 = (summary.effectiveSocio1Pct || 6) / 100;
      const socio2 = (summary.effectiveSocio2Pct || 6) / 100;
      const tax = (summary.effectiveImpostosPct || 4) / 100;
      const reserve = (summary.effectiveLucroPct || 1) / 100;
      const custoFixo = defaultCustoFixoPct / 100;
      const cmv = Math.max(0.40, 1.0 - (prolabore + tax + reserve + custoFixo));

      return {
        prolabore,
        socio1,
        socio2,
        tax,
        reserve,
        custoFixo,
        cmv,
        prolaborePctDisplay: summary.effectiveProlaborePct,
        socio1PctDisplay: summary.effectiveSocio1Pct,
        socio2PctDisplay: summary.effectiveSocio2Pct,
        taxPctDisplay: summary.effectiveImpostosPct,
        reservePctDisplay: summary.effectiveLucroPct,
        custoFixoPctDisplay: defaultCustoFixoPct,
        cmvPctDisplay: Number((cmv * 100).toFixed(1)),
        isCustom: true,
        totalItems: summary.totalCustomItemsCount
      };
    }

    const hasCustom = pricingAverages && pricingAverages.totalModifiedProducts > 0;
    if (provisionRateMode === 'pricing' && hasCustom) {
      const avg = pricingAverages.simpleAverages;
      const prolabore = (avg.proLaboreTotalPct || 12) / 100;
      const socio1 = (avg.proLabore1Pct || avg.proLaboreTotalPct / 2 || 6) / 100;
      const socio2 = (avg.proLabore2Pct || avg.proLaboreTotalPct / 2 || 6) / 100;
      const tax = (avg.impostoPct || 4) / 100;
      const reserve = (avg.margemLiquidaPct || 1) / 100; // Lucro Líquido / Fundo de Reserva
      const custoFixo = (avg.custoFixoPct || defaultCustoFixoPct) / 100;
      const cmv = Math.max(0.40, 1.0 - (prolabore + tax + reserve + custoFixo));

      return {
        prolabore,
        socio1,
        socio2,
        tax,
        reserve,
        custoFixo,
        cmv,
        prolaborePctDisplay: avg.proLaboreTotalPct,
        socio1PctDisplay: avg.proLabore1Pct,
        socio2PctDisplay: avg.proLabore2Pct,
        taxPctDisplay: avg.impostoPct,
        reservePctDisplay: avg.margemLiquidaPct,
        custoFixoPctDisplay: avg.custoFixoPct || defaultCustoFixoPct,
        cmvPctDisplay: Number((cmv * 100).toFixed(1)),
        isCustom: true,
        totalItems: pricingAverages.totalModifiedProducts
      };
    }

    const custoFixo = defaultCustoFixoPct / 100;
    const cmv = Math.max(0.40, 1.0 - (0.12 + 0.04 + 0.01 + custoFixo));

    return {
      prolabore: 0.12,
      socio1: 0.06,
      socio2: 0.06,
      tax: 0.04,
      reserve: 0.01,
      custoFixo,
      cmv,
      prolaborePctDisplay: 12,
      socio1PctDisplay: 6,
      socio2PctDisplay: 6,
      taxPctDisplay: 4,
      reservePctDisplay: 1,
      custoFixoPctDisplay: defaultCustoFixoPct,
      cmvPctDisplay: Number((cmv * 100).toFixed(1)),
      isCustom: false,
      totalItems: pricingAverages?.totalModifiedProducts || 0
    };
  }, [provisionRateMode, salesMixData, pricingAverages]);

  const periodDist = useMemo(() => {
    const comp = `${selectedYear}-${String(selectedMonth + 1).padStart(2, '0')}`;
    if (!isActivePeriod(selectedYear, selectedMonth)) {
      return { applied: false, byDate: {}, summary: null };
    }
    const entries = monthClosings.map(c => {
      const cred = Number(c.totalCrediario) || 0;
      const net = Math.max(0, (Number(c.totalSales) || 0) - cred);
      const key = getDateKey(c.date);
      const dayMix = provisionRateMode === 'mix' ? salesMixData?.dailyBreakdown?.[key] : null;
      return {
        date: key,
        sales: net,
        rawTotal: dayMix ? dayMix.prolabore : net * activeRates.prolabore,
        rawS1: dayMix ? dayMix.socio1 : net * activeRates.socio1
      };
    });
    return computePeriodDistribution(entries, comp, {
      total: activeRates.prolabore,
      s1: activeRates.socio1,
      s2: activeRates.socio2
    });
  }, [monthClosings, selectedYear, selectedMonth, provisionRateMode, salesMixData, activeRates]);

  const showPeriodControls = shouldShowPeriodControls();

  // Cálculos das Caixinhas do Mês (calculadas sobre a soma dos fechamentos do Belinha)
  const prolaboreTotal = useMemo(() => {
    if (periodDist.applied && periodDist.summary) return periodDist.summary.totalVal;
    return totalMonthSales * activeRates.prolabore;
  }, [totalMonthSales, activeRates, periodDist]);

  const socio1Total = useMemo(() => {
    if (periodDist.applied && periodDist.summary) return periodDist.summary.totalS1;
    return totalMonthSales * activeRates.socio1;
  }, [totalMonthSales, activeRates, periodDist]);

  const socio2Total = useMemo(() => {
    if (periodDist.applied && periodDist.summary) return periodDist.summary.totalS2;
    return totalMonthSales * activeRates.socio2;
  }, [totalMonthSales, activeRates, periodDist]);

  const taxTotal = useMemo(() => {
    return totalMonthSales * activeRates.tax;
  }, [totalMonthSales, activeRates]);

  const reserveTotal = useMemo(() => {
    return totalMonthSales * activeRates.reserve;
  }, [totalMonthSales, activeRates]);

  const custoFixoTotal = useMemo(() => {
    return totalMonthSales * activeRates.custoFixo;
  }, [totalMonthSales, activeRates]);

  const cmvTotal = useMemo(() => {
    return totalMonthSales * activeRates.cmv;
  }, [totalMonthSales, activeRates]);

  const grandTotalProvisions = prolaboreTotal;

  // Percentuais efetivos para exibição nos cabeçalhos e cards
  const displayProlaborePct = useMemo(() => {
    if (periodDist.applied && periodDist.summary) return periodDist.summary.pctTotal;
    if (provisionRateMode === 'mix' && salesMixData?.monthSummary) {
      return salesMixData.monthSummary.effectiveProlaborePct;
    }
    return activeRates.prolaborePctDisplay;
  }, [provisionRateMode, salesMixData, activeRates, periodDist]);

  const displaySocio1Pct = useMemo(() => {
    if (periodDist.applied && periodDist.summary) return periodDist.summary.pct1;
    if (provisionRateMode === 'mix' && salesMixData?.monthSummary) {
      return salesMixData.monthSummary.effectiveSocio1Pct;
    }
    return activeRates.socio1PctDisplay;
  }, [provisionRateMode, salesMixData, activeRates, periodDist]);

  const displaySocio2Pct = useMemo(() => {
    if (periodDist.applied && periodDist.summary) return periodDist.summary.pct2;
    if (provisionRateMode === 'mix' && salesMixData?.monthSummary) {
      return salesMixData.monthSummary.effectiveSocio2Pct;
    }
    return activeRates.socio2PctDisplay;
  }, [provisionRateMode, salesMixData, activeRates, periodDist]);

  const displayTaxPct = useMemo(() => {
    if (provisionRateMode === 'mix' && salesMixData?.monthSummary) {
      return salesMixData.monthSummary.effectiveImpostosPct;
    }
    return activeRates.taxPctDisplay;
  }, [provisionRateMode, salesMixData, activeRates]);

  const displayReservePct = useMemo(() => {
    if (provisionRateMode === 'mix' && salesMixData?.monthSummary) {
      return salesMixData.monthSummary.effectiveLucroPct;
    }
    return activeRates.reservePctDisplay;
  }, [provisionRateMode, salesMixData, activeRates]);

  // Totais Pagos / Separados (apenas Pró-labore, sem regra de validade/expiração, excluindo crediário)
  const paidStats = useMemo(() => {
    let paidProlabore = 0;
    let pendingProlabore = 0;

    monthClosings.forEach(c => {
      const cred = Number(c.totalCrediario) || 0;
      const netSales = Math.max(0, (Number(c.totalSales) || 0) - cred);
      const key = getDateKey(c.date);

      let valP = netSales * activeRates.prolabore;

      if (periodDist.applied && periodDist.byDate[key]) {
        valP = periodDist.byDate[key].valTotal;
      } else if (provisionRateMode === 'mix' && salesMixData?.dailyBreakdown?.[key]) {
        const d = salesMixData.dailyBreakdown[key];
        valP = netSales * ((d.effectiveProlaborePct || 12) / 100);
      }

      const pPaid = paidProvisionsDates.includes(`prolabore-${key}`) || paidProvisionsDates.includes(`prolabore-${c.date}`);

      if (pPaid) {
        paidProlabore += valP;
      } else {
        pendingProlabore += valP;
      }
    });

    return {
      paidProlabore,
      pendingProlabore,
      totalPaid: paidProlabore,
      totalPending: pendingProlabore
    };
  }, [monthClosings, paidProvisionsDates, activeRates, provisionRateMode, salesMixData, periodDist]);

  const isClosingProvisioned = (date: string) => {
    const key = getDateKey(date);
    return (
      paidProvisionsDates.includes(`prolabore-${key}`) ||
      paidProvisionsDates.includes(`prolabore-${date}`)
    );
  };

  const isClosingFullyProvisioned = (date: string) => {
    return isClosingProvisioned(date);
  };

  const provisionedClosingsCount = useMemo(() => {
    return monthClosings.filter(c => isClosingProvisioned(c.date)).length;
  }, [monthClosings, paidProvisionsDates]);

  const pendingClosingsCount = useMemo(() => {
    return monthClosings.filter(c => !isClosingFullyProvisioned(c.date)).length;
  }, [monthClosings, paidProvisionsDates]);

  const displayedClosings = useMemo(() => {
    if (filterMode === 'provisioned') {
      return monthClosings.filter(c => isClosingProvisioned(c.date));
    }
    if (filterMode === 'pending') {
      return monthClosings.filter(c => !isClosingFullyProvisioned(c.date));
    }
    return monthClosings;
  }, [monthClosings, filterMode, paidProvisionsDates]);

  // Alternar status de pagamento de uma provisão diária específica
  const handleToggleProvision = async (provisionKey: string) => {
    if (isUpdating) return;
    setIsUpdating(true);

    let newDates = [...paidProvisionsDates];
    const isPaid = newDates.includes(provisionKey);

    if (isPaid) {
      newDates = newDates.filter(d => d !== provisionKey);
    } else {
      newDates.push(provisionKey);
    }

    setPaidProvisionsDates(newDates);

    try {
      const res = await fetch('/api/settings/paid_provisions_dates', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: JSON.stringify(newDates) })
      });

      if (!res.ok) throw new Error('Falha ao salvar status da provisão');

      window.dispatchEvent(new CustomEvent('belafarma_provisions_updated', { detail: newDates }));

      addToast(
        isPaid ? 'Provisão marcada como pendente' : 'Provisão marcada como reservada/paga com sucesso!', 
        'success'
      );
    } catch (e) {
      console.error(e);
      addToast('Erro ao atualizar status da provisão', 'error');
      // Reverter estado local em caso de erro
      setPaidProvisionsDates(paidProvisionsDates);
    } finally {
      setIsUpdating(false);
    }
  };

  const monthOptions = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(selectedYear, i, 1);
    return { value: i, label: d.toLocaleString('pt-BR', { month: 'long' }) };
  });

  return (
    <div className="space-y-8 animate-in slide-in-from-bottom-4 duration-500 pb-12">
      {/* Header com Seletor de Período */}
      <header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 uppercase tracking-tighter leading-none flex items-center gap-2">
            <PiggyBank className="w-7 h-7 text-emerald-600" /> Caixinhas de Provisão
          </h1>
          <p className="text-slate-500 font-medium text-sm mt-1">
            Separação diária de Pró-labore ({displayProlaborePct.toFixed(1)}%) sobre o faturamento à vista (s/ crediário).
          </p>
        </div>
        
        <div className="flex flex-wrap items-center gap-3 bg-white p-3 rounded-2xl border border-slate-200 shadow-sm">
          {showPeriodControls && (
            <>
              <div className="relative w-44">
                <CalendarIcon className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                <select 
                  className="w-full pl-9 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold capitalize appearance-none focus:outline-none focus:ring-2 focus:ring-emerald-500 transition-all cursor-pointer"
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(Number(e.target.value))}
                >
                  {monthOptions.map(m => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>

              <select 
                className="px-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold appearance-none focus:outline-none focus:ring-2 focus:ring-emerald-500 transition-all cursor-pointer"
                value={selectedYear}
                onChange={(e) => setSelectedYear(Number(e.target.value))}
              >
                {[selectedYear - 1, selectedYear, selectedYear + 1].map(y => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
            </>
          )}

          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('belafarma_open_variable_accounts_modal'))}
            className="px-3.5 py-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 shadow-xs cursor-pointer"
            title="Abrir formulário de contas variáveis do mês (Cartão, DAS, INSS, CEMIG, NUV)"
          >
            <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
            <span>Ajustar Contas Variáveis</span>
          </button>

          <button
            onClick={() => {
              fetchPaidDates();
              fetchPricingAverages();
              fetchSalesMix();
              fetchProlaboreInssSummary();
              fetchWithdrawals();
            }}
            disabled={isUpdating || isLoadingAverages || isLoadingMix || isLoadingInss}
            className="p-2 text-slate-500 hover:text-emerald-600 hover:bg-emerald-50 rounded-xl transition-all border border-slate-200 hover:border-emerald-200"
            title="Atualizar dados de provisões, mix de vendas, pró-labore e INSS"
          >
            <RefreshCw className={`w-4 h-4 ${isUpdating || isLoadingAverages || isLoadingMix || isLoadingInss ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      {/* LEMBRETE DE SEPARAÇÃO INTELIGENTE (GESTÃO DE PREÇO) */}
      <div className="bg-gradient-to-br from-slate-900 via-indigo-950 to-slate-900 text-white rounded-3xl p-5 sm:p-6 shadow-xl border border-indigo-900/50 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-indigo-500/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
              <Scale className="w-6 h-6" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-black tracking-tight text-white flex items-center gap-2">
                  Lembrete de Separação de Dinheiro
                  <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                    ⚡ Mix Real Ponderado
                  </span>
                </h2>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-emerald-500/30 text-emerald-200 border border-emerald-500/40">
                  {salesMixData?.monthSummary?.totalCustomItemsCount || 0} produtos especiais vendidos no mês (s/ crediário)
                </span>
              </div>
              <p className="text-xs text-slate-300 mt-1">
                Use esta porcentagem para saber exatamente quanto separar para o Pró-labore dos sócios (vendas no crediário desconsideradas).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setIsPricingExpanded(!isPricingExpanded)}
              className="p-2 bg-slate-800/80 hover:bg-slate-700 text-slate-300 rounded-xl border border-slate-700/80 transition-all cursor-pointer"
              title={isPricingExpanded ? 'Recolher detalhes' : 'Expandir detalhes'}
            >
              {isPricingExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {isPricingExpanded && (
          <div className="space-y-5 pt-2 border-t border-slate-800">
            {/* Percentual de Referência do Pró-labore */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {/* Pró-labore Total dos Sócios */}
              <div className="bg-slate-800/80 border border-emerald-500/30 rounded-2xl p-4 relative overflow-hidden">
                <div className="flex justify-between items-start">
                  <span className="text-[10px] font-black uppercase tracking-wider text-emerald-400 flex items-center gap-1">
                    <UserCheck className="w-3.5 h-3.5" /> Pró-labore Total dos Sócios
                  </span>
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">
                    Mix / Ref.
                  </span>
                </div>
                <div className="mt-2 text-2xl font-black text-white">
                  {displayProlaborePct.toFixed(1)}%
                </div>
                <p className="text-[11px] text-slate-400 mt-2">
                  Percentual efetivo sobre o faturamento à vista (s/ crediário).
                </p>
              </div>

              {/* Sócio 1 */}
              <div className="bg-slate-800/80 border border-teal-500/30 rounded-2xl p-4 relative overflow-hidden">
                <div className="flex justify-between items-start">
                  <span className="text-[10px] font-black uppercase tracking-wider text-teal-400 flex items-center gap-1">
                    <UserCheck className="w-3.5 h-3.5" /> Sócio 1 (Edevaldo)
                  </span>
                </div>
                <div className="mt-2 text-2xl font-black text-white">
                  {displaySocio1Pct.toFixed(1)}%
                </div>
                <p className="text-[11px] text-slate-400 mt-2">
                  Cota do Sócio 1 na provisão de Pró-labore.
                </p>
              </div>

              {/* Sócio 2 */}
              <div className="bg-slate-800/80 border border-teal-500/30 rounded-2xl p-4 relative overflow-hidden">
                <div className="flex justify-between items-start">
                  <span className="text-[10px] font-black uppercase tracking-wider text-teal-400 flex items-center gap-1">
                    <UserCheck className="w-3.5 h-3.5" /> Sócio 2 (Nayane)
                  </span>
                </div>
                <div className="mt-2 text-2xl font-black text-white">
                  {displaySocio2Pct.toFixed(1)}%
                </div>
                <p className="text-[11px] text-slate-400 mt-2">
                  Cota do Sócio 2 na provisão de Pró-labore.
                </p>
              </div>
            </div>

            {/* SIMULADOR RÁPIDO DE SEPARAÇÃO DE DINHEIRO DO DIA */}
            <div className="bg-slate-950/60 border border-indigo-500/30 rounded-2xl p-4 sm:p-5">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-3 border-b border-slate-800">
                <div className="flex items-center gap-2">
                  <Calculator className="w-5 h-5 text-emerald-400" />
                  <span className="text-xs font-black uppercase tracking-wider text-white">
                    Simulador Rápido: Quanto separar do fechamento de hoje?
                  </span>
                </div>

                {/* Input de Valor ou Botões Rápidos */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative w-44">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-black text-slate-400">R$</span>
                    <input
                      type="number"
                      step="0.01"
                      placeholder={monthClosings[0] ? Number(monthClosings[0].totalSales).toFixed(2) : "1000.00"}
                      value={simClosingValue}
                      onChange={(e) => setSimClosingValue(e.target.value)}
                      className="w-full pl-9 pr-3 py-1.5 bg-slate-800 border border-slate-700 rounded-xl text-xs font-bold text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>

                  {monthClosings[0] && (
                    <button
                      type="button"
                      onClick={() => setSimClosingValue(String(Number(monthClosings[0].totalSales) || 0))}
                      className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-[11px] font-bold transition-all border border-slate-700 cursor-pointer"
                    >
                      Último Fechamento ({formatBRL(Number(monthClosings[0].totalSales) || 0)})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSimClosingValue('2000')}
                    className="px-2 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-[11px] font-bold border border-slate-700 cursor-pointer"
                  >
                    R$ 2.000
                  </button>
                  <button
                    type="button"
                    onClick={() => setSimClosingValue('3000')}
                    className="px-2 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-[11px] font-bold border border-slate-700 cursor-pointer"
                  >
                    R$ 3.000
                  </button>
                </div>
              </div>

              {(() => {
                const latestClosing = monthClosings[0];
                const defaultRefValue = latestClosing ? Number(latestClosing.totalSales) || 1000 : 1000;
                const calcBase = parseFloat(simClosingValue) > 0 ? parseFloat(simClosingValue) : defaultRefValue;

                // Se o modo for 'mix' e o valor corresponder ao último fechamento de caixa,
                // usa os valores exatos calculados item a item para evitar qualquer divergência com a modal (ex: 322,03 vs 266,46)
                const isLatestClosing = latestClosing && (!simClosingValue || parseFloat(simClosingValue) === Number(latestClosing.totalSales));
                const latestDateKey = latestClosing ? getDateKey(latestClosing.date) : '';
                const latestDayMix = (provisionRateMode === 'mix' && isLatestClosing && latestDateKey) 
                  ? salesMixData?.dailyBreakdown?.[latestDateKey] 
                  : null;

                let simProlabore = 0;
                let simSocio1 = 0;
                let simSocio2 = 0;
                let displayPcts = {
                  prolabore: activeRates.prolaborePctDisplay,
                  socio1: activeRates.socio1PctDisplay,
                  socio2: activeRates.socio2PctDisplay
                };

                if (latestDayMix) {
                  simProlabore = latestDayMix.prolabore;
                  simSocio1 = latestDayMix.socio1;
                  simSocio2 = latestDayMix.socio2;
                  displayPcts = {
                    prolabore: latestDayMix.effectiveProlaborePct,
                    socio1: latestDayMix.effectiveSocio1Pct,
                    socio2: latestDayMix.effectiveSocio2Pct
                  };
                } else {
                  simProlabore = calcBase * activeRates.prolabore;
                  simSocio1 = calcBase * activeRates.socio1;
                  simSocio2 = calcBase * activeRates.socio2;
                }

                return (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-4">
                    {/* Caixinha Pró-labore Total */}
                    <div className="bg-emerald-950/40 border-2 border-emerald-500/50 rounded-xl p-3.5 shadow-lg">
                      <div className="flex justify-between items-center text-xs font-black text-emerald-300">
                        <span>💰 Pró-labore a Separar ({displayPcts.prolabore.toFixed(1)}%)</span>
                      </div>
                      <div className="text-2xl font-black text-white mt-1">
                        {formatBRL(simProlabore)}
                      </div>
                      <div className="mt-2 pt-2 border-t border-emerald-500/30 text-[11px] text-emerald-200 flex justify-between">
                        <span>{latestDayMix ? 'Fechamento (Mix Real):' : 'Faturamento base:'}</span>
                        <strong>{formatBRL(calcBase)}</strong>
                      </div>
                    </div>

                    {/* Sócio 1 */}
                    <div className="bg-slate-900/60 border border-teal-500/30 rounded-xl p-3.5">
                      <div className="flex justify-between items-center text-xs font-black text-teal-300">
                        <span>👤 Sócio 1 — Edevaldo ({displayPcts.socio1.toFixed(1)}%)</span>
                      </div>
                      <div className="text-2xl font-black text-white mt-1">
                        {formatBRL(simSocio1)}
                      </div>
                      <p className="text-[11px] text-slate-400 mt-2 pt-2 border-t border-slate-800">
                        Parcela individual sobre o fechamento.
                      </p>
                    </div>

                    {/* Sócio 2 */}
                    <div className="bg-slate-900/60 border border-teal-500/30 rounded-xl p-3.5">
                      <div className="flex justify-between items-center text-xs font-black text-teal-300">
                        <span>👤 Sócio 2 — Nayane ({displayPcts.socio2.toFixed(1)}%)</span>
                      </div>
                      <div className="text-2xl font-black text-white mt-1">
                        {formatBRL(simSocio2)}
                      </div>
                      <p className="text-[11px] text-slate-400 mt-2 pt-2 border-t border-slate-800">
                        Parcela individual sobre o fechamento.
                      </p>
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        )}
      </div>

      {/* Resumo Geral de Faturamento e Provisão de Pró-labore */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Card Faturamento Total */}
        <div className="bg-white rounded-2xl p-5 border border-slate-200 shadow-sm relative overflow-hidden">
          <div className="flex justify-between items-start">
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Faturamento Mês</span>
            <div className="p-1.5 rounded-lg bg-slate-100 text-slate-600">
              <TrendingUp className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2">
            <h3 className="text-xl font-black text-slate-900 tracking-tight">{formatBRL(totalMonthSales)}</h3>
            <p className="text-[11px] text-slate-400 font-medium mt-0.5">
              {monthClosings.length} fechamentos (s/ crediário)
            </p>
          </div>
        </div>

        {/* Card 1: Pró-labore Total Calculado */}
        <div className="bg-gradient-to-br from-emerald-50 to-teal-50/50 rounded-2xl p-5 border border-emerald-100 shadow-sm relative overflow-hidden">
          <div className="flex justify-between items-start">
            <span className="text-[10px] font-black text-emerald-800 uppercase tracking-widest flex items-center gap-1">
              <PiggyBank className="w-3.5 h-3.5 text-emerald-600" /> Pró-labore Calculado
            </span>
            <span className="text-[9px] font-bold px-1.5 py-0.5 bg-emerald-100 text-emerald-800 rounded">
              {displayProlaborePct.toFixed(1)}%
            </span>
          </div>
          <div className="mt-2">
            <h3 className="text-xl font-black text-emerald-950 tracking-tight">{formatBRL(prolaboreTotal)}</h3>
            <div className="text-[10px] text-emerald-700/80 font-bold mt-1 flex justify-between">
              <span>S1: {formatBRL(socio1Total)}</span>
              <span>S2: {formatBRL(socio2Total)}</span>
            </div>
          </div>
        </div>

        {/* Card 2: Pró-labore Já Reservado */}
        <div className="bg-white rounded-2xl p-5 border border-emerald-200 shadow-sm relative overflow-hidden">
          <div className="flex justify-between items-start">
            <span className="text-[10px] font-black text-emerald-700 uppercase tracking-widest flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" /> Já Reservado
            </span>
            <span className="text-[9px] font-bold px-1.5 py-0.5 bg-emerald-100 text-emerald-800 rounded">
              {provisionedClosingsCount}/{monthClosings.length} dias
            </span>
          </div>
          <div className="mt-2">
            <h3 className="text-xl font-black text-emerald-600 tracking-tight">{formatBRL(paidStats.paidProlabore)}</h3>
            <p className="text-[11px] text-slate-400 font-medium mt-0.5">
              Separado na caixinha no mês
            </p>
          </div>
        </div>

        {/* Card 3: Pró-labore Pendente */}
        <div className="bg-white rounded-2xl p-5 border border-amber-200 shadow-sm relative overflow-hidden">
          <div className="flex justify-between items-start">
            <span className="text-[10px] font-black text-amber-700 uppercase tracking-widest flex items-center gap-1">
              <Clock className="w-3.5 h-3.5 text-amber-600" /> Pendente a Reservar
            </span>
            <span className="text-[9px] font-bold px-1.5 py-0.5 bg-amber-100 text-amber-800 rounded">
              {pendingClosingsCount} dias
            </span>
          </div>
          <div className="mt-2">
            <h3 className="text-xl font-black text-amber-700 tracking-tight">{formatBRL(paidStats.pendingProlabore)}</h3>
            <p className="text-[11px] text-slate-400 font-medium mt-0.5">
              Disponível para provisão sem prazo limite
            </p>
          </div>
        </div>
      </div>

      {/* Card de Total Acumulado Provisionado */}
      <div className="bg-white rounded-2xl p-6 border border-slate-200 shadow-sm flex flex-col md:flex-row items-center justify-between gap-6">
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-emerald-600 shrink-0">
            <Layers className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-lg font-black text-slate-900 tracking-tight">Total Geral de Provisão de Pró-labore do Mês</h3>
            <p className="text-xs text-slate-500 font-medium">
              Reserva destinada exclusivamente ao pró-labore dos sócios ({displayProlaborePct.toFixed(1)}% sobre o faturamento à vista).
            </p>
          </div>
        </div>

        <div className="flex items-center gap-6 self-stretch md:self-auto justify-between md:justify-end">
          <div className="text-right">
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest block">Total Reservado</span>
            <span className="text-lg font-black text-emerald-600">{formatBRL(paidStats.totalPaid)}</span>
          </div>
          <div className="h-8 w-px bg-slate-200" />
          <div className="text-right">
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest block">Total Calculado</span>
            <span className="text-2xl font-black text-slate-900">{formatBRL(grandTotalProvisions)}</span>
          </div>
        </div>
      </div>

      {/* ─── CONTABILIZAÇÃO DE PRÓ-LABORE & CÁLCULO DE INSS (INTEGRAÇÃO CONTAS A PAGAR M+1) ─── */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-slate-200 shadow-sm space-y-6">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-slate-100">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-teal-500/10 border border-teal-500/20 flex items-center justify-center text-teal-600 shrink-0">
              <UserCheck className="w-6 h-6" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xl font-black text-slate-900 tracking-tight flex items-center gap-2">
                  Contabilização de Pró-labore & Cálculo de INSS
                  <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-teal-50 text-teal-700 border border-teal-200">
                    Alíquota 11% (Piso & Teto)
                  </span>
                </h2>
                {prolaboreInssSummary?.emAndamento && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-50 text-amber-700 border border-amber-200 flex items-center gap-1">
                    <Clock className="w-3 h-3" /> Mês em Andamento
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 mt-1">
                Somatório das provisões diárias do mês com apuração do encargo previdenciário que substitui automaticamente o valor no Contas Fixas do mês subsequente.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                setTransfersModalFilter('ALL');
                setIsTransfersModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-2xl text-xs font-black bg-teal-50 hover:bg-teal-100 text-teal-700 border border-teal-200 transition-all cursor-pointer"
              title="Abrir modal com os detalhes de todas as transferências do mês"
            >
              <List className="w-3.5 h-3.5" />
              <span>Ver Transferências ({withdrawals.length})</span>
            </button>
            <button
              type="button"
              onClick={() => handleSyncWithdrawals()}
              disabled={isSyncingWithdrawals}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-2xl text-xs font-black bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 transition-all cursor-pointer disabled:opacity-60"
              title="Buscar saídas para Edevaldo e Nayane nos extratos de todos os bancos conectados neste mês (Open Finance)"
            >
              <Download className={`w-3.5 h-3.5 ${isSyncingWithdrawals ? 'animate-bounce' : ''}`} />
              <span>{isSyncingWithdrawals ? 'Buscando nos extratos...' : 'Buscar nos Extratos'}</span>
            </button>
            <div className="flex items-center gap-3 bg-slate-50 px-4 py-2.5 rounded-2xl border border-slate-200 text-xs">
              <div className="text-right">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block">Substituição Contas Fixas</span>
                <span className="font-extrabold text-slate-800">
                  Competência {prolaboreInssSummary?.mesSubsequente || '--'} (Venc. 20/{prolaboreInssSummary?.mesSubsequente ? prolaboreInssSummary.mesSubsequente.split('-')[1] : '--'})
                </span>
              </div>
              <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" title="Conta 'INSS Pró-labore' conectada dinamicamente" />
            </div>
          </div>
        </div>

        {/* Grid de 3 Colunas: Sócio 1, Sócio 2 e Card da Guia INSS Subsequente */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {([
            {
              label: 'Sócio 1',
              name: 'Edevaldo Cruz',
              partnerKey: 'Edevaldo' as const,
              pct: prolaboreInssSummary?.taxasAplicadas?.socio1Pct || 6,
              data: prolaboreInssSummary?.prolabore?.socio1,
              enviado: Number(withdrawalsSummary.totalEdevaldo || 0),
            },
            {
              label: 'Sócio 2',
              name: 'Nayane Cruz',
              partnerKey: 'Nayane' as const,
              pct: prolaboreInssSummary?.taxasAplicadas?.socio2Pct || 6,
              data: prolaboreInssSummary?.prolabore?.socio2,
              enviado: Number(withdrawalsSummary.totalNayane || 0),
            },
          ]).map((socio) => {
            const provisionado = Number(socio.data?.valor || 0);
            const enviado = socio.enviado;
            const saldoRaw = Math.round((provisionado - enviado) * 100) / 100;
            const excedeu = saldoRaw < 0;
            const pctProgresso = provisionado > 0
              ? Math.min(100, Math.max(0, (enviado / provisionado) * 100))
              : (enviado > 0 ? 100 : 0);
            const socioWithdrawals = withdrawals.filter((w) => w.partner === socio.partnerKey);

            return (
              <div
                key={socio.partnerKey}
                className="bg-slate-50 rounded-2xl p-5 border border-slate-200 relative overflow-hidden flex flex-col justify-between"
              >
                <div>
                  <div className="flex justify-between items-start">
                    <div>
                      <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">{socio.label}</span>
                      <h4 className="text-base font-extrabold text-slate-900 mt-0.5 flex items-center gap-1.5">
                        👤 {socio.name}
                      </h4>
                    </div>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 whitespace-nowrap">
                      {socio.pct}% da Venda
                    </span>
                  </div>

                  <div className="mt-4 space-y-2.5 text-xs">
                    <div className="flex justify-between items-center py-1 border-b border-slate-200">
                      <span className="text-slate-500">Pró-labore Provisionado:</span>
                      <strong className="text-sm font-black text-slate-900 tabular-nums">
                        {formatBRL(provisionado)}
                      </strong>
                    </div>

                    <div className="py-1 border-b border-slate-200 space-y-1.5">
                      <div className="flex justify-between items-center">
                        <span className="text-slate-500">Já Enviado (Histórico):</span>
                        <strong className="text-sm font-black text-teal-700 tabular-nums">
                          {formatBRL(enviado)}
                        </strong>
                      </div>
                      <div className="w-full h-1.5 bg-slate-200 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${
                            excedeu ? 'bg-amber-500' : pctProgresso >= 99.9 ? 'bg-emerald-500' : 'bg-teal-600'
                          }`}
                          style={{ width: `${pctProgresso}%` }}
                        />
                      </div>
                      <div className="flex justify-between items-center">
                        <span className={excedeu ? 'text-amber-700 font-bold' : 'text-slate-500'}>
                          {excedeu ? 'Excedente:' : 'Saldo a Transferir:'}
                        </span>
                        <strong className={`text-xs font-black tabular-nums ${
                          excedeu ? 'text-rose-600' : 'text-slate-800'
                        }`}>
                          {formatBRL(saldoRaw)}
                        </strong>
                      </div>
                    </div>

                    {/* Lista compacta das transferências do sócio no mês */}
                    <div className="py-1 border-b border-slate-200">
                      <div className="flex justify-between items-center mb-1.5">
                        <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                          Transferências ({socioWithdrawals.length})
                        </span>
                        {socioWithdrawals.length > 0 && (
                          <span className="text-[10px] text-slate-400">DD/MM · Banco · Valor</span>
                        )}
                      </div>
                      {socioWithdrawals.length === 0 ? (
                        <p className="text-[11px] text-slate-400 italic py-1">
                          Nenhuma transferência registrada neste mês.
                        </p>
                      ) : (
                        <div className="max-h-36 overflow-y-auto pr-1 space-y-1">
                          {socioWithdrawals.map((w) => {
                            const dateParts = String(w.withdrawal_date || '').split('-');
                            const shortDate = dateParts.length === 3 ? `${dateParts[2]}/${dateParts[1]}` : '--/--';
                            return (
                              <div
                                key={w.id}
                                title={w.description ? `${w.source_account} — ${w.description}` : w.source_account}
                                className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-white border border-slate-200/80 text-[11px]"
                              >
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="font-mono font-bold text-slate-500 shrink-0">{shortDate}</span>
                                  <span className="text-slate-600 truncate">{w.source_account || 'Manual'}</span>
                                </div>
                                <strong className="font-bold text-teal-700 tabular-nums shrink-0">
                                  {formatBRL(w.amount)}
                                </strong>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <div className="flex justify-between items-center py-1 border-b border-slate-200">
                      <span className="text-slate-500">Base de Cálculo INSS:</span>
                      <span className="font-bold text-slate-700 tabular-nums">
                        {formatBRL(socio.data?.baseCalculoInss || 0)}
                        {socio.data?.limitadoAoPiso && (
                          <span className="text-[10px] text-amber-600 block text-right font-normal">(Piso Sal. Mínimo)</span>
                        )}
                        {socio.data?.limitadoAoTeto && (
                          <span className="text-[10px] text-amber-600 block text-right font-normal">(Teto INSS)</span>
                        )}
                      </span>
                    </div>

                    <div className="flex justify-between items-center py-1">
                      <span className="text-slate-500">Alíquota INSS:</span>
                      <span className="font-mono font-bold text-slate-700">11%</span>
                    </div>
                  </div>
                </div>

                <div className="mt-4 pt-3 border-t border-slate-200 flex justify-between items-center">
                  <span className="text-xs font-bold text-slate-600">INSS Calculado:</span>
                  <span className="text-base font-black text-emerald-700 tabular-nums">
                    {formatBRL(socio.data?.inss || 0)}
                  </span>
                </div>
              </div>
            );
          })}

          {/* Coluna 3: Guia de INSS Consolidada (Mês Subsequente) */}
          <div className="bg-gradient-to-br from-slate-900 via-teal-950 to-slate-900 text-white rounded-2xl p-5 border border-teal-800/40 relative overflow-hidden flex flex-col justify-between shadow-md">
            <div>
              <div className="flex justify-between items-start">
                <span className="text-[10px] font-black uppercase tracking-wider text-teal-400 flex items-center gap-1.5">
                  <Landmark className="w-3.5 h-3.5" /> Guia INSS Pró-labore (DARF)
                </span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-teal-500/20 text-teal-300 border border-teal-500/30">
                  Venc. Dia 20
                </span>
              </div>

              <div className="mt-3">
                <span className="text-xs text-slate-400 block font-medium">Valor Total da Guia Previdenciária:</span>
                <div className="text-3xl font-black text-teal-300 tracking-tight mt-0.5">
                  {formatBRL(prolaboreInssSummary?.inss?.totalGuia || 0)}
                </div>
              </div>

              <div className="mt-4 pt-3 border-t border-teal-900/60 space-y-1.5 text-xs text-slate-300">
                <div className="flex justify-between">
                  <span>Competência Fato Gerador:</span>
                  <strong className="text-white font-mono">{prolaboreInssSummary?.competencia || '--'}</strong>
                </div>
                <div className="flex justify-between">
                  <span>Mês no Contas a Pagar:</span>
                  <strong className="text-teal-200 font-mono">{prolaboreInssSummary?.mesSubsequente || '--'}</strong>
                </div>
                <div className="flex justify-between">
                  <span>Data de Vencimento:</span>
                  <strong className="text-white font-mono">20/{prolaboreInssSummary?.mesSubsequente ? prolaboreInssSummary.mesSubsequente.split('-')[1] : '--'}/{prolaboreInssSummary?.mesSubsequente ? prolaboreInssSummary.mesSubsequente.split('-')[0] : '--'}</strong>
                </div>
              </div>
            </div>

            <div className="mt-5 p-3 rounded-xl bg-teal-900/30 border border-teal-700/40 text-[11px] text-teal-200 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-teal-400 shrink-0" />
              <span>
                Valor injetado dinamicamente na conta <strong>INSS Pró-labore</strong> no Contas a Pagar do mês subsequente!
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* ─── HISTÓRICO DE ENVIOS DE PRÓ-LABORE (EDEVALDO & NAYANE) ─── */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-slate-200 shadow-sm space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-slate-100">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-indigo-50 border border-indigo-200 flex items-center justify-center text-indigo-600 shrink-0">
              <Send className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-black text-slate-900 tracking-tight">
                Histórico de Envios — Edevaldo & Nayane
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Registre cada envio de dinheiro do mês ou importe automaticamente as saídas de todos os bancos conectados via Open Finance (sem duplicar).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleSyncWithdrawals()}
              disabled={isSyncingWithdrawals}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-black bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 transition-all cursor-pointer disabled:opacity-60"
              title="Buscar saídas para Edevaldo e Nayane nos extratos de todos os bancos conectados (Open Finance)"
            >
              <Download className={`w-3.5 h-3.5 ${isSyncingWithdrawals ? 'animate-bounce' : ''}`} />
              <span>{isSyncingWithdrawals ? 'Importando...' : 'Importar dos Bancos'}</span>
            </button>
            <button
              type="button"
              onClick={() => setIsAddWithdrawalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-black bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs transition-all cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Incluir Envio</span>
            </button>
          </div>
        </div>

        {/* Resumo do Mês */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="bg-slate-50 rounded-2xl p-4 border border-slate-200">
            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">Enviado — Edevaldo</span>
            <div className="text-xl font-black text-slate-900 mt-1">{formatBRL(withdrawalsSummary.totalEdevaldo)}</div>
            <span className="text-[11px] text-slate-500">
              Saldo vs provisionado: {formatBRL((prolaboreInssSummary?.prolabore?.socio1?.valor || 0) - withdrawalsSummary.totalEdevaldo)}
            </span>
          </div>
          <div className="bg-slate-50 rounded-2xl p-4 border border-slate-200">
            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">Enviado — Nayane</span>
            <div className="text-xl font-black text-slate-900 mt-1">{formatBRL(withdrawalsSummary.totalNayane)}</div>
            <span className="text-[11px] text-slate-500">
              Saldo vs provisionado: {formatBRL((prolaboreInssSummary?.prolabore?.socio2?.valor || 0) - withdrawalsSummary.totalNayane)}
            </span>
          </div>
          <div className="bg-emerald-50/70 rounded-2xl p-4 border border-emerald-200">
            <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700">Total Enviado no Mês</span>
            <div className="text-xl font-black text-emerald-900 mt-1">{formatBRL(withdrawalsSummary.totalGeral)}</div>
            <span className="text-[11px] text-emerald-700">{withdrawalsSummary.count} lançamento(s)</span>
          </div>
        </div>

        {/* Tabela compacta */}
        {isLoadingWithdrawals ? (
          <div className="py-8 text-center text-xs text-slate-400 font-bold">Carregando histórico de envios...</div>
        ) : withdrawals.length === 0 ? (
          <div className="py-8 text-center text-slate-400 bg-slate-50/60 rounded-2xl border border-dashed border-slate-200">
            <p className="text-sm font-bold text-slate-600">Nenhum envio registrado neste mês.</p>
            <p className="text-xs mt-1">Use <strong>Importar dos Bancos</strong> ou clique em <strong>Incluir Envio</strong> para começar o histórico.</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-slate-200">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200">
                  <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider whitespace-nowrap">Data</th>
                  <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider whitespace-nowrap">Sócio</th>
                  <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider whitespace-nowrap">Origem / Descrição</th>
                  <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider text-right whitespace-nowrap">Valor</th>
                  <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider text-center whitespace-nowrap">Ação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {withdrawals.map((w) => {
                  const { dateFormatted } = formatClosingDate(w.withdrawal_date);
                  return (
                    <tr key={w.id} className="hover:bg-slate-50/70 transition-colors">
                      <td className="px-3.5 py-2.5 text-xs font-bold text-slate-700 whitespace-nowrap">{dateFormatted}</td>
                      <td className="px-3.5 py-2.5 text-xs whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-full font-black text-[10px] ${
                          w.partner === 'Edevaldo'
                            ? 'bg-indigo-100 text-indigo-800'
                            : 'bg-teal-100 text-teal-800'
                        }`}>
                          {w.partner}
                        </span>
                      </td>
                      <td className="px-3.5 py-2.5 text-xs text-slate-600">
                        <div className="inline-flex flex-wrap items-center gap-1.5">
                          <span className="font-bold text-slate-800">{w.source_account}</span>
                          {w.description && <span className="text-slate-400">• {w.description}</span>}
                          {w.external_tx_id && (
                            <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200">
                              Open Finance
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 text-xs font-black text-emerald-700 text-right whitespace-nowrap">
                        {formatBRL(w.amount)}
                      </td>
                      <td className="px-3.5 py-2.5 text-center whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => setDeleteWithdrawalTarget(w)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                          title="Excluir lançamento"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Tabela Analítica Dia a Dia */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-5 border-b border-slate-100 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-black text-slate-900 uppercase tracking-tight flex items-center gap-2">
              <CalendarIcon className="w-4 h-4 text-slate-500" /> Detalhamento Diário das Provisões
            </h2>
            <p className="text-xs text-slate-400 font-medium mt-0.5">
              {filterMode === 'provisioned' 
                ? 'Exibindo apenas os fechamentos que foram marcados como provisionados nas caixinhas (o restante foi ignorado).'
                : filterMode === 'pending'
                  ? 'Exibindo apenas os fechamentos que possuem provisões pendentes a reservar.'
                  : 'Exibindo todos os fechamentos registrados do mês.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setFilterMode('provisioned')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider transition-all shadow-xs ${
                filterMode === 'provisioned'
                  ? 'bg-emerald-600 text-white shadow-emerald-600/30 ring-2 ring-emerald-600/20'
                  : 'bg-slate-100 hover:bg-slate-200 text-slate-600'
              }`}
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              Apenas Provisionados ({provisionedClosingsCount})
            </button>
            <button
              onClick={() => setFilterMode('all')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider transition-all shadow-xs ${
                filterMode === 'all'
                  ? 'bg-slate-900 text-white shadow-slate-900/30 ring-2 ring-slate-900/20'
                  : 'bg-slate-100 hover:bg-slate-200 text-slate-600'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              Todos ({monthClosings.length})
            </button>
            <button
              onClick={() => setFilterMode('pending')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider transition-all shadow-xs ${
                filterMode === 'pending'
                  ? 'bg-amber-600 text-white shadow-amber-600/30 ring-2 ring-amber-600/20'
                  : 'bg-slate-100 hover:bg-slate-200 text-slate-600'
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              Pendentes ({pendingClosingsCount})
            </button>
          </div>
        </div>

        {monthClosings.length === 0 ? (
          <div className="p-12 text-center text-slate-400">
            <Info className="w-8 h-8 mx-auto mb-2 opacity-50" />
            <p className="font-bold text-sm">Nenhum fechamento de caixa registrado para este mês.</p>
          </div>
        ) : displayedClosings.length === 0 ? (
          <div className="p-12 text-center text-slate-500 space-y-3">
            {filterMode === 'provisioned' ? (
              <>
                <ShieldCheck className="w-12 h-12 mx-auto text-emerald-500 opacity-70" />
                <div>
                  <p className="font-black text-base text-slate-800">Nenhum fechamento marcado como provisionado neste mês</p>
                  <p className="text-xs text-slate-400 mt-1 max-w-md mx-auto">
                    Os fechamentos sem provisão marcada foram ignorados por este filtro. Quando você confirmar a separação no Modal de Pendências ou registrar em "Todos", eles aparecerão listados aqui.
                  </p>
                </div>
                <button
                  onClick={() => setFilterMode('all')}
                  className="px-4 py-2 bg-slate-900 hover:bg-black text-white rounded-xl text-xs font-black uppercase tracking-wider transition-all shadow-sm inline-flex items-center gap-2"
                >
                  <Layers className="w-3.5 h-3.5" /> Ver todos os {monthClosings.length} fechamentos
                </button>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-12 h-12 mx-auto text-emerald-500 opacity-70" />
                <div>
                  <p className="font-black text-base text-slate-800">Todas as provisões deste mês já foram separadas!</p>
                  <p className="text-xs text-slate-400 mt-1">Não há fechamentos pendentes de provisão para o período selecionado.</p>
                </div>
                <button
                  onClick={() => setFilterMode('provisioned')}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-black uppercase tracking-wider transition-all shadow-sm inline-flex items-center gap-2"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" /> Ver fechamentos provisionados
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50/80 border-b border-slate-100">
                  <th className="px-3.5 py-3.5 text-[10px] font-black text-slate-500 uppercase tracking-widest whitespace-nowrap">Data</th>
                  <th className="px-3.5 py-3.5 text-[10px] font-black text-slate-500 uppercase tracking-widest text-right whitespace-nowrap">Faturamento (s/ Crediário)</th>
                  <th className="px-3.5 py-3.5 text-[10px] font-black text-emerald-700 uppercase tracking-widest text-center whitespace-nowrap">
                    Pró-labore ({displayProlaborePct.toFixed(1)}%)
                  </th>
                  <th className="px-3.5 py-3.5 text-[10px] font-black text-teal-700 uppercase tracking-widest text-right whitespace-nowrap">
                    Sócio 1 / Sócio 2
                  </th>
                  <th className="px-3.5 py-3.5 text-[10px] font-black text-slate-700 uppercase tracking-widest text-right whitespace-nowrap">Status (Dia)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {displayedClosings.map(c => {
                  const cred = Number(c.totalCrediario) || 0;
                  const netSales = Math.max(0, (Number(c.totalSales) || 0) - cred);
                  const dateKey = getDateKey(c.date);
                  const dayMix = provisionRateMode === 'mix' ? salesMixData?.dailyBreakdown?.[dateKey] : null;

                  const sales = netSales;
                  const dayAlloc = periodDist.applied ? periodDist.byDate[dateKey] : null;
                  const dayProlaborePct = dayAlloc ? dayAlloc.pctTotal : (dayMix ? dayMix.effectiveProlaborePct : activeRates.prolaborePctDisplay);
                  const daySocio1Pct = dayAlloc ? dayAlloc.pct1 : (dayMix ? dayMix.effectiveSocio1Pct : activeRates.socio1PctDisplay);
                  const daySocio2Pct = dayAlloc ? dayAlloc.pct2 : (dayMix ? dayMix.effectiveSocio2Pct : activeRates.socio2PctDisplay);

                  const valProlabore = dayAlloc ? dayAlloc.valTotal : sales * (dayProlaborePct / 100);
                  const valSocio1 = dayAlloc ? dayAlloc.val1 : sales * (daySocio1Pct / 100);
                  const valSocio2 = dayAlloc ? dayAlloc.val2 : sales * (daySocio2Pct / 100);

                  const { dateFormatted, weekday } = formatClosingDate(c.date);

                  const isProlaborePaid = paidProvisionsDates.includes(`prolabore-${dateKey}`) || paidProvisionsDates.includes(`prolabore-${c.date}`);

                  return (
                    <tr 
                      key={c.id || c.date} 
                      className={`transition-colors ${
                        isProlaborePaid 
                          ? 'bg-emerald-50/25 hover:bg-emerald-50/50' 
                          : 'hover:bg-slate-50/60'
                      }`}
                    >
                      {/* Data */}
                      <td className="px-3.5 py-3.5 whitespace-nowrap">
                        <div className="flex items-center gap-3">
                          {isProlaborePaid ? (
                            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0 shadow-xs" title="Provisionado" />
                          ) : (
                            <span className="w-2.5 h-2.5 rounded-full bg-amber-400 shrink-0" title="Pendente para Separação" />
                          )}
                          <div>
                            <span className="font-black text-slate-900 text-sm block leading-tight">
                              {dateFormatted}
                            </span>
                            {weekday && (
                              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider block mt-0.5">
                                {weekday}
                              </span>
                            )}
                          </div>
                        </div>
                      </td>

                      {/* Faturamento */}
                      <td className="px-3.5 py-3.5 text-right font-black text-slate-900 text-sm whitespace-nowrap">
                        <div>{formatBRL(sales)}</div>
                        {cred > 0 && (
                          <span className="text-[10px] text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded font-semibold inline-block mt-0.5">
                            s/ cred: -{formatBRL(cred)}
                          </span>
                        )}
                        {dayMix && (dayMix.crediarioReceived || 0) > 0 && (
                          <span 
                            className="text-[10px] text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded font-bold block mt-0.5 cursor-help"
                            title={`Recebimentos de Crediário:\n${(dayMix.crediarioPayments || []).map(p => `${p.cliente}: R$ ${p.valor.toFixed(2)}`).join('\n')}`}
                          >
                            +{formatBRL(dayMix.crediarioReceived)} cred. rec.
                          </span>
                        )}
                        {dayMix && (dayMix.totalDiscounts || 0) > 0 && (
                          <span 
                            className="text-[10px] text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded font-bold block mt-0.5 cursor-help"
                            title={`Descontos concedidos abaixo do preço promocional ou de venda: -${formatBRL(dayMix.totalDiscounts)} (absorvidos do lucro livre e pró-labore)`}
                          >
                            -{formatBRL(dayMix.totalDiscounts)} desc.
                          </span>
                        )}
                      </td>

                      {/* Pró-labore (sempre ativo, sem regra de validade) */}
                      <td className="px-3.5 py-3.5 text-center whitespace-nowrap">
                        {isProlaborePaid ? (
                          <button
                            onClick={() => handleToggleProvision(`prolabore-${dateKey}`)}
                            disabled={isUpdating}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition-all border shadow-xs bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700 cursor-pointer"
                            title="Clique para alternar entre Separado e Pendente"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>{formatBRL(valProlabore)}</span>
                            <span className="text-[10px] opacity-75 font-medium">(Separado)</span>
                          </button>
                        ) : (
                          <button
                            onClick={() => handleToggleProvision(`prolabore-${dateKey}`)}
                            disabled={isUpdating}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition-all border shadow-xs bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100 cursor-pointer"
                            title="Clique para marcar como Separado"
                          >
                            <Clock className="w-3.5 h-3.5 text-emerald-600" />
                            <span>{formatBRL(valProlabore)}</span>
                            <span className="text-[10px] opacity-75 font-medium">(Pendente)</span>
                          </button>
                        )}
                        {dayMix && dayMix.customCount > 0 ? (
                          <div 
                            className="text-[10px] font-bold text-emerald-700 bg-emerald-100/80 px-2 py-0.5 rounded-md mt-1 cursor-help inline-flex items-center gap-1 justify-center"
                            title={dayMix.customItems.map(ci => `${ci.descricao}: ${ci.prolaborePct}% (Venda: R$ ${ci.vendas.toFixed(2)})`).join('\n')}
                          >
                            <span>⚡ {dayProlaborePct.toFixed(1)}%</span>
                            <span className="text-[9px] opacity-80">({dayMix.customCount} item{dayMix.customCount > 1 ? 's' : ''} esp.)</span>
                          </div>
                        ) : (
                          <span className="text-[10px] text-slate-400 font-semibold block mt-0.5">
                            {dayProlaborePct.toFixed(1)}%
                          </span>
                        )}
                      </td>

                      {/* Sócio 1 / Sócio 2 */}
                      <td className="px-3.5 py-3.5 text-right whitespace-nowrap text-xs">
                        <div className="inline-flex items-center gap-2 font-bold text-slate-700">
                          <span>S1: <strong className="text-emerald-700">{formatBRL(valSocio1)}</strong></span>
                          <span className="text-slate-300">|</span>
                          <span>S2: <strong className="text-emerald-700">{formatBRL(valSocio2)}</strong></span>
                        </div>
                      </td>

                      {/* Status / Total Dia */}
                      <td className="px-3.5 py-3.5 text-right whitespace-nowrap">
                        <span className={`font-black text-sm block ${isProlaborePaid ? 'text-emerald-700' : 'text-slate-700'}`}>
                          {formatBRL(valProlabore)}
                        </span>
                        <span className="text-[10px] text-slate-400 font-medium block">
                          {isProlaborePaid ? '100% provisionado' : 'a provisionar'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {/* Modal: Incluir Envio de Pró-labore */}
      {isAddWithdrawalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-black text-slate-900">Incluir Envio de Pró-labore</h3>
              <button
                type="button"
                onClick={() => setIsAddWithdrawalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveWithdrawal} className="space-y-3.5">
              <div>
                <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block mb-1">Sócio</label>
                <select
                  value={newWithdrawalPartner}
                  onChange={(e) => setNewWithdrawalPartner(e.target.value as 'Edevaldo' | 'Nayane')}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold"
                >
                  <option value="Edevaldo">Edevaldo</option>
                  <option value="Nayane">Nayane</option>
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block mb-1">Data</label>
                  <input
                    type="date"
                    required
                    value={newWithdrawalDate}
                    onChange={(e) => setNewWithdrawalDate(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block mb-1">Valor (R$)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    placeholder="0,00"
                    value={newWithdrawalAmount}
                    onChange={(e) => setNewWithdrawalAmount(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold"
                  />
                </div>
              </div>
              <div>
                <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block mb-1">Conta de Origem</label>
                <input
                  type="text"
                  value={newWithdrawalSource}
                  onChange={(e) => setNewWithdrawalSource(e.target.value)}
                  placeholder="Ex: Mercado Pago, Itaú, C6, Dinheiro"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-medium"
                />
              </div>
              <div>
                <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block mb-1">Descrição (opcional)</label>
                <input
                  type="text"
                  value={newWithdrawalDesc}
                  onChange={(e) => setNewWithdrawalDesc(e.target.value)}
                  placeholder="Ex: Pix enviado para conta pessoal"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-medium"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsAddWithdrawalOpen(false)}
                  className="px-4 py-2 rounded-xl text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSavingWithdrawal}
                  className="px-4 py-2 rounded-xl text-xs font-black bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer disabled:opacity-60"
                >
                  {isSavingWithdrawal ? 'Salvando...' : 'Salvar Envio'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Confirmar Exclusão */}
      {deleteWithdrawalTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl border border-slate-200 w-full max-w-sm p-6 space-y-4">
            <h3 className="text-base font-black text-slate-900">Excluir lançamento?</h3>
            <p className="text-xs text-slate-600">
              Remover envio de <strong>{formatBRL(deleteWithdrawalTarget.amount)}</strong> para{' '}
              <strong>{deleteWithdrawalTarget.partner}</strong> em{' '}
              <strong>{formatClosingDate(deleteWithdrawalTarget.withdrawal_date).dateFormatted}</strong>?
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeleteWithdrawalTarget(null)}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteWithdrawal}
                className="px-4 py-2 rounded-xl text-xs font-black bg-rose-600 hover:bg-rose-700 text-white cursor-pointer"
              >
                Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Informações das Transferências (Edevaldo & Nayane) */}
      {isTransfersModalOpen && (() => {
        const compLabel = `${String(selectedMonth + 1).padStart(2, '0')}/${selectedYear}`;
        const filteredItems = transfersModalFilter === 'ALL'
          ? withdrawals
          : withdrawals.filter((w) => w.partner === transfersModalFilter);
        const filteredTotal = filteredItems.reduce((acc, it) => acc + (Number(it.amount) || 0), 0);

        return (
          <div
            className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-4"
            onClick={() => setIsTransfersModalOpen(false)}
          >
            <div
              className="bg-white rounded-3xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Cabeçalho */}
              <div className="flex items-start sm:items-center justify-between gap-3 px-6 py-4 border-b border-slate-100 bg-slate-50/70">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-teal-500/10 border border-teal-500/20 flex items-center justify-center text-teal-600 shrink-0">
                    <List className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-base sm:text-lg font-black text-slate-900 tracking-tight">
                      Detalhes das Transferências — {compLabel}
                    </h3>
                    <p className="text-xs text-slate-500">
                      Saídas identificadas para Edevaldo e Nayane (Open Finance + lançamentos manuais).
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsTransfersModalOpen(false)}
                  className="p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 transition-colors cursor-pointer"
                  title="Fechar modal"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Conteúdo rolável */}
              <div className="p-6 space-y-4 overflow-y-auto flex-1">
                {/* Cards de resumo */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="bg-slate-50 rounded-2xl p-3.5 border border-slate-200">
                    <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">Edevaldo Cruz</span>
                    <div className="text-lg font-black text-slate-900 mt-0.5 tabular-nums">
                      {formatBRL(withdrawalsSummary.totalEdevaldo)}
                    </div>
                  </div>
                  <div className="bg-slate-50 rounded-2xl p-3.5 border border-slate-200">
                    <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">Nayane Cruz</span>
                    <div className="text-lg font-black text-slate-900 mt-0.5 tabular-nums">
                      {formatBRL(withdrawalsSummary.totalNayane)}
                    </div>
                  </div>
                  <div className="bg-teal-50/70 rounded-2xl p-3.5 border border-teal-200">
                    <span className="text-[10px] font-black uppercase tracking-wider text-teal-700">Total no Mês</span>
                    <div className="text-lg font-black text-teal-900 mt-0.5 tabular-nums">
                      {formatBRL(withdrawalsSummary.totalGeral)}
                    </div>
                  </div>
                </div>

                {/* Filtros e ação de atualizar */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-xl border border-slate-200">
                    {(['ALL', 'Edevaldo', 'Nayane'] as const).map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        onClick={() => setTransfersModalFilter(opt)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-black transition-all cursor-pointer ${
                          transfersModalFilter === opt
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-500 hover:text-slate-800'
                        }`}
                      >
                        {opt === 'ALL' ? `Todos (${withdrawals.length})` : opt}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleSyncWithdrawals()}
                    disabled={isSyncingWithdrawals}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-black bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 transition-all cursor-pointer disabled:opacity-60"
                  >
                    <Download className={`w-3.5 h-3.5 ${isSyncingWithdrawals ? 'animate-bounce' : ''}`} />
                    <span>{isSyncingWithdrawals ? 'Buscando...' : 'Atualizar dos Extratos'}</span>
                  </button>
                </div>

                {/* Tabela de alta densidade */}
                {filteredItems.length === 0 ? (
                  <div className="py-10 text-center text-slate-400 bg-slate-50/60 rounded-2xl border border-dashed border-slate-200">
                    <p className="text-sm font-bold text-slate-600">Nenhuma transferência encontrada.</p>
                    <p className="text-xs mt-1">
                      Clique em <strong>Atualizar dos Extratos</strong> para consultar todos os bancos conectados em {compLabel}.
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-2xl border border-slate-200">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200">
                          <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider whitespace-nowrap">Data</th>
                          <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider whitespace-nowrap">Sócio</th>
                          <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider whitespace-nowrap">Banco / Origem</th>
                          <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider whitespace-nowrap">Descrição</th>
                          <th className="px-3.5 py-2.5 text-[10px] font-black text-slate-500 uppercase tracking-wider whitespace-nowrap text-right">Valor</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-xs">
                        {filteredItems.map((w) => (
                          <tr key={w.id} className="hover:bg-slate-50/80 transition-colors">
                            <td className="px-3.5 py-2 font-mono font-bold text-slate-600 whitespace-nowrap">
                              {formatClosingDate(w.withdrawal_date).dateFormatted}
                            </td>
                            <td className="px-3.5 py-2 whitespace-nowrap">
                              <span
                                className={`inline-flex px-2 py-0.5 rounded-md text-[10px] font-black ${
                                  w.partner === 'Edevaldo'
                                    ? 'bg-sky-50 text-sky-700 border border-sky-200'
                                    : 'bg-purple-50 text-purple-700 border border-purple-200'
                                }`}
                              >
                                {w.partner}
                              </span>
                            </td>
                            <td className="px-3.5 py-2 whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <span className="font-semibold text-slate-800">{w.source_account || 'Manual'}</span>
                                <span
                                  className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${
                                    w.external_tx_id
                                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                      : 'bg-slate-100 text-slate-500'
                                  }`}
                                >
                                  {w.external_tx_id ? 'Open Finance' : 'Manual'}
                                </span>
                              </div>
                            </td>
                            <td className="px-3.5 py-2 text-slate-600 max-w-xs truncate" title={w.description || ''}>
                              {w.description || '—'}
                            </td>
                            <td className="px-3.5 py-2 text-right font-black text-teal-700 whitespace-nowrap tabular-nums">
                              {formatBRL(w.amount)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr className="bg-slate-50 border-t border-slate-200 text-xs">
                          <td colSpan={4} className="px-3.5 py-2.5 font-black text-slate-600 text-right">
                            Total exibido ({filteredItems.length} lançamento{filteredItems.length === 1 ? '' : 's'}):
                          </td>
                          <td className="px-3.5 py-2.5 text-right font-black text-slate-900 whitespace-nowrap tabular-nums">
                            {formatBRL(filteredTotal)}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </div>

              {/* Rodapé */}
              <div className="px-6 py-3 border-t border-slate-100 bg-slate-50/70 flex justify-end">
                <button
                  type="button"
                  onClick={() => setIsTransfersModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-xs font-black bg-slate-200 hover:bg-slate-300 text-slate-800 cursor-pointer"
                >
                  Fechar
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
