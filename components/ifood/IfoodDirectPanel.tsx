import React, { useState, useEffect, useCallback } from 'react';
import {
  Settings, RefreshCw, Download, Zap, Search, Check, X,
  AlertTriangle, Clock, Package, Store, ShieldCheck, FlaskConical,
  Save, ListChecks, History
} from 'lucide-react';
import { useToast } from '../ToastContext';

interface IfoodDirectPanelProps {
  onLog?: (action: string, details: string) => void;
}

interface IfoodConfig {
  id: string;
  enabled: boolean;
  dryRun: boolean;
  merchantId: string | null;
  markupIfoodPct: number;
  estoqueMinimoSeguranca: number;
  syncIntervalMin: number;
  updatedAt: string | null;
}

interface Pendente {
  id: string;
  productCode: string | null;
  ean: string;
  ifoodItemId: string | null;
  ifoodSku: string | null;
  ifoodCategoryId: string | null;
  tituloIfood: string | null;
  fotoUrl: string | null;
  status: string;
  createdAt: string | null;
  updatedAt: string | null;
}

interface SyncLog {
  id: number;
  startedAt: string | null;
  finishedAt: string | null;
  dryRun: boolean;
  triggerSource: string | null;
  itemsChecked: number;
  itemsUpdated: number;
  itemsPaused: number;
  itemsBlocked: number;
  errorsCount: number;
  summary: unknown;
}

interface UltimoResultado {
  titulo: string;
  linhas: string[];
}

const formatDataHora = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const formatData = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('pt-BR');
};

async function lerJson(res: Response): Promise<any> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `Erro HTTP ${res.status}`);
  return data;
}

function Toggle({ checked, onChange, label, disabled }: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative w-11 h-6 rounded-full transition-colors flex-shrink-0 cursor-pointer disabled:opacity-50 ${checked ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-600'}`}
    >
      <span className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-all ${checked ? 'left-[22px]' : 'left-0.5'}`} />
    </button>
  );
}

export const IfoodDirectPanel: React.FC<IfoodDirectPanelProps> = ({ onLog }) => {
  const { addToast } = useToast();

  const [config, setConfig] = useState<IfoodConfig | null>(null);
  const [configAusente, setConfigAusente] = useState(false);
  const [carregandoConfig, setCarregandoConfig] = useState(true);
  const [salvandoConfig, setSalvandoConfig] = useState(false);

  const [formEnabled, setFormEnabled] = useState(false);
  const [formDryRun, setFormDryRun] = useState(true);
  const [formMerchantId, setFormMerchantId] = useState('');
  const [formMarkup, setFormMarkup] = useState('0');
  const [formEstoqueMin, setFormEstoqueMin] = useState('1');
  const [formSyncInterval, setFormSyncInterval] = useState('5');

  const [pendentes, setPendentes] = useState<Pendente[]>([]);
  const [estoques, setEstoques] = useState<Record<string, number | null>>({});
  const [carregandoPendentes, setCarregandoPendentes] = useState(true);

  const [logs, setLogs] = useState<SyncLog[]>([]);
  const [carregandoLogs, setCarregandoLogs] = useState(true);

  const [importando, setImportando] = useState(false);
  const [sincronizando, setSincronizando] = useState(false);
  const [descobrindo, setDescobrindo] = useState(false);
  const [atualizando, setAtualizando] = useState(false);
  const [ultimoResultado, setUltimoResultado] = useState<UltimoResultado | null>(null);

  const [aprovandoId, setAprovandoId] = useState<string | null>(null);
  const [rejeitandoId, setRejeitandoId] = useState<string | null>(null);
  const [modalRejeicao, setModalRejeicao] = useState<Pendente | null>(null);
  const [motivoRejeicao, setMotivoRejeicao] = useState('');

  const aplicarConfigNoForm = (c: IfoodConfig) => {
    setFormEnabled(c.enabled);
    setFormDryRun(c.dryRun);
    setFormMerchantId(c.merchantId || '');
    setFormMarkup(String(c.markupIfoodPct ?? 0));
    setFormEstoqueMin(String(c.estoqueMinimoSeguranca ?? 1));
    setFormSyncInterval(String(c.syncIntervalMin ?? 5));
  };

  const carregarConfig = useCallback(async () => {
    setCarregandoConfig(true);
    try {
      const res = await fetch('/api/ifood-direct/config');
      if (res.status === 404) {
        setConfig(null);
        setConfigAusente(true);
        return;
      }
      const data = await lerJson(res);
      const c = data.data as IfoodConfig;
      setConfig(c);
      setConfigAusente(false);
      aplicarConfigNoForm(c);
    } catch (err: any) {
      addToast(err.message || 'Erro ao carregar a configuração do iFood Direto.', 'error');
    } finally {
      setCarregandoConfig(false);
    }
  }, [addToast]);

  const carregarEstoques = useCallback(async (itens: Pendente[]) => {
    if (itens.length === 0) {
      setEstoques({});
      return;
    }
    const resultados = await Promise.allSettled(
      itens.map(async (item) => {
        const res = await fetch(`/api/belaped/pesquisa-produto?q=${encodeURIComponent(item.ean)}`);
        const data = await res.json().catch(() => ({}));
        const saldo = data?.produto?.saldo;
        return [item.ean, typeof saldo === 'number' ? saldo : null] as const;
      })
    );
    const mapa: Record<string, number | null> = {};
    for (const r of resultados) {
      if (r.status === 'fulfilled') mapa[r.value[0]] = r.value[1];
    }
    setEstoques(mapa);
  }, []);

  const carregarPendentes = useCallback(async () => {
    setCarregandoPendentes(true);
    try {
      const data = await lerJson(await fetch('/api/ifood-direct/catalog/pendentes?limit=50'));
      const lista = Array.isArray(data.data) ? (data.data as Pendente[]) : [];
      setPendentes(lista);
      await carregarEstoques(lista);
    } catch (err: any) {
      addToast(err.message || 'Erro ao carregar a fila de revisão.', 'error');
    } finally {
      setCarregandoPendentes(false);
    }
  }, [addToast, carregarEstoques]);

  const carregarLogs = useCallback(async () => {
    setCarregandoLogs(true);
    try {
      const data = await lerJson(await fetch('/api/ifood-direct/logs?limit=20'));
      setLogs(Array.isArray(data.data) ? (data.data as SyncLog[]) : []);
    } catch (err: any) {
      addToast(err.message || 'Erro ao carregar o histórico de sincronizações.', 'error');
    } finally {
      setCarregandoLogs(false);
    }
  }, [addToast]);

  useEffect(() => {
    carregarConfig();
    carregarPendentes();
    carregarLogs();
  }, [carregarConfig, carregarPendentes, carregarLogs]);

  const atualizarTudo = async () => {
    setAtualizando(true);
    try {
      await Promise.all([carregarConfig(), carregarPendentes(), carregarLogs()]);
    } finally {
      setAtualizando(false);
    }
  };

  const handleSalvarConfig = async () => {
    const markup = Number(formMarkup.replace(',', '.'));
    const estoqueMin = Number.parseInt(formEstoqueMin, 10);
    const syncInterval = Number.parseInt(formSyncInterval, 10);
    if (!Number.isFinite(markup) || markup < 0) {
      addToast('Markup iFood deve ser um número maior ou igual a 0.', 'warning');
      return;
    }
    if (!Number.isInteger(estoqueMin) || estoqueMin < 0) {
      addToast('Estoque mínimo deve ser um número inteiro maior ou igual a 0.', 'warning');
      return;
    }
    if (!Number.isInteger(syncInterval) || syncInterval < 1) {
      addToast('Intervalo de sync deve ser um número inteiro maior ou igual a 1 minuto.', 'warning');
      return;
    }
    setSalvandoConfig(true);
    try {
      const data = await lerJson(await fetch('/api/ifood-direct/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: formEnabled,
          dry_run: formDryRun,
          merchant_id: formMerchantId.trim() === '' ? null : formMerchantId.trim(),
          markup_ifood_pct: markup,
          estoque_minimo_seguranca: estoqueMin,
          sync_interval_min: syncInterval
        })
      }));
      const c = data.data as IfoodConfig;
      setConfig(c);
      setConfigAusente(false);
      aplicarConfigNoForm(c);
      addToast('Configuração do iFood Direto salva com sucesso!', 'success');
      onLog?.('iFood Direto', `Atualizou a configuração (ativo: ${c.enabled ? 'sim' : 'não'}, dry-run: ${c.dryRun ? 'sim' : 'não'}).`);
    } catch (err: any) {
      addToast(err.message || 'Erro ao salvar a configuração.', 'error');
    } finally {
      setSalvandoConfig(false);
    }
  };

  const executarAcaoRapida = async (
    tipo: 'importar' | 'delta' | 'descobrir',
    url: string,
    setOcupado: (v: boolean) => void,
    montarResumo: (d: any) => UltimoResultado,
    logMsg: string
  ) => {
    setOcupado(true);
    try {
      const data = await lerJson(await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: formDryRun })
      }));
      const resumo = montarResumo(data.data);
      setUltimoResultado(resumo);
      addToast(`${resumo.titulo} — ${resumo.linhas[0] || 'concluído.'}`, 'success');
      onLog?.('iFood Direto', logMsg);
      await carregarLogs();
      if (tipo === 'descobrir') await carregarPendentes();
    } catch (err: any) {
      addToast(err.message || 'Erro ao executar a ação.', 'error');
    } finally {
      setOcupado(false);
    }
  };

  const handleImportarCatalogo = () =>
    executarAcaoRapida('importar', '/api/ifood-direct/importar-catalogo', setImportando, (d: any) => ({
      titulo: 'Importação do catálogo',
      linhas: d?.erro
        ? [`Nenhum catálogo encontrado (${d.erro}).`]
        : [
            `${d?.total_ifood ?? 0} item(ns) no iFood em ${d?.catalogos_importados ?? 0} catálogo(s).`,
            `${d?.vinculados_automaticamente ?? 0} vinculado(s) automaticamente, ${d?.sem_match_local ?? 0} sem match local, ${d?.sem_ean_valido ?? 0} sem EAN válido.`,
            d?.dry_run ? 'Modo Simulação: nada foi gravado.' : 'Catálogo gravado localmente.'
          ]
    }), 'Importou o catálogo atual do iFood.');

  const handleSyncDelta = () =>
    executarAcaoRapida('delta', '/api/ifood-direct/sync-delta', setSincronizando, (d: any) => ({
      titulo: 'Delta Sync',
      linhas: d?.erro
        ? [`Falha: ${d.erro} — ${d?.detalhe || ''}`]
        : [
            `${d?.total_avaliados ?? 0} avaliado(s): ${d?.com_mudanca ?? 0} com mudança, ${d?.sem_mudanca ?? 0} sem mudança.`,
            `${d?.enviados ?? 0} enviado(s), ${d?.pausados ?? 0} pausado(s), ${d?.bloqueados ?? 0} bloqueado(s), ${d?.falhas_envio ?? 0} falha(s) de envio.`,
            d?.dry_run ? 'Modo Simulação: nada foi enviado ao iFood.' : 'Alterações enviadas ao iFood.'
          ]
    }), 'Rodou o Delta Sync do iFood Direto.');

  const handleDescobrirNovos = () =>
    executarAcaoRapida('descobrir', '/api/ifood-direct/catalog/descobrir-novos', setDescobrindo, (d: any) => ({
      titulo: 'Descoberta de produtos novos',
      linhas: [
        `${d?.total_locais ?? 0} produto(s) local(is) avaliado(s), ${d?.novos_candidatos ?? 0} novo(s) candidato(s).`,
        `${d?.inseridos ?? 0} inserido(s) na fila de revisão, ${d?.bloqueados_regulatorio ?? 0} bloqueado(s) por regra regulatória, ${d?.sem_estoque ?? 0} sem estoque.`,
        d?.dry_run ? 'Modo Simulação: nada foi gravado.' : 'Candidatos aguardando revisão abaixo.'
      ]
    }), 'Descobriu produtos novos para o iFood Direto.');

  const handleAprovar = async (item: Pendente) => {
    setAprovandoId(item.id);
    try {
      await lerJson(await fetch(`/api/ifood-direct/catalog/${encodeURIComponent(item.id)}/aprovar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      }));
      setPendentes((prev) => prev.filter((p) => p.id !== item.id));
      addToast(`Produto ${item.ean} aprovado para o iFood!`, 'success');
      onLog?.('iFood Direto', `Aprovou produto novo ${item.ean} (${item.tituloIfood || 'sem título'}).`);
    } catch (err: any) {
      addToast(err.message || 'Erro ao aprovar o produto.', 'error');
    } finally {
      setAprovandoId(null);
    }
  };

  const handleConfirmarRejeicao = async () => {
    if (!modalRejeicao) return;
    if (motivoRejeicao.trim() === '') {
      addToast('Informe o motivo da rejeição.', 'warning');
      return;
    }
    setRejeitandoId(modalRejeicao.id);
    try {
      await lerJson(await fetch(`/api/ifood-direct/catalog/${encodeURIComponent(modalRejeicao.id)}/rejeitar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ motivo: motivoRejeicao.trim() })
      }));
      setPendentes((prev) => prev.filter((p) => p.id !== modalRejeicao.id));
      addToast(`Produto ${modalRejeicao.ean} rejeitado.`, 'success');
      onLog?.('iFood Direto', `Rejeitou produto novo ${modalRejeicao.ean} — motivo: ${motivoRejeicao.trim()}.`);
      setModalRejeicao(null);
      setMotivoRejeicao('');
    } catch (err: any) {
      addToast(err.message || 'Erro ao rejeitar o produto.', 'error');
    } finally {
      setRejeitandoId(null);
    }
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      {/* Cabeçalho da aba — logo do iFood junto ao título (pedido do Edevaldo, 10/12/2026) */}
      <div className="flex items-center gap-3">
        <img
          src="/images/logo-ifood.svg"
          alt="iFood"
          title="Integração oficial com o iFood"
          className="h-10 w-auto rounded-xl shadow-sm flex-shrink-0"
        />
        <div className="min-w-0">
          <h2 className="text-xl font-black text-slate-900 dark:text-slate-100 uppercase tracking-tighter">
            Integração Direta &amp; Catálogo
          </h2>
          <p className="text-slate-500 dark:text-slate-400 font-bold text-sm">
            Gerencie a integração direta com a API oficial do iFood — sem terminal
          </p>
        </div>
      </div>

      {/* Aviso de Modo Simulação */}
      {config?.dryRun && (
        <div className="flex items-start gap-3 p-4 rounded-2xl border-2 bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800">
          <FlaskConical className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-black text-amber-700 dark:text-amber-400">Modo Simulação (Dry-Run) ativo</p>
            <p className="text-xs font-bold text-amber-600 dark:text-amber-500 mt-0.5">
              Nenhuma alteração é enviada de verdade ao iFood: importações, sync e descobertas apenas simulam o resultado. Desative o Modo Simulação na configuração para publicar de verdade.
            </p>
          </div>
        </div>
      )}

      <div className="flex items-center justify-end">
        <button
          onClick={atualizarTudo}
          disabled={atualizando}
          className="px-4 py-2.5 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-2xl font-black text-xs hover:border-red-500 hover:text-red-600 transition-all shadow-sm flex items-center gap-2 disabled:opacity-50 cursor-pointer"
          title="Recarregar configuração, fila de revisão e histórico"
        >
          <RefreshCw className={`w-4 h-4 text-red-500 ${atualizando ? 'animate-spin' : ''}`} />
          <span>{atualizando ? 'Atualizando...' : 'Atualizar'}</span>
        </button>
      </div>

      {/* Card de Configuração */}
      <section className="bg-white dark:bg-slate-900 p-6 sm:p-8 rounded-[2rem] border-2 border-slate-100 dark:border-slate-800 shadow-lg space-y-6">
        <h2 className="text-lg font-black text-red-600 uppercase flex items-center gap-2">
          <Settings className="w-5 h-5" /> Configuração da Integração Direta
        </h2>

        {carregandoConfig ? (
          <div className="text-center py-8">
            <RefreshCw className="w-8 h-8 text-slate-300 animate-spin mx-auto mb-3" />
            <p className="text-slate-400 font-bold text-sm">Carregando configuração...</p>
          </div>
        ) : (
          <>
            {configAusente && (
              <div className="flex items-start gap-3 p-4 rounded-2xl border-2 bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800">
                <AlertTriangle className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                <p className="text-xs font-bold text-blue-700 dark:text-blue-400">
                  Nenhuma configuração salva ainda. Preencha os campos abaixo e clique em Salvar para criar a configuração do iFood Direto.
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="flex items-center justify-between gap-3 p-4 bg-slate-50 dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700">
                <div className="flex items-center gap-2">
                  <Store className="w-4 h-4 text-slate-400" />
                  <div>
                    <p className="text-sm font-black text-slate-700 dark:text-slate-200">Integração Ativa</p>
                    <p className="text-[11px] font-bold text-slate-400">Liga/desliga o iFood Direto</p>
                  </div>
                </div>
                <Toggle checked={formEnabled} onChange={setFormEnabled} label="Ativar integração direta" />
              </div>

              <div className="flex items-center justify-between gap-3 p-4 bg-slate-50 dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700">
                <div className="flex items-center gap-2">
                  <FlaskConical className="w-4 h-4 text-amber-500" />
                  <div>
                    <p className="text-sm font-black text-slate-700 dark:text-slate-200">Modo Simulação (Dry-Run)</p>
                    <p className="text-[11px] font-bold text-slate-400">Simula sem enviar nada ao iFood</p>
                  </div>
                </div>
                <Toggle checked={formDryRun} onChange={setFormDryRun} label="Ativar modo simulação" />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="space-y-2">
                <label className="text-xs font-black text-slate-400 uppercase tracking-wider ml-2">Merchant ID</label>
                <input
                  type="text"
                  placeholder="Ex: 11111111-2222-3333-4444-555555555555"
                  value={formMerchantId}
                  onChange={(e) => setFormMerchantId(e.target.value)}
                  className="w-full px-6 py-4 bg-slate-50 dark:bg-slate-800 border-2 border-slate-100 dark:border-slate-700 rounded-2xl font-bold text-sm outline-none focus:border-red-500 transition-all"
                />
              </div>

              <div className="space-y-2">
                <label className="text-xs font-black text-slate-400 uppercase tracking-wider ml-2">Markup iFood (%)</label>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={formMarkup}
                  onChange={(e) => setFormMarkup(e.target.value)}
                  className="w-full px-6 py-4 bg-slate-50 dark:bg-slate-800 border-2 border-slate-100 dark:border-slate-700 rounded-2xl font-bold text-sm outline-none focus:border-red-500 transition-all"
                />
              </div>

              <div className="space-y-2">
                <label className="text-xs font-black text-slate-400 uppercase tracking-wider ml-2">Estoque Mínimo de Segurança</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={formEstoqueMin}
                  onChange={(e) => setFormEstoqueMin(e.target.value)}
                  className="w-full px-6 py-4 bg-slate-50 dark:bg-slate-800 border-2 border-slate-100 dark:border-slate-700 rounded-2xl font-bold text-sm outline-none focus:border-red-500 transition-all"
                />
              </div>

              <div className="space-y-2">
                <label className="text-xs font-black text-slate-400 uppercase tracking-wider ml-2">Intervalo de Sync (min)</label>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={formSyncInterval}
                  onChange={(e) => setFormSyncInterval(e.target.value)}
                  className="w-full px-6 py-4 bg-slate-50 dark:bg-slate-800 border-2 border-slate-100 dark:border-slate-700 rounded-2xl font-bold text-sm outline-none focus:border-red-500 transition-all"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <p className="text-[11px] font-bold text-slate-400">
                {config?.updatedAt ? `Última atualização: ${formatDataHora(config.updatedAt)}` : 'Configuração ainda não salva.'}
                {config && (
                  <span className={`ml-2 px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${config.enabled ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-500'}`}>
                    {config.enabled ? 'Ativa' : 'Inativa'}
                  </span>
                )}
              </p>
              <button
                onClick={handleSalvarConfig}
                disabled={salvandoConfig}
                className="px-8 py-3 bg-gradient-to-r from-red-500 to-red-600 text-white rounded-2xl font-black text-sm hover:from-red-600 hover:to-red-700 transition-all shadow-lg shadow-red-500/25 flex items-center gap-2 disabled:opacity-50 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                {salvandoConfig ? 'Salvando...' : 'Salvar Configuração'}
              </button>
            </div>
          </>
        )}
      </section>

      {/* Ações Rápidas */}
      <section className="bg-white dark:bg-slate-900 p-6 sm:p-8 rounded-[2rem] border-2 border-slate-100 dark:border-slate-800 shadow-lg space-y-4">
        <h2 className="text-lg font-black text-red-600 uppercase flex items-center gap-2">
          <Zap className="w-5 h-5" /> Ações Rápidas
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <button
            onClick={handleImportarCatalogo}
            disabled={importando || sincronizando || descobrindo}
            className="px-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-2xl font-black text-sm hover:border-red-500 hover:text-red-600 transition-all shadow-sm flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer"
            title="Importa o catálogo atual do iFood e concilia por EAN com a base local"
          >
            <Download className={`w-4 h-4 text-red-500 ${importando ? 'animate-bounce' : ''}`} />
            <span>{importando ? 'Importando...' : 'Importar Catálogo Atual'}</span>
          </button>
          <button
            onClick={handleSyncDelta}
            disabled={importando || sincronizando || descobrindo}
            className="px-4 py-3 bg-gradient-to-r from-red-500 to-red-600 text-white rounded-2xl font-black text-sm hover:from-red-600 hover:to-red-700 transition-all shadow-lg shadow-red-500/25 flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer"
            title={`Roda o Delta Sync agora (${formDryRun ? 'modo simulação' : 'modo real'})`}
          >
            <RefreshCw className={`w-4 h-4 ${sincronizando ? 'animate-spin' : ''}`} />
            <span>{sincronizando ? 'Sincronizando...' : 'Rodar Delta Sync Agora'}</span>
          </button>
          <button
            onClick={handleDescobrirNovos}
            disabled={importando || sincronizando || descobrindo}
            className="px-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-2xl font-black text-sm hover:border-red-500 hover:text-red-600 transition-all shadow-sm flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer"
            title="Descobre produtos novos elegíveis no catálogo local e os coloca na fila de revisão"
          >
            <Search className="w-4 h-4 text-red-500" />
            <span>{descobrindo ? 'Descobrindo...' : 'Descobrir Produtos Novos'}</span>
          </button>
        </div>
        {formDryRun && (
          <p className="text-[11px] font-bold text-amber-600 dark:text-amber-500 flex items-center gap-1">
            <ShieldCheck className="w-3.5 h-3.5" />
            As ações acima respeitam o Modo Simulação: com ele ativo, nada é gravado nem enviado ao iFood.
          </p>
        )}
        {ultimoResultado && (
          <div className="bg-slate-50 dark:bg-slate-800 p-4 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-1">
            <p className="text-xs font-black text-slate-600 dark:text-slate-300 uppercase tracking-wider">{ultimoResultado.titulo}</p>
            {ultimoResultado.linhas.map((linha, i) => (
              <p key={i} className="text-xs font-bold text-slate-500 dark:text-slate-400">{linha}</p>
            ))}
          </div>
        )}
      </section>

      {/* Fila de Revisão */}
      <section className="bg-white dark:bg-slate-900 p-6 sm:p-8 rounded-[2rem] border-2 border-slate-100 dark:border-slate-800 shadow-lg space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-black text-red-600 uppercase flex items-center gap-2">
            <ListChecks className="w-5 h-5" /> Fila de Revisão de Novos Produtos
          </h2>
          <span className="px-3 py-1 bg-red-100 dark:bg-red-900/30 text-red-600 rounded-full text-xs font-black">
            {pendentes.length} pendente(s)
          </span>
        </div>
        <p className="text-xs font-bold text-slate-400">
          Produtos descobertos no catálogo local que ainda não estão no iFood. Aprove para liberar a publicação no próximo Delta Sync ou rejeite com motivo — nada é publicado automaticamente.
        </p>

        {carregandoPendentes ? (
          <div className="text-center py-8">
            <RefreshCw className="w-8 h-8 text-slate-300 animate-spin mx-auto mb-3" />
            <p className="text-slate-400 font-bold text-sm">Carregando fila de revisão...</p>
          </div>
        ) : pendentes.length === 0 ? (
          <div className="text-center py-10 bg-slate-50 dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700">
            <Package className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto mb-3" />
            <p className="text-slate-400 font-bold text-sm">Nenhum produto aguardando revisão.</p>
            <p className="text-slate-400 font-bold text-xs mt-1">Use &quot;Descobrir Produtos Novos&quot; para buscar candidatos no catálogo local.</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800 text-left">
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider">EAN</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider">Título</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider text-right">Estoque</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider">Código</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider">Descoberto em</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider text-right">Ações</th>
                </tr>
              </thead>
              <tbody>
                {pendentes.map((item) => {
                  const estoque = estoques[item.ean];
                  return (
                    <tr key={item.id} className="border-t border-slate-100 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td className="whitespace-nowrap px-3 py-2 font-black text-slate-700 dark:text-slate-200 text-xs">{item.ean}</td>
                      <td className="px-3 py-2 font-bold text-slate-600 dark:text-slate-300 text-xs max-w-[280px] truncate" title={item.tituloIfood || ''}>
                        {item.tituloIfood || 'Sem título'}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right font-black text-xs text-slate-700 dark:text-slate-200">
                        {estoque === undefined ? '…' : estoque === null ? '—' : estoque}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-bold text-slate-500 text-xs">{item.productCode || '—'}</td>
                      <td className="whitespace-nowrap px-3 py-2 font-bold text-slate-500 text-xs">{formatData(item.createdAt)}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            onClick={() => handleAprovar(item)}
                            disabled={aprovandoId === item.id || rejeitandoId === item.id}
                            className="p-2 text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 rounded-lg transition-colors disabled:opacity-50 cursor-pointer"
                            title="Aprovar — libera o produto para publicação no próximo Delta Sync"
                          >
                            {aprovandoId === item.id ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                          </button>
                          <button
                            onClick={() => { setModalRejeicao(item); setMotivoRejeicao(''); }}
                            disabled={aprovandoId === item.id || rejeitandoId === item.id}
                            className="p-2 text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30 rounded-lg transition-colors disabled:opacity-50 cursor-pointer"
                            title="Rejeitar — pede o motivo e remove o produto da fila"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Histórico de Sincronizações */}
      <section className="bg-white dark:bg-slate-900 p-6 sm:p-8 rounded-[2rem] border-2 border-slate-100 dark:border-slate-800 shadow-lg space-y-4">
        <h2 className="text-lg font-black text-red-600 uppercase flex items-center gap-2">
          <History className="w-5 h-5" /> Histórico de Sincronizações
        </h2>

        {carregandoLogs ? (
          <div className="text-center py-8">
            <RefreshCw className="w-8 h-8 text-slate-300 animate-spin mx-auto mb-3" />
            <p className="text-slate-400 font-bold text-sm">Carregando histórico...</p>
          </div>
        ) : logs.length === 0 ? (
          <div className="text-center py-10 bg-slate-50 dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700">
            <Clock className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto mb-3" />
            <p className="text-slate-400 font-bold text-sm">Nenhuma sincronização registrada ainda.</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800 text-left">
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider">Data / Hora</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider">Modo</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider text-right">Checados</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider text-right">Atualizados</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider text-right">Pausados</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider text-right">Bloqueados</th>
                  <th className="whitespace-nowrap px-3 py-2 text-[11px] font-black text-slate-400 uppercase tracking-wider text-right">Erros</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((log) => (
                  <tr key={log.id} className="border-t border-slate-100 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td className="whitespace-nowrap px-3 py-2 font-bold text-slate-700 dark:text-slate-200 text-xs">
                      {formatDataHora(log.startedAt)}
                      {log.triggerSource && <span className="block text-[10px] font-bold text-slate-400">{log.triggerSource}</span>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${log.dryRun ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}`}>
                        {log.dryRun ? 'Dry-Run' : 'Real'}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-black text-xs text-slate-700 dark:text-slate-200">{log.itemsChecked ?? 0}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-black text-xs text-slate-700 dark:text-slate-200">{log.itemsUpdated ?? 0}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-black text-xs text-slate-700 dark:text-slate-200">{log.itemsPaused ?? 0}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-black text-xs text-slate-700 dark:text-slate-200">{log.itemsBlocked ?? 0}</td>
                    <td className={`whitespace-nowrap px-3 py-2 text-right font-black text-xs ${(log.errorsCount ?? 0) > 0 ? 'text-red-600' : 'text-slate-700 dark:text-slate-200'}`}>{log.errorsCount ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Modal de Rejeição */}
      {modalRejeicao && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-md animate-in fade-in duration-200">
          <div className="bg-white dark:bg-slate-900 rounded-[2rem] border-2 border-slate-100 dark:border-slate-800 shadow-2xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-base font-black text-slate-800 dark:text-white">Rejeitar produto</h3>
              <button
                onClick={() => setModalRejeicao(null)}
                className="p-2 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                title="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm font-bold text-slate-500 dark:text-slate-400">
              {modalRejeicao.tituloIfood || 'Sem título'}
              <span className="block text-xs text-slate-400 mt-1">EAN: {modalRejeicao.ean}</span>
            </p>
            <div className="space-y-2">
              <label className="text-xs font-black text-slate-400 uppercase tracking-wider ml-2">Motivo da rejeição *</label>
              <textarea
                rows={3}
                value={motivoRejeicao}
                onChange={(e) => setMotivoRejeicao(e.target.value)}
                placeholder="Ex: produto descontinuado, sem estoque, preço inviável..."
                className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800 border-2 border-slate-100 dark:border-slate-700 rounded-2xl font-bold text-sm outline-none focus:border-red-500 transition-all resize-none"
              />
            </div>
            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setModalRejeicao(null)}
                className="px-6 py-3 bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-2xl font-black text-sm hover:bg-slate-300 dark:hover:bg-slate-600 transition-colors cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={handleConfirmarRejeicao}
                disabled={rejeitandoId === modalRejeicao.id}
                className="px-6 py-3 bg-gradient-to-r from-red-500 to-red-600 text-white rounded-2xl font-black text-sm hover:from-red-600 hover:to-red-700 transition-all shadow-lg shadow-red-500/25 disabled:opacity-50 cursor-pointer"
              >
                {rejeitandoId === modalRejeicao.id ? 'Rejeitando...' : 'Confirmar Rejeição'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
