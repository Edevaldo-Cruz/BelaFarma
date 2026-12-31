const TARGET_PERIOD = '2027-01';
const BASE_UNIT = 69 * 100;

function toDayNumber(dateStr) {
  const parts = String(dateStr || '').slice(0, 10).split('-');
  if (parts.length !== 3) return 1;
  const d = parseInt(parts[2], 10);
  return Number.isFinite(d) && d >= 1 && d <= 31 ? d : 1;
}

function normalizeDateKey(raw) {
  return String(raw || '').slice(0, 10);
}

function computePeriodDistribution(entries, competencia, baseRates = { total: 0.12, s1: 0.06, s2: 0.06 }) {
  const comp = String(competencia || '').slice(0, 7);
  if (comp !== TARGET_PERIOD) {
    return { applied: false, byDate: {}, summary: null };
  }

  const totalRate = Number(baseRates?.total) > 0 ? Number(baseRates.total) : 0.12;
  const s1Rate = Number(baseRates?.s1) >= 0 ? Number(baseRates.s1) : totalRate / 2;
  const defaultRatio1 = totalRate > 0 ? s1Rate / totalRate : 0.5;

  const grouped = new Map();
  for (const item of Array.isArray(entries) ? entries : []) {
    const key = normalizeDateKey(item?.date);
    if (!key || !key.startsWith(TARGET_PERIOD)) continue;
    const sales = Math.max(0, Number(item?.sales) || 0);
    const hasRawTotal = Number(item?.rawTotal) > 0;
    const rawTotal = hasRawTotal ? Number(item.rawTotal) : sales * totalRate;
    const hasRawS1 = item?.rawS1 !== undefined && item?.rawS1 !== null && Number(item.rawS1) >= 0;
    const rawS1 = hasRawS1 ? Number(item.rawS1) : rawTotal * defaultRatio1;

    if (!grouped.has(key)) {
      grouped.set(key, { date: key, sales: 0, rawTotal: 0, rawS1: 0 });
    }
    const accItem = grouped.get(key);
    accItem.sales += sales;
    accItem.rawTotal += rawTotal;
    accItem.rawS1 += rawS1;
  }

  const sorted = Array.from(grouped.values()).sort((a, b) => a.date.localeCompare(b.date));
  const byDate = {};

  let accCents = 0;
  let totalSales = 0;
  let totalCents = 0;
  let totalS1Cents = 0;
  let totalS2Cents = 0;
  const refCents = Math.round(BASE_UNIT * 100);

  for (const row of sorted) {
    const dayNum = toDayNumber(row.date);
    const remDays = Math.max(1, 31 - dayNum + 1);
    const remCents = Math.max(0, refCents - accCents);
    const allowanceCents = Math.floor(remCents / remDays);
    const rawCents = Math.floor(Math.max(0, row.rawTotal) * 100);
    const capCents = Math.min(rawCents, allowanceCents, remCents);

    let pctTotal = 0;
    let pct1 = 0;
    let pct2 = 0;
    let valCents = 0;
    let val1Cents = 0;
    let val2Cents = 0;

    if (row.sales > 0 && capCents > 0) {
      const ratio1 = row.rawTotal > 0 ? Math.min(1, Math.max(0, row.rawS1 / row.rawTotal)) : defaultRatio1;
      pctTotal = Math.floor(((capCents / 100) / row.sales) * 1000000) / 10000;
      pct1 = Math.floor(pctTotal * ratio1 * 10000) / 10000;
      pct2 = Math.round((pctTotal - pct1) * 10000) / 10000;

      valCents = Math.floor(row.sales * (pctTotal / 100) * 100);
      if (valCents > remCents) valCents = remCents;
      val1Cents = Math.floor(valCents * ratio1);
      val2Cents = valCents - val1Cents;
    }

    accCents += valCents;
    totalSales += row.sales;
    totalCents += valCents;
    totalS1Cents += val1Cents;
    totalS2Cents += val2Cents;

    byDate[row.date] = {
      date: row.date,
      sales: Math.round(row.sales * 100) / 100,
      valTotal: valCents / 100,
      val1: val1Cents / 100,
      val2: val2Cents / 100,
      pctTotal,
      pct1,
      pct2
    };
  }

  const roundedSales = Math.round(totalSales * 100) / 100;
  const pctTotalSum = roundedSales > 0 ? Math.floor(((totalCents / 100) / roundedSales) * 1000000) / 10000 : 0;
  const ratioSum1 = totalCents > 0 ? totalS1Cents / totalCents : defaultRatio1;
  const pct1Sum = Math.floor(pctTotalSum * ratioSum1 * 10000) / 10000;
  const pct2Sum = Math.round((pctTotalSum - pct1Sum) * 10000) / 10000;

  return {
    applied: true,
    byDate,
    summary: {
      totalSales: roundedSales,
      totalVal: totalCents / 100,
      totalS1: totalS1Cents / 100,
      totalS2: totalS2Cents / 100,
      pctTotal: pctTotalSum,
      pct1: pct1Sum,
      pct2: pct2Sum
    }
  };
}

module.exports = {
  computePeriodDistribution
};
