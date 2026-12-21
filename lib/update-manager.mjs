import { readFileSync,mkdirSync,copyFileSync,existsSync,unlinkSync } from 'node:fs';
import { join,dirname,isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir,tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { checkForUpdates,compareVersions,isPackageVersion,isSameMajorVersion,projectInfo } from './updates.mjs';
import { UPDATE_TIMEOUT_MS,atomicJson,installationPaths,assertOwnedPath,assertOwned,ownedRoot,installPlugin,acquireLockFile,releaseLockFile,isOperationLockStale,removePathSafe,copyTreeSafe,ownsUpdate,inspectPendingInstallRecovery,isHostManagedSidecar,isMaintenanceLockBusy,recoverInterruptedInstall } from './lifecycle.mjs';
import { decodePackage,MAX_UPDATE_BYTES,sha256 } from './package.mjs';
import { createProxyFetcher, discardResponseBody } from './proxy.mjs';
import { isProcessAlive, waitForRuntime } from './runtime-control.mjs';

const TERMINAL_UPDATE_STATE_TTL_MS=10*60*1000;
const activeUpdateLocks=new Set();
const inFlightUpdateJobs=new Set();
export const DETACHED_RECOVERY_COOLDOWN_MS=30_000;
export const DETACHED_RECOVERY_MAX_ATTEMPTS=3;
const detachedRecoveryAttempts=new Map();
const schedulingRecoveryHomes=new Set();

export function resetDetachedInstallRecoveryAttempts(home){
  if(home===undefined){detachedRecoveryAttempts.clear();return;}
  try{detachedRecoveryAttempts.delete(installationPaths(home).data);}catch{}
}
function resolveRecoveryClock(now){return typeof now==='function'?now():Number(now);}
function checkDetachedRecoveryThrottle(dataKey,markerKey,currentTime,cooldownMs,maxAttempts){
  const entry=detachedRecoveryAttempts.get(dataKey);
  if(!entry||entry.markerKey!==markerKey)return null;
  if(entry.attempts>=maxAttempts)return {scheduled:false,reason:'retry-limit',attempts:entry.attempts};
  const elapsed=currentTime-entry.lastAttemptAt;
  if(elapsed>=0&&elapsed<cooldownMs)return {scheduled:false,reason:'cooldown',attempts:entry.attempts,retryAfterMs:cooldownMs-elapsed};
  return null;
}
function recordDetachedRecoveryAttempt(dataKey,markerKey,currentTime){
  const prev=detachedRecoveryAttempts.get(dataKey);
  const attempts=prev&&prev.markerKey===markerKey?prev.attempts+1:1;
  const next={markerKey,attempts,lastAttemptAt:currentTime};
  detachedRecoveryAttempts.set(dataKey,next);
  return next;
}
function readUpdateStateBestEffort(paths){
  try{
    const value=JSON.parse(readFileSync(join(paths.data,'update-state.json'),'utf8'));
    return value&&typeof value==='object'?value:null;
  }catch{return null;}
}
function stageWorkerBootstrap(root,job){
  mkdirSync(join(job,'bootstrap','scripts'),{recursive:true});
  mkdirSync(join(job,'bootstrap','lib'),{recursive:true});
  for(const file of ['package.json','project.json','scripts/update-worker.mjs']){
    const dest=join(job,'bootstrap',file);
    mkdirSync(dirname(dest),{recursive:true});
    copyFileSync(join(root,file),dest);
  }
  copyTreeSafe(join(root,'lib'),join(job,'bootstrap','lib'));
  copyTreeSafe(join(root,'packages','core'),join(job,'bootstrap','packages','core'));
}
export function updateStatus(home=homedir(),{now=Date.now(),isAlive=isProcessAlive,recoveryScheduled=false}={}){
  try{
    const paths=installationPaths(home);
    const value=JSON.parse(readFileSync(join(paths.data,'update-state.json'),'utf8'));
    const age=Number.isFinite(value?.at)?now-value.at:Infinity;
    if(['preparing','downloading','verifying','installing'].includes(value?.status)){
      if(age>UPDATE_TIMEOUT_MS)return age>UPDATE_TIMEOUT_MS+TERMINAL_UPDATE_STATE_TTL_MS?{status:'idle'}:{status:'failed',version:value.version};
      if(age>5000&&!recoveryScheduled&&isOperationLockStale(join(paths.data,'update.lock'),{activeLocks:activeUpdateLocks,now:()=>now,isAlive,ownerRoot:ownedRoot(paths,join(paths.data,'update.lock'))})){
        return {status:'failed',version:value.version,error:'更新进程异常退出',at:value.at};
      }
      return value;
    }
    if(['completed','failed','rolled-back'].includes(value?.status)&&age>TERMINAL_UPDATE_STATE_TTL_MS)return{status:'idle'};
    return value&&typeof value.status==='string'?value:{status:'idle'};
  }catch{return{status:'idle'};}
}
export async function scheduleDetachedInstallRecovery(home=homedir(),{
  launch=launchWorker,
  now=Date.now,
  cooldownMs=DETACHED_RECOVERY_COOLDOWN_MS,
  maxAttempts=DETACHED_RECOVERY_MAX_ATTEMPTS
}={}){
  const paths=installationPaths(home);
  assertOwned(paths,paths.data);
  if(schedulingRecoveryHomes.has(paths.data))return {scheduled:false,reason:'busy'};
  const pending=inspectPendingInstallRecovery(paths);
  if(!pending.exists){detachedRecoveryAttempts.delete(paths.data);return {scheduled:false,reason:'none'};}
  if(!pending.valid||!pending.recoverable)return {scheduled:false,reason:pending.reason||'unrecoverable'};
  if(!pending.needsRollback){detachedRecoveryAttempts.delete(paths.data);return {scheduled:false,reason:'none'};}
  const currentTime=resolveRecoveryClock(now);
  const throttled=checkDetachedRecoveryThrottle(paths.data,pending.markerKey,currentTime,cooldownMs,maxAttempts);
  if(throttled)return throttled;
  if(isMaintenanceLockBusy(paths))return {scheduled:false,reason:'busy'};
  schedulingRecoveryHomes.add(paths.data);
  let job,lockNonce,handedOff=false;
  try{
    try{lockNonce=lockUpdate(paths);}
    catch(error){if(error.message==='更新正在进行')return {scheduled:false,reason:'busy'};throw error;}
    const stillPending=inspectPendingInstallRecovery(paths);
    if(!stillPending.exists){detachedRecoveryAttempts.delete(paths.data);return {scheduled:false,reason:'none'};}
    if(!stillPending.valid||!stillPending.recoverable)return {scheduled:false,reason:stillPending.reason||'unrecoverable'};
    if(!stillPending.needsRollback){detachedRecoveryAttempts.delete(paths.data);return {scheduled:false,reason:'none'};}
    const stillThrottled=checkDetachedRecoveryThrottle(paths.data,stillPending.markerKey,currentTime,cooldownMs,maxAttempts);
    if(stillThrottled)return stillThrottled;
    if(isMaintenanceLockBusy(paths))return {scheduled:false,reason:'busy'};
    const attempt=recordDetachedRecoveryAttempt(paths.data,stillPending.markerKey,currentTime);
    job=join(paths.data,'jobs',randomUUID());
    assertOwned(paths,job);
    const root=dirname(dirname(fileURLToPath(import.meta.url)));
    stageWorkerBootstrap(root,job);
    const previousState=readUpdateStateBestEffort(paths);
    const plan={
      format:1,
      kind:'recover-install',
      recoveryId:stillPending.id,
      home:paths.home,
      job,
      lockNonce,
      ...(previousState?.version?{version:previousState.version}:{})
    };
    const planPath=join(job,'plan.json');
    atomicJson(planPath,plan);
    const pid=await launch(join(job,'bootstrap','scripts','update-worker.mjs'),planPath);
    const lock=join(paths.data,'update.lock');
    try{
      if(existsSync(lock)){
        const current=JSON.parse(readFileSync(lock,'utf8'));
        if(current.nonce===lockNonce){
          atomicJson(lock,{...current,pid,nonce:lockNonce});
          if(pid!==process.pid)activeUpdateLocks.delete(lockNonce);
        }
      }
    }catch{}
    handedOff=true;
    return {scheduled:true,pid,attempt:attempt.attempts};
  }catch(error){
    if(job){
      try{assertOwnedPath(join(paths.data,'jobs'),job);if(existsSync(job))removePathSafe(job);}catch{}
    }
    throw error;
  }finally{
    if(!handedOff)unlock(paths,lockNonce);
    schedulingRecoveryHomes.delete(paths.data);
  }
}
export async function runRecoveryJob(plan,{stop}={}){
  if(plan?.format!==1||plan?.kind!=='recover-install'||typeof plan.home!=='string'||!isAbsolute(plan.home)||!plan.job){
    throw Error('恢复任务无效');
  }
  const paths=installationPaths(plan.home);
  assertOwnedPath(join(paths.data,'jobs'),plan.job);
  if(plan.lockNonce&&inFlightUpdateJobs.has(plan.lockNonce))throw Error('更新正在进行');
  if(plan.lockNonce)inFlightUpdateJobs.add(plan.lockNonce);
  try{
    const previousState=readUpdateStateBestEffort(paths);
    if(!plan.lockNonce||!ownsUpdate(paths,plan.lockNonce))return false;
    const recovered=await recoverInterruptedInstall(paths,{stop,expectedId:plan.recoveryId});
    if(recovered){
      const version=previousState?.version||plan.version;
      updateState(paths,{status:'rolled-back',...(version?{version}:{}),error:'已恢复中断的安装'});
    }
    return recovered;
  }finally{
    if(plan.lockNonce)inFlightUpdateJobs.delete(plan.lockNonce);
    unlock(paths,plan.lockNonce);
    assertOwnedPath(join(paths.data,'jobs'),plan.job);
    if(existsSync(plan.job))removePathSafe(plan.job);
  }
}
export async function reconcileInstallRecovery(home=homedir(),options={}){
  const paths=installationPaths(home);
  const previousState=readUpdateStateBestEffort(paths);
  const pendingRecovery=inspectPendingInstallRecovery(paths);
  if(!pendingRecovery.valid||pendingRecovery.exists&&!pendingRecovery.recoverable){
    return {recovered:false,scheduled:false,reason:pendingRecovery.reason||'unrecoverable'};
  }
  const recovered=await recoverInterruptedInstall(paths,{expectedId:pendingRecovery.id});
  if(recovered){
    detachedRecoveryAttempts.delete(paths.data);
    const next={status:'rolled-back',...(previousState?.version?{version:previousState.version}:{}),error:'已恢复中断的安装'};
    updateState(paths,next);
    return {recovered:true,scheduled:false,status:next};
  }
  if(isHostManagedSidecar(paths)){
    const pending=inspectPendingInstallRecovery(paths);
    if(!pending.exists||(pending.valid&&pending.recoverable&&!pending.needsRollback)){
      detachedRecoveryAttempts.delete(paths.data);
    }else if(pending.needsRollback&&!isMaintenanceLockBusy(paths)){
      try{
        const result=await scheduleDetachedInstallRecovery(home,options);
        if(result?.scheduled){
          try{options?.onRecoveryScheduled?.(result);}catch{}
          return {recovered:false,scheduled:true,result};
        }
      }catch{}
    }
  }
  return {recovered:false,scheduled:false};
}
export function updateState(homeOrPaths,value){const paths=typeof homeOrPaths==='string'?installationPaths(homeOrPaths):homeOrPaths;assertOwned(paths,paths.data);atomicJson(join(paths.data,'update-state.json'),{...value,at:Date.now()});}
function unlock(paths,nonce){releaseLockFile(join(paths.data,'update.lock'),nonce,{activeLocks:activeUpdateLocks,ownerRoot:ownedRoot(paths,join(paths.data,'update.lock'))});}
function lockUpdate(paths){
  assertOwned(paths,paths.data);mkdirSync(paths.data,{recursive:true});
  return acquireLockFile(join(paths.data,'update.lock'),{busyMessage:'更新正在进行',activeLocks:activeUpdateLocks,ownerRoot:ownedRoot(paths,join(paths.data,'update.lock'))});
}
export function mergeLoopbackNoProxy(sourceEnv=process.env){
  const required=['localhost','127.0.0.1','::1','[::1]'];
  const env={...sourceEnv},existing=[];
  for(const [key,val] of Object.entries(env)){
    if(key.toLowerCase()==='no_proxy'){
      if(typeof val==='string'&&val.trim()){
        for(const item of val.split(',')){const trimmed=item.trim();if(trimmed)existing.push(trimmed);}
      }
      delete env[key];
    }
  }
  const seen=new Set(existing.map(v=>v.toLowerCase()));
  for(const host of required){if(!seen.has(host)){existing.push(host);seen.add(host);}}
  const value=existing.join(',');
  env.NO_PROXY=value;env.no_proxy=value;
  return env;
}
function launchWorker(script,plan){
  return new Promise((resolve,reject)=>{
    const env={...mergeLoopbackNoProxy(process.env),ELECTRON_RUN_AS_NODE:'1'};delete env.NODE_OPTIONS;
    const child=spawn(process.execPath,[script,plan],{cwd:tmpdir(),env,windowsHide:true,detached:true,stdio:'ignore'});
    child.once('error',reject);child.once('spawn',()=>{child.unref();resolve(child.pid);});
  });
}
let preparing=false;
export async function startUpdate({currentVersion,expectedVersion,home=homedir(),project=projectInfo(),fetcher,launch=launchWorker,hostPid=process.ppid,canStart}={}){
  const effectiveFetcher=fetcher||createProxyFetcher({home});
  const recovery=await reconcileInstallRecovery(home,{launch});
  if(recovery.reason)throw Error('安装恢复记录异常，请使用完整安装包覆盖修复');
  if(recovery.scheduled||recovery.recovered)throw Error('更新正在进行');
  const state=updateStatus(home);
  if(preparing||['preparing','downloading','verifying','installing'].includes(state.status)&&Date.now()-state.at<UPDATE_TIMEOUT_MS)throw Error('更新正在进行');
  if(typeof canStart==='function'&&!canStart())return{status:'skipped'};
  preparing=true;let job,lockNonce,paths;
  try{
    paths=installationPaths(home);lockNonce=lockUpdate(paths);
    const release=await checkForUpdates({currentVersion,home,project,fetcher:effectiveFetcher});
    if(!ownsUpdate(paths,lockNonce))throw Error('安装已更改，旧更新任务已取消');
    if(release.status==='rate-limited')throw Object.assign(Error('检查更新过于频繁，请稍后再试'),{code:'RATE_LIMITED'});
    if(release.status!=='available'||release.version!==expectedVersion)throw Object.assign(Error('版本信息已变化，请重新检查'),{code:'VERSION_CHANGED',latestRelease:release});
    if(!release.canInstall)throw Error('此版本未提供可校验的安装包');
    if(typeof canStart==='function'&&!canStart()){unlock(paths,lockNonce);return{status:'skipped'};}
    job=join(paths.data,'jobs',randomUUID());assertOwned(paths,job);
    const root=dirname(dirname(fileURLToPath(import.meta.url)));
    // The helper must not import anything from the install it replaces, so give it the whole runtime library.
    stageWorkerBootstrap(root,job);
    const trackedHostPid=Number.isInteger(hostPid)&&hostPid>1?hostPid:0;
    const plan={format:1,home:paths.home,version:release.version,fromVersion:currentVersion,asset:release.asset,job,lockNonce,...(trackedHostPid?{hostPid:trackedHostPid}:{})};atomicJson(join(job,'plan.json'),plan);
    updateState(paths,{status:'preparing',version:release.version});const pid=await launch(join(job,'bootstrap','scripts','update-worker.mjs'),join(job,'plan.json'));
    const lock=join(paths.data,'update.lock');try{if(existsSync(lock)){const current=JSON.parse(readFileSync(lock,'utf8'));if(current.nonce===lockNonce){atomicJson(lock,{...current,pid,nonce:lockNonce});if(pid!==process.pid)activeUpdateLocks.delete(lockNonce);}}}catch{}
    return{status:'preparing',version:release.version};
  }catch(error){
    try{
      if(job&&paths){
        assertOwnedPath(join(paths.data,'jobs'),job);
        removePathSafe(job);
        if(ownsUpdate(paths,lockNonce))updateState(paths,{status:'failed'});
      }
    }finally{if(paths)unlock(paths,lockNonce);}
    throw error;
  }
  finally{preparing=false;}
}

async function download(url,fetcher,maxSize,timeoutMs=45000){
  const value=new URL(url);if(value.protocol!=='https:'||value.hostname!=='github.com'||value.username||value.password)throw Error('更新下载地址无效');
  const response=await fetcher(url,{signal:AbortSignal.timeout(timeoutMs),redirect:'follow'});
  try {
    if(!response.ok)throw Error('下载安装包失败');
    if(response.url){const final=new URL(response.url);if(final.protocol!=='https:'||final.hostname!=='github.com'&&!final.hostname.endsWith('.githubusercontent.com'))throw Error('更新下载跳转地址无效');}
  } catch (error) {
    await discardResponseBody(response);
    throw error;
  }
  const chunks=[];let size=0;
  for await(const chunk of response.body){size+=chunk.length;if(size>maxSize)throw Error('安装包超过大小限制');chunks.push(Buffer.from(chunk));}
  return Buffer.concat(chunks);
}
export async function runUpdateJob(plan,{fetcher,isHostAlive=isProcessAlive,verify=async({paths,version})=>Number.isInteger(plan?.hostPid)&&plan.hostPid>1&&!isHostAlive(plan.hostPid)?{skipped:'host-exited'}:waitForRuntime(join(paths.data,'runtime'),version)}={}){
  const {home,version,asset,job}=plan||{};
  if(plan?.format!==1||typeof home!=='string'||!isAbsolute(home)||!/^\d+\.\d+\.\d+$/.test(version)||!asset?.name||!job)throw Error('更新任务无效');
  const effectiveFetcher=fetcher||createProxyFetcher({home});
  const paths=installationPaths(home);assertOwnedPath(join(paths.data,'jobs'),job);
  if(plan.lockNonce&&inFlightUpdateJobs.has(plan.lockNonce))throw Error('更新正在进行');
  if(plan.lockNonce)inFlightUpdateJobs.add(plan.lockNonce);
  const active=()=>!plan.lockNonce||ownsUpdate(paths,plan.lockNonce);
  const progress=status=>{
    if(!active())throw Error('安装已更改，旧更新任务已取消');
    updateState(paths,{status,version});
  };
  try{
    progress('downloading');
    const {bundle}=await fetchVerifiedUpdatePackage(asset,version,{fetcher:effectiveFetcher,onVerify:()=>progress('verifying')});
    progress('installing');
    const result=await installPlugin({home,bundle,verify,updateJob:plan.lockNonce?plan:null});
    if(active())updateState(paths,{status:'completed',version});return result;
  }catch(error){if(active())updateState(paths,{status:error.rolledBack?'rolled-back':'failed',version});throw error;}
  finally{if(plan.lockNonce)inFlightUpdateJobs.delete(plan.lockNonce);unlock(paths,plan.lockNonce);assertOwnedPath(join(paths.data,'jobs'),job);if(existsSync(job))removePathSafe(job);}
}

export async function fetchVerifiedUpdatePackage(asset,version,{fetcher=fetch,onVerify=()=>{}}={}){
  let expected=asset.sha256;
  if(!expected&&asset.checksumUrl){const content=(await download(asset.checksumUrl,fetcher,4096)).toString('utf8').trim();const match=content.match(/^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i);if(match?.[2]!==asset.name)throw Error('校验文件无效');expected=match[1].toLowerCase();}
  if(!/^[a-f0-9]{64}$/.test(expected||''))throw Error('安装包缺少校验信息');
  // 150 s stays under the 180 s window after which updateStatus reports a stalled job as failed.
  const bytes=await download(asset.url,fetcher,MAX_UPDATE_BYTES,150000);onVerify();
  if(sha256(bytes)!==expected)throw Error('安装包校验失败');
  return {bytes,bundle:decodePackage(bytes,version)};
}

const COMPAT_RECOVERY_RETRY_MS = 30 * 60 * 1000;
const COMPAT_RECOVERY_RATE_LIMIT_MS = 60 * 60 * 1000;
const COMPAT_RECOVERY_ERROR_BACKOFF_MS = 5 * 60 * 1000;
const COMPAT_ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;

function recoveryAttemptPath(home) {
  const paths = installationPaths(home);
  return assertOwned(paths, join(paths.data, 'compat-recovery.json'));
}

function readRecoveryAttempt(home) {
  try {
    const raw = JSON.parse(readFileSync(recoveryAttemptPath(home), 'utf8'));
    if (raw && isPackageVersion(raw.version) && Number.isFinite(raw.at)) return raw;
  } catch {}
  return null;
}

export function createCompatibilityRecoveryCoordinator({
  currentVersion,
  home = homedir(),
  settings,
  remoteSsh = false,
  now = () => Date.now(),
  checkUpdates = checkForUpdates,
  getUpdateStatus = updateStatus,
  installUpdate = startUpdate,
  onStatus = () => {},
  onCheckResult = null,
  retryIntervalMs = COMPAT_RECOVERY_RETRY_MS,
  rateLimitBackoffMs = COMPAT_RECOVERY_RATE_LIMIT_MS,
  errorBackoffMs = COMPAT_RECOVERY_ERROR_BACKOFF_MS,
  attemptTtlMs = COMPAT_ATTEMPT_TTL_MS
} = {}) {
  let disposed = false;
  let inFlight = false;
  let incompatible = false;
  let recoveryEpoch = 0;
  let lastClientVersion = '';
  let nextCheckAt = 0;
  let lastNotifiedVersion = '';
  let installBackoffUntil = 0;
  let attemptRecord = readRecoveryAttempt(home);

  const alreadyAttempted = version => Boolean(
    attemptRecord?.version === version && now() - attemptRecord.at < attemptTtlMs
  );

  const saveAttempt = record => {
    try {
      const path = recoveryAttemptPath(home);
      if (record) atomicJson(path, record);
      else if (existsSync(path)) unlinkSync(path);
      return true;
    } catch (err) {
      onStatus(`[update] 无法保存兼容性恢复记录: ${err.message}`);
      return false;
    }
  };

  const notifyAvailable = version => {
    if (version === lastNotifiedVersion) return;
    lastNotifiedVersion = version;
    onStatus(`[update] 发现新版本 v${version}，当前未提供可直接热更新的安装包。可从项目发布页下载并覆盖安装，更新后重启 Antigravity。`);
  };

  const effectiveRetryMs = result => (result?.status === 'available' && !result.canInstall
    ? Math.min(retryIntervalMs, 15 * 60 * 1000)
    : retryIntervalMs);

  const isAvailableUpgrade = result => {
    const candidateVersion = String(result?.version || '').trim();
    if (!candidateVersion || result?.status !== 'available') return false;
    return isPackageVersion(candidateVersion) && compareVersions(candidateVersion, currentVersion) === 1;
  };

  return {
    reset() {
      if (incompatible) recoveryEpoch += 1;
      if (attemptRecord) {
        attemptRecord = null;
        saveAttempt(null);
      }
      incompatible = false;
      nextCheckAt = 0;
      installBackoffUntil = 0;
      lastNotifiedVersion = '';
    },
    dispose() {
      disposed = true;
      incompatible = false;
      recoveryEpoch += 1;
    },
    async report({ error = '', clientVersion = '' } = {}) {
      if (disposed) return { action: 'skip', reason: 'disposed' };
      if (remoteSsh) return { action: 'skip', reason: 'remote-ssh' };
      if (!isPackageVersion(currentVersion)) return { action: 'skip', reason: 'invalid-version' };
      incompatible = true;
      if (inFlight) return { action: 'skip', reason: 'in-flight' };

      const cur = settings?.get?.() || {};
      if (cur.enabled === false) return { action: 'skip', reason: 'disabled' };
      if (cur.autoCheckUpdates === false) return { action: 'skip', reason: 'auto-check-disabled' };

      const cleanClient = String(clientVersion || '').trim().slice(0, 40);
      if (cleanClient && lastClientVersion && cleanClient !== lastClientVersion) {
        lastClientVersion = cleanClient;
        nextCheckAt = 0;
        lastNotifiedVersion = '';
      } else if (cleanClient && !lastClientVersion) {
        lastClientVersion = cleanClient;
      }

      const ts = now();
      if (ts < installBackoffUntil) {
        return { action: 'skip', reason: 'cooldown', nextCheckAt: installBackoffUntil };
      }
      if (nextCheckAt > 0 && ts < nextCheckAt) {
        return { action: 'skip', reason: 'cooldown', nextCheckAt };
      }

      inFlight = true;
      try {
        const checkEpoch = recoveryEpoch;
        const st = await getUpdateStatus(home);
        if (['preparing', 'downloading', 'verifying', 'installing'].includes(st?.status)) {
          return { action: 'skip', reason: 'update-in-progress', status: st.status, version: st.version || '' };
        }

        let checked;
        try {
          checked = await checkUpdates({ currentVersion, home });
          try { onCheckResult?.(checked); } catch {}
        } catch (err) {
          nextCheckAt = now() + errorBackoffMs;
          return { action: 'checked', status: 'error', error: err?.message || String(err), nextCheckAt };
        }
        if (checked?.status === 'rate-limited') {
          nextCheckAt = now() + rateLimitBackoffMs;
          return { action: 'checked', status: 'rate-limited', nextCheckAt };
        }
        nextCheckAt = now() + effectiveRetryMs(checked);

        const latestSettings = settings?.get?.() || {};
        if (disposed || !incompatible || checkEpoch !== recoveryEpoch || latestSettings.enabled === false || latestSettings.autoCheckUpdates === false) {
          return { action: 'skip', reason: 'preferences-changed' };
        }
        if (!isAvailableUpgrade(checked)) {
          return { action: 'checked', status: checked?.status || 'current', version: String(checked?.version || '') };
        }

        const candidateVersion = String(checked.version).trim();
        if (latestSettings.autoInstallUpdates !== true) {
          if (!checked.canInstall) notifyAvailable(candidateVersion);
          return { action: 'available', version: candidateVersion, canInstall: Boolean(checked.canInstall) };
        }
        if (!checked.canInstall) {
          notifyAvailable(candidateVersion);
          return { action: 'skip', reason: 'not-installable', version: candidateVersion };
        }
        if (!isSameMajorVersion(currentVersion, candidateVersion)) {
          return { action: 'skip', reason: 'cross-major', version: candidateVersion };
        }
        if (alreadyAttempted(candidateVersion)) {
          return { action: 'skip', reason: 'already-attempted', version: candidateVersion };
        }
        if (st?.version === candidateVersion && ['completed', 'failed', 'rolled-back'].includes(st.status)) {
          attemptRecord = { version: candidateVersion, at: now() };
          saveAttempt(attemptRecord);
          return { action: 'skip', reason: `previous-${st.status}`, version: candidateVersion };
        }

        const attemptEpoch = recoveryEpoch;
        const canStart = () => {
          const latest = settings?.get?.() || {};
          return !disposed
            && incompatible
            && attemptEpoch === recoveryEpoch
            && latest.enabled !== false
            && latest.autoCheckUpdates !== false
            && latest.autoInstallUpdates === true;
        };
        if (!canStart()) return { action: 'skip', reason: 'preferences-changed' };

        // Persist the attempt before spawning the update worker so a restart+rollback cannot loop.
        const attempt = { version: candidateVersion, at: now() };
        const previous = attemptRecord;
        attemptRecord = attempt;
        const cancelAttempt = () => {
          if (attemptRecord !== attempt) return;
          attemptRecord = previous;
          saveAttempt(previous);
        };
        if (!saveAttempt(attempt)) {
          attemptRecord = previous;
          installBackoffUntil = now() + errorBackoffMs;
          return { action: 'skip', reason: 'attempt-state-error' };
        }

        const detail = error ? ` (${String(error).slice(0, 120)})` : '';
        onStatus(`[update] 检测到界面兼容失败${detail}，正在自动热更新至 v${candidateVersion}`);
        try {
          const res = await installUpdate({
            currentVersion,
            expectedVersion: candidateVersion,
            home,
            canStart
          });
          if (res?.status === 'skipped') {
            cancelAttempt();
            return { action: 'skip', reason: 'install-skipped', version: candidateVersion };
          }
          nextCheckAt = now() + retryIntervalMs;
          return { action: 'installing', version: candidateVersion, result: res };
        } catch (err) {
          if (err?.code === 'VERSION_CHANGED') {
            cancelAttempt();
            nextCheckAt = 0;
            return { action: 'retry', reason: 'version-changed', latestVersion: String(err.latestRelease?.version || '') };
          }
          if (err?.code === 'RATE_LIMITED') {
            cancelAttempt();
            installBackoffUntil = now() + rateLimitBackoffMs;
            nextCheckAt = installBackoffUntil;
            return { action: 'failed', reason: 'rate-limited', error: err.message };
          }
          if (err?.message === '更新正在进行') {
            cancelAttempt();
            return { action: 'skip', reason: 'update-in-progress' };
          }
          onStatus(`[update] 界面兼容失败后自动更新未成功 (v${candidateVersion}): ${err?.message || err}`);
          return { action: 'failed', reason: 'install-error', version: candidateVersion, error: err?.message || String(err) };
        }
      } finally {
        inFlight = false;
      }
    }
  };
}
