import { addDays, isoDate, parseSalesDate } from '../shared/sales-dates.js';
import { forecastStatus } from './toro-database.js';

export function toroRequirements(db, part, today) {
  const { importedAt } = forecastStatus(db);
  const item = db.prepare('SELECT upc_code, item_name FROM items WHERE item_id = ?').get(part.itemId);
  // Resolve each forecast part by UPC first, then by item name, as in the queue build.
  const matchingItems = db.prepare(`
    SELECT item_id FROM items WHERE upper(trim(upc_code)) = ?
    UNION ALL
    SELECT item_id FROM items WHERE upper(trim(item_name)) = ?
      AND NOT EXISTS (SELECT 1 FROM items WHERE upper(trim(upc_code)) = ?)
    LIMIT 2
  `);
  const candidates = new Set([item?.upc_code, item?.item_name]
    .map(value => String(value ?? '').trim().toUpperCase()).filter(Boolean));
  const demandForPart = db.prepare(`
    SELECT plant_id, forecast_date, quantity FROM toro_demand
    WHERE upper(trim(customer_part_number)) = ?
  `);
  const demand = [];
  for (const candidate of candidates) {
    const matches = matchingItems.all(candidate, candidate, candidate);
    if (matches.length === 1 && matches[0].item_id === part.itemId) {
      for (const row of demandForPart.iterate(candidate)) demand.push(row);
    }
  }

  const plants = [...new Set(demand.map(row => row.plant_id))].sort();
  const date = parseSalesDate(today);
  const monday = addDays(date, -((date.getUTCDay() + 6) % 7));
  const weekStarts = Array.from({ length: 16 }, (_, index) => isoDate(addDays(monday, 7 * index)));
  const weekly = new Map(weekStarts.map(week => [week, new Map()]));
  const monthly = new Map();
  for (const { plant_id: plant, forecast_date: day, quantity } of demand) {
    const month = day.slice(0, 7);
    if (!monthly.has(month)) monthly.set(month, new Map());
    const monthDemand = monthly.get(month);
    monthDemand.set(plant, (monthDemand.get(plant) ?? 0) + quantity);
    const dayDate = parseSalesDate(day);
    const week = isoDate(addDays(dayDate, -((dayDate.getUTCDay() + 6) % 7)));
    const weekDemand = weekly.get(week);
    if (weekDemand) weekDemand.set(plant, (weekDemand.get(plant) ?? 0) + quantity);
  }

  function summarize(buckets) {
    const totals = plants.map(() => 0);
    const rows = [...buckets].sort(([a], [b]) => a.localeCompare(b)).map(([date, bucket]) => {
      const quantities = plants.map((plant, index) => {
        const quantity = bucket.get(plant) ?? 0;
        totals[index] += quantity;
        return quantity;
      });
      return { date, quantities, total: quantities.reduce((sum, quantity) => sum + quantity, 0) };
    });
    return { rows, totals, total: totals.reduce((sum, quantity) => sum + quantity, 0) };
  }
  return { importedAt, plants, weekly: summarize(weekly), monthly: summarize(monthly) };
}
