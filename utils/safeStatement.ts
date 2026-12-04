import type { SafeEntry } from '../types';

export interface SafeStatementLine {
  entry: SafeEntry;
  signedValue: number;
  runningBalance: number;
}

export interface SafeMonthlyGroup {
  monthKey: string;
  monthLabel: string;
  openingBalance: number;
  totalIn: number;
  totalOut: number;
  netChange: number;
  closingBalance: number;
  lines: SafeStatementLine[];
}

export interface SafeMonthlyStatement {
  months: SafeMonthlyGroup[];
  totalIn: number;
  totalOut: number;
  currentBalance: number;
  totalCount: number;
  startDate: string | null;
  endDate: string | null;
}

const MONTH_NAMES_PT = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export type SafeEntryTypeFilter = 'Todos' | 'Entrada' | 'Saída';

/**
 * Filters safe entries by type and by description or responsible user name, ignoring accents and case.
 */
export function filterSafeEntries(
  entries: SafeEntry[],
  searchQuery: string,
  typeFilter: SafeEntryTypeFilter = 'Todos'
): SafeEntry[] {
  const normalizedQuery = normalizeSearchText(searchQuery);

  return entries.filter((entry) => {
    if (typeFilter !== 'Todos' && entry.type !== typeFilter) {
      return false;
    }
    if (!normalizedQuery) return true;
    const description = normalizeSearchText(entry.description || '');
    const userName = normalizeSearchText(entry.userName || '');
    return description.includes(normalizedQuery) || userName.includes(normalizedQuery);
  });
}

function getLocalMonthKey(dateInput: string): { monthKey: string; monthLabel: string; timestamp: number } {
  const parsed = new Date(dateInput);
  if (Number.isNaN(parsed.getTime())) {
    return {
      monthKey: '0000-00',
      monthLabel: 'Data Inválida',
      timestamp: 0,
    };
  }

  const year = parsed.getFullYear();
  const monthIndex = parsed.getMonth();
  const monthNumber = String(monthIndex + 1).padStart(2, '0');

  return {
    monthKey: `${year}-${monthNumber}`,
    monthLabel: `${MONTH_NAMES_PT[monthIndex]} / ${year}`,
    timestamp: parsed.getTime(),
  };
}

/**
 * Builds a chronological bank-statement-style report grouped month by month with running balances.
 */
export function buildSafeMonthlyStatement(entries: SafeEntry[]): SafeMonthlyStatement {
  if (entries.length === 0) {
    return {
      months: [],
      totalIn: 0,
      totalOut: 0,
      currentBalance: 0,
      totalCount: 0,
      startDate: null,
      endDate: null,
    };
  }

  const chronological = entries
    .map((entry, index) => ({
      entry,
      index,
      ...getLocalMonthKey(entry.date),
    }))
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      return a.index - b.index;
    });

  const months: SafeMonthlyGroup[] = [];
  let runningBalance = 0;
  let totalIn = 0;
  let totalOut = 0;

  for (const item of chronological) {
    let currentGroup = months[months.length - 1];
    if (!currentGroup || currentGroup.monthKey !== item.monthKey) {
      currentGroup = {
        monthKey: item.monthKey,
        monthLabel: item.monthLabel,
        openingBalance: runningBalance,
        totalIn: 0,
        totalOut: 0,
        netChange: 0,
        closingBalance: runningBalance,
        lines: [],
      };
      months.push(currentGroup);
    }

    const value = Number(item.entry.value) || 0;
    const isEntry = item.entry.type === 'Entrada';
    const signedValue = isEntry ? value : -value;

    runningBalance += signedValue;
    if (isEntry) {
      currentGroup.totalIn += value;
      totalIn += value;
    } else {
      currentGroup.totalOut += value;
      totalOut += value;
    }

    currentGroup.netChange = currentGroup.totalIn - currentGroup.totalOut;
    currentGroup.closingBalance = runningBalance;
    currentGroup.lines.push({
      entry: item.entry,
      signedValue,
      runningBalance,
    });
  }

  return {
    months,
    totalIn,
    totalOut,
    currentBalance: runningBalance,
    totalCount: chronological.length,
    startDate: chronological[0].entry.date,
    endDate: chronological[chronological.length - 1].entry.date,
  };
}

export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
