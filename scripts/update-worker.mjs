import { readFileSync } from 'node:fs';
import { runRecoveryJob, runUpdateJob } from '../lib/update-manager.mjs';
try{
  const plan=JSON.parse(readFileSync(process.argv[2],'utf8'));
  if(plan?.kind==='recover-install')await runRecoveryJob(plan);
  else await runUpdateJob(plan);
}
catch{process.exitCode=1;}
