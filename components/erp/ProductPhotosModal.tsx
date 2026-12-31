import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Camera,
  X,
  Search,
  Loader2,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  ImageOff,
  RefreshCw,
  Upload
} from 'lucide-react';
import { useToast } from '../ToastContext';

interface PhotoAuditItem {
  ean: string | null;
  produtoId: string | null;
  nome: string;
  categoria: string;
  estoque: number;
  precoVenda: number;
  vendas90d: number;
  statusFoto: 'sem_foto' | 'generica' | 'propria' | 'napp_unica';
  imagemUrl: string | null;
  imagemGenerica: boolean;
  imagemOrigem: 'loja' | 'napp' | null;
  temFotoPropria: boolean;
}

interface ProductPhotosModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialQuery?: string;
}

async function compressImageToJpegBase64(file: File, maxDim = 1024, quality = 0.85): Promise<{ base64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Não foi possível ler o arquivo de imagem.'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => reject(new Error('Arquivo inválido ou corrompido.'));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height, 1));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve({ base64: dataUrl, mimeType: file.type || 'image/jpeg' });
          return;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        const compressed = canvas.toDataURL('image/jpeg', quality);
        resolve({ base64: compressed, mimeType: 'image/jpeg' });
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

export const ProductPhotosModal: React.FC<ProductPhotosModalProps> = ({
  isOpen,
  onClose,
  initialQuery = ''
}) => {
  const { addToast } = useToast();
  const [query, setQuery] = useState(initialQuery);
  const [categoria, setCategoria] = useState<'TODOS' | 'PERFUMARIA' | 'MEDICAMENTOS'>('TODOS');
  const [filtro, setFiltro] = useState<'pendentes' | 'sem_foto' | 'generica' | 'propria' | 'todos'>('pendentes');
  const [items, setItems] = useState<PhotoAuditItem[]>([]);
  const [resumo, setResumo] = useState({ semFoto: 0, generica: 0, propria: 0 });
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [uploadingEan, setUploadingEan] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<PhotoAuditItem | null>(null);
  const [isRemoving, setIsRemoving] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingItemRef = useRef<PhotoAuditItem | null>(null);

  useEffect(() => {
    if (isOpen) {
      setQuery(initialQuery || '');
      if (initialQuery) setFiltro('todos');
      else setFiltro('pendentes');
    }
  }, [isOpen, initialQuery]);

  const fetchItems = useCallback(async () => {
    if (!isOpen) return;
    setIsLoading(true);
    try {
      const params = new URLSearchParams({
        q: query.trim(),
        categoria,
        filtro,
        apenasEmEstoque: 'true',
        incluirGenericas: 'true',
        limit: '80'
      });
      const res = await fetch(`/api/erp/products/photos/missing?${params.toString()}`);
      if (!res.ok) throw new Error('Falha ao carregar lista de fotos.');
      const data = await res.json();
      setItems(Array.isArray(data.itens) ? data.itens : []);
      setResumo(data.resumo || { semFoto: 0, generica: 0, propria: 0 });
      setTotal(Number(data.total || 0));
    } catch (err: any) {
      addToast(err.message || 'Erro ao buscar produtos sem foto.', 'error');
    } finally {
      setIsLoading(false);
    }
  }, [isOpen, query, categoria, filtro, addToast]);

  useEffect(() => {
    if (!isOpen) return;
    const t = setTimeout(fetchItems, 200);
    return () => clearTimeout(t);
  }, [isOpen, fetchItems]);

  const handleOpenCamera = (item: PhotoAuditItem) => {
    if (!item.ean) {
      addToast('Este produto está sem EAN cadastrado; cadastre o código de barras antes de anexar foto.', 'warning');
      return;
    }
    pendingItemRef.current = item;
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const target = pendingItemRef.current;
    if (!file || !target || !target.ean) return;

    if (!file.type.startsWith('image/')) {
      addToast('Selecione apenas arquivos de imagem (JPEG, PNG ou WEBP).', 'error');
      return;
    }

    setUploadingEan(target.ean);
    try {
      const { base64, mimeType } = await compressImageToJpegBase64(file, 1024, 0.85);
      const res = await fetch('/api/erp/products/photos/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ean: target.ean,
          produtoId: target.produtoId,
          productName: target.nome,
          imageBase64: base64,
          mimeType
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Falha ao salvar foto.');
      }
      addToast(`Foto própria salva para "${target.nome}"!`, 'success');
      fetchItems();
    } catch (err: any) {
      addToast(err.message || 'Erro ao enviar foto.', 'error');
    } finally {
      setUploadingEan(null);
      pendingItemRef.current = null;
    }
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget || !removeTarget.ean || isRemoving) return;
    setIsRemoving(true);
    try {
      const res = await fetch(`/api/erp/products/photos/${encodeURIComponent(removeTarget.ean)}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Falha ao remover foto.');
      }
      addToast(`Foto própria removida de "${removeTarget.nome}".`, 'info');
      setRemoveTarget(null);
      fetchItems();
    } catch (err: any) {
      addToast(err.message || 'Erro ao remover foto.', 'error');
    } finally {
      setIsRemoving(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-2 md:p-4">
      <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-3xl w-full max-w-5xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-4 md:px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 flex items-center justify-center">
              <Camera className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base md:text-lg font-bold text-slate-800 dark:text-white">
                Fotos Próprias dos Produtos (EAN)
              </h2>
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                Prioriza perfumaria, esmaltes e baixo giro. Foto da loja substitui a genérica do NAPP e alimenta WhatsApp/Claudio e canais.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-500"
            title="Fechar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Input escondido para câmera/galeria */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={handleFileChange}
        />

        {/* Filtros e Resumo */}
        <div className="px-4 md:px-6 py-3 bg-slate-50 dark:bg-zinc-800/40 border-b border-slate-200 dark:border-zinc-800 flex flex-col gap-3">
          <div className="flex flex-wrap gap-2 items-center justify-between">
            <div className="flex flex-wrap gap-1.5 text-xs font-bold">
              <span className="px-2.5 py-1 rounded-full bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300">
                Sem foto: {resumo.semFoto}
              </span>
              <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                Foto genérica (NAPP): {resumo.generica}
              </span>
              <span className="px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300">
                Foto própria: {resumo.propria}
              </span>
            </div>
            <button
              type="button"
              onClick={fetchItems}
              className="text-xs font-bold text-slate-600 dark:text-zinc-300 hover:text-slate-900 flex items-center gap-1"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Atualizar
            </button>
          </div>

          <div className="flex flex-col md:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Bipe o EAN ou pesquise (ex: esmalte, impala, gelatina)..."
                className="w-full pl-9 pr-3 py-2 text-sm rounded-xl border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-800 dark:text-white focus:outline-none focus:border-blue-500"
              />
            </div>
            <select
              value={categoria}
              onChange={(e) => setCategoria(e.target.value as any)}
              className="px-3 py-2 text-sm rounded-xl border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-800 dark:text-white font-semibold"
            >
              <option value="TODOS">Todas categorias</option>
              <option value="PERFUMARIA">Perfumaria / Esmaltes</option>
              <option value="MEDICAMENTOS">Medicamentos</option>
            </select>
            <select
              value={filtro}
              onChange={(e) => setFiltro(e.target.value as any)}
              className="px-3 py-2 text-sm rounded-xl border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-800 dark:text-white font-semibold"
            >
              <option value="pendentes">Sem foto + Genéricas</option>
              <option value="sem_foto">Só sem foto</option>
              <option value="generica">Só foto genérica</option>
              <option value="propria">Só foto própria</option>
              <option value="todos">Todos os itens</option>
            </select>
          </div>
        </div>

        {/* Lista */}
        <div className="flex-1 overflow-y-auto p-4 md:px-6">
          {isLoading ? (
            <div className="flex flex-col items-center justify-center py-12 gap-2 text-slate-400">
              <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
              <span className="text-xs font-bold">Carregando produtos...</span>
            </div>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 gap-2 text-slate-400">
              <CheckCircle2 className="w-10 h-10 text-emerald-500" />
              <span className="text-sm font-bold">Nenhum produto encontrado neste filtro.</span>
            </div>
          ) : (
            <div className="overflow-x-auto border border-slate-200 dark:border-zinc-800 rounded-2xl">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50 dark:bg-zinc-800/60 text-slate-600 dark:text-zinc-300 text-xs font-bold uppercase border-b border-slate-200 dark:border-zinc-800">
                    <th className="p-3 whitespace-nowrap">Foto</th>
                    <th className="p-3 whitespace-nowrap">Produto / EAN</th>
                    <th className="p-3 text-center whitespace-nowrap">Status</th>
                    <th className="p-3 text-right whitespace-nowrap">Estoque</th>
                    <th className="p-3 text-right whitespace-nowrap">Preço</th>
                    <th className="p-3 text-center whitespace-nowrap">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                  {items.map((item, idx) => (
                    <tr key={`${item.ean || item.produtoId || idx}`} className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/30">
                      <td className="p-3 w-16">
                        {item.imagemUrl ? (
                          <img
                            src={item.imagemUrl}
                            alt={item.nome}
                            className={`w-12 h-12 rounded-xl object-cover border ${
                              item.temFotoPropria
                                ? 'border-emerald-400'
                                : item.imagemGenerica
                                  ? 'border-amber-400 opacity-80'
                                  : 'border-slate-200 dark:border-zinc-700'
                            }`}
                          />
                        ) : (
                          <div className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-zinc-800 border border-dashed border-slate-300 dark:border-zinc-700 flex items-center justify-center text-slate-400">
                            <ImageOff className="w-5 h-5" />
                          </div>
                        )}
                      </td>
                      <td className="p-3">
                        <div className="font-bold text-slate-800 dark:text-white leading-snug">{item.nome}</div>
                        <div className="text-[11px] font-mono text-slate-400 mt-0.5 flex items-center gap-2 flex-wrap">
                          <span>EAN: {item.ean || '—'}</span>
                          <span>• {item.categoria}</span>
                          <span>• 90d: {item.vendas90d} un</span>
                        </div>
                      </td>
                      <td className="p-3 text-center whitespace-nowrap">
                        {item.statusFoto === 'propria' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300">
                            <CheckCircle2 className="w-3 h-3" /> Própria
                          </span>
                        )}
                        {item.statusFoto === 'generica' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                            <AlertTriangle className="w-3 h-3" /> Genérica
                          </span>
                        )}
                        {item.statusFoto === 'napp_unica' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
                            NAPP
                          </span>
                        )}
                        {item.statusFoto === 'sem_foto' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300">
                            Sem foto
                          </span>
                        )}
                      </td>
                      <td className="p-3 text-right font-bold text-slate-700 dark:text-zinc-200 whitespace-nowrap">
                        {item.estoque}
                      </td>
                      <td className="p-3 text-right font-mono font-bold text-slate-800 dark:text-white whitespace-nowrap">
                        {new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(item.precoVenda || 0)}
                      </td>
                      <td className="p-3 text-center whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleOpenCamera(item)}
                            disabled={uploadingEan === item.ean || !item.ean}
                            className="px-2.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold inline-flex items-center gap-1 disabled:opacity-45"
                            title={item.temFotoPropria ? 'Trocar foto própria' : 'Fotografar / enviar foto'}
                          >
                            {uploadingEan === item.ean ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Upload className="w-3.5 h-3.5" />
                            )}
                            {item.temFotoPropria ? 'Trocar' : 'Foto'}
                          </button>
                          {item.temFotoPropria && (
                            <button
                              type="button"
                              onClick={() => setRemoveTarget(item)}
                              className="p-1.5 rounded-xl bg-rose-100 hover:bg-rose-600 text-rose-700 hover:text-white transition-colors"
                              title="Remover foto própria"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {total > items.length && (
            <p className="text-[11px] text-slate-400 text-center mt-2">
              Exibindo os {items.length} primeiros de {total} produtos encontrados. Use a busca para filtrar.
            </p>
          )}
        </div>

        {/* Modal de confirmação de remoção */}
        {removeTarget && (
          <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[60] flex items-center justify-center p-4">
            <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-md w-full rounded-3xl p-6 shadow-xl flex flex-col gap-4">
              <h3 className="text-base font-bold text-rose-600 flex items-center gap-2">
                <AlertTriangle className="w-5 h-5" /> Remover foto própria
              </h3>
              <p className="text-sm text-slate-600 dark:text-zinc-300">
                Deseja remover a foto própria de <strong>{removeTarget.nome}</strong> (EAN {removeTarget.ean})?
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRemoveTarget(null)}
                  className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 text-sm font-bold"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={handleConfirmRemove}
                  disabled={isRemoving}
                  className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-sm font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isRemoving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  Remover
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
