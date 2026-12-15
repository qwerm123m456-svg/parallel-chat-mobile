import { readFileSync } from 'node:fs';

async function run(source){
 const cut=(a,b)=>{const x=source.indexOf(a),y=source.indexOf(b,x+a.length);if(x<0||y<x)throw Error("missing "+a);return source.slice(x,y);};
 const pure=cut("const asText =","function signature(");
 const funcs=cut("function jobError(job) {","// 本机备份合并写入");
 const {inspectCompletionEvidence:inspect,jobError:err,taskDisplayOutcome:display}=new Function(pure+"\nconst bodyText=job=>job.mockBody; const parsed=job=>parseBody(job.mockBody);\n"+funcs+"\nreturn {inspectCompletionEvidence,jobError,taskDisplayOutcome};")();
 let n=0;const check=(name,x)=>{if(!x)throw Error("FAIL "+name);n++;};
 const chunk=(delta,finish_reason=null)=>({choices:[{index:0,delta,finish_reason}]});
 const frames=[chunk({reasoning_content:"Thinking about the weather."}),chunk({tool_calls:[{index:0,function:{name:"mock_weather",arguments:"PRIVATE_ARGUMENT"}}]}),chunk({},"tool_calls")];
 const sse=fs=>fs.map(f=>"data: "+JSON.stringify(f)+"\n\n").join("")+"data: [DONE]\n\n";
 const ndjson=fs=>fs.map(f=>JSON.stringify(f)).join("\n")+"\n[DONE]";
 const toolSSE=sse(frames),toolND=ndjson(frames);
 const toolJSON=JSON.stringify({choices:[{message:{content:null,tool_calls:[{function:{name:"mock_weather",arguments:"PRIVATE_ARGUMENT"}}]},finish_reason:"tool_calls"}]});
 const normal=sse([chunk({content:"The sky is blue."}),chunk({},"stop")]);
 const reasoning=sse([chunk({reasoning_content:"Thinking."}),chunk({},"stop")]);
 const empty=sse([chunk({},"stop")]);
 const filtered=sse([...frames,chunk({},"content_filter")]);
 const interrupted="data: "+JSON.stringify(frames[1])+"\n\n";
 const error=sse([...frames,{error:{message:"test service error"}}]);
 const textAndTools=sse([chunk({content:"A reply."}),...frames]);
 const tests=[
  ["tool SSE",toolSSE,true,"sse","tool_call_no_text"],
  ["tool NDJSON",toolND,true,"ndjson","tool_call_no_text"],
  ["tool JSON",toolJSON,true,"json","tool_call_no_text"],
  ["normal",normal,false,"sse","response_ready"],
  ["reasoning only",reasoning,false,"sse","response_unconfirmed"],
  ["empty",empty,false,"sse","response_unconfirmed"],
  ["filter",filtered,false,"sse","request_error"],
  ["interrupted",interrupted,false,"sse","request_error"],
  ["provider error",error,false,"sse","request_error"],
  ["text and tools",textAndTools,false,"sse","response_ready"],
 ];
 for(const [name,body,toolOnly,format,code] of tests){
   const e=inspect(body);
   check(name+" format",e.format===format&&e.toolOnlyTerminal===toolOnly);
   check(name+" metadata privacy",!JSON.stringify(e).includes("PRIVATE_ARGUMENT")&&!JSON.stringify(e).includes("mock_weather")&&!JSON.stringify(e).includes("sky is blue"));
   const make=attached=>({id:"A",status:"done",head:{status:200},sig:{stream:format!=="json"},attached,bytes:body.length,mockBody:body});
   const a=make(true),b=make(false),ae=err(a),be=err(b);
   check(name+" foreground/background error parity",ae===be);
   check(name+" foreground/background classification",display(a,ae).code===code&&display(b,be).code===code);
   check(name+" evidence parity",JSON.stringify(a.protocolEvidence)===JSON.stringify(b.protocolEvidence));
 }
 check("malformed frame prevents confident classification",!inspect(toolSSE+"data: {invalid\n\n").toolOnlyTerminal);
 check("unknown reason cannot be marked tool only",!inspect(sse([...frames,chunk({},"arbitrary-private-value")])).toolOnlyTerminal);
 check("unknown reason not copied",!JSON.stringify(inspect(sse([chunk({},"arbitrary-private-value")]))).includes("arbitrary-private-value"));
 check("empty evidence",inspect("").frames===0);
 check("bounded size",inspect("a".repeat(4000001)).limited);
 const filteredJob={status:"done",protocolEvidence:{toolOnlyTerminal:true}};
 check("explicit provider refusal takes precedence",display(filteredJob,"接口返回拒绝或过滤状态").code==="request_error");
 check("transport error takes precedence",display(filteredJob,"连接中断：响应未完整接收").code==="request_error");
 return n;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
console.log(`PASS ${await run(source)} checks`);
