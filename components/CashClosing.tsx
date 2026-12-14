
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { 
  Calculator, Save, ChevronRight, ChevronLeft, CheckCircle2, DollarSign, 
  CreditCard, Smartphone, Wallet, TrendingUp, ArrowDown,
  Coins, History, X, Search, Lock, Plus, Calendar, Receipt, ShoppingBag,
  Banknote,
  ChevronUp,
  ChevronDown
} from 'lucide-react';
import { useToast } from './ToastContext';
import { User, SafeEntry, CashClosingRecord, DailyRecordEntry, CardBrand, CardMachineGridState } from '../types';
import {
  calculateGlobalClosing,
  round2,
  resolveInitialCash,
  filterActiveDailyRecordsForClosing,
  mergeCashMovements,
  mergeCrediarioReceipts,
  suggestMachinePix
} from '../utils/closingCalculations';

interface CashClosingProps {
  user: User;
  onFinish?: () => void;
  onLog: (action: string, details: string) => void;
  onSave?: () => void;
  dailyRecords: DailyRecordEntry[]; // Unprocessed daily records from DB
  onMarkDailyRecordsProcessed: (recordIds: string[], cashClosingId: string) => void;
}

type Step = 'sales' | 'cash' | 'digital' | 'summary';

const denominations = [
  { label: 'R$ 100,00', key: '100', val: 100 },
  { label: 'R$ 50,00', key: '50', val: 50 },
  { label: 'R$ 20,00', key: '20', val: 20 },
  { label: 'R$ 10,00', key: '10', val: 10 },
  { label: 'R$ 5,00', key: '5', val: 5 },
  { label: 'R$ 2,00', key: '2', val: 2 },
  { label: 'R$ 1,00', key: '1', val: 1 },
  { label: 'R$ 0,50', key: '0.50', val: 0.5 },
  { label: 'R$ 0,25', key: '0.25', val: 0.25 },
  { label: 'R$ 0,10', key: '0.10', val: 0.1 },
  { label: 'R$ 0,05', key: '0.05', val: 0.05 },
];

const initialCardGrid: CardMachineGridState = {
  Visa: { m1_debit: 0, m1_credit: 0, m1_installments: 0, m2_debit: 0, m2_credit: 0, m2_installments: 0 },
  Master: { m1_debit: 0, m1_credit: 0, m1_installments: 0, m2_debit: 0, m2_credit: 0, m2_installments: 0 },
  Elo: { m1_debit: 0, m1_credit: 0, m1_installments: 0, m2_debit: 0, m2_credit: 0, m2_installments: 0 },
  Outros: { m1_debit: 0, m1_credit: 0, m1_installments: 0, m2_debit: 0, m2_credit: 0, m2_installments: 0 },
};

export const CashClosing: React.FC<CashClosingProps> = ({ user, onFinish, onLog, onSave, dailyRecords, onMarkDailyRecordsProcessed }) => {
  const { addToast } = useToast();
  const [activeTab, setActiveTab] = useState<'closing' | 'history'>('history');
  const [currentStep, setCurrentStep] = useState<Step>('sales');

  const withdrawalLimits: Record<string, number> = {
    '100': 0,
    '50': 2,
    '20': 5,
    '10': 10,
    '5': 10,
    '2': 15,
  };
  
  const [isDepositModalOpen, setIsDepositModalOpen] = useState(false);
  const [isPrevDayModalOpen, setIsPrevDayModalOpen] = useState(false);
  const [selectedPrevDate, setSelectedPrevDate] = useState('');
  const [prevSalesValue, setPrevSalesValue] = useState(0);
  const [safeDepositValue, setSafeDepositValue] = useState(0);

  const [totalSales, setTotalSales] = useState(0);
  const [cashSales, setCashSales] = useState(0);
  const [receivedExtra, setReceivedExtra] = useState(0);
  const [initialCash, setInitialCash] = useState(0);
  
  const [currencyCount, setCurrencyCount] = useState<Record<string, number>>({
    '100': 0, '50': 0, '20': 0, '10': 0, '5': 0, '2': 0,
    '1': 0, '0.50': 0, '0.25': 0, '0.10': 0, '0.05': 0,
  });

  const [cardGrid, setCardGrid] = useState<CardMachineGridState>(initialCardGrid);
  const [credit, setCredit] = useState(0);
  const [creditInstallments, setCreditInstallments] = useState(0);
  const [debit, setDebit] = useState(0);
  const [pix, setPix] = useState(0);
  const [erpPix, setErpPix] = useState(0);
  const [erpOthers, setErpOthers] = useState(0);
  const [pixDirect, setPixDirect] = useState(0);
  const [others, setOthers] = useState(0);
  const [crediarioReceiptsDigital, setCrediarioReceiptsDigital] = useState<{
    debit: number;
    credit: number;
    pix: number;
    pixDirect: number;
    others: number;
  }>({ debit: 0, credit: 0, pix: 0, pixDirect: 0, others: 0 });
  const [hasLiveSync, setHasLiveSync] = useState(false);

  const [history, setHistory] = useState<CashClosingRecord[]>([]);
  const [filterMonth, setFilterMonth] = useState(new Date().getMonth() + 1);
  const [filterYear, setFilterYear] = useState(new Date().getFullYear());
  const [expandedClosing, setExpandedClosing] = useState<string | null>(null);

  const [expensesList, setExpensesList] = useState<Array<{ id: string, desc: string, val: number }>>([]);
  const [nonRegisteredList, setNonRegisteredList] = useState<Array<{ id: string, desc: string, val: number }>>([]);
  const [ifoodList, setIfoodList] = useState<Array<{ id: string, desc: string, val: number }>>([]);
  const [pixDiretoList, setPixDiretoList] = useState<Array<{ id: string, desc: string, val: number }>>([]);
  const [crediarioList, setCrediarioList] = useState<Array<{ id: string, client: string, val: number }>>([]);
  const [creditReceiptsList, setCreditReceiptsList] = useState<Array<{ id: string, date: string, customer: string, val: number, description?: string, paymentMethod?: string }>>([]);
  const [digitalCreditReceiptsList, setDigitalCreditReceiptsList] = useState<Array<{ id: string, date: string, customer: string, val: number, description?: string, paymentMethod?: string }>>([]);
  const [sangriaList, setSangriaList] = useState<Array<{ id: string, desc: string, val: number }>>([]);
  const [suprimentoList, setSuprimentoList] = useState<Array<{ id: string, desc: string, val: number }>>([]);

  const firstInputRef = useRef<HTMLInputElement>(null);
  const pixDirectRef = useRef<number>(0);
  const pixDiretoListTotalRef = useRef<number>(0);
  const [isSyncing, setIsSyncing] = useState(false);

  useEffect(() => {
    pixDirectRef.current = pixDirect;
  }, [pixDirect]);

  useEffect(() => {
    pixDiretoListTotalRef.current = round2(
      pixDiretoList.reduce((acc, curr) => acc + (Number(curr.val) || 0), 0)
    );
  }, [pixDiretoList]);

  const getLocalBusinessDateYmd = () => {
    const d = new Date();
    if (d.getHours() < 3) {
      d.setDate(d.getDate() - 1);
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  const fetchLiveClosing = async (silent = false, overridePixDirect?: number) => {
    if (!silent) setIsSyncing(true);
    try {
      const response = await fetch(`/api/finance-agent/live-closing?t=${Date.now()}&refresh=true`, {
        headers: { 'Cache-Control': 'no-cache' }
      });
      if (response.status === 503) {
        if (!silent) addToast('O Servidor do Digifarma está Offline.', 'error');
        return null;
      }
      if (!response.ok) throw new Error('Erro na API');
      const data = await response.json();
      const hasHybridData =
        (data?.totalSales || 0) > 0 ||
        (data?.qtdVendas || 0) > 0 ||
        (data?.belinhaSalesCount || 0) > 0 ||
        (data?.crediarioReceipts?.total || 0) > 0;

      if (data && data.isOffline && !hasHybridData) {
        if (!silent) addToast('O Servidor do Digifarma está Offline.', 'error');
        return data;
      }

      setHasLiveSync(true);
      setTotalSales(data.totalSales || 0);
      setCashSales(data.dinheiro || 0);
      setCredit(data.credit || 0);
      setDebit(data.debit || 0);
      // PIX esperado de vendas = maquininha (data.pix) + direto na conta (data.pixDirect)
      const livePixDirectSales = round2(Number(data.pixDirect || 0));
      setErpPix(round2(Number(data.pix || 0) + livePixDirectSales));
      setErpOthers(data.outros || 0);

      const rec = data.crediarioReceipts || {
        cash: 0,
        debit: 0,
        credit: 0,
        pix: 0,
        pixDirect: 0,
        outros: 0,
        total: 0,
        items: []
      };
      const recPixMachine = Number(rec.pix || 0);
      const recPixDirect = round2(Number(rec.pixDirect || 0));
      const recDigital = {
        debit: Number(rec.debit || 0),
        credit: Number(rec.credit || 0),
        // PIX esperado de recebimentos = maquininha + direto na conta
        pix: round2(recPixMachine + recPixDirect),
        pixDirect: recPixDirect,
        others: Number(rec.outros || 0)
      };
      setCrediarioReceiptsDigital(recDigital);

      const allRecItems = Array.isArray(rec.items) ? rec.items : [];
      const cashRecItems = allRecItems.filter(
        (it: any) => !it.paymentMethod || it.paymentMethod === 'cash' || String(it.paymentMethod).toUpperCase() === 'DINHEIRO'
      );
      const digitalRecItems = allRecItems.filter(
        (it: any) => it.paymentMethod && it.paymentMethod !== 'cash' && String(it.paymentMethod).toUpperCase() !== 'DINHEIRO'
      );
      setCreditReceiptsList((prev) => {
        const manualAndDailyOnly = prev.filter(
          (it) => !String(it.id || '').startsWith('CARDPAY-') && !String(it.id || '').startsWith('CONTREC-')
        );
        return mergeCrediarioReceipts(manualAndDailyOnly, cashRecItems);
      });
      setDigitalCreditReceiptsList(digitalRecItems);

      // Pix Direto na Conta: soma automática do fechamento ao vivo
      // (vendas PIX_DIRETO + recebimentos de crediário PIX_DIRETO) com os
      // lançamentos manuais de daily_records.pixDiretoList. O campo continua
      // editável manualmente após a sincronização.
      const pixDiretoListBase =
        overridePixDirect !== undefined ? overridePixDirect : pixDiretoListTotalRef.current;
      const autoPixDirect = round2(livePixDirectSales + recPixDirect + pixDiretoListBase);
      pixDirectRef.current = autoPixDirect;
      setPixDirect(autoPixDirect);

      // Pix da Maquininha: data.pix/rec.pix já vêm SEM o Pix Direto
      // (separação no backend), então não deduzir pixDirect de novo.
      const suggestedMachinePix = suggestMachinePix(data.pix || 0, recPixMachine, 0);
      setPix(suggestedMachinePix);

      // Mescla lista de crediários do dia sem apagar lançamentos manuais e sem duplicar por ID ou (cliente, valor)
      const normalizeCredClient = (s: string) =>
        String(s || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .trim()
          .toUpperCase()
          .replace(/\s+/g, ' ');

      if (Array.isArray(data.crediarioList) && data.crediarioList.length > 0) {
        setCrediarioList((prev) => {
          const existingIds = new Set(prev.map((item) => String(item.id)));
          const existingKeyCounts = new Map<string, number>();
          for (const item of prev) {
            const k = `${normalizeCredClient(item.client)}|${round2(item.val || 0).toFixed(2)}`;
            existingKeyCounts.set(k, (existingKeyCounts.get(k) || 0) + 1);
          }
          const newItems = data.crediarioList.filter((item: any) => {
            const idStr = String(item.id);
            if (existingIds.has(idStr)) return false;
            const k = `${normalizeCredClient(item.client)}|${round2(item.val || 0).toFixed(2)}`;
            const count = existingKeyCounts.get(k) || 0;
            if (count > 0) {
              existingKeyCounts.set(k, count - 1);
              return false;
            }
            return true;
          });
          return newItems.length > 0 ? [...prev, ...newItems] : prev;
        });
      }

      if (!silent) {
        if (data.digifarmaOffline) {
          addToast('Digifarma offline — exibindo cache local e vendas Belinha PDV.', 'warning');
        } else {
          addToast('Valores sincronizados com o Digifarma!', 'success');
        }
      }
      return data;
    } catch (err) {
      if (!silent) addToast('Falha ao buscar do Digifarma.', 'error');
      return null;
    } finally {
      if (!silent) setIsSyncing(false);
    }
  };

  // Helper to format numbers to currency string R$ 0.00
  const formatCurrency = (value: number) => {
    return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  };

  // Helper to parse currency string back to number (interpreting input as cents)
  const parseCurrency = (value: string) => {
    // Remove all non-digit characters
    const cleaned = value.replace(/\D/g, '');
    const num = parseInt(cleaned, 10) || 0;
    return num / 100;
  };

  useEffect(() => {
    let cancelled = false;

    const initializeClosing = async () => {
      const savedFormStateRaw = localStorage.getItem('belinha_closing_form_state');
      const savedNextInitialRaw = localStorage.getItem('belinha_next_initial_balance');

      let parsedFormState: any = null;
      let parsedNextInitial: any = null;
      try {
        if (savedFormStateRaw) parsedFormState = JSON.parse(savedFormStateRaw);
      } catch (_) {}
      try {
        if (savedNextInitialRaw) parsedNextInitial = JSON.parse(savedNextInitialRaw);
      } catch (_) {}

      let historyData: CashClosingRecord[] = [];
      try {
        const response = await fetch('/api/cash-closings');
        if (response.ok) {
          const data = await response.json();
          if (Array.isArray(data)) historyData = data;
        }
      } catch (error) {
        console.error('Failed to fetch cash closing history:', error);
      }

      if (cancelled) return;
      setHistory(historyData);

      // Filtra registros diários pendentes (!r.lancado) na janela do dia comercial (hoje, ou ontem se < 06:00 sem fechamento)
      const todaysRecordEntries = filterActiveDailyRecordsForClosing(dailyRecords, historyData);

      let combinedExpenses: Array<{ id: string, desc: string, val: number }> = [];
      let combinedNonRegistered: Array<{ id: string, desc: string, val: number }> = [];
      let combinedIfood: Array<{ id: string, desc: string, val: number }> = [];
      let combinedPixDireto: Array<{ id: string, desc: string, val: number }> = [];
      let combinedCrediario: Array<{ id: string, client: string, val: number }> = [];
      let combinedCreditReceipts: Array<{ id: string, date: string, customer: string, val: number, description?: string }> = [];
      let combinedSangria: Array<{ id: string, desc: string, val: number }> = [];

      todaysRecordEntries.forEach((entry) => {
        combinedExpenses = combinedExpenses.concat(entry.expenses || []);

        const normalNonRegistered: Array<{ id: string, desc: string, val: number }> = [];
        const ifoodItems: Array<{ id: string, desc: string, val: number }> = [];

        (entry.nonRegistered || []).forEach((item) => {
          if (item.desc.toLowerCase().startsWith('ifood')) {
            ifoodItems.push(item);
          } else {
            normalNonRegistered.push(item);
          }
        });

        combinedNonRegistered = combinedNonRegistered.concat(normalNonRegistered);
        combinedIfood = combinedIfood.concat(ifoodItems);

        combinedPixDireto = combinedPixDireto.concat(entry.pixDiretoList || []);
        combinedCrediario = combinedCrediario.concat(entry.crediarioList || []);
        combinedCreditReceipts = combinedCreditReceipts.concat(entry.creditReceipts || []);
        combinedSangria = combinedSangria.concat(entry.sangrias || []);
      });

      setExpensesList(combinedExpenses);
      setNonRegisteredList(combinedNonRegistered);
      setIfoodList(combinedIfood);
      setPixDiretoList(combinedPixDireto);
      setCrediarioList(combinedCrediario);
      setCreditReceiptsList(combinedCreditReceipts);

      // Resolve Saldo Inicial (sem sobrescrever por Digifarma e sem remover belinha_next_initial_balance antes de salvar)
      const resolvedInitial = resolveInitialCash({
        savedFormState: parsedFormState,
        savedNextInitial: parsedNextInitial,
        history: historyData,
      });
      setInitialCash(resolvedInitial);

      // Resolve pixDirect inicial antes do fetchLiveClosing para evitar closure obsoleta
      const initialPixDirect =
        combinedPixDireto.length > 0
          ? combinedPixDireto.reduce((acc, curr) => acc + (curr.val || 0), 0)
          : Number(parsedFormState?.pixDirect || 0);
      pixDirectRef.current = initialPixDirect;
      setPixDirect(initialPixDirect);

      if (parsedFormState) {
        setReceivedExtra(parsedFormState.receivedExtra || 0);
        setCurrencyCount(
          parsedFormState.currencyCount ||
            denominations.reduce((acc, d) => ({ ...acc, [d.key]: 0 }), {})
        );
        if (parsedFormState.cardGrid) {
          setCardGrid(parsedFormState.cardGrid);
        }
        setCreditInstallments(parsedFormState.creditInstallments || 0);
        setOthers(parsedFormState.others || 0);
        setSafeDepositValue(parsedFormState.safeDepositValue || 0);
        setCurrentStep(parsedFormState.currentStep || 'sales');
        setActiveTab('closing');
      } else if (todaysRecordEntries.length > 0) {
        setActiveTab('closing');
      }

      // Busca ao vivo do Digifarma/Belinha e movimentações [F4] da data comercial
      const liveData = await fetchLiveClosing(true, initialPixDirect);
      if (cancelled) return;

      const businessDateYmd = liveData?.businessDateYmd || getLocalBusinessDateYmd();
      try {
        const resMov = await fetch(`/api/erp/pos/cash-movements?date=${encodeURIComponent(businessDateYmd)}`);
        if (resMov.ok && !cancelled) {
          const movData = await resMov.json();
          const rows = Array.isArray(movData?.data?.movements)
            ? movData.data.movements
            : Array.isArray(movData?.movements)
              ? movData.movements
              : [];
          const { sangrias: mergedSangrias, suprimentos: pdvSuprimentos } = mergeCashMovements(
            combinedSangria,
            rows
          );
          setSangriaList(mergedSangrias);
          setSuprimentoList(pdvSuprimentos);
        } else {
          setSangriaList(mergeCashMovements(combinedSangria, []).sangrias);
        }
      } catch (_) {
        setSangriaList(mergeCashMovements(combinedSangria, []).sangrias);
      }
    };

    initializeClosing();

    return () => {
      cancelled = true;
    };
  }, [dailyRecords]);

  // Foco automático ao mudar de passo
  useEffect(() => {
    if (activeTab === 'closing' && firstInputRef.current) {
      firstInputRef.current.focus();
    }
  }, [currentStep, activeTab]);

  // Cálculo das somas da Grade de 2 Maquininhas
  const gridTotals = useMemo(() => {
    let m1_deb = 0, m1_cred = 0, m1_inst = 0;
    let m2_deb = 0, m2_cred = 0, m2_inst = 0;
    const brandTotals: Record<CardBrand, number> = { Visa: 0, Master: 0, Elo: 0, Outros: 0 };

    (['Visa', 'Master', 'Elo', 'Outros'] as CardBrand[]).forEach(brand => {
      const row = cardGrid[brand] || { m1_debit: 0, m1_credit: 0, m1_installments: 0, m2_debit: 0, m2_credit: 0, m2_installments: 0 };
      const rowSum = (Number(row.m1_debit) || 0) + (Number(row.m1_credit) || 0) + (Number(row.m1_installments) || 0) +
                     (Number(row.m2_debit) || 0) + (Number(row.m2_credit) || 0) + (Number(row.m2_installments) || 0);
      brandTotals[brand] = Number(rowSum.toFixed(2));

      m1_deb += (Number(row.m1_debit) || 0);
      m1_cred += (Number(row.m1_credit) || 0);
      m1_inst += (Number(row.m1_installments) || 0);
      m2_deb += (Number(row.m2_debit) || 0);
      m2_cred += (Number(row.m2_credit) || 0);
      m2_inst += (Number(row.m2_installments) || 0);
    });

    const totalDebit = Number((m1_deb + m2_deb).toFixed(2));
    const totalCredit = Number((m1_cred + m2_cred).toFixed(2));
    const totalInstallments = Number((m1_inst + m2_inst).toFixed(2));
    const totalM1 = Number((m1_deb + m1_cred + m1_inst).toFixed(2));
    const totalM2 = Number((m2_deb + m2_cred + m2_inst).toFixed(2));
    const totalCards = Number((totalDebit + totalCredit + totalInstallments).toFixed(2));

    return {
      m1_deb: Number(m1_deb.toFixed(2)),
      m1_cred: Number(m1_cred.toFixed(2)),
      m1_inst: Number(m1_inst.toFixed(2)),
      m2_deb: Number(m2_deb.toFixed(2)),
      m2_cred: Number(m2_cred.toFixed(2)),
      m2_inst: Number(m2_inst.toFixed(2)),
      totalDebit,
      totalCredit,
      totalInstallments,
      totalM1,
      totalM2,
      totalCards,
      brandTotals
    };
  }, [cardGrid]);

  useEffect(() => {
    if (activeTab !== 'closing') return;
    // Save form state to localStorage apenas durante um fechamento ativo
    const formState = {
      totalSales,
      cashSales,
      erpPix,
      erpOthers,
      receivedExtra,
      initialCash,
      currencyCount,
      cardGrid,
      credit: gridTotals.totalCredit,
      creditInstallments: gridTotals.totalInstallments,
      debit: gridTotals.totalDebit,
      pix,
      pixDirect,
      others,
      safeDepositValue,
      currentStep,
    };
    localStorage.setItem('belinha_closing_form_state', JSON.stringify(formState));
  }, [activeTab, totalSales, cashSales, erpPix, erpOthers, receivedExtra, initialCash, currencyCount, cardGrid, gridTotals, pix, pixDirect, others, safeDepositValue, currentStep]);

  const totalExpenses = useMemo(() => expensesList.reduce((acc, curr) => acc + curr.val, 0), [expensesList]);
  const totalIfood = useMemo(() => ifoodList.reduce((acc, curr) => acc + curr.val, 0), [ifoodList]);
  const totalNonRegistered = useMemo(() => nonRegisteredList.reduce((acc, curr) => acc + curr.val, 0), [nonRegisteredList]);
  const totalCrediario = useMemo(() => crediarioList.reduce((acc, curr) => acc + curr.val, 0), [crediarioList]);
  const totalCreditReceipts = useMemo(() => creditReceiptsList.reduce((acc, curr) => acc + curr.val, 0), [creditReceiptsList]);
  const totalSangria = useMemo(() => sangriaList.reduce((acc, curr) => acc + curr.val, 0), [sangriaList]);
  const totalSuprimento = useMemo(() => suprimentoList.reduce((acc, curr) => acc + curr.val, 0), [suprimentoList]);

  const totalInDrawer = useMemo(() => {
    return Object.entries(currencyCount).reduce((acc: number, [key, count]) => {
      const denom = denominations.find(d => d.key === key);
      return acc + (Number(count) * (denom?.val || 0));
    }, 0);
  }, [currencyCount]);

  const totalDigital = useMemo(() => {
    return Number((gridTotals.totalCards + pix + pixDirect + others).toFixed(2));
  }, [gridTotals.totalCards, pix, pixDirect, others]);

  // Vendas em dinheiro do Digifarma (calculadas ou vindas do live closing)
  const cashSalesCalculated = useMemo(() => {
    if (hasLiveSync || cashSales > 0) return cashSales;
    // Fallback caso ainda não tenha sincronizado com o Digifarma: totalSales - (cartões + pix + pixDirect + outros + crediário)
    const digitalAndCred = gridTotals.totalCards + pix + pixDirect + others + totalCrediario;
    return Math.max(0, round2(totalSales - digitalAndCred));
  }, [hasLiveSync, cashSales, totalSales, gridTotals.totalCards, pix, pixDirect, others, totalCrediario]);

  // Reconciliação completa com segregação de Gaveta (Dinheiro) e Digital (Cartões & Pix)
  const closingCalcs = useMemo(() => {
    return calculateGlobalClosing({
      cash: {
        initialCash,
        cashSales: cashSalesCalculated,
        creditReceipts: totalCreditReceipts,
        receivedExtra,
        suprimentos: totalSuprimento,
        nonRegistered: totalNonRegistered,
        expenses: totalExpenses,
        sangrias: totalSangria,
        countedInDrawer: totalInDrawer
      },
      digital: {
        cardGrid: {
          m1_debit: gridTotals.m1_deb,
          m1_credit: gridTotals.m1_cred,
          m1_installments: gridTotals.m1_inst,
          m2_debit: gridTotals.m2_deb,
          m2_credit: gridTotals.m2_cred,
          m2_installments: gridTotals.m2_inst,
          others
        },
        pixMachine: pix,
        pixDirect,
        erpDebit: debit,
        erpCredit: credit,
        erpInstallments: creditInstallments,
        erpPix: hasLiveSync ? erpPix : (erpPix || Math.max(0, round2((pix + pixDirect) - crediarioReceiptsDigital.pix))),
        erpOthers,
        creditReceiptsDebit: crediarioReceiptsDigital.debit,
        creditReceiptsCredit: crediarioReceiptsDigital.credit,
        creditReceiptsPix: crediarioReceiptsDigital.pix,
        creditReceiptsOthers: crediarioReceiptsDigital.others,
      },
      totalSales,
      totalCrediario
    });
  }, [
    initialCash,
    cashSalesCalculated,
    totalCreditReceipts,
    receivedExtra,
    totalSuprimento,
    totalNonRegistered,
    totalExpenses,
    totalSangria,
    totalInDrawer,
    gridTotals,
    others,
    pix,
    pixDirect,
    debit,
    credit,
    creditInstallments,
    erpPix,
    erpOthers,
    crediarioReceiptsDigital,
    hasLiveSync,
    totalSales,
    totalCrediario
  ]);

  const subtotalSoma = closingCalcs.subtotalSoma;
  const totalConferido = closingCalcs.totalConferido;
  const diff = closingCalcs.globalDifference;

    // Sugestão de Retirada baseada nas regras do usuário:
    // 100: todas, 50: >2, 20: >5, 10: >10, 5: >10, 2: >15
    const suggestedWithdrawal = useMemo(() => {
      let total = 0;
      const c = currencyCount;
      if (c['100']) total += c['100'] * 100;
      if (c['50'] && c['50'] > 2) total += (c['50'] - 2) * 50;
      if (c['20'] && c['20'] > 5) total += (c['20'] - 5) * 20;
      if (c['10'] && c['10'] > 10) total += (c['10'] - 10) * 10;
      if (c['5'] && c['5'] > 10) total += (c['5'] - 10) * 5;
      if (c['2'] && c['2'] > 15) total += (c['2'] - 15) * 2;
      return total;
    }, [currencyCount]);

    // Auto-preencher sugestão de retirada ao abrir o modal
    useEffect(() => {
      if (isDepositModalOpen && safeDepositValue === 0) {
        setSafeDepositValue(suggestedWithdrawal);
      }
    }, [isDepositModalOpen, suggestedWithdrawal, safeDepositValue]);

    const filteredHistory = useMemo(() => {
      return history.filter(h => {
        const d = new Date(h.date);
        return (d.getMonth() + 1) === filterMonth && d.getFullYear() === filterYear;
      });
    }, [history, filterMonth, filterYear]);

    // Opções de datas para venda retroativa (organizadas da mais recente para a mais antiga)
    const availablePrevDates = useMemo(() => {
      const options = [];
      const pad = (n: number) => String(n).padStart(2, '0');
      // Verificar últimos 60 dias
      for (let i = 1; i <= 60; i++) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        
        // Pular Domingos (0)
        if (d.getDay() === 0) continue;
        
        // Pular dias que já têm fechamento
        const hasRecord = history.some(r => r.date.startsWith(dateStr));
        if (hasRecord) continue;
        
        options.push({
          value: dateStr,
          label: d.toLocaleDateString('pt-BR', { 
            weekday: 'long', 
            day: '2-digit', 
            month: '2-digit',
            year: 'numeric' 
          }).replace(/^\w/, (c) => c.toUpperCase()), // Capitalizar primeira letra
          dateobj: d
        });
      }
      
      // Ordenar: Mais recente primeiro (decrescente)
      return options.sort((a, b) => b.dateobj.getTime() - a.dateobj.getTime());
    }, [history]);

  

    const steps = [

      { id: 'sales', label: 'Vendas', icon: TrendingUp },

      { id: 'cash', label: 'Dinheiro', icon: Wallet },

      { id: 'digital', label: 'Cartões/Pix', icon: CreditCard },

      { id: 'summary', label: 'Conferência', icon: CheckCircle2 },

    ];

  

    const handleNext = () => {

      const idx = steps.findIndex(s => s.id === currentStep);

      if (idx < steps.length - 1) {

        setCurrentStep(steps[idx + 1].id as Step);

      } else if (currentStep === 'summary') {
        if (totalInDrawer > 0) {
          setIsDepositModalOpen(true);
        } else {
          setSafeDepositValue(0);
          saveClosingData();
        }
      }

    };

  

    const handleBack = () => {

      const idx = steps.findIndex(s => s.id === currentStep);

      if (idx > 0) setCurrentStep(steps[idx-1].id as Step);

    };

  

    const handleGlobalKeyDown = (e: React.KeyboardEvent) => {

      if (activeTab === 'closing') {

        if (e.key === 'Enter' && !isDepositModalOpen) {

          // Prevenir envio se for uma textarea ou se o enter for parte da navegação natural

          if ((e.target as HTMLElement).tagName !== 'TEXTAREA') {

            handleNext();

          }

        } else if (e.key === 'Escape') {

          if (isDepositModalOpen) setIsDepositModalOpen(false);

          else handleBack();

        }

      }

    };

  

        const saveClosingData = async () => {

  

          const newRecord: CashClosingRecord = {
            id: Date.now().toString(),
            date: new Date().toISOString(),
            totalSales, initialCash, receivedExtra, totalDigital, totalInDrawer,
            difference: diff, safeDeposit: safeDepositValue, expenses: totalExpenses, userName: user.name,
            credit: gridTotals.totalCredit,
            credit_installments: gridTotals.totalInstallments,
            debit: gridTotals.totalDebit,
            pix, pixDirect,
            totalCrediario,
            creditReceipts: creditReceiptsList,
            crediarioList,
            card_grid_json: JSON.stringify(cardGrid),
          };

  

          
          // Validate safe deposit before processing
          if (safeDepositValue > totalInDrawer) {
            addToast(`O valor de retirada (R$ ${safeDepositValue}) não pode ser maior que o valor em gaveta (R$ ${totalInDrawer}).`, 'error');
            return;
          }

          // Filter daily records: apenas registros pendentes na janela do dia comercial
          const dailyRecordIdsToProcess = filterActiveDailyRecordsForClosing(dailyRecords, history).map(
            (dr) => dr.id
          );

  

          console.log('CashClosing - IDs to process:', dailyRecordIdsToProcess);

  

          try {

  

            const response = await fetch('/api/cash-closings', {

  

              method: 'POST',

  

              headers: { 'Content-Type': 'application/json' },

  

              body: JSON.stringify(newRecord),

  

            });

  

    

  

            if (!response.ok) {

  

              const errData = await response.json();

  

              const errorDetails = errData.details || 'Nenhum detalhe fornecido.';

  

              throw new Error(`Falha ao salvar o fechamento de caixa. \\nO servidor diz: ${errorDetails}`);

  

            }

  

    

  

            localStorage.removeItem('belinha_next_initial_balance');
            localStorage.removeItem('belafarma_next_initial_balance');

            const nextInitialBalance = round2(totalInDrawer - safeDepositValue);

            localStorage.setItem('belinha_next_initial_balance', JSON.stringify(nextInitialBalance));

  

    

  

            const newHistory = [newRecord, ...history];

  

            setHistory(newHistory);

  

    

  

            // Mark daily records as processed
            

            if (dailyRecordIdsToProcess.length > 0) {

  

              await onMarkDailyRecordsProcessed(dailyRecordIdsToProcess, newRecord.id);

  

            }

  

    

  

            onLog('Fechamento de Caixa', `Total Vendas: ${formatCurrency(totalSales)}, Diferença: ${formatCurrency(diff)}, Dep. Cofre: ${formatCurrency(safeDepositValue)}`);

  

            localStorage.removeItem('belinha_daily_temp');

  

            localStorage.removeItem('belinha_closing_form_state'); // Clear saved form state

  

            addToast("Fechamento concluído!", 'success');

  

            if (onSave) onSave();
            if (onFinish) onFinish();

  

          } catch (error) {

  

            console.error('Error saving cash closing:', error);

  

            addToast('Erro ao salvar o fechamento de caixa. Tente novamente.', 'error');

          }
        };

        const handleSavePrevDaySales = async () => {
          if (prevSalesValue <= 0 || !selectedPrevDate) {
            addToast('Por favor, informe a data e o valor da venda.', 'warning');
            return;
          }

          const newRecord: CashClosingRecord = {
            id: 'PREV' + Date.now().toString(),
            date: new Date(selectedPrevDate + 'T12:00:00Z').toISOString(),
            totalSales: prevSalesValue,
            initialCash: 0,
            receivedExtra: 0,
            totalDigital: 0,
            totalInDrawer: 0,
            difference: 0,
            safeDeposit: 0,
            expenses: 0,
            userName: user.name,
            credit: 0,
            debit: 0,
            pix: 0,
            pixDirect: 0,
            totalCrediario: 0,
            crediarioList: [],
          };

          try {
            const response = await fetch('/api/cash-closings', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...newRecord, cardGrid }),
            });

            if (!response.ok) {
              const errData = await response.json();
              throw new Error(errData.details || 'Falha ao salvar o fechamento.');
            }

            setHistory([newRecord, ...history]);
            if (onSave) onSave();
            onLog('Venda Retroativa', `Data: ${selectedPrevDate}, Valor: ${formatCurrency(prevSalesValue)}`);
            setIsPrevDayModalOpen(false);
            addToast("Venda lançada com sucesso!", 'success');
          } catch (error: any) {
            console.error('Error saving prev day sales:', error);
            addToast('Erro ao salvar: ' + (error as any).message, 'error');
          }
        };

      

  

        return (

      <div className="max-w-5xl mx-auto space-y-8 animate-in fade-in duration-500 pb-20" onKeyDown={handleGlobalKeyDown}>

        <header className="flex flex-col md:flex-row md:items-center justify-between gap-6">

          <div><h1 className="text-3xl font-black text-slate-900 dark:text-slate-100 uppercase tracking-tighter">FECHAMENTO</h1><p className="text-slate-500 dark:text-slate-400 font-bold italic text-sm">Use ENTER para avançar e ESC para voltar.</p></div>

          <div className="flex items-center gap-3">
            <button 
              onClick={() => {
                if (availablePrevDates.length === 0) {
                  addToast("Não há dias disponíveis para lançamento nos últimos 60 dias.", 'info');
                  return;
                }
                
                // Select the first available date (most recent)
                setSelectedPrevDate(availablePrevDates[0].value);
                setPrevSalesValue(0);
                setIsPrevDayModalOpen(true);
              }}
              className="p-3 bg-white dark:bg-slate-800 text-emerald-600 dark:text-emerald-400 rounded-xl border-2 border-slate-100 dark:border-slate-800 shadow-sm hover:shadow-md transition-all flex items-center justify-center"
              title="Lançar Venda de Dia Anterior"
            >
              <DollarSign className="w-5 h-5" />
            </button>
            <div className="flex bg-white dark:bg-slate-800 p-1 rounded-2xl border-2 border-slate-100 dark:border-slate-800 shadow-sm">
              <button onClick={() => setActiveTab('history')} className={`px-6 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all ${activeTab === 'history' ? 'bg-red-600 text-white shadow-lg' : 'text-slate-400 dark:text-slate-500'}`}>Histórico</button>

            <button onClick={() => {
              // Reset all fields to start a fresh closing
              localStorage.removeItem('belinha_closing_form_state');

              setTotalSales(0);
              setCashSales(0);
              setReceivedExtra(0);
              setHasLiveSync(false);

              let parsedNextInitial: any = null;
              try {
                const rawNext = localStorage.getItem('belinha_next_initial_balance');
                if (rawNext) parsedNextInitial = JSON.parse(rawNext);
              } catch (_) {}

              setInitialCash(
                resolveInitialCash({
                  savedFormState: null,
                  savedNextInitial: parsedNextInitial,
                  history,
                })
              );

              setCurrencyCount(denominations.reduce((acc, d) => ({ ...acc, [d.key]: 0 }), {}));
              setCardGrid(initialCardGrid);
              setCredit(0);
              setCreditInstallments(0);
              setDebit(0);
              setPix(0);
              setErpPix(0);
              setErpOthers(0);
              setCrediarioReceiptsDigital({ debit: 0, credit: 0, pix: 0, pixDirect: 0, others: 0 });
              setDigitalCreditReceiptsList([]);
              setPixDirect(0);
              pixDirectRef.current = 0;
              setOthers(0);
              setSafeDepositValue(0);
              setCurrentStep('sales');
              setActiveTab('closing');
              fetchLiveClosing(true, 0);
            }} className={`px-6 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all ${activeTab === 'closing' ? 'bg-red-600 text-white shadow-lg' : 'text-slate-400 dark:text-slate-500'}`}>Novo</button>
          </div>
        </div>
      </header>
  

        {activeTab === 'closing' ? (

          <div className="space-y-8 animate-in slide-in-from-right-4 duration-500">

            <div className="flex items-center justify-between px-4 max-w-2xl mx-auto">

              {steps.map((step, i) => { const Icon = step.icon; const isActive = currentStep === step.id; const isDone = steps.findIndex(s => s.id === currentStep) > i; return (<React.Fragment key={step.id}><div className="flex flex-col items-center gap-2"><div className={`w-10 h-10 rounded-xl flex items-center justify-center transition-all ${isActive ? 'bg-red-600 text-white shadow-lg' : isDone ? 'bg-emerald-500 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-400 dark:text-slate-600'}`}>{isDone ? <CheckCircle2 className="w-5 h-5" /> : <Icon className="w-5 h-5" />}</div></div>{i < steps.length - 1 && <div className={`flex-1 h-0.5 mx-2 rounded-full ${isDone ? 'bg-emerald-500' : 'bg-slate-200 dark:bg-slate-800'}`} />}</React.Fragment>); })}

            </div>

            <div className="bg-white dark:bg-slate-900 rounded-[3rem] border-2 border-slate-100 dark:border-slate-800 shadow-2xl overflow-hidden min-h-[500px] flex flex-col">

              <div className="p-8 md:p-12 flex-1">

                {currentStep === 'sales' && (

                  <div className="space-y-10 text-center">

                    <h2 className="text-xl font-black text-slate-900 uppercase">1. Vendas e Saldo Inicial</h2>

                    <div className="max-w-md mx-auto space-y-6 text-left">

                      <div className="space-y-2">

                        <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-2">Saldo Inicial (Troco)*</label>

                        <input 
                          ref={firstInputRef} type="text" step="0.01" 
                          value={formatCurrency(initialCash)} 
                          onChange={(e) => setInitialCash(parseCurrency(e.target.value))} 
                          className="w-full px-8 py-8 bg-amber-50 dark:bg-amber-900/10 rounded-[2.5rem] font-black text-4xl text-amber-900 dark:text-amber-400 border-2 border-amber-100 dark:border-amber-900/30 outline-none" 
                        />

                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <label className="text-[10px] font-black text-slate-400 uppercase ml-2">Venda Bruta do Dia*</label>
                          <button 
                            onClick={() => fetchLiveClosing(false)}
                            disabled={isSyncing}
                            className="text-[10px] font-bold text-indigo-600 dark:text-indigo-400 flex items-center gap-1 hover:underline"
                          >
                            <TrendingUp className={`w-3 h-3 ${isSyncing ? 'animate-spin' : ''}`} />
                            Puxar do Digifarma
                          </button>
                        </div>
                        <input 
                          type="text" step="0.01" 
                          value={formatCurrency(totalSales)} 
                          onChange={(e) => {
                            setTotalSales(parseCurrency(e.target.value));
                            setHasLiveSync(false);
                            setCashSales(0);
                          }} 
                          className="w-full px-8 py-8 bg-slate-50 dark:bg-slate-800/50 rounded-[2.5rem] font-black text-4xl text-slate-900 dark:text-slate-100 border-2 border-transparent focus:border-slate-200 dark:focus:border-slate-700 outline-none" 
                        />

                      </div>

                    </div>

                  </div>

                )}

  

                {currentStep === 'cash' && (

                  <div className="space-y-6">

                    <div className="text-center space-y-2 mb-8">

                      <h2 className="text-xl font-black text-slate-900 dark:text-slate-100 uppercase">2. Contagem de Dinheiro</h2>

                      <div className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-50 dark:bg-emerald-900/10 text-emerald-700 dark:text-emerald-400 rounded-full font-black text-sm border border-emerald-100 dark:border-emerald-900/30">

                        Total: R$ {totalInDrawer.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}

                      </div>

                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-x-12 gap-y-4 max-w-4xl mx-auto">

                      {denominations.map((denom, i) => (

                        <div key={denom.key} className="flex items-center justify-between p-3 bg-slate-50 dark:bg-slate-800/30 rounded-2xl border border-slate-100 dark:border-slate-800">

                          <span className="text-xs font-black text-slate-500 dark:text-slate-400 uppercase w-24">{denom.label}</span>

                          <div className="flex items-center gap-3">

                            <div className="relative">
                              <input 
                                ref={i === 0 ? firstInputRef : null}
                                type="number" min="0"
                                className="w-20 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-center font-black text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-emerald-500/20"
                                value={currencyCount[denom.key] || ''}
                                onChange={(e) => setCurrencyCount({...currencyCount, [denom.key]: parseInt(e.target.value) || 0})}
                              />
                              
                              {(() => {
                                const limit = withdrawalLimits[denom.key];
                                const currentCount = currencyCount[denom.key] || 0;
                                const toWithdraw = limit !== undefined ? Math.max(0, currentCount - limit) : 0;
                                
                                if (toWithdraw > 0) {
                                  return (
                                    <div className="absolute -top-4 left-1/2 -translate-x-1/2 bg-red-100 dark:bg-red-900/60 text-red-600 dark:text-red-400 text-[8px] font-black px-1.5 py-0.5 rounded-md border border-red-200 dark:border-red-900/50 whitespace-nowrap animate-pulse shadow-sm z-10">
                                      RETIRAR {toWithdraw}
                                    </div>
                                  );
                                }
                                return null;
                              })()}
                            </div>

                            <span className="text-xs font-black text-emerald-600 dark:text-emerald-400 w-24 text-right">
                              = R$ {( (currencyCount[denom.key] || 0) * denom.val ).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                            </span>

                          </div>

                        </div>

                      ))}

                    </div>

                  </div>

                )}

  

                {currentStep === 'digital' && (
                  <div className="space-y-8 animate-in fade-in-50 duration-300">
                    <div className="text-center">
                      <h2 className="text-xl font-black text-slate-900 dark:text-slate-100 uppercase tracking-tight">
                        3. Valores Digitais & Maquininhas
                      </h2>
                      <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mt-1">
                        Preencha os valores consolidados das maquininhas (M1 e M2) por bandeira e modalidade.
                      </p>
                    </div>

                    {/* GRADE DE 2 MAQUININHAS X BANDEIRAS */}
                    <div className="bg-white dark:bg-slate-900/60 rounded-3xl border-2 border-slate-100 dark:border-slate-800 shadow-sm overflow-hidden p-4 md:p-6 space-y-4">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center space-x-2">
                          <CreditCard className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                          <h3 className="text-sm font-black uppercase tracking-wider text-slate-800 dark:text-slate-200">
                            Grade de Cartões (M1 & M2)
                          </h3>
                        </div>
                        <span className="text-xs font-bold text-slate-400">
                          Total Cartões: <strong className="text-indigo-600 dark:text-indigo-400 font-black">{formatCurrency(gridTotals.totalCards)}</strong>
                        </span>
                      </div>

                      <div className="overflow-x-auto">
                        <table className="w-full text-center border-collapse min-w-[720px]">
                          <thead>
                            {/* Header Nível 1: Agrupamento de Maquininhas */}
                            <tr className="text-xs font-black uppercase">
                              <th className="p-2.5 text-left text-slate-400 bg-slate-50 dark:bg-slate-800/50 rounded-tl-2xl border-b border-slate-200 dark:border-slate-700 w-28">
                                Bandeira
                              </th>
                              <th colSpan={3} className="p-2.5 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border-b border-indigo-200 dark:border-indigo-800 border-r border-slate-200 dark:border-slate-700">
                                💳 Maquininha 1 (M1)
                              </th>
                              <th colSpan={3} className="p-2.5 bg-teal-50 dark:bg-teal-950/40 text-teal-700 dark:text-teal-300 border-b border-teal-200 dark:border-teal-800 border-r border-slate-200 dark:border-slate-700">
                                💳 Maquininha 2 (M2)
                              </th>
                              <th className="p-2.5 bg-slate-50 dark:bg-slate-800/50 text-slate-700 dark:text-slate-300 rounded-tr-2xl border-b border-slate-200 dark:border-slate-700 text-right w-28 pr-4">
                                Total Linha
                              </th>
                            </tr>
                            {/* Header Nível 2: Modalidades */}
                            <tr className="text-[10px] font-black uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30">
                              <th className="p-2 text-left"></th>
                              {/* M1 */}
                              <th className="p-2 bg-indigo-50/40 dark:bg-indigo-950/20 text-indigo-600 dark:text-indigo-400">Débito</th>
                              <th className="p-2 bg-indigo-50/40 dark:bg-indigo-950/20 text-indigo-600 dark:text-indigo-400">Créd. 1x</th>
                              <th className="p-2 bg-indigo-50/40 dark:bg-indigo-950/20 text-indigo-600 dark:text-indigo-400 border-r border-slate-200 dark:border-slate-700">Parcelado</th>
                              {/* M2 */}
                              <th className="p-2 bg-teal-50/40 dark:bg-teal-950/20 text-teal-600 dark:text-teal-400">Débito</th>
                              <th className="p-2 bg-teal-50/40 dark:bg-teal-950/20 text-teal-600 dark:text-teal-400">Créd. 1x</th>
                              <th className="p-2 bg-teal-50/40 dark:bg-teal-950/20 text-teal-600 dark:text-teal-400 border-r border-slate-200 dark:border-slate-700">Parcelado</th>
                              {/* Total */}
                              <th className="p-2 text-right pr-4 text-slate-600 dark:text-slate-300">Total</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                            {(['Visa', 'Master', 'Elo', 'Outros'] as CardBrand[]).map((brand, brandIdx) => {
                              const row = cardGrid[brand] || { m1_debit: 0, m1_credit: 0, m1_installments: 0, m2_debit: 0, m2_credit: 0, m2_installments: 0 };
                              const rowSum = gridTotals.brandTotals[brand] || 0;

                              return (
                                <tr key={brand} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition-colors">
                                  {/* Nome da Bandeira */}
                                  <td className="p-2 text-left font-black text-slate-800 dark:text-slate-200">
                                    <div className="flex items-center space-x-1.5">
                                      <span className="w-2 h-2 rounded-full bg-indigo-500" />
                                      <span>{brand}</span>
                                    </div>
                                  </td>

                                  {/* M1 Débito */}
                                  <td className="p-1.5 bg-indigo-50/20 dark:bg-indigo-950/10">
                                    <input 
                                      ref={brandIdx === 0 ? firstInputRef : null}
                                      type="text" 
                                      placeholder="0,00"
                                      className="w-full px-2 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-center font-black text-xs text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-indigo-500"
                                      value={row.m1_debit > 0 ? formatCurrency(row.m1_debit) : ''}
                                      onChange={(e) => {
                                        const v = parseCurrency(e.target.value);
                                        setCardGrid(prev => ({ ...prev, [brand]: { ...prev[brand], m1_debit: v } }));
                                      }}
                                    />
                                  </td>

                                  {/* M1 Crédito 1x */}
                                  <td className="p-1.5 bg-indigo-50/20 dark:bg-indigo-950/10">
                                    <input 
                                      type="text" 
                                      placeholder="0,00"
                                      className="w-full px-2 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-center font-black text-xs text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-indigo-500"
                                      value={row.m1_credit > 0 ? formatCurrency(row.m1_credit) : ''}
                                      onChange={(e) => {
                                        const v = parseCurrency(e.target.value);
                                        setCardGrid(prev => ({ ...prev, [brand]: { ...prev[brand], m1_credit: v } }));
                                      }}
                                    />
                                  </td>

                                  {/* M1 Parcelado */}
                                  <td className="p-1.5 bg-indigo-50/20 dark:bg-indigo-950/10 border-r border-slate-200 dark:border-slate-700">
                                    <input 
                                      type="text" 
                                      placeholder="0,00"
                                      className="w-full px-2 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-center font-black text-xs text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-indigo-500"
                                      value={row.m1_installments > 0 ? formatCurrency(row.m1_installments) : ''}
                                      onChange={(e) => {
                                        const v = parseCurrency(e.target.value);
                                        setCardGrid(prev => ({ ...prev, [brand]: { ...prev[brand], m1_installments: v } }));
                                      }}
                                    />
                                  </td>

                                  {/* M2 Débito */}
                                  <td className="p-1.5 bg-teal-50/20 dark:bg-teal-950/10">
                                    <input 
                                      type="text" 
                                      placeholder="0,00"
                                      className="w-full px-2 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-center font-black text-xs text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-teal-500"
                                      value={row.m2_debit > 0 ? formatCurrency(row.m2_debit) : ''}
                                      onChange={(e) => {
                                        const v = parseCurrency(e.target.value);
                                        setCardGrid(prev => ({ ...prev, [brand]: { ...prev[brand], m2_debit: v } }));
                                      }}
                                    />
                                  </td>

                                  {/* M2 Crédito 1x */}
                                  <td className="p-1.5 bg-teal-50/20 dark:bg-teal-950/10">
                                    <input 
                                      type="text" 
                                      placeholder="0,00"
                                      className="w-full px-2 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-center font-black text-xs text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-teal-500"
                                      value={row.m2_credit > 0 ? formatCurrency(row.m2_credit) : ''}
                                      onChange={(e) => {
                                        const v = parseCurrency(e.target.value);
                                        setCardGrid(prev => ({ ...prev, [brand]: { ...prev[brand], m2_credit: v } }));
                                      }}
                                    />
                                  </td>

                                  {/* M2 Parcelado */}
                                  <td className="p-1.5 bg-teal-50/20 dark:bg-teal-950/10 border-r border-slate-200 dark:border-slate-700">
                                    <input 
                                      type="text" 
                                      placeholder="0,00"
                                      className="w-full px-2 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-center font-black text-xs text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-teal-500"
                                      value={row.m2_installments > 0 ? formatCurrency(row.m2_installments) : ''}
                                      onChange={(e) => {
                                        const v = parseCurrency(e.target.value);
                                        setCardGrid(prev => ({ ...prev, [brand]: { ...prev[brand], m2_installments: v } }));
                                      }}
                                    />
                                  </td>

                                  {/* Total Linha da Bandeira */}
                                  <td className="p-2 text-right pr-4 font-black text-slate-900 dark:text-white">
                                    {formatCurrency(rowSum)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                          {/* Linha de Totais por Coluna */}
                          <tfoot>
                            <tr className="bg-slate-100/80 dark:bg-slate-800/80 font-black text-xs border-t-2 border-slate-300 dark:border-slate-700">
                              <td className="p-3 text-left uppercase text-[10px] text-slate-500 tracking-wider">
                                Totais:
                              </td>
                              {/* Totais M1 */}
                              <td className="p-2 text-indigo-700 dark:text-indigo-300">{formatCurrency(gridTotals.m1_deb)}</td>
                              <td className="p-2 text-indigo-700 dark:text-indigo-300">{formatCurrency(gridTotals.m1_cred)}</td>
                              <td className="p-2 text-indigo-700 dark:text-indigo-300 border-r border-slate-200 dark:border-slate-700">{formatCurrency(gridTotals.m1_inst)}</td>
                              {/* Totais M2 */}
                              <td className="p-2 text-teal-700 dark:text-teal-300">{formatCurrency(gridTotals.m2_deb)}</td>
                              <td className="p-2 text-teal-700 dark:text-teal-300">{formatCurrency(gridTotals.m2_cred)}</td>
                              <td className="p-2 text-teal-700 dark:text-teal-300 border-r border-slate-200 dark:border-slate-700">{formatCurrency(gridTotals.m2_inst)}</td>
                              {/* Total Geral de Cartões */}
                              <td className="p-2 text-right pr-4 text-emerald-600 dark:text-emerald-400 text-sm">
                                {formatCurrency(gridTotals.totalCards)}
                              </td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>

                      {/* Cards de Resumo Consolidado de Cartões */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                        <div className="bg-slate-50 dark:bg-slate-800/50 p-3 rounded-2xl border border-slate-100 dark:border-slate-700">
                          <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 block">Total Débito (M1+M2)</span>
                          <span className="text-sm font-black text-slate-900 dark:text-white mt-0.5 block">{formatCurrency(gridTotals.totalDebit)}</span>
                          <span className="text-[9px] font-semibold text-slate-400 block">M1: {formatCurrency(gridTotals.m1_deb)} • M2: {formatCurrency(gridTotals.m2_deb)}</span>
                        </div>

                        <div className="bg-slate-50 dark:bg-slate-800/50 p-3 rounded-2xl border border-slate-100 dark:border-slate-700">
                          <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 block">Crédito à Vista (M1+M2)</span>
                          <span className="text-sm font-black text-slate-900 dark:text-white mt-0.5 block">{formatCurrency(gridTotals.totalCredit)}</span>
                          <span className="text-[9px] font-semibold text-slate-400 block">M1: {formatCurrency(gridTotals.m1_cred)} • M2: {formatCurrency(gridTotals.m2_cred)}</span>
                        </div>

                        <div className="bg-slate-50 dark:bg-slate-800/50 p-3 rounded-2xl border border-slate-100 dark:border-slate-700">
                          <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 block">Crédito Parcelado (M1+M2)</span>
                          <span className="text-sm font-black text-slate-900 dark:text-white mt-0.5 block">{formatCurrency(gridTotals.totalInstallments)}</span>
                          <span className="text-[9px] font-semibold text-slate-400 block">M1: {formatCurrency(gridTotals.m1_inst)} • M2: {formatCurrency(gridTotals.m2_inst)}</span>
                        </div>

                        <div className="bg-emerald-50 dark:bg-emerald-950/40 p-3 rounded-2xl border border-emerald-200 dark:border-emerald-800/60">
                          <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700 dark:text-emerald-300 block">Total Cartões</span>
                          <span className="text-base font-black text-emerald-600 dark:text-emerald-400 mt-0.5 block">{formatCurrency(gridTotals.totalCards)}</span>
                          <span className="text-[9px] font-semibold text-emerald-600/80 block">M1: {formatCurrency(gridTotals.totalM1)} • M2: {formatCurrency(gridTotals.totalM2)}</span>
                        </div>
                      </div>
                    </div>

                    {/* PIX E DEMAIS ENTRADAS DIGITAIS */}
                    <div className="bg-white dark:bg-slate-900/60 rounded-3xl border-2 border-slate-100 dark:border-slate-800 shadow-sm p-4 md:p-6 space-y-4 max-w-xl mx-auto">
                      <div className="flex items-center space-x-2">
                        <Smartphone className="w-5 h-5 text-emerald-600" />
                        <h3 className="text-sm font-black uppercase tracking-wider text-slate-800 dark:text-slate-200">
                          Pix & Entradas Diretas
                        </h3>
                      </div>

                      <div className="space-y-4">
                        <div className="space-y-1">
                          <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-2">
                            Pix (Maquininha)
                          </label>
                          <input 
                            type="text" 
                            className="w-full px-5 py-3.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-2xl font-black text-lg text-slate-900 dark:text-slate-100 outline-none focus:border-emerald-500 transition-all"
                            value={formatCurrency(pix)}
                            onChange={(e) => setPix(parseCurrency(e.target.value))}
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-2">
                            Pix Direto na Conta (Entrada)
                          </label>
                          <input 
                            type="text" 
                            className="w-full px-5 py-3.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-2xl font-black text-lg text-slate-900 dark:text-slate-100 outline-none focus:border-emerald-500 transition-all"
                            value={formatCurrency(pixDirect)}
                            onChange={(e) => {
                              const v = parseCurrency(e.target.value);
                              pixDirectRef.current = v;
                              setPixDirect(v);
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                )}

  

                {currentStep === 'summary' && (
                  <div className="space-y-8 animate-in zoom-in-95 duration-300 max-w-4xl mx-auto">
                    <div className="text-center space-y-1">
                      <h2 className="text-xl font-black uppercase text-slate-900 dark:text-slate-100">
                        Resumo e Conferência de Caixa
                      </h2>
                      <p className="text-xs text-slate-500">
                        Conferência segregada entre Dinheiro em Gaveta e Meios Digitais (Cartões/Pix)
                      </p>
                    </div>

                    {/* DOIS BLOCOS: GAVETA (DINHEIRO) e DIGITAL (CARTÕES & PIX) */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-left">

                      {/* BLOCO 1: DINHEIRO FÍSICO (GAVETA) */}
                      <div className={`p-6 rounded-3xl border-2 transition-all ${
                        closingCalcs.cash.isBalanced 
                          ? 'bg-emerald-50/50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800' 
                          : 'bg-amber-50/50 dark:bg-amber-950/20 border-amber-200 dark:border-amber-800'
                      }`}>
                        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-3 mb-4">
                          <div className="flex items-center space-x-2">
                            <Wallet className="w-5 h-5 text-amber-600" />
                            <h3 className="text-xs font-black uppercase tracking-wider text-slate-800 dark:text-slate-200">
                              1. Dinheiro Físico (Gaveta)
                            </h3>
                          </div>
                          <span className={`text-xs font-black px-2.5 py-1 rounded-full ${
                            closingCalcs.cash.isBalanced
                              ? 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                              : closingCalcs.cash.cashDifference > 0
                                ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-300'
                                : 'bg-rose-100 text-rose-700 dark:bg-rose-900/60 dark:text-rose-300'
                          }`}>
                            {closingCalcs.cash.isBalanced 
                              ? '✓ Gaveta Bateu' 
                              : closingCalcs.cash.cashDifference > 0 
                                ? `Sobra: +${formatCurrency(closingCalcs.cash.cashDifference)}` 
                                : `Falta: ${formatCurrency(closingCalcs.cash.cashDifference)}`}
                          </span>
                        </div>

                        <div className="space-y-3 text-xs">
                          <div className="space-y-1.5 text-slate-600 dark:text-slate-400">
                            <div className="flex justify-between">
                              <span>+ Saldo Inicial (Troco):</span>
                              <span className="font-bold text-slate-800 dark:text-slate-200">{formatCurrency(initialCash)}</span>
                            </div>
                            <div className="flex justify-between">
                              <span>+ Vendas em Dinheiro (Digifarma):</span>
                              <span className="font-bold text-slate-800 dark:text-slate-200">{formatCurrency(cashSalesCalculated)}</span>
                            </div>
                            {totalCreditReceipts > 0 && (
                              <div className="flex justify-between text-emerald-600 dark:text-emerald-400 font-bold">
                                <span>+ Recebimento Crediário (Entrou):</span>
                                <span>+{formatCurrency(totalCreditReceipts)}</span>
                              </div>
                            )}
                            {receivedExtra > 0 && (
                              <div className="flex justify-between">
                                <span>+ Entradas Extras:</span>
                                <span className="font-bold">{formatCurrency(receivedExtra)}</span>
                              </div>
                            )}
                            {totalSuprimento > 0 && (
                              <div className="flex justify-between text-emerald-700 dark:text-emerald-400 font-medium">
                                <span>+ Suprimentos / Reforço de Caixa (PDV):</span>
                                <span className="font-bold">+{formatCurrency(totalSuprimento)}</span>
                              </div>
                            )}
                            {totalNonRegistered > 0 && (
                              <div className="flex justify-between">
                                <span>+ Produtos Não Cadastrados:</span>
                                <span className="font-bold">{formatCurrency(totalNonRegistered)}</span>
                              </div>
                            )}
                            {totalExpenses > 0 && (
                              <div className="flex justify-between text-rose-600 dark:text-rose-400 font-medium">
                                <span>- Despesas do Caixa:</span>
                                <span>-{formatCurrency(totalExpenses)}</span>
                              </div>
                            )}
                            {totalSangria > 0 && (
                              <div className="flex justify-between text-orange-600 dark:text-orange-400 font-medium">
                                <span>- Sangrias para o Cofre:</span>
                                <span>-{formatCurrency(totalSangria)}</span>
                              </div>
                            )}
                          </div>

                          <div className="border-t border-slate-200 dark:border-slate-700 pt-2.5 flex justify-between items-center">
                            <span className="font-black text-slate-500 uppercase text-[10px]">Saldo Esperado na Gaveta:</span>
                            <span className="font-black text-sm text-slate-800 dark:text-slate-100">
                              {formatCurrency(closingCalcs.cash.expectedInDrawer)}
                            </span>
                          </div>
                          <div className="flex justify-between items-center">
                            <span className="font-black text-slate-500 uppercase text-[10px]">Dinheiro Contado na Gaveta:</span>
                            <span className="font-black text-base text-emerald-600 dark:text-emerald-400">
                              {formatCurrency(closingCalcs.cash.countedInDrawer)}
                            </span>
                          </div>

                          <div className={`p-3 rounded-2xl flex justify-between items-center font-black ${
                            closingCalcs.cash.isBalanced
                              ? 'bg-emerald-100/60 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300'
                              : closingCalcs.cash.cashDifference > 0
                                ? 'bg-blue-100/60 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300'
                                : 'bg-rose-100/60 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300'
                          }`}>
                            <span className="uppercase text-[10px]">Diferença de Gaveta:</span>
                            <span className="text-base">{formatCurrency(closingCalcs.cash.cashDifference)}</span>
                          </div>
                        </div>
                      </div>

                      {/* BLOCO 2: CONFERÊNCIA DIGITAL (CARTÕES & PIX) */}
                      <div className={`p-6 rounded-3xl border-2 transition-all ${
                        closingCalcs.digital.isBalanced 
                          ? 'bg-emerald-50/50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800' 
                          : 'bg-indigo-50/50 dark:bg-indigo-950/20 border-indigo-200 dark:border-indigo-800'
                      }`}>
                        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-3 mb-4">
                          <div className="flex items-center space-x-2">
                            <CreditCard className="w-5 h-5 text-indigo-600" />
                            <h3 className="text-xs font-black uppercase tracking-wider text-slate-800 dark:text-slate-200">
                              2. Conferência Digital
                            </h3>
                          </div>
                          <span className={`text-xs font-black px-2.5 py-1 rounded-full ${
                            closingCalcs.digital.isBalanced
                              ? 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                              : 'bg-rose-100 text-rose-700 dark:bg-rose-900/60 dark:text-rose-300'
                          }`}>
                            {closingCalcs.digital.isBalanced ? '✓ Digital Bateu' : `Dif: ${formatCurrency(closingCalcs.digital.digitalDifference)}`}
                          </span>
                        </div>

                        <div className="space-y-3 text-xs">
                          <div className="space-y-1.5 text-slate-600 dark:text-slate-400">
                            <div className="flex justify-between items-center">
                              <span>Cartões Débito (M1+M2):</span>
                              <div className="text-right">
                                <span className="font-bold text-slate-800 dark:text-slate-200">{formatCurrency(closingCalcs.digital.totalDebitCounted)}</span>
                                {(debit + crediarioReceiptsDigital.debit) > 0 && (
                                  <span className="text-[10px] opacity-70 ml-1.5">
                                    (ERP: {formatCurrency(debit + crediarioReceiptsDigital.debit)})
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex justify-between items-center">
                              <span>Cartões Crédito (M1+M2):</span>
                              <div className="text-right">
                                <span className="font-bold text-slate-800 dark:text-slate-200">{formatCurrency(closingCalcs.digital.totalCreditCounted + closingCalcs.digital.totalInstallmentsCounted)}</span>
                                {(credit + creditInstallments + crediarioReceiptsDigital.credit) > 0 && (
                                  <span className="text-[10px] opacity-70 ml-1.5">
                                    (ERP: {formatCurrency(credit + creditInstallments + crediarioReceiptsDigital.credit)})
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex justify-between items-center">
                              <span>Pix Maquininhas:</span>
                              <span className="font-bold text-slate-800 dark:text-slate-200">{formatCurrency(pix)}</span>
                            </div>
                            <div className="flex justify-between items-center">
                              <span>Pix Direto na Conta (Inter):</span>
                              <span className="font-bold text-slate-800 dark:text-slate-200">{formatCurrency(pixDirect)}</span>
                            </div>
                            <div className="flex justify-between items-center font-bold text-indigo-700 dark:text-indigo-300 pt-1">
                              <span>= Total Pix (Máq + Conta):</span>
                              <div className="text-right">
                                <span>{formatCurrency(closingCalcs.digital.totalPixCounted)}</span>
                                {(erpPix + crediarioReceiptsDigital.pix) > 0 && (
                                  <span className="text-[10px] font-normal opacity-70 ml-1.5">
                                    (ERP: {formatCurrency(erpPix + crediarioReceiptsDigital.pix)})
                                  </span>
                                )}
                              </div>
                            </div>
                            {(others > 0 || erpOthers > 0 || crediarioReceiptsDigital.others > 0) && (
                              <div className="flex justify-between items-center">
                                <span>Outros Digitais:</span>
                                <div className="text-right">
                                  <span className="font-bold text-slate-800 dark:text-slate-200">{formatCurrency(others)}</span>
                                  {(erpOthers + crediarioReceiptsDigital.others) > 0 && (
                                    <span className="text-[10px] opacity-70 ml-1.5">
                                      (ERP: {formatCurrency(erpOthers + crediarioReceiptsDigital.others)})
                                    </span>
                                  )}
                                </div>
                              </div>
                            )}
                            {closingCalcs.digital.totalDigitalCrediarioReceipts > 0 && (
                              <div className="flex justify-between items-center text-emerald-700 dark:text-emerald-400 font-bold pt-1">
                                <span>+ Receb. Crediário Digital (Cartão/Pix):</span>
                                <span>{formatCurrency(closingCalcs.digital.totalDigitalCrediarioReceipts)}</span>
                              </div>
                            )}
                          </div>

                          <div className="border-t border-slate-200 dark:border-slate-700 pt-2.5 flex justify-between items-center">
                            <span className="font-black text-slate-500 uppercase text-[10px]">Total Digital Registrado (ERP):</span>
                            <span className="font-black text-sm text-slate-800 dark:text-slate-100">
                              {formatCurrency(closingCalcs.digital.erpDigitalExpected)}
                            </span>
                          </div>
                          <div className="flex justify-between items-center">
                            <span className="font-black text-slate-500 uppercase text-[10px]">Total Digital Conferido:</span>
                            <span className="font-black text-base text-indigo-600 dark:text-indigo-400">
                              {formatCurrency(closingCalcs.digital.totalDigitalCounted)}
                            </span>
                          </div>

                          <div className={`p-3 rounded-2xl flex justify-between items-center font-black ${
                            closingCalcs.digital.isBalanced
                              ? 'bg-emerald-100/60 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300'
                              : 'bg-rose-100/60 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300'
                          }`}>
                            <span className="uppercase text-[10px]">Diferença Digital:</span>
                            <span className="text-base">{formatCurrency(closingCalcs.digital.digitalDifference)}</span>
                          </div>
                        </div>
                      </div>

                    </div>

                    {/* CARD CENTRAL DE DIVERGÊNCIA GERAL CONSOLIDADA */}
                    <div className="p-8 bg-white dark:bg-slate-900 rounded-[2.5rem] border-2 border-slate-100 dark:border-slate-800 shadow-xl max-w-xl mx-auto space-y-4 text-center">
                      <p className="text-xs font-black uppercase text-slate-400 tracking-wider">
                        Divergência Consolidada do Fechamento
                      </p>
                      <h3 className={`text-5xl font-black tracking-tight ${
                        closingCalcs.isBalanced ? 'text-emerald-600' : 'text-rose-600'
                      }`}>
                        {formatCurrency(closingCalcs.globalDifference)}
                      </h3>

                      <div className="flex items-center justify-center gap-6 text-xs text-slate-500 dark:text-slate-400 pt-2">
                        <div>
                          <span className="block font-medium">Gaveta (Dinheiro):</span>
                          <strong className={closingCalcs.cash.isBalanced ? 'text-emerald-600' : 'text-rose-600'}>
                            {formatCurrency(closingCalcs.cash.cashDifference)}
                          </strong>
                        </div>
                        <div className="w-px h-8 bg-slate-200 dark:bg-slate-700" />
                        <div>
                          <span className="block font-medium">Digital (Cartões/Pix):</span>
                          <strong className={closingCalcs.digital.isBalanced ? 'text-emerald-600' : 'text-indigo-600'}>
                            {formatCurrency(closingCalcs.digital.digitalDifference)}
                          </strong>
                        </div>
                      </div>

                      <button 
                        ref={firstInputRef} 
                        onClick={handleNext} 
                        className="w-full mt-4 px-10 py-4 bg-red-600 hover:bg-red-700 text-white rounded-2xl font-black uppercase shadow-xl hover:shadow-red-600/30 transition-all text-sm tracking-wider"
                      >
                        Finalizar Fechamento (ENTER)
                      </button>
                    </div>

                    {(totalExpenses > 0 || totalNonRegistered > 0 || totalCrediario > 0 || creditReceiptsList.length > 0 || digitalCreditReceiptsList.length > 0 || sangriaList.length > 0 || suprimentoList.length > 0 || ifoodList.length > 0) && (
                      <div className="mt-8 p-6 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800 text-left space-y-4">
                        <h4 className="text-[10px] font-black uppercase text-slate-400 flex items-center gap-2">
                          <ShoppingBag className="w-3.5 h-3.5" /> Lançamentos Registrados do Dia
                        </h4>
                        {expensesList.length > 0 && (
                          <ul className="space-y-1">
                            {expensesList.map((item, idx) => (
                              <li key={item.id || idx} className="flex justify-between text-sm font-bold text-slate-700 dark:text-slate-300">
                                <span>{item.desc} (Despesa)</span>
                                <span className="text-rose-600">- {formatCurrency(item.val)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {ifoodList.length > 0 && (
                          <ul className="space-y-1 mt-2">
                            <h5 className="text-[10px] font-black uppercase text-rose-500">Vendas iFood</h5>
                            {ifoodList.map((item, idx) => (
                              <li key={item.id || idx} className="flex justify-between text-sm font-bold text-slate-700 dark:text-slate-300">
                                <span>{item.desc}</span>
                                <span className="text-slate-600">{formatCurrency(item.val)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {nonRegisteredList.length > 0 && (
                          <ul className="space-y-1 mt-2">
                            {nonRegisteredList.map((item, idx) => (
                              <li key={item.id || idx} className="flex justify-between text-sm font-bold text-slate-700 dark:text-slate-300">
                                <span>{item.desc} (s/ cadastro)</span>
                                <span className="text-emerald-600">+ {formatCurrency(item.val)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {suprimentoList.length > 0 && (
                          <ul className="space-y-1 mt-2">
                            <h5 className="text-[10px] font-black uppercase text-emerald-600">Suprimentos / Reforço de Caixa (PDV)</h5>
                            {suprimentoList.map((item, idx) => (
                              <li key={item.id || idx} className="flex justify-between text-sm font-bold text-slate-700 dark:text-slate-300">
                                <span>{item.desc}</span>
                                <span className="text-emerald-600">+ {formatCurrency(item.val)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {creditReceiptsList.length > 0 && (
                          <ul className="space-y-1 mt-2">
                            <h5 className="text-[10px] font-black uppercase text-emerald-500">Recebimento Crediário (Entrou na Gaveta)</h5>
                            {creditReceiptsList.map((item, idx) => (
                              <li key={item.id || idx} className="flex justify-between text-sm font-bold text-slate-700 dark:text-slate-300">
                                <span>{item.customer}</span>
                                <span className="text-emerald-600">+ {formatCurrency(item.val)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {digitalCreditReceiptsList.length > 0 && (
                          <ul className="space-y-1 mt-2">
                            <h5 className="text-[10px] font-black uppercase text-indigo-500">Recebimento Crediário Digital (Cartão/Pix)</h5>
                            {digitalCreditReceiptsList.map((item, idx) => (
                              <li key={item.id || idx} className="flex justify-between text-sm font-bold text-slate-700 dark:text-slate-300">
                                <span>{item.customer} ({String(item.paymentMethod || 'digital').toUpperCase()})</span>
                                <span className="text-indigo-600">+ {formatCurrency(item.val)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {sangriaList.length > 0 && (
                          <ul className="space-y-1 mt-2">
                            <h5 className="text-[10px] font-black uppercase text-orange-500">Sangrias (Retiradas da Gaveta)</h5>
                            {sangriaList.map((item, idx) => (
                              <li key={item.id || idx} className="flex justify-between text-sm font-bold text-slate-700 dark:text-slate-300">
                                <span>{item.desc}</span>
                                <span className="text-orange-600">- {formatCurrency(item.val)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {crediarioList.length > 0 && (
                          <ul className="space-y-1 mt-2">
                            <h5 className="text-[10px] font-black uppercase text-amber-500">Vendas Fiado Novo (A receber)</h5>
                            {crediarioList.map((item, idx) => (
                              <li key={item.id || idx} className="flex justify-between text-sm font-bold text-slate-700 dark:text-slate-300">
                                <span>{item.client}</span>
                                <span className="text-amber-600">{formatCurrency(item.val)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                  </div>
                )}

              </div>

  

              <div className="px-12 py-8 bg-slate-50 dark:bg-slate-800/30 border-t-2 border-slate-100 dark:border-slate-800 flex items-center justify-between">
                <button onClick={handleBack} disabled={currentStep === 'sales'} className="px-6 py-3 text-slate-400 dark:text-slate-500 font-black text-xs uppercase disabled:opacity-20 hover:text-slate-600 dark:hover:text-slate-300 transition-colors">Voltar (ESC)</button>

                {currentStep !== 'summary' && (

                  <button onClick={handleNext} className="px-10 py-4 bg-slate-900 text-white rounded-2xl font-black uppercase text-sm shadow-xl">Continuar (ENTER)</button>

                )}

              </div>

            </div>

          </div>

        ) : (

          <div className="bg-white dark:bg-slate-900 rounded-[2.5rem] border-2 border-slate-100 dark:border-slate-800 shadow-sm overflow-hidden">
            <div className="px-8 py-6 bg-slate-50 dark:bg-slate-800/50 flex items-center justify-between border-b border-slate-100 dark:border-slate-800">
              <h3 className="text-xs font-black text-slate-400 uppercase tracking-widest flex items-center gap-2"><History className="w-4 h-4" /> Histórico</h3>

            </div>

            <div className="overflow-x-auto">

               <table className="w-full text-left responsive-table">

                 <thead><tr className="bg-slate-50/50 dark:bg-slate-800/50"><th className="px-8 py-4 text-[10px] font-black uppercase text-slate-400">Data</th><th className="px-8 py-4 text-right text-[10px] font-black uppercase text-slate-400">Venda</th><th className="px-8 py-4 text-center text-[10px] font-black uppercase text-slate-400">Diferença</th><th className="w-24 px-8 py-4 text-center text-[10px] font-black uppercase text-slate-400">Ações</th></tr></thead>

                 <tbody className="divide-y divide-slate-100 dark:divide-slate-800">

                   {filteredHistory.map(record => (

                     <React.Fragment key={record.id}>

                       <tr className="hover:bg-slate-50/50 dark:hover:bg-slate-800/30 transition-colors">
                         <td className="px-8 py-4 text-xs font-bold text-slate-500 dark:text-slate-400">{new Date(record.date).toLocaleDateString('pt-BR')}</td>
                         <td className="px-8 py-4 text-right font-black text-slate-900 dark:text-slate-100">{formatCurrency(record.totalSales)}</td>
                         <td className="px-8 py-4 text-center"><span className={`px-2 py-1 rounded-md text-[9px] font-black uppercase ${Math.abs(record.difference) < 0.1 ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400' : 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'}`}>{formatCurrency(record.difference)}</span></td>

                         <td className="px-8 py-4 text-center">

                           <button onClick={() => setExpandedClosing(expandedClosing === record.id ? null : record.id)} className="p-2 rounded-full hover:bg-slate-200">

                             {expandedClosing === record.id ? <ChevronUp className="w-4 h-4 text-slate-500" /> : <ChevronDown className="w-4 h-4 text-slate-500" />}

                           </button>

                         </td>

                       </tr>

                       {expandedClosing === record.id && (
                          <tr className="bg-slate-50 dark:bg-slate-800/10">
                            <td colSpan={4} className="p-4">
                              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 p-4 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800">

                                {Object.entries(record).map(([key, value]) => {

                                  // Simple mapping for display labels

                                  const keyMap: { [key: string]: string } = {

                                    id: 'ID',

                                    date: 'Data',

                                    totalSales: 'Total de Vendas',

                                    initialCash: 'Caixa Inicial',

                                    receivedExtra: 'Recebimento Extra',

                                    totalDigital: 'Total Digital',

                                    totalInDrawer: 'Total em Gaveta',

                                    difference: 'Diferença',

                                    safeDeposit: 'Retirada',

                                    expenses: 'Despesas',

                                    pixDirect: 'Pix Direto',

                                    credit: 'Crédito',

                                    debit: 'Débito',

                                    pix: 'Pix (Maquininha)',

                                    userName: 'Usuário',

                                    totalCrediario: 'Total Crediário',

                                    crediarioList: 'Lista Crediário'

                                  };

                                  const label = keyMap[key] || key;

                                  let displayValue: string;

                                  if (key === 'crediarioList') {

                                    displayValue = Array.isArray(value) ? (value as Array<{ client: string, val: number }>).map(c => `${c.client}: ${formatCurrency(c.val)}`).join(', ') : 'N/A';

                                  } else if (typeof value === 'number' && key !== 'id') {

                                    displayValue = formatCurrency(value);

  

                                  } else if (key === 'date') {

                                    displayValue = new Date(value as string).toLocaleString('pt-BR', { timeZone: 'UTC' });

                                  } else {

                                    displayValue = String(value);

                                  }

                                  // Destacar Retirada em negrito
                                  const isBold = key === 'safeDeposit';

                                  return (

                                    <div key={key} className="text-xs">

                                      <p className="font-bold text-slate-400 dark:text-slate-500 uppercase">{label}</p>

                                      <p className={`font-mono text-slate-800 dark:text-slate-200 ${isBold ? 'font-black text-base text-red-600 dark:text-red-400' : ''}`}>{displayValue}</p>

                                    </div>

                                  );

                                })}
                                
                                {/* Campo adicional: Caixa (Gaveta - Retirada) */}
                                  <div className="text-xs">
                                    <p className="font-bold text-slate-400 dark:text-slate-500 uppercase">Caixa</p>
                                    <p className="font-mono text-slate-800 dark:text-slate-200 font-black text-base">
                                      {formatCurrency(record.totalInDrawer - record.safeDeposit)}
                                    </p>
                                  </div>

                              </div>

                            </td>

                          </tr>

                        )}

                     </React.Fragment>

                   ))}

                 </tbody>

               </table>

            </div>

          </div>

        )}

  

        {isDepositModalOpen && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-md" onKeyDown={(e) => { if(e.key === 'Enter') saveClosingData(); if(e.key === 'Escape') setIsDepositModalOpen(false); }}>
            <div className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[2.5rem] shadow-2xl border-4 border-emerald-500 dark:border-emerald-600 overflow-hidden">
              <div className="p-8 space-y-6 text-center">
                <h2 className="text-xl font-black uppercase text-emerald-700 dark:text-emerald-400">Depósito em Cofre</h2>
                <div className="p-6 bg-slate-50 dark:bg-slate-800 rounded-2xl border-2 border-dashed border-slate-200 dark:border-slate-700">
                  <p className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase">Dinheiro em Gaveta</p>
                  <p className="text-4xl font-black text-slate-900 dark:text-slate-100">{formatCurrency(totalInDrawer)}</p>
                </div>

                <div className="bg-slate-50 dark:bg-slate-800/50 rounded-[2rem] p-6 text-left border-2 border-slate-100 dark:border-slate-800 shadow-inner">
                  <p className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase mb-4 text-center tracking-widest">Resumo de Retirada (por notas)</p>
                  <div className="grid grid-cols-2 gap-x-6 gap-y-3">
                    {denominations.map(denom => {
                      const limit = withdrawalLimits[denom.key];
                      const currentCount = currencyCount[denom.key] || 0;
                      const toWithdraw = limit !== undefined ? Math.max(0, currentCount - limit) : 0;
                      
                      if (toWithdraw > 0) {
                        return (
                          <div key={denom.key} className="flex justify-between items-center text-xs font-bold text-slate-600 dark:text-slate-400 bg-white dark:bg-slate-900 p-2 rounded-xl border border-slate-100 dark:border-slate-800">
                            <span>{denom.label}</span>
                            <span className="text-emerald-600 dark:text-emerald-400 font-black">
                              {toWithdraw}x
                            </span>
                          </div>
                        );
                      }
                      return null;
                    })}
                  </div>
                  {suggestedWithdrawal > 0 && (
                    <p className="mt-4 text-[9px] font-black text-center text-emerald-600 dark:text-emerald-500 uppercase">Sugestão total: {formatCurrency(suggestedWithdrawal)}</p>
                  )}
                </div>

                <div className="space-y-2 text-left">
                  <label className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase">Valor p/ Retirada*</label>
                  <input 
                    autoFocus type="text" step="0.01" 
                    value={formatCurrency(safeDepositValue)} 
                    onChange={(e) => setSafeDepositValue(parseCurrency(e.target.value))} 
                    className="w-full px-6 py-5 bg-emerald-50 dark:bg-emerald-900/10 border-2 border-emerald-100 dark:border-emerald-900/30 rounded-3xl font-black text-slate-900 dark:text-slate-100 text-2xl outline-none" 
                  />
                </div>

                <button 
                  onClick={saveClosingData} 
                  disabled={safeDepositValue > totalInDrawer}
                  className={`w-full py-5 rounded-2xl font-black uppercase shadow-xl transition-all ${safeDepositValue > totalInDrawer ? 'bg-slate-300 cursor-not-allowed' : 'bg-slate-900 text-white'}`}
                >
                  {safeDepositValue > totalInDrawer ? 'Valor Excedido' : 'Confirmar (ENTER)'}
                </button>

                <button onClick={() => setIsDepositModalOpen(false)} className="text-[10px] font-black uppercase text-slate-400">Cancelar (ESC)</button>

              </div>
            </div>
          </div>
        )}

        {isPrevDayModalOpen && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-md">
            <div className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[2.5rem] shadow-2xl border-4 border-emerald-500 dark:border-emerald-600 overflow-hidden">
              <div className="p-8 space-y-6 text-center">
                <h2 className="text-xl font-black uppercase text-emerald-700 dark:text-emerald-400">Venda de Dia Anterior</h2>
                
                <div className="space-y-2 text-left">
                  <label className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase">Selecione o Dia*</label>
                  <select 
                    value={selectedPrevDate}
                    onChange={(e) => setSelectedPrevDate(e.target.value)}
                    className="w-full px-6 py-4 bg-slate-50 dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-2xl font-bold dark:text-slate-100 outline-none"
                  >
                    {availablePrevDates.map(opt => (
                      <option key={opt.value} value={opt.value}>
                         {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-2 text-left">
                  <label className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase">Venda Bruta*</label>
                  <input 
                    autoFocus type="text"
                    value={formatCurrency(prevSalesValue)} 
                    onChange={(e) => setPrevSalesValue(parseCurrency(e.target.value))} 
                    className="w-full px-6 py-5 bg-emerald-50 dark:bg-emerald-900/10 border-2 border-emerald-100 dark:border-emerald-900/30 rounded-3xl font-black text-slate-900 dark:text-slate-100 text-2xl outline-none" 
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <button onClick={() => setIsPrevDayModalOpen(false)} className="py-4 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 rounded-2xl font-black uppercase">Cancelar</button>
                  <button onClick={handleSavePrevDaySales} className="py-4 bg-slate-900 dark:bg-slate-50 text-white dark:text-slate-900 rounded-2xl font-black uppercase shadow-xl hover:opacity-90 transition-all">Confirmar</button>
                </div>
              </div>
            </div>
          </div>
        )}

      </div>

    );

  };
