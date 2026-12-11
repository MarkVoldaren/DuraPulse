import { createHash } from 'node:crypto';
import { applyAbcCostBasis, getAnalysisUnitCost } from '../shared/abc.js';
import { abcKey, abcFail, digest, selectedSnapshot } from './abc-store.js';
import { dictionaryEntries, materialCostRates } from './dictionaries.js';
import { resolveMaterials } from './dictionary-logic.js';
import { resolvePart, partChoices, outsourcedItem } from './queue-parts.js';
import { chicagoDate, parseSalesDate, isoDate } from '../shared/sales-dates.js';
import { planningStatus } from './abc-planning.js';

const classificationLabels=new Set(['','printed','raw material','outsourced','(gm) given','manufactured','roll label','professional services','yes','no','true','false','t','f','1','0']);

export function numberValue(v) { if(v==null||String(v).trim()==='')return null;const text=String(v).trim();if(!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))return null;const n=Number(text.replaceAll(',',''));return Number.isFinite(n)?n:null; }
export function monthsAfter(today,count) {const d=parseSalesDate(today),last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+count+1,0));return isoDate(new Date(Date.UTC(last.getUTCFullYear(),last.getUTCMonth(),Math.min(d.getUTCDate(),last.getUTCDate()))));}
export function selectionSignature(db,itemId) {
  return digest({item:db.prepare('SELECT * FROM items WHERE item_id=?').get(itemId),boms:db.prepare('SELECT * FROM bom_connectors WHERE item_id=? ORDER BY bom_id').all(itemId),components:db.prepare('SELECT c.* FROM bom_components c WHERE c.bom_id IN(SELECT bom_id FROM bom_connectors WHERE item_id=?) ORDER BY row_id').all(itemId)});
}
export function resolveAbcItem(db,partNumber,index) {
  const matches=index?.get(abcKey(partNumber)) ?? db.prepare('SELECT * FROM items WHERE upper(trim(upc_code))=? ORDER BY item_id').all(abcKey(partNumber));
  const saved=db.prepare('SELECT * FROM abc_selections WHERE part_key=?').get(abcKey(partNumber));
  if(saved && (!matches.some(i=>i.item_id===saved.item_id)||saved.source_signature!==selectionSignature(db,saved.item_id))) return {error:'Saved item/BOM selection is stale. Review it.',choices:matches};
  const item=saved?matches.find(i=>i.item_id===saved.item_id):matches.length===1?matches[0]:null;
  if(!item)return {error:matches.length?'Choose an item; this UPC is ambiguous.':'No current item matches this UPC.',choices:matches};
  return {item, saved, choices:matches};
}
export function resolveAbcPart(db,partNumber,index) {
  const match=resolveAbcItem(db,partNumber,index);
  if(match.error)return match;
  const {item,saved,choices:matches}=match;
  try {
    const choice=partChoices(db,item.item_id);
    if(!choice.boms.length)return {error:'No BOM connector is available.',choices:matches,item};
    const part=resolvePart(db,item.item_id,saved?.bom_id,saved?.revision_id);
    if(!part.bomId||!part.revisionId)return {error:'Select a BOM revision before costing or injection.',choices:matches,item};
    return {part,item,choices:matches};
  } catch(e){return {error:e.message,choices:matches,item};}
}
function operational(row) {
  const targetStock=row.reorderPoint+row.safetyStock,availableSupply=row.onHand-row.openOrders;
  return {...row,targetStock,availableSupply,shortageQty:row.abcClass==='C0'?0:Math.max(row.safetyStock-availableSupply,0),coveragePct:targetStock>0?availableSupply/targetStock*100:0};
}
function stateMaps(db) {const values=db.prepare('SELECT kind,part_key,data FROM abc_state').all();return Object.fromEntries(['holds','retirements'].map(kind=>[kind,new Map(values.filter(r=>r.kind===kind).map(r=>[r.part_key,JSON.parse(r.data)]))]));}
export function abcAnalysis(db,today=chicagoDate()) {
  const start=monthsAfter(today,-12),end=monthsAfter(today,12),issues=[];
  const index=new Map();for(const i of db.prepare('SELECT * FROM items ORDER BY item_id').iterate()){const key=abcKey(i.upc_code);if(key)index.set(key,[...(index.get(key)??[]),i]);}
  const rates=materialCostRates(db),dictionary=dictionaryEntries(db,'material'),states=stateMaps(db),shipped=new Map(),open=new Map(),forecast=new Map(),planning=new Map();
  for(const r of db.prepare('SELECT * FROM toro_ship_history WHERE ship_date>=? AND ship_date<=? ORDER BY part_number,ship_date,plant_name').iterate(start,today)){
    const k=abcKey(r.part_number),a=shipped.get(k)??{partNumber:r.part_number,shippedTotal12Months:0,orderCount12Months:0,peakOrderQuantity12Months:0,plants:new Set()};
    a.shippedTotal12Months+=r.quantity_total;a.orderCount12Months+=r.source_row_count;a.peakOrderQuantity12Months=Math.max(a.peakOrderQuantity12Months,r.quantity_total);a.plants.add(r.plant_name);shipped.set(k,a);
  }
  for(const r of db.prepare('SELECT row_id,upc_code,status,quantity,quantity_fulfilled_received FROM sales_orders').iterate()){
    if(/closed|cancelled|canceled/i.test(r.status??''))continue;const k=abcKey(r.upc_code);if(!k)continue;
    const quantity=numberValue(r.quantity),fulfilled=numberValue(r.quantity_fulfilled_received);
    if(quantity===null||fulfilled===null){issues.push({partNumber:r.upc_code,reason:`Sales row ${r.row_id}: invalid quantity/fulfilled quantity.`,blocksActions:true});continue;}
    open.set(k,(open.get(k)??0)+Math.max(quantity-fulfilled,0));
  }
  for(const r of db.prepare('SELECT * FROM toro_demand WHERE forecast_date>=? AND forecast_date<? ORDER BY forecast_date,plant_id').iterate(today,end)){
    const k=abcKey(r.customer_part_number),a=forecast.get(k)??{quantity:0,months:new Map(),plants:new Set()};a.quantity+=r.quantity;const month=r.forecast_date.slice(0,7);a.months.set(month,(a.months.get(month)??0)+r.quantity);a.plants.add(r.plant_id);forecast.set(k,a);
  }
  for(const r of db.prepare('SELECT part_key,data FROM abc_planning ORDER BY row_id').iterate()){if(!r.part_key)continue;planning.set(r.part_key,[...(planning.get(r.part_key)??[]),JSON.parse(r.data)]);}
  const live=new Map();
  function attributes(partNumber){
    const k=abcKey(partNumber);if(live.has(k))return live.get(k);
    const resolution=resolveAbcPart(db,partNumber,index),item=resolution.item,p=resolution.part,warnings=[];
    if(resolution.error)warnings.push(resolution.error);
    const onHand=numberValue(item?.on_hand),onOrder=numberValue(item?.on_order);
    for(const [name,v,raw] of [['On Hand',onHand,item?.on_hand],['On Order',onOrder,item?.on_order]])if(item&&v===null&&raw!=null&&String(raw).trim())warnings.push(`Invalid ${name}.`);
    if(item && !classificationLabels.has(String(item.outsourced??'').trim().toLowerCase()))warnings.push(`Review item classification: ${item.outsourced}.`);
    const materials=resolveMaterials(p?.components?.map(c=>c.component_name??'')??[],dictionary,rates);
    const length=numberValue(item?.label_length),width=numberValue(item?.label_width),unitSqFt=length>0&&width>0?length*width/144:null;
    if(!unitSqFt)warnings.push('Label dimensions are missing or invalid.');
    if(materials.missing.length)warnings.push(`Unmapped components: ${materials.missing.join(', ')}`);
    if(materials.missingRates.length)warnings.push(`Missing rates: ${materials.missingRates.join(', ')}`);
    const totalSqFtRate=materials.knownRateTotal??0,stackCostPerUnit=unitSqFt!==null&&totalSqFtRate>0?unitSqFt*totalSqFtRate:null;
    if(!stackCostPerUnit)warnings.push('Stack Cost unavailable; zero used for ranking.');
    const f=forecast.get(k),plan=planning.get(k)??[],hold=states.holds.get(k),retirement=states.retirements.get(k);
    let balance=(onHand??0)-(open.get(k)??0),monthsCovered=0,firstUncoveredMonth=null,lastCoveredMonth=null;
    for(const [month,quantity]of f?.months??[]){if(balance>=quantity){monthsCovered++;lastCoveredMonth=month;balance-=quantity;}else {firstUncoveredMonth=month;break;}}
    const value={itemId:item?.item_id??null,bomId:p?.bomId??null,revisionId:p?.revisionId??null,netSuitePart:item?.item_name??null,description:item?.description??null,artMemo:item?.art_memo??null,jobMemo:null,quoteMemo:null,customerRevisionId:item?.customer_revision_id??null,isOutsourced:item?outsourcedItem(item):false,material:materials.assignments.Material,...Object.fromEntries(Object.entries(materials.assignments).map(([name,value])=>[{Overlay:'overlay',Laminate:'laminate',Premask:'premask','Selective Adhesive':'selectiveAdhesive',Liner:'liner',Material:'material'}[name],value])),colors:item?.colors??null,labelLength:length,labelWidth:width,basePrice:numberValue(item?.base_price),unitCost:0,stackCostPerUnit,totalSqFtRate,unitSqFt,costSource:'stackCost',costRates:rates.filter(r=>Object.values(materials.assignments).some(v=>abcKey(v)===abcKey(r.normalizedKey))),inventoryAvailable:Boolean(item)&&!warnings.some(w=>w.startsWith('Invalid On')),onHand:item?(onHand??0):null,onOrder:item?(onOrder??0):null,openOrders:open.get(k)??0,yearlyPlanTotal:f?.quantity??0,monthsCovered,firstUncoveredMonth,lastCoveredMonth,planning:plan,references:[...new Set(plan.map(r=>r.comboNumber||r.workOrderNumber).filter(Boolean))],isHeld:hold?.isHeld??false,holdReason:hold?.isHeld?hold.reason:null,isRetiredFromFutureSnapshots:retirement?.isRetired??false,warnings,resolutionError:resolution.error??null,blocksActions:Boolean(resolution.error)||warnings.some(w=>w.startsWith('Invalid On'))||issues.some(i=>abcKey(i.partNumber)===k&&i.blocksActions)};
    for(const field of ['material','overlay','laminate','premask','selectiveAdhesive','liner'])value[field+'Rate']=rates.find(r=>r.normalizedKey===String(value[field]??'').trim().toLowerCase())?.pricePerSqFt??null;
    live.set(k,value);return value;
  }
  const candidates=[...shipped.values()].map(({plants,...s})=>({...attributes(s.partNumber),...s,plants:[...plants].sort(),averageShippedPerWeek12Months:s.shippedTotal12Months/((parseSalesDate(today)-parseSalesDate(start))/604800000),usageCost12Months:0,stackUsageCost12Months:s.shippedTotal12Months*(attributes(s.partNumber).stackCostPerUnit??0),onHand:attributes(s.partNumber).onHand}));
  // Ambiguous sources cannot be ranked using an arbitrary item/BOM.
  const ranked=applyAbcCostBasis(candidates.filter(r=>!r.resolutionError),'stackCost');
  const unresolved=candidates.filter(r=>r.resolutionError).map(r=>({...r,rank:null,abcClass:null,reorderPoint:0,safetyStock:0,analysisCost12Months:0,cumulativeShare:0}));
  const rows=[...ranked,...unresolved].map(operational);
  const sourceStatus={parts:JSON.parse(db.prepare('SELECT summary FROM import_summary WHERE id=1').get()?.summary??'null'),history:db.prepare('SELECT kind,metadata FROM toro_ship_history_imports').all().map(r=>({kind:r.kind,...JSON.parse(r.metadata)})),sales:db.prepare('SELECT * FROM sales_orders_status WHERE id=1').get()??null,forecast:db.prepare('SELECT * FROM toro_import_status WHERE id=1').get()??null,planning:planningStatus(db)};
  if(!sourceStatus.sales)issues.push({reason:'No sales-order snapshot loaded; open orders are unavailable.',blocksActions:true});
  if(!sourceStatus.forecast)issues.push({reason:'No Toro forecast loaded; yearly plan/forecast coverage unavailable.'});
  return {today,start,end,rows,issues,sourceStatus,attributes,live};
}
export function lockedAnalysis(db,analysis,requested,partKeys) {
  const snapshot=selectedSnapshot(db,requested);if(!snapshot)return {snapshot:null,rows:[]};
  const latestByPart=new Map(analysis.rows.map(r=>[abcKey(r.partNumber),r]));
  const baseline=db.prepare('SELECT part_key,data FROM abc_snapshot_rows WHERE snapshot_id=? ORDER BY row_index').all(snapshot.id);
  const rows=(partKeys ? baseline.filter(r=>partKeys.has(r.part_key)) : baseline).map(r=>{
    const original=JSON.parse(r.data);
    const {partNumber,abcClass,reorderPoint,safetyStock}=original;
    const latest=latestByPart.get(abcKey(partNumber));
    const current=latest??analysis.attributes(partNumber);
    const shippedTotal12Months=latest?.shippedTotal12Months??0;
    const analysisUnitCost=getAnalysisUnitCost(current,'stackCost');
    return operational({
      ...current,partNumber,abcClass,reorderPoint,safetyStock,lockedOriginal:original,
      rank:latest?.rank??null,
      cumulativeShare:latest?.rank!=null?latest.cumulativeShare:null,
      plants:latest?.plants??[],shippedTotal12Months,
      orderCount12Months:latest?.orderCount12Months??0,
      peakOrderQuantity12Months:latest?.peakOrderQuantity12Months??0,
      averageShippedPerWeek12Months:latest?.averageShippedPerWeek12Months??0,
      usageCost12Months:latest?.usageCost12Months??0,
      analysisUnitCost,analysisCost12Months:shippedTotal12Months*analysisUnitCost,
      stackUsageCost12Months:shippedTotal12Months*analysisUnitCost,
    });
  });
  return {snapshot:{id:snapshot.id,label:snapshot.label,costBasis:snapshot.cost_basis,createdAt:snapshot.created_at},rows};
}
export function abcFingerprint(db,today,extra={}) {
  const queries=['SELECT * FROM items ORDER BY item_id','SELECT * FROM bom_connectors ORDER BY item_id,bom_id','SELECT * FROM bom_components ORDER BY row_id','SELECT * FROM toro_ship_history ORDER BY part_number,ship_date,plant_name','SELECT * FROM sales_orders ORDER BY row_id','SELECT * FROM toro_demand ORDER BY customer_part_number,plant_id,forecast_date','SELECT * FROM dictionary_entries ORDER BY type,part','SELECT * FROM material_cost_rates ORDER BY normalized_key','SELECT * FROM abc_state ORDER BY kind,part_key','SELECT * FROM abc_selections ORDER BY part_key','SELECT * FROM abc_planning ORDER BY row_id','SELECT * FROM abc_settings ORDER BY key','SELECT * FROM abc_snapshots ORDER BY id','SELECT * FROM abc_snapshot_rows ORDER BY id','SELECT * FROM queue_rows ORDER BY id','SELECT * FROM queue_sessions ORDER BY id','SELECT * FROM queue_routes','SELECT * FROM queue_demands ORDER BY id','SELECT * FROM sales_orders_status','SELECT * FROM toro_import_status','SELECT * FROM toro_ship_history_imports ORDER BY kind','SELECT * FROM import_summary','SELECT * FROM abc_planning_status','SELECT * FROM dictionary_status ORDER BY type'];
  const hash = createHash('sha256');
  hash.update(JSON.stringify({ today, extra }) + '\n');
  for (const row of db.prepare('SELECT * FROM plant_shipping_rules ORDER BY plant').iterate()) hash.update(JSON.stringify(row) + '\n');
  for (const query of queries) {
    hash.update(query + '\n');
    for (const row of db.prepare(query).iterate()) {
      hash.update(JSON.stringify(row) + '\n');
    }
  }
  return hash.digest('hex');
}
export function saveAbcSelection(db,partNumber,selection){
  const item=db.prepare('SELECT * FROM items WHERE item_id=?').get(selection.itemId);if(!item||abcKey(item.upc_code)!==abcKey(partNumber))abcFail('The item does not match this UPC.');
  const p=resolvePart(db,selection.itemId,selection.bomId,selection.revisionId);if(!p.bomId||!p.revisionId)abcFail('Select a valid BOM and revision.');
  db.prepare('INSERT OR REPLACE INTO abc_selections VALUES(?,?,?,?,?)').run(abcKey(partNumber),p.itemId,p.bomId,p.revisionId,selectionSignature(db,p.itemId));
  return {partNumber,itemId:p.itemId,bomId:p.bomId,revisionId:p.revisionId};
}
