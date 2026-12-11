import express from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { chicagoDate } from '../shared/sales-dates.js';
import { createAbcSchema,abcFail,abcKey,digest,selectedSnapshot,snapshotList,migrationPreview,importMigration,setPartState } from './abc-store.js';
import { abcAnalysis,lockedAnalysis,abcFingerprint,saveAbcSelection } from './abc-analysis.js';
import { verifyAbcPassword,requireVerified,snapshotCandidate,createAbcSnapshot,abcQueuePreview,applyAbcQueue,captureAbcKpis,abcExport } from './abc-operations.js';
import { parsePlanning,replacePlanning,planningStatus } from './abc-planning.js';
import { transaction,id,now } from './queue-database.js';
import { partChoices } from './queue-parts.js';
import { backfillStockHealthScreenshots, executiveStockHealth, recentWeeklyStockHealth, seedDecemberStockHealth } from './executive-stock-health.js';

const handler=fn=>async(req,res,next)=>{try{await fn(req,res);}catch(e){if(e.status)res.status(e.status).json({error:e.message});else next(e);}};
const upload=(field,limit=25)=>{const middleware=multer({storage:multer.memoryStorage(),limits:{files:1,fields:0,fileSize:limit*1024*1024}}).single(field);return(req,res,next)=>middleware(req,res,e=>{if(e)return res.status(e.code==='LIMIT_FILE_SIZE'?413:400).json({error:e.code==='LIMIT_FILE_SIZE'?`Maximum file size is ${limit} MiB.`:`Upload one ${field} file.`});if(!req.file)return res.status(400).json({error:`Select a ${field} file.`});next();});};
function publicAnalysis(a){const {attributes,live,...data}=a;return data;}
export function addAbcRoutes(app,db,writeAccess,clock=()=>new Date()) {
  createAbcSchema(db);
  backfillStockHealthScreenshots(db);
  seedDecemberStockHealth(db, clock());
  const previews=new Map();const today=()=>chicagoDate(clock());
  const get=(path,fn)=>app.get(path,handler(fn));
  const post=(path,...fn)=>app.post(path,writeAccess,express.json({limit:'1mb'}),...fn.map(f=>handler(f)));
  // Migration rechecks the target for conflicts inside the import transaction.
  // Live forecasts and inventory are not inputs to a Locked ABC transfer.
  function token(kind,data,extra={}) {if(previews.size>30)previews.delete(previews.keys().next().value);const key=randomUUID(),date=today();previews.set(key,{kind,data,extra,date,fingerprint:kind==='migration'?null:abcFingerprint(db,date,extra),expires:Date.now()+30*60000});return key;}
  function consume(key,kind){const p=previews.get(key);if(!p||p.kind!==kind||p.expires<Date.now()||p.date!==today()||(p.fingerprint!==null&&p.fingerprint!==abcFingerprint(db,today(),p.extra)))abcFail('Preview expired or source data changed. Preview again.',409);return p;}
  function dataFor(req){const analysis=abcAnalysis(db,today());return {analysis,locked:lockedAnalysis(db,analysis,req.query.snapshotId)};}
  get('/api/executive-stock-health',(_req,res)=>{
    res.set('Cache-Control','no-store').json({
      ...executiveStockHealth(db),
      weeks: recentWeeklyStockHealth(db, clock()),
    });
  });
  get('/api/toro-production-planning',(req,res)=>res.json(planningStatus(db)));
  app.post('/api/toro-production-planning/import',writeAccess,upload('planning'),handler((req,res)=>res.json(replacePlanning(db,parsePlanning(req.file),req.file.originalname))));
  get('/api/toro-production-planning/rows',(req,res)=>res.json({rows:db.prepare('SELECT data FROM abc_planning ORDER BY row_id').all().map(r=>JSON.parse(r.data))}));
  get('/api/abc-analysis',(req,res)=>{const {analysis,locked}=dataFor(req);const classes=new Map(locked.rows.map(r=>[abcKey(r.partNumber),r.abcClass]));res.json({...publicAnalysis(analysis),rows:analysis.rows.map(r=>({...r,lockedClass:classes.get(abcKey(r.partNumber))??null})),snapshots:snapshotList(db),activeSnapshot:locked.snapshot,enabled:db.prepare("SELECT value FROM abc_settings WHERE key='migrationVerified'").get()?.value!=='false'});});
  get('/api/locked-abc',(req,res)=>{const {analysis,locked}=dataFor(req);res.json({...publicAnalysis(analysis),...locked,snapshots:snapshotList(db),enabled:db.prepare("SELECT value FROM abc_settings WHERE key='migrationVerified'").get()?.value!=='false',migrationReport:JSON.parse(db.prepare("SELECT value FROM abc_settings WHERE key='migrationReport'").get()?.value??'null')});});
  get('/api/abc-analysis/choices',(req,res)=>{const key=abcKey(req.query.part);res.json({items:db.prepare('SELECT item_id FROM items WHERE upper(trim(upc_code))=? ORDER BY item_id').all(key).map(r=>partChoices(db,r.item_id)),saved:db.prepare('SELECT * FROM abc_selections WHERE part_key=?').get(key)??null});});
  post('/api/abc-analysis/selection',(req,res)=>res.json(saveAbcSelection(db,req.body.partNumber,req.body)));
  post('/api/locked-abc/activate',(req,res)=>{requireVerified(db);if(!selectedSnapshot(db,req.body.snapshotId))abcFail('Snapshot not found.',404);db.prepare("INSERT OR REPLACE INTO abc_settings VALUES('activeSnapshot',?)").run(req.body.snapshotId);res.json({activeSnapshot:req.body.snapshotId});});
  post('/api/locked-abc/snapshot/preview',(req,res)=>{requireVerified(db);const a=abcAnalysis(db,today()),candidate=snapshotCandidate(db,a),sourceDigest=digest(a.rows),duplicate=snapshotList(db).some(s=>s.metadata.sourceDigest===sourceDigest);res.json({...candidate,rows:undefined,issues:a.issues,sourceStatus:a.sourceStatus,costBasis:'stackCost',duplicate,token:token('snapshot',{sourceDigest,duplicate})});});
  post('/api/locked-abc/snapshot',(req,res)=>{verifyAbcPassword(req.body.password);const p=consume(req.body.token,'snapshot');if(p.data.duplicate&&!req.body.acknowledgeDuplicate)abcFail('This data already has a locked snapshot. Explicitly acknowledge the duplicate.',409);res.json(createAbcSnapshot(db,abcAnalysis(db,today())));});
  post('/api/locked-abc/state',(req,res)=>{requireVerified(db);const {kind,partNumber,enabled,reason}=req.body;if(!['holds','retirements'].includes(kind)||typeof partNumber!=='string'||!abcKey(partNumber)||typeof enabled!=='boolean'||typeof (reason??'')!=='string')abcFail('Invalid ABC state.');const s=selectedSnapshot(db,req.body.snapshotId);if(!s||!db.prepare('SELECT 1 FROM abc_snapshot_rows WHERE snapshot_id=? AND part_key=?').get(s.id,abcKey(partNumber)))abcFail('Part not found in the selected snapshot.',404);res.json(setPartState(db,kind,partNumber,enabled,(reason??'').slice(0,10000)));});
  get('/api/locked-abc/notes',(req,res)=>{const snapshot=selectedSnapshot(db,req.query.snapshotId);res.json({notes:snapshot?db.prepare('SELECT data FROM abc_notes WHERE snapshot_id=?').all(snapshot.id).map(r=>JSON.parse(r.data)):[]});});
  post('/api/locked-abc/notes',(req,res)=>{requireVerified(db);const snapshot=selectedSnapshot(db,req.body.snapshotId),key=abcKey(req.body.partNumber);if(!snapshot||!db.prepare('SELECT 1 FROM abc_snapshot_rows WHERE snapshot_id=? AND part_key=?').get(snapshot.id,key)||typeof req.body.note!=='string'||req.body.note.length>10000)abcFail('Invalid priority note.');const prior=db.prepare('SELECT id FROM abc_notes WHERE snapshot_id=? AND part_key=?').get(snapshot.id,key);const value={id:prior?.id??id(),snapshotId:snapshot.id,partNumber:req.body.partNumber,note:req.body.note,updatedAt:now()};db.prepare('INSERT INTO abc_notes VALUES(?,?,?,?) ON CONFLICT(snapshot_id,part_key) DO UPDATE SET data=excluded.data').run(value.id,snapshot.id,key,JSON.stringify(value));res.json(value);});
  get('/api/locked-abc/kpis',(req,res)=>res.json({history:db.prepare('SELECT data FROM abc_kpis ORDER BY date_key,scope,basis').all().map(r=>JSON.parse(r.data))}));
  post('/api/locked-abc/kpis/capture',(req,res)=>res.json({observations:captureAbcKpis(db,abcAnalysis(db,today()),req.body.snapshotId)}));
  for(const [base,isLocked] of [['/api/abc-analysis',false],['/api/locked-abc',true]]){
    get(`${base}/export`,(req,res)=>{const {analysis,locked}=dataFor(req),mode=req.query.mode??'table',tab=req.query.tab??'standard';if(!['table','costing','produce','expedite','art-memo'].includes(mode)||!['standard','outsourced'].includes(tab)||mode==='art-memo'&&!isLocked)abcFail('Invalid export.');if(isLocked&&!locked.snapshot)abcFail('No locked snapshot.',404);if(['produce','expedite','art-memo'].includes(mode)){requireVerified(db);if(analysis.issues.some(i=>i.blocksActions))abcFail('Resolve missing/invalid current source data before operational exports.');}res.type('text/csv').attachment(`${isLocked?'locked-abc':'abc'}-${tab}-${mode}.csv`).send(abcExport(db,isLocked?locked.rows:analysis.rows,tab,mode,req.query.scope??'full'));});
    post(`${base}/queue/preview`,(req,res)=>{requireVerified(db);const a=abcAnalysis(db,today()),locked=lockedAnalysis(db,a,req.body.snapshotId);if(isLocked&&!locked.snapshot)abcFail('Select a locked snapshot first.');const p=abcQueuePreview(db,isLocked?locked.rows:a.rows,req.body.tab??'standard',req.body.mode??'reorderPoint',a.today,a.issues,{locked:isLocked});res.json({...p,token:token('queue',p)});});
    post(`${base}/queue/apply`,(req,res)=>{const existing=db.prepare('SELECT * FROM queue_requests WHERE request_key=?').get(req.body.requestId??'');if(existing){if(existing.action!=='abc'||JSON.parse(existing.response).token!==req.body.token)abcFail('Request ID conflict.',409);return res.json(JSON.parse(existing.response));}const p=consume(req.body.token,'queue');res.json(applyAbcQueue(db,p.data,req.body.requestId,req.body.token));});
  }
  app.post('/api/locked-abc/migration/preview',writeAccess,upload('transfer',128),handler((req,res)=>{let pkg;try{pkg=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(req.file.buffer));}catch{abcFail('Expected a UTF-8 JSON transfer package.');}const preview=migrationPreview(db,pkg);res.json({...preview,token:token('migration',pkg)});}));
  post('/api/locked-abc/migration/import',(req,res)=>{const p=consume(req.body.token,'migration');res.json(importMigration(db,p.data));});
  post('/api/locked-abc/migration/enable',(req,res)=>{verifyAbcPassword(req.body.password);const report=JSON.parse(db.prepare("SELECT value FROM abc_settings WHERE key='migrationReport'").get()?.value??'null');if(!report?.reconciled)abcFail('Import and reconcile the transfer first.');db.prepare("INSERT OR REPLACE INTO abc_settings VALUES('migrationVerified','true')").run();res.json({enabled:true,report});});
}
