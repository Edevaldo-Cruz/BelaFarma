import React, { useState, useMemo, useEffect } from 'react';
import { 
  PiggyBank, 
  TrendingUp, 
  ShieldCheck, 
  AlertTriangle, 
  CheckCircle2, 
  ArrowRight, 
  ArrowUpRight, 
  ArrowDownRight, 
  DollarSign, 
  Landmark, 
  Banknote, 
  Calendar, 
  Percent, 
  Info, 
  Copy, 
  Check, 
  ChevronRight,
  ExternalLink
} from 'lucide-react';
import { Boleto, FixedAccount, FixedAccountPayment, CashClosingRecord, User, BoletoStatus } from '../types';
import { useToast } from './ToastContext';
import { GiroDeCaixaSection } from './GiroDeCaixaSection';

interface CaixaInteligenteViewProps {
  user?: User;
  boletos: Boleto[];
  fixedAccounts: FixedAccount[];
  cashClosings: CashClosingRecord[];
  onLog?: (action: string, details: string) => void;
  onUpdateBoletoStatus?: (boletoId: string, status: BoletoStatus) => void;
}

interface DiaFluxo {
  dataStr: string;
  dataObj: Date;
  diaSemana: string;
  isFimDeSemana: boolean;
  contasDoDia: { nome: string; valor: number; tipo: 'boleto' | 'fixa'; pago: boolean }[];
  provisaoCaixinhas: number;
  totalSaidas: number;
  totalEntradasPrevistas: number;
  saldoProjetado: number;
  status: 'seguro' | 'alerta' | 'perigo';
}

export const CaixaInteligenteView: React.FC<CaixaInteligenteViewProps> = ({
  user,
  boletos = [],
  fixedAccounts = [],
  cashClosings = [],
  onLog,
  onUpdateBoletoStatus
}) => {
  const { addToast } = useToast();

  // ─── Estados Persistidos ou Customizáveis ─────────────────────────
  // Saldo bancário atual (inicia com R$ 2.683,82 calculado na conciliação ou carregado do storage)
  const [saldoBanco, setSaldoBanco] = useState<number>(() => {
    const salvo = localStorage.getItem('belafarma_saldo_banco_atual');
    return salvo ? parseFloat(salvo) : 2683.82;
  });
  const [editandoSaldoBanco, setEditandoSaldoBanco] = useState<boolean>(false);
  const [tempSaldoBanco, setTempSaldoBanco] = useState<string>(saldoBanco.toFixed(2));
  const [contaPrincipalInfo, setContaPrincipalInfo] = useState<{ nome: string; customLabel?: string | null; numero?: string; atualizadoEm?: string } | null>(null);

  // Saldo físico (Cofre + Gaveta)
  const [saldoCofre, setSaldoCofre] = useState<number>(() => {
    const salvo = localStorage.getItem('belafarma_saldo_cofre_atual');
    return salvo ? parseFloat(salvo) : 1603.99;
  });
  const [editandoSaldoCofre, setEditandoSaldoCofre] = useState<boolean>(false);
  const [tempSaldoCofre, setTempSaldoCofre] = useState<string>(saldoCofre.toFixed(2));

  // Saldo Mercado Pago (Conta Livre + Cofrinhos rendendo no CDI)
  const [saldoMpConta, setSaldoMpConta] = useState<number>(() => {
    const salvo = localStorage.getItem('belafarma_saldo_mp_conta');
    return salvo ? parseFloat(salvo) : 0;
  });
  const [saldoMpCofrinhos, setSaldoMpCofrinhos] = useState<number>(() => {
    const salvo = localStorage.getItem('belafarma_saldo_mp_cofrinhos');
    return salvo ? parseFloat(salvo) : 0;
  });
  const [editandoMp, setEditandoMp] = useState<boolean>(false);
  const [tempMpConta, setTempMpConta] = useState<string>(saldoMpConta.toFixed(2));
  const [tempMpCofrinhos, setTempMpCofrinhos] = useState<string>(saldoMpCofrinhos.toFixed(2));

  const saldoMercadoPagoTotal = useMemo(
    () => Math.round((saldoMpConta + saldoMpCofrinhos) * 100) / 100,
    [saldoMpConta, saldoMpCofrinhos]
  );

  const patrimonioLiquidoTotal = useMemo(
    () => Math.round((saldoBanco + saldoMercadoPagoTotal + saldoCofre) * 100) / 100,
    [saldoBanco, saldoMercadoPagoTotal, saldoCofre]
  );

  // Colchão de segurança operacional (mínimo desejado na conta para contingência)
  const [colchaoSeguranca, setColchaoSeguranca] = useState<number>(() => {
    const salvo = localStorage.getItem('belafarma_colchao_seguranca');
    return salvo ? parseFloat(salvo) : 3000.00;
  });

  // Dias de antecedência para cálculo de cobertura essencial (padrão: 5 dias)
  const [diasCoberturaEssencial, setDiasCoberturaEssencial] = useState<number>(5);

  // Valor de terceiros total para amortização gradual
  const [valorTerceirosTotal, setValorTerceirosTotal] = useState<number>(() => {
    const salvo = localStorage.getItem('belafarma_valor_terceiros_total');
    return salvo ? parseFloat(salvo) : 0;
  });
  const [tempTerceiros, setTempTerceiros] = useState<string>(valorTerceirosTotal ? valorTerceirosTotal.toFixed(2) : '');
  const [editandoTerceiros, setEditandoTerceiros] = useState<boolean>(false);

  // Copiado feedback
  const [copiedAmount, setCopiedAmount] = useState<boolean>(false);

  // Provisões das Caixinhas: controle de separação e integração
  const [paidProvisionsDates, setPaidProvisionsDates] = useState<string[]>([]);
  const [fixedAccountPayments, setFixedAccountPayments] = useState<FixedAccountPayment[]>([]);
  const [loadedFixedPayments, setLoadedFixedPayments] = useState<boolean>(false);
  const [considerarProvisoes, setConsiderarProvisoes] = useState<boolean>(() => {
    const salvo = localStorage.getItem('belafarma_caixa_considerar_provisoes');
    return salvo !== null ? salvo === 'true' : true; // Padrão: SEMPRE considerar provisões
  });
  const [prolaborePct, setProlaborePct] = useState<number>(11.1);
  const [reservePct, setReservePct] = useState<number>(12.5);

  const formatLocalIso = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  // Busca dados de provisões pagas, médias de precificação e pagamentos reais das contas fixas (mês atual e próximo se a janela de 14 dias virar o mês)
  useEffect(() => {
    const fetchProvisionsData = async () => {
      try {
        const token = localStorage.getItem('belinha_auth_token');
        const headers: HeadersInit = token ? { 'Authorization': `Bearer ${token}` } : {};

        const hoje = new Date();
        const fimJanela = new Date(hoje);
        fimJanela.setDate(fimJanela.getDate() + 13);
        const mesAtual = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}`;
        const mesFim = `${fimJanela.getFullYear()}-${String(fimJanela.getMonth() + 1).padStart(2, '0')}`;
        const mesesJanela = mesAtual === mesFim ? [mesAtual] : [mesAtual, mesFim];

        const [resDates, resAvg, ...resFixedPayments] = await Promise.all([
          fetch('/api/settings/paid_provisions_dates', { headers }),
          fetch('/api/price-manager/customizations/averages', { headers }),
          ...mesesJanela.map(m => fetch(`/api/fixed-account-payments?month=${m}`, { headers }))
        ]);
        if (resDates.ok) {
          const d = await resDates.json();
          if (d && d.value) {
            try {
              const parsed = JSON.parse(d.value);
              if (Array.isArray(parsed)) setPaidProvisionsDates(parsed);
            } catch(e) {}
          }
        }
        if (resAvg.ok) {
          const avg = await resAvg.json();
          if (avg && avg.success && avg.simpleAverages) {
            if (avg.simpleAverages.proLaboreTotalPct > 0) setProlaborePct(avg.simpleAverages.proLaboreTotalPct);
            if (avg.simpleAverages.margemLiquidaPct > 0) setReservePct(avg.simpleAverages.margemLiquidaPct);
          }
        }
        const allPayments: FixedAccountPayment[] = [];
        let fetchedOk = false;
        for (const resPay of resFixedPayments) {
          if (resPay.ok) {
            fetchedOk = true;
            const list = await resPay.json();
            if (Array.isArray(list)) allPayments.push(...list);
          }
        }
        if (fetchedOk) {
          setFixedAccountPayments(allPayments);
          setLoadedFixedPayments(true);
        }
      } catch (err) {
        console.error('Erro ao buscar dados de provisões no Caixa Inteligente:', err);
      }
    };
    fetchProvisionsData();
  }, [fixedAccounts]);

  // Sincroniza automaticamente o Saldo na Conta (Banco) usando APENAS a Conta Principal
  const syncSaldoContaPrincipal = async () => {
    try {
      const token = localStorage.getItem('belinha_auth_token');
      const headers: HeadersInit = token ? { 'Authorization': `Bearer ${token}` } : {};
      const res = await fetch('/api/bank-conciliation/saldo', { headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.configured) {
        return;
      }
      if (typeof data.saldoPrincipal === 'number') {
        const val = Math.round(data.saldoPrincipal * 100) / 100;
        setSaldoBanco(val);
        setTempSaldoBanco(val.toFixed(2));
        localStorage.setItem('belafarma_saldo_banco_atual', val.toString());
        if (data.contaPrincipal) {
          setContaPrincipalInfo({
            nome: data.contaPrincipal.nome,
            customLabel: data.contaPrincipal.customLabel,
            numero: data.contaPrincipal.numero,
            atualizadoEm: data.lastBankSyncAt || data.atualizadoEm
          });
        }
      }
    } catch (err: any) {
      console.error('Erro ao sincronizar saldo da Conta Principal:', err);
    }
  };

  useEffect(() => {
    syncSaldoContaPrincipal();
  }, []);

  const toggleConsiderarProvisoes = () => {
    const novoValor = !considerarProvisoes;
    setConsiderarProvisoes(novoValor);
    localStorage.setItem('belafarma_caixa_considerar_provisoes', novoValor.toString());
    addToast(
      novoValor 
        ? '🛡️ Provisões das Caixinhas (Pró-Labore & Reserva) ATIVADAS no cálculo do caixa!' 
        : '⚠️ Provisões das Caixinhas desativadas (visão bruta do banco).',
      novoValor ? 'success' : 'warning'
    );
  };

  // Média diária de vendas e proporção digital
  const { mediaDiariaVendas, percentualDigital } = useMemo(() => {
    if (!cashClosings || cashClosings.length === 0) {
      return { mediaDiariaVendas: 1356.46, percentualDigital: 0.68 };
    }
    const ultimos = cashClosings.slice(-15);
    const totalVendas = ultimos.reduce((acc, c) => acc + (c.totalSales || 0), 0);
    const totalDigital = ultimos.reduce((acc, c) => acc + ((c.pix || 0) + (c.debit || 0) + (c.credit || 0)), 0);
    const media = ultimos.length > 0 ? totalVendas / ultimos.length : 1356.46;
    const percDig = totalVendas > 0 ? (totalDigital / totalVendas) : 0.68;
    return {
      mediaDiariaVendas: media > 0 ? media : 1356.46,
      percentualDigital: (percDig >= 0.4 && percDig <= 0.95) ? percDig : 0.68
    };
  }, [cashClosings]);

  // Entrada diária estimada no banco (Pix + Cartões Débito/Crédito)
  const entradaDigitalDiaria = mediaDiariaVendas * percentualDigital;

  // Provisão de Pró-labore pendente acumulada do mês atual que ainda não foi retirada/paga
  const { provisoesPendentesAcumuladas, provisaoDiariaMedia } = useMemo(() => {
    const provDiaria = (mediaDiariaVendas || 0) * ((prolaborePct || 0) / 100);

    if (!cashClosings || cashClosings.length === 0) {
      return { provisoesPendentesAcumuladas: 0, provisaoDiariaMedia: provDiaria };
    }

    let pendingTotal = 0;
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    const isPaidArray = Array.isArray(paidProvisionsDates);

    cashClosings.forEach(c => {
      if (!c || !c.date) return;
      const rawDateStr = String(c.date);
      const d = new Date(rawDateStr);
      if (isNaN(d.getTime())) return;
      if (d.getFullYear() !== currentYear || d.getMonth() !== currentMonth) return;

      const dateKey = rawDateStr.split('T')[0];
      const cred = Number(c.totalCrediario) || 0;
      const netSales = Math.max(0, (Number(c.totalSales) || 0) - cred);
      if (netSales <= 0) return;

      const valProlabore = netSales * ((prolaborePct || 0) / 100);
      const isProlaborePaid = isPaidArray && (paidProvisionsDates.includes(`prolabore-${dateKey}`) || paidProvisionsDates.includes(`prolabore-${rawDateStr}`));

      if (!isProlaborePaid) pendingTotal += valProlabore;
    });

    return {
      provisoesPendentesAcumuladas: isNaN(pendingTotal) ? 0 : pendingTotal,
      provisaoDiariaMedia: isNaN(provDiaria) ? 0 : provDiaria
    };
  }, [cashClosings, paidProvisionsDates, prolaborePct, mediaDiariaVendas]);

  // ─── Mapeamento de Contas e Boletos ──────────────────────────────
  const contasDetalhadas = useMemo(() => {
    const lista: { id: string; nome: string; vencimento: string; valor: number; tipo: 'boleto' | 'fixa'; pago: boolean }[] = [];

    // Boletos
    boletos.forEach(b => {
      const isPago = b.status === BoletoStatus.PAGO || (b.status as any) === 'Pago';
      lista.push({
        id: b.id,
        nome: b.supplierName || 'Distribuidora',
        vencimento: b.due_date ? b.due_date.split('T')[0] : '',
        valor: b.value || 0,
        tipo: 'boleto',
        pago: isPago
      });
    });

    // Contas Fixas (usa pagamentos mensais reais para respeitar contas já pagas/adiantadas e virada de mês)
    const isProlaboreName = (nome: string) => /pr[oó][\s-]*labore/i.test(nome || '');
    const activeFixedIds = new Set((fixedAccounts || []).filter(f => f && f.isActive).map(f => String(f.id)));

    if (loadedFixedPayments) {
      fixedAccountPayments.forEach(p => {
        if (!p) return;
        // Se o template existir em fixedAccounts e estiver inativo, ignora
        if (fixedAccounts.length > 0 && p.fixedAccountId && !activeFixedIds.has(String(p.fixedAccountId))) {
          return;
        }
        // Evita duplicidade: se a provisão diária de Pró-labore está ativa, não cobra também a conta fixa de Pró-labore
        if (considerarProvisoes && isProlaboreName(p.fixedAccountName)) {
          return;
        }
        const isPago = String(p.status || '').toLowerCase() === 'pago';
        lista.push({
          id: String(p.id),
          nome: p.fixedAccountName || 'Conta Fixa',
          vencimento: p.dueDate ? String(p.dueDate).split('T')[0] : '',
          valor: Number(p.value) || 0,
          tipo: 'fixa',
          pago: isPago
        });
      });
    } else {
      // Fallback enquanto carrega: apenas contas fixas ativas
      const hoje = new Date();
      const fimJanela = new Date(hoje);
      fimJanela.setDate(fimJanela.getDate() + 13);
      const mesAtual = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}`;
      const mesFim = `${fimJanela.getFullYear()}-${String(fimJanela.getMonth() + 1).padStart(2, '0')}`;
      const meses = mesAtual === mesFim ? [mesAtual] : [mesAtual, mesFim];

      fixedAccounts
        .filter(f => f && f.isActive)
        .forEach(f => {
          if (considerarProvisoes && isProlaboreName(f.name)) return;
          const isPago = String((f as any).status || '').toLowerCase() === 'pago';
          const diaVenc = String((f as any).dueDay || '20').padStart(2, '0');
          meses.forEach(anoMes => {
            lista.push({
              id: `${f.id}-${anoMes}`,
              nome: f.name || 'Conta Fixa',
              vencimento: `${anoMes}-${diaVenc}`,
              valor: Number((f as any).amount || f.value) || 0,
              tipo: 'fixa',
              pago: isPago
            });
          });
        });
    }

    return lista;
  }, [boletos, fixedAccounts, fixedAccountPayments, loadedFixedPayments, considerarProvisoes]);

  // ─── Projeção Dia a Dia dos Próximos 14 Dias ──────────────────────
  const projecaoDias = useMemo<DiaFluxo[]>(() => {
    const dias: DiaFluxo[] = [];
    const hoje = new Date();
    let saldoCorrente = saldoBanco;

    for (let i = 0; i < 14; i++) {
      const d = new Date(hoje);
      d.setDate(d.getDate() + i);
      const dataIso = formatLocalIso(d);
      const diaSemanaNum = d.getDay();
      const isFimDeSemana = diaSemanaNum === 0 || diaSemanaNum === 6;

      const nomesDias = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
      const diaSemana = nomesDias[diaSemanaNum];

      // Contas pendentes que vencem neste dia
      const contasDoDia = contasDetalhadas
        .filter(c => c.vencimento === dataIso && !c.pago)
        .map(c => ({
          nome: c.nome,
          valor: c.valor,
          tipo: c.tipo,
          pago: c.pago
        }));

      // Entradas previstas no banco:
      // Fim de semana não compensa dinheiro no banco (vai para segunda/terça)
      let totalEntradasPrevistas = 0;
      if (!isFimDeSemana) {
        // Segunda-feira absorve entradas acumuladas do fim de semana
        if (diaSemanaNum === 1) {
          totalEntradasPrevistas = entradaDigitalDiaria * 1.8;
        } else {
          totalEntradasPrevistas = entradaDigitalDiaria;
        }
      }

      // Provisão diária estimada que precisa ser retida/separada para Pró-Labore
      // (somente em dias úteis com vendas estimadas)
      let provisaoCaixinhasDia = 0;
      if (considerarProvisoes && !isFimDeSemana) {
        const vendasEstimadasDia = totalEntradasPrevistas > 0 
          ? (totalEntradasPrevistas / (percentualDigital || 0.68)) 
          : mediaDiariaVendas;
        provisaoCaixinhasDia = vendasEstimadasDia * (prolaborePct / 100);
      }

      const totalSaidas = contasDoDia.reduce((acc, c) => acc + c.valor, 0) + provisaoCaixinhasDia;

      saldoCorrente = saldoCorrente + totalEntradasPrevistas - totalSaidas;

      let status: 'seguro' | 'alerta' | 'perigo' = 'seguro';
      if (saldoCorrente < 0) {
        status = 'perigo';
      } else if (saldoCorrente < colchaoSeguranca) {
        status = 'alerta';
      }

      dias.push({
        dataStr: dataIso,
        dataObj: d,
        diaSemana,
        isFimDeSemana,
        contasDoDia,
        provisaoCaixinhas: provisaoCaixinhasDia,
        totalSaidas,
        totalEntradasPrevistas,
        saldoProjetado: saldoCorrente,
        status
      });
    }

    return dias;
  }, [saldoBanco, contasDetalhadas, entradaDigitalDiaria, colchaoSeguranca, considerarProvisoes, percentualDigital, mediaDiariaVendas, prolaborePct, reservePct]);

  // ─── Cálculos do Colchão Essencial & Sobra (Baseado no Pior Vale) ──
  // Contas dos próximos N dias (diasCoberturaEssencial)
  const contasProximosDias = useMemo(() => {
    return projecaoDias.slice(0, diasCoberturaEssencial);
  }, [projecaoDias, diasCoberturaEssencial]);

  // 1. Pior vale operacional (somente boletos e contas fixas reais, sem provisão de pró-labore)
  // Garante que em NENHUM dia da janela o saldo caia abaixo do colchão de segurança
  const { saldoOperacionalProtegido, piorValeOperacionalData } = useMemo(() => {
    let saldoOp = saldoBanco;
    let menorSaldoOp = saldoBanco;
    let dataPiorVale: Date | null = null;

    contasProximosDias.forEach(d => {
      const contasReais = d.contasDoDia.reduce((s, c) => s + c.valor, 0);
      saldoOp = saldoOp + d.totalEntradasPrevistas - contasReais;
      if (saldoOp < menorSaldoOp) {
        menorSaldoOp = saldoOp;
        dataPiorVale = d.dataObj;
      }
    });

    const piorDeficitOperacional = Math.max(0, saldoBanco - menorSaldoOp);
    return {
      saldoOperacionalProtegido: Math.round((piorDeficitOperacional + colchaoSeguranca) * 100) / 100,
      piorValeOperacionalData: piorDeficitOperacional > 0 ? dataPiorVale : null
    };
  }, [contasProximosDias, saldoBanco, colchaoSeguranca]);

  // Sobra Operacional da Farmácia (o que sobra após garantir o pior vale de boletos e fixas + colchão)
  const sobraOperacionalBanco = Math.round((saldoBanco - saldoOperacionalProtegido) * 100) / 100;

  // 2. Valor Essencial Recomendado Completo (pior vale incluindo provisões diárias + retenção acumulada se ativa)
  const valorEssencialRecomendado = useMemo(() => {
    let menorSaldoCompleto = saldoBanco;
    contasProximosDias.forEach(d => {
      if (d.saldoProjetado < menorSaldoCompleto) {
        menorSaldoCompleto = d.saldoProjetado;
      }
    });

    const piorDeficitCompleto = Math.max(0, saldoBanco - menorSaldoCompleto);
    const retencaoProvisoesPendentes = considerarProvisoes ? (provisoesPendentesAcumuladas * 0.5) : 0; // Ponderado para não sufocar o giro
    return Math.round((piorDeficitCompleto + colchaoSeguranca + retencaoProvisoesPendentes) * 100) / 100;
  }, [contasProximosDias, saldoBanco, colchaoSeguranca, considerarProvisoes, provisoesPendentesAcumuladas]);

  // 3. Sobra Livre Real (Disponível com total segurança para transferir para Caixinha de Reserva ou Pró-Labore)
  const sobraDisponivel = Math.round((saldoBanco - valorEssencialRecomendado) * 100) / 100;

  // Simulador de Rendimento (100% CDI ~ 11% a 13% a.a. => ~0,92% ao mês líquido)
  const baseRendimentoAtual = Math.max(0, saldoMercadoPagoTotal);
  const baseRendimentoComSobra = baseRendimentoAtual + Math.max(0, sobraDisponivel);

  const rendimentoEstimadoMes = useMemo(() => {
    if (baseRendimentoComSobra <= 0) return 0;
    return baseRendimentoComSobra * 0.0092; // ~0,92% ao mês líquido
  }, [baseRendimentoComSobra]);

  const rendimentoAtualMpMes = useMemo(() => {
    if (baseRendimentoAtual <= 0) return 0;
    return baseRendimentoAtual * 0.0092;
  }, [baseRendimentoAtual]);

  const rendimentoEstimadoAno = useMemo(() => {
    if (baseRendimentoComSobra <= 0) return 0;
    return baseRendimentoComSobra * 0.115; // ~11,5% ao ano
  }, [baseRendimentoComSobra]);

  // ─── Salvar no localStorage ───────────────────────────────────────
  const salvarSaldoBanco = () => {
    const num = parseFloat(tempSaldoBanco.replace(',', '.'));
    if (!isNaN(num)) {
      setSaldoBanco(num);
      localStorage.setItem('belafarma_saldo_banco_atual', num.toString());
      setEditandoSaldoBanco(false);
      addToast('Saldo bancário atualizado com sucesso!', 'success');
      onLog?.('Atualização Saldo Banco', `Novo saldo: R$ ${num.toFixed(2)}`);
    }
  };

  const salvarSaldoCofre = () => {
    const num = parseFloat(tempSaldoCofre.replace(',', '.'));
    if (!isNaN(num)) {
      setSaldoCofre(num);
      localStorage.setItem('belafarma_saldo_cofre_atual', num.toString());
      setEditandoSaldoCofre(false);
      addToast('Saldo do cofre físico atualizado!', 'success');
      onLog?.('Atualização Saldo Cofre', `Novo saldo cofre: R$ ${num.toFixed(2)}`);
    }
  };

  const salvarMercadoPago = () => {
    const conta = parseFloat(tempMpConta.replace(',', '.'));
    const cofrinhos = parseFloat(tempMpCofrinhos.replace(',', '.'));
    const contaVal = !isNaN(conta) && conta >= 0 ? conta : 0;
    const cofrinhosVal = !isNaN(cofrinhos) && cofrinhos >= 0 ? cofrinhos : 0;
    setSaldoMpConta(contaVal);
    setSaldoMpCofrinhos(cofrinhosVal);
    localStorage.setItem('belafarma_saldo_mp_conta', contaVal.toString());
    localStorage.setItem('belafarma_saldo_mp_cofrinhos', cofrinhosVal.toString());
    setEditandoMp(false);
    addToast('Saldo do Mercado Pago (Conta + Cofrinhos) atualizado!', 'success');
    onLog?.(
      'Atualização Mercado Pago',
      `Conta: R$ ${contaVal.toFixed(2)} | Cofrinhos: R$ ${cofrinhosVal.toFixed(2)} | Total: R$ ${(contaVal + cofrinhosVal).toFixed(2)}`
    );
  };

  const salvarTerceiros = () => {
    const num = parseFloat(tempTerceiros.replace(',', '.'));
    const val = !isNaN(num) ? num : 0;
    setValorTerceirosTotal(val);
    localStorage.setItem('belafarma_valor_terceiros_total', val.toString());
    setEditandoTerceiros(false);
    addToast('Valor de terceiros atualizado!', 'success');
  };

  const copiarSobra = () => {
    if (sobraDisponivel > 0) {
      navigator.clipboard.writeText(sobraDisponivel.toFixed(2));
      setCopiedAmount(true);
      addToast(`Valor de R$ ${sobraDisponivel.toFixed(2)} copiado!`, 'info');
      setTimeout(() => setCopiedAmount(false), 2500);
    }
  };

  return (
    <div className="space-y-6">
      {/* ─── BANNER PRINCIPAL: VISÃO ESTRATÉGICA ───────────────────────── */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 border border-indigo-500/30 rounded-2xl p-6 text-white shadow-xl relative overflow-hidden">
        <div className="absolute right-0 top-0 w-96 h-96 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none -mr-20 -mt-20" />
        
        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-2 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-500/20 border border-indigo-400/30 text-indigo-300 text-xs font-bold uppercase tracking-wider">
              <PiggyBank className="w-4 h-4 text-indigo-400" />
              Rotina de Caixa Inteligente & Rendimento Diário
            </div>
            <h2 className="text-2xl font-black tracking-tight text-white">
              Deixe no banco apenas o essencial. Faça a sobra render no CDI.
            </h2>
            <p className="text-sm text-slate-300 leading-relaxed">
              Conta corrente tradicional <strong>rende R$ 0,00</strong> e perde poder de compra todo mês. 
              Esta rotina calcula exatamente o saldo necessário para blindar a farmácia contra o cheque especial 
              e indica quanto você pode transferir para uma conta que rende 100% do CDI (ou amortizar dinheiro de terceiros).
            </p>

            {/* Toggle de Inclusão de Provisões no Cálculo + Resumo Patrimônio Total */}
            <div className="flex flex-wrap items-center gap-3 pt-2">
              <button
                type="button"
                onClick={toggleConsiderarProvisoes}
                className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 border shadow-sm cursor-pointer ${
                  considerarProvisoes 
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40 hover:bg-emerald-500/30' 
                    : 'bg-slate-800 text-slate-400 border-slate-700 hover:text-slate-200'
                }`}
                title="Clique para alternar se o cálculo deve considerar a provisão de Pró-labore"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                <span>Provisão Pró-labore: {considerarProvisoes ? 'CONSIDERADA NO CÁLCULO' : 'IGNORADA'}</span>
              </button>

              <div
                className="px-3 py-1.5 rounded-xl text-xs font-bold bg-sky-500/15 border border-sky-400/30 text-sky-200 flex items-center gap-1.5"
                title="Soma total: Conta Banco + Mercado Pago (Conta + Cofrinhos) + Dinheiro Físico no Cofre"
              >
                <DollarSign className="w-3.5 h-3.5 text-sky-300" />
                <span>
                  Disponível Total: <strong className="font-mono text-white">R$ {patrimonioLiquidoTotal.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                </span>
              </div>
            </div>

            {considerarProvisoes && (
              <div className="text-[11px] text-indigo-200/90 flex flex-wrap items-center gap-3 bg-indigo-950/60 px-3.5 py-2 rounded-xl border border-indigo-500/30">
                <span>🛡️ <strong>Pró-Labore ({prolaborePct.toFixed(1)}%)</strong> retido na projeção: ~R$ {provisaoDiariaMedia.toFixed(2)}/dia</span>
                {provisoesPendentesAcumuladas > 0 && (
                  <span className="text-amber-300 font-bold">• Pendente de separação acumulado: R$ {provisoesPendentesAcumuladas.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                )}
              </div>
            )}
          </div>

          {/* Card Resumo da Sobra em Destaque */}
          <div className="bg-slate-950/80 border border-indigo-500/40 rounded-2xl p-4 flex flex-col items-center justify-center min-w-[260px] text-center shadow-inner">
            <span className="text-[11px] font-bold uppercase tracking-widest text-slate-400">
              {sobraOperacionalBanco >= 0 ? '🛡️ Sobra Operacional (Boletos)' : '⚠️ Aporte para Boletos'}
            </span>
            <div className={`text-3xl font-black font-mono mt-1 ${sobraOperacionalBanco >= 0 ? 'text-emerald-400' : 'text-amber-400'}`}>
              R$ {Math.abs(sobraOperacionalBanco).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <span className="text-[11px] text-slate-400 mt-1">
              {sobraOperacionalBanco >= 0 
                ? 'Garantido para pagar todos os boletos e contas' 
                : 'Necessário para fechar os boletos sem juros'}
            </span>

            <div className="w-full border-t border-slate-800 my-2 pt-2 flex flex-col items-center">
              <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                ✨ Sobra Livre (Caixinhas / Retirada)
              </span>
              <div className={`text-xl font-bold font-mono mt-0.5 ${sobraDisponivel >= 0 ? 'text-indigo-300' : 'text-slate-400'}`}>
                {sobraDisponivel >= 0 
                  ? `R$ ${sobraDisponivel.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` 
                  : 'R$ 0,00'}
              </div>
              <span className="text-[10px] text-slate-500">
                {sobraDisponivel >= 0 ? 'Liberado para transferir/poupar' : 'Priorizando giro e boletos da semana'}
              </span>
            </div>

            {sobraDisponivel > 0 && (
              <button
                type="button"
                onClick={copiarSobra}
                className="mt-2 w-full py-1.5 px-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold transition-all flex items-center justify-center gap-1.5 shadow"
              >
                {copiedAmount ? <Check className="w-3.5 h-3.5 text-emerald-300" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedAmount ? 'Valor Copiado!' : 'Copiar Sobra Livre'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ─── CARDS DE PILARES FINANCEIROS (6 CARDS EM GRADE 3x2) ─────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {/* 1. Saldo na Conta Corrente */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm relative group">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
              <Landmark className="w-4 h-4 text-blue-500" />
              Saldo na Conta (Banco)
            </span>
            <button
              type="button"
              onClick={() => {
                setTempSaldoBanco(saldoBanco.toFixed(2));
                setEditandoSaldoBanco(!editandoSaldoBanco);
              }}
              className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline font-semibold cursor-pointer"
            >
              {editandoSaldoBanco ? 'Fechar' : 'Ajustar'}
            </button>
          </div>

          {editandoSaldoBanco ? (
            <div className="space-y-2 mt-1">
              <input
                type="text"
                inputMode="decimal"
                value={tempSaldoBanco}
                onChange={(e) => setTempSaldoBanco(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-mono font-bold focus:outline-none focus:border-blue-500"
                placeholder="0,00"
              />
              <button
                type="button"
                onClick={salvarSaldoBanco}
                className="w-full py-1.5 rounded-lg bg-blue-600 text-white text-xs font-bold hover:bg-blue-500 transition-colors cursor-pointer"
              >
                Salvar Saldo
              </button>
            </div>
          ) : (
            <>
              <div className="text-2xl font-black font-mono text-slate-900 dark:text-white">
                R$ {saldoBanco.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                {contaPrincipalInfo
                  ? `Sincronizado • ${contaPrincipalInfo.customLabel || contaPrincipalInfo.nome}${contaPrincipalInfo.numero ? ` (${contaPrincipalInfo.numero})` : ''}${contaPrincipalInfo.atualizadoEm ? ` • Banco em ${new Date(contaPrincipalInfo.atualizadoEm).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}` : ''}`
                  : 'Saldo operacional de partida para boletos do dia'}
              </p>
              <p className="text-[10px] text-slate-400 dark:text-slate-500 mt-0.5 flex items-center gap-1 flex-wrap">
                <span>Atualização automática 1x/dia (MeuPluggy).</span>
                <a
                  href="https://meu.pluggy.ai/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 text-blue-600 dark:text-blue-400 hover:underline font-medium"
                >
                  <span>Atualizar antes em meu.pluggy.ai</span>
                  <ExternalLink className="w-2.5 h-2.5" />
                </a>
              </p>
            </>
          )}
        </div>

        {/* 2. Mercado Pago (Conta + Cofrinhos CDI) */}
        <div className="bg-white dark:bg-slate-900 border-2 border-sky-200 dark:border-sky-800/70 rounded-2xl p-4 shadow-sm relative group">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 text-sky-700 dark:text-sky-300">
              <PiggyBank className="w-4 h-4 text-sky-500" />
              Mercado Pago + Cofrinhos
            </span>
            <button
              type="button"
              onClick={() => {
                setTempMpConta(saldoMpConta.toFixed(2));
                setTempMpCofrinhos(saldoMpCofrinhos.toFixed(2));
                setEditandoMp(!editandoMp);
              }}
              className="text-[11px] text-sky-600 dark:text-sky-400 hover:underline font-semibold cursor-pointer"
            >
              {editandoMp ? 'Fechar' : 'Ajustar'}
            </button>
          </div>

          {editandoMp ? (
            <div className="space-y-2 mt-1">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 mb-0.5">
                    Conta MP (Livre)
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={tempMpConta}
                    onChange={(e) => setTempMpConta(e.target.value)}
                    className="w-full px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-mono font-bold focus:outline-none focus:border-sky-500"
                    placeholder="0,00"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 mb-0.5">
                    Cofrinhos (CDI)
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={tempMpCofrinhos}
                    onChange={(e) => setTempMpCofrinhos(e.target.value)}
                    className="w-full px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-mono font-bold focus:outline-none focus:border-sky-500"
                    placeholder="0,00"
                  />
                </div>
              </div>
              <button
                type="button"
                onClick={salvarMercadoPago}
                className="w-full py-1.5 rounded-lg bg-sky-600 text-white text-xs font-bold hover:bg-sky-500 transition-colors cursor-pointer"
              >
                Salvar Mercado Pago
              </button>
            </div>
          ) : (
            <>
              <div className="text-2xl font-black font-mono text-sky-600 dark:text-sky-400">
                R$ {saldoMercadoPagoTotal.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-600 dark:text-slate-300 mt-1 font-medium">
                <span>
                  Conta: <strong className="font-mono">R$ {saldoMpConta.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                </span>
                <span className="text-slate-400">•</span>
                <span className="text-sky-700 dark:text-sky-300">
                  Cofrinhos: <strong className="font-mono">R$ {saldoMpCofrinhos.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                </span>
              </div>
            </>
          )}
        </div>

        {/* 3. Colchão de Segurança Essencial */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-500" />
              Operacional Protegido
            </span>
            <span className="text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 px-2 py-0.5 rounded-full font-bold">
              {diasCoberturaEssencial} dias
            </span>
          </div>
          <div className="text-2xl font-black font-mono text-emerald-600 dark:text-emerald-400">
            R$ {saldoOperacionalProtegido.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
            {piorValeOperacionalData
              ? `Pior vale em ${piorValeOperacionalData.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} + colchão de R$ ${colchaoSeguranca.toLocaleString('pt-BR', { maximumFractionDigits: 0 })}`
              : 'Mínimo intocável no banco para honrar boletos e fixas'}
          </p>
        </div>

        {/* 4. Caixinhas de Provisão (Pró-Labore & Reserva) */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
              <PiggyBank className="w-4 h-4 text-indigo-500" />
              Provisão Pró-labore
            </span>
            <span className="text-[10px] bg-indigo-100 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 px-2 py-0.5 rounded-full font-bold">
              {prolaborePct.toFixed(1)}% das vendas
            </span>
          </div>
          <div className="text-2xl font-black font-mono text-indigo-600 dark:text-indigo-400">
            R$ {provisaoDiariaMedia.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} <span className="text-xs font-normal text-slate-500">/dia</span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
            {provisoesPendentesAcumuladas > 0 
              ? `R$ ${provisoesPendentesAcumuladas.toFixed(0)} pendentes retidos no essencial`
              : 'Provisões do mês em dia'}
          </p>
        </div>

        {/* 5. Dinheiro Físico (Cofre + Gaveta) */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
              <Banknote className="w-4 h-4 text-amber-500" />
              Dinheiro Físico (Cofre)
            </span>
            <button
              type="button"
              onClick={() => {
                setTempSaldoCofre(saldoCofre.toFixed(2));
                setEditandoSaldoCofre(!editandoSaldoCofre);
              }}
              className="text-[11px] text-amber-600 dark:text-amber-400 hover:underline font-semibold cursor-pointer"
            >
              {editandoSaldoCofre ? 'Fechar' : 'Ajustar'}
            </button>
          </div>
          {editandoSaldoCofre ? (
            <div className="space-y-2 mt-1">
              <input
                type="text"
                inputMode="decimal"
                value={tempSaldoCofre}
                onChange={(e) => setTempSaldoCofre(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-mono font-bold focus:outline-none focus:border-amber-500"
                placeholder="0,00"
              />
              <button
                type="button"
                onClick={salvarSaldoCofre}
                className="w-full py-1.5 rounded-lg bg-amber-600 text-white text-xs font-bold hover:bg-amber-500 transition-colors cursor-pointer"
              >
                Salvar Cofre
              </button>
            </div>
          ) : (
            <>
              <div className="text-2xl font-black font-mono text-amber-600 dark:text-amber-400">
                R$ {saldoCofre.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                Disponível para aportes no banco quando faltar
              </p>
            </>
          )}
        </div>

        {/* 6. Entrada Digital Prevista / Dia */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
              <TrendingUp className="w-4 h-4 text-purple-500" />
              Entrada Digital / Dia
            </span>
            <span className="text-[10px] bg-purple-100 dark:bg-purple-950/60 text-purple-600 dark:text-purple-300 px-2 py-0.5 rounded-full font-bold">
              {(percentualDigital * 100).toFixed(0)}% das vendas
            </span>
          </div>
          <div className="text-2xl font-black font-mono text-purple-600 dark:text-purple-400">
            R$ {entradaDigitalDiaria.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
            Pix + Cartões que caem todo dia na conta
          </p>
        </div>
      </div>

      {/* ─── TERMÔMETRO DE GIRO DE CAIXA & CAPITAL DE GIRO ──────────── */}
      <GiroDeCaixaSection
        cashClosings={cashClosings}
        boletos={boletos}
        fixedAccounts={fixedAccounts}
        estoqueParado90d={1164}
        valorParado90d={53193.52}
      />

      {/* ─── SIMULADOR DE RENDIMENTO & CONTA DI ───────────────────────── */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-sm">
        <div className="flex items-center justify-between mb-4 pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Percent className="w-5 h-5 text-indigo-500" />
            <h3 className="text-base font-black text-slate-900 dark:text-white">
              Simulador de Rendimento da Sobra (100% CDI vs Banco Tradicional)
            </h3>
          </div>
          <span className="text-xs text-slate-500 font-semibold">
            Base: Selic ~11.25% a.a. / 100% do CDI com liquidez diária
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/60">
            <span className="text-xs font-bold uppercase text-slate-500 dark:text-slate-400">
              Parado na Conta Corrente
            </span>
            <div className="text-2xl font-black font-mono text-slate-400 mt-1">
              R$ 0,00
            </div>
            <p className="text-[11px] text-rose-500 font-semibold mt-1">
              Perde dinheiro para a inflação todos os meses.
            </p>
          </div>

          <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60">
            <span className="text-xs font-bold uppercase text-emerald-700 dark:text-emerald-400">
              Rendimento em 30 Dias (Mercado Pago + Sobra)
            </span>
            <div className="text-2xl font-black font-mono text-emerald-600 dark:text-emerald-300 mt-1">
              + R$ {rendimentoEstimadoMes.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <p className="text-[11px] text-emerald-700 dark:text-emerald-400 mt-1">
              {saldoMercadoPagoTotal > 0
                ? `Já rendendo ~R$ ${rendimentoAtualMpMes.toFixed(2)}/mês no Mercado Pago (Conta + Cofrinhos).`
                : 'Líquido caindo todo dia no Mercado Pago / Cofrinhos sem travar o dinheiro.'}
            </p>
          </div>

          <div className="p-4 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800/60">
            <span className="text-xs font-bold uppercase text-indigo-700 dark:text-indigo-400">
              Rendimento Anual Projetado
            </span>
            <div className="text-2xl font-black font-mono text-indigo-600 dark:text-indigo-300 mt-1">
              + R$ {rendimentoEstimadoAno.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <p className="text-[11px] text-indigo-700 dark:text-indigo-400 mt-1">
              Cobre despesas de tarifas bancárias e custos fixos menores.
            </p>
          </div>
        </div>
      </div>

      {/* ─── ROTINA DIÁRIA DO GESTOR (PASSO A PASSO GUIADO) ──────────── */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-sm space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-5 h-5 text-emerald-500" />
            <h3 className="text-base font-black text-slate-900 dark:text-white">
              Rotina Diária Matinal (Checklist do Gestor)
            </h3>
          </div>
          <span className="text-xs text-slate-500 font-semibold">
            Execute todos os dias às 08h30 antes de iniciar os pagamentos
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          {/* Passo 1 */}
          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-2 text-xs font-black uppercase text-blue-600 dark:text-blue-400 mb-1">
                <span className="w-5 h-5 rounded-full bg-blue-100 dark:bg-blue-900/60 flex items-center justify-center text-[11px]">1</span>
                Conferir Extrato
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-2 leading-relaxed">
                Abra o app do banco e confira o saldo real. Se houver divergência, clique em <strong>Ajustar Saldo</strong> no card acima.
              </p>
            </div>
            <div className="mt-3 text-[11px] font-bold text-slate-400">
              Tempo: 1 minuto
            </div>
          </div>

          {/* Passo 2 */}
          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-2 text-xs font-black uppercase text-amber-600 dark:text-amber-400 mb-1">
                <span className="w-5 h-5 rounded-full bg-amber-100 dark:bg-amber-900/60 flex items-center justify-center text-[11px]">2</span>
                Cobrir Déficit (Se Houver)
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-2 leading-relaxed">
                Se o card mostrar <strong>Aporte Necessário</strong>, pegue o valor indicado no cofre físico e faça um depósito imediato na conta.
              </p>
            </div>
            <div className="mt-3 text-[11px] font-bold text-amber-500">
              Meta: Saldo ≥ R$ {valorEssencialRecomendado.toFixed(0)}
            </div>
          </div>

          {/* Passo 3 */}
          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-2 text-xs font-black uppercase text-emerald-600 dark:text-emerald-400 mb-1">
                <span className="w-5 h-5 rounded-full bg-emerald-100 dark:bg-emerald-900/60 flex items-center justify-center text-[11px]">3</span>
                Pagar Contas do Dia
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-2 leading-relaxed">
                Pague os boletos listados para hoje na tabela de projeção abaixo. Eles já foram descontados no cálculo do essencial.
              </p>
            </div>
            <div className="mt-3 text-[11px] font-bold text-emerald-500">
              Contas de hoje já provisionadas
            </div>
          </div>

          {/* Passo 4 */}
          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-2 text-xs font-black uppercase text-indigo-600 dark:text-indigo-400 mb-1">
                <span className="w-5 h-5 rounded-full bg-indigo-100 dark:bg-indigo-900/60 flex items-center justify-center text-[11px]">4</span>
                Fazer o Pix da Sobra
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-2 leading-relaxed">
                Se a <strong>Sobra Livre</strong> for maior que R$ 200, faça um Pix para o <strong>Mercado Pago / Cofrinhos</strong> (ou amortize terceiros). Nunca deixe dinheiro à toa.
              </p>
            </div>
            <div className="mt-3 text-[11px] font-bold text-indigo-500">
              Rende todo dia no CDI
            </div>
          </div>
        </div>
      </div>

      {/* ─── FLUXO DE CAIXA DIÁRIO PROJETADO (PRÓXIMOS 14 DIAS) ─────────── */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-sm space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
          <div>
            <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <Calendar className="w-5 h-5 text-blue-500" />
              Projeção Dia a Dia (Próximos 14 Dias)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Simulação de entradas de vendas e saídas de contas com saldo final de cada dia.
            </p>
          </div>

          <div className="flex items-center gap-3 text-xs">
            <span className="flex items-center gap-1.5 text-emerald-600 font-bold">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" /> Saldo Saudável
            </span>
            <span className="flex items-center gap-1.5 text-amber-600 font-bold">
              <span className="w-2.5 h-2.5 rounded-full bg-amber-500" /> Abaixo do Colchão
            </span>
            <span className="flex items-center gap-1.5 text-rose-600 font-bold">
              <span className="w-2.5 h-2.5 rounded-full bg-rose-500" /> Cheque Especial
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] font-black uppercase tracking-wider text-slate-400">
                <th className="py-2.5 px-3 whitespace-nowrap">Data</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Dia</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Contas a Pagar</th>
                <th className="py-2.5 px-3 text-right whitespace-nowrap">Saídas (R$)</th>
                <th className="py-2.5 px-3 text-right whitespace-nowrap">Entradas Previstas (R$)</th>
                <th className="py-2.5 px-3 text-right whitespace-nowrap">Saldo Final Projetado</th>
                <th className="py-2.5 px-3 text-center whitespace-nowrap">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 text-xs">
              {projecaoDias.map((d, idx) => {
                const diaFormatado = d.dataObj.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
                const isHoje = idx === 0;

                return (
                  <tr 
                    key={d.dataStr}
                    className={`hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors ${
                      isHoje ? 'bg-indigo-50/40 dark:bg-indigo-950/20 font-semibold' : ''
                    }`}
                  >
                    <td className="py-2.5 px-3 font-mono">
                      <span className="flex items-center gap-1.5">
                        {isHoje && <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[9px] font-black uppercase">Hoje</span>}
                        {diaFormatado}
                      </span>
                    </td>
                    <td className="py-2.5 px-3">
                      <span className={`${d.isFimDeSemana ? 'text-slate-400 italic' : 'text-slate-700 dark:text-slate-300 font-bold'}`}>
                        {d.diaSemana}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 max-w-[280px]">
                      {d.contasDoDia.length === 0 && (!considerarProvisoes || d.provisaoCaixinhas <= 0) ? (
                        <span className="text-slate-400 text-[11px]">Nenhuma conta vencendo</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {d.contasDoDia.map((c, cIdx) => (
                            <span 
                              key={cIdx}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] text-slate-700 dark:text-slate-300"
                              title={`R$ ${c.valor.toFixed(2)}`}
                            >
                              <span className="font-semibold">{c.nome}</span>
                              <span className="text-slate-500 font-mono">(R$ {c.valor.toFixed(0)})</span>
                            </span>
                          ))}
                          {considerarProvisoes && d.provisaoCaixinhas > 0 && (
                            <span 
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 text-[10px] text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/40"
                              title={`Provisão diária retida para Pró-Labore (${prolaborePct.toFixed(1)}%)`}
                            >
                              <PiggyBank className="w-3 h-3 text-emerald-600" />
                              <span className="font-bold">Pró-labore</span>
                              <span className="font-mono font-bold">(R$ {d.provisaoCaixinhas.toFixed(0)})</span>
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-bold text-rose-500">
                      {d.totalSaidas > 0 ? (
                        <div>
                          <div>- R$ {d.totalSaidas.toFixed(2)}</div>
                          {considerarProvisoes && d.provisaoCaixinhas > 0 && (
                            <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-semibold block" title="Retenção de Pró-labore">
                              (incl. R$ {d.provisaoCaixinhas.toFixed(0)} pró-labore)
                            </span>
                          )}
                        </div>
                      ) : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-500">
                      {d.totalEntradasPrevistas > 0 ? `+ R$ ${d.totalEntradasPrevistas.toFixed(2)}` : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-black text-sm">
                      <span className={
                        d.saldoProjetado < 0 
                          ? 'text-rose-600 dark:text-rose-400' 
                          : d.saldoProjetado < colchaoSeguranca 
                            ? 'text-amber-600 dark:text-amber-400' 
                            : 'text-slate-900 dark:text-white'
                      }>
                        R$ {d.saldoProjetado.toFixed(2)}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      {d.status === 'seguro' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-[10px] font-black">
                          <CheckCircle2 className="w-3 h-3" /> Seguro
                        </span>
                      )}
                      {d.status === 'alerta' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 text-[10px] font-black">
                          <AlertTriangle className="w-3 h-3" /> Atenção
                        </span>
                      )}
                      {d.status === 'perigo' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 text-[10px] font-black animate-pulse">
                          <AlertTriangle className="w-3 h-3" /> Cheque Esp.
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
