import { createRequire } from 'node:module';
import { resolve,dirname } from 'node:path';
import { mkdirSync,writeFileSync,existsSync } from 'node:fs';
import { packageChecksum } from '../server/abc-store.js';

const root=resolve(process.argv[2]??'../JITFormat Web App'),output=resolve(process.argv[3]??'data/jitformat-abc-transfer.json');
if(existsSync(resolve(root,'.env')))process.loadEnvFile(resolve(root,'.env'));
const {PrismaClient}=createRequire(resolve(root,'package.json'))('@prisma/client');
const prisma=new PrismaClient({log:['error']});
try{
  const data=await prisma.$transaction(async tx=>{
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    return {
      snapshots:await tx.runningAbcSnapshot.findMany({orderBy:[{createdAt:'asc'},{id:'asc'}],include:{rows:{orderBy:{rowIndex:'asc'}}}}),
      holds:await tx.abcPartHold.findMany({orderBy:{id:'asc'}}),
      retirements:await tx.abcPartRetirement.findMany({orderBy:{id:'asc'}}),
      notes:await tx.buildPriorityNote.findMany({orderBy:{id:'asc'}}),
      kpis:await tx.runningAbcKpiObservation.findMany({orderBy:{id:'asc'}}),
    };
  },{isolationLevel:'RepeatableRead',timeout:120000});
  const pkg=JSON.parse(JSON.stringify({format:'durapulse-jitformat-abc',version:1,source:'jitformat-web-app',exportedAt:new Date().toISOString(),counts:{...Object.fromEntries(Object.entries(data).map(([k,v])=>[k,v.length])),rows:data.snapshots.reduce((n,s)=>n+s.rows.length,0)},data}));
  pkg.checksum=packageChecksum(pkg);mkdirSync(dirname(output),{recursive:true});writeFileSync(output,JSON.stringify(pkg));
  console.log(JSON.stringify({output,counts:pkg.counts,checksum:pkg.checksum}));
}finally{await prisma.$disconnect();}
