import ExcelJS from 'exceljs';
import { csv } from './dictionaries.js';
import { needStatus } from '../shared/queue.js';

function styleSheet(sheet, headers, rows) {
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } };
  sheet.getRow(1).eachCell(cell => { cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF34455D' } }; });
  sheet.columns.forEach((col, i) => { col.width = Math.min(50, Math.max(14, String(headers[i]).length + 3)); });
}
const queueHeaders = ['Part number', 'Revision', 'Quantity', 'Blank1', 'Material', 'Blank2', 'Construction', 'Length', 'Width', 'Colors', 'Cutouts', 'Plants', 'WK', 'Unit', 'Total Value', 'Area Est', 'NetSuitePart', 'Notes'];
export async function routeWorkbook(sheets) {
  const workbook = new ExcelJS.Workbook();
  const used = new Set();
  for (const { route, rows } of sheets) {
    const base = route.name.replace(/[\\/*?:\[\]]/g, '_').slice(0, 27) || 'Queue';
    let name = base, count = 1;
    while (used.has(name.toLowerCase())) name = `${base}_${count++}`;
    used.add(name.toLowerCase());
    const sheet = workbook.addWorksheet(name);
    styleSheet(sheet, queueHeaders, rows.map(r => [r.partNumber, r.revision, r.quantity, '', r.material, '', r.construction, r.labelLength, r.labelWidth, r.colors, r.cutouts, r.plants, r.firstNeedDate, r.unit, r.unit == null ? null : r.quantity * r.unit, r.labelLength == null || r.labelWidth == null ? null : r.labelLength * r.labelWidth, r.netSuitePart, r.notes]));
    rows.forEach((row, i) => {
      const status = needStatus(row.firstNeedDate);
      if (status) sheet.getRow(i + 2).eachCell(cell => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: { red: 'FFFFD8D2', yellow: 'FFFFE9B8', green: 'FFD5F1DF' }[status] } }; });
    });
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
export async function comboArtifacts(batchId, routeName, exportDate, input, metrics) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Combo Export');
  const summary = [
    ['Queue / sheet name', routeName], ['Export date', exportDate], ['Potential sheet count', input.sheetCount],
    ['Potential sheet length', input.length], ['Potential sheet width', input.width], ['Total sq in used', metrics.totalSqInUsed],
    ['Cushion', metrics.cushion], ['Cushion status', metrics.remainingStatus], ['Quote width', metrics.quoteWidth],
    ['Total number up', metrics.totalNumberUp], ['Revenue 1', metrics.revenue1], ['Revenue 2', metrics.expectedRevenue],
    ['Expected revenue', metrics.expectedRevenue], ['Unique normalized colors count', metrics.uniqueNormalizedColors.length],
    ['Part count', metrics.partCount], ['Average cutouts', metrics.averageCutouts],
  ];
  summary.forEach(r => sheet.addRow(r)); sheet.addRow([]);
  const headerIndex = sheet.rowCount + 1;
  const headers = ['Part number', 'Revision', 'Required queue quantity', 'Loss allowance', 'Production target', 'Number up', 'Projected quantity', 'Length', 'Width', 'Sq inches used', 'Expected revenue', 'Construction / laminate', 'Colors', ...metrics.uniqueNormalizedColors, 'Cutouts', 'Validation'];
  sheet.addRow(headers);
  for (const r of metrics.rows) sheet.addRow([r.partNumber, r.revision, r.requiredQuantity, r.overageQuantity, r.productionTargetQuantity, r.numberUp, r.calculatedRunQuantity, r.labelLength, r.labelWidth, r.sqInUsed, r.expectedRevenue, r.construction, r.colors, ...metrics.uniqueNormalizedColors.map(c => (r.normalizedColors ?? []).includes(c) ? 1 : 0), r.cutouts, r.issues.join('; ')]);
  sheet.getRow(headerIndex).eachCell(cell => { cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF34455D' } }; });
  sheet.columns.forEach((col, i) => { col.width = i === 0 ? 30 : Math.max(16, Math.min(36, headers[i]?.length ?? 20)); });
  sheet.views = [{ state: 'frozen', ySplit: headerIndex }];
  const [y, m, d] = exportDate.split('-').map(Number);
  const csvText = csv([['ID', 'Assembly', 'Date', 'Qty'], ...metrics.rows.map((r, i) => [`${batchId}-${i}`, r.netSuitePart, `${m}/${d}/${y}`, r.calculatedRunQuantity])]);
  return { xlsx: Buffer.from(await book.xlsx.writeBuffer()), csv: Buffer.from(csvText, 'utf8') };
}
