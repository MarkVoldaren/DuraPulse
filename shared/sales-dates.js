// Calendar dates are represented at UTC midnight; business rules use Chicago's date.
export function parseSalesDate(value) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value ?? '');
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  if (!m && !iso) return null;
  const [y, month, day] = m ? [+m[3], +m[1], +m[2]] : [+iso[1], +iso[2], +iso[3]];
  const date = new Date(Date.UTC(y, month - 1, day));
  return y >= 1900 && date.getUTCFullYear() === y && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}
export const formatSalesDate = date => `${date.getUTCMonth() + 1}/${date.getUTCDate()}/${date.getUTCFullYear()}`;
export const isoDate = date => date.toISOString().slice(0, 10);
export const chicagoDate = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
export const weekday = date => ![0, 6].includes(date.getUTCDay());
export function addDays(date, days) { const result = new Date(date); result.setUTCDate(result.getUTCDate() + days); return result; }
export function businessDay(date, direction) {
  let result = addDays(date, direction);
  while (!weekday(result)) result = addDays(result, direction);
  return result;
}
export function nextTruckDay(today, day = 2) { return addDays(today, (day - today.getUTCDay() + 7) % 7 || 7); }
export const nextTuesday = today => nextTruckDay(today);
export function truckDate(delivery, today, day = 2) {
  const first = nextTruckDay(today, day);
  if (delivery < first) return null;
  // The latest Tuesday strictly before delivery is sufficient: earlier trucks
  // cannot improve a failed early-arrival window.
  let ship = addDays(delivery, -1);
  ship = addDays(ship, -((ship.getUTCDay() - day + 7) % 7));
  if (ship < first) return null;
  const arrival = businessDay(ship, 1);
  let latest = arrival;
  for (let i = 0; i < 5; i++) latest = businessDay(latest, 1);
  return arrival <= delivery && delivery <= latest ? ship : null;
}
