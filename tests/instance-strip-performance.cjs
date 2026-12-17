'use strict';
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'facet-strip-'));
app.setPath('userData',root);
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1440,height:900,webPreferences:{backgroundThrottling:false}});
 let failed=false;
 try {
  await win.loadFile(path.resolve('src/renderer/index.html'));
  const result=await win.webContents.executeJavaScript(`(()=>{
   const seed=state.instances[0];
   state.instances=Array.from({length:21},(_,i)=>({...seed,id:'id'+i,name:'Test '+i,status:'running'}));
   activeId='id0';view='browser';render(true);
   const tabs=document.querySelector('#tabs');
   function measure(switching){
    const samples=[];
    let replaced=0;
    for(let i=0;i<110;i++){
     const first=tabs.firstElementChild;
     if(switching)activeId='id'+(i%21);
     const start=performance.now();
     render();
     void tabs.offsetWidth;
     if(i>=10){
      samples.push(performance.now()-start);
      if(first!==tabs.firstElementChild)replaced++;
     }
     if(switching && tabs.querySelector('.active [aria-selected=true]')?.dataset.tab!==activeId)throw Error('selection');
    }
    samples.sort((a,b)=>a-b);
    return {ms:Math.round(samples.reduce((a,b)=>a+b)),p95:+samples[94].toFixed(2),replaced};
   }
   const switches=measure(true);
   if(switches.replaced)throw Error('switch rebuilt strip');
   view='grid';render(true);
   const grid=measure(false);
   if(tabs.querySelector('.active'))throw Error('grid selection');
   state.instances[0].muted=true;state.instances[0].name='Changed';render();
   if(!tabs.querySelector('.tab-vol.on')||tabs.querySelector('.tab-name').textContent!=='Changed')throw Error('update');
   state.instances.reverse();render();
   if(tabs.firstElementChild.dataset.tabId!=='id20')throw Error('order');
   state.instances.forEach(x=>x.status='stopped');render();
   if(tabs.querySelector('.tab'))throw Error('empty strip');
   state.instances[0].status='running';render();
   if(tabs.children.length!==1||tabs.firstElementChild.dataset.tabId!=='id20')throw Error('restart');
   return {switches,grid};
  })()`);
  console.log(JSON.stringify(result));
 }catch(e){console.error(e.message);failed=true;}
 finally{win.destroy();try{fs.rmSync(root,{recursive:true,force:true});}catch{}app.exit(failed?1:0);}
});
