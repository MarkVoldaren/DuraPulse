import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { digest,migrationRecords } from '../server/abc-store.js';

const [database,transfer,url]=process.argv.slice(2);
if(!database||!transfer)throw new Error('Usage: node scripts/verify-abc-migration.mjs DATABASE TRANSFER.json [APP_URL]');
const pkg=JSON.parse(readFileSync(transfer,'utf8'));migrationRecords(pkg);
const db=new DatabaseSync(database,{readOnly:true});
try{
  let mismatches=0;
  for(const snapshot of pkg.data.snapshots)for(const row of snapshot.rows){
    const stored=db.prepare('SELECT original,data FROM abc_snapshot_rows WHERE id=?').get(row.id);
    if(!stored||digest(JSON.parse(stored.original))!==digest(row)||digest(JSON.parse(stored.data))!==digest(row.rowData))mismatches++;
  }
  console.log(JSON.stringify({expected:pkg.counts,snapshotRows:db.prepare('SELECT count(*) n FROM abc_snapshot_rows').get().n,frozenValueMismatches:mismatches,holds:db.prepare("SELECT count(*) n FROM abc_state WHERE kind='holds'").get().n,notes:db.prepare('SELECT count(*) n FROM abc_notes').get().n,kpis:db.prepare('SELECT count(*) n FROM abc_kpis').get().n,enabled:db.prepare("SELECT value FROM abc_settings WHERE key='migrationVerified'").get()?.value==='true'}));
  if(mismatches)throw new Error('Locked ABC reconciliation failed.');
}finally{db.close();}
if(url)for(const path of ['/api/abc-analysis','/api/locked-abc','/api/toro-production-planning']){
  const response=await fetch(url+path),data=await response.json();
  if(!response.ok)throw new Error(`${path}: ${response.status}`);
  console.log(JSON.stringify({path,status:response.status,rows:data.rows?.length,planningRows:data.rowCount,enabled:data.enabled,unresolved:data.rows?.filter(r=>r.resolutionError).length}));
}
