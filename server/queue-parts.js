import { dictionaryEntries } from './dictionaries.js';
import { normalizeColors, resolveMaterials } from './dictionary-logic.js';
import { construction, revisionToken, routingPart } from '../shared/queue.js';

const number = v => v != null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
const yes = v => /^(yes|true|t|1)$/i.test(String(v ?? '').trim());
export const outsourcedItem = item => yes(item.outsourced) || /^outsourced$/i.test(item.outsourced?.trim() ?? '') || /OUTSOURCED/i.test(item.art_memo ?? '');
export function searchParts(db, query) {
  const text = String(query ?? '').trim();
  if (!text) return [];
  const pattern = `%${text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
  return db.prepare(`SELECT item_id, item_name, upc_code, inactive FROM items
    WHERE item_id = ? OR item_name LIKE ? ESCAPE '\\' OR upc_code LIKE ? ESCAPE '\\'
    ORDER BY CASE WHEN item_id = ? THEN 0 WHEN lower(upc_code) = lower(?) THEN 1 ELSE 2 END, item_name LIMIT 100`)
    .all(text, pattern, pattern, text, text);
}
export function partChoices(db, itemId) {
  const item = db.prepare('SELECT * FROM items WHERE item_id = ?').get(itemId);
  if (!item) return null;
  const boms = db.prepare('SELECT * FROM bom_connectors WHERE item_id = ? ORDER BY bom_name, bom_id').all(itemId).map(bom => ({ ...bom,
    revisions: db.prepare('SELECT DISTINCT revision_id, revision_name FROM bom_components WHERE bom_id = ? ORDER BY revision_name, revision_id').all(bom.bom_id), isDefault: yes(bom.master_default) }));
  return { item, boms };
}
export class PartSelectionError extends Error {}

export function resolveBomComponents(db, boms, bomId, revisionId) {
  let bom;
  if (bomId) { bom = boms.find(b => b.bom_id === bomId); if (!bom) throw new PartSelectionError('The selected BOM does not belong to this item.'); }
  else if (boms.length === 1) bom = boms[0];
  else if (boms.filter(b => b.isDefault).length === 1) bom = boms.find(b => b.isDefault);
  else if (boms.length > 1) throw new PartSelectionError('Choose a BOM; there is no single Master Default.');
  let revision;
  if (revisionId) { revision = bom?.revisions.find(r => r.revision_id === revisionId); if (!revision) throw new PartSelectionError('The selected revision does not belong to this BOM.'); }
  else if (bom?.revisions.length === 1) revision = bom.revisions[0];
  else if (bom?.revisions.length > 1) throw new PartSelectionError('Choose a BOM revision.');
  const components = bom && revision ? db.prepare('SELECT component_id, component_name FROM bom_components WHERE bom_id = ? AND revision_id = ? ORDER BY row_id').all(bom.bom_id, revision.revision_id) : [];
  return { bom, revision, components };
}

export function resolvePart(db, itemId, bomId, revisionId) {
  const choice = partChoices(db, itemId);
  if (!choice) throw new PartSelectionError('Select an item from the parts database.');
  const { item, boms } = choice;
  const { bom, revision, components } = resolveBomComponents(db, boms, bomId, revisionId);
  const resolved = resolveMaterials(components.map(c => c.component_name ?? ''), dictionaryEntries(db, 'material'), []);
  const assignments = resolved.assignments;
  const part = {
    itemId: item.item_id, bomId: bom?.bom_id ?? null, bomName: bom?.bom_name ?? null, revisionId: revision?.revision_id ?? null, revisionName: revision?.revision_name ?? null,
    partNumber: item.upc_code?.trim() || item.item_name, netSuitePart: item.item_name, revision: revisionToken(item.description), description: item.description,
    labelLength: number(item.label_length), labelWidth: number(item.label_width), colors: item.colors,
    normalizedColors: normalizeColors(item.colors ?? '', dictionaryEntries(db, 'color')), cutouts: number(item.cutouts), unit: number(item.base_price),
    material: assignments.Material, overlay: assignments.Overlay, laminate: assignments.Laminate, premask: assignments.Premask,
    selectiveAdhesive: assignments['Selective Adhesive'], liner: assignments.Liner, isOutsourced: outsourcedItem(item),
    jobMemo: null, artMemo: item.art_memo ?? null, quoteMemo: null, customerRevisionId: item.customer_revision_id ?? null, notes: null, plants: null, onHand: number(item.on_hand), onOrder: number(item.on_order),
    components, missingMappings: resolved.missing,
    sourceCapturedAt: new Date().toISOString(), sourceItem: { ...item }, warnings: [],
  };
  part.construction = construction(part);
  if (!bom) part.warnings.push('No BOM connector is available.');
  if (bom && !revision) part.warnings.push('No BOM components/revision are available.');
  if (resolved.missing.length) part.warnings.push(`Unmapped components: ${resolved.missing.join(', ')}`);
  for (const [field, name] of [['revision', 'Revision'], ['labelLength', 'Label length'], ['labelWidth', 'Label width'], ['material', 'Material'], ['construction', 'Construction'], ['colors', 'Colors']]) {
    if (!part[field] || typeof part[field] === 'number' && part[field] <= 0) part.warnings.push(`${name} is missing or invalid.`);
  }
  if (yes(item.inactive)) part.warnings.push('Item is inactive.');
  const { missingInformationCount, needsInfo } = routingPart(part);
  part.missingInformationCount = missingInformationCount;
  part.needsInfo = needsInfo;
  part.unavailableFields = [...(!part.description ? ['Description'] : []), ...(!part.artMemo ? ['Art Memo'] : []), 'Job Memo', 'Quote Memo', 'ABC classification', 'WIP', 'Safety Stock', 'Reorder Point'];
  return part;
}
