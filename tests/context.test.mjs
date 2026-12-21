import test from 'node:test';import assert from 'node:assert/strict';import {compactGeneration,contextSnapshot,GEMINI_4_NEON_CONTEXT_TOKENS,knownModelContextTokens,modelContexts,shortModelName} from '../lib/context.mjs';
const categories=[{key:'messages',label:'Chat Messages',tokens:293170},{key:'tools',label:'Tools',tokens:7336},{key:'system',label:'System Prompt',tokens:12380,children:[{label:'skills',tokens:3678}]}];
test('provider usage replaces the inflated local estimate from the same generation',()=>{
 const c=contextSnapshot({providerInputTokens:248366,context:{usedTokens:312886,maxTokens:256000,categories}});
 assert.equal(c.usedTokens,248366);assert.equal(c.estimatedUsedTokens,312886);assert.equal(c.usedPercent,97);assert.equal(c.source,'provider-usage');
 assert.equal(c.categories.reduce((n,g)=>n+g.tokens,0),256000);assert.equal(c.categories.filter(g=>g.key!=='free').reduce((n,g)=>n+g.tokens,0),248366);
 assert.ok(c.categories.every(g=>g.percent<=100));assert.ok(c.categories.filter(g=>g.key!=='free').every(g=>g.estimated));
});
test('usage above the reported ceiling reads over 100% while a missing or wrong fallback capacity stays unknown',()=>{
 // The reported limit is the auto-compaction ceiling: a turn may run past it, so the ceiling stays and usage reads above 100%.
 const over=contextSnapshot({context:{usedTokens:312886,maxTokens:256000,categories}});
 assert.equal(over.maxTokens,256000);assert.equal(over.usedPercent,122.2);assert.equal(over.freePercent,0);assert.equal(over.reportedMaxTokens,256000);
 assert.equal(over.categories.at(-1).key,'free');assert.equal(over.categories.at(-1).tokens,0);
 const actual=contextSnapshot({providerInputTokens:300000,context:{usedTokens:312886,maxTokens:256000,categories}});
 assert.equal(actual.usedTokens,300000);assert.equal(actual.usedPercent,117.2);
 // The built-in fallback is no report: usage above it means the fallback is wrong, so capacity stays unknown.
 const wrongFallback=contextSnapshot({modelName:'Gemini Neon (High)',context:{usedTokens:600000,categories}});
 assert.equal(wrongFallback.maxTokens,null);assert.equal(wrongFallback.usedPercent,null);
 const perModel=modelContexts([{modelName:'Gemini Carbon (High)',context:{usedTokens:900000,maxTokens:786432}}]);
 assert.equal(perModel.models[0].maxTokens,786432);assert.equal(perModel.models[0].usedPercent,114.4);
 assert.equal(contextSnapshot({providerInputTokens:100}).usedPercent,null);const zero=contextSnapshot({providerInputTokens:100,context:{maxTokens:1000,categories:[{tokens:0}]}});assert.equal(zero.categories[0].tokens,100);assert.equal(zero.categories[0].estimated,false);
 const fallback=contextSnapshot(null,1000);assert.equal(fallback.usedTokens,1000);assert.equal(fallback.source,'transcript');
});

test('modelContexts tracks Orchestrator planner and execution models, short names, and compactions',()=>{
 for(const name of ['Neon','Carbon','Argon','Hydrogen','Helium']){
  assert.equal(shortModelName(`Gemini 4 ${name} (High)`),name);
  assert.equal(shortModelName(`Gemini ${name} (High)`),name);
  assert.equal(shortModelName(`gemini-${name.toLowerCase()}-low`),name);
 }
 assert.equal(shortModelName('gemini-3.8-flash-n'),'3.8 Flash');
 const orchestrator=modelContexts([
  {modelName:'Gemini 4 Carbon (High)',role:'planner',providerInputTokens:295000,context:{maxTokens:512000}},
  {modelName:'Gemini 4 Hydrogen (High)',role:'execution',providerInputTokens:480000,context:{maxTokens:512000}},
  {modelName:'Gemini Hydrogen (High)',role:'execution',providerInputTokens:217000,context:{maxTokens:512000}}
 ],[564]);
 assert.equal(orchestrator.hasOrchestrator,true);
 assert.equal(orchestrator.compactions,1);
 assert.equal(orchestrator.models.length,2);
 assert.equal(orchestrator.models[1].usedTokens,217000);
 assert.equal(orchestrator.models[0].role,'planner');assert.equal(orchestrator.models[0].shortName,'Carbon');assert.equal(orchestrator.models[0].isCurrent,false);
 assert.equal(orchestrator.models[1].role,'execution');assert.equal(orchestrator.models[1].shortName,'Hydrogen');assert.equal(orchestrator.models[1].isCurrent,true);assert.equal(orchestrator.models[1].compactions,1);

 const plainMulti=modelContexts([
  {modelName:'Gemini 4 Carbon (High)',role:'',providerInputTokens:578000,context:{maxTokens:786432}},
  {modelName:'Gemini 4 Neon (XHigh)',role:'',providerInputTokens:583000,context:{maxTokens:786432}}
 ],[]);
 assert.equal(plainMulti.hasOrchestrator,false);
 assert.equal(plainMulti.models[0].role,'');assert.equal(plainMulti.models[1].shortName,'Neon');assert.equal(plainMulti.models[1].isCurrent,true);

 const sparseOrch=modelContexts([
  {modelName:'Orchestrator (Neon)',modelEnum:1537,executionModelEnum:null,role:'',providerInputTokens:100000,context:{maxTokens:786432}},
  {modelName:'Gemini 4 Hydrogen (High)',modelEnum:1669,executionModelEnum:null,role:'',providerInputTokens:180000,context:{maxTokens:786432}},
  {modelName:'Orchestrator (Neon)',modelEnum:1537,executionModelEnum:1669,role:'planner',providerInputTokens:220000,context:{maxTokens:786432}}
 ],[]);
 assert.equal(sparseOrch.hasOrchestrator,true);
 assert.equal(sparseOrch.models.length,2);
 assert.equal(sparseOrch.models[0].role,'planner');assert.equal(sparseOrch.models[0].shortName,'Orchestrator');assert.equal(sparseOrch.models[0].isCurrent,true);
 assert.equal(sparseOrch.models[1].role,'execution');assert.equal(sparseOrch.models[1].shortName,'Hydrogen');assert.equal(sparseOrch.models[1].isCurrent,false);
});

test('compactGeneration projects post-compaction tokens immediately after CHECKPOINT and yields once a new generation runs',()=>{
 const preGen={
  stepIndices:[38],
  modelName:'Gemini 4 Carbon (High)',
  providerInputTokens:87978,
  inputTokens:2997,
  cacheReadTokens:84981,
  outputTokens:4327,
  context:{
   usedTokens:99323,
   maxTokens:786432,
   categories:[
    {key:'system',label:'System Prompt',tokens:3992},
    {key:'tools',label:'Tools',tokens:13160},
    {key:'skills',label:'Skills',tokens:13112},
    {key:'rules',label:'Rules',tokens:7254},
    {key:'subagents',label:'Subagents',tokens:2885},
    {key:'plugins',label:'Plugins',tokens:1631},
    {key:'unspecified',label:'Unspecified',tokens:558},
    {key:'mcp',label:'Mcp Tools',tokens:440},
    {key:'messages',label:'Chat Messages',tokens:56291}
   ]
  }
 };
 const before=contextSnapshot(preGen);
 assert.equal(before.usedTokens,87978);
 assert.equal(before.usedPercent,11.2);

 const projected=compactGeneration(preGen,[preGen],[{stepIndex:40,summaryTokens:2748}]);
 assert.equal(projected.compacted,true);
 assert.equal(projected.inputTokens,0);
 assert.equal(projected.cacheReadTokens,0);
 const after=contextSnapshot(projected);
 assert.equal(after.usedTokens,34435);
 assert.equal(after.usedPercent,4.4);
 const msgCat=after.categories.find(c=>c.label==='Chat Messages');
 assert.ok(msgCat.tokens<3000);

 const mc=modelContexts([preGen],[40],[{stepIndex:40,summaryTokens:2748}]);
 assert.equal(mc.compactions,1);
 assert.equal(mc.models[0].usedTokens,34435);
 assert.equal(mc.models[0].usedPercent,4.4);
 assert.equal(mc.models[0].compactions,1);

 const postGen={...preGen,stepIndices:[42],providerInputTokens:35654,inputTokens:35654,cacheReadTokens:0};
 const resumed=compactGeneration(postGen,[preGen,postGen],[{stepIndex:40,summaryTokens:2748}]);
 assert.equal(resumed,postGen);
});

test('Gemini Neon aliases fall back to 512K context capacity when unreported while honoring server-reported caps',()=>{
 assert.equal(GEMINI_4_NEON_CONTEXT_TOKENS,524288);
 assert.equal(knownModelContextTokens('Gemini 4 Neon (XHigh)'),524288);
 assert.equal(knownModelContextTokens('gemini-4-neon-low'),524288);
 assert.equal(knownModelContextTokens('google/gemini-4-neon'),524288);
 assert.equal(knownModelContextTokens('gemini-4-neon-trial'),524288);
 assert.equal(knownModelContextTokens('gemini-4-neon-worker-agy'),524288);
 assert.equal(knownModelContextTokens('gemini-neon-low'),524288);
 assert.equal(knownModelContextTokens('google/gemini-neon-xhigh'),524288);
 assert.equal(knownModelContextTokens('gemini-neon-unknown'),null);
 assert.equal(knownModelContextTokens('Gemini Neon (Orchestrator)'),null);
 assert.equal(knownModelContextTokens('Orchestrator (Neon)'),null);
 assert.equal(knownModelContextTokens('Gemini 4 Carbon (High)'),null);

 const fallback=contextSnapshot({modelName:'Gemini 4 Neon (XHigh)',providerInputTokens:262144});
 assert.equal(fallback.reportedMaxTokens,null);
 assert.equal(fallback.maxTokens,524288);
 assert.equal(fallback.usedPercent,50);

 const txFallback=contextSnapshot(null,131072,null,'Gemini 4 Neon (XHigh)');
 assert.equal(txFallback.maxTokens,524288);
 assert.equal(txFallback.usedPercent,25);

 const overflow=contextSnapshot({modelName:'Gemini 4 Neon (XHigh)',providerInputTokens:600000});
 assert.equal(overflow.maxTokens,null);
 assert.equal(overflow.usedPercent,null);

 const serverReported=contextSnapshot({modelName:'Gemini Neon (XHigh)',providerInputTokens:583000,context:{maxTokens:786432}});
 assert.equal(serverReported.maxTokens,786432);
 assert.equal(serverReported.reportedMaxTokens,786432);

 const mc=modelContexts([{modelName:'Gemini 4 Neon (XHigh)',providerInputTokens:131072}],[]);
 assert.equal(mc.models[0].maxTokens,524288);
 assert.equal(mc.models[0].usedPercent,25);
});

test('model ids from the 2.42 catalog resolve to names when a record carries only the id',async()=>{
 const{knownModelName}=await import('../lib/database.mjs');
 for(const[id,name]of[[1556,'Gemini Helium (High)'],[1557,'Gemini Helium (Medium)'],[1558,'Gemini Helium (Low)'],[1559,'Gemini Helium (XHigh)'],[1534,'Gemini Neon (Low)'],[1667,'Orchestrator (Carbon)']])assert.equal(knownModelName(id),name);
 assert.equal(knownModelName(999999),'');
});
