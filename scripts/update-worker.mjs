import { readFileSync } from 'node:fs';
import { runRecoveryJob, runUpdateJob, updateState } from '../lib/update-manager.mjs';
import { installationPaths, recoverInterruptedInstall, inspectPendingInstallRecovery } from '../lib/lifecycle.mjs';
try{
  if(process.argv[2]==='--watch-install'&&process.send){
    const paths=installationPaths(process.argv[3]);
    const expectedId=process.argv[4];
    const ended=new Promise(resolve=>process.once('disconnect',resolve));
    process.send('ready');
    await ended;
    // The parent's IPC pipe can close slightly before its PID and lock disappear.
    for(let n=0;n<50;n++){
      const pending=inspectPendingInstallRecovery(paths);
      if(!pending.needsRollback||pending.id!==expectedId)break;
      if(await recoverInterruptedInstall(paths,{expectedId})){
        updateState(paths.home,{status:'rolled-back',error:'已恢复中断的安装'});
        break;
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  }else{
    const plan=JSON.parse(readFileSync(process.argv[2],'utf8'));
    if(plan?.kind==='recover-install')await runRecoveryJob(plan);
    else await runUpdateJob(plan);
  }
}
catch{process.exitCode=1;}
