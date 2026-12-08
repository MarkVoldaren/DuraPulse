export const INTIMIDATOR_CUSTOMER = 'Toro Company : The Toro Company - 34 (Intimidator)';
export const unknownDesignation = value => /UNKNOWN/i.test(value ?? '') || /^(?:LC\?|LUK)$/i.test(value?.trim() ?? '');

const toroPlants = new Map([
  ['1002', 'Windom'], ['1030', 'Juarez Plant 2'], ['1006', 'Tomah'],
  ['1027', 'Exmark'], ['1034', 'Intimidator'], ['1029', 'Juarez Plant 1'],
  ['1105', 'Plymouth'], ['1025', 'El Paso'], ['1031', 'Boss'],
  ['1026', 'Sanford'], ['1008', 'Riverside'],
  ['1035', 'Juarez Plant 3'],
]);

export const toroPlantName = code => toroPlants.get(code);

export function toroShipmentCustomer(value) {
  const name = value?.trim() ?? '';
  if (toroPlants.has(name)) return { name, plant: toroPlants.get(name) };
  const customerName = name.split(':').at(-1).trim();
  if (/^(?:the )?charles machine works(?:,?\s+inc\.?)?$/i.test(customerName)) return { name, plant: 'Charles Machine Works' };
  if (/^the toro company$/i.test(customerName)) return { name, plant: 'Corporate' };
  if (!/^(?:(?:the )?toro company\b|toro (?:princ\.|u\.k\.))/i.test(name)) return null;
  const shortCode = /(?:^|:\s*)(?:the )?toro company\s*-\s*(\d{2})(?:\s*\([^)]*\))?$/i.exec(name)?.[1];
  const fullCode = /\b(\d{4})(?:\s*\([^)]*\))?$/.exec(name)?.[1];
  const code = shortCode ? (shortCode === '05' ? '1105' : `10${shortCode}`) : fullCode;
  return { name, plant: toroPlants.get(code) };
}
