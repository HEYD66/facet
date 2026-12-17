'use strict';

// Electron gives a View a permanent compositor layer on the first animated
// setBounds (even duration 0). On Windows that layer intercepts mouse input
// in all transparent gaps. Only put it around the canvas while scrolling.
// The actual pages never change parent, size or visibility.
class GridMotion {
 constructor(clip,canvas,layer,publish){
  this.clip=clip;
  this.canvas=canvas;
  this.layer=layer;
  this.active=false;
  this.layer.on('bounds-changed',()=>{
   if(this.active&&this.drag)publish(this.drag,-this.layer.getBounds().y);
  });
 }
 move(from,to,drag){
  if(!this.active){
   this.layer.setBounds(from);
   this.clip.addChildView(this.layer);
   this.layer.addChildView(this.canvas);
   if(from.y!==0)this.canvas.setBounds({...from,y:0});
   this.active=true;
   this.lastMove=0;
  }
  this.drag=drag;
  const now=performance.now(),actual=this.layer.getBounds().y;
  if(actual!==this.lastY||!this.lastMove){
   this.lastY=actual;
   this.lastMove=now;
  }
  // A continuously preempted animation may not commit a native position.
  const snap=now-this.lastMove>40;
  this.layer.setBounds(to,{animate:{duration:snap?0:8,easing:'ease-out'}});
  if(snap)this.lastMove=0;
 }
 finish(bounds){
  if(!this.active)return;
  // Cancel any unfinished animation before detaching the reusable layer.
  this.layer.setBounds(bounds,{animate:{duration:0}});
  this.clip.addChildView(this.canvas);
  this.canvas.setBounds(bounds);
  this.clip.removeChildView(this.layer);
  this.active=false;
  this.drag=0;
 }
}

module.exports={GridMotion};
