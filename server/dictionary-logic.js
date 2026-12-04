const canonical = value => String(value ?? '').trim().toLowerCase();
const materialTypes = ['Material', 'Overlay', 'Laminate', 'Premask', 'Selective Adhesive', 'Liner'];
const skipTokens = new Set(['0', 'NO PRINTING', 'NOPRINTING', 'OUTSOURCED', 'OUTSOURCED TO LAFRANCE CORP', 'N/A', 'NA']);

// Keep parity with JITFormat, including its intentional retention of "skip" mappings.
export function normalizeColors(raw, entries) {
  const dictionary = new Map(entries.map(r => [canonical(r[0]), r[1]]));
  const result = [], seen = new Set();
  for (const candidate of raw.split(/[,/()]+/g)) {
    const cleaned = candidate.replace(/\s+/g, ' ').trim();
    if (!cleaned || skipTokens.has(cleaned.toUpperCase())) continue;
    const key = canonical(cleaned);
    let mapped = dictionary.get(key);
    if (!mapped && key.includes('white')) mapped = 'White';
    if (mapped && canonical(mapped) === 'skip') mapped = cleaned;
    if (!mapped) mapped = cleaned.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    if (!seen.has(mapped)) { seen.add(mapped); result.push(mapped); }
  }
  return result;
}

export function resolveMaterials(components, entries, rates) {
  const dictionary = new Map(entries.map(r => [canonical(r[0]), r]));
  const rateMap = new Map(rates.map(r => [r.normalizedKey, r.pricePerSqFt]));
  const assignments = Object.fromEntries(materialTypes.map(type => [type, null]));
  const missing = [], ignored = [];
  for (const raw of components) {
    if (!raw.trim()) continue;
    const entry = dictionary.get(canonical(raw));
    if (!entry) { missing.push(raw.trim()); continue; }
    if (!materialTypes.includes(entry[1])) { ignored.push(raw.trim()); continue; }
    if (!assignments[entry[1]]) assignments[entry[1]] = entry[2];
  }
  const keys = [...new Set(Object.values(assignments).filter(Boolean).map(canonical))];
  const missingRates = keys.filter(key => typeof rateMap.get(key) !== 'number');
  const knownRateTotal = keys.reduce((sum, key) => sum + (rateMap.get(key) ?? 0), 0);
  return { assignments, missing, ignored, missingRates, knownRateTotal,
    totalPricePerSqFt: keys.length && !missing.length && !missingRates.length ? knownRateTotal : null };
}
