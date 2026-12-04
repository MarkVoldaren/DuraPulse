import { readFileSync,mkdirSync } from 'node:fs';
import { resolve,dirname } from 'node:path';
import { backup } from 'node:sqlite';
import { openDatabase,getSummary } from '../server/database.js';
import { createApp } from '../server/app.js';
import { datasets,readCsv } from '../server/import.js';
import { importMigration } from '../server/abc-store.js';
import { parsePlanning,replacePlanning } from '../server/abc-planning.js';
import { transaction } from '../server/queue-database.js';

const args=Object.fromEntries(process.argv.slice(2).reduce((a,v,i,all)=>i%2?a:[...a,[v,all[i+1]]],[]));
if(!args['--database'])throw new Error('Specify --database, with optional --items, --planning and --transfer file paths. A backup is always created first.');
const path=resolve(args['--database']),db=openDatabase(path);
try{
  const backupPath=path+'.before-abc-'+Date.now()+'.sqlite';mkdirSync(dirname(backupPath),{recursive:true});await backup(db,backupPath);console.log('Backup: '+backupPath);
  createApp(db,{serveStatic:false});
  if(args['--items']){
    const file={originalname:args['--items'],buffer:readFileSync(args['--items'])},rows=readCsv(file,datasets.itemMaster),columns=Object.keys(datasets.itemMaster.columns);
    transaction(db,()=>{db.exec('DELETE FROM items');const insert=db.prepare(`INSERT INTO items(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`);for(const r of rows)insert.run(...r);const summary=getSummary(db);summary.importedAt=new Date().toISOString();summary.counts.itemMaster=rows.length;summary.itemMasterFile=file.originalname;db.prepare('INSERT OR REPLACE INTO import_summary VALUES(1,?)').run(JSON.stringify(summary));});console.log('Items imported: '+rows.length);
  }
  if(args['--planning'])console.log(JSON.stringify(replacePlanning(db,parsePlanning({originalname:args['--planning'],buffer:readFileSync(args['--planning'])}),args['--planning'])));
  if(args['--transfer']){const result=importMigration(db,JSON.parse(readFileSync(args['--transfer'],'utf8')));console.log(JSON.stringify({counts:result.counts,conflicts:result.conflicts,existingRecords:result.existingRecords,report:result.report}));}
}finally{db.close();}
