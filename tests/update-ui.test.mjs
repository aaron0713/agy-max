import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

function surface(release,project={name:'Antigravity Max'},writeClipboardText=async()=>{}){
  const states=[],effects=[],calls=[];let index=0,status={status:'idle'};
  const React={createElement:(type,props,...children)=>({type,props:props||{},children}),Fragment:'fragment',useState:initial=>{const n=index++;if(!(n in states))states[n]=initial;return[states[n],value=>{states[n]=value;}];},useEffect:effect=>effects.push(effect)};
  const context=vm.createContext({React,document:{createElement:()=>({dataset:{},remove(){}}),head:{append(){}}},URL,setInterval:()=>1,clearInterval(){},UP:'row',TP:'card',VP:'section',Uy:'button',k0:'disclosure',dq:'icon'});
  vm.runInContext(readFileSync(new URL('../lib/native-panels.js',import.meta.url),'utf8'),context);
  const panels=context.__agyPanels({version:'2.12.0',project,writeClipboardText,t:value=>value,options:()=>({language:'en'}),request:async(method,payload)=>{calls.push({method,payload});if(method==='update.check')return release;if(method==='update.install')return{status:'preparing',version:release.version};return status;}});
  const render=()=>{index=0;return panels.About();};
  function find(node,id){if(!node||typeof node!=='object')return null;if(node.props?.['data-testid']===id)return node;for(const value of [...node.children||[],node.props?.label,node.props?.rightElement]){const values=Array.isArray(value)?value:[value];for(const item of values){const found=find(item,id);if(found)return found;}}return null;}
  return{calls,render,find,effects,setStatus:value=>{status=value;}};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('Updates panel shows current version cleanly and validates project GitHub link',()=>{
  const project={name:'Antigravity Max',githubUrl:'https://github.com/wangbingnan136/agy-max'};
  const ui=surface(null,project),tree=ui.render(),card=tree.children[0],rows=card.children;
  assert.equal(rows.filter(row=>row?.type==='row').length,2);
  const anchor=ui.find(tree,'agy-project-link');
  assert.equal(anchor.type,'a');assert.equal(anchor.children[0],project.name);
  assert.equal(anchor.props.href,project.githubUrl);assert.equal(anchor.props.target,'_blank');assert.equal(anchor.props.rel,'noopener noreferrer');
  assert.equal(ui.find(rows[0],'agy-about-version').children[0],'v2.12.0');
  assert.ok(ui.find(rows[1],'agy-check-update'));
  assert.ok(ui.find(rows[1],'agy-auto-update'));
  assert.equal(ui.find(tree,'agy-about-credits'),null);
});

test('Updates panel renders plain project name when GitHub link is missing or unsafe',()=>{
  for(const url of [undefined,'','javascript:alert(1)','data:text/html,test','https://user:secret@example.com/']){
    const ui=surface(null,{name:'Antigravity Max',githubUrl:url}),tree=ui.render();
    assert.equal(ui.find(tree,'agy-project-link'),null);
    const name=ui.find(tree,'agy-project-name');assert.equal(name.type,'span');assert.equal(name.children[0],'Antigravity Max');assert.equal(name.props.href,undefined);
  }
});

test('Updates panel supports manual check+install as well as one-click auto-update with progress and rollback',async()=>{
  const ui=surface({status:'available',version:'2.13.0',canInstall:true,releaseUrl:'https://github.com/test/project/releases/tag/v2.13.0'});
  ui.find(ui.render(),'agy-check-update').props.onClick();await tick();let tree=ui.render();assert.ok(ui.find(tree,'agy-install-update'));
  ui.find(tree,'agy-install-update').props.onClick();await tick();tree=ui.render();assert.equal(ui.find(tree,'agy-install-update').props.disabled,true);
  assert.deepEqual(ui.calls.find(call=>call.method==='update.install').payload.version,'2.13.0');assert.ok(ui.find(tree,'agy-install-status').children.includes('Preparing update…'));
  ui.setStatus({status:'rolled-back'});ui.effects[0]();await tick();tree=ui.render();assert.equal(ui.find(tree,'agy-install-status').children[0],'Update failed. Previous version restored.');
  ui.setStatus({status:'completed'});ui.effects[0]();await tick();assert.equal(ui.find(ui.render(),'agy-install-status').children[0],'Update installed');

  // Direct one-click Auto update checks first and triggers update.install automatically
  const oneClick=surface({status:'available',version:'2.14.0',canInstall:true,releaseUrl:'https://github.com/test/project/releases/tag/v2.14.0'});
  oneClick.find(oneClick.render(),'agy-auto-update').props.onClick();await tick();await tick();
  assert.deepEqual(oneClick.calls.map(c=>c.method),['update.check','update.install']);
  assert.equal(oneClick.calls[1].payload.version,'2.14.0');

  // Direct one-click Auto update stops cleanly when already up to date
  const upToDate=surface({status:'current',version:'2.12.0'});
  upToDate.find(upToDate.render(),'agy-auto-update').props.onClick();await tick();await tick();
  assert.deepEqual(upToDate.calls.map(c=>c.method),['update.check']);
  assert.ok(upToDate.find(upToDate.render(),'agy-update-status').children[0].children.includes('Up to date'));
});

test('releases without an installable package expose the download page and hide auto-update buttons',async()=>{
  const ui=surface({status:'available',version:'2.13.0',canInstall:false,releaseUrl:'https://github.com/test/project/releases/tag/v2.13.0'});
  ui.find(ui.render(),'agy-check-update').props.onClick();await tick();const tree=ui.render();assert.equal(ui.find(tree,'agy-install-update'),null);assert.equal(ui.find(tree,'agy-auto-update'),null);assert.ok(ui.find(tree,'agy-update-download'));assert.equal(ui.calls.some(call=>call.method==='update.install'),false);
});

test('Updates panel renders GitHub release notes Markdown safely without raw syntax or unsafe links',async()=>{
  const md=[
    '## 中文说明',
    '- **新增功能**：支持 `v2.13.7` [查看详情](https://github.com/wangbingnan136/agy-max)',
    '  - 嵌套子项与 [恶意链接](javascript:alert(1))'
  ].join('\n');
  const ui=surface({status:'available',version:'2.13.8',canInstall:true,notes:md,releaseUrl:'https://github.com/wangbingnan136/agy-max/releases/tag/v2.13.8'});
  ui.find(ui.render(),'agy-check-update').props.onClick();await tick();
  const tree=ui.render();
  const body=ui.find(tree,'agy-release-notes-body');
  assert.ok(body);
  const walk=(node,fn)=>{if(!node||typeof node!=='object')return;fn(node);for(const c of [].concat(node.children||[]))walk(c,fn);};
  const tags=[],links=[],codes=[],strongs=[];
  walk(body,n=>{
    if(typeof n.type==='string')tags.push(n.type);
    if(n.type==='a')links.push(n.props.href);
    if(n.type==='code')codes.push(n.children[0]);
    if(n.type==='strong')strongs.push(n.children[0]);
  });
  assert.ok(tags.includes('h4'));
  assert.ok(tags.includes('ul'));
  assert.deepEqual(strongs,['新增功能']);
  assert.deepEqual(codes,['v2.13.7']);
  assert.deepEqual(links,['https://github.com/wangbingnan136/agy-max']);
});

test('the available-update prompt stays selectable if copying fails and never starts installation',async()=>{
  for(const canInstall of [false,true]){
    const release={status:'available',version:'1.4.5',canInstall,upgradePrompt:{zh:'升级',en:'Install over my existing copy'}};
    let copied,denied=false;
    const ui=surface(release,undefined,async value=>{if(denied)throw Error('unavailable');copied=value;});
    assert.equal(ui.find(ui.render(),'agy-copy-upgrade-prompt'),null);
    ui.find(ui.render(),'agy-check-update').props.onClick();await tick();
    await ui.find(ui.render(),'agy-copy-upgrade-prompt').props.onClick();
    assert.equal(copied,release.upgradePrompt.en);
    denied=true;await ui.find(ui.render(),'agy-copy-upgrade-prompt').props.onClick();
    assert.equal(ui.find(ui.render(),'agy-upgrade-prompt').children[0],release.upgradePrompt.en);
    assert.equal(ui.calls.some(call=>call.method==='update.install'),false);
  }
});

test('Page header renders the Antigravity Max lightning logo beside the title and toggles master switch on click',()=>{
  const states=[];let index=0;let enabled=true;const changes=[];
  const React={createElement:(type,props,...children)=>type?.name==='PageContent'?type({...(props||{}),children}):({type,props:props||{},children}),Fragment:'fragment',useState:initial=>{const n=index++;if(!(n in states))states[n]=typeof initial==='function'?initial():initial;return[states[n],value=>{states[n]=typeof value==='function'?value(states[n]):value;}];},useEffect(){},useRef:v=>({current:v}),useSyncExternalStore:()=>0,useCallback:fn=>fn};
  const context=vm.createContext({React,__agyLogoUrl:'data:image/svg+xml;base64,PHN2Zy8+',document:{createElement:()=>({dataset:{},remove(){}}),head:{append(){}}},URL,setInterval:()=>1,clearInterval(){},UP:'row',TP:'card',VP:'section',Uy:'button',XP:'switch',k0:'disclosure',dq:'icon',Sy:'tooltip'});
  vm.runInContext(readFileSync(new URL('../lib/native-panels.js',import.meta.url),'utf8'),context);
  const panels=context.__agyPanels({version:'1.4.9',t:v=>v,options:()=>({enabled,language:'zh-CN'}),change:async patch=>{changes.push(patch);if('enabled' in patch)enabled=patch.enabled;},dashboard:()=>null,loadDashboard:async()=>{},subscribe:()=>()=>{},revision:()=>0});
  const find=(node,pred)=>{if(!node||typeof node!=='object')return null;if(pred(node))return node;for(const c of [].concat(node.children||[])){const hit=find(c,pred);if(hit)return hit;}return null;};
  const tree=panels.Page();
  const brand=find(tree,n=>n.props?.className==='pt-brand');
  assert.ok(brand);
  assert.equal(brand.type,'button');
  assert.equal(brand.props.role,'switch');
  assert.equal(brand.props['aria-checked'],true);
  assert.equal(brand.props['data-enabled'],'true');
  assert.equal(brand.props['data-testid'],'agy-setting-enabled');
  const logo=find(brand,n=>n.props?.['data-testid']==='agy-brand-logo');
  assert.ok(logo);
  assert.equal(logo.type,'img');
  assert.equal(logo.props.src,'data:image/svg+xml;base64,PHN2Zy8+');
  const title=find(brand,n=>n.type==='h1');
  assert.equal(title?.children?.[0],'Antigravity Max');
  brand.props.onClick();
  assert.deepEqual(changes.map(c=>c.enabled),[false]);
  index=0;
  const pausedTree=panels.Page();
  const pausedBrand=find(pausedTree,n=>n.props?.className==='pt-brand');
  assert.equal(pausedBrand.props['aria-checked'],false);
  assert.equal(pausedBrand.props['data-enabled'],'false');
  pausedBrand.props.onClick();
  assert.deepEqual(changes.map(c=>c.enabled),[false,true]);
});
