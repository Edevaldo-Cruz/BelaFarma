
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Lock, Plus, ArrowUpRight, ArrowDownLeft, Trash2, History, Printer, Search, X } from 'lucide-react';
import { SafeEntry, User } from '../types';
import { buildSafeMonthlyStatement, escapeHtml, filterSafeEntries, SafeEntryTypeFilter } from '../utils/safeStatement';

interface SafeProps {
  user: User;
  onLog: (action: string, details: string) => void;
}

const API_URL = '/api';

export const Safe: React.FC<SafeProps> = ({ user, onLog }) => {
  const [entries, setEntries] = useState<SafeEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<SafeEntryTypeFilter>('Todos');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [formData, setFormData] = useState({ desc: '', val: 0, type: 'Entrada' as 'Entrada' | 'Saída' });
  const [valueInput, setValueInput] = useState('0,00');
  const [toasts, setToasts] = useState<{ id: string, message: string, type: 'success' | 'error' }[]>([]);

  const showToast = (message: string, type: 'success' | 'error') => {
    const id = Math.random().toString(36).substr(2, 9);
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 3000);
  };

  const fetchEntries = useCallback(async () => {
    try {
      const response = await fetch(`${API_URL}/safe-entries`);
      if (!response.ok) throw new Error('Failed to fetch safe entries');
      const data: SafeEntry[] = await response.json();
      setEntries(data);
    } catch (error) {
      console.error(error);
    }
  }, []);

  useEffect(() => {
    fetchEntries();
  }, [fetchEntries]);

  const filteredEntries = useMemo(
    () => filterSafeEntries(entries, searchQuery, typeFilter),
    [entries, searchQuery, typeFilter]
  );

  const totalBalance = entries.reduce((acc, curr) => acc + (curr.type === 'Entrada' ? curr.value : -curr.value), 0);

  const formatMoney = (val: number) =>
    `R$ ${val.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const handlePrintStatement = () => {
    const hasFilter = searchQuery.trim().length > 0 || typeFilter !== 'Todos';
    const targetEntries = hasFilter ? filteredEntries : entries;

    if (targetEntries.length === 0) {
      showToast('Nenhuma movimentação encontrada para imprimir.', 'error');
      return;
    }

    const statement = buildSafeMonthlyStatement(targetEntries);
    const win = window.open('', '_blank', 'width=1024,height=780');
    if (!win) {
      showToast('Permita pop-ups para imprimir o extrato do cofre.', 'error');
      return;
    }

    const formatDateTime = (isoDate: string) => {
      const parsed = new Date(isoDate);
      if (Number.isNaN(parsed.getTime())) return '-';
      return `${parsed.toLocaleDateString('pt-BR')} ${parsed.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
    };

    const periodLabel = statement.startDate && statement.endDate
      ? `${new Date(statement.startDate).toLocaleDateString('pt-BR')} até ${new Date(statement.endDate).toLocaleDateString('pt-BR')}`
      : '-';

    const monthlySummaryRows = statement.months
      .map((month) => {
        const netSign = month.netChange >= 0 ? '+' : '-';
        const netClass = month.netChange >= 0 ? 'pos' : 'neg';
        return `
          <tr>
            <td><strong>${escapeHtml(month.monthLabel)}</strong></td>
            <td class="num">${month.lines.length}</td>
            ${!hasFilter ? `<td class="num">${formatMoney(month.openingBalance)}</td>` : ''}
            <td class="num pos">+ ${formatMoney(month.totalIn)}</td>
            <td class="num neg">- ${formatMoney(month.totalOut)}</td>
            <td class="num ${netClass}">${netSign} ${formatMoney(Math.abs(month.netChange))}</td>
            ${!hasFilter ? `<td class="num"><strong>${formatMoney(month.closingBalance)}</strong></td>` : ''}
          </tr>
        `;
      })
      .join('');

    const monthlyDetailBlocks = statement.months
      .map((month) => {
        const netSign = month.netChange >= 0 ? '+' : '-';
        const netClass = month.netChange >= 0 ? 'pos' : 'neg';
        const rowsHtml = month.lines
          .map(({ entry, runningBalance }) => {
            const isIn = entry.type === 'Entrada';
            return `
              <tr class="entry-row" data-type="${isIn ? 'Entrada' : 'Saída'}" data-value="${Number(entry.value) || 0}">
                <td class="center no-print check-col">
                  <input type="checkbox" class="entry-check" aria-label="Selecionar lançamento" />
                </td>
                <td class="nowrap">${formatDateTime(entry.date)}</td>
                <td>${escapeHtml((entry.description || '').toUpperCase())}</td>
                <td>${escapeHtml((entry.userName || '-').toUpperCase())}</td>
                <td class="center">
                  <span class="badge ${isIn ? 'badge-in' : 'badge-out'}">${isIn ? 'ENTRADA' : 'SAÍDA'}</span>
                </td>
                <td class="num ${isIn ? 'pos' : 'neg'}">${isIn ? '+' : '-'} ${formatMoney(entry.value)}</td>
                ${!hasFilter ? `<td class="num strong">${formatMoney(runningBalance)}</td>` : ''}
              </tr>
            `;
          })
          .join('');

        return `
          <section class="month-block">
            <div class="month-header">
              <span>${escapeHtml(month.monthLabel.toUpperCase())}</span>
              <span class="month-count">${month.lines.length} lançamento(s)</span>
            </div>
            <table>
              <thead>
                <tr>
                  <th class="center no-print check-col">
                    <input type="checkbox" class="month-check" title="Marcar/desmarcar mês" aria-label="Marcar ou desmarcar todos de ${escapeHtml(month.monthLabel)}" />
                  </th>
                  <th>Data / Hora</th>
                  <th>Descrição</th>
                  <th>Responsável</th>
                  <th class="center">Tipo</th>
                  <th class="num">Valor</th>
                  ${!hasFilter ? '<th class="num">Saldo</th>' : ''}
                </tr>
              </thead>
              <tbody>
                ${!hasFilter ? `
                  <tr class="opening-row">
                    <td class="no-print check-col"></td>
                    <td colspan="5">SALDO ANTERIOR</td>
                    <td class="num"><strong>${formatMoney(month.openingBalance)}</strong></td>
                  </tr>
                ` : ''}
                ${rowsHtml}
              </tbody>
            </table>
            <div class="month-totals">
              <div><small>Entradas do Mês</small><strong class="pos">+ ${formatMoney(month.totalIn)}</strong></div>
              <div><small>Saídas do Mês</small><strong class="neg">- ${formatMoney(month.totalOut)}</strong></div>
              <div><small>Resultado do Mês</small><strong class="${netClass}">${netSign} ${formatMoney(Math.abs(month.netChange))}</strong></div>
              ${!hasFilter ? `<div><small>Saldo Final do Mês</small><strong>${formatMoney(month.closingBalance)}</strong></div>` : ''}
            </div>
          </section>
        `;
      })
      .join('');

    win.document.write(`<!DOCTYPE html>
      <html lang="pt-BR">
      <head>
        <meta charset="utf-8" />
        <title>Extrato do Cofre — BelaFarma</title>
        <style>
          @page { size: A4; margin: 12mm; }
          * { box-sizing: border-box; }
          body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; margin: 0; padding: 18px; font-size: 11px; line-height: 1.35; }
          .toolbar { position: sticky; top: 0; z-index: 40; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 14px; margin: -18px -18px 14px; background: rgba(248, 250, 252, 0.96); backdrop-filter: blur(6px); border-bottom: 1px solid #cbd5e1; }
          .toolbar-group { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
          .filter-pills { display: inline-flex; background: #e2e8f0; padding: 3px; border-radius: 7px; gap: 2px; }
          .filter-pill { border: 0; background: transparent; color: #475569; padding: 5px 10px; border-radius: 5px; font-size: 10px; font-weight: 700; cursor: pointer; text-transform: uppercase; }
          .filter-pill.active { background: #0f172a; color: #fff; }
          .selected-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; background: #fff; border: 1px solid #cbd5e1; border-radius: 7px; padding: 5px 10px; font-size: 10px; }
          .selected-summary span { white-space: nowrap; }
          .btn-secondary { background: #fff; color: #0f172a; border: 1px solid #cbd5e1; border-radius: 6px; padding: 7px 12px; font-weight: 700; font-size: 10px; cursor: pointer; text-transform: uppercase; }
          .btn-secondary:hover { background: #f1f5f9; }
          .btn-print { background: #0f172a; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px; font-weight: 700; font-size: 11px; cursor: pointer; text-transform: uppercase; letter-spacing: 0.04em; }
          .check-col { width: 28px; }
          .entry-row { cursor: pointer; }
          .entry-row:hover td { background: #f8fafc; }
          .entry-row.is-selected td { background: #eff6ff; }
          .is-hidden { display: none !important; }
          .header { border-bottom: 2px solid #0f172a; padding-bottom: 10px; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; }
          .header h1 { margin: 0 0 4px; font-size: 18px; letter-spacing: -0.02em; text-transform: uppercase; }
          .meta { font-size: 10px; color: #475569; }
          .filter-tag { display: inline-block; margin-top: 4px; background: #fef3c7; color: #92400e; border: 1px solid #f59e0b; border-radius: 4px; padding: 2px 6px; font-size: 10px; font-weight: 700; }
          .summary-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 16px; }
          .summary-card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 10px; background: #f8fafc; }
          .summary-card small { display: block; font-size: 9px; text-transform: uppercase; color: #64748b; font-weight: 700; margin-bottom: 2px; }
          .summary-card strong { font-size: 14px; }
          h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: #334155; margin: 16px 0 6px; border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; }
          table { width: 100%; border-collapse: collapse; margin-top: 4px; }
          thead { display: table-header-group; }
          tr { break-inside: avoid; }
          th, td { border-bottom: 1px solid #e2e8f0; padding: 5px 6px; text-align: left; vertical-align: middle; }
          th { background: #f1f5f9; font-size: 9px; text-transform: uppercase; color: #475569; white-space: nowrap; }
          .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
          .center { text-align: center; }
          .nowrap { white-space: nowrap; }
          .strong { font-weight: 700; }
          .pos { color: #047857; font-weight: 700; }
          .neg { color: #b91c1c; font-weight: 700; }
          .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 8px; font-weight: 700; }
          .badge-in { background: #d1fae5; color: #065f46; }
          .badge-out { background: #fee2e2; color: #991b1b; }
          .month-block { margin-top: 14px; border: 1px solid #cbd5e1; border-radius: 8px; }
          .month-header { background: #0f172a; color: #fff; padding: 7px 10px; font-weight: 700; font-size: 11px; display: flex; justify-content: space-between; align-items: center; break-after: avoid; border-radius: 7px 7px 0 0; }
          .month-count { font-size: 10px; opacity: 0.8; font-weight: 400; }
          .opening-row td { background: #f8fafc; font-size: 10px; font-weight: 700; color: #475569; }
          .month-totals { display: grid; grid-template-columns: repeat(${hasFilter ? 3 : 4}, 1fr); gap: 8px; padding: 8px 10px; background: #f1f5f9; border-top: 1px solid #cbd5e1; break-inside: avoid; border-radius: 0 0 7px 7px; }
          .month-totals small { display: block; font-size: 9px; text-transform: uppercase; color: #64748b; }
          .month-totals strong { font-size: 12px; font-variant-numeric: tabular-nums; }
          @media print {
            body { padding: 0; }
            .no-print { display: none !important; }
          }
        </style>
      </head>
      <body>
        <div class="toolbar no-print">
          <div class="toolbar-group">
            <div class="filter-pills" role="group" aria-label="Filtrar por tipo">
              <button type="button" class="filter-pill active" data-filter="Todos">Todos</button>
              <button type="button" class="filter-pill" data-filter="Entrada">Entradas</button>
              <button type="button" class="filter-pill" data-filter="Saída">Saídas</button>
            </div>
            <div class="selected-summary" id="selected-summary">
              <span>Marcados: <strong id="sel-count">0</strong></span>
              <span class="pos">Entradas: <strong id="sel-in">R$ 0,00</strong></span>
              <span class="neg">Saídas: <strong id="sel-out">R$ 0,00</strong></span>
              <span>Total: <strong id="sel-net">R$ 0,00</strong></span>
            </div>
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn-secondary" id="btn-clear-selection">Desmarcar todos</button>
            <button type="button" class="btn-print" onclick="window.print()">Imprimir / Salvar PDF</button>
          </div>
        </div>
        <div class="header">
          <div>
            <h1>Extrato do Cofre — Drogaria Bela Farma</h1>
            <div class="meta">Período: ${periodLabel} • Emitido em ${new Date().toLocaleString('pt-BR')}</div>
            ${searchQuery.trim() ? `<div class="filter-tag">Filtro por nome: "${escapeHtml(searchQuery.trim())}"</div>` : ''}
            ${typeFilter !== 'Todos' ? `<div class="filter-tag">Tipo: ${escapeHtml(typeFilter)}</div>` : ''}
          </div>
          <div class="meta" style="text-align:right;">
            Responsável pela emissão:<br /><strong>${escapeHtml(user.name)}</strong>
          </div>
        </div>

        <div class="summary-grid">
          <div class="summary-card">
            <small>${hasFilter ? 'Saldo Líquido (Filtro)' : 'Saldo Atual em Cofre'}</small>
            <strong class="${statement.currentBalance >= 0 ? '' : 'neg'}">${formatMoney(statement.currentBalance)}</strong>
          </div>
          <div class="summary-card">
            <small>Total de Entradas</small>
            <strong class="pos">+ ${formatMoney(statement.totalIn)}</strong>
          </div>
          <div class="summary-card">
            <small>Total de Saídas</small>
            <strong class="neg">- ${formatMoney(statement.totalOut)}</strong>
          </div>
          <div class="summary-card">
            <small>Movimentações</small>
            <strong>${statement.totalCount} (${statement.months.length} ${statement.months.length === 1 ? 'mês' : 'meses'})</strong>
          </div>
        </div>

        <h2>Resumo Consolidado Mês a Mês</h2>
        <table>
          <thead>
            <tr>
              <th>Mês / Ano</th>
              <th class="num">Lançamentos</th>
              ${!hasFilter ? '<th class="num">Saldo Anterior</th>' : ''}
              <th class="num">Entradas</th>
              <th class="num">Saídas</th>
              <th class="num">Resultado do Mês</th>
              ${!hasFilter ? '<th class="num">Saldo Final</th>' : ''}
            </tr>
          </thead>
          <tbody>${monthlySummaryRows}</tbody>
        </table>

        <h2>Extrato Detalhado por Mês</h2>
        ${monthlyDetailBlocks}

        <script>
          (function () {
            const fmt = (v) => 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            const selCount = document.getElementById('sel-count');
            const selIn = document.getElementById('sel-in');
            const selOut = document.getElementById('sel-out');
            const selNet = document.getElementById('sel-net');

            function updateSelectionTotals() {
              let count = 0, sumIn = 0, sumOut = 0;
              document.querySelectorAll('.entry-row').forEach((row) => {
                const cb = row.querySelector('.entry-check');
                const checked = !!(cb && cb.checked);
                row.classList.toggle('is-selected', checked);
                if (checked && !row.classList.contains('is-hidden')) {
                  count++;
                  const val = parseFloat(row.dataset.value || '0') || 0;
                  if (row.dataset.type === 'Entrada') sumIn += val;
                  else sumOut += val;
                }
              });
              const net = sumIn - sumOut;
              selCount.textContent = String(count);
              selIn.textContent = '+ ' + fmt(sumIn);
              selOut.textContent = '- ' + fmt(sumOut);
              selNet.textContent = (net < 0 ? '- ' : '') + fmt(Math.abs(net));
              selNet.className = net > 0 ? 'pos' : net < 0 ? 'neg' : '';

              document.querySelectorAll('.month-block').forEach((block) => {
                const visibleChecks = Array.from(block.querySelectorAll('.entry-row:not(.is-hidden) .entry-check'));
                const monthCb = block.querySelector('.month-check');
                if (monthCb) {
                  monthCb.checked = visibleChecks.length > 0 && visibleChecks.every((c) => c.checked);
                  monthCb.indeterminate = visibleChecks.some((c) => c.checked) && !monthCb.checked;
                }
              });
            }

            document.querySelectorAll('.entry-row').forEach((row) => {
              row.addEventListener('click', (e) => {
                if (e.target && e.target.classList && e.target.classList.contains('entry-check')) return;
                const cb = row.querySelector('.entry-check');
                if (cb) { cb.checked = !cb.checked; updateSelectionTotals(); }
              });
              const cb = row.querySelector('.entry-check');
              if (cb) cb.addEventListener('change', updateSelectionTotals);
            });

            document.querySelectorAll('.month-check').forEach((monthCb) => {
              monthCb.addEventListener('change', () => {
                const block = monthCb.closest('.month-block');
                if (!block) return;
                block.querySelectorAll('.entry-row:not(.is-hidden) .entry-check').forEach((cb) => {
                  cb.checked = monthCb.checked;
                });
                updateSelectionTotals();
              });
            });

            document.getElementById('btn-clear-selection').addEventListener('click', () => {
              document.querySelectorAll('.entry-check, .month-check').forEach((cb) => {
                cb.checked = false;
                cb.indeterminate = false;
              });
              updateSelectionTotals();
            });

            document.querySelectorAll('.filter-pill').forEach((btn) => {
              btn.addEventListener('click', () => {
                const filter = btn.dataset.filter || 'Todos';
                document.querySelectorAll('.filter-pill').forEach((b) => b.classList.toggle('active', b === btn));
                document.querySelectorAll('.month-block').forEach((block) => {
                  let visibleInMonth = 0;
                  block.querySelectorAll('.entry-row').forEach((row) => {
                    const show = filter === 'Todos' || row.dataset.type === filter;
                    row.classList.toggle('is-hidden', !show);
                    if (show) visibleInMonth++;
                  });
                  block.classList.toggle('is-hidden', visibleInMonth === 0);
                  const countEl = block.querySelector('.month-count');
                  if (countEl) countEl.textContent = visibleInMonth + ' lançamento(s)';
                });
                updateSelectionTotals();
              });
            });
          })();
        </script>
      </body>
      </html>`);
    win.document.close();
  };

  const handleValueChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    let value = e.target.value.replace(/\D/g, '');
    if (value === '') {
      setFormData(prev => ({ ...prev, val: 0 }));
      setValueInput('0,00');
      return;
    }
    const numericValue = parseInt(value, 10) / 100;
    setFormData(prev => ({ ...prev, val: numericValue }));
    setValueInput(new Intl.NumberFormat('pt-BR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(numericValue));
  };

  const handleAdd = async () => {
    if (!formData.desc || !formData.val) return;

    if (formData.type === 'Saída' && formData.val > totalBalance) {
      showToast('Saldo insuficiente para esta retirada', 'error');
      return;
    }

    const newEntry: SafeEntry = {
      id: `safe_${Date.now()}`,
      date: new Date().toISOString(),
      description: formData.desc,
      type: formData.type,
      value: formData.val,
      userName: user.name
    };

    setEntries(prevEntries => [newEntry, ...prevEntries]);
    setIsModalOpen(false);
    setFormData({ desc: '', val: 0, type: 'Entrada' });
    setValueInput('0,00');

    try {
      const response = await fetch(`${API_URL}/safe-entries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newEntry),
      });

      if (!response.ok) throw new Error('Failed to save entry');
      onLog(`Movimentação Cofre (${formData.type})`, `Desc: ${formData.desc}, Valor: R$ ${formData.val}`);
      showToast('Movimentação registrada com sucesso!', 'success');
    } catch (error) {
      console.error(error);
      setEntries(prevEntries => prevEntries.filter(entry => entry.id !== newEntry.id));
    }
  };

  const handleDelete = async (id: string) => {
    const originalEntries = [...entries];
    setEntries(prevEntries => prevEntries.filter(entry => entry.id !== id));
    try {
      const response = await fetch(`${API_URL}/safe-entries/${id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('Failed to delete entry');
      onLog('Remoção Cofre', `Entrada com ID ${id} removida.`);
    } catch (error) {
      console.error(error);
      setEntries(originalEntries);
    }
  };

  return (
    <div className="space-y-8 animate-in fade-in duration-500">
      <header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div><h1 className="text-2xl font-black text-slate-900 dark:text-white uppercase tracking-tight">COFRE BELA FARMA</h1><p className="text-slate-500 font-medium italic">Gestão de ativos líquidos.</p></div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handlePrintStatement}
            className="flex items-center gap-2 px-5 py-2.5 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-xl font-black uppercase text-xs tracking-widest hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors shadow-sm"
          >
            <Printer className="w-4 h-4" /> Imprimir Extrato
          </button>
          <button 
            onClick={() => {
              setFormData({ desc: '', val: 0, type: 'Entrada' });
              setValueInput('0,00');
              setIsModalOpen(true);
            }} 
            className="flex items-center gap-2 px-6 py-2.5 bg-slate-900 text-white rounded-xl font-black uppercase text-xs tracking-widest shadow-xl shadow-slate-200 dark:shadow-none"
          >
            <Plus className="w-5 h-5" /> Movimentar
          </button>
        </div>
      </header>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-slate-900 p-8 rounded-[2.5rem] text-white shadow-2xl relative overflow-hidden group">
          <div className="absolute top-0 right-0 p-8 opacity-10"><Lock className="w-24 h-24" /></div>
          <p className="text-[10px] font-black uppercase tracking-[0.3em] opacity-50 mb-2">Saldo Atual em Cofre</p>
          <p className="text-4xl font-black tracking-tighter">R$ {totalBalance.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</p>
        </div>
        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col justify-center">
          <div className="flex items-center justify-between"><div><p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Entradas</p><p className="text-2xl font-black text-emerald-600">R$ {entries.filter(e => e.type === 'Entrada').reduce((acc, curr) => acc + curr.value, 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</p></div><ArrowUpRight className="w-8 h-8 text-emerald-100 dark:text-emerald-900/20" /></div>
        </div>
        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col justify-center">
          <div className="flex items-center justify-between"><div><p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Saídas</p><p className="text-2xl font-black text-red-600">R$ {entries.filter(e => e.type === 'Saída').reduce((acc, curr) => acc + curr.value, 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</p></div><ArrowDownLeft className="w-8 h-8 text-red-100 dark:text-red-900/20" /></div>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 rounded-[2.5rem] border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
        <div className="px-8 py-6 bg-slate-50/30 dark:bg-slate-800/30 border-b border-slate-100 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <h3 className="text-xs font-black text-slate-400 uppercase tracking-widest flex items-center gap-2">
              <History className="w-4 h-4" /> Movimentações
            </h3>
            {(searchQuery.trim() || typeFilter !== 'Todos') && (
              <span className="px-2.5 py-0.5 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-[10px] font-black uppercase">
                {filteredEntries.length} de {entries.length}
              </span>
            )}
          </div>
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <div className="inline-flex p-1 bg-slate-100 dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700" role="group" aria-label="Filtrar por tipo de movimentação">
              {(['Todos', 'Entrada', 'Saída'] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setTypeFilter(option)}
                  className={`px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider transition-colors ${
                    typeFilter === option
                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                      : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  {option === 'Todos' ? 'Todos' : option === 'Entrada' ? 'Entradas' : 'Saídas'}
                </button>
              ))}
            </div>
            <div className="relative w-full sm:w-80">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar por nome (descrição ou responsável)..."
                aria-label="Buscar movimentações por nome"
                className="w-full pl-10 pr-9 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-800 dark:text-slate-100 placeholder:text-slate-400 outline-none focus:border-slate-400 dark:focus:border-slate-500 transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Limpar busca"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Movimentações do cofre">
          <table className="w-full text-left responsive-table">
            <thead>
              <tr className="bg-slate-50/50 dark:bg-slate-800/50 text-slate-500 font-black text-[10px] uppercase">
                <th className="px-8 py-4 whitespace-nowrap">Data</th>
                <th className="px-8 py-4 whitespace-nowrap">Descrição</th>
                <th className="px-8 py-4 text-center whitespace-nowrap">Tipo</th>
                <th className="px-8 py-4 text-right whitespace-nowrap">Valor</th>
                <th className="px-8 py-4 text-right whitespace-nowrap">Responsável</th>
                <th className="px-8 py-4 text-center whitespace-nowrap">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {filteredEntries.map((entry) => (
                <tr key={entry.id} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/50 group transition-colors">
                  <td className="px-8 py-4 text-xs font-bold text-slate-500 whitespace-nowrap">{new Date(entry.date).toLocaleDateString('pt-BR')}</td>
                  <td className="px-8 py-4 font-black text-slate-800 dark:text-slate-200 uppercase tracking-tighter">{entry.description}</td>
                  <td className="px-8 py-4 text-center">
                    <span className={`px-3 py-1 rounded-full text-[9px] font-black uppercase ${entry.type === 'Entrada' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400' : 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'}`}>
                      {entry.type}
                    </span>
                  </td>
                  <td className={`px-8 py-4 text-right font-black whitespace-nowrap ${entry.type === 'Entrada' ? 'text-emerald-600' : 'text-red-600'}`}>R$ {entry.value.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</td>
                  <td className="px-8 py-4 text-right text-[10px] font-black text-slate-400 uppercase whitespace-nowrap">{entry.userName}</td>
                  <td className="px-8 py-4 text-center">
                    <button onClick={() => handleDelete(entry.id)} className="text-slate-400 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-all">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
              {filteredEntries.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-8 py-20 text-center text-slate-400 font-bold uppercase text-[10px] tracking-widest">
                    {searchQuery.trim() ? 'Nenhuma movimentação encontrada para esta busca.' : 'Nenhuma movimentação registrada.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-md animate-in fade-in duration-200">
          <div className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[2.5rem] shadow-2xl border border-slate-100 dark:border-slate-800 overflow-hidden">
            <div className="px-8 py-6 bg-slate-50/50 dark:bg-slate-800/50 flex items-center justify-between">
              <h2 className="text-xl font-black uppercase tracking-tight dark:text-white">Nova Movimentação</h2>
              <button onClick={() => setIsModalOpen(false)} className="text-slate-400 hover:text-red-600"><Plus className="w-6 h-6 rotate-45" /></button>
            </div>
            <div className="p-8 space-y-6">
              <div className="grid grid-cols-2 gap-4">
                <button 
                  onClick={() => setFormData({...formData, type: 'Entrada'})} 
                  className={`p-4 rounded-2xl border-2 font-black text-xs uppercase transition-all ${formData.type === 'Entrada' ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-900/20 text-emerald-600' : 'border-slate-100 dark:border-slate-800 text-slate-400'}`}
                >
                  Depósito
                </button>
                <button 
                  onClick={() => setFormData({...formData, type: 'Saída'})} 
                  className={`p-4 rounded-2xl border-2 font-black text-xs uppercase transition-all ${formData.type === 'Saída' ? 'border-red-600 bg-red-50 dark:bg-red-900/20 text-red-600' : 'border-slate-100 dark:border-slate-800 text-slate-400'}`}
                >
                  Retirada
                </button>
              </div>
              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-2">Descrição</label>
                <input 
                  type="text" 
                  value={formData.desc} 
                  onChange={(e) => setFormData({...formData, desc: e.target.value})} 
                  className="w-full px-4 py-4 bg-slate-50 dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-2xl font-bold outline-none uppercase text-slate-900 dark:text-white focus:border-slate-300 dark:focus:border-slate-600 transition-all" 
                  placeholder="Ex: Sangria, Pagamento..." 
                />
              </div>
              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-2">Valor Total</label>
                <div className="relative group">
                  <div className="absolute left-6 top-1/2 -translate-y-1/2 font-black text-slate-300 dark:text-slate-600">R$</div>
                  <input 
                    type="text" 
                    value={valueInput} 
                    onChange={handleValueChange} 
                    className="w-full pl-14 pr-6 py-4 bg-slate-50 dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-2xl font-black text-slate-900 dark:text-white text-2xl outline-none focus:border-slate-300 dark:focus:border-slate-600 transition-all" 
                  />
                </div>
              </div>
              <button 
                onClick={handleAdd} 
                disabled={!formData.desc || formData.val <= 0}
                className="w-full py-5 bg-slate-900 dark:bg-white text-white dark:text-slate-900 rounded-2xl font-black uppercase tracking-widest shadow-xl transition-all hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 disabled:hover:scale-100"
              >
                Lançar Movimentação
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notification Support */}
      <div className="fixed bottom-8 right-8 z-[100] space-y-4">
        {toasts.map(toast => (
          <div 
            key={toast.id} 
            className={`flex items-center gap-4 px-6 py-4 rounded-2xl shadow-2xl animate-in slide-in-from-right duration-500 ${
              toast.type === 'success' ? 'bg-slate-900 text-white' : 'bg-red-600 text-white'
            }`}
          >
            <p className="font-black uppercase text-[10px] tracking-widest">{toast.message}</p>
          </div>
        ))}
      </div>
    </div>
  );
};
