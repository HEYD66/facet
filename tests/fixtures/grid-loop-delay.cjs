'use strict';
const {monitorEventLoopDelay}=require('node:perf_hooks');

module.exports=function measureGridDelay(){
 const histogram=monitorEventLoopDelay({resolution:5});
 histogram.enable();
 return ()=>{
  histogram.disable();
  const ms=n=>Math.round(n/1e5)/10;
  return {samples:histogram.count,p95:ms(histogram.percentile(95)),max:ms(histogram.max)};
 };
};
