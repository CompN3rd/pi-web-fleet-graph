import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
const nodes = ["atlas", "boreal", "cedar"];
const [a,b,c] = nodes;
const paths = {atlas:"/projects/app",boreal:"/projects/api",cedar:"/projects/different-folder"};
const edges = {atlas:[b,c], boreal:[a], cedar:[b]};
const projects = {}, peers = {};
const phase = process.argv[2] || "check";
const mark = name => console.log("PASS",name);
async function api(host, route, body, method = body === undefined ? "GET" : "POST") {
  assert.ok(nodes.includes(host));
  const r = await fetch("http://" + host + ":8504/api" + route, {
    method, signal:AbortSignal.timeout(20000),headers:body ? {"content-type":"application/json"}:{},
    body:body ? JSON.stringify(body):undefined, redirect:"error"
  });
  const raw = await r.text();
  if (!r.ok) throw Error(host + " " + route + " " + r.status + " " + raw.slice(0,350));
  return raw ? JSON.parse(raw) : null;
}
async function poll(fn, ms=18000) {
  const end = Date.now()+ms;
  do {
    const value = await fn();
    if(value) return value;
    await sleep(ms > 60000 ? 3200 : 500);
  } while (Date.now() < end);
  throw Error("Timeout: " + String(fn).slice(0,180));
}
async function setup(host) {
  const runtime = await api(host,"/pi-web/runtime");
  assert.ok(runtime.components.web.available && runtime.components.sessiond.available);
  const {plugins} = await api(host,"/plugins");
  const fleet = plugins.filter(p => p.id?.startsWith("fleet-"));
  console.log(host, fleet.map(p=>[p.id,p.server?.state]));
  assert.equal(fleet.find(p=>p.id==="fleet-node")?.server?.state,"active");
  assert.ok(fleet.some(p=>p.id==="fleet-graph"));
  const path = paths[host];
  let p = (await api(host,"/projects")).find(p=>p.path===path);
  if (!p) p = await api(host,"/projects",{path,name:"Test "+host});
  const w = (await api(host,"/projects/"+p.id+"/workspaces")).workspaces.find(w=>w.path===path);
  assert.ok(w);
  await api(host,"/projects/"+p.id+"/workspaces/"+w.id+"/trust",{trusted:true},"PUT");
  projects[host] = {projectId:p.id,workspaceId:w.id};
  peers[host] = {};
  const registry = (await api(host,"/machines")).machines;
  for (const dest of edges[host]) {
    const baseUrl = "http://"+dest+":8504";
    const remote = registry.find(m=>m.baseUrl===baseUrl) ?? await api(host,"/machines",{baseUrl,name:dest});
    peers[host][dest] = remote.id;
  }
}
async function create(host) {
  const {id} = await api(host,"/sessions",{cwd:paths[host]});
  assert.ok(id);
  return {host,id};
}
const url = (s,action) => "/sessions/"+s.id+"/"+action;
const get = (s,action) => api(s.host,url(s,action)+"?cwd="+encodeURIComponent(paths[s.host]));
const messages = async s => (await get(s,"messages")).messages;
const textOf = m => typeof m.content==="string" ? m.content : m.content.filter(p=>p.type==="text").map(p=>p.text).join("");
async function prompt(s,text) {
  const r = await api(s.host,url(s,"prompt"),{cwd:paths[s.host],text});
  assert.ok(r.accepted);
}
const used = new Set();
async function tool(s,name,args={},expectError=false) {
  const start = (await get(s,"messages")).total;
  await prompt(s,"LAB_CALL "+JSON.stringify({name,args}));
  const answer = await poll(async()=>{
    const { messages: rows, start: offset } = await get(s,"messages");
    const page = rows.slice(Math.max(0,start-offset));
    const last = page.at(-1);
    if(last?.role!=="assistant" || last.stopReason==="toolUse" || (await get(s,"status")).isStreaming) return;
    if(last.stopReason === "error") throw Error(last.errorMessage);
    // A worker notification can start another turn before polling sees the
    // requested tool's answer. Locate its response within this prompt window.
    const response = page.find(m => m.role==="assistant" && /^(RESULT |UNAVAILABLE )/.test(textOf(m)));
    if (response) return textOf(response);
  },60000);
  assert.ok(answer.startsWith("RESULT "),name+" "+answer.slice(0,300));
  const raw = answer.slice(7);
  if(expectError) return raw;
  let result;
  try { result = JSON.parse(raw); }
  catch {throw Error(name+" returned "+raw.slice(0,450));}
  used.add(name);
  if(name === "fleet_spawn") {
    if(result.state === "running") result = await poll(async()=>{
      const status = await tool(s,"fleet_spawn_status",{requestId:result.requestId});
      if(status.state !== "running") return status;
    },130000);
    assert.equal(result.state,"accepted",JSON.stringify(result));
  }
  return result;
}
const resultCount = async(s,token) => (await messages(s)).filter(m=>m.role==="user" && textOf(m).startsWith("Fleet result") && textOf(m).includes(token)).length;
if (phase === "model") {
  edges[c] = [];
  await setup(c);
  const local = await create(c);
  const project = "inference-"+randomUUID().slice(0,8);
  await tool(local,"fleet_project",{linkTo:project});
  await prompt(local,"LAB_ANSWER The training benchmark passed on the GPU with batch size 8. Batch size 32 failed because the GPU ran out of memory.");
  await poll(async()=> (await messages(local)).some(m=>m.role==="assistant") && !(await get(local,"status")).isStreaming);
  const cards = await tool(local,"fleet_distill");
  assert.ok(cards.length && cards.every(row=>row.sessionId===local.id && row.tags.includes("distilled")));
  console.log("Generated",cards.map(row=>row.summary));
  mark("local CPU model distillation");
  const car = await tool(local,"fleet_publish",{title:"Automobile repairs",summary:"Car engine maintenance and tire replacement."});
  const semantic = await tool(local,"fleet_search",{query:"vehicle"});
  const match=semantic.find(row=>row.id===car.id);
  assert.ok(match?.score>0);
  mark("local Ollama embeddings retrieved a related card with no common word");
  const page=await tool(local,"fleet_wiki",{topic:"training benchmark",refresh:true});
  assert.equal(page.state,"ready");
  assert.ok(page.refs.some(ref=>ref.sessionId===local.id));
  assert.match(page.summary,/\b8\b/);
  assert.match(page.summary,/\b32\b/);
  console.log("Synthesized",page.summary);
  mark("local CPU model wiki generation with validated references");
  process.exit(0);
}
const identityFile = "/tmp/fleet-test-identity.json";
if (phase === "identity-recover") {
  const {root,origin,previous,task,token} = JSON.parse(readFileSync(identityFile,"utf8"));
  const current = (await api(a,"/machines")).machines.find(m=>m.name==="north");
  assert.notEqual(current.id,previous);
  const report = await tool(await create(a),"fleet_peers");
  const live = report.peers.find(p=>p.peer===origin);
  assert.equal(live.machineId,current.id);
  assert.equal(live.identity,"confirmed");
  assert.ok((await tool(await create(a),"fleet_catalog",{peer:origin})).some(p=>p.id===task.projectId));
  await poll(async()=> (await messages(root)).some(m=>m.role==="user" && textOf(m).includes("Fleet result") && textOf(m).includes(token)),35000);
  assert.equal(await resultCount(root,token),1);
  mark("recreated gateway ID, origin, automatic sync and pending reply after restart");
  process.exit(0);
}
if (phase === "identity-offline") {
  const {origin,previous} = JSON.parse(readFileSync(identityFile,"utf8"));
  const atlas = await create(a);
  const peer = (await tool(atlas,"fleet_peers")).peers.find(p=>p.machineId===previous);
  assert.equal(peer.identity,"last-known");
  assert.equal(peer.lastKnown,origin);
  assert.equal(peer.peer,null);
  await api(a,"/machines/"+previous,{baseUrl:"http://cedar-alt:8504"},"PATCH");
  const swapped=(await tool(atlas,"fleet_peers")).peers.find(p=>p.machineId===previous);
  assert.notEqual(swapped.origin,origin);
  assert.equal(swapped.identity,"conflict");
  assert.equal(swapped.peer,null);
  await api(a,"/machines/"+previous,undefined,"DELETE");
  mark("offline URL change kept only a last-known origin, deleted lab route");
  process.exit(0);
}
if (phase === "identity-add") {
  const {previous} = JSON.parse(readFileSync(identityFile,"utf8"));
  const route=await api(a,"/machines",{name:"north",baseUrl:"http://boreal-alt:8504"});
  assert.notEqual(route.id,previous);
  process.exit(0);
}
const stateFile = "/tmp/fleet-test-refs.json";
async function failureCheck(mode) {
  const {root,worker,ref,project,location,topic,oldReader,workerOrigin} = JSON.parse(readFileSync(stateFile,"utf8"));
  const atlas = await create(a);
  const local = await tool(atlas,"fleet_project");
  assert.equal(local.project,project);
  assert.equal(local.origin,oldReader);
  assert.ok((await tool(atlas,"fleet_search",{query:topic})).some(r=>r.id===ref.id));
  const page = await tool(atlas,"fleet_wiki",{topic});
  assert.equal(page.state,"ready");
  if(mode === "offline") {
    assert.equal((await tool(atlas,"fleet_source",ref)).state,"unavailable");
    assert.equal((await api(a,"/machines/"+location.machineId+"/health")).status,"offline");
    mark("offline source correctly reported, cached search and wiki survived container recreation");
    return;
  }
  assert.equal((await tool(atlas,"fleet_source",ref)).sessionId,worker.id);
  const recovered=await create(b);
  assert.equal((await tool(recovered,"fleet_project")).origin,workerOrigin);
  await poll(async()=> (await tool(atlas,"fleet_peers")).peers.some(p=>p.peer===location.peer && p.sync==="synced"),52000);
  assert.equal(await tool(recovered,"fleet_remove",{id:ref.id}),true);
  await poll(async()=>!(await tool(atlas,"fleet_search",{query:topic})).some(h=>h.id===ref.id),52000);
  assert.equal((await tool(atlas,"fleet_wiki",{topic})).state,"stale");
  mark("recovery, same source and origin, resumed replication and invalidation");
}
if (["offline","recover"].includes(phase)) {
  await failureCheck(phase);
  process.exit(0);
}
for (const host of nodes) await setup(host);
mark("three real PI WEB instances, projects, plugin loading and directed machine registration");
if (phase === "nicknames") process.exit(0);
const root = await create(a);
const info = await tool(root,"fleet_peers");
assert.equal(info.peers.length,2);
if (phase === "browser") {
  await poll(async()=> (await tool(root,"fleet_peers")).peers.every(p=>p.sync==="synced"),52000);
  process.exit(0);
}
const worker = await create(b);
const reader = await create(c);
const target = dest => ({peer:info.peers.find(p=>p.machineId===peers[a][dest]).peer,...projects[dest]});
const task = target(c);
const run = randomUUID().slice(0,8);
const invoke = (name,args) => "LAB_CALL "+JSON.stringify({name,args});
const status = s => get(s,"status");
async function communication(){
  const catalog=await tool(root,"fleet_catalog",{peer:task.peer});
  assert.ok(catalog.some(p=>p.id===task.projectId));
  assert.ok((await tool(root,"fleet_catalog",{peer:task.peer,projectId:task.projectId})).some(w=>w.id===task.workspaceId));
  assert.ok((await tool(root,"fleet_catalog",task)).some(s=>s.id===reader.id));
  const cross = await tool(reader,"fleet_spawn",{...target(b),notify:false,prompt:"LAB_ANSWER Cedar reached Boreal"});
  assert.ok(cross.accepted && cross.origin===target(b).peer);
  assert.match(await tool(root,"fleet_catalog",{peer:peers[a][b]},true),/Unknown direct/i);
  mark("catalog through all three levels, gateway ID rejection and direct writes through PI WEB");
  const reply="explicit-"+run;
  const spawned=await tool(root,"fleet_spawn",{...task,name:"Lab worker "+run,model:"lab/alternate",
    thinkingLevel:"high",prompt:invoke("fleet_reply",{text:reply})});
  assert.equal(spawned.notification,"mailbox");
  const receipt=await tool(root,"fleet_spawn_status",{requestId:spawned.requestId});
  assert.equal(receipt.sessionId,spawned.sessionId);
  assert.equal(receipt.state,"accepted");
  const remote={...task,sessionId:spawned.sessionId};
  const progress=await tool(root,"fleet_status",remote);
  assert.equal(progress.model,"lab/alternate");
  assert.equal(progress.thinkingLevel,"high");
  const finished=await tool(root,"fleet_wait",{...remote,timeoutSeconds:12});
  assert.match(finished.text,/queued/);
  used.add("fleet_reply");
  await poll(async()=>await resultCount(root,reply)===1,28000);
  await poll(async()=>!(await status(root)).isStreaming);
  mark("one-way spawn, verified model and thinking level, manual reply to original session");
  const before=await tool(root,"fleet_status",remote);
  const updated="Benchmark passed with 8 samples "+run;
  assert.ok((await tool(root,"fleet_send",{...remote,prompt:"LAB_ANSWER "+updated})).accepted);
  const waited=await tool(root,"fleet_wait",{...remote,afterMessageCount:before.messageCount,timeoutSeconds:10});
  assert.equal(waited.text,updated);
  assert.equal((await tool(root,"fleet_result",remote)).text,updated);
  mark("remote send, wait past previous message count and latest final result");
  const held=await tool(root,"fleet_spawn",{...target(b),notify:false,prompt:"LAB_HOLD "+run});
  const busy={...target(b),sessionId:held.sessionId};
  assert.equal((await tool(root,"fleet_wait",{...busy,timeoutSeconds:1})).state,"timeout");
  assert.equal((await tool(root,"fleet_status",busy)).state,"running");
  const rev=(await api(b,"/plugins")).plugins.find(p=>p.id==="fleet-node").server.activeRevision;
  const graph=await api(a,"/machines/"+peers[a][b]+"/paired-plugin-backends/fleet-node/resources/topology?revision="+encodeURIComponent(rev)+"&input=%7B%7D");
  assert.ok(graph.providers.some(p=>p.name==="lab" && p.account==="shared" && p.active));
  assert.ok((await tool(root,"fleet_abort",busy)).aborted);
  await poll(async()=>!(await status({host:b,id:busy.sessionId})).isStreaming);
  mark("busy state, wait timeout, live provider activity and abort");
  const automatic="automatic-"+run;
  await tool(root,"fleet_spawn",{...task,prompt:"LAB_ANSWER "+automatic});
  await poll(async()=>await resultCount(root,automatic)===1,26000);
  assert.equal(await resultCount(root,reply),1);
  assert.equal(await resultCount(root,held.sessionId),0);
  mark("automatic final answer, manual reply not duplicated, notify false");
}
async function knowledge(){
  const project="demo-"+run;
  const ui=await tool(root,"fleet_project");
  const apiProject=await tool(worker,"fleet_project");
  const clone=await tool(reader,"fleet_project");
  assert.equal(ui.key,clone.key); assert.match(ui.key,/^repo-/);
  assert.notEqual(ui.key,apiProject.key);
  for(const s of [root,worker,reader]) assert.equal((await tool(s,"fleet_project",{linkTo:project})).project,project);
  mark("Git identity across renamed clones plus semantic grouping for different repositories");
  const topic="benchmark";
  await prompt(worker,"LAB_ANSWER Benchmark passed on GPU with batch size 8.");
  await poll(async()=>(await messages(worker)).some(m=>m.role==="assistant" && textOf(m).includes("Benchmark passed")) && !(await status(worker)).isStreaming);
  const findings=await tool(worker,"fleet_search",{query:topic});
  const automatic=findings.find(row=>row.sessionId===worker.id && row.tags.includes("automatic"));
  assert.ok(automatic);
  const [distilled]=await tool(worker,"fleet_distill");
  assert.ok(distilled.tags.includes("distilled"));
  assert.equal(distilled.sessionId,worker.id);
  const card=await tool(root,"fleet_publish",{title:"UI benchmark",summary:"Training benchmark progress appears in dashboard.",tags:["UI"]});
  assert.equal(card.origin,info.id);
  mark("automatic extraction, configured model distillation and publication");
  const search = async()=>tool(root,"fleet_search",{query:topic});
  // Cedar's completed benchmark answer in communication() also belongs to the UI
  // repository. Its direct snapshot can arrive before or after Boreal's.
  const writers = new Set([info.id, apiProject.origin]);
  if (phase === "check") writers.add(clone.origin);
  const found=await poll(async()=>{
    const hits=await search();
    if (![...writers].every(origin=>hits.some(hit=>hit.origin===origin))) return;
    return hits.find(h=>h.id===automatic.id);
  },52000);
  assert.equal(found.origin,apiProject.origin);
  assert.equal(found.sessionId,worker.id);
  const hits=await search();
  assert.ok(hits.some(h=>h.id===card.id));
  assert.ok(hits.some(h=>h.id===automatic.id));
  const ref={origin:found.origin,id:found.id,sessionId:found.sessionId};
  const location=await tool(root,"fleet_source",ref);
  assert.equal(location.machineId,peers[a][b]);assert.equal(location.peer,ref.origin);assert.equal(location.workspaceId,projects[b].workspaceId);
  const excerpts=await tool(root,"fleet_source",{...ref,query:"passed on GPU"});
  assert.ok(excerpts.excerpts.some(e=>e.text.includes("Benchmark passed on GPU")));
  assert.match(await tool(root,"fleet_source",{...ref,sessionId:root.id},true),/withdrawn|missing/);
  mark("automatic P2P sync, direct source resolution, excerpt query, mismatched source rejection");
  const wiki=await tool(root,"fleet_wiki",{topic,refresh:true});
  assert.equal(wiki.state,"ready");
  const cited=new Set(wiki.refs.map(s=>s.origin));
  for (const origin of writers) assert.ok(cited.has(origin));
  assert.ok(wiki.refs.some(ref=>ref.id===automatic.id && ref.origin===apiProject.origin));
  assert.ok(wiki.refs.some(ref=>ref.id===card.id && ref.origin===info.id));
  assert.equal((await tool(root,"fleet_wiki",{topic})).summary,wiki.summary);
  assert.ok((await tool(root,"fleet_wiki",{})).topics.some(t=>t.topic===topic));
  mark("cited local wiki across direct origins, cached query and topic listing");
  if (phase==="prepare") {
    writeFileSync(stateFile,JSON.stringify({root,worker,ref,project,location,topic,oldReader:info.id,workerOrigin:apiProject.origin}));
    return;
  }
  assert.equal(await tool(worker,"fleet_remove",{id:automatic.id}),true);
  await poll(async()=>!(await search()).some(h=>h.id===automatic.id),52000);
  assert.equal((await tool(root,"fleet_wiki",{topic})).state,"stale");
  mark("withdrawal propagates and derived page is invalidated");
}
if (phase === "identity") {
  const previous = peers[a][b];
  const {origin,peer} = info.peers.find(p=>p.machineId===previous);
  assert.equal(peer,origin);
  const fromCedar = (await tool(reader,"fleet_peers")).peers.find(p=>p.machineId===peers[c][b]);
  assert.equal(fromCedar.origin,origin);
  assert.notEqual(fromCedar.machineId,previous);
  assert.equal(fromCedar.peer,origin);
  const alt = "http://boreal-alt:8504";
  const twin = await api(a,"/machines",{name:"alternate",baseUrl:alt});
  const duplicates = (await tool(root,"fleet_peers")).peers.filter(p=>p.origin===origin);
  assert.equal(duplicates.length,2);
  assert.ok(duplicates.every(p=>p.identity==="conflict" && !p.peer));
  assert.match(await tool(root,"fleet_spawn",{...projects[b],peer,prompt:"deny"},true),/unknown direct|ambiguous/i);
  await api(a,"/machines/"+twin.id,undefined,"DELETE");
  mark("different gateway IDs, duplicate origin detected and blocked");
  const token="resume-"+run;
  const job=await tool(root,"fleet_spawn",{...projects[b],peer,prompt:"LAB_HOLD "+token});
  assert.equal(job.origin,origin);
  await api(a,"/machines/"+previous,{name:"north",baseUrl:alt},"PATCH");
  const updated=(await tool(root,"fleet_peers")).peers.find(p=>p.peer===peer);
  assert.equal(updated.name,"north");
  await api(a,"/machines/"+previous,{baseUrl:"http://boreal-alt:8503"},"PATCH");
  writeFileSync(identityFile,JSON.stringify({root,origin,previous,task:projects[b],token,job}));
  mark("rename and URL change on live PI WEB route with pending job");
  process.exit(0);
}
if (phase==="relay-prepare") {
  const project = "relay-"+run;
  const published = await tool(reader,"fleet_publish",{project,title:"Relay",summary:"Sentinel for delegated sync"});
  const query = {project,query:"sentinel"};
  await poll(async()=> (await tool(root,"fleet_search",query)).some(h=>h.id===published.id),60000);
  assert.deepEqual(await tool(worker,"fleet_search",query),[]);
  assert.ok(!(await tool(worker,"fleet_peers")).peers.some(p=>p.name===c));
  const revision = (await api(a,"/plugins")).plugins.find(p=>p.id==="fleet-node").server.activeRevision;
  const params = new URLSearchParams({revision,input: JSON.stringify({origin:published.origin})});
  const route = "/paired-plugin-backends/fleet-node/resources/knowledge?";
  const own = new URLSearchParams({revision,input: JSON.stringify({origin:info.id})});
  assert.equal((await api(a,route+own)).origin,info.id);
  // PI WEB 1.202612.6 masks denied plugin resources with its generic 502.
  await assert.rejects(api(a,route+params),/ 502 .*Plugin resource request failed/);
  writeFileSync("/tmp/relay-lab.json", JSON.stringify({ published,query,via:info.id }));
  mark("no implicit forwarding to a machine without a direct edge");
}
if (phase==="relay") {
  const {published,query}=JSON.parse(readFileSync("/tmp/relay-lab.json","utf8"));
  const hit=await poll(async()=> (await tool(worker,"fleet_search",query)).find(h=>h.id===published.id),85000);
  assert.equal(hit.origin,published.origin);
  assert.equal(hit.sessionId,published.sessionId);
  assert.equal((await tool(worker,"fleet_source",{id:hit.id,origin:hit.origin,sessionId:hit.sessionId})).state,"unavailable");
  mark("opt-in two-hop sync retains the true origin and session, never opens a relay as the source");
}
if (phase==="check" || phase==="sessions") await communication();
if (["check","knowledge","prepare"].includes(phase)) await knowledge();
console.log("Verified tools",used.size,[...used].sort().join(" "));
if(phase==="check") {
  assert.equal(used.size,17);
  const events = await (await fetch("http://127.0.0.1:9000")).json();
  assert.ok(events.some(e=>e.recall),"expected a contextual recall from Boreal");
  assert.ok(events.some(e=>e.wiki),"expected model generation");
}
