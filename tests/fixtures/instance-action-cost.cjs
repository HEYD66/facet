'use strict';
const assert=require('node:assert/strict');
const {webContents}=require('electron');

// Exercise the Controller synchronously in a disposable profile. The normal
// store writes and renderer notifications are included in the timings.
module.exports=async function checkInstanceActions({win,c,ui,ids,wait,sleep,ok,measurements,fixtureSource}){
 const first=ids[0];
 await ui('route("browser",'+JSON.stringify(first)+')');
 await wait(()=>!c.grid&&c.bounds&&c.activeId===first&&c.runtimes.get(first).view.getVisible(),'browser actions');
 await sleep(400);
 const undo=[];
 let scans=0,muted=0,visibility=0,policy=0;
 const wrap=(obj,key,count)=>{
  const original=obj[key];
  obj[key]=function(...args){count();return original.apply(this,args);};
  undo.push(()=>{obj[key]=original;});
 };
 const pages=ids.flatMap(id=>[...c.runtimes.get(id).tabs.values()].map(tab=>({id,view:tab.view,wc:tab.view.webContents})));
 const totals={};
 let costs;
 const time=(object,key)=>{
  const fn=object[key];
  object[key]=function(...args){
   const start=performance.now();
   try{return fn.apply(this,args);}finally{
    if(costs)costs[key]=(costs[key]||0)+(performance.now()-start);
   }
  };
  undo.push(()=>{object[key]=fn;});
 };
 try{
  time(c,'emit');time(c.store,'commit');time(c,'applyAudio');
  wrap(webContents,'getAllWebContents',()=>scans++);
  for(const {view,wc} of pages){
   wrap(view,'setVisible',()=>visibility++);
   wrap(wc,'setBackgroundThrottling',()=>policy++);
   wrap(wc,'setAudioMuted',()=>muted++);
  }
  const measure=(name,repeat,fn)=>{
   scans=muted=visibility=policy=0;
   costs={};
   const start=performance.now();
   for(let i=0;i<repeat;i++)fn(i);
   const ms=Math.round((performance.now()-start)*10)/10;
   totals[name]={repeat,scans,muted,visibility,policy,ms,parts:Object.fromEntries(Object.entries(costs).map(([k,v])=>[k,Math.round(v*100)/100]))};
   costs=null;
  };
  const select=id=>c.choose(id,{selectionOnly:true});
  measure('choose',ids.length*2,i=>select(ids[(i+1)%ids.length]));
  assert.equal(c.activeId,first);
  assert(pages.every(({id,view})=>view.getVisible()===(id===first&&view===c.runtimes.get(id).view)));
  const bounds=c.bounds;
  measure('hide',2,()=>c.layout(first,null));
  assert(pages.every(p=>!p.view.getVisible()));
  c.layout(first,bounds);
  measure('individual',4,i=>c.setMuted(first,i%2===0));
  assert(pages.every(p=>!p.wc.isAudioMuted()));
  c.setMuted(first,true);
  assert(pages.every(p=>p.wc.isAudioMuted()===(p.id===first)));
  measure('global',4,i=>c.setMuted(null,i%2===0));
  assert(pages.every(p=>p.wc.isAudioMuted()===(p.id===first)));
  measure('volume',4,i=>c.setVolume(first,[30,60,0,100][i]));
  assert(pages.every(p=>!p.wc.isAudioMuted()&&!p.wc.getBackgroundThrottling()));
  await Promise.all(ids.map(id=>c.runtimes.get(id).viewportWork));
  for(const id of ids){
   c.choose(id);
   await c.runtimes.get(id).viewportWork;
   await wait(()=>c.runtimes.get(id).view.getVisible(),'only requested browser is visible');
   assert(pages.every(p=>p.view.getVisible()===(p.id===id&&p.view===c.runtimes.get(id).view)));
  }
  c.choose(first);
  measure('settled',ids.length*2,i=>select(ids[(i+1)%ids.length]));
  assert.equal(totals.settled.visibility,totals.settled.repeat*2,'regular switches show and hide exactly one page each');
  assert(pages.every(p=>p.view.getVisible()===(p.id===first&&p.view===c.runtimes.get(first).view)));
  assert.equal(totals.settled.parts.emit,undefined,'selection must not build full state');
  await wait(async()=>await ui('state.activeId')===first,'control renderer sees the final active instance');
  c.emitSoon();
  const activated=await c.externalRequest({action:'activate',id:ids[1]});
  assert(activated.ok);
  assert.equal(c.emitTimer,null,'pending updates are not lost to a selection');
  await wait(async()=>await ui('state.activeId')===ids[1],'queued state and selection synchronized');
  await ui('bridge.request("activate",{id:'+JSON.stringify(first)+'})');
  await wait(async()=>await ui('state.activeId')===first,'real IPC selection delta');
  const switched=await ui(`(async()=>{
   const a=${JSON.stringify(first)},b=${JSON.stringify(ids[1])};
   await route('browser',a);
   const shell=document.querySelector('.browser-shell'),host=document.getElementById('browserHost');
   const field=document.getElementById('addressField');
   field.focus();field.value='draft only for first';
   render();
   const draft=field.value==='draft only for first'&&document.activeElement===field;
   const fake=document.createElement('img');fake.className='page-snapshot';host.append(fake);
   const find=document.createElement('div');find.id='pageFind';shell.append(find);
   const original=render;
   let paints=0;
   render=function(...args){paints++;return original(...args);};
   try{
    await route('browser',b);
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
   }finally{render=original;}
   const next=document.getElementById('addressField');
   const answer={draft,paints,sharedShell:shell===document.querySelector('.browser-shell'),
    sharedHost:host===document.getElementById('browserHost'),freshField:!field.isConnected&&next!==field,
    sameTabKey:field.dataset.tabId===next.dataset.tabId,
    correctAddress:next.value===current().currentURL&&next.defaultValue===next.value,
    isolated:!find.isConnected&&!fake.isConnected&&shell.dataset.browserInstance===b,
    extensions:[...document.querySelectorAll('.ext-toolbar [data-instance-id]')].every(button=>button.dataset.instanceId===b)};
   await route('browser',a);
   return answer;
  })()`);
  console.log('TAB_RATES toolbar',JSON.stringify(switched));
  const {paints,...conditions}=switched;
  assert(Object.values(conditions).every(Boolean),'switching instances must not transfer another account’s controls or edits');
  assert.equal(paints,1,'the selection delta must not repaint the toolbar twice');
 }finally{for(const restore of undo.reverse())restore();}
 measurements.actions=totals;
 console.log('TAB_RATES actions',JSON.stringify(totals));
 // A synchronous burst may skip a reveal while a former tile is still
 // restoring its browser viewport. No switch may touch unrelated views.
 assert(totals.choose.visibility>0&&totals.choose.visibility<=totals.choose.repeat*2,'only the previous and next instance may change visibility');
 assert.equal(totals.hide.visibility,1,'a repeated empty layout does not touch hidden instances');
 assert.equal(totals.individual.muted,c.runtimes.get(first).tabs.size*totals.individual.repeat,'only target pages receive a local mute');
 for(const name of ['individual','global','volume'])assert(totals[name].scans<=totals[name].repeat,'one page scan per '+name+' action');
 ok('Instance selection, blank layouts and audio updates only touch the affected pages');
 if(process.env.FACET_GRID_ACTION_PAINT==='1'){
  const source=await fixtureSource(win,{width:0,height:0});
  const session=win.webContents.session,choose=c.choose;
  const keys=ids.slice(0,9);
  const colors=keys.map((_,i)=>[35+i%3*95,35+Math.floor(i/3)*95,100]);
  await Promise.all(keys.map((id,i)=>c.runtimes.get(id).view.webContents.executeJavaScript(
   'document.documentElement.style.background=document.body.style.background="rgb('+colors[i].join(',')+')"')));
  session.setDisplayMediaRequestHandler((_request,reply)=>reply({video:source}));
  try{
   await ui(`(async()=>{
    const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
    const video=document.createElement('video');
    video.srcObject=stream;
    window.endProbe=()=>stream.getTracks().forEach(track=>track.stop());
    await video.play();
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=1;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    const colors=${JSON.stringify(colors)},ids=${JSON.stringify(keys)};
    window.timeSwitch=async index=>{
     const start=performance.now(),color=colors[index],id=ids[index];
     document.querySelector('[data-tab="'+id+'"]').click();
     return new Promise((resolve,reject)=>{
      let done=false;
      const timeout=setTimeout(()=>{done=true;reject(Error('test window did not display target page '+index));},5000);
      function inspect(){
       if(done)return;
       ctx.drawImage(video,video.videoWidth/2,video.videoHeight/2,3,3,0,0,1,1);
       const rgb=ctx.getImageData(0,0,1,1).data;
       if(color.every((v,i)=>Math.abs(v-rgb[i])<35)&&state.activeId===id&&document.querySelector('.tab.active .tab-select')?.dataset.tab===id){
        clearTimeout(timeout);
        resolve(Math.round(performance.now()-start));
       }else video.requestVideoFrameCallback(inspect);
      }
      video.requestVideoFrameCallback(inspect);
     });
    };
   })()`);
   const runs=[];
   for(const full of [true,false,false,true]){
    c.choose=full?function(id){return choose.call(this,id);}:choose;
    const times=[];
    for(let i=1;i<=keys.length;i++){
     times.push(await ui('timeSwitch('+(i%keys.length)+')'));
     assert.equal(c.activeId,keys[i%keys.length]);
     assert.equal(pages.filter(({view})=>view.getVisible()).length,1);
    }
    times.sort((a,b)=>a-b);
    runs.push({full,ms:times,median:times[Math.floor(times.length/2)]});
    console.log('TAB_RATES visible',JSON.stringify(runs.at(-1)));
   }
   measurements.composedSelection=runs;
   ok('Instance button selection reaches the matching composited page');
  }finally{
   c.choose=choose;
   await ui('window.endProbe?.()').catch(()=>{});
   session.setDisplayMediaRequestHandler(null);
  }
 }
};
