import React, { useState, useEffect, useCallback } from 'react';
import { Flame, ArrowRight, X, CheckCircle2 } from 'lucide-react';

interface AlertaPromo {
  id: number;
  portal: string;
  titulo: string;
  total_itens_aprovados: number;
  qtd_faltas: number;
  qtd_oportunidades: number;
  valor_total_sugerido: number;
  economia_estimada: number;
  atinge_minimo: number;
  criado_em: string;
}

interface PromoVigiaAlertBannerProps {
  onAbrirRadar: () => void;
  compacto?: boolean;
}

const getAuthHeaders = (): Record<string, string> => {
  const token = localStorage.getItem('token') || localStorage.getItem('belinha_token') || '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
};

export const PromoVigiaAlertBanner: React.FC<PromoVigiaAlertBannerProps> = ({
  onAbrirRadar,
  compacto = false
}) => {
  const [alertas, setAlertas] = useState<AlertaPromo[]>([]);
  const [ocultoLocal, setOcultoLocal] = useState<boolean>(false);

  const buscarAlertas = useCallback(async () => {
    try {
      const res = await fetch('/api/belaped/promocoes-vigia/alertas-ativos', {
        headers: getAuthHeaders()
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.success && Array.isArray(data.alertas)) {
        setAlertas(data.alertas);
      }
    } catch {
      // Silencioso para não incomodar o PDV em caso de rede instável
    }
  }, []);

  useEffect(() => {
    buscarAlertas();
    const timer = setInterval(buscarAlertas, 180000); // A cada 3 min
    return () => clearInterval(timer);
  }, [buscarAlertas]);

  const handleDispensar = async (id: number, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await fetch(`/api/belaped/promocoes-vigia/${id}/dispensar`, {
        method: 'POST',
        headers: getAuthHeaders()
      });
      setAlertas(prev => prev.filter(a => a.id !== id));
    } catch {
      setOcultoLocal(true);
    }
  };

  if (ocultoLocal || alertas.length === 0) return null;

  const principal = alertas[0];
  const extras = alertas.length - 1;

  return (
    <div
      className={`w-full bg-gradient-to-r from-amber-600 via-orange-600 to-rose-600 text-white shadow-md z-40 shrink-0 ${
        compacto ? 'px-3 py-1.5 text-xs' : 'px-4 py-2 text-xs sm:text-sm'
      }`}
    >
      <div className="max-w-7xl mx-auto flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-black/25 font-bold uppercase tracking-wide text-[10px] shrink-0">
            <Flame className="w-3.5 h-3.5 text-yellow-300 animate-pulse" />
            Vigia de Promoções
          </span>
          <span className="font-semibold truncate">
            {principal.portal}: {principal.titulo}
          </span>
          <span className="hidden md:inline-flex items-center gap-1.5 text-amber-100 whitespace-nowrap">
            • <strong>{principal.total_itens_aprovados}</strong> itens validados
            ({principal.qtd_faltas} faltas / {principal.qtd_oportunidades} oport.)
            • Economia est.: <strong>R$ {Number(principal.economia_estimada || 0).toFixed(2).replace('.', ',')}</strong>
            {principal.atinge_minimo ? (
              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/30 text-emerald-100 text-[10px] font-semibold">
                <CheckCircle2 className="w-3 h-3" /> Bate mínimo
              </span>
            ) : null}
          </span>
          {extras > 0 && (
            <span className="px-1.5 py-0.5 rounded bg-white/20 text-[10px] font-bold shrink-0">
              +{extras} alerta{extras > 1 ? 's' : ''}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onAbrirRadar}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white text-orange-700 hover:bg-amber-50 font-bold text-xs transition-colors cursor-pointer"
          >
            Ver Ofertas
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={(e) => handleDispensar(principal.id, e)}
            title="Dispensar alerta"
            className="p-1 rounded hover:bg-black/20 text-white/90 hover:text-white transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
