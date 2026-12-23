// Deterministic OpenAI-compatible test endpoint. Commands must arrive as
// normal Pi tool calls. The provider has no PI WEB credentials or file mounts.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const content = m => typeof m.content === "string" ? m.content :
  (m.content ?? []).map(c => c.text ?? "").join("");
const calls = [];
createServer(async (req, res) => {
  if (req.method === "GET") return res.end(JSON.stringify(calls.slice(-80)));
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { model, messages, tools = [], stream } = JSON.parse(raw);
    const last = messages.at(-1);
    // Pi may append a separate user-role context message after the command.
    const prompt = last.role === "user" && content(last).includes("Fleet references") ?
      content(messages.findLast(m => m.role === "user" && /^LAB_/.test(content(m))) ?? last).split("\n")[0]
      : content(last);
    const names = tools.map(t => t.function?.name).filter(t => t?.startsWith("fleet_"));
    const event = { model, role:last.role, tools:names.length, recall:messages.some(m=>content(m).includes("Fleet references")) };
    calls.push(event);
    const id = "chatcmpl-" + randomUUID();
    let answer = "OK", call;
    if (last.role === "tool") answer = "RESULT " + prompt;
    else if (prompt.includes("You maintain a project wiki")) {
      event.wiki = true;
      answer = prompt.includes("Extract up to") ? JSON.stringify({cards:[
        {title:"GPU benchmark",summary:"Training passed with batch size 8.",kind:"finding"}
      ]}) : JSON.stringify({summary:"Verify batch size before deployment [1].",conflicts:[]});
    } else if (prompt.startsWith("LAB_CALL ")) {
      const { name, args } = JSON.parse(prompt.slice(9));
      event.name = name;
      if (!names.includes(name)) answer = "UNAVAILABLE " + JSON.stringify(names);
      else call = { id:"call_" + randomUUID().replaceAll("-",""),type:"function",
        function:{name,arguments:JSON.stringify(args)} };
    } else if (prompt.startsWith("LAB_HOLD")) {
      event.hold = true;
      await new Promise(resolve => setTimeout(resolve,30000));
      answer = "Training passed after waiting. " + prompt.slice(9);
    } else if (prompt.startsWith("LAB_ANSWER ")) answer = prompt.slice(11);
    else if (prompt.startsWith("Fleet result")) { event.returned = true; answer = "Delivery acknowledged"; }
    const meta = {id,created:Math.floor(Date.now()/1000),model};
    const finish_reason = call ? "tool_calls" : "stop";
    const message = {role:"assistant",...(call ? {tool_calls:[call]} : {content:answer})};
    if (!stream) {
      res.setHeader("Content-Type","application/json");
      return res.end(JSON.stringify({...meta,object:"chat.completion",choices:[{index:0,message,finish_reason}]}));
    }
    res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
    function send(delta,reason=null) {
      res.write("data: "+JSON.stringify({...meta,object:"chat.completion.chunk",choices:[{index:0,delta,finish_reason:reason}]})+"\n\n");
    }
    send({role:"assistant"});
    send(call ? {tool_calls:[{index:0,...call}]} : {content:answer});
    send({},finish_reason);
    res.end("data: [DONE]\n\n");
  } catch (error) {
    console.error(error.message);
    res.writeHead(400); res.end("Invalid fixture request");
  }
}).listen(9000,"0.0.0.0");
