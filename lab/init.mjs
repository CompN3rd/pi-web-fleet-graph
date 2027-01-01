import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const node = process.argv[2];
const cpu = node === "cedar" && process.env.LAB_CPU === "1";
const path = { atlas: "app", boreal: "api", cedar: "different-folder" }[node];
if (!path || process.env.PI_WEB_DATA_DIR !== "/data/pi-web" || process.getuid() !== 1000) throw Error("Run only inside the test machine");
function seed(file, value) {
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(value, null, 2));
}
const cwd = "/projects/" + path;
if (!existsSync(cwd)) {
  mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("remote", "add", "origin", node === "cedar" ? "git@example.invalid:lab/ui.git" :
    "https://example.invalid/lab/" + (node === "atlas" ? "ui" : "api") + ".git");
  writeFileSync(cwd + "/README.md", "Disposable test checkout\n");
  git("add", "README.md");
  git("-c", "user.name=Lab", "-c", "user.email=lab@example.invalid", "commit", "-qm", "Fixture");
}
seed("/data/config/pi-web/config.json", {installationName:node,hostAccess:{mode:"restricted",hosts:["atlas","boreal","boreal-alt","cedar","cedar-alt"]},plugins:{"fleet-node":{settings:{
  intervalSeconds:30,
  providers:[{name:"lab",...(node === "boreal" && process.env.FLEET_LAB_NICKNAMES === "1"
    ? {} : {account:node==="cedar" ? "other" : "shared"})}],
  autoRecall: node==="boreal",
  ...(cpu ? {knowledgeModel:"cpu/qwen2.5:1.5b", embeddingModel:"all-minilm"} : {})
}}}});
seed("/data/pi-agent/settings.json", {packages:["/opt/fleet/node_modules/@compn3rd/pi-web-fleet-graph"],defaultProvider:"lab",defaultModel:"fixture",defaultThinkingLevel:"off"});
seed("/data/pi-agent/models.json", {providers:{
  ...(cpu ? {cpu:{baseUrl:"http://127.0.0.1:11434/v1",api:"openai-completions",apiKey:"offline",
    models:[{id:"qwen2.5:1.5b",name:"Qwen2.5",reasoning:false,contextWindow:8192,maxTokens:2048}]}} : {}),
  lab:{baseUrl:"http://probe:9000/v1",api:"openai-completions",
  apiKey:"lab-fixture",models:["fixture","alternate"].map(id=>({id,name:id,reasoning:true,contextWindow:128000,maxTokens:8192}))}}});
