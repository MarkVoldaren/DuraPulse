export const materialFields = ['overlay', 'laminate', 'premask', 'selectiveAdhesive', 'liner'];
export const textFields = ['material', 'description', 'colors', ...materialFields, 'artMemo', 'quoteMemo', 'jobMemo', 'construction', 'revision'];
export const numberFields = ['labelLength', 'labelWidth', 'missingInformationCount'];
export const construction = part => materialFields.filter(f => part[f]).map(f => `${f === 'selectiveAdhesive' ? 'Selective Adhesive' : f[0].toUpperCase() + f.slice(1)}: ${part[f]}`).join(' | ') || null;
export function revisionToken(text) {
  if (/\bRev-(?![A-Za-z0-9])/i.test(text ?? '')) return 'Rev-';
  const match = /\bRev\s*([A-Za-z0-9]+)\b/i.exec(text ?? '');
  return match ? `Rev${match[1]}` : null;
}
const normalized = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
export const positive = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
export const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export function validateRoutes(routes) {
  if (!Array.isArray(routes) || !routes.length || routes.length > 150) throw new Error('Provide between 1 and 150 routes.');
  const names = new Set(), ids = new Set();
  for (const route of routes) {
    if (typeof route.id !== 'string' || !route.id.trim() || route.id.length > 100 || typeof route.name !== 'string' || !route.name.trim() || route.name.length > 80) throw new Error('Each route needs a unique ID and a name of up to 80 characters.');
    if (ids.has(route.id) || names.has(normalized(route.name))) throw new Error('Route IDs and names must be unique.');
    ids.add(route.id); names.add(normalized(route.name));
    if (typeof route.enabled !== 'boolean' || !Number.isInteger(route.priority) || route.priority < 0 || !Number.isInteger(route.position) || route.position < 0 || !positive(route.length) || !positive(route.width)) throw new Error(`Check priority, position, and dimensions for ${route.name}.`);
    if (!Array.isArray(route.groups) || route.groups.length > 100 || (route.id !== 'unrouted' && !route.groups.length)) throw new Error(`Add a matching group to ${route.name}.`);
    if (route.id !== 'unrouted' && normalized(route.name) === 'unrouted') throw new Error('UNROUTED is reserved.');
    for (const group of route.groups) {
      if (!Array.isArray(group) || !group.length || group.length > 50) throw new Error('Each condition group needs 1–50 conditions.');
      for (const c of group) {
        if (!c || typeof c !== 'object') throw new Error('Invalid condition.');
        if (c.kind === 'outsourced') { if (typeof c.value !== 'boolean') throw new Error('Choose an outsourced value.'); }
        else if (c.kind === 'dimensions') { if (!positive(c.length) || !positive(c.width)) throw new Error('Matching dimensions must be positive.'); }
        else if (c.kind === 'text') {
          if (!textFields.includes(c.field) || !['contains', 'equals', 'missing'].includes(c.operator) || typeof c.value !== 'string' || (c.operator !== 'missing' && !c.value.trim())) throw new Error('Check the text matching condition.');
        } else if (c.kind === 'number') {
          if (!numberFields.includes(c.field) || !['equals', 'gte', 'lte', 'missing'].includes(c.operator) || typeof c.value !== 'number' || !Number.isFinite(c.value)) throw new Error('Check the numeric matching condition.');
        } else throw new Error('Unsupported condition kind.');
      }
    }
  }
  const fallback = routes.find(r => r.id === 'unrouted');
  if (!fallback || fallback.name !== 'UNROUTED' || !fallback.enabled || fallback.groups.length) throw new Error('The enabled UNROUTED fallback is required and cannot have rules.');
  return routes;
}
export function routingPart(part) {
  const requiresRevision = /-1700$/.test(String(part.netSuitePart ?? '').trim());
  const constructionValue = part.construction ?? construction(part);
  const missingInformationCount = [
    requiresRevision && !part.revision, !part.material, !constructionValue, !positive(part.labelLength), !positive(part.labelWidth), !part.colors,
  ].filter(Boolean).length;
  return { ...part, construction: constructionValue, missingInformationCount, needsInfo: missingInformationCount >= 2 };
}
export function matchesCondition(raw, c) {
  const p = routingPart(raw);
  if (c.kind === 'outsourced') return Boolean(p.isOutsourced) === c.value;
  if (c.kind === 'dimensions') return p.labelLength === c.length && p.labelWidth === c.width || p.labelLength === c.width && p.labelWidth === c.length;
  const value = p[c.field];
  if (c.operator === 'missing') return value == null || typeof value === 'string' && !value.trim();
  if (value == null) return false;
  if (c.kind === 'text') return c.operator === 'contains' ? normalized(value).includes(normalized(c.value)) : normalized(value) === normalized(c.value);
  return c.operator === 'equals' ? value === c.value : c.operator === 'gte' ? value >= c.value : value <= c.value;
}
export function evaluateRoute(part, routes) {
  for (const route of routes.filter(r => r.enabled && r.id !== 'unrouted').sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))) {
    const groupIndex = route.groups.findIndex(g => g.every(c => matchesCondition(part, c)));
    if (groupIndex >= 0) return { route, groupIndex, conditions: route.groups[groupIndex] };
  }
  return { route: routes.find(r => r.id === 'unrouted'), groupIndex: -1, conditions: [] };
}
export function centralToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = type => parts.find(p => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
export function needStatus(date, today = centralToday()) {
  if (!validDate(date)) return null;
  let days = 0, cursor = Date.parse(today), end = Date.parse(date);
  while (cursor < end) { cursor += 86400000; if (![0, 6].includes(new Date(cursor).getUTCDay())) days++; }
  return days < 10 ? 'red' : days < 20 ? 'yellow' : days <= 30 ? 'green' : null;
}
export function calculateCombo(rows, input, numberUpOverrides = {}, unitOverrides = {}) {
  if (!input || !Number.isSafeInteger(input.sheetCount) || input.sheetCount <= 0 || !positive(input.length) || !positive(input.width)) throw new Error('Sheet count must be a positive whole number; sheet dimensions must be positive finite numbers.');
  const calculated = rows.map(row => {
    const unit = Object.hasOwn(unitOverrides, row.id) ? unitOverrides[row.id] : row.unit;
    const issues = [];
    if (!positive(row.quantity)) issues.push('Required quantity is missing');
    if (!positive(row.labelLength) || !positive(row.labelWidth)) issues.push('Dimensions are missing');
    if (typeof unit !== 'number' || !Number.isFinite(unit) || unit < 0) issues.push('Unit must be zero or greater');
    const overageQuantity = positive(row.quantity) ? Math.max(Math.ceil(row.quantity * .05), 20) : 0;
    const productionTargetQuantity = (row.quantity ?? 0) + overageQuantity;
    const automaticNumberUp = Math.ceil(productionTargetQuantity / input.sheetCount);
    const numberUp = Object.hasOwn(numberUpOverrides, row.id) ? numberUpOverrides[row.id] : automaticNumberUp;
    if (!Number.isSafeInteger(numberUp) || numberUp < Math.max(1, automaticNumberUp)) issues.push(`Number Up must be a whole number of at least ${automaticNumberUp}`);
    const calculatedRunQuantity = numberUp * input.sheetCount;
    const sqInUsed = ((row.labelLength ?? 0) + .1875) * ((row.labelWidth ?? 0) + .1875) * numberUp;
    const expectedRevenue = calculatedRunQuantity * .95 * (unit ?? 0);
    if (![productionTargetQuantity, calculatedRunQuantity, sqInUsed, expectedRevenue].every(Number.isFinite)) issues.push('Calculation exceeds numeric limits');
    return { ...row, unit, requiredQuantity: row.quantity, overageQuantity, productionTargetQuantity, automaticNumberUp, numberUp, calculatedRunQuantity, sqInUsed, expectedRevenue, issues };
  }).sort((a, b) => (a.partNumber ?? '').localeCompare(b.partNumber ?? ''));
  const sum = f => calculated.reduce((s, r) => s + f(r), 0);
  const totalSqInUsed = sum(r => r.sqInUsed), potentialSheetArea = input.length * input.width, cushion = potentialSheetArea - totalSqInUsed, totalNumberUp = sum(r => r.numberUp);
  return { rows: calculated, partCount: calculated.length, totalSqInUsed, potentialSheetArea, cushion,
    remainingStatus: cushion < 80 ? 'red' : cushion <= 90 ? 'yellow' : 'green', totalNumberUp,
    totalRequiredQuantity: sum(r => r.requiredQuantity ?? 0), totalOverageQuantity: sum(r => r.overageQuantity),
    totalRunQuantity: sum(r => r.calculatedRunQuantity),
    expectedRevenue: sum(r => r.expectedRevenue), revenue1: sum(r => r.quantity * (r.unit ?? 0)),
    quoteWidth: totalNumberUp > 0 ? Math.min(input.length, input.width) / totalNumberUp : 0,
    averageCutouts: totalNumberUp > 0 ? sum(r => (r.cutouts ?? 0) * r.numberUp) / totalNumberUp : 0,
    uniqueNormalizedColors: [...new Set(calculated.flatMap(r => r.normalizedColors ?? []))], hasInvalidRows: calculated.some(r => r.issues.length) };
}
