import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../server/database.js';
import { createApp } from '../server/app.js';
import { applyAbcCostBasis } from '../shared/abc.js';
import { replaceDictionary } from '../server/dictionaries.js';
import { abcAnalysis,lockedAnalysis,monthsAfter,saveAbcSelection,numberValue } from '../server/abc-analysis.js';
import { packageChecksum,importMigration,migrationPreview,setPartState,digest,insertSnapshot } from '../server/abc-store.js';
import { stockHealth } from '../shared/executive-stock-health.js';
import { createAbcSnapshot,snapshotCandidate,abcQueuePreview,applyAbcQueue,captureAbcKpis,abcExport,verifyAbcPassword } from '../server/abc-operations.js';
import { parsePlanning,replacePlanning,planningHeaders } from '../server/abc-planning.js';
import { activeSession,queueState } from '../server/queue-database.js';
import { appendDemand } from '../server/queue-demand.js';
import { lockedAbcForecastDates } from '../server/queue-schedule.js';
import { parse } from 'csv-parse/sync';

const date='2026-11-22';
test('executive stock health uses the active locked targets and current physical inventory', async t => {
  const db = setup();
  const server = createApp(db, { serveStatic: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); db.close(); });
  const read = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/executive-stock-health`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const part = (partNumber, abcClass, safetyStock, reorderPoint = safetyStock + 1) =>
    ({ partNumber, abcClass, safetyStock, reorderPoint, onHand: 999, isOutsourced: false });
  const baseline = id => ({ id, label: id, createdAt: date, costBasis: 'stackCost' });
  const { weeks, ...empty } = await read();
  assert.deepEqual(empty, { baseline: null, itemImportedAt: null, rows: [] });
  insertSnapshot(db, baseline('first'), [
    part('0001', 'A', 10), part('0002', 'A', 0.25), part('0003', 'C0', 100),
    part('missing', 'B', 5), part('held', 'A', 20), part('duplicate', 'C', 12),
    part('blank', 'C', 1), part('no-pipeline', 'B', 4), part('invalid-wip', 'B', 0),
  ]);
  insertSnapshot(db, baseline('second'), [part('0001', 'A', 10.125, 10)]);
  const activate = db.prepare("INSERT OR REPLACE INTO abc_settings VALUES('activeSnapshot',?)");
  activate.run('first');
  assert.equal((await read()).itemImportedAt, null);
  const importedAt = '2026-11-23T14:00:00Z';
  db.prepare('INSERT INTO import_summary VALUES(1,?)').run(JSON.stringify({ importedAt }));
  setPartState(db, 'holds', 'held', true, 'test hold');
  const item = db.prepare('INSERT INTO items(item_id,upc_code,on_hand,on_order) VALUES(?,?,?,?)');
  item.run('d1', 'duplicate', '0', '0');
  item.run('d2', 'duplicate', '0', '0');
  item.run('b', 'blank', ' ', '0');
  item.run('n', 'no-pipeline', '0', '');
  item.run('i', 'invalid-wip', '0', 'invalid');
  const response = await read();
  assert.equal(response.itemImportedAt, importedAt);
  assert.equal(response.baseline.id, 'first');
  const health = stockHealth(response.rows);
  assert.deepEqual(health.byClass, {
    A: { atSafety: 1, below: 0, unavailable: 0 },
    B: { atSafety: 1, below: 1, unavailable: 1 },
    C: { atSafety: 0, below: 0, unavailable: 2 },
  });
  assert.deepEqual(health.exceptions.map(row => [row.partNumber, row.shortfall, row.onOrder]), [
    ['no-pipeline', 4, 0],
  ]);
  assert.equal(health.belowSafetyWithoutWip, 1);
  assert.equal(health.belowReorderWithoutWip, 2);
  assert.equal(response.rows.find(row => row.partNumber === 'invalid-wip').onOrder, null);
  assert(!response.rows.some(row => row.partNumber === '0002'));
  activate.run('second');
  const changed = stockHealth((await read()).rows);
  assert.equal(changed.belowSafetyWithoutWip, 1);
  assert.equal(changed.belowReorderWithoutWip, 0);
  assert.equal(changed.exceptions[0].shortfall, 0.125);
  db.exec("UPDATE items SET on_hand='11' WHERE item_id='1'");
  assert.equal(stockHealth((await read()).rows).atSafety, 1);
});
function setup(){const db=openDatabase(':memory:');createApp(db,{serveStatic:false,abcClock:()=>new Date('2026-11-22T18:00:00Z')});
  replaceDictionary(db,'material',[['Film','Material','V800'],['Lam','Laminate','V800'],['Missing','Overlay','Unknown']]);
  db.prepare('UPDATE material_cost_rates SET price_per_sq_ft=2 WHERE normalized_key=?').run('v800');
  const insert=db.prepare('INSERT INTO items(item_id,item_name,upc_code,description,label_length,label_width,colors,base_price,on_hand,on_order,outsourced,art_memo) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  for(const [id,part,stock,wip,type] of [['1','0001','10','0','Printed'],['2','0002','-5','20','Outsourced'],['3','0003','30','0','Printed']]){
    insert.run(id,part+'-1700',part,'Decal Rev A','12','12','Black','3',stock,wip,type,'Existing notes');
    db.prepare('INSERT INTO bom_connectors VALUES(?,?,?,?,?)').run(id,part,'b'+id,'BOM','Yes');
    for(const component of ['Film','Lam','Missing'])db.prepare('INSERT INTO bom_components(bom_id,revision_id,component_id,component_name) VALUES(?,?,?,?)').run('b'+id,'r1',component,component);
    db.prepare('INSERT INTO toro_ship_history VALUES(?,?,?,?,?,?)').run(part,date,'Windom',id==='3'?40:520, id==='3'?3:4,1);
  }
  db.prepare('INSERT INTO sales_orders(upc_code,quantity,quantity_fulfilled_received,status) VALUES(?,?,?,?)').run('0001','20','5','Pending Fulfillment');
  db.prepare('INSERT INTO sales_orders(upc_code,quantity,quantity_fulfilled_received,status) VALUES(?,?,?,?)').run('0001','999','0','Closed');
  db.prepare('INSERT INTO sales_orders_status VALUES(1,?,2)').run(date);
  db.prepare('INSERT INTO toro_demand VALUES(?,?,?,?)').run('0001','1002','2026-12-01',100);
  db.prepare('INSERT INTO toro_import_status VALUES(1,?,1,1)').run(date);
  return db;
}
function pkg(){const row={partNumber:'0001',abcClass:'B',rank:1,reorderPoint:123.4567890123,safetyStock:45.6789012345,unitCost:9.123456789,stackCostPerUnit:8.123456789,analysisCost12Months:999,shippedTotal12Months:4444,cumulativeShare:90,onHand:999,onOrder:0,openOrders:0,plants:['Windom'],isOutsourced:false};
  const value={format:'durapulse-jitformat-abc',version:1,source:'test-jit',exportedAt:'2026-11-22T00:00:00Z',counts:{snapshots:1,rows:1,holds:1,retirements:0,notes:1,kpis:1},data:{snapshots:[{id:'s1',label:'Original lock',costBasis:'averageCost',createdAt:'2026-08-01T00:00:00Z',rows:[{id:'sr1',snapshotId:'s1',rowIndex:4,tab:'standard',partNumber:'0001',abcClass:'B',reorderPoint:row.reorderPoint,safetyStock:row.safetyStock,rowData:row,references:['00001CO'],firstNeedDate:'11/01/2026',createdAt:'2026-08-01T00:00:00Z'}]}],holds:[{id:'h1',partNumber:'0001',normalizedPartNumber:'0001',isHeld:true,reason:'Original hold'}],retirements:[],notes:[{id:'n1',snapshotId:'s1',partNumber:'0001',note:'Original note'}],kpis:[{id:'k1',dateKey:'2026-08-01',scope:'standard',calculationBasis:'netAvailable',aBelowSafety:1,aWithoutWip:0,bBelowSafety:2,bWithoutWip:1,cBelowSafety:3,cWithoutWip:2}]}};value.checksum=packageChecksum(value);return value;}

test('ABC ranks cost shares, C0, tie quantities and calendar boundaries',()=>{
  assert.equal(numberValue('.75'),.75);assert.equal(numberValue('-.00012'),-.00012);assert.equal(numberValue('1,234.5'),1234.5);assert.equal(numberValue('NaN'),null);
  const rows=applyAbcCostBasis([{unitCost:0,stackCostPerUnit:1,shippedTotal12Months:80,orderCount12Months:4,onHand:0,openOrders:0},{unitCost:0,stackCostPerUnit:1,shippedTotal12Months:15,orderCount12Months:4,onHand:0,openOrders:0},{unitCost:0,stackCostPerUnit:1,shippedTotal12Months:5,orderCount12Months:4,onHand:0,openOrders:0},{unitCost:0,stackCostPerUnit:999,shippedTotal12Months:100,orderCount12Months:3,onHand:0,openOrders:0}],'stackCost');
  assert.deepEqual(rows.map(r=>r.abcClass),['A','B','C','C0']);assert.equal(rows[0].reorderPoint,80/52*8);assert.equal(rows[1].safetyStock,15/52*6);assert.equal(rows[3].reorderPoint,0);
  assert.equal(monthsAfter('2024-02-29',-12),'2023-02-28');assert.equal(monthsAfter('2026-01-31',1),'2026-02-28');
});
test('live sources use stack rates once, partial costs, source counts, open quantities and unadjusted inventory',()=>{
  const db=setup();try{const a=abcAnalysis(db,date),row=a.rows.find(r=>r.partNumber==='0001');assert.equal(row.stackCostPerUnit,2);assert.equal(row.openOrders,15);assert.equal(row.onHand,10);assert.equal(row.availableSupply,-5);assert.equal(row.onOrder,0);assert.equal(row.yearlyPlanTotal,100);assert(row.warnings.some(w=>w.includes('Missing rates')));assert.equal(a.rows.find(r=>r.partNumber==='0003').abcClass,'C0');assert.equal(a.rows.find(r=>r.partNumber==='0002').isOutsourced,true);
    db.prepare('INSERT INTO sales_orders(upc_code,quantity,quantity_fulfilled_received,status) VALUES(?,?,?,?)').run('0001','bad','0','Pending Fulfillment');assert(abcAnalysis(db,date).issues.some(i=>i.blocksActions));
    db.exec("UPDATE items SET outsourced='Unknown production method' WHERE item_id='1'");assert(abcAnalysis(db,date).rows.find(r=>r.partNumber==='0001').warnings.some(w=>w.includes('Review item classification')));
  }finally{db.close();}
});
test('ambiguous items and revisions require explicit selections and source changes invalidate them',()=>{
  const db=setup();try{db.exec("INSERT INTO items(item_id,item_name,upc_code) VALUES('extra','Extra','0001')");assert(abcAnalysis(db,date).rows.find(r=>r.partNumber==='0001').resolutionError);
    saveAbcSelection(db,'0001',{itemId:'1',bomId:'b1',revisionId:'r1'});assert.equal(abcAnalysis(db,date).rows.find(r=>r.partNumber==='0001').resolutionError,null);
    db.exec("UPDATE items SET on_hand='11' WHERE item_id='1'");assert.match(abcAnalysis(db,date).rows.find(r=>r.partNumber==='0001').resolutionError,/stale/);
  }finally{db.close();}
});
test('migration retains exact locked values and original rows, retries do not overwrite later state',()=>{
  const db=setup();try{const p=pkg();assert.equal(migrationPreview(db,p).conflicts.length,0);importMigration(db,p);const r=lockedAnalysis(db,abcAnalysis(db,date)).rows[0];assert.equal(r.reorderPoint,p.data.snapshots[0].rows[0].reorderPoint);assert.equal(r.stackCostPerUnit,2);assert.equal(r.lockedOriginal.stackCostPerUnit,8.123456789);assert.equal(r.onHand,10);assert.equal(r.openOrders,15);assert.equal(r.isHeld,true);assert.equal(db.prepare('SELECT row_index FROM abc_snapshot_rows').get().row_index,4);
    setPartState(db,'holds','0001',false,'Released locally');importMigration(db,p);assert.equal(lockedAnalysis(db,abcAnalysis(db,date)).rows[0].isHeld,false);
    const changed=structuredClone(p);changed.data.holds[0].reason='Changed source';changed.checksum=packageChecksum(changed);assert.throws(()=>importMigration(db,changed),/conflict/i);
    const damaged=structuredClone(p);damaged.data.snapshots[0].rows[0].rowData.safetyStock=1;assert.throws(()=>importMigration(db,damaged),/damaged/);
    const stored=db.prepare('SELECT original FROM abc_snapshot_rows').get();assert.equal(digest(JSON.parse(stored.original)),digest(p.data.snapshots[0].rows[0]));
  }finally{db.close();}
});
test('Locked ABC refreshes operational data for baseline members and shares explicit holds',()=>{
  const db=setup();try{
    const transfer=pkg();
    importMigration(db,transfer);
    db.exec("UPDATE abc_settings SET value='true' WHERE key='migrationVerified'");
    const second=createAbcSnapshot(db,abcAnalysis(db,date));
    db.exec(`UPDATE items SET description='Decal Rev B', on_hand='30', on_order='3' WHERE item_id='1';
      UPDATE material_cost_rates SET price_per_sq_ft=5 WHERE normalized_key='v800';
      UPDATE toro_demand SET quantity=12 WHERE customer_part_number='0001';
      UPDATE toro_ship_history SET quantity_total=60, source_row_count=6, plant_name='Tomah' WHERE part_number='0001';`);
    const read=(snapshotId='s1')=>lockedAnalysis(db,abcAnalysis(db,date),snapshotId).rows;
    const [row]=read();
    assert.deepEqual(read().map(r=>r.partNumber),['0001']);
    assert.equal(row.abcClass,'B');
    assert.equal(row.reorderPoint,123.4567890123);
    assert.equal(row.safetyStock,45.6789012345);
    assert.equal(row.description,'Decal Rev B');
    assert.equal(row.availableSupply,15);
    assert.equal(row.onOrder,3);
    assert.equal(row.yearlyPlanTotal,12);
    assert.equal(row.monthsCovered,1);
    assert.equal(row.stackCostPerUnit,5);
    assert.equal(row.materialRate,5);
    assert.equal(row.analysisCost12Months,300);
    assert.equal(row.shippedTotal12Months,60);
    assert.equal(row.orderCount12Months,6);
    assert.equal(row.peakOrderQuantity12Months,60);
    assert.equal(row.averageShippedPerWeek12Months,60/(365/7));
    assert.deepEqual(row.plants,['Tomah']);
    assert.equal(row.rank,2);
    const [csv]=parse(abcExport(db,read(),'standard','table'),{bom:true,columns:true});
    assert.equal(Number(csv['12M Usage Cost']),300);
    assert.equal(Number(csv['Safety Stock']),45.6789012345);
    assert.equal(read(second.id).find(r=>r.partNumber==='0001').holdReason,'Original hold');
    assert.equal(abcQueuePreview(db,read(),'standard','reorderPoint',date).actions.length,0);
    assert.equal(parse(abcExport(db,read(),'standard','expedite'),{bom:true}).length,1);
    assert.equal(captureAbcKpis(db,abcAnalysis(db,date),'s1')[0].bBelowSafety,0);

    setPartState(db,'holds','0001',false,'');
    assert.equal(read()[0].isHeld,false);
    assert.equal(read(second.id).find(r=>r.partNumber==='0001').isHeld,false);
    assert.equal(abcQueuePreview(db,read(),'standard','reorderPoint',date).actions.length,1);
    assert.equal(parse(abcExport(db,read(),'standard','expedite'),{bom:true}).length,2);
    assert.equal(captureAbcKpis(db,abcAnalysis(db,date),'s1')[0].bBelowSafety,1);

    appendDemand(db,activeSession(db),{itemId:'1',quantity:25,firstNeedDate:'2026-11-25',source:{kind:'manual',key:'manual1'}});
    db.exec("INSERT OR REPLACE INTO abc_settings VALUES('activeSnapshot','s1')");
    const [queued]=queueState(db,date).rows;
    assert.deepEqual(queued.lockedStock,{
      abcClass:'B',reorderPoint:row.reorderPoint,safetyStock:row.safetyStock,
      onHand:30,openOrders:15,availableSupply:15,onOrder:3,yearlyPlanTotal:12,
      reorderShortage:row.reorderPoint-18,safetyShortage:row.safetyStock-18,
    });
    assert.equal(queued.stockStatus,'SS');
    db.exec("UPDATE sales_orders SET quantity_fulfilled_received='20' WHERE status='Pending Fulfillment'");
    assert.equal(queueState(db,date).rows[0].lockedStock.openOrders,0);

    db.exec("UPDATE toro_ship_history SET ship_date='2024-01-01' WHERE part_number IN ('0001','0003')");
    const [inactive]=read();
    assert.equal(inactive.abcClass,'B');
    assert.equal(inactive.rank,null);
    assert.equal(inactive.shippedTotal12Months,0);
    assert.equal(inactive.orderCount12Months,0);
    assert.equal(inactive.analysisCost12Months,0);
    assert.deepEqual(inactive.plants,[]);
    assert.equal(read(second.id).find(r=>r.partNumber==='0003').abcClass,'C0');
    db.exec("INSERT INTO items(item_id,item_name,upc_code) VALUES('duplicate','Other','0001')");
    assert.match(read()[0].resolutionError,/ambiguous/);
    assert.equal(abcQueuePreview(db,read(),'standard','reorderPoint',date).actions.length,0);
  }finally{db.close();}
});
test('migration failures roll back every collection',()=>{
  const db=setup();try{db.exec("CREATE TRIGGER reject_kpi BEFORE INSERT ON abc_kpis BEGIN SELECT RAISE(ABORT,'forced failure'); END");assert.throws(()=>importMigration(db,pkg()),/forced failure/);assert.equal(db.prepare('SELECT count(*) n FROM abc_snapshots').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM abc_state').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM abc_migration_records').get().n,0);}finally{db.close();}
});
test('new locks use stack cost, C0 carry-forward and retirement without rewriting old snapshots',()=>{
  const db=setup();try{importMigration(db,pkg());db.exec("UPDATE abc_settings SET value='true' WHERE key='migrationVerified'");setPartState(db,'holds','0001',false,'');const snapshot=createAbcSnapshot(db,abcAnalysis(db,date));assert.equal(snapshot.costBasis,'stackCost');const original=db.prepare("SELECT data FROM abc_snapshot_rows WHERE snapshot_id='s1'").get().data;
    db.exec("DELETE FROM toro_ship_history WHERE part_number='0001'");let candidate=snapshotCandidate(db,abcAnalysis(db,date));const carry=candidate.rows.find(r=>r.partNumber==='0001');assert.equal(carry.abcClass,'C0');assert.equal(carry.reorderPoint,0);assert.equal(carry.safetyStock,0);assert.equal(carry.isCarriedForwardC0,true);
    setPartState(db,'retirements','0001',true,'');candidate=snapshotCandidate(db,abcAnalysis(db,date));assert(!candidate.rows.some(r=>r.partNumber==='0001'));assert.equal(db.prepare("SELECT data FROM abc_snapshot_rows WHERE snapshot_id='s1'").get().data,original);
  }finally{db.close();}
});
test('ABC supplements top up manual demand, repeat without inflation, remove obsolete supplements and retain export history',()=>{
  const db=setup();try{const session=activeSession(db);appendDemand(db,session,{itemId:'1',quantity:25,firstNeedDate:'2026-11-25',source:{kind:'manual',key:'manual1'}});
    const rows=abcAnalysis(db,date).rows;let preview=abcQueuePreview(db,rows,'standard','reorderPoint',date);assert.equal(preview.actions[0].target>=100,true);applyAbcQueue(db,preview,randomUUID());const qty=queueState(db).rows[0].quantity;assert(qty>25);
    preview=abcQueuePreview(db,rows,'standard','reorderPoint',date);applyAbcQueue(db,preview,randomUUID());assert.equal(queueState(db).rows[0].quantity,qty);
    setPartState(db,'holds','0001',true,'Stop');preview=abcQueuePreview(db,abcAnalysis(db,date).rows,'standard','reorderPoint',date);applyAbcQueue(db,preview,randomUUID());assert.equal(queueState(db).rows[0].quantity,25);assert.equal(db.prepare("SELECT count(*) n FROM queue_demands WHERE json_extract(source,'$.kind')='manual'").get().n,1);
  }finally{db.close();}
});
test('planning keeps leading-zero references, handles footer and rejects invalid updates atomically',()=>{
  const db=setup();try{const csv=planningHeaders.join(',')+'\nYes,11/20/2026,0001WO,00002CO,Toro,Item,0001,Decal,1,Print,1,100,0,Released,.2\nYes,11/20/2026,0002WO,- None -,Toro,Item,0001,Decal,1,Print,1,100,0,Released,0\nTotal,,,,,,,,,,200,,,,';
    const batch=parsePlanning({originalname:'planning.csv',buffer:Buffer.from(csv)});assert.equal(batch.rows.length,2);assert.equal(batch.skippedFooterCount,1);assert.equal(batch.rows[0].comboNumber,'00002CO');assert.equal(batch.rows[1].comboNumber,null);replacePlanning(db,batch,'planning.csv');assert.deepEqual(abcAnalysis(db,date).rows.find(r=>r.partNumber==='0001').references,['00002CO','0002WO']);assert.throws(()=>parsePlanning({originalname:'bad.csv',buffer:Buffer.from(csv.replace('11/20/2026','2/30/2026'))}),/Invalid Ship By/);
  }finally{db.close();}
});
test('physical stock KPIs preserve legacy history; CSV and memo exports use locked thresholds',()=>{
  const db=setup();try{importMigration(db,pkg());db.exec("UPDATE abc_settings SET value='true' WHERE key='migrationVerified'");setPartState(db,'holds','0001',false,'');captureAbcKpis(db,abcAnalysis(db,date));captureAbcKpis(db,abcAnalysis(db,date));assert.equal(db.prepare('SELECT count(*) n FROM abc_kpis').get().n,3);assert.equal(db.prepare("SELECT count(*) n FROM abc_kpis WHERE basis='netAvailable'").get().n,1);
    const locked=lockedAnalysis(db,abcAnalysis(db,date)),table=parse(abcExport(db,locked.rows,'standard','table'),{bom:true,columns:true});assert.equal(Number(table[0]['Reorder Point']),123.4567890123);
    const memo=abcExport(db,locked.rows,'standard','art-memo','incorrect');assert.match(memo,/Existing notes CLASSB SAFETY46 REORDER123/);
    verifyAbcPassword('secret','secret');assert.throws(()=>verifyAbcPassword('wrong','secret'),/Incorrect/);
  }finally{db.close();}
});
test('KPI capture can use known inventory without requiring BOM resolution; absent inventory is excluded',()=>{
  const db=setup();try{
    const p=pkg(),other=structuredClone(p.data.snapshots[0].rows[0]);other.id='sr2';other.partNumber='0002';other.rowIndex=5;other.rowData.partNumber='0002';p.data.snapshots[0].rows.push(other);p.counts.rows=2;p.checksum=packageChecksum(p);
    importMigration(db,p);db.exec("UPDATE abc_settings SET value='true' WHERE key='migrationVerified'");setPartState(db,'holds','0001',false,'');
    db.exec("DELETE FROM bom_connectors WHERE item_id='1'");const analysis=abcAnalysis(db,date),observations=captureAbcKpis(db,analysis);
    assert.equal(observations.find(r=>r.scope==='standard').bBelowSafety,1);
    db.exec("DELETE FROM items WHERE item_id='1'");const partial=captureAbcKpis(db,abcAnalysis(db,date));assert.equal(partial.find(r=>r.scope==='standard').bBelowSafety,0);assert.equal(partial.find(r=>r.scope==='standard').unavailableInventoryCount,1);
  }finally{db.close();}
});
test('queue preview refuses invalid global sources and keeps existing supplements for unresolved parts',()=>{
  const db=setup();try{
    const rows=abcAnalysis(db,date).rows;applyAbcQueue(db,abcQueuePreview(db,rows,'standard','reorderPoint',date),randomUUID());const before=queueState(db).rows[0].quantity;
    assert.throws(()=>abcQueuePreview(db,rows,'standard','reorderPoint',date,[{blocksActions:true}]),/invalid source/);
    db.exec("INSERT INTO items(item_id,item_name,upc_code) VALUES('duplicate','Other','0001')");const preview=abcQueuePreview(db,abcAnalysis(db,date).rows,'standard','reorderPoint',date);applyAbcQueue(db,preview,randomUUID());assert.equal(queueState(db).rows[0].quantity,before);
  }finally{db.close();}
});
test('Produce and Expedite CSV headers retain JITFormat operational layout',()=>{
  const db=setup();try{const csv=abcExport(db,abcAnalysis(db,date).rows,'standard','produce'),rows=parse(csv,{bom:true});assert.deepEqual(rows[0],['Class','Part Number','First Need','Work Orders / Combos','On Hand','Open Orders','Net Available','WIP','Reorder Point','Safety Stock','Shortage']);assert.equal(rows[1][1],'0001');}finally{db.close();}
});
test('Locked ABC schedules the first uncovered ship date, with weekday cap and fallback',()=>{
  const db=setup();try{
    db.exec("UPDATE items SET on_order='5' WHERE item_id='1'; DELETE FROM toro_demand");
    const demand=db.prepare('INSERT INTO toro_demand VALUES(?,?,?,?)');
    const rowsByItem=new Map([['1',abcAnalysis(db,date).rows.find(r=>r.itemId==='1')]]);
    const datesFor=(today=date)=>{
      const {dates,fallback}=lockedAbcForecastDates(db,today,rowsByItem);
      return dates.get('1')??fallback;
    };
    assert.deepEqual(datesFor(),{firstNeedDate:'2026-12-11',forecastDateReason:'noUncoveredRequirement'});
    demand.run('0001','1027','2026-11-26',15); // Exmark ships November 25.
    assert.equal(datesFor().forecastDateReason,'noUncoveredRequirement');
    demand.run('0001-1700','1002','2026-11-30',1); // Windom ships November 24.
    assert.deepEqual(datesFor(),{firstNeedDate:'2026-11-25',forecastPlant:'1027',forecastShipDate:'2026-11-25',forecastDateReason:'scheduled'});

    db.exec('DELETE FROM toro_demand');
    demand.run('0001','1027','2026-12-11',16);
    assert.deepEqual(datesFor('2026-11-19'),{firstNeedDate:'2026-12-09',forecastPlant:'1027',forecastShipDate:'2026-12-09',forecastDateReason:'scheduled'});
    db.exec("UPDATE toro_demand SET forecast_date='2026-12-18'");
    assert.deepEqual(datesFor(),{firstNeedDate:'2026-12-11',forecastPlant:'1027',forecastShipDate:'2026-12-16',forecastDateReason:'capped'});
    db.exec("UPDATE toro_demand SET forecast_date='2026-11-20'");
    assert.equal(datesFor().firstNeedDate,'2026-11-23');
    db.exec('DELETE FROM toro_import_status');
    assert.equal(datesFor().forecastDateReason,'noUncoveredRequirement');
  }finally{db.close();}
});

test('Locked ABC applies the previewed supplement date and retains earlier manual demand',async t=>{
  const db=setup();
  createAbcSnapshot(db,abcAnalysis(db,date));
  appendDemand(db,activeSession(db),{itemId:'1',quantity:5,firstNeedDate:'2026-11-23',source:{kind:'manual',key:'early'}});
  const server=createApp(db,{serveStatic:false,abcClock:()=>new Date('2026-11-22T18:00:00Z')}).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();db.close();});
  const post=(action,body)=>fetch('http://127.0.0.1:'+server.address().port+'/api/locked-abc/queue/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const preview=async mode=>{
    const response=await post('preview',{mode});
    assert.equal(response.status,200);
    return response.json();
  };
  const first=await preview('reorderPoint');
  db.exec("UPDATE toro_import_status SET importedAt='2026-11-22T19:00:00Z'");
  assert.equal((await post('apply',{token:first.token,requestId:randomUUID()})).status,409);
  const second=await preview('belowSafetyStock');
  const action=second.actions.find(a=>a.itemId==='1');
  assert.equal(action.firstNeedDate,'2026-11-24');
  assert.equal((await post('apply',{token:second.token,requestId:randomUUID()})).status,200);
  assert.equal(db.prepare("SELECT first_need FROM queue_demands WHERE json_extract(source,'$.kind')='abc'").get().first_need,action.firstNeedDate);
  assert.equal(queueState(db).rows[0].firstNeedDate,'2026-11-23');
});
test('HTTP preview tokens reject changed sources and queue retries replay',async t=>{
  const db=setup(),server=createApp(db,{serveStatic:false,abcClock:()=>new Date('2026-11-22T18:00:00Z')}).listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.close();server.closeAllConnections();db.close();});const base=`http://127.0.0.1:${server.address().port}`;
  const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  let result=await post('/api/abc-analysis/queue/preview',{tab:'standard',mode:'reorderPoint'});assert.equal(result.status,200);let preview=await result.json();db.exec("UPDATE items SET on_hand='11' WHERE item_id='1'");assert.equal((await post('/api/abc-analysis/queue/apply',{token:preview.token,requestId:randomUUID()})).status,409);
  preview=await(await post('/api/abc-analysis/queue/preview',{tab:'standard',mode:'reorderPoint'})).json();const request={token:preview.token,requestId:randomUUID()};result=await post('/api/abc-analysis/queue/apply',request);assert.equal(result.status,200);const first=await result.json();result=await post('/api/abc-analysis/queue/apply',request);assert.equal(result.status,200);assert.deepEqual(await result.json(),first);
});
