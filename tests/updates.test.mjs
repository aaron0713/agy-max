import test from 'node:test';
import assert from 'node:assert/strict';
import {checkForUpdates,compareVersions,githubRepository,isPackageVersion,isSameMajorVersion} from '../lib/updates.mjs';
import {PACKAGE_ITEMS,releaseName} from '../lib/package.mjs';

test('release comparison uses version numbers and stable/prerelease ordering',()=>{
  assert.equal(compareVersions('v2.11.0','2.9.9'),1);assert.equal(compareVersions('2.11.0','2.11.0'),0);
  assert.equal(compareVersions('2.10.0','2.11.0'),-1);assert.equal(compareVersions('2.11.0','2.11.0-rc.1'),1);
  assert.equal(compareVersions('2.11.0-rc.10','2.11.0-rc.2'),1);assert.equal(compareVersions('garbage','2.11.0'),null);
  assert.equal(isPackageVersion('1.6.1'),true);
  assert.equal(isPackageVersion('1.6.1-rc.1'),false);
  assert.equal(isSameMajorVersion('1.6.1','1.7.0'),true);
  assert.equal(isSameMajorVersion('1.6.1','2.0.0'),false);
  assert.equal(isSameMajorVersion('bad','1.7.0'),false);
});

test('unconfigured or invalid repositories make no network request',async()=>{
  const fetcher=()=>{throw Error('Unexpected request');};
  assert.equal((await checkForUpdates({currentVersion:'2.11.0',project:{githubUrl:''},fetcher})).status,'unconfigured');
  for(const githubUrl of ['https://example.com/owner/repo','http://github.com/owner/repo','https://token@github.com/owner/repo']){
    assert.equal((await checkForUpdates({currentVersion:'2.11.0',project:{githubUrl},fetcher})).status,'invalid-config');
  }
  assert.deepEqual(githubRepository('https://github.com/owner/repo.git'),{owner:'owner',repo:'repo'});
});

test('update check queries only published releases and reports unavailable versions and failures honestly',async()=>{
  const options={currentVersion:'2.11.0',project:{githubUrl:'https://github.com/owner/repo'}};
  const fetcher=async(url,config)=>{assert.equal(url,'https://api.github.com/repos/owner/repo/releases/latest');assert.ok(config.signal);return new Response(JSON.stringify({tag_name:'v2.12.0',body:'Release notes',html_url:'https://untrusted.example/download'}));};
  const result=await checkForUpdates({...options,fetcher});assert.equal(result.status,'available');assert.equal(result.version,'2.12.0');assert.equal(result.notes,'Release notes');assert.equal(result.releaseUrl,'https://github.com/owner/repo/releases/tag/v2.12.0');
  assert.ok(result.upgradePrompt.zh.includes(result.releaseUrl));
  assert.ok(result.upgradePrompt.en.includes('agy-max-v2.12.0.zip'));
  for(const [code,status] of [[404,'no-release'],[429,'rate-limited'],[403,'rate-limited']])assert.equal((await checkForUpdates({...options,fetcher:async()=>new Response('',{status:code})})).status,status);
  assert.equal((await checkForUpdates({...options,fetcher:async()=>new Response(JSON.stringify({tag_name:'v2.11.0'}))})).status,'current');
  assert.equal((await checkForUpdates({...options,fetcher:async()=>new Response(JSON.stringify({tag_name:'v2.12.0',prerelease:true}))})).status,'unsupported-release');
  // A beta/rc tag accidentally published without GitHub's prerelease flag falls back to the stable feed so users are not nagged
  const accidentalBeta=await checkForUpdates({
    ...options,
    fetcher:async url=>url.endsWith('/releases/latest')
      ?new Response(JSON.stringify({tag_name:'v2.13.0-beta.1',prerelease:false}))
      :new Response('<feed><entry><link rel="alternate" type="text/html" href="https://github.com/owner/repo/releases/tag/v2.13.0-beta.1"/></entry><entry><link rel="alternate" type="text/html" href="https://github.com/owner/repo/releases/tag/v2.11.0"/></entry></feed>')
  });
  assert.equal(accidentalBeta.status,'current');
  await assert.rejects(()=>checkForUpdates({...options,fetcher:async()=>{throw Error('offline');}}),/offline/);
  await assert.rejects(()=>checkForUpdates({...options,fetcher:async()=>new Response('{bad json')}));
});

test('auto-update only installs the current package format, rejecting previous asset names',async()=>{
  const asset=name=>({name,state:'uploaded',digest:'sha256:'+'a'.repeat(64)});
  const check=assets=>checkForUpdates({currentVersion:'1.4.5',project:{githubUrl:'https://github.com/owner/repo'},fetcher:async()=>new Response(JSON.stringify({tag_name:'v1.4.5',assets}))});
  assert.equal(releaseName('1.4.5'),'agy-max-v1.4.5.pkg2.gz');
  const current=await check([asset('agy-max-v1.4.5.pkg2.gz')]);
  assert.equal(current.canInstall,true);assert.equal(current.asset.name,'agy-max-v1.4.5.pkg2.gz');
  assert.equal((await check([asset('agy-max-v1.4.5.pkg.gz')])).canInstall,false);
  assert.equal((await check([asset('agy-max-v1.4.5.bundle.gz')])).canInstall,false);
});

test('package top-level layout is frozen for the current asset name',()=>{
  // Older updaters reject unknown top-level entries. If this list changes, rename releaseName() in lib/package.mjs too.
  assert.deepEqual(PACKAGE_ITEMS,['packages','vendor','ui','assets','rules','skills','sidecars','lib','scripts','docs','package.json','package-lock.json','plugin.json','hooks.json','mcp_config.json','project.json','README.md','README_EN.md','LICENSE','install.ps1','uninstall.ps1','install.sh','uninstall.sh']);
});

test('rate-limited API falls back to the public releases feed and keeps checksum verification',async()=>{
  const feed=`<feed><entry><link rel="alternate" type="text/html" href="https://github.com/owner/repo/releases/tag/v2.13.0-beta.1"/></entry>
<entry><link rel="alternate" type="text/html" href="https://github.com/owner/repo/releases/tag/v2.12.1"/></entry>
<entry><link rel="alternate" type="text/html" href="https://github.com/evil/repo/releases/tag/v9.9.9"/></entry>
<entry><link rel="alternate" type="text/html" href="https://github.com/owner/repo/releases/tag/v2.12.0"/></entry></feed>`;
  const urls=[];
  const fetcher=async url=>{urls.push(url);return url.startsWith('https://api.github.com/')?new Response('',{status:403}):new Response(feed);};
  const result=await checkForUpdates({currentVersion:'2.11.0',project:{githubUrl:'https://github.com/owner/repo'},fetcher});
  assert.deepEqual(urls,['https://api.github.com/repos/owner/repo/releases/latest','https://github.com/owner/repo/releases.atom']);
  assert.equal(result.status,'available');assert.equal(result.version,'2.12.1');assert.equal(result.canInstall,true);
  assert.match(result.asset.checksumUrl,/^https:\/\/github\.com\/owner\/repo\/releases\/download\/v2\.12\.1\/.+\.sha256$/);
  assert.equal(result.asset.sha256,undefined);
  assert.ok(result.upgradePrompt.zh.includes('agy-max-v2.12.1.zip'));
  const empty=await checkForUpdates({currentVersion:'2.11.0',project:{githubUrl:'https://github.com/owner/repo'},fetcher:async url=>url.startsWith('https://api.github.com/')?new Response('',{status:429}):new Response('<feed></feed>')});
  assert.equal(empty.status,'no-release');
});

test('update check honors configured proxy in settings.json when NODE_USE_ENV_PROXY=0',async()=>{
  const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs');
  const {createServer}=await import('node:http');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const home=mkdtempSync(join(tmpdir(),'agy-update-proxy-'));
  const dataDir=join(home,'.gemini','antigravity','plugin_data','agy-max');
  mkdirSync(dataDir,{recursive:true});
  let connectHits=0;
  const proxy=createServer();
  proxy.on('connect',(req,socket)=>{
    connectHits++;
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    socket.end();
  });
  await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
  try{
    writeFileSync(join(dataDir,'settings.json'),JSON.stringify({
      proxyEnabled:true,
      proxyUrl:`http://127.0.0.1:${proxy.address().port}`
    }));
    const prevFetch=globalThis.fetch;
    globalThis.fetch=async()=>{throw new Error('direct fetch blocked');};
    try{
      await assert.rejects(()=>checkForUpdates({currentVersion:'1.4.7',home,project:{githubUrl:'https://github.com/owner/repo'}}),/代理拒绝连接/);
      assert.equal(connectHits,1,'checkForUpdates must attempt the configured HTTP CONNECT proxy');
    }finally{globalThis.fetch=prevFetch;}
  }finally{
    await new Promise(r=>proxy.close(r));
    rmSync(home,{recursive:true,force:true});
  }
});
