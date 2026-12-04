const weeks = 16;
const calendar = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

function addDays(date, days) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

const isoDate = date => date.toISOString().slice(0, 10);
const mondayLabel = date => `${date.getUTCMonth() + 1}/${date.getUTCDate()}/${date.getUTCFullYear()}`;

function csvCell(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function exportToroForecast(db, now = new Date()) {
  const parts = Object.fromEntries(calendar.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  const monday = addDays(today, -((today.getUTCDay() + 6) % 7));
  const mondays = Array.from({ length: weeks }, (_, index) => addDays(monday, index * 7));
  const weekIndex = new Map(mondays.map((date, index) => [isoDate(date), index + 2]));
  const lines = [['PartNumber', 'PlantOrCode', ...mondays.map(mondayLabel)]];

  const demand = db.prepare(`
    SELECT customer_part_number, plant_id,
           date(forecast_date, 'weekday 0', '-6 days') AS monday,
           sum(quantity) AS quantity
    FROM toro_demand
    WHERE forecast_date >= ? AND forecast_date < ?
    GROUP BY customer_part_number, plant_id, monday
    ORDER BY customer_part_number, plant_id, monday
  `);
  let row;
  for (const record of demand.iterate(isoDate(today), isoDate(addDays(monday, weeks * 7)))) {
    const { customer_part_number: part, plant_id: plant, monday: bucket, quantity } = record;
    if (!row || row[0] !== part || row[1] !== plant) {
      row = [part, plant, ...Array(weeks).fill(0)];
      lines.push(row);
    }
    row[weekIndex.get(bucket)] = quantity;
  }
  return {
    filename: `16-week-Toro-Forecast-${isoDate(monday)}.csv`,
    csv: lines.map(line => line.map(csvCell).join(',')).join('\r\n') + '\r\n',
  };
}
