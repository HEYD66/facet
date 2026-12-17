'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {parseProcessSamples,CpuTracker,instancePids}=require('../src/main/process-metrics.cjs');
const {WindowsProcessSampler}=require('../src/main/windows-process-sampler.cjs');
const {EventEmitter,once}=require('node:events');
const {PassThrough}=require('node:stream');
const {setTimeout:sleep}=require('node:timers/promises');
function fakeSampler(options={}){
 const children=[];
 const sampler=new WindowsProcessSampler({...options,launch(command,args,config){
  assert.equal(command,'powershell.exe');
  assert.equal(config.windowsHide,true);
  const child=Object.assign(new EventEmitter(),{pid:800+children.length,stdin:new PassThrough(),stdout:new PassThrough(),
   kill(){this.killed=true;}});
  children.push(child);
  return child;
 }});
 return {sampler,children};
}
test('only decimal PIDs cross the sampler pipe and chunked replies do not mix requests',async t=>{
 const {sampler,children}=fakeSampler();
 t.after(()=>sampler.stop());
 const pid=sampler.touch(),child=children[0];
 assert.equal(pid,sampler.touch());
 assert.equal(children.length,1);
 for(const bad of ['4\n5','4',-1,0,1.5,NaN,Infinity])assert.equal(await sampler.read([pid,bad]),'');
 assert.equal(child.stdin.readableLength,0);
 const first=sampler.read([pid,12]);
 assert.equal(String(child.stdin.read()),pid+',12\n');
 assert.equal(await sampler.read([pid]),'');
 child.stdout.write('12 12');
 child.stdout.write('345 2.5 123456 10.5\r\nEN');
 child.stdout.write('D\r\n');
 assert.equal(parseProcessSamples(await first).get(12).memoryKB,12345);
 const second=sampler.read([pid]);
 child.stdout.write('END\r\n');
 assert.equal(await second,'');
});
test('timeout, closed pipe and late events release the request and cannot kill a replacement',async t=>{
 const {sampler,children}=fakeSampler({timeoutMs:40});
 t.after(()=>sampler.stop());
 assert.equal(await sampler.read([sampler.touch()]),'');
 assert(children[0].killed);
 const next=sampler.read([sampler.touch()]);
 children[0].emit('exit',1);
 children[0].stdout.write('END\n');
 assert(!children[1].killed);
 children[1].stdin.emit('error',Error('pipe closed'));
 assert.equal(await next,'');
 assert(children[1].killed);
 const last=sampler.read([sampler.touch()]);
 children[2].emit('error',Error('failed to start'));
 assert.equal(await last,'');
 assert(!sampler.child);
});
test('idle sampler is reclaimed and explicit shutdown also completes in-flight requests',async()=>{
 const {sampler,children}=fakeSampler({idleMs:40});
 sampler.touch();
 await sleep(100);
 assert(children[0].killed);
 const pending=sampler.read([sampler.touch()]);
 sampler.stop();
 sampler.stop();
 assert.equal(await pending,'');
 assert(children[1].killed);
});
test('real Windows helper serves repeated numeric samples and exits on parent pipe EOF',{skip:process.platform!=='win32'},async t=>{
 const sampler=new WindowsProcessSampler();
 t.after(()=>sampler.stop());
 const pid=sampler.touch(),child=sampler.child;
 const read=async()=>parseProcessSamples(await sampler.read([pid,process.pid]));
 const first=await read(),second=await read();
 for(const id of [pid,process.pid]){
  assert(first.get(id)?.memoryKB>0);
  assert.equal(first.get(id).creationTime,second.get(id).creationTime);
  assert(second.get(id).sampledAt>first.get(id).sampledAt);
 }
 assert.equal(sampler.touch(),pid);
 const exit=once(child,'exit');
 child.stdin.end();
 assert.equal((await exit)[0],0);
 assert(!sampler.child);
});
test('one enumeration groups tabs, popups and subframes by session without duplicate or stale PIDs',()=>{
 const a={},b={};
 const page=(session,pid,frames=[])=>({session,isDestroyed:()=>false,getOSProcessId:()=>pid,
  mainFrame:{framesInSubtree:frames.map(osProcessId=>({osProcessId}))}});
 const first=page(a,10,[10,11,11]),second=page(b,12,[12,13]);
 const background=page(a,14,[15]),popup=page(b,16);
 const closed={isDestroyed:()=>true,get session(){throw Error('closed');}};
 const closing={...page(a,0),getOSProcessId(){throw Error('closing');}};
 const unrelated=page({},17,[18]);
 let scans=0;
 const webContents={getAllWebContents(){scans++;return [first,second,background,popup,closed,closing,unrelated];}};
 const running=new Map([['one',first],['two',second],['closed',closed]].map(([id,wc])=>[id,{status:'running',view:{webContents:wc}}]));
 running.set('stopped',{status:'stopped',view:{webContents:unrelated}});
 const result=instancePids(running,webContents);
 assert.equal(scans,1);
 assert.equal(result.size,2);
 assert.deepEqual([...result.get('one')],[10,11,14,15]);
 assert.deepEqual([...result.get('two')],[12,13,16]);
 assert.equal(instancePids([],webContents).size,0);
 assert.equal(scans,1);
});
const sample=(cpuSeconds,sampledAt,creationTime='638966000000000001',pid=42)=>({pid,cpuSeconds,sampledAt,creationTime});
test('parse Windows memory, CPU and monotonic timestamps without losing creation ticks',()=>{
 const samples=parseProcessSamples('42 12345 1.25 638966000000000001 700.5\r\n43 0 - - 700.6\r\ninvalid\n0 100 1 5 1\n');
 assert.equal(samples.size,2);assert.deepEqual(samples.get(42),{...sample(1.25,700.5),memoryKB:12345});
 assert(Number.isNaN(samples.get(43).cpuSeconds));
});
test('CPU uses elapsed time and logical cores; first sample stays incomplete',()=>{
 const tracker=new CpuTracker();let result=tracker.update([sample(10,20)],8);assert.equal(result.cpu.get(42),0);assert(!result.ready.has(42));
 result=tracker.update([sample(11,22)],8);assert.equal(result.cpu.get(42),6.25);assert(result.ready.has(42));
});
test('rapid queries preserve baseline and last valid rate',()=>{
 const tracker=new CpuTracker();tracker.update([sample(10,20)],4);tracker.update([sample(10.05,20.1)],4);
 let result=tracker.update([sample(10.5,21)],4);assert.equal(result.cpu.get(42),12.5);
 result=tracker.update([sample(10.51,21.01)],4);assert.equal(result.cpu.get(42),12.5);assert(result.ready.has(42));
 result=tracker.update([sample(11,22)],4);assert.equal(result.cpu.get(42),12.5);
});
test('PID reuse, counter reset and unknown creation time do not report a complete CPU sample',()=>{
 const tracker=new CpuTracker();tracker.update([sample(10,20)],4);
 for(const s of [sample(100,21,'different'),sample(1,22,'different'),sample(2,23,'-')]){
  const result=tracker.update([s],4);assert(!result.ready.has(42));assert.equal(result.cpu.get(42)||0,0);
 }
 assert.equal(tracker.previous.size,0);
});
test('exited processes leave no stale CPU and negative timestamps rebaseline',()=>{
 const tracker=new CpuTracker();tracker.update([sample(10,20)],4);assert.equal(tracker.update([sample(11,19)],4).ready.size,0);
 tracker.update([],4);assert.equal(tracker.previous.size,0);assert.equal(tracker.update([sample(100,25)],4).ready.size,0);
});
