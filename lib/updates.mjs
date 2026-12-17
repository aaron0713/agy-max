import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { releaseName } from './package.mjs';
import { createProxyFetcher, discardResponseBody } from './proxy.mjs';

export function projectInfo(){
  let config={};try{config=JSON.parse(readFileSync(new URL('../project.json',import.meta.url),'utf8'))||{};}catch{}
  return {name:typeof config.name==='string'&&config.name.trim()?config.name.trim().slice(0,80):'Antigravity Max',
    githubUrl:typeof config.githubUrl==='string'?config.githubUrl:'',pluginsUrl:typeof config.pluginsUrl==='string'?config.pluginsUrl:'',subscriptionUrl:typeof config.subscriptionUrl==='string'?config.subscriptionUrl:''};
}

export function githubRepository(url){
  try{const value=new URL(url),match=value.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)\/?$/),repo=match?.[2].replace(/\.git$/,'');if(value.protocol==='https:'&&value.hostname==='github.com'&&!value.port&&!value.username&&!value.password&&!value.search&&!value.hash&&match&&repo)return {owner:match[1],repo};}catch{}
  return null;
}

export function isPackageVersion(value){
  return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(String(value||'').trim());
}

export function isSameMajorVersion(fromVersion,toVersion){
  const a=String(fromVersion||'').trim(),b=String(toVersion||'').trim();
  if(!isPackageVersion(a)||!isPackageVersion(b))return false;
  return a.split('.')[0]===b.split('.')[0];
}

export function compareVersions(a,b){
  const parse=value=>String(value).trim().match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  const x=parse(a),y=parse(b);if(!x||!y)return null;
  for(let i=1;i<=3;i++){const left=BigInt(x[i]),right=BigInt(y[i]);if(left!==right)return left>right?1:-1;}
  if(!x[4]&&!y[4])return 0;if(!x[4])return 1;if(!y[4])return -1;
  const left=x[4].split('.'),right=y[4].split('.');
  for(let i=0;i<Math.max(left.length,right.length);i++){
    if(left[i]===undefined)return -1;if(right[i]===undefined)return 1;if(left[i]===right[i])continue;
    const ln=/^\d+$/.test(left[i]),rn=/^\d+$/.test(right[i]);
    if(ln&&rn)return BigInt(left[i])>BigInt(right[i])?1:-1;
    if(ln!==rn)return ln?-1:1;return left[i]>right[i]?1:-1;
  }
  return 0;
}

function releaseLinks(repo, tag, version, available) {
  const releaseUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(tag)}`;
  if (!available) return { releaseUrl };
  const zip = `agy-max-v${version}.zip`;
  return { releaseUrl, upgradePrompt: {
    zh: `请从 ${releaseUrl} 下载官方 ${zip}，解压后按 docs/INSTALL_AGENT.md 用当前系统的安装脚本覆盖升级。不要先卸载，保留现有聊天、设置和已选模块。装完核对版本是 ${version}，再提醒我完成当前任务后重启 Antigravity。`,
    en: `Upgrade Antigravity Max to ${version} using the official ${zip} at ${releaseUrl}. Extract it and follow docs/INSTALL_AGENT.md to install over my current copy. Keep my chats, settings and module choices. Verify the installed version, then remind me to restart Antigravity after my current task.`
  } };
}

export async function checkForUpdates({currentVersion,home=homedir(),project=projectInfo(),fetcher}={}){
  const repo=githubRepository(project.githubUrl);
  if(!project.githubUrl)return {status:'unconfigured',currentVersion};
  if(!repo)return {status:'invalid-config',currentVersion};
  const effectiveFetcher=fetcher||createProxyFetcher({home});
  const response=await effectiveFetcher(`https://api.github.com/repos/${repo.owner}/${repo.repo}/releases/latest`,{
    headers:{Accept:'application/vnd.github+json','User-Agent':'agy-max/'+currentVersion},signal:AbortSignal.timeout(7000),redirect:'error'
  });
  if(!response.ok){
    await discardResponseBody(response);
    if(response.status===404)return {status:'no-release',currentVersion};
    if(response.status===403||response.status===429)return checkViaReleaseFeed({repo,currentVersion,fetcher:effectiveFetcher});
    throw new Error('更新服务暂时不可用');
  }
  const content=await response.text();if(content.length>1024*1024)throw new Error('更新信息过大');
  const release=JSON.parse(content),comparison=compareVersions(release.tag_name,currentVersion);
  if(!release.draft&&!release.prerelease&&typeof release.tag_name==='string'&&release.tag_name.includes('-')){
    return checkViaReleaseFeed({repo,currentVersion,fetcher:effectiveFetcher});
  }
  if(release.draft||release.prerelease||comparison===null)return {status:'unsupported-release',currentVersion};
  const version=release.tag_name.replace(/^v/,'');
  const packageName=releaseName(version),assets=Array.isArray(release.assets)?release.assets:[];
  const asset=assets.find(item=>item.name===packageName&&item.state==='uploaded'),checksum=assets.find(item=>item.name===packageName+'.sha256'&&item.state==='uploaded');
  const base=`https://github.com/${repo.owner}/${repo.repo}/releases/download/${encodeURIComponent(release.tag_name)}/`;
  const digest=asset?.digest?.match?.(/^sha256:([a-f0-9]{64})$/i)?.[1]?.toLowerCase();
  return {status:comparison>0?'available':'current',currentVersion,version,
    ...releaseLinks(repo,release.tag_name,version,comparison>0),
    notes:typeof release.body==='string'?release.body.slice(0,12000):'',canInstall:!!asset&&!!(digest||checksum),
    asset:asset?{name:packageName,url:base+encodeURIComponent(packageName),sha256:digest,checksumUrl:checksum?base+encodeURIComponent(checksum.name):undefined}:undefined};
}

// Unauthenticated API calls are capped at 60/h per IP; the public Atom feed is not.
// The installer still verifies the package against the release's .sha256 before installing.
async function checkViaReleaseFeed({repo,currentVersion,fetcher}){
  const feed=await fetcher(`https://github.com/${repo.owner}/${repo.repo}/releases.atom`,{
    headers:{Accept:'application/atom+xml','User-Agent':'agy-max/'+currentVersion},signal:AbortSignal.timeout(7000),redirect:'error'
  });
  if(!feed.ok){await discardResponseBody(feed);return {status:'rate-limited',currentVersion};}
  const xml=(await feed.text()).slice(0,512*1024);
  const prefix=`/${repo.owner}/${repo.repo}/releases/tag/`;
  const tags=[...xml.matchAll(/href="https:\/\/github\.com([^"]+)"/g)].map(m=>m[1]).filter(path=>path.startsWith(prefix))
    .map(path=>{try{return decodeURIComponent(path.slice(prefix.length));}catch{return '';}})
    .filter(tag=>!tag.includes('-')&&compareVersions(tag,currentVersion)!==null);
  const tag=tags.sort((a,b)=>compareVersions(b,a))[0];
  if(!tag)return {status:'no-release',currentVersion};
  const version=tag.replace(/^v/,''),packageName=releaseName(version),comparison=compareVersions(tag,currentVersion);
  const base=`https://github.com/${repo.owner}/${repo.repo}/releases/download/${encodeURIComponent(tag)}/`;
  return {status:comparison>0?'available':'current',currentVersion,version,source:'feed',
    ...releaseLinks(repo,tag,version,comparison>0),notes:'',canInstall:true,
    asset:{name:packageName,url:base+encodeURIComponent(packageName),checksumUrl:base+encodeURIComponent(packageName+'.sha256')}};
}
