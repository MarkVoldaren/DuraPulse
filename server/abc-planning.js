import { parse } from 'csv-parse/sync';
import { ImportError } from './import.js';
import { transaction, now } from './queue-database.js';
import { abcKey } from './abc-store.js';
import { parseSalesDate, isoDate } from '../shared/sales-dates.js';

export const planningHeaders = ['Ready for Production?','Ship By','WO #','Combo #','Customer','Part','UPC Code','Description','Current Op','Current Work Center','Remaining Ops','WO Quantity','Qty Completed','Status','Hours Remaining'];
export const reference = v => !v || /^-\s*none\s*-$/i.test(v.trim()) ? null : v.trim();
export function parsePlanning(file) {
  const fail = (message,record) => {throw new ImportError(message,file.originalname,record);};
  let content, values;
  try { content = new TextDecoder('utf-8',{fatal:true}).decode(file.buffer); } catch {fail('Expected UTF-8 CSV.');}
  try { values = parse(content,{bom:true,skip_empty_lines:true,trim:true}); } catch(e) {fail(`Malformed CSV (line ${e.lines}).`);}
  const header = values.shift() ?? [];
  if (new Set(header).size !== header.length || planningHeaders.some(h=>!header.includes(h))) fail('Expected the 15-column Toro production planning CSV.',1);
  let skippedFooterCount=0;
  const rows=[];
  values.forEach((v,i)=>{
    const r=Object.fromEntries(header.map((h,n)=>[h,v[n]]));
    if (/^(?:overall )?total$/i.test(r['Ready for Production?']) && !r['UPC Code'] && !r['WO #'] && !r['Combo #']) {skippedFooterCount++;return;}
    if (!r['UPC Code'] && !reference(r['WO #']) && !reference(r['Combo #'])) fail('A UPC, WO or combo is required.',i+2);
    if (r['Ship By'] && !parseSalesDate(r['Ship By'])) fail('Invalid Ship By date.',i+2);
    for (const h of ['Current Op','Remaining Ops','WO Quantity','Qty Completed','Hours Remaining']) if (r[h] && (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)$/.test(r[h]) || !Number.isFinite(Number(r[h].replaceAll(',',''))))) fail(`Invalid ${h}.`,i+2);
    rows.push({...r,shipBy:r['Ship By']?isoDate(parseSalesDate(r['Ship By'])):null,workOrderNumber:reference(r['WO #']),comboNumber:reference(r['Combo #'])});
  });
  if (!rows.length) fail('No work orders found.');
  return {rows,skippedFooterCount};
}
export function planningStatus(db) { const r=db.prepare('SELECT data FROM abc_planning_status WHERE id=1').get(); return r?JSON.parse(r.data):{importedAt:null,rowCount:0}; }
export function replacePlanning(db,batch,filename) {
  return transaction(db,()=>{
    db.exec('DELETE FROM abc_planning');const insert=db.prepare('INSERT INTO abc_planning(part_key,data) VALUES(?,?)');
    const items=new Set(db.prepare('SELECT upc_code FROM items').all().map(r=>abcKey(r.upc_code)));
    const unmatched=new Set();for(const r of batch.rows){const key=abcKey(r['UPC Code']);insert.run(key||null,JSON.stringify(r));if(!items.has(key))unmatched.add(r['UPC Code']||'(blank UPC)');}
    const status={filename,importedAt:now(),rowCount:batch.rows.length,skippedFooterCount:batch.skippedFooterCount,unmatched:[...unmatched]};
    db.prepare('INSERT OR REPLACE INTO abc_planning_status VALUES(1,?)').run(JSON.stringify(status));return status;
  });
}
