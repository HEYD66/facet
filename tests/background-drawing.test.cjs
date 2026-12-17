'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {prepareDrawing}=require('../src/main/background-rendering.cjs');
const winTest=process.platform==='win32'?test:test.skip;
function fixture(fail=()=>false){
 const session=new EventEmitter(),calls=[];
 session.isAttached=()=>true;
 session.sendCommand=async(method,params)=>{
  calls.push([method,params]);
  if(fail(method,params))throw Error('fixture failure');
 };
 const contents={debugger:session,isDestroyed:()=>false};
 return {session,calls,start:empty=>prepareDrawing(contents,empty,{width:960,height:600})};
}
const visible='Emulation.setVisibleSize',begin='Page.startScreencast';
const tiny=[visible,{width:2,height:2}],reset=[visible,{width:0,height:0}];
const subscribe=[begin,{maxWidth:2,maxHeight:2,everyNthFrame:2147483647}];
winTest('only empty seed surfaces need a temporary compositor size',async()=>{
 const empty=fixture(),normal=fixture();
 assert.equal(await empty.start(true),true);
 assert.deepEqual(empty.calls,[tiny,subscribe,reset]);
 assert.equal(await normal.start(false),true);
 assert.deepEqual(normal.calls,[subscribe]);
 normal.session.emit('message',{},'Page.screencastFrame',{},'subframe');
 assert.equal(normal.calls.length,1);
 normal.session.emit('message',{},'Page.screencastFrame',{});
 assert.equal(normal.calls.at(-1)[0],'Page.stopScreencast');
 assert.equal(normal.session.listenerCount('message'),0);
});
winTest('failed drawing setup still restores the surface and releases listeners',async()=>{
 const f=fixture(method=>method===begin);
 assert.equal(await f.start(true),false);
 assert.deepEqual(f.calls,[tiny,subscribe,reset]);
 assert.equal(f.session.listenerCount('message'),0);
});
winTest('unsupported setup still subscribes, a failed reset restores full bounds or aborts',async()=>{
 const unsupported=fixture(method=>method===visible);
 assert.equal(await unsupported.start(true),true);
 assert.deepEqual(unsupported.calls,[tiny,subscribe]);
 const fallback=fixture((method,p)=>method===visible&&p.width===0);
 assert.equal(await fallback.start(true),true);
 assert.deepEqual(fallback.calls,[tiny,subscribe,reset,[visible,{width:960,height:600}]]);
 const reject=fixture((method,p)=>method===visible&&p.width!==2);
 await assert.rejects(reject.start(true),/fixture failure/);
});
