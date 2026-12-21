import { constants,existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync,lstatSync,statSync,realpathSync,unlinkSync,openSync,closeSync,fstatSync,linkSync,rmdirSync } from 'node:fs';
import { join,resolve,relative,dirname,basename,isAbsolute,sep } from 'node:path';
import { homedir,tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { collectPackage,validatePackage,writePackage,sha256 } from './package.mjs';
import { runtimeRecords,stopRuntimes } from './runtime-control.mjs';
import { configureLaunchers,restoreLaunchers,planLauncherChanges } from './launcher.mjs';
import { removePathSafe, copyTreeSafe, RETRYABLE_FS_CODES, RETRYABLE_RMDIR_CODES, retrySyncFs } from './fs-tree.mjs';
import { createModuleRegistry } from '../packages/core/module-registry.mjs';

export { removePathSafe, copyTreeSafe };

function safeLstat(path){try{return lstatSync(path);}catch(error){if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return null;throw error;}}
function realpathOrResolve(path){try{return realpathSync.native(path);}catch{return resolve(path);}}
function containsPath(root,target){return !isOutside(relative(resolve(root),resolve(target)));}
function pathOverlap(root,target){return containsPath(root,target)||containsPath(realpathOrResolve(root),realpathOrResolve(target));}
function resolveAllowedRootLink(path){
  let real;
  try{real=realpathSync.native(path);}catch{throw Error('目标目录符号链接无效');}
  if(!statSync(real).isDirectory())throw Error('目标目录符号链接必须指向文件夹');
  if(resolve(dirname(real))===resolve(real))throw Error('目标目录符号链接不能指向根目录');
  return real;
}
// Allow directory links only at home, ~/.gemini and ~/.gemini/antigravity; resolve each once so later operations never
// traverse the link (idea from agy-powertools 8beabc4 #779, MIT).
export function installationPaths(home=homedir()){
  const requested=resolve(home);
  const resolveEntry=path=>safeLstat(path)?.isSymbolicLink()?resolveAllowedRootLink(path):path;
  const resolvedHome=resolveEntry(requested);
  const rootEntry=join(resolvedHome,'.gemini'),root=resolveEntry(rootEntry);
  const appEntry=join(root,'antigravity'),app=resolveEntry(appEntry);
  if(root!==rootEntry&&(pathOverlap(root,resolvedHome)||pathOverlap(root,requested)))throw Error('目标目录重叠');
  if(app!==appEntry&&(pathOverlap(root,app)||pathOverlap(app,root)||pathOverlap(app,resolvedHome)||pathOverlap(app,requested)))throw Error('目标目录重叠');
  return {home:resolvedHome,root,app,config:join(root,'config','config.json'),installed:join(root,'config','plugins','agy-max'),data:join(app,'plugin_data','agy-max'),sidecars:join(app,'sidecar_data','agy-max'),brain:join(app,'brain')};
}
export function ownedRoot(paths,target){
  for(const root of [paths.home,paths.root,paths.app||join(paths.root,'antigravity')]){
    if(!root)continue;
    const rel=relative(resolve(root),resolve(target));
    if(rel&&!isOutside(rel))return resolve(root);
  }
  return paths.home;
}
export function assertOwned(paths,target){return assertOwnedPath(ownedRoot(paths,target),target);}
export function assertOwnedPath(root,target){
  const rel=relative(resolve(root),resolve(target));if(!rel||isOutside(rel))throw Error('目标路径越界');
  let path=resolve(root);if(lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('目标目录不能是符号链接');
  for(const part of rel.split(/[\\/]/)){path=join(path,part);if(lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('目标路径包含符号链接');}
  return resolve(target);
}
function isOutside(rel){return rel==='..'||rel.startsWith('..'+sep)||rel.startsWith('../')||rel.startsWith('..\\')||isAbsolute(rel);}
function assertTree(path){const stat=lstatSync(path,{throwIfNoEntry:false});if(!stat)return;if(stat.isSymbolicLink())throw Error('清理目录中包含符号链接');if(stat.isDirectory())for(const name of readdirSync(path))assertTree(join(path,name));}
function removeTree(root,path){assertOwnedPath(root,path);assertTree(path);removePathSafe(path);}
function isSameOrAncestor(parent,child){return !isOutside(relative(resolve(parent),resolve(child)));}
function removeTreePreserving(root,target,preserve){
  const resolvedTarget=resolve(target),relevant=preserve.filter(p=>isSameOrAncestor(resolvedTarget,p));
  if(!relevant.length){removeTree(root,target);return;}
  if(relevant.some(p=>relative(resolvedTarget,resolve(p))===''))return;
  assertOwnedPath(root,target);
  const stat=lstatSync(target,{throwIfNoEntry:false});if(!stat)return;
  if(stat.isSymbolicLink())throw Error('清理目录中包含符号链接');
  if(!stat.isDirectory())return;
  for(const name of readdirSync(target))removeTreePreserving(root,join(target,name),relevant);
}
async function move(from,to,{maxRetries=20,retryDelay=100}={}){for(let i=0;;i++){try{renameSync(from,to);return;}catch(error){if(i>=maxRetries||!['EPERM','EACCES','EBUSY'].includes(error.code))throw error;await new Promise(resolve=>setTimeout(resolve,retryDelay));}}}
function synchronize(from,to){
  assertTree(from);assertTree(to);
  function prepare(source,target){
    const directory=lstatSync(source).isDirectory();
    if(existsSync(target)&&lstatSync(target).isDirectory()!==directory)removeTree(to,target);
    if(directory){mkdirSync(target,{recursive:true});for(const name of readdirSync(source))prepare(join(source,name),join(target,name));}
  }
  prepare(from,to);copyTreeSafe(from,to);
  function prune(source,target){
    let entries;
    try{entries=readdirSync(target);}catch(error){if(error?.code==='ENOENT')return;throw error;}
    for(const name of entries){
      const path=join(target,name),original=join(source,name);
      let stat;
      try{stat=lstatSync(path);}catch(error){if(error?.code==='ENOENT')continue;throw error;}
      const directory=!stat.isSymbolicLink()&&stat.isDirectory();
      if(existsSync(original)){if(directory)prune(original,path);continue;}
      if(directory){
        prune(original,path);
        try{rmdirSync(path);}catch(error){if(error?.code!=='ENOENT'&&!RETRYABLE_RMDIR_CODES.has(error?.code))throw error;}
      }else{
        try{retrySyncFs(()=>{try{unlinkSync(path);}catch(error){if(error?.code!=='ENOENT')throw error;}},RETRYABLE_FS_CODES,2,10);}
        catch(error){if(!RETRYABLE_FS_CODES.has(error?.code))throw error;}
      }
    }
  }prune(from,to);
}
const retryableRename=error=>['EPERM','EACCES','EBUSY'].includes(error.code);
const renameWait=new Int32Array(new SharedArrayBuffer(4));
export function atomicJson(path,value,{beforeRename}={}){
  mkdirSync(dirname(path),{recursive:true});const temp=join(dirname(path),'.agy-'+randomUUID()+'.tmp');
  try{
    writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
    for(let attempt=0;;attempt++){
      beforeRename?.();
      try{renameSync(temp,path);break;}catch(error){
        if(process.platform!=='win32'||attempt>=5||!retryableRename(error))throw error;
        Atomics.wait(renameWait,0,0,20*(attempt+1));
      }
    }
  }finally{try{unlinkSync(temp);}catch{}}
}
function readConfigBytes(path){try{return readFileSync(path);}catch(error){if(error.code==='ENOENT')return null;throw error;}}
function readConfig(path,bytes=readConfigBytes(path)){
  if(!bytes)return{};
  const value=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('客户端配置格式无效');
  return value;
}
const configBackupRoot=paths=>join(paths.app,'backups');
const hashBytes=bytes=>bytes===null?null:sha256(bytes);
const CONFIG_CHANGED=Symbol('config changed');
function configTransaction(paths){
  let backupDir=null;
  const files=[];
  function backup(path,bytes){
    if(bytes===null||files.some(file=>file.path===path))return;
    if(!backupDir){
      const stamp=new Date().toISOString().slice(0,19).replaceAll('-','').replaceAll(':','').replace('T','-');
      backupDir=join(configBackupRoot(paths),`agy-max-${stamp}-${randomUUID().slice(0,8)}`);
      assertOwned(paths,backupDir);
      mkdirSync(dirname(backupDir),{recursive:true});mkdirSync(backupDir,{mode:0o700});
    }
    const entry={path,size:bytes.length,sha256:hashBytes(bytes)};
    writeFileSync(join(backupDir,basename(path)),bytes,{mode:0o600,flag:'wx'});
    atomicJson(join(backupDir,'manifest.json'),{files:[...files,entry]});
    files.push(entry);
  }
  return {
    get backupDir(){return backupDir;},
    change(path,mutate){
      for(let attempt=0;attempt<5;attempt++){
        assertOwned(paths,path);
        const bytes=readConfigBytes(path),hash=hashBytes(bytes),config=readConfig(path,bytes);
        const before=JSON.stringify(config);
        mutate(config);
        if(before===JSON.stringify(config))return false;
        try{
          atomicJson(path,config,{beforeRename:()=>{
            assertOwned(paths,path);
            if(hashBytes(readConfigBytes(path))!==hash)throw CONFIG_CHANGED;
            backup(path,bytes);
            if(hashBytes(readConfigBytes(path))!==hash)throw CONFIG_CHANGED;
          }});
          return true;
        }catch(error){
          if(error!==CONFIG_CHANGED)throw error;
          if(attempt<4)Atomics.wait(renameWait,0,0,40*(attempt+1));
        }
      }
      throw Error('客户端配置在更新期间已更改，请重试');
    }
  };
}
const CORRUPT_LOCK_GRACE_MS=2000;
export const UPDATE_TIMEOUT_MS=180_000;
// Checksum + package download can span up to 150s plus install; bound PID-recycled stale locks.
const OPERATION_LOCK_MAX_AGE_MS=5*UPDATE_TIMEOUT_MS;
const LINK_UNSUPPORTED_CODES=new Set(['EPERM','ENOTSUP','EOPNOTSUPP','ENOSYS','EXDEV','EINVAL','EMLINK']);
const defaultActiveLocks=new Set();
const activeMaintenanceLocks=new Set();
function isProcessAlive(pid){
  if(!Number.isInteger(pid)||pid<=0||pid>0x7fffffff)return false;
  try{process.kill(pid,0);return true;}catch(error){return error?.code!=='ESRCH';}
}
function readOperationLock(path){
  const lstat=lstatSync(path,{throwIfNoEntry:false});
  if(!lstat)return null;
  if(lstat.isSymbolicLink())throw Error('目标路径包含符号链接');
  let handle;
  try{handle=openSync(path,'r');}catch(error){if(error?.code==='ENOENT')return null;throw error;}
  try{
    const stat=fstatSync(handle,{bigint:true});
    const raw=readFileSync(handle,'utf8');
    let owner=null,corrupt=false;
    try{owner=JSON.parse(raw);}catch{corrupt=true;}
    return {owner,corrupt,mtimeMs:Number(stat.mtimeMs),identity:`${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.size}`};
  }finally{closeSync(handle);}
}
function isStaleOperationLock(previous,{corruptGraceMs,maxAgeMs,activeLocks,now,isAlive}){
  if(previous.corrupt)return now()-previous.mtimeMs>=corruptGraceMs;
  const owner=previous.owner;
  if(!owner||typeof owner!=='object'||!Number.isInteger(owner.pid)||owner.pid<=0||owner.pid>0x7fffffff||typeof owner.nonce!=='string'||!owner.nonce){
    return true;
  }
  if(owner.pid===process.pid&&activeLocks)return !activeLocks.has(owner.nonce);
  const startedAt=owner.startedAt===undefined?previous.mtimeMs:owner.startedAt;
  if(!Number.isFinite(startedAt)||startedAt<=0||now()-startedAt>maxAgeMs)return true;
  return !isAlive(owner.pid);
}
export function isOperationLockStale(path,{corruptGraceMs=CORRUPT_LOCK_GRACE_MS,maxAgeMs=OPERATION_LOCK_MAX_AGE_MS,activeLocks=defaultActiveLocks,now=Date.now,isAlive=isProcessAlive,ownerRoot=''}={}){
  if(ownerRoot)assertOwnedPath(ownerRoot,path);
  const previous=readOperationLock(path);
  if(!previous)return false;
  return isStaleOperationLock(previous,{corruptGraceMs,maxAgeMs,activeLocks,now,isAlive});
}
// Atomic hard-link lock publishing with stale-lock reap guard and max-age expiry
// (adapted from WhiteBr1ck/agy-powertools #475, MIT).
export function acquireLockFile(path,{busyMessage='已有操作正在进行',corruptGraceMs=CORRUPT_LOCK_GRACE_MS,maxAgeMs=OPERATION_LOCK_MAX_AGE_MS,activeLocks=defaultActiveLocks,now=Date.now,isAlive=isProcessAlive,linkFn=linkSync,ownerRoot=''}={}){
  const pin=target=>ownerRoot?assertOwnedPath(ownerRoot,target):target;
  const owner={pid:process.pid,nonce:randomUUID(),startedAt:now()};
  const payload=JSON.stringify(owner);
  const staged=pin(`${path}.${owner.nonce}.tmp`);
  let linksUnsupported=false;
  function create(target){
    const safeTarget=pin(target);
    if(!linksUnsupported){
      try{
        // An exclusive hard link publishes a complete JSON record atomically even on abrupt crash.
        linkFn(staged,safeTarget);
        return;
      }catch(error){
        if(!LINK_UNSUPPORTED_CODES.has(error?.code))throw error;
        linksUnsupported=true;
      }
    }
    // Fallback for filesystems without hard links (exFAT, certain network mounts).
    const handle=openSync(safeTarget,'wx',0o600);
    try{writeFileSync(handle,payload);}finally{closeSync(handle);}
  }
  function publish(target,depth=0){
    const safeTarget=pin(target);
    for(let attempt=0;attempt<8;attempt++){
      try{create(safeTarget);return;}catch(error){if(error?.code!=='EEXIST')throw error;}
      const previous=readOperationLock(safeTarget);
      if(!previous)continue;
      if(!isStaleOperationLock(previous,{corruptGraceMs,maxAgeMs,activeLocks,now,isAlive}))throw Error(busyMessage);
      if(depth>=2){
        try{if(readOperationLock(safeTarget)?.identity===previous.identity)unlinkSync(safeTarget);}catch(error){if(error?.code!=='ENOENT')throw error;}
        continue;
      }
      // Serialize stale-lock removal and recheck file identity before unlinking.
      const guard=pin(`${safeTarget}.reap`);
      publish(guard,depth+1);
      try{
        if(readOperationLock(safeTarget)?.identity===previous.identity)unlinkSync(safeTarget);
      }catch(error){if(error?.code!=='ENOENT')throw error;}
      finally{
        try{if(readOperationLock(guard)?.owner?.nonce===owner.nonce)unlinkSync(guard);}catch(error){if(error?.code!=='ENOENT')throw error;}
      }
    }
    throw Error(busyMessage);
  }
  try{
    writeFileSync(staged,payload,{flag:'wx',mode:0o600});
    publish(path);
    activeLocks?.add(owner.nonce);
    return owner.nonce;
  }finally{
    try{unlinkSync(staged);}catch{}
  }
}
export function releaseLockFile(path,nonce,{activeLocks=defaultActiveLocks,ownerRoot=''}={}){
  if(!nonce)return;
  activeLocks?.delete(nonce);
  try{
    const safePath=ownerRoot?assertOwnedPath(ownerRoot,path):path;
    if(readOperationLock(safePath)?.owner?.nonce===nonce)unlinkSync(safePath);
  }catch{}
}
async function withLock(paths,fn){
  const path=join(dirname(paths.data),'.agy-max.lock');
  assertOwned(paths,path);mkdirSync(dirname(path),{recursive:true});
  const ownerRoot=ownedRoot(paths,path);
  const nonce=acquireLockFile(path,{busyMessage:'已有安装或更新正在进行',activeLocks:activeMaintenanceLocks,ownerRoot});
  try{return await fn();}finally{releaseLockFile(path,nonce,{activeLocks:activeMaintenanceLocks,ownerRoot});}
}
// Track host-managed sidecar and pending install-recovery.json state so rollback runs in a detached worker
// instead of letting a running sidecar disable itself (adapted from WhiteBr1ck/agy-powertools #693/#695, MIT).
let hostManagedSidecar=false;
export function markHostManagedSidecar(enabled=true){hostManagedSidecar=Boolean(enabled);}
export function isHostManagedSidecar(paths){
  if(hostManagedSidecar)return true;
  const runtime=assertOwned(paths,join(paths.data,'runtime'));
  return runtimeRecords(runtime).some(record=>basename(record.file).startsWith(`${process.pid}-`));
}
export function isMaintenanceLockBusy(paths){
  const lockPath=assertOwned(paths,join(dirname(paths.data),'.agy-max.lock'));
  const existing=readOperationLock(lockPath);
  return Boolean(existing&&!isStaleOperationLock(existing,{
    corruptGraceMs:CORRUPT_LOCK_GRACE_MS,
    maxAgeMs:OPERATION_LOCK_MAX_AGE_MS,
    activeLocks:activeMaintenanceLocks,
    now:Date.now,
    isAlive:isProcessAlive
  }));
}
const installRecoveryPath=paths=>assertOwned(paths,join(paths.data,'install-recovery.json'));
const VALID_RECOVERY_ID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const VALID_RECOVERY_REPLACEMENTS=['directory','in-place'];
const VALID_RECOVERY_PHASES=new Set(['preparing','replacing','verifying','restoring','verified']);
function isValidInstallRecoveryRecord(recovery){
  if(!recovery||typeof recovery!=='object'||Array.isArray(recovery))return false;
  const {id,replacement,hadInstallation,phase}=recovery;
  const phaseValid=phase===undefined||VALID_RECOVERY_PHASES.has(phase);
  return typeof id==='string'&&VALID_RECOVERY_ID.test(id)&&
    VALID_RECOVERY_REPLACEMENTS.includes(replacement)&&
    typeof hadInstallation==='boolean'&&phaseValid&&
    (recovery.hadPrevious===undefined||typeof recovery.hadPrevious==='boolean')&&
    (recovery.hadPrevious!==true||Boolean(recovery.previous&&typeof recovery.previous==='object'&&!Array.isArray(recovery.previous)));
}
function readRecoveryRecord(marker){
  let handle;
  try{handle=openSync(marker,constants.O_RDONLY|(constants.O_NOFOLLOW||0));}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
  try{
    const st=fstatSync(handle);
    if(!st.isFile()||st.size>1024*1024)throw Error('安装恢复记录异常');
    const bytes=readFileSync(handle,'utf8');
    let recovery=null;
    try{recovery=JSON.parse(bytes);}catch{}
    return {recovery,mtimeMs:Math.trunc(st.mtimeMs),size:st.size};
  }finally{closeSync(handle);}
}
export function inspectPendingInstallRecovery(paths){
  return inspectRecoveryRecord(paths);
}
function inspectRecoveryRecord(paths,record){
  try{
    const snapshot=record===undefined?readRecoveryRecord(installRecoveryPath(paths)):record;
    if(!snapshot){
      return {exists:false,valid:true,recoverable:false,phase:null,id:null,markerKey:null,reason:null,needsRollback:false};
    }
    const {recovery,mtimeMs,size}=snapshot;
    if(!isValidInstallRecoveryRecord(recovery)){
      return {
        exists:true,valid:false,recoverable:false,
        phase:typeof recovery?.phase==='string'?recovery.phase:null,
        id:typeof recovery?.id==='string'?recovery.id:null,
        markerKey:`invalid:${mtimeMs}:${size}`,reason:'malformed',needsRollback:false
      };
    }
    const {id,replacement,hadInstallation,phase}=recovery;
    const normalizedPhase=phase??null;
    const markerKey=`${id}:${normalizedPhase??''}:${replacement}:${hadInstallation?1:0}:${mtimeMs}:${size}`;
    if(phase==='verified'){
      return {exists:true,valid:true,recoverable:true,phase:normalizedPhase,id,markerKey,reason:null,needsRollback:false};
    }
    const backup=assertOwned(paths,join(paths.data,'backups',id,'plugin'));
    const hasBackup=existsSync(backup);
    const hasInstalled=existsSync(assertOwned(paths,paths.installed));
    if(hasBackup){
      const pluginFile=assertOwned(paths,join(backup,'plugin.json'));
      let valid=false;
      try{
        const plugin=readConfig(pluginFile);
        const pkg=readConfig(assertOwned(paths,join(backup,'package.json')));
        valid=hadInstallation&&plugin.name==='agy-max'&&pkg.name===plugin.name
          &&typeof plugin.version==='string'&&plugin.version===pkg.version
          &&existsSync(assertOwned(paths,join(backup,'sidecars','inspector','main.mjs')));
      }catch{}
      if(!valid)return {exists:true,valid:true,recoverable:false,phase:normalizedPhase,id,markerKey,reason:'invalid-backup',needsRollback:false};
    }
    if(!hasBackup&&hadInstallation&&(!hasInstalled||!['preparing','restoring'].includes(phase))){
      return {exists:true,valid:true,recoverable:false,phase:normalizedPhase,id,markerKey,reason:'missing-backup',needsRollback:false};
    }
    return {exists:true,valid:true,recoverable:true,phase:normalizedPhase,id,markerKey,reason:null,needsRollback:true};
  }catch{
    return {exists:false,valid:false,recoverable:false,phase:null,id:null,markerKey:null,reason:'error',needsRollback:false};
  }
}
// The installed sidecar cannot start while its registration is disabled. Load an
// independent worker before the first change so it survives a directory swap.
async function watchInstall(paths,id){
  const script=fileURLToPath(new URL('../scripts/update-worker.mjs',import.meta.url));
  const env={...process.env,ELECTRON_RUN_AS_NODE:'1'};
  delete env.NODE_OPTIONS;
  const child=spawn(process.execPath,[script,'--watch-install',paths.home,id],{
    // A Windows process keeps its working directory locked until exit.
    env,cwd:tmpdir(),windowsHide:true,detached:true,stdio:['ignore','ignore','ignore','ipc']
  });
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(Error('恢复进程启动超时')),10000);
    const failed=()=>finish(Error('恢复进程启动失败'));
    function finish(error){
      clearTimeout(timer);
      child.off('exit',failed);
      child.off('error',failed);
      child.off('message',ready);
      if(error){child.kill();reject(error);}else resolve();
    }
    const ready=message=>message==='ready'?finish():failed();
    child.once('error',failed);
    child.once('exit',failed);
    child.once('message',ready);
  });
  child.unref();
  child.channel?.unref();
  return ()=>{if(child.connected)child.disconnect();};
}
export async function recoverInterruptedInstall(paths,{stop=stopRuntimes,expectedId}={}){
  const marker=installRecoveryPath(paths);
  if(!existsSync(marker))return false;
  try{
    return await withLock(paths,async()=>{
      const snapshot=readRecoveryRecord(marker);
      const pending=inspectRecoveryRecord(paths,snapshot);
      if(!pending.valid||!pending.recoverable||expectedId&&pending.id!==expectedId)return false;
      const {recovery}=snapshot;
      const {id,previous,hadPrevious,replacement,hadInstallation,phase}=recovery;
      const backup=assertOwned(paths,join(paths.data,'backups',id,'plugin'));
      const stage=assertOwned(paths,join(paths.data,'staging',id));
      const installed=assertOwned(paths,paths.installed);
      if(phase!=='verified'){
        const runtime=assertOwned(paths,join(paths.data,'runtime'));
        if(stop===stopRuntimes&&isHostManagedSidecar(paths))return false;
        if(existsSync(installed)&&readConfig(assertOwned(paths,join(installed,'plugin.json'))).name!=='agy-max')return false;
        if(existsSync(backup))assertTree(backup);
        const transaction=configTransaction(paths),{change:changeConfig}=transaction;
        const current=readConfig(paths.config).plugins?.['agy-max'];
        const restoreFiles=existsSync(backup)||(!hadInstallation&&phase!=='preparing'&&existsSync(installed));
        if(restoreFiles){
          if(current?.enabled===true)setPluginEnabled(paths,changeConfig,false,{existingOnly:true});
          await stop(runtime);
        }
        if(existsSync(backup)){
          if(replacement==='in-place')synchronize(backup,installed);
          else{
            atomicJson(marker,{...recovery,phase:'restoring'});
            if(existsSync(installed))removeTree(ownedRoot(paths,installed),installed);
            mkdirSync(dirname(installed),{recursive:true});
            await move(backup,installed);
          }
        }else if(!hadInstallation&&restoreFiles){
          removeTree(ownedRoot(paths,installed),installed);
        }else if(hadInstallation&&(phase==='verifying'||!existsSync(installed))){
          throw Error('安装备份缺失');
        }
        const restoreValue=hadPrevious===false||(previous===null||previous===undefined)?undefined:previous;
        setPlugin(paths,changeConfig,restoreValue);
        if(recovery.legacyEnabled===true)changeConfig(paths.config,c=>{
          const entry=c.plugins?.['agy-powertools'];
          if(entry?.enabled===false)entry.enabled=true;
        });
      }
      try{unlinkSync(marker);}catch(error){if(error?.code!=='ENOENT')throw error;}
      try{if(lstatSync(stage,{throwIfNoEntry:false}))removeTree(ownedRoot(paths,stage),stage);}catch{}
      return phase!=='verified';
    });
  }catch(error){
    if(error?.message==='已有安装或更新正在进行')return false;
    throw error;
  }
}
function setPlugin(paths,changeConfig,value){changeConfig(paths.config,config=>{
  if(value===undefined)delete config.plugins?.['agy-max'];
  else{config.plugins||={};config.plugins['agy-max']=value;}
});}
function setPluginEnabled(paths,changeConfig,enabled,{existingOnly=false}={}){
  changeConfig(paths.config,config=>{
    const entry=config.plugins?.['agy-max'];
    if(existingOnly&&entry===undefined)return;
    config.plugins||={};config.plugins['agy-max']={...entry,enabled};
  });
}
// --skip-agy-fast is still accepted for older installers; the managed copy is now the plugin's own concern.
const isMaxSidecar=key=>key==='agy-max'||key.startsWith('agy-max/');
const isMaxHook=key=>key==='agy-max-telemetry'||key.startsWith('agy-max/')||key.startsWith('agy-max-plugin/');

export function parseLifecycleArgs(args,{uninstall=false}={}){
  const options={home:{type:'string'},help:{type:'boolean',short:'h'},'dry-run':{type:'boolean'},json:{type:'boolean'},'skip-agy-fast':{type:'boolean'}};
  if(uninstall)options['keep-settings']={type:'boolean'};
  else options.recover={type:'boolean'};
  const {values,tokens}=parseArgs({args,options,tokens:true});
  if('home' in values&&(!values.home.trim()||values.home.startsWith('-')||tokens.filter(token=>token.name==='home').length!==1)){
    throw Error('--home 需要一个有效的目录路径');
  }
  return values;
}

export function planLifecycle({source,home=homedir(),uninstall=false,purge=true}={}){
  const paths=installationPaths(home),hooks=join(paths.root,'config','hooks.json');
  for(const path of [paths.config,hooks,paths.installed,paths.data,configBackupRoot(paths)])assertOwned(paths,path);
  const config=readConfig(paths.config),hookConfig=uninstall?readConfig(hooks):{};
  const existing=Boolean(lstatSync(paths.installed,{throwIfNoEntry:false}));
  const configKeys=uninstall?[
    ...(config.plugins?.['agy-max']!==undefined?['plugins.agy-max']:[]),
    ...Object.keys(config.sidecars||{}).filter(isMaxSidecar).map(key=>`sidecars.${key}`)
  ]:[
    'plugins.agy-max',
    ...(config.plugins?.['agy-powertools']?.enabled?['plugins.agy-powertools.enabled']:[])
  ];
  return {
    dryRun:true,action:uninstall?'uninstall':'install',home:paths.home,destination:paths.installed,dataDir:paths.data,
    ...(uninstall?{purge,retained:[join(paths.data,'archived-conversations')]}:{source}),
    backupDir:!uninstall&&existing?join(paths.data,'backups'):null,
    configBackupDir:configBackupRoot(paths),
    config:{path:paths.config,keys:configKeys},
    hooks:{path:hooks,keys:Object.keys(hookConfig).filter(isMaxHook),...(!uninstall?{deployedPath:join(paths.installed,'hooks.json'),deployedKeys:[]}: {})},
    shortcuts:planLauncherChanges({home:paths.home,dataDir:paths.data,uninstall})
  };
}
// A manual replacement or removal supersedes an in-flight download. Only the
// worker holding the same nonce may promote a package under the maintenance lock.
export function ownsUpdate(paths,nonce){
  const file=assertOwned(paths,join(paths.data,'update.lock'));
  return Boolean(nonce && readOperationLock(file)?.owner?.nonce===nonce);
}
function cancelDownload(paths){
  for(const file of ['update.lock','update-state.json']){
    const path=assertOwned(paths,join(paths.data,file));
    try{unlinkSync(path);}catch(error){if(error.code!=='ENOENT')throw error;}
  }
}
async function migrateLegacyPowertools(paths,stop,changeConfig,migration){
  const legacyData=join(paths.app,'plugin_data','agy-powertools');
  assertOwned(paths,legacyData);
  const cur=readConfig(paths.config);let tookOver=false;
  if(cur.plugins?.['agy-powertools']?.enabled){
    migration.disabled=changeConfig(paths.config,c=>{
      const entry=c.plugins?.['agy-powertools'];
      if(entry?.enabled)entry.enabled=false;
    });
    tookOver=migration.disabled;
  }
  const legacyStat=lstatSync(legacyData,{throwIfNoEntry:false});
  if(legacyStat&&!legacyStat.isSymbolicLink()&&existsSync(join(legacyData,'runtime'))){
    const runtime=assertOwned(paths,join(legacyData,'runtime'));
    await stop(runtime);
  }
  if(!legacyStat||legacyStat.isSymbolicLink())return tookOver;
  for(const file of ['settings.json','goals.json','accounts.json']){
    const src=join(legacyData,file),dst=join(paths.data,file);
    let handle,bytes;
    try{handle=openSync(src,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
    catch(error){if(['ENOENT','ELOOP'].includes(error.code))continue;throw error;}
    try{
      const opened=fstatSync(handle,{bigint:true});
      const named=lstatSync(src,{bigint:true,throwIfNoEntry:false});
      if(!opened.isFile()||!named?.isFile()||opened.dev!==named.dev||opened.ino!==named.ino)continue;
      bytes=readFileSync(handle);
    }finally{closeSync(handle);}
    mkdirSync(paths.data,{recursive:true});
    try{writeFileSync(dst,bytes,{mode:0o600,flag:'wx'});}
    catch(error){if(error.code==='EEXIST')continue;throw error;}
    migration.created.set(dst,sha256(bytes));
    tookOver=true;
  }
  return tookOver;
}

export async function installPlugin({source,bundle,home=homedir(),stop=stopRuntimes,verify,retainBackup=true,skipAgyFast=false,updateJob=null}={}){
  const paths=installationPaths(home),payload=bundle?validatePackage(bundle):collectPackage(resolve(source));
  if(inspectPendingInstallRecovery(paths).needsRollback)await recoverInterruptedInstall(paths,{stop});
  assertOwned(paths,paths.installed);assertOwned(paths,paths.data);
  return withLock(paths,async()=>{
    assertOwned(paths,paths.config);
    if(updateJob){
      if(!ownsUpdate(paths,updateJob.lockNonce)||!existsSync(updateJob.job)
        ||(updateJob.fromVersion&&readConfig(join(paths.installed,'plugin.json')).version!==updateJob.fromVersion)){
        throw Error('安装已更改，旧更新任务已取消');
      }
    }else cancelDownload(paths);
    const pending=inspectPendingInstallRecovery(paths);
    if(pending.needsRollback)throw Error('上次安装恢复尚未完成，请先运行安装脚本 --recover');
    if(!pending.valid||pending.exists&&!pending.recoverable){
      if(updateJob)throw Error('安装恢复记录异常，请使用完整安装包覆盖修复');
      // Keep the original marker for manual inspection, never use its paths.
      renameSync(installRecoveryPath(paths),join(paths.data,'install-recovery.invalid-'+randomUUID()+'.json'));
    }
    const originalPlugins=readConfig(paths.config).plugins;
    const previous=originalPlugins?.['agy-max'];
    const hadInstallation=existsSync(paths.installed);
    let finishWatch;
    const migration={disabled:false,created:new Map()};
    const transaction=configTransaction(paths),{change:changeConfig}=transaction;
    const id=randomUUID(),stage=join(paths.data,'staging',id),backup=join(paths.data,'backups',id,'plugin');
    const recoveryMarker=installRecoveryPath(paths);
    assertOwned(paths,stage);assertOwned(paths,backup);
    const runtime=assertOwned(paths,join(paths.data,'runtime'));
    let moved=false,promoted=false,inPlace=false,registrationChanged=false,recoveryWritten=false,receipt;
    const writeRecovery=phase=>{
      atomicJson(recoveryMarker,{id,previous:previous===undefined?null:previous,hadPrevious:previous!==undefined,replacement:inPlace?'in-place':'directory',hadInstallation,legacyEnabled:originalPlugins?.['agy-powertools']?.enabled===true,phase});
      recoveryWritten=true;
    };
    const clearRecovery=()=>{
      if(!recoveryWritten)return;
      try{unlinkSync(recoveryMarker);}catch(error){if(error?.code!=='ENOENT')throw error;}
      recoveryWritten=false;
    };
    try{
      if(existsSync(paths.installed)&&JSON.parse(readFileSync(join(paths.installed,'plugin.json'),'utf8')).name!=='agy-max')throw Error('安装位置包含其他项目');
      if(stop===stopRuntimes&&(hadInstallation||originalPlugins?.['agy-max']?.enabled||originalPlugins?.['agy-powertools']?.enabled))finishWatch=await watchInstall(paths,id);
      writeRecovery('preparing');
      const migratedLegacy=await migrateLegacyPowertools(paths,stop,changeConfig,migration);
      receipt=writePackage(payload,stage);
      const previousReceipt=existsSync(join(paths.installed,'.agy-install.json'))?JSON.parse(readFileSync(join(paths.installed,'.agy-install.json'),'utf8')):{};
      receipt.sourceRoot=source?resolve(source):previousReceipt.sourceRoot;
      atomicJson(join(stage,'.agy-install.json'),receipt);
      setPluginEnabled(paths,changeConfig,false);registrationChanged=true;await stop(runtime);
      if(existsSync(paths.installed)){
        assertTree(paths.installed);assertOwned(paths,backup);mkdirSync(dirname(backup),{recursive:true});
        try{await move(paths.installed,backup);}catch(error){
          if(!['EPERM','EACCES','EBUSY','EXDEV'].includes(error.code))throw error;
          // Copy to a separate path first so recovery never mistakes a partial copy for a complete backup.
          const copy=assertOwned(paths,join(dirname(backup),'copying'));
          copyTreeSafe(paths.installed,copy);
          await move(copy,backup,{maxRetries:20,retryDelay:150});
          inPlace=true;
        }
        moved=true;
      }
      writeRecovery('replacing');
      mkdirSync(dirname(paths.installed),{recursive:true});
      if(inPlace)synchronize(stage,paths.installed);else await move(stage,paths.installed);promoted=true;
      for(const file of receipt.files)if(sha256(readFileSync(join(paths.installed,file.path)))!==file.sha256)throw Error('安装后校验失败');
      setPluginEnabled(paths,changeConfig,true);
      try{
        const manifest=assertOwned(paths,join(paths.data,'modules-manifest.json'));
        const firstRun=!existsSync(manifest);
        createModuleRegistry({home:paths.home,pluginRoot:paths.installed,installedPluginDir:paths.installed,dataDir:paths.data,defaultSettings:readConfig(assertOwned(paths,join(paths.data,'settings.json'))),version:payload.version,syncIntegrations:true}).ensureInitialized();
        if(firstRun&&existsSync(manifest))migration.created.set(manifest,sha256(readFileSync(manifest)));
      }catch{}
      if(verify){writeRecovery('verifying');await verify({paths,version:payload.version});}
      writeRecovery('verified');
      clearRecovery();
      const warnings=[];
      let launcherResult=null;
      try{launcherResult=configureLaunchers({home:paths.home,dataDir:paths.data});}catch(error){warnings.push(`launchers: ${error?.message||error}`);}
      if(!retainBackup&&moved)removeTree(ownedRoot(paths,dirname(backup)),dirname(backup));
      return{version:payload.version,destination:paths.installed,backup:moved&&retainBackup?backup:null,configBackupDir:transaction.backupDir,migratedLegacy,restartRequired:!verify,replacement:inPlace?'in-place':'directory',...(warnings.length?{warnings}:{}),...(process.platform==='darwin'?{macLauncherApp:launcherResult?.macApp||null,macLauncherIconConfigured:Boolean(launcherResult?.iconConfigured)}:{})};
    }catch(error){
      if(registrationChanged){setPluginEnabled(paths,changeConfig,false);await stop(runtime).catch(()=>{});}
      if(inPlace&&moved)synchronize(backup,paths.installed);
      else{if(promoted)removeTree(ownedRoot(paths,paths.installed),paths.installed);if(moved){mkdirSync(dirname(paths.installed),{recursive:true});await move(backup,paths.installed);}}
      if(registrationChanged)setPlugin(paths,changeConfig,previous);
      if(migration.disabled)changeConfig(paths.config,c=>{
        const entry=c.plugins?.['agy-powertools'];
        if(entry?.enabled===false)entry.enabled=true;
      });
      for(const [file,hash] of migration.created){
        assertOwned(paths,file);
        if(hashBytes(readConfigBytes(file))===hash)unlinkSync(file);
      }
      clearRecovery();
      error.rolledBack=true;throw error;
    }finally{
      finishWatch?.();
      if(lstatSync(stage,{throwIfNoEntry:false}))removeTree(ownedRoot(paths,stage),stage);
      if(!moved&&lstatSync(dirname(backup),{throwIfNoEntry:false})){try{removeTree(ownedRoot(paths,dirname(backup)),dirname(backup));}catch{}}
    }
  });
}

function ownTelemetry(path){
  try{const lines=readFileSync(path,'utf8').split('\n').filter(line=>line.trim());return lines.length>0&&lines.every(line=>{
    const value=JSON.parse(line);return value.pluginId==='agy-max'||['PreInvocation','PostInvocation'].includes(value.event)&&Number.isFinite(value.ts)&&typeof value.iso==='string'&&'invocationNum'in value&&'initialNumSteps'in value&&Object.keys(value).every(key=>['event','ts','iso','conversationId','invocationNum','initialNumSteps','modelName'].includes(key));
  });}catch{return false;}
}
function cleanBrain(paths){
  const retained=[];if(!existsSync(paths.brain))return retained;
  for(const id of readdirSync(paths.brain)){
    if(!/^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/.test(id))continue;
    for(const scratchDir of ['.agy-img-compact','.agy-doc-compact']){
      const ledger=join(paths.brain,id,'scratch',scratchDir);
      try{assertOwned(paths,ledger);if(lstatSync(ledger,{throwIfNoEntry:false}))removeTree(ownedRoot(paths,ledger),ledger);}catch{retained.push(ledger);}
    }
    for(const name of ['telemetry.jsonl','max-telemetry.jsonl']){
      const path=join(paths.brain,id,'.system_generated','logs',name);try{assertOwned(paths,path);}catch{retained.push(path);continue;}
      if(existsSync(path)){if(ownTelemetry(path))unlinkSync(path);else retained.push(path);}
    }
  }
  return retained;
}

const MODULE_ID_RE=/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const STORE_DIR_RE=/^[0-9A-Za-z][0-9A-Za-z.+-]{0,80}$/;
function safeDataName(name){return typeof name==='string'&&name.length>0&&name.length<=160&&!isAbsolute(name)&&name.split(/[\\/]/).every(part=>part&&part!=='.'&&part!=='..');}
function storedModuleDir(dataDir,id){
  const root=join(dataDir,'modules',id);
  const pointer=readConfig(join(root,'current.json'));
  if(pointer&&typeof pointer.dir==='string'&&STORE_DIR_RE.test(pointer.dir)){
    const dir=join(root,pointer.dir);
    if(readConfig(join(dir,'module.json')).id===id)return dir;
  }
  return readConfig(join(root,'module.json')).id===id?root:'';
}

// Keep the plugin and its indexes available for retry when cleanup cannot finish.
async function runPluginUninstalls(paths,{purge,skipExternal,trustedKeys}){
  const credentialFailures=[],cleanupFailures=[],keepDataFiles=[];let credentialRemoved=0;
  const ran=new Set();
  async function runOne(id,dir){
    const moduleJson=readConfig(join(dir,'module.json'));
    if(moduleJson.id!==id)throw Error('无法确认待清理的插件 '+id);
    const entry=typeof moduleJson?.serverEntry==='string'?moduleJson.serverEntry:'./service.mjs';
    const target=resolve(dir,entry);
    if(!target.startsWith(resolve(dir)+sep)||!existsSync(target)){
      if(moduleJson.serverEntry)throw Error('找不到插件清理入口 '+id);
      return;
    }
    try{
      // Do not import services that have no uninstall step; importing can have side effects.
      if(!/\buninstallModule\b/.test(readFileSync(target,'utf8')))return;
      const namespace=await import(pathToFileURL(target).href);
      if(typeof namespace.uninstallModule!=='function')return;
      ran.add(id);
      const report=await namespace.uninstallModule({home:paths.home,dataDir:paths.data,pluginRoot:paths.installed,moduleId:id},{purgeData:purge,skipExternal});
      for(const failure of report?.cleanupFailures || report?.failures || [])cleanupFailures.push({moduleId:id,error:String(failure?.error||failure)});
      for(const failure of Array.isArray(report?.credentialFailures)?report.credentialFailures:[]){if(failure&&typeof failure==='object')credentialFailures.push({...failure,moduleId:id});}
      for(const name of Array.isArray(report?.keepDataFiles)?report.keepDataFiles:[]){if(safeDataName(name))keepDataFiles.push(name);}
      if(Number.isFinite(report?.credentialRemoved))credentialRemoved+=report.credentialRemoved;
    }catch(error){cleanupFailures.push({moduleId:id,error:String(error?.message||error)});}
  }
  try{
    const {registerPluginResolver}=await import('../packages/core/plugin-resolver.mjs');
    registerPluginResolver({libUrl:new URL('../lib/',import.meta.url).href});
    const manifestPath=join(paths.data,'modules-manifest.json');
    const bytes=readConfigBytes(manifestPath);
    const manifest=bytes?readConfig(manifestPath,bytes):{installed:[]};
    if((bytes && manifest.format!==1)||!Array.isArray(manifest.installed))throw Error('插件清单格式无效');
    if(!bytes&&existsSync(join(paths.data,'modules'))&&readdirSync(join(paths.data,'modules')).some(id=>MODULE_ID_RE.test(id)))throw Error('找不到已安装插件的清单');
    for(const id of manifest.installed){
      if(typeof id!=='string'||!MODULE_ID_RE.test(id))throw Error('插件清单标识无效');
      const dir=storedModuleDir(paths.data,id);
      if(!dir)throw Error('找不到待清理的插件 '+id);
      await runOne(id,dir);
    }
    // A plugin uninstalled earlier without purge left its data and secrets, and its signed package for this step.
    const retainedDir=join(paths.data,'modules','.retained');
    if(purge&&existsSync(retainedDir)){
      const {decodeModuleBundle,writeModuleBundle}=await import('../packages/core/module-bundle.mjs');
      const {assertSignedBundle}=await import('../packages/core/plugin-trust.mjs');
      for(const name of readdirSync(retainedDir)){
        const id=name.endsWith('.bundle.gz')?name.slice(0,-'.bundle.gz'.length):'';
        if(!MODULE_ID_RE.test(id)||ran.has(id))continue;
        const temp=join(paths.data,'modules',`.retained-run-${randomUUID().slice(0,8)}`);
        try{
          const bundle=decodeModuleBundle(readFileSync(join(retainedDir,name)),{expectedId:id});
          assertSignedBundle(bundle,trustedKeys);
          writeModuleBundle(bundle,temp);
          await runOne(id,temp);
        }catch(error){cleanupFailures.push({moduleId:id,error:String(error?.message||error)});}
        finally{try{removePathSafe(temp);}catch{}}
      }
    }
  }catch(error){cleanupFailures.push({error:String(error?.message||error)});}
  return{credentialFailures,cleanupFailures,keepDataFiles:[...new Set(keepDataFiles)],credentialRemoved};
}

// Saved account backups are a core credential, not a plugin's: remove them by the ids in their own index.
async function purgeSavedAccounts(paths){
  const path=join(paths.data,'accounts.json'),bytes=readConfigBytes(path);
  const indexes=readConfig(path,bytes);
  if(bytes&&!Array.isArray(indexes.accounts))throw Error('账号索引格式无效');
  const ids=(Array.isArray(indexes?.accounts)?indexes.accounts:[]).map(account=>account?.id).filter(id=>typeof id==='string'&&id);
  if(!ids.length)return{removed:0,failures:[]};
  const failures=[];let removed=0;
  try{
    const{createCredentialVault}=await import('./credential-vault.mjs');
    const vault=createCredentialVault({home:paths.home});
    for(const id of ids){
      try{const res=vault.removeSaved(id);if(res?.ok||res?.status==='missing')removed++;else failures.push({kind:'account',id,error:res?.error||'delete failed'});}
      catch(error){failures.push({kind:'account',id,error:String(error?.message||error)});}
    }
  }catch(error){for(const id of ids)failures.push({kind:'account',id,error:String(error?.message||error)});}
  return{removed,failures};
}

export async function uninstallPlugin({home=homedir(),purge=true,stop=stopRuntimes,skipAgyFast=false,trustedKeys=undefined}={}){
  const paths=installationPaths(home);assertOwned(paths,paths.installed);assertOwned(paths,paths.data);
  return withLock(paths,async()=>{
    const wasInstalled=existsSync(paths.installed);
    cancelDownload(paths);
    try{unlinkSync(installRecoveryPath(paths));}catch(error){if(error?.code!=='ENOENT')throw error;}
    if(wasInstalled&&JSON.parse(readFileSync(join(paths.installed,'plugin.json'),'utf8')).name!=='agy-max')throw Error('安装位置包含其他项目');
    assertTree(paths.installed);
    const hooks=assertOwned(paths,join(paths.root,'config','hooks.json'));
    const runtime=assertOwned(paths,join(paths.data,'runtime'));
    assertOwned(paths,paths.config);readConfig(hooks);
    const previous=readConfig(paths.config).plugins?.['agy-max'];
    const transaction=configTransaction(paths),{change:changeConfig}=transaction;
    let credentials,cleanupFailures=[],keepDataFiles=[];
    try{
      setPluginEnabled(paths,changeConfig,false,{existingOnly:true});
      await stop(runtime,{purge});
      // Plugins undo what they set up outside Max even when settings are kept (e.g. a managed accelerator);
      // only a purge deletes their secrets.
      const pluginReport=await runPluginUninstalls(paths,{purge,skipExternal:skipAgyFast,trustedKeys});
      cleanupFailures=pluginReport.cleanupFailures;
      keepDataFiles=pluginReport.keepDataFiles;
      if(cleanupFailures.length){
        const error=Error('插件清理未完成，已保留安装和数据以便重试：'+cleanupFailures.map(f=>f.error).join('；'));
        error.cleanupFailures=cleanupFailures;
        throw error;
      }
      if(purge){
        const accounts=await purgeSavedAccounts(paths);
        credentials={removed:pluginReport.credentialRemoved+accounts.removed,failures:[...accounts.failures,...pluginReport.credentialFailures]};
        if(credentials.failures.length){
          const error=new Error('凭据清理未完成，已保留安装目录及凭据索引。请解锁系统凭据库后重试。');
          error.credentials=credentials;
          throw error;
        }
      }
    }catch(error){
      if(previous!==undefined)changeConfig(paths.config,config=>{
        const entry=config.plugins?.['agy-max'];
        if(entry?.enabled!==false)return;
        if(previous&&Object.hasOwn(previous,'enabled'))entry.enabled=previous.enabled;
        else delete entry.enabled;
      });
      throw error;
    }
    removeTree(ownedRoot(paths,paths.installed),paths.installed);
    changeConfig(paths.config,config=>{delete config.plugins?.['agy-max'];for(const key of Object.keys(config.sidecars||{}))if(isMaxSidecar(key))delete config.sidecars[key];});
    changeConfig(hooks,config=>{for(const key of Object.keys(config))if(isMaxHook(key))delete config[key];});
    const retained=[];
    const launcherState=join(paths.data,'launcher-state.json');
    if(wasInstalled||lstatSync(launcherState,{throwIfNoEntry:false})){
      try{restoreLaunchers({home:paths.home,dataDir:paths.data});}catch{}
    }
    if(lstatSync(launcherState,{throwIfNoEntry:false}))retained.push(launcherState);
    if(purge){
      const archived=join(paths.data,'archived-conversations');
      if(lstatSync(archived,{throwIfNoEntry:false}))retained.push(archived);
      for(const name of keepDataFiles){
        const path=join(paths.data,name);
        try{assertOwned(paths,path);if(lstatSync(path,{throwIfNoEntry:false}))retained.push(path);}catch{}
      }
      retained.push(...cleanBrain(paths));
      removeTree(ownedRoot(paths,paths.sidecars),paths.sidecars);
      removeTreePreserving(ownedRoot(paths,paths.data),paths.data,retained);
    }
    return{removed:true,purged:purge,retained,configBackupDir:transaction.backupDir,...(credentials?{credentials}:{}),...(cleanupFailures.length?{cleanupFailures}:{})};
  });
}
