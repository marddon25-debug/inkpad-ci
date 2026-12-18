import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { encodeFunctionResult } from "viem";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith("/arcV3RpcReadClient.ts") && specifier === "./arcV3Markets") return nextResolve("./arcV3Markets.ts", context);
  if (context.parentURL?.endsWith("/arcV3Markets.ts") && ["../arcV3Preparation", "../arcCandidatePreparation"].includes(specifier)) return nextResolve(`${specifier}.ts`, context);
  if (context.parentURL?.endsWith("/arcV3Preparation.ts") && specifier === "./arcCandidatePreparation") return nextResolve("./arcCandidatePreparation.ts", context);
  return nextResolve(specifier, context);
} });
const { createArcV3RpcReadClient: make, ARC_V3_PUBLIC_RPC } = await import("../lib/server/arcV3RpcReadClient.ts");
const { ARC_V3_MARKET_READ_ABI: abi } = await import("../lib/server/arcV3Markets.ts");
const signal = () => new AbortController().signal;
const addr = "0x3600000000000000000000000000000000000000";
const input = () => ({address:addr,blockNumber:123n,signal:signal()});
const block = {number:"0x7b",hash:`0x${"ab".repeat(32)}`,timestamp:"0x6b49d200"};
function fixture(respond = request => request.method === "eth_chainId" ? "0x13b2" : block, options = {}) {
  const calls = [];
  return { calls, client: make({ attempts:1,...options,fetchImpl:async (url, init) => { const request = JSON.parse(init.body); calls.push({url,init,request}); const result = await respond(request,init,calls.length); return result instanceof Response ? result : Response.json({jsonrpc:"2.0",id:request.id,result}); }}) };
}
test("raw chain request asserts Arc mainnet with no broadcast surface", async () => {
  const {client,calls}=fixture(); assert.equal(await client.request({method:"eth_chainId",params:[],signal:signal()}),"0x13b2");
  assert.deepEqual(Object.keys(client).sort(),["getBalance","getBlock","getBytecode","getTransactionCount","readContract","request"].sort());
  assert.equal(calls[0].url,new URL(ARC_V3_PUBLIC_RPC).href); assert.equal(calls[0].init.credentials,"omit"); assert.equal(calls[0].init.redirect,"error"); assert.equal(calls[0].init.cache,"no-store"); assert.equal(Array.isArray(calls[0].request),false);
});
for(const method of ["eth_sendRawTransaction","eth_sendTransaction","wallet_sendCalls","eth_sign","debug_traceCall"]) test(`refuses ${method} before network`,async()=>{const {client,calls}=fixture();await assert.rejects(client.request({method,params:[],signal:signal()}));assert.equal(calls.length,0);});
test("wrong chain cannot pass raw identity check",async()=>{await assert.rejects(fixture(()=>"0x4cef52").client.request({method:"eth_chainId",params:[],signal:signal()}));});
test("block parser returns exact bigint values and pins explicit block",async()=>{
  const {client,calls}=fixture();const r=await client.getBlock({blockNumber:123n,signal:signal()});assert.equal(r.number,123n);assert.equal(typeof r.timestamp,"bigint");assert.deepEqual(calls[0].request.params,["0x7b",false]);
  await client.getBlock({blockTag:"latest",signal:signal()});assert.deepEqual(calls[1].request.params,["latest",false]);
});
for(const bad of [{...block,number:"0x7c"},{...block,hash:null},{...block,number:"0x07b"},{...block,timestamp:"100"},{...block,timestamp:123},null]) test(`malformed or contradictory pinned block rejects ${JSON.stringify(bad)}`,async()=>{await assert.rejects(fixture(()=>bad).client.getBlock({blockNumber:123n,signal:signal()}));});
test("code/balance/nonce remain exact and block-bound",async()=>{
  const {client,calls}=fixture(q=>q.method==="eth_getCode"?"0x60006000":q.method==="eth_getBalance"?"0x20000000000001":"0x7");
  assert.equal(await client.getBytecode(input()),"0x60006000");assert.equal(await client.getBalance(input()),9007199254740993n);assert.equal(await client.getTransactionCount(input()),7n);for(const c of calls)assert.equal(c.request.params[1],"0x7b");
});
test("known read ABI is encoded and decoded without number coercion or state override",async()=>{
  const result=encodeFunctionResult({abi,functionName:"totalSupply",result:10n**27n}); const {client,calls}=fixture(()=>result);
  assert.equal(await client.readContract({...input(),abi,functionName:"totalSupply",args:[]}),10n**27n);
  assert.deepEqual(calls[0].request.params,[{to:addr,data:"0x18160ddd"},"0x7b"]);
});
test("unknown ABI or write selectors cannot pass readContract",async()=>{
  const {client,calls}=fixture();await assert.rejects(client.readContract({...input(),abi:[],functionName:"approve",args:[]}));await assert.rejects(client.readContract({...input(),abi,functionName:"approve",args:[]}));assert.equal(calls.length,0);
});
test("noncanonical address padding cannot enter runtime/identity checks",async()=>{
  const encoded="0x"+"ff".repeat(12)+addr.slice(2);await assert.rejects(fixture(()=>encoded).client.readContract({...input(),abi,functionName:"factory",args:[]}));
});
test("trailing ABI bytes and out-of-width uints are not silently accepted",async()=>{
  const supply=encodeFunctionResult({abi,functionName:"totalSupply",result:10n**27n});await assert.rejects(fixture(()=>supply+"deadbeef").client.readContract({...input(),abi,functionName:"totalSupply",args:[]}));
  const wide="0x"+(262n).toString(16).padStart(64,"0");await assert.rejects(fixture(()=>wide).client.readContract({...input(),abi,functionName:"decimals",args:[]}));
});
test("invalid UTF8 and noncanonical bool are not normalized into verified metadata",async()=>{
  const text="0x"+(32n).toString(16).padStart(64,"0")+(1n).toString(16).padStart(64,"0")+"ff"+"00".repeat(31);
  await assert.rejects(fixture(()=>text).client.readContract({...input(),abi,functionName:"name",args:[]}));
  const bool="0x"+(2n).toString(16).padStart(64,"0");await assert.rejects(fixture(()=>bool).client.readContract({...input(),abi,functionName:"v2Venue",args:[]}));
});
for(const url of ["http://example.test","https://user:password@example.test","https://example.test/#fragment","file:///tmp/test","not a url"])test(`unsafe transport configuration rejected ${url.split(":")[0]}`,()=>assert.throws(()=>make({url})));
for(const config of [{attempts:0},{attempts:4},{timeoutMs:0},{timeoutMs:20001},{timeoutMs:1.1}])test(`rejects unbounded transport policy ${JSON.stringify(config)}`,()=>assert.throws(()=>make(config)));
test("mismatched JSON-RPC ID, arrays, ambiguous result/error and raw errors reject without provider data",async()=>{
  for(const value of [{jsonrpc:"2.0",id:999,result:"0x13b2"},[],{jsonrpc:"2.0",id:1,result:"0x13b2",error:null},{jsonrpc:"2.0",id:1,error:{code:3,message:"secret-token",data:"credential"}}]){
    const f=fixture(()=>Response.json(value),{attempts:3});await assert.rejects(f.client.request({method:"eth_chainId",params:[],signal:signal()}),e=>!e.message.includes("secret")&&!e.message.includes("credential"));assert.equal(f.calls.length,1);
  }
});
test("503 retries are bounded and deterministic errors are not retried",async()=>{
  const f=fixture((q,_i,n)=>n===1?new Response("unavailable",{status:503}):"0x13b2",{attempts:2});assert.equal(await f.client.request({method:"eth_chainId",params:[],signal:signal()}),"0x13b2");assert.equal(f.calls.length,2);
  const bad=fixture(()=>new Response("secret",{status:401}),{attempts:3});await assert.rejects(bad.client.request({method:"eth_chainId",params:[],signal:signal()}));assert.equal(bad.calls.length,1);
});
test("declared and streamed oversized bodies are refused",async()=>{
  for(const r of [new Response("{}",{headers:{"content-type":"application/json","content-length":"1048577"}}),new Response("x".repeat(1048577),{headers:{"content-type":"application/json"}})])await assert.rejects(fixture(()=>r).client.request({method:"eth_chainId",params:[],signal:signal()}));
});
test("HTML, malformed JSON and invalid UTF8 are rejected",async()=>{
  for(const r of [new Response("<html/>"),new Response("{",{headers:{"content-type":"application/json"}}),new Response(new Uint8Array([0xff]),{headers:{"content-type":"application/json"}})])await assert.rejects(fixture(()=>r).client.request({method:"eth_chainId",params:[],signal:signal()}));
});
test("overall deadline works even when an injected fetch ignores cancellation",async()=>{
  const {client}=fixture(()=>new Promise(()=>{}),{timeoutMs:20});const began=Date.now();await assert.rejects(client.request({method:"eth_chainId",params:[],signal:signal()}));assert.ok(Date.now()-began<1000);
});
test("abort cancels active and queued reads without later transport",async()=>{
  const abort=new AbortController();const {client,calls}=fixture(()=>new Promise(()=>{}),{timeoutMs:1000});
  const jobs=Array.from({length:8},()=>client.request({method:"eth_chainId",params:[],signal:abort.signal}));await new Promise(r=>setTimeout(r,5));abort.abort();const results=await Promise.allSettled(jobs);assert.ok(results.every(r=>r.status==="rejected"));assert.equal(calls.length,4);
});
test("concurrency reservation is transferred without oversubscription",async()=>{
  let active=0,max=0;const {client}=fixture(async()=>{active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,2));active--;return "0x13b2";},{timeoutMs:2000});
  await Promise.all(Array.from({length:24},()=>client.request({method:"eth_chainId",params:[],signal:signal()})));assert.equal(max,4);assert.equal(active,0);
});
