import { timingSafeEqual } from 'node:crypto';
import { isAbcQueueInjectionEligible } from '../shared/abc-queue-eligibility.js';
import { selectRunningAbcArtMemoExportRows, buildRunningAbcArtMemoCsv } from '../shared/abc-art-memo.js';
import { buildCostingCsv } from '../shared/abc-costing-export.js';
import { activeSession, transaction, id, now } from './queue-database.js';
import { appendDemand } from './queue-demand.js';
import { lockedAbcForecastDates } from './queue-schedule.js';
import { abcKey, abcFail, insertSnapshot, selectedSnapshot, snapshotList, digest } from './abc-store.js';
import { abcAnalysis, lockedAnalysis } from './abc-analysis.js';

export function verifyAbcPassword(password,configured=process.env.RUNNING_ABC_SNAPSHOT_PASSWORD) {
  if(!configured)abcFail('Configure RUNNING_ABC_SNAPSHOT_PASSWORD on the server.',503);
  if(typeof password!=='string'||password.length>200)abcFail('Incorrect snapshot password.',401);
  const a=Buffer.from(password),b=Buffer.from(configured);if(a.length!==b.length||!timingSafeEqual(a,b))abcFail('Incorrect snapshot password.',401);
}
export function requireVerified(db) {if(db.prepare("SELECT value FROM abc_settings WHERE key='migrationVerified'").get()?.value==='false')abcFail('Verify and enable the migrated baseline before operational actions.',409);}
export function snapshotCandidate(db,analysis) {
  const historical=new Map(),retired=new Set(db.prepare("SELECT part_key,data FROM abc_state WHERE kind='retirements'").all().filter(r=>JSON.parse(r.data).isRetired).map(r=>r.part_key));
  for(const s of snapshotList(db))for(const r of db.prepare('SELECT data FROM abc_snapshot_rows WHERE snapshot_id=? ORDER BY row_index').all(s.id)){const value=JSON.parse(r.data);if(!historical.has(abcKey(value.partNumber)))historical.set(abcKey(value.partNumber),value);}
  const current=new Set(analysis.rows.map(r=>abcKey(r.partNumber))),rows=analysis.rows.filter(r=>r.abcClass).map(r=>({...r,isCarriedForwardC0:false,lastShipDate:null}));let retiredExcludedCount=0;
  for(const [key,r] of historical){if(current.has(key))continue;if(retired.has(key)){retiredExcludedCount++;continue;}
    const last=db.prepare('SELECT max(ship_date) date FROM toro_ship_history WHERE upper(trim(part_number))=?').get(key).date;
    rows.push({...r,abcClass:'C0',reorderPoint:0,safetyStock:0,targetStock:0,shortageQty:0,coveragePct:0,cumulativeShare:100,shippedTotal12Months:0,orderCount12Months:0,peakOrderQuantity12Months:0,averageShippedPerWeek12Months:0,usageCost12Months:0,stackUsageCost12Months:0,analysisCost12Months:0,isCarriedForwardC0:true,lastShipDate:last,isRetiredFromFutureSnapshots:false});
  }
  return {rows:rows.map((r,i)=>({...r,rank:i+1})),currentRowCount:analysis.rows.length,carriedForwardCount:rows.length-analysis.rows.filter(r=>r.abcClass).length,retiredExcludedCount,unresolvedCount:analysis.rows.filter(r=>r.resolutionError).length};
}
export function createAbcSnapshot(db,analysis) {
  requireVerified(db);const candidate=snapshotCandidate(db,analysis);
  if(candidate.unresolvedCount||analysis.issues.some(i=>i.blocksActions)||!candidate.rows.length)abcFail('Resolve missing source data and ambiguous parts before locking.');
  const snapshot={id:id(),label:`Locked ABC ${analysis.today}`,costBasis:'stackCost',createdAt:now(),calculationDate:analysis.today,sourceStatus:analysis.sourceStatus,sourceDigest:digest(analysis.rows)};
  return transaction(db,()=>{insertSnapshot(db,snapshot,candidate.rows);db.prepare("INSERT OR REPLACE INTO abc_settings VALUES('activeSnapshot',?)").run(snapshot.id);return snapshot;});
}
export function abcQueuePreview(db,rows,tab,mode,today,issues=[],{locked=false}={}) {
  if(!['standard','outsourced'].includes(tab)||!['reorderPoint','belowSafetyStock'].includes(mode))abcFail('Invalid ABC queue scope/mode.');
  if(issues.some(i=>i.blocksActions))abcFail('Resolve missing or invalid source values before queue injection.');
  const session=activeSession(db);if(!session)abcFail('Build an active queue first.');
  const actions=[],skipped=[],targets=new Map();
  for(const row of rows.filter(r=>Boolean(r.isOutsourced)===(tab==='outsourced'))){
    if(row.blocksActions||issues.some(i=>i.blocksActions)){skipped.push({partNumber:row.partNumber,reason:row.resolutionError||'Invalid or missing source values.'});continue;}
    if(!row.abcClass||!isAbcQueueInjectionEligible(row,mode))continue;
    const safety=Math.max(row.safetyStock-(row.availableSupply+row.onOrder),0);
    let target=Math.ceil(Math.max(row.reorderPoint+safety,0));
    if((row.plants??[]).some(p=>/juarez|jplant|tomah|windom|^(?:1002|1006|1029|1030|1035)$/i.test(p)))target=Math.max(target,100);
    if(target>0)targets.set(JSON.stringify([row.itemId,row.bomId,row.revisionId]),{row,target});
  }
  const existing=db.prepare("SELECT * FROM queue_rows WHERE session_id=? AND status='ACTIVE'").all(session.id);
  const byIdentity=new Map(existing.map(r=>[r.identity_key,r]));
  const forecast=locked?lockedAbcForecastDates(db,today,new Map([...targets.values()].map(({row})=>[row.itemId,row]))):null;
  for(const [identity,{row,target}] of targets){const old=byIdentity.get(identity),data=old?JSON.parse(old.data):null;
    const own=old?db.prepare('SELECT quantity,source FROM queue_demands WHERE row_id=?').all(old.id).filter(d=>{const s=JSON.parse(d.source);return s.kind==='abc'&&s.scope===tab;}).reduce((a,d)=>a+d.quantity,0):0;
    const base=Math.max(0,(data?.quantity??0)-own),supplement=Math.max(target-base,0);
    const existingDate=!forecast&&old?db.prepare('SELECT min(first_need) date FROM queue_demands WHERE row_id=?').get(old.id).date:null;
    const schedule=forecast?(forecast.dates.get(row.itemId)??forecast.fallback):{firstNeedDate:existingDate??today,dateFallback:!existingDate};
    actions.push({partNumber:row.partNumber,identity,rowId:old?.id??null,itemId:row.itemId,bomId:row.bomId,revisionId:row.revisionId,previousQuantity:data?.quantity??0,quantity:base+supplement,supplement,target,...schedule,plants:(row.plants??[]).join(' | '),abcClass:row.abcClass,reorderPoint:row.reorderPoint,safetyStock:row.safetyStock});
  }
  // Replacing a scope also removes its obsolete active supplements, never manual demand.
  const blockedParts=new Set(skipped.map(r=>abcKey(r.partNumber)));
  for(const old of existing){if(targets.has(old.identity_key))continue;const data=JSON.parse(old.data);if(blockedParts.has(abcKey(data.partNumber)))continue;const demands=db.prepare('SELECT quantity,source FROM queue_demands WHERE row_id=?').all(old.id);const own=demands.filter(d=>{const s=JSON.parse(d.source);return s.kind==='abc'&&s.scope===tab;}).reduce((a,d)=>a+d.quantity,0);
    if(own)actions.push({partNumber:data.partNumber,rowId:old.id,identity:old.identity_key,previousQuantity:data.quantity,quantity:Math.max(0,data.quantity-own),supplement:0,remove:true});
  }
  return {sessionId:session.id,sessionVersion:session.version,tab,mode,today,actions,skipped};
}
export function applyAbcQueue(db,preview,requestId,token) {
  requireVerified(db);if(typeof requestId!=='string'||requestId.length<16)abcFail('A request ID is required.');
  return transaction(db,()=>{
    const prior=db.prepare('SELECT * FROM queue_requests WHERE request_key=?').get(requestId),payload=digest(preview);
    if(prior){if(prior.action!=='abc'||prior.payload!==payload)abcFail('Request ID conflict.',409);return JSON.parse(prior.response);}
    const session=activeSession(db);if(session?.id!==preview.sessionId||session.version!==preview.sessionVersion)abcFail('The queue changed. Preview again.',409);
    const createdRowIds=new Map();
    for(const a of preview.actions){
      if(a.rowId){for(const d of db.prepare('SELECT id,source FROM queue_demands WHERE row_id=?').all(a.rowId)){const s=JSON.parse(d.source);if(s.kind==='abc'&&s.scope===preview.tab)db.prepare('DELETE FROM queue_demands WHERE id=?').run(d.id);}
        const old=db.prepare('SELECT data FROM queue_rows WHERE id=?').get(a.rowId),data=JSON.parse(old.data);data.quantity=a.quantity;
        if(a.quantity<=0){db.prepare("UPDATE queue_rows SET status='CLEARED',version=version+1 WHERE id=?").run(a.rowId);continue;}
        const remaining=db.prepare('SELECT first_need FROM queue_demands WHERE row_id=? ORDER BY first_need').all(a.rowId).map(d=>d.first_need);data.firstNeedDate=[...remaining,...(a.supplement?[a.firstNeedDate]:[])].sort()[0]??data.firstNeedDate;
        db.prepare('UPDATE queue_rows SET data=?,version=version+1 WHERE id=?').run(JSON.stringify(data),a.rowId);
        if(a.supplement>0)db.prepare('INSERT INTO queue_demands VALUES(?,?,?,?,?,?,?)').run(id(),session.id,a.rowId,a.supplement,a.firstNeedDate,JSON.stringify({kind:'abc',key:requestId,scope:preview.tab,mode:preview.mode,abcClass:a.abcClass,reorderPoint:a.reorderPoint,safetyStock:a.safetyStock,target:a.target,itemId:a.itemId,bomId:a.bomId,revisionId:a.revisionId,plant:a.plants}),now());
      }else if(a.supplement>0){const result=appendDemand(db,session,{...a,quantity:a.supplement,plant:a.plants,source:{kind:'abc',key:requestId,scope:preview.tab,mode:preview.mode,abcClass:a.abcClass,reorderPoint:a.reorderPoint,safetyStock:a.safetyStock,target:a.target}});createdRowIds.set(a.identity,result.rowId);}
      const annotatedRowId=a.rowId??createdRowIds.get(a.identity);
      if(annotatedRowId&&!a.remove){const stored=db.prepare('SELECT data FROM queue_rows WHERE id=?').get(annotatedRowId),data=JSON.parse(stored.data);data.abc={abcClass:a.abcClass,reorderPoint:a.reorderPoint,safetyStock:a.safetyStock,target:a.target,scope:preview.tab,mode:preview.mode,calculationDate:preview.today};data.unavailableFields=(data.unavailableFields??[]).filter(f=>!['ABC classification','WIP','Safety Stock','Reorder Point'].includes(f));db.prepare('UPDATE queue_rows SET data=? WHERE id=?').run(JSON.stringify(data),annotatedRowId);}
    }
    db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(session.id);
    const result={changed:preview.actions.length,skipped:preview.skipped.length,...(token?{token}:{})};db.prepare('INSERT INTO queue_requests VALUES(?,?,?,?)').run(requestId,'abc',payload,JSON.stringify(result));return result;
  });
}
export function captureAbcKpis(db,analysis,requested) {
  requireVerified(db);const locked=lockedAnalysis(db,analysis,requested);if(!locked.snapshot)abcFail('Select a Locked ABC snapshot first.');
  if(!locked.rows.some(r=>r.inventoryAvailable))abcFail('Import valid current inventory before KPI capture.');
  return transaction(db,()=>['standard','outsourced'].map(scope=>{
    const row={id:id(),dateKey:analysis.today,scope,calculationBasis:'physicalOnHand',capturedAt:now(),sourceLabel:`Dashboard capture from ${locked.snapshot.label}`,sourceSnapshotId:locked.snapshot.id};
    for(const c of ['A','B','C']){const values=locked.rows.filter(r=>Boolean(r.isOutsourced)===(scope==='outsourced')&&r.abcClass===c&&!r.isHeld);row[c.toLowerCase()+'BelowSafety']=values.filter(r=>r.inventoryAvailable&&r.onHand<r.safetyStock).length;row[c.toLowerCase()+'WithoutWip']=values.filter(r=>r.inventoryAvailable&&r.onHand<r.safetyStock&&r.onOrder<=0).length;}
    row.unavailableInventoryCount=locked.rows.filter(r=>!r.isHeld&&r.abcClass!=='C0'&&Boolean(r.isOutsourced)===(scope==='outsourced')&&!r.inventoryAvailable).length;
    const existing=db.prepare('SELECT id FROM abc_kpis WHERE date_key=? AND scope=? AND basis=?').get(analysis.today,scope,'physicalOnHand');if(existing)row.id=existing.id;
    db.prepare('INSERT INTO abc_kpis VALUES(?,?,?,?,?) ON CONFLICT(date_key,scope,basis) DO UPDATE SET data=excluded.data').run(row.id,row.dateKey,scope,row.calculationBasis,JSON.stringify(row));return row;
  }));
}
const csvCell=v=>{const s=v==null?'':String(v);return /[",\r\n]/.test(s)?`"${s.replaceAll('"','""')}"`:s;};
export const csvTable=(headers,rows)=>'\uFEFF'+[headers,...rows].map(r=>r.map(csvCell).join(',')).join('\r\n')+'\r\n';
export function abcExport(db,rows,tab,mode,scope='full') {
  const values=rows.filter(r=>Boolean(r.isOutsourced)===(tab==='outsourced'));
  if(mode==='costing')return buildCostingCsv(values.map(r=>{
    const row={...r,averageCost:r.costSource==='stackCost'?null:r.unitCost,avgCostTotal12Months:r.usageCost12Months??null,stackCostTotal12Months:r.stackUsageCost12Months??null};
    for(const field of ['material','overlay','laminate','premask','selectiveAdhesive','liner']){row[field+'Rate']??=null;row[field+'CostPerUnit']=row.unitSqFt!=null&&row[field+'Rate']!=null?row.unitSqFt*row[field+'Rate']:null;}
    return row;
  }));
  if(mode==='art-memo'){
    const parts=db.prepare('SELECT item_id,upc_code,art_memo FROM items').all().map(r=>({internalId:r.item_id,upcCode:r.upc_code,artMemo:r.art_memo}));
    const selected=selectRunningAbcArtMemoExportRows(values,parts,scope);
    const unmatched=selected.filter(r=>!r.internalId||!r.upcCode);if(unmatched.length)abcFail('Some locked parts lack item identities. Resolve these before exporting Art Memo updates.');
    // The JIT helper removes obsolete tags from items outside the locked baseline;
    // apply that behavior only within the requested Standard/Outsourced scope.
    const allowed=new Set(db.prepare('SELECT * FROM items').all().filter(r=>{const out=/^(?:yes|true|t|1|outsourced)$/i.test(r.outsourced??'')||/OUTSOURCED/i.test(r.art_memo??'');return out===(tab==='outsourced');}).map(r=>r.item_id));
    return buildRunningAbcArtMemoCsv(selected.filter(r=>allowed.has(r.internalId)));
  }
  let output=values;
  if(['produce','expedite'].includes(mode))output=values.filter(r=>!r.isHeld&&!r.blocksActions&&r.abcClass&&r.abcClass!=='C0'&&r.availableSupply<r.safetyStock&&(mode==='expedite'?r.onOrder>0:r.onOrder<=0));
  const headers=['Rank','Status','Class','Part','NetSuite Part','Plants','Description','Material','Art Memo','Stack Cost','Shipped 12M','Orders 12M','Peak Order Qty 12M','Avg Shipped / Week','Yearly Plan','12M Usage Cost','On Hand','Open Orders','Net Available','WIP','Coverage %','Reorder Point','Safety Stock','Shortage','References','First Need','Warnings'];
  const firstNeeds=new Map();for(const r of db.prepare("SELECT data FROM queue_rows WHERE status='ACTIVE'").all()){const d=JSON.parse(r.data);const key=abcKey(d.partNumber);if(d.firstNeedDate&&(!firstNeeds.has(key)||d.firstNeedDate<firstNeeds.get(key)))firstNeeds.set(key,d.firstNeedDate);}
  if(['produce','expedite'].includes(mode)) {
    const whole=v=>new Intl.NumberFormat('en-US',{maximumFractionDigits:0}).format(v??0);
    return csvTable(['Class','Part Number','First Need','Work Orders / Combos','On Hand','Open Orders','Net Available','WIP','Reorder Point','Safety Stock','Shortage'],output.map(r=>[r.abcClass,r.partNumber,firstNeeds.get(abcKey(r.partNumber))??'',(r.references??[]).join('; '),...['onHand','openOrders','availableSupply','onOrder','reorderPoint','safetyStock','shortageQty'].map(k=>whole(r[k]))]));
  }
  if(mode==='costing')headers.push('Label Length','Label Width','Area Sq Ft','Total Sq Ft Rate','Component Rates');
  return csvTable(headers,output.map(r=>{
    const result=[r.rank,r.isHeld?'Hold':r.resolutionError?'Needs Review':r.abcClass==='C0'?'C0':'Active',r.abcClass,r.partNumber,r.netSuitePart,(r.plants??[]).join(' | '),r.description,r.material,r.artMemo,r.stackCostPerUnit,r.shippedTotal12Months,r.orderCount12Months,r.peakOrderQuantity12Months,r.averageShippedPerWeek12Months,r.yearlyPlanTotal,r.analysisCost12Months,r.onHand,r.openOrders,r.availableSupply,r.onOrder,r.coveragePct,r.reorderPoint,r.safetyStock,r.shortageQty,(r.references??[]).join(' | '),firstNeeds.get(abcKey(r.partNumber)),(r.warnings??[]).join(' | ')];
    if(mode==='costing')result.push(r.labelLength,r.labelWidth,r.unitSqFt,r.totalSqFtRate,JSON.stringify(r.costRates??[]));return result;
  }));
}
