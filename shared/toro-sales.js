export function forecastWeekRange(monday, range = {}) {
  const end = new Date(`${monday}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 6);
  const sunday = end.toISOString().slice(0, 10);
  return { start: range.start && range.start > monday ? range.start : monday,
    end: range.end && range.end < sunday ? range.end : sunday };
}

export function salesPeriodCsv(rows, useShipDates) {
  const header = [useShipDates ? 'Ship date period' : 'Delivery date period', 'Forecast revenue USD', 'Demand units', 'Unpriced units'];
  return [header, ...rows.map(row => [row.date, row.revenue.toFixed(2), row.quantity, row.unpricedQuantity])]
    .map(row => row.join(',')).join('\r\n');
}

export function bucketSales(daily, period) {
  const buckets = new Map();
  for (const row of daily) {
    let label = row.date;
    if (period === 'weekly') {
      const date = new Date(`${row.date}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
      label = date.toISOString().slice(0, 10);
    } else if (period === 'monthly') label = row.date.slice(0, 7);
    else if (period === 'yearly') label = row.date.slice(0, 4);
    const total = buckets.get(label) ?? { date: label, revenue: 0, quantity: 0, unpricedQuantity: 0 };
    for (const k of ['revenue', 'quantity', 'unpricedQuantity']) total[k] += row[k];
    buckets.set(label, total);
  }
  const labels = [...buckets.keys()].sort();
  if (labels.length) {
    const date = new Date(`${labels[0]}${period === 'yearly' ? '-01-01' : period === 'monthly' ? '-01' : ''}T00:00:00Z`);
    const last = labels.at(-1);
    while (true) {
      const label = date.toISOString().slice(0, period === 'yearly' ? 4 : period === 'monthly' ? 7 : 10);
      if (label > last) break;
      if (!buckets.has(label)) buckets.set(label, { date: label, revenue: 0, quantity: 0, unpricedQuantity: 0 });
      if (period === 'yearly') date.setUTCFullYear(date.getUTCFullYear() + 1);
      else if (period === 'monthly') date.setUTCMonth(date.getUTCMonth() + 1);
      else date.setUTCDate(date.getUTCDate() + (period === 'weekly' ? 7 : 1));
    }
  }
  return [...buckets.values()].sort((a, b) => a.date.localeCompare(b.date));
}
