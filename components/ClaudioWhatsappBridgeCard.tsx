import React, { useEffect, useState, useCallback } from 'react';
import {
  Bot,
  ShieldCheck,
  Plus,
  Trash2,
  RefreshCw,
  Mic,
  Send,
  Inbox,
  CheckCircle2,
  AlertTriangle
} from 'lucide-react';

interface BridgeConfig {
  enabled: boolean;
  whitelistOnly: boolean;
  whitelist: string[];
  transcribeAudio: boolean;
}

interface BridgeStatus {
  ponteAtiva: boolean;
  modoWhitelist: boolean;
  qtdWhitelist: number;
  whatsappConectado: boolean;
  mensagensPendentes: number;
  totalRecebidas: number;
}

interface BridgeInboxItem {
  id: string;
  remote_jid: string;
  sender_phone: string | null;
  push_name: string | null;
  tipo: string;
  texto: string;
  audio_transcrito: string | null;
  status: string;
  recebido_em: string;
}

interface BridgeOutboxItem {
  id: string;
  to_jid: string;
  to_phone: string | null;
  texto: string;
  image_url: string | null;
  status: string;
  fallback_texto: number;
  enviado_em: string;
}

export const ClaudioWhatsappBridgeCard: React.FC = () => {
  const [config, setConfig] = useState<BridgeConfig>({
    enabled: true,
    whitelistOnly: true,
    whitelist: [],
    transcribeAudio: true
  });
  const [status, setStatus] = useState<BridgeStatus | null>(null);
  const [inbox, setInbox] = useState<BridgeInboxItem[]>([]);
  const [outbox, setOutbox] = useState<BridgeOutboxItem[]>([]);
  const [newNumber, setNewNumber] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [cfgRes, msgRes] = await Promise.all([
        fetch('/api/whatsapp/secondary/claudio-bridge/config', { cache: 'no-store' }),
        fetch('/api/whatsapp/secondary/claudio-bridge/messages?limit=15', { cache: 'no-store' })
      ]);
      if (cfgRes.ok) {
        const cfgJson = await cfgRes.json();
        if (cfgJson.success) {
          setConfig(cfgJson.config);
          setStatus(cfgJson.status);
        }
      }
      if (msgRes.ok) {
        const msgJson = await msgRes.json();
        if (msgJson.success) {
          setInbox(msgJson.inbox || []);
          setOutbox(msgJson.outbox || []);
        }
      }
    } catch {
      // silencioso
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const persistConfig = async (next: BridgeConfig, successMsg: string) => {
    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/whatsapp/secondary/claudio-bridge/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next)
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setFeedback({ type: 'err', text: json.error || 'Erro ao salvar configuração.' });
        return;
      }
      setConfig(json.config);
      setStatus(json.status);
      setFeedback({ type: 'ok', text: successMsg });
    } catch {
      setFeedback({ type: 'err', text: 'Falha de rede ao salvar configuração.' });
    } finally {
      setSaving(false);
    }
  };

  const handleAddNumber = () => {
    const clean = newNumber.trim();
    const digits = clean.replace(/\D/g, '');
    if (!clean.includes('@lid') && digits.length < 8) {
      setFeedback({ type: 'err', text: 'Informe um número válido com DDD (ex.: 5532988634755).' });
      return;
    }
    const valueToAdd = clean.includes('@lid') ? clean : (digits.startsWith('55') ? digits : `55${digits}`);
    if (config.whitelist.includes(valueToAdd)) {
      setFeedback({ type: 'err', text: 'Esse número já está na whitelist.' });
      return;
    }
    setNewNumber('');
    persistConfig({ ...config, whitelist: [...config.whitelist, valueToAdd] }, 'Número adicionado à whitelist de teste!');
  };

  const handleRemoveNumber = (target: string) => {
    persistConfig(
      { ...config, whitelist: config.whitelist.filter(n => n !== target) },
      'Número removido da whitelist.'
    );
  };

  return (
    <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600">
            <Bot className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-black text-slate-900 text-base uppercase tracking-tight">
              Ponte Claudio (WhatsApp Secundário 24/7 ↔ Caju)
            </h3>
            <p className="text-xs text-slate-500">
              A Belinha mantém o WhatsApp conectado e entrega/recebe mensagens do Caju com trava de whitelist e transcrição de áudio.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase border ${
              status?.whatsappConectado
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-amber-50 text-amber-700 border-amber-200'
            }`}
          >
            {status?.whatsappConectado ? 'WA Secundário Online' : 'WA Secundário Offline'}
          </span>
          <button
            type="button"
            onClick={loadAll}
            disabled={loading}
            title="Atualizar status e fila"
            className="p-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-2 border ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          {feedback.type === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Toggles principais */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <label className="flex items-center justify-between p-3 rounded-2xl border border-slate-200 bg-slate-50 cursor-pointer">
          <div>
            <div className="text-xs font-black text-slate-900">Ponte Ativa</div>
            <div className="text-[11px] text-slate-500">Captura e envia mensagens para o Caju</div>
          </div>
          <input
            type="checkbox"
            disabled={saving}
            checked={config.enabled}
            onChange={e => persistConfig({ ...config, enabled: e.target.checked }, e.target.checked ? 'Ponte ativada!' : 'Ponte pausada.')}
            className="w-4 h-4 accent-indigo-600"
          />
        </label>

        <label className="flex items-center justify-between p-3 rounded-2xl border border-emerald-200 bg-emerald-50/50 cursor-pointer">
          <div>
            <div className="text-xs font-black text-emerald-950 flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              <span>Trava Whitelist (Piloto)</span>
            </div>
            <div className="text-[11px] text-emerald-800">Só responde números autorizados abaixo</div>
          </div>
          <input
            type="checkbox"
            disabled={saving}
            checked={config.whitelistOnly}
            onChange={e =>
              persistConfig(
                { ...config, whitelistOnly: e.target.checked },
                e.target.checked ? 'Trava de whitelist ATIVADA (modo piloto seguro).' : 'ATENÇÃO: whitelist desativada!'
              )
            }
            className="w-4 h-4 accent-emerald-600"
          />
        </label>

        <label className="flex items-center justify-between p-3 rounded-2xl border border-slate-200 bg-slate-50 cursor-pointer">
          <div>
            <div className="text-xs font-black text-slate-900 flex items-center gap-1">
              <Mic className="w-3.5 h-3.5 text-indigo-600" />
              <span>Transcrever Áudios</span>
            </div>
            <div className="text-[11px] text-slate-500">Converte voz do cliente em texto</div>
          </div>
          <input
            type="checkbox"
            disabled={saving}
            checked={config.transcribeAudio}
            onChange={e =>
              persistConfig(
                { ...config, transcribeAudio: e.target.checked },
                e.target.checked ? 'Transcrição automática de áudio ativada.' : 'Transcrição de áudio desativada.'
              )
            }
            className="w-4 h-4 accent-indigo-600"
          />
        </label>
      </div>

      {/* Gerenciamento de Whitelist */}
      <div className="space-y-2.5 pt-2 border-t border-slate-100">
        <div className="text-xs font-black text-slate-800 uppercase tracking-wide">
          Números Autorizados para Teste (Whitelist)
        </div>
        <div className="flex gap-2">
          <input
            type="text"
            value={newNumber}
            onChange={e => setNewNumber(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddNumber();
              }
            }}
            placeholder="Ex: 5532988634755 (DDD + número)"
            className="flex-1 px-3 py-2 rounded-xl border border-slate-300 text-xs font-mono text-slate-900 focus:outline-none focus:border-indigo-500"
          />
          <button
            type="button"
            disabled={saving}
            onClick={handleAddNumber}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Adicionar</span>
          </button>
        </div>

        {config.whitelist.length === 0 ? (
          <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 font-medium">
            Nenhum número cadastrado na whitelist ainda — com a trava ligada, o Claudio não recebe nem envia nenhuma mensagem até você adicionar seu número de teste.
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {config.whitelist.map(num => (
              <span
                key={num}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-xs font-mono font-bold text-slate-800"
              >
                <span>{num}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveNumber(num)}
                  title="Remover da whitelist"
                  className="text-rose-500 hover:text-rose-700 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Diagnóstico Ao Vivo: Inbox & Outbox */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-3 border-t border-slate-100">
        <div className="border border-slate-200 rounded-2xl overflow-hidden">
          <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-black text-slate-700">
            <span className="flex items-center gap-1.5">
              <Inbox className="w-3.5 h-3.5 text-indigo-600" />
              Recebidas (Inbox → Caju)
            </span>
            <span className="text-[10px] font-mono text-slate-500">
              {status?.mensagensPendentes || 0} pendente(s)
            </span>
          </div>
          <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 text-[11px]">
            {inbox.length === 0 ? (
              <div className="p-4 text-center text-slate-400">Nenhuma mensagem recebida pela ponte ainda.</div>
            ) : (
              inbox.map(m => (
                <div key={m.id} className="p-2.5 space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-800 truncate">
                      {m.push_name || m.sender_phone || m.remote_jid}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[9px] font-black uppercase ${
                        m.status === 'novo' ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'
                      }`}
                    >
                      {m.status}
                    </span>
                  </div>
                  <div className="text-slate-600 break-words">{m.texto}</div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="border border-slate-200 rounded-2xl overflow-hidden">
          <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-black text-slate-700">
            <span className="flex items-center gap-1.5">
              <Send className="w-3.5 h-3.5 text-emerald-600" />
              Enviadas (Caju → WhatsApp)
            </span>
            <span className="text-[10px] font-mono text-slate-500">{outbox.length} recente(s)</span>
          </div>
          <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 text-[11px]">
            {outbox.length === 0 ? (
              <div className="p-4 text-center text-slate-400">Nenhuma resposta enviada pelo Caju ainda.</div>
            ) : (
              outbox.map(o => (
                <div key={o.id} className="p-2.5 space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-bold text-slate-800 truncate">{o.to_phone || o.to_jid}</span>
                    <span className="px-1.5 py-0.5 rounded text-[9px] font-black uppercase bg-emerald-100 text-emerald-800">
                      {o.status}
                    </span>
                  </div>
                  <div className="text-slate-600 break-words">{o.texto}</div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
