'use strict';
const {spawn}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const {createInterface}=require('node:readline');

// Creating a Windows PowerShell process can occupy the Electron main thread
// for several frames. Reuse one while the meter is open. The only messages
// on stdin are lists of decimal PIDs. EOF also terminates the helper if the
// parent exits abruptly. sampleCores serializes requests across callers.
class WindowsProcessSampler {
 constructor({idleMs=8000,timeoutMs=4000,launch=spawn}={}){
  this.idleMs=idleMs;
  this.timeoutMs=timeoutMs;
  this.launch=launch;
 }
 touch(){
  if(!this.child){
   try{
    const script=fs.readFileSync(path.join(__dirname,'process-memory.ps1'),'utf8');
    const encoded=Buffer.from(script,'utf16le').toString('base64');
    const child=this.launch('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',encoded],
     {windowsHide:true,stdio:['pipe','pipe','ignore']});
    this.child=child;
    const close=()=>{if(this.child===child)this.stop();};
    child.once('error',close);
    child.once('exit',close);
    child.stdin.on('error',close);
    child.stdout.on('error',close);
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
    lines.on('error',close);
    lines.once('close',close);
    lines.on('line',line=>{
     if(this.child!==child||!this.pending)return;
     if(line==='END')this.finish(this.pending.rows.join('\n'));
     else this.pending.rows.push(line);
    });
   }catch{this.stop();return;}
  }
  clearTimeout(this.idle);
  this.idle=setTimeout(()=>this.stop(),this.idleMs);
  this.idle.unref?.();
  return this.child.pid;
 }
 read(pids){
  const child=this.child;
  if(!child?.pid||this.pending||!pids.includes(child.pid)||
     !pids.every(id=>Number.isSafeInteger(id)&&id>0&&id<=2147483647))return Promise.resolve('');
  return new Promise(resolve=>{
   const timeout=setTimeout(()=>this.stop(),this.timeoutMs);
   this.pending={resolve,timeout,rows:[]};
   try{child.stdin.write(pids.join(',')+'\n');}catch{this.stop();}
  });
 }
 finish(text){
  const request=this.pending;
  if(!request)return;
  this.pending=null;
  clearTimeout(request.timeout);
  request.resolve(text);
 }
 stop(){
  clearTimeout(this.idle);
  this.finish('');
  const child=this.child;
  this.child=null;
  if(!child)return;
  try{child.stdin.end();}catch{}
  try{if(child.exitCode==null&&!child.killed)child.kill();}catch{}
 }
}

module.exports={WindowsProcessSampler};
