import { addDays, isoDate, parseSalesDate } from './sales-dates.js';

export function mondaysInMonth(month) {
  const first = parseSalesDate(`${month}-01`);
  if (!first) return 0;
  const next = new Date(first);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const firstMonday = (8 - first.getUTCDay()) % 7;
  return Math.ceil(((next - first) / 86_400_000 - firstMonday) / 7);
}

export function salesForecastRange(today, horizon) {
  const date = parseSalesDate(today);
  if (horizon === 'year') {
    date.setUTCFullYear(date.getUTCFullYear() + 1);
    return { start: today, end: isoDate(addDays(date, -1)) };
  }
  const dayOfWeek = (date.getUTCDay() + 6) % 7;
  return { start: today, end: isoDate(addDays(date, Number(horizon) * 7 - dayOfWeek - 1)) };
}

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

export function bucketSales(daily, period, range) {
  const buckets = new Map();
  const blank = date => ({ date, revenue: 0, quantity: 0, unpricedQuantity: 0, orderRevenue: 0, orderQuantity: 0 });
  function labelFor(day) {
    if (period === 'weekly') {
      const date = new Date(`${day}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
      return isoDate(date);
    }
    if (period === 'monthly') return day.slice(0, 7);
    if (period === 'yearly') return day.slice(0, 4);
    return day;
  }
  for (const row of daily) {
    const label = labelFor(row.date);
    const total = buckets.get(label) ?? blank(label);
    for (const k of ['revenue', 'quantity', 'unpricedQuantity', 'orderRevenue', 'orderQuantity']) total[k] += row[k] ?? 0;
    buckets.set(label, total);
  }
  const labels = [...buckets.keys()].sort();
  const first = range?.start ? labelFor(range.start) : labels[0];
  if (first) {
    const date = new Date(`${first}${period === 'yearly' ? '-01-01' : period === 'monthly' ? '-01' : ''}T00:00:00Z`);
    const last = range?.end ? labelFor(range.end) : labels.at(-1);
    while (true) {
      const label = date.toISOString().slice(0, period === 'yearly' ? 4 : period === 'monthly' ? 7 : 10);
      if (label > last) break;
      if (!buckets.has(label)) buckets.set(label, blank(label));
      if (period === 'yearly') date.setUTCFullYear(date.getUTCFullYear() + 1);
      else if (period === 'monthly') date.setUTCMonth(date.getUTCMonth() + 1);
      else date.setUTCDate(date.getUTCDate() + (period === 'weekly' ? 7 : 1));
    }
  }
  return [...buckets.values()].sort((a, b) => a.date.localeCompare(b.date));
}
