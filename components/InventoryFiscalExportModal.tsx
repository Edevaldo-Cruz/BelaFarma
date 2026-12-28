import React, { useState, useEffect } from 'react';
import {
  FileText, FileSpreadsheet, Printer, X, AlertTriangle, Loader2, CheckCircle2, RefreshCw
} from 'lucide-react';
import { useToast } from './ToastContext';

interface SessaoResumo {
  id: string;
  data_inicio: string;
  data_fim?: string | null;
  status: string;
  modo_teste?: number;
  total_itens: number;
}

interface FiscalResumoResponse {
  success: boolean;
  empresa: {
    cnpj: string;
    razao_social: string;
    nome_fantasia: string;
    inscricao_estadual: string;
    municipio: string;
    uf: string;
  };
  data_referencia: string;
  motivo: string;
  motivo_descricao: string;
  escopo: 'estoque_completo' | 'sessao';
  resumo: {
    total_itens: number;
    total_unidades: number;
    valor_total_custo: number;
    valor_total_venda: number;
    total_excluidos?: number;
    total_unidades_excluidas?: number;
    valor_venda_excluidos?: number;
    enriquecidos_auto?: number;
    alertas: {
      sem_ncm: number;
      ncm_invalido: number;
      sem_custo: number;
      sem_ean: number;
    };
  };
}

interface InventoryFiscalExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultSessaoId?: string | null;
}

const MOTIVOS_SPED = [
  { codigo: '01', label: '01 - No final do período (entrega anual)' },
  { codigo: '02', label: '02 - Mudança de forma de tributação (ICMS)' },
  { codigo: '03', label: '03 - Solicitação de baixa / paralisação' },
  { codigo: '04', label: '04 - Alteração de regime de pagamento' },
  { codigo: '05', label: '05 - Por determinação do fisco' },
  { codigo: '06', label: '06 - Controle ST (restituição/ressarcimento)' }
];

const formatBRL = (val: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val || 0);

const formatQtd = (val: number) =>
  new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 3 }).format(val || 0);

const formatCnpj = (cnpj: string) => {
  const d = String(cnpj || '').replace(/\D/g, '');
  if (d.length !== 14) return cnpj || '—';
  return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
};

const escapeHtml = (str: unknown) =>
  String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export const InventoryFiscalExportModal: React.FC<InventoryFiscalExportModalProps> = ({
  isOpen,
  onClose,
  defaultSessaoId
}) => {
  const anoAtual = new Date().getFullYear();
  const [dataReferencia, setDataReferencia] = useState(`${anoAtual}-12-31`);
  const [motivo, setMotivo] = useState('01');
  const [escopo, setEscopo] = useState<'estoque_completo' | 'sessao'>(
    defaultSessaoId ? 'sessao' : 'estoque_completo'
  );
  const [sessaoId, setSessaoId] = useState<string>(defaultSessaoId || '');
  const [sessoes, setSessoes] = useState<SessaoResumo[]>([]);
  const [resumo, setResumo] = useState<FiscalResumoResponse | null>(null);
  const [isLoadingResumo, setIsLoadingResumo] = useState(false);
  const [isExporting, setIsExporting] = useState<'sped' | 'csv' | 'csv_excluidos' | 'pdf' | null>(null);
  const [somenteValidos, setSomenteValidos] = useState(true);
  const { addToast } = useToast();

  useEffect(() => {
    if (!isOpen) return;
    if (defaultSessaoId) {
      setSessaoId(defaultSessaoId);
    }
    const loadSessoes = async () => {
      try {
        const res = await fetch('/api/inventario/sessoes');
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && Array.isArray(data.sessoes)) {
          setSessoes(data.sessoes);
          if (!defaultSessaoId && !sessaoId && data.sessoes.length > 0) {
            setSessaoId(data.sessoes[0].id);
          }
        }
      } catch {
        // Silencioso; usuário ainda pode exportar o estoque completo.
      }
    };
    loadSessoes();
  }, [isOpen, defaultSessaoId]);

  const carregarResumo = async () => {
    if (escopo === 'sessao' && !sessaoId) {
      setResumo(null);
      return;
    }
    setIsLoadingResumo(true);
    try {
      const params = new URLSearchParams({
        escopo,
        data_referencia: dataReferencia,
        motivo,
        somente_validos: somenteValidos ? '1' : '0'
      });
      if (escopo === 'sessao' && sessaoId) {
        params.set('sessao_id', sessaoId);
      }
      const res = await fetch(`/api/inventario/fiscal/resumo?${params.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        setResumo(data);
      } else {
        setResumo(null);
        addToast(data.error || 'Não foi possível carregar o resumo fiscal.', 'error');
      }
    } catch {
      setResumo(null);
      addToast('Erro de conexão ao consultar resumo fiscal.', 'error');
    } finally {
      setIsLoadingResumo(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    carregarResumo();
  }, [isOpen, escopo, sessaoId, dataReferencia, motivo, somenteValidos]);

  if (!isOpen) return null;

  const buildParams = (formato: 'sped' | 'csv' | 'csv_excluidos' | 'json') => {
    const params = new URLSearchParams({
      formato,
      escopo,
      data_referencia: dataReferencia,
      motivo,
      somente_validos: somenteValidos ? '1' : '0'
    });
    if (escopo === 'sessao' && sessaoId) {
      params.set('sessao_id', sessaoId);
    }
    return params.toString();
  };

  const handleDownload = async (formato: 'sped' | 'csv' | 'csv_excluidos') => {
    if (escopo === 'sessao' && !sessaoId) {
      addToast('Selecione uma sessão de inventário antes de exportar.', 'warning');
      return;
    }
    setIsExporting(formato);
    try {
      const res = await fetch(`/api/inventario/fiscal/exportar?${buildParams(formato)}`);
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        addToast(errData.error || 'Falha ao gerar arquivo fiscal.', 'error');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const sufixo = escopo === 'sessao' ? `${dataReferencia}_${sessaoId}` : `${dataReferencia}_completo`;
      link.href = url;
      link.download = formato === 'sped'
        ? `SPED_BlocoH_Inventario_${sufixo}.txt`
        : formato === 'csv_excluidos'
          ? `Inventario_Itens_Removidos_Para_Correcao_${sufixo}.csv`
          : `Inventario_Fiscal_${sufixo}.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      addToast(
        formato === 'sped'
          ? 'Arquivo SPED Fiscal (Bloco H) gerado com sucesso!'
          : formato === 'csv_excluidos'
            ? 'Lista de itens removidos (para correção) baixada!'
            : 'Planilha fiscal CSV gerada com sucesso!',
        'success'
      );
    } catch {
      addToast('Erro de conexão ao gerar arquivo fiscal.', 'error');
    } finally {
      setIsExporting(null);
    }
  };

  const handlePrintLivro = async () => {
    if (escopo === 'sessao' && !sessaoId) {
      addToast('Selecione uma sessão de inventário antes de imprimir.', 'warning');
      return;
    }
    setIsExporting('pdf');
    try {
      const res = await fetch(`/api/inventario/fiscal/exportar?${buildParams('json')}`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        addToast(data.error || 'Falha ao carregar dados para impressão.', 'error');
        return;
      }

      const janela = window.open('', '_blank', 'width=1100,height=800');
      if (!janela) {
        addToast('Permita pop-ups no navegador para abrir o Livro de Inventário.', 'warning');
        return;
      }

      const dataFmt = String(data.data_referencia || '').split('-').reverse().join('/');
      const emp = data.empresa || {};
      const linhas = (data.itens || []).map((it: any) => `
        <tr>
          <td>${escapeHtml(it.codigo_item)}</td>
          <td>${escapeHtml(it.codigo_barras || '-')}</td>
          <td>${escapeHtml(it.descricao)}</td>
          <td style="text-align:center">${escapeHtml(it.ncm || '-')}</td>
          <td style="text-align:center">${escapeHtml(it.unidade)}</td>
          <td style="text-align:right">${escapeHtml(formatQtd(it.quantidade))}</td>
          <td style="text-align:right">${escapeHtml(formatBRL(it.custo_unitario))}</td>
          <td style="text-align:right">${escapeHtml(formatBRL(it.valor_total_custo))}</td>
        </tr>
      `).join('');

      const html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>Registro de Inventário - ${escapeHtml(dataFmt)}</title>
  <style>
    body { font-family: Arial, sans-serif; color: #111; margin: 20px; font-size: 11px; }
    h1 { font-size: 16px; margin: 0 0 4px 0; text-transform: uppercase; }
    .header { border: 1px solid #333; padding: 10px 12px; margin-bottom: 12px; }
    .header-grid { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 6px; font-size: 11px; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { border: 1px solid #ccc; padding: 4px 6px; }
    th { background: #f2f2f2; text-transform: uppercase; font-size: 10px; white-space: nowrap; }
    tfoot td { font-weight: bold; background: #f9f9f9; }
    .alertas { margin-top: 10px; font-size: 10px; color: #9a3412; }
    .assinaturas { display: flex; justify-content: space-around; margin-top: 48px; page-break-inside: avoid; }
    .assinatura-box { width: 38%; border-top: 1px solid #333; text-align: center; padding-top: 6px; font-size: 11px; }
    @media print { button.no-print { display: none; } body { margin: 8mm; } }
  </style>
</head>
<body>
  <button class="no-print" onclick="window.print()" style="margin-bottom:10px;padding:6px 14px;cursor:pointer;font-weight:bold;">Imprimir / Salvar em PDF</button>
  <div class="header">
    <h1>Livro de Registro de Inventário — Modelo 7</h1>
    <div class="header-grid">
      <span><strong>Razão Social:</strong> ${escapeHtml(emp.razao_social)}</span>
      <span><strong>CNPJ:</strong> ${escapeHtml(formatCnpj(emp.cnpj))}</span>
      <span><strong>IE:</strong> ${escapeHtml(emp.inscricao_estadual || '—')}</span>
      <span><strong>Município/UF:</strong> ${escapeHtml(emp.municipio || '')}/${escapeHtml(emp.uf || '')}</span>
    </div>
    <div class="header-grid">
      <span><strong>Data de Referência:</strong> ${escapeHtml(dataFmt)}</span>
      <span><strong>Motivo (H005):</strong> ${escapeHtml(data.motivo)} - ${escapeHtml(data.motivo_descricao)}</span>
      <span><strong>Itens:</strong> ${escapeHtml(data.resumo.total_itens)}</span>
      <span><strong>Valor Total (Custo):</strong> ${escapeHtml(formatBRL(data.resumo.valor_total_custo))}</span>
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Cód.</th>
        <th>EAN</th>
        <th>Descrição</th>
        <th>NCM</th>
        <th>Unid.</th>
        <th style="text-align:right">Qtd.</th>
        <th style="text-align:right">Custo Unit.</th>
        <th style="text-align:right">Valor Total</th>
      </tr>
    </thead>
    <tbody>${linhas}</tbody>
    <tfoot>
      <tr>
        <td colspan="5">TOTAL GERAL (${escapeHtml(data.resumo.total_itens)} itens)</td>
        <td style="text-align:right">${escapeHtml(formatQtd(data.resumo.total_unidades))}</td>
        <td></td>
        <td style="text-align:right">${escapeHtml(formatBRL(data.resumo.valor_total_custo))}</td>
      </tr>
    </tfoot>
  </table>
  <div class="alertas">
    Alertas cadastrais: ${escapeHtml(data.resumo.alertas.sem_ncm)} sem NCM |
    ${escapeHtml(data.resumo.alertas.ncm_invalido)} com NCM inválido |
    ${escapeHtml(data.resumo.alertas.sem_custo)} sem custo unitário |
    ${escapeHtml(data.resumo.alertas.sem_ean)} sem EAN.
  </div>
  <div class="assinaturas">
    <div class="assinatura-box">
      <strong>Responsável Legal</strong><br/>
      ${escapeHtml(emp.razao_social)}
    </div>
    <div class="assinatura-box">
      <strong>Contador / Responsável Técnico</strong><br/>
      ${escapeHtml(emp.contador_nome || 'Nome / CRC')}
    </div>
  </div>
</body>
</html>`;

      janela.document.open();
      janela.document.write(html);
      janela.document.close();
      addToast('Livro de Registro de Inventário aberto para impressão / PDF.', 'success');
    } catch {
      addToast('Erro ao gerar Livro de Inventário para impressão.', 'error');
    } finally {
      setIsExporting(null);
    }
  };

  const totalAlertas = resumo
    ? resumo.resumo.alertas.sem_ncm + resumo.resumo.alertas.ncm_invalido + resumo.resumo.alertas.sem_custo
    : 0;

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-2xl w-full rounded-3xl p-6 shadow-2xl flex flex-col gap-5 max-h-[92vh] overflow-y-auto">
        <div className="flex justify-between items-start border-b border-slate-100 dark:border-zinc-800 pb-3">
          <div>
            <h3 className="text-lg font-bold text-slate-800 dark:text-white flex items-center gap-2">
              <FileText className="w-5 h-5 text-red-500" />
              Exportar Inventário Fiscal (Receita / SPED)
            </h3>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
              Gera os arquivos para entrega anual à contabilidade / Receita Federal (EFD ICMS/IPI Bloco H, CSV e Livro Modelo 7).
            </p>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 p-1"
            title="Fechar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Filtros / Configuração */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <label className="text-xs font-bold text-slate-600 dark:text-zinc-300">Data de Referência</label>
            <input
              type="date"
              value={dataReferencia}
              onChange={(e) => setDataReferencia(e.target.value)}
              className="px-3 py-2 bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 rounded-xl text-sm font-bold text-slate-800 dark:text-white"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs font-bold text-slate-600 dark:text-zinc-300">Motivo (Registro H005)</label>
            <select
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
              className="px-3 py-2 bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 rounded-xl text-sm font-medium text-slate-800 dark:text-white"
            >
              {MOTIVOS_SPED.map(m => (
                <option key={m.codigo} value={m.codigo}>{m.label}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <label className="text-xs font-bold text-slate-600 dark:text-zinc-300">Base de Dados do Arquivo</label>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setEscopo('estoque_completo')}
              className={`p-3 rounded-xl border text-left transition-all ${
                escopo === 'estoque_completo'
                  ? 'border-red-500 bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-300'
                  : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
              }`}
            >
              <div className="text-xs font-bold">Estoque Completo (Digifarma)</div>
              <div className="text-[11px] opacity-80 mt-0.5">Todos os itens ativos com saldo &gt; 0 (recomendado para Receita)</div>
            </button>
            <button
              type="button"
              onClick={() => setEscopo('sessao')}
              className={`p-3 rounded-xl border text-left transition-all ${
                escopo === 'sessao'
                  ? 'border-red-500 bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-300'
                  : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
              }`}
            >
              <div className="text-xs font-bold">Somente Itens da Sessão</div>
              <div className="text-[11px] opacity-80 mt-0.5">Apenas os produtos bipados na sessão selecionada</div>
            </button>
          </div>

          {escopo === 'sessao' && (
            <select
              value={sessaoId}
              onChange={(e) => setSessaoId(e.target.value)}
              className="mt-1 px-3 py-2 bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 rounded-xl text-sm text-slate-800 dark:text-white"
            >
              {sessoes.length === 0 ? (
                <option value="">Nenhuma sessão encontrada</option>
              ) : (
                sessoes.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.id} — {new Date(s.data_inicio).toLocaleDateString('pt-BR')} ({s.total_itens} itens, {s.status}{s.modo_teste ? ' / teste' : ''})
                  </option>
                ))
              )}
            </select>
          )}
          <label className="flex items-start gap-2.5 p-3 rounded-xl bg-green-50 dark:bg-green-950/25 border border-green-200 dark:border-green-900/40 cursor-pointer text-xs text-green-900 dark:text-green-200">
            <input
              type="checkbox"
              checked={somenteValidos}
              onChange={(e) => setSomenteValidos(e.target.checked)}
              className="mt-0.5 accent-green-600"
            />
            <span>
              <strong>Remover automaticamente produtos com falta de dados</strong> (sem NCM, NCM inválido, sem custo unitário, sem código ou sem descrição) para evitar erro na Receita Federal / PVA do SPED.
            </span>
          </label>
        </div>

        {/* Resumo fiscal ao vivo */}
        <div className="bg-slate-50 dark:bg-zinc-800/50 border border-slate-200 dark:border-zinc-700 rounded-2xl p-4">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-bold uppercase text-slate-500 dark:text-zinc-400">Resumo para Entrega</span>
            <button
              type="button"
              onClick={carregarResumo}
              disabled={isLoadingResumo}
              className="text-xs text-slate-500 hover:text-red-500 flex items-center gap-1 font-bold"
              title="Atualizar resumo"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingResumo ? 'animate-spin' : ''}`} /> Atualizar
            </button>
          </div>

          {isLoadingResumo ? (
            <div className="flex items-center justify-center py-6 gap-2 text-slate-500 text-xs font-bold">
              <Loader2 className="w-4 h-4 animate-spin text-red-500" /> Calculando totais fiscais...
            </div>
          ) : resumo ? (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                <div className="bg-white dark:bg-zinc-900 rounded-xl p-2.5 border border-slate-100 dark:border-zinc-800">
                  <div className="text-[10px] uppercase font-bold text-slate-400">Itens</div>
                  <div className="text-base font-black text-slate-800 dark:text-white">{resumo.resumo.total_itens}</div>
                </div>
                <div className="bg-white dark:bg-zinc-900 rounded-xl p-2.5 border border-slate-100 dark:border-zinc-800">
                  <div className="text-[10px] uppercase font-bold text-slate-400">Unidades</div>
                  <div className="text-base font-black text-slate-800 dark:text-white">{formatQtd(resumo.resumo.total_unidades)}</div>
                </div>
                <div className="bg-white dark:bg-zinc-900 rounded-xl p-2.5 border border-slate-100 dark:border-zinc-800">
                  <div className="text-[10px] uppercase font-bold text-slate-400">Total a Custo</div>
                  <div className="text-sm font-black text-green-600 dark:text-green-400">{formatBRL(resumo.resumo.valor_total_custo)}</div>
                </div>
                <div className="bg-white dark:bg-zinc-900 rounded-xl p-2.5 border border-slate-100 dark:border-zinc-800">
                  <div className="text-[10px] uppercase font-bold text-slate-400">Total a Venda</div>
                  <div className="text-sm font-black text-blue-600 dark:text-blue-400">{formatBRL(resumo.resumo.valor_total_venda)}</div>
                </div>
              </div>

              <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                <strong>Empresa:</strong> {resumo.empresa.razao_social} ({formatCnpj(resumo.empresa.cnpj)}) • IE: {resumo.empresa.inscricao_estadual || '—'}
              </div>

              {(resumo.resumo.enriquecidos_auto || 0) > 0 && (
                <div className="flex items-center gap-2 p-2 rounded-xl bg-blue-50 dark:bg-blue-950/25 border border-blue-200 dark:border-blue-900/40 text-blue-700 dark:text-blue-300 text-xs font-medium">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>
                    <strong>{resumo.resumo.enriquecidos_auto}</strong> item(ns) tiveram NCM ou custo completados automaticamente a partir do cadastro local, histórico de compras ou última NF de entrada.
                  </span>
                </div>
              )}

              {totalAlertas > 0 ? (
                <div className="flex flex-col gap-2 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/40 text-amber-800 dark:text-amber-300 text-xs font-medium">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
                    <span>
                      {somenteValidos ? (
                        <>
                          <strong>{resumo.resumo.total_excluidos || 0}</strong> item(ns) com falta de informação foram <strong>removidos automaticamente</strong> do arquivo final ({resumo.resumo.alertas.sem_ncm} sem NCM, {resumo.resumo.alertas.ncm_invalido} NCM inválido, {resumo.resumo.alertas.sem_custo} sem custo).
                        </>
                      ) : (
                        <>
                          Atenção cadastral antes de enviar ao contador:{' '}
                          <strong>{resumo.resumo.alertas.sem_ncm}</strong> sem NCM,{' '}
                          <strong>{resumo.resumo.alertas.ncm_invalido}</strong> com NCM inválido,{' '}
                          <strong>{resumo.resumo.alertas.sem_custo}</strong> sem custo unitário e{' '}
                          <strong>{resumo.resumo.alertas.sem_ean}</strong> sem EAN.
                        </>
                      )}
                    </span>
                  </div>
                  {somenteValidos && (resumo.resumo.total_excluidos || 0) > 0 && (
                    <button
                      type="button"
                      onClick={() => handleDownload('csv_excluidos')}
                      disabled={isExporting !== null}
                      className="self-start px-3 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-[11px] font-bold transition-all disabled:opacity-50"
                    >
                      {isExporting === 'csv_excluidos' ? 'Gerando...' : `Baixar lista dos ${resumo.resumo.total_excluidos} removidos (.csv)`}
                    </button>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-2 p-2 rounded-xl bg-green-50 dark:bg-green-950/25 border border-green-200 dark:border-green-900/40 text-green-700 dark:text-green-300 text-xs font-bold">
                  <CheckCircle2 className="w-4 h-4" /> Todos os itens têm NCM e custo unitário preenchidos.
                </div>
              )}
            </div>
          ) : (
            <div className="text-xs text-slate-400 text-center py-4">Sem dados para exibir no escopo selecionado.</div>
          )}
        </div>

        {/* Botões de Exportação */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <button
            type="button"
            onClick={() => handleDownload('sped')}
            disabled={isExporting !== null || isLoadingResumo}
            className="flex items-center justify-center gap-2 px-4 py-3 bg-red-500 hover:bg-red-600 text-white rounded-xl font-bold text-xs shadow-sm transition-all disabled:opacity-50"
          >
            {isExporting === 'sped' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
            SPED Bloco H (.txt)
          </button>
          <button
            type="button"
            onClick={() => handleDownload('csv')}
            disabled={isExporting !== null || isLoadingResumo}
            className="flex items-center justify-center gap-2 px-4 py-3 bg-green-600 hover:bg-green-700 text-white rounded-xl font-bold text-xs shadow-sm transition-all disabled:opacity-50"
          >
            {isExporting === 'csv' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />}
            Planilha Contador (.csv)
          </button>
          <button
            type="button"
            onClick={handlePrintLivro}
            disabled={isExporting !== null || isLoadingResumo}
            className="flex items-center justify-center gap-2 px-4 py-3 bg-slate-800 hover:bg-slate-900 dark:bg-zinc-700 dark:hover:bg-zinc-600 text-white rounded-xl font-bold text-xs shadow-sm transition-all disabled:opacity-50"
          >
            {isExporting === 'pdf' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
            Livro Modelo 7 (PDF)
          </button>
        </div>
      </div>
    </div>
  );
};
