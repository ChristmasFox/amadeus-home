#!/usr/bin/env python3
"""Verify reference and prompt forwarding against the deployed 9Router bundle."""
import argparse
import subprocess

FIXTURE = r'''
(async()=>{
 const assert=require('node:assert/strict'),fs=require('node:fs');
 const pkg=require('/usr/local/lib/node_modules/9router/package.json');assert.match(pkg.version,/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
 const base='/usr/local/lib/node_modules/9router/app/.next-cli-build/server';
 const path=base+'/app/api/v1/images/generations/route.js';
 const routeSource=fs.readFileSync(path,'utf8');
 assert.ok(routeSource.includes('amadeus-image-upstream-diagnostics-'));
 assert.ok(routeSource.includes('amadeus-image-no-prompt-logs-'));
 global.fetch=async()=>{throw Error('network_forbidden_in_fixture')};
 const route=require(path);await route.routeModule._lazyUserland.waitUntilLoaded();
 const w=require(base+'/webpack-runtime.js'), codex=w(7648).A;
 const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII=';
 const paths=[png,
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwYmAAAACaADP5OrokAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNIYWAAAAEwAGXSlZcYAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYxsAAAAHGAJfDS3eIAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4wcAAAAJcAMlDyBJGAAAAAElFTkSuQmCC'
 ].map(bytes=>'data:image/png;base64,'+bytes);
 const models=['cx/gpt-image-2.6-sunburst','cx/gpt-image-2.6-flare'];
 const adapters=['openai/gpt-image-2.6-sunburst','openai/gpt-image-2.6-flare',...models];
 // Run the compiled request dispatcher with a capture-only transport.
 // Verify the final wire body including the Codex Responses tool path.
 const dispatch=(await w(72301)).l;
 for(const model of adapters){
  const choices=['auto','low','medium','high','xhigh','max'].flatMap(amadeusQuality=>[
    {amadeusQuality},{amadeusQuality,amadeusPurpose:'sticker',images:[paths[0]]},{amadeusQuality,output_format:'gif'}
  ]);
  for(const extra of [...choices,{},{amadeusPurpose:'sticker'},{amadeusPurpose:'sticker',images:[paths[0]]},{image:paths[0],quality:'low',moderation:'auto'},{images:paths.slice(0,2)}]){
   let captured;
   global.fetch=async(_url,init)=>{
    captured=JSON.parse(init.body);
    return new Response('synthetic failure',{status:400});
   };
   const [prefix,id]=model.split('/');
   await dispatch({body:{prompt:'fixture',...extra},modelInfo:{provider:prefix==='cx'?'codex':'openai',model:id},credentials:{}});
   const options=captured.tools?.[0]??captured;
   assert.equal(options.quality,extra.amadeusQuality??(extra.amadeusPurpose && id.endsWith('-flare')?'auto':'max'));
   assert.ok(!JSON.stringify(captured).includes('amadeusPurpose'));
   assert.ok(!JSON.stringify(captured).includes('amadeusQuality'));
   if(extra.output_format)assert.equal(options.output_format,'gif');
   assert.equal(options.moderation,'low');
   if(prefix==='openai')assert.equal(captured.images?.length??0,extra.images?.length??(extra.image?1:0));
  }
 }
 global.fetch=async()=>{throw Error('network_forbidden_in_fixture')};
 const api=w(61613).A('openai');
 assert.ok(api.buildUrl(adapters[0],{},{prompt:'test'}).endsWith('/images/generations'));
 assert.equal(api.buildBody('gpt-image-2.6-sunburst',{prompt:'test'}).images,undefined);
 for(const count of [1,2,5]){
  const refs=paths.slice(0,count);
  const input={model:'amadeus-image',prompt:'合成样本：只编辑指定区域',quality:'max',...(count===1?{image:refs[0]}:{images:refs})};
  for(const chain of [models,adapters]) for(const successAt of [...chain.map((_,i)=>i+1),0]){
   const calls=[];
   const response=await w(25308).Pr({body:input,models:chain,comboName:'amadeus-image',comboStrategy:'fallback',log:{info(){},warn(){}},handleSingleModel:async(body,model)=>{
    calls.push(model);
    const id=model.split('/')[1];
    if(model.startsWith('openai/')){
      assert.equal(api.buildUrl(id,{},body),'https://api.openai.com/v1/images/edits');
      const payload=api.buildBody(id,body);
      assert.deepEqual(payload.images,refs.map(image_url=>({image_url})));
      assert.equal(payload.prompt,input.prompt);
      assert.equal(payload.model,id);
      assert.equal(payload.quality,'max');
    }else{
      const upstream=codex.buildBody(id,body);
      const content=upstream.input.flatMap(message=>message.content);
      assert.deepEqual(content.filter(item=>item.type==='input_image').map(item=>item.image_url),refs);
      assert.equal(content.at(-1).text,input.prompt);
      assert.equal(upstream.tools[0].action,'edit');
      assert.equal(upstream.tools[0].quality,'max');
    }
    if(calls.length===successAt){
      return new Response(JSON.stringify({created:1,data:[{b64_json:png}]}),{status:200});
    }
    return new Response(JSON.stringify({error:{message:'synthetic unavailable'}}),{status:503});
   }});
   assert.deepEqual(calls,chain.slice(0,successAt||chain.length));
   assert.equal(response.status,successAt?200:503);
   if(successAt) assert.equal(response.headers.get('x-amadeus-image-model'),chain[successAt-1]);
  }
 }
 console.log('REFERENCE_COMBO_BYTE_PRESERVATION=passed refs=1,2,5 prompt=exact quality=max moderation=low http_requests=0');
})().catch(()=>{console.error('REFERENCE_COMBO_BYTE_PRESERVATION=failed');process.exitCode=1});
'''

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--machine',default='example-node')
    a=p.parse_args()
    r=subprocess.run(['orb','-m',a.machine,'-u','root','docker','exec','-i','9router','node','-'],input=FIXTURE,text=True,capture_output=True,timeout=45)
    expected='REFERENCE_COMBO_BYTE_PRESERVATION=passed refs=1,2,5 prompt=exact quality=max moderation=low http_requests=0'
    if r.returncode or r.stdout.strip()!=expected:raise SystemExit('REFERENCE_COMBO_BYTE_PRESERVATION=failed (no private output disclosed)')
    print(expected)
if __name__=='__main__':main()
