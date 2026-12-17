'use strict';
const assert=require('node:assert/strict');
const {app,webContents}=require('electron');
const os=require('node:os');
const metrics=require('../../src/main/app-metrics.cjs');
const delayProbe=require('./grid-loop-delay.cjs');

// Separate time spent on the browser thread from time waiting for the
// external Windows sampler and time queued on the way to / from the UI.
module.exports=async function checkMetricsCost({c,ui,ids,measurements,wait,sleep,ok}){
 const old=metrics.appMetrics,rows=[],round=ms=>Math.round(ms*100)/100;
 let phase='init';
 metrics.appMetrics=async function(controller){
  const row={phase,enumerations:0};
  const restores=[];
  const time=(obj,key,name)=>{
   const fn=obj[key];
   obj[key]=function(...args){
    const start=performance.now();
    try{return fn.apply(this,args);}
    finally{
     row[name]=round(performance.now()-start);
     if(name==='enumerate')row.enumerations++;
    }
   };
   restores.push(()=>{obj[key]=fn;});
  };
  time(app,'getAppMetrics','electron');
  time(os,'cpus','cpu');
  time(webContents,'getAllWebContents','enumerate');
  const start=performance.now();
  let pending;
  try{pending=old(controller);}
  finally{
   row.sync=round(performance.now()-start);
   for(const restore of restores)restore();
  }
  const result=await pending;
  row.total=round(performance.now()-start);
  row.instances=Object.keys(result.instances).length;
  row.sampledAt=result.memorySampleAt;
  row.samplerMB=Math.round(result.breakdown.samplerMB);
  rows.push(row);
  return result;
 };
 try{
  await sleep(700);
  for(const moving of [false,true,true,false]){
   phase=moving?'scroll':'idle';
   const from=rows.length,finish=delayProbe();
   const uiTimes=await ui(`(async()=>{
    const e=document.getElementById('content'),max=e.scrollHeight-e.clientHeight;
    const start=performance.now(),pending=[],durations=[];
    let next=start+100;
    while(performance.now()-start<3000){
     await new Promise(requestAnimationFrame);
     const now=performance.now();
     if(${moving})e.scrollTop=max*(1-Math.abs(1-((now-start)%1500)/750));
     if(now>=next){
      next=now+400;
      pending.push(window.facetMetricsNow().then(()=>durations.push(Math.round(performance.now()-now))));
     }
    }
    e.scrollTop=0;
    await Promise.all(pending);
    return durations;
   })()`);
   const delay=finish();
   await wait(()=>c.grid.scrollTop===0&&!c.gridMotion?.active,'finished meter gesture');
   const samples=rows.slice(from);
   const external=samples.filter((row,index)=>row.sampledAt!==rows[from+index-1]?.sampledAt);
   console.log('GRID_METER',JSON.stringify({phase,delay,uiTimes,calls:samples.length,
    maxSync:Math.max(...samples.map(r=>r.sync)),external:external.map(r=>[r.sync,r.total,r.samplerMB])}));
   assert(samples.length>0);
   assert(samples.every(row=>row.instances===ids.length&&row.enumerations===1),'one snapshot containing all instances');
  }
  measurements.meter=rows;
  ok('Resource meter accounts for all live pages with one enumeration per sample');
 }finally{metrics.appMetrics=old;}
};
