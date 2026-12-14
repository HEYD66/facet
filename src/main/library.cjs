'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const nodeIndexes = new WeakMap();
const {atomic,parseNodes}=require('./store.cjs');
const {downloadSubscription}=require('./subscription.cjs');
const {parseSocks5Uri}=require('./proxy-uri.cjs');
function hintNode(name){return /剩余流量|重置剩余|套餐到期|到期时间|官网地址|订阅更新|traffic remaining|expire date/i.test(name);}
function label(value){const s=String(value||'').trim();if(!s||s.length>80)throw Error('名称需要 1–80 个字符');return s;}
class Library {
 constructor(dir,store,{trace,downloadOptions={}}={}){this.trace=trace;this.downloadOptions=downloadOptions;this.file=path.join(dir,'proxy-library.json');this.data=fs.existsSync(this.file)?JSON.parse(fs.readFileSync(this.file,'utf8')):{version:1,sources:[]};if(this.data.version!==1||!Array.isArray(this.data.sources))throw Error('全局代理库格式无效');if(!fs.existsSync(this.file)){const sources=[];for(const instance of store.list()){const source=store.source(instance.id);if(!source.nodes.length)continue;if(source.subscription&&sources.some(s=>s.url===source.subscription.url))continue;sources.push({id:crypto.randomUUID(),name:instance.name+' · 已迁移',url:source.subscription?.url||null,updatedAt:source.subscription?.updatedAt||new Date().toISOString(),nodes:source.nodes});}this.commit(sources);}}
 commit(sources){const next={version:1,sources};atomic(this.file,next);this.data=next;this.onChange?.();}
 get(id){const source=this.data.sources.find(s=>s.id===id);if(!source)throw Error('订阅或节点源不存在');return source;}
 toggleHint(id,name){const source=this.get(id);if(!source.nodes.some(n=>n.name===name))throw Error('节点不存在');const enabledHints=new Set(source.enabledHints||[]);enabledHints.has(name)?enabledHints.delete(name):enabledHints.add(name);this.commit(this.data.sources.map(s=>s.id===id?{...s,enabledHints:[...enabledHints]}:s));}
 node(id,name){const source=this.get(id);let index=nodeIndexes.get(source);
  if(!index){
   const excluded=new Set(source.excluded);
   index=new Map(source.nodes.filter(n=>!excluded.has(n.name)).map(n=>[n.name,n]));
   nodeIndexes.set(source,index);
  }
  const node=index.get(name);if(!node)throw Error('节点不存在，请刷新列表');return structuredClone(node);}
 // The free source is listed first wherever sources are shown or offered; the others keep the order they were added in.
 summaries(){return [...this.data.sources].sort((a,b)=>(b.free===true)-(a.free===true)).map(s=>{const excluded=new Set(s.excluded),enabled=new Set(s.enabledHints);return {id:s.id,name:s.name,host:s.url?new URL(s.url).host:s.free===true?'公开列表 · 已验证':'本地文件',subscription:!!s.url,...(s.free===true?{free:true,fetchedAt:s.fetchedAt||s.updatedAt}:{}),updatedAt:s.updatedAt,changes:s.changes||null,excludedCount:(s.excluded||[]).length,nodes:s.nodes.filter(n=>!excluded.has(n.name)).map(n=>({name:n.name,type:n.type,hint:hintNode(n.name)&&!enabled.has(n.name)}))};});}
 async save({id,name,url,text}){const old=id?this.get(id):null;if(!old&&this.data.sources.length>=30)throw Error('最多保存 30 个订阅或本地节点源');const sourceId=old?.id||crypto.randomUUID(),traceId=this.trace?.begin({operation:text!==undefined?'node-import':'subscription',sourceId,kind:id?'update':'add',route:'system'}),report=value=>this.trace?.record(traceId,value);let stage='input';try{let nodes,target=null,single=null;if(text!==undefined){stage='parse';report({stage});nodes=parseNodes(text);}else{single=parseSocks5Uri(url||'');if(single){nodes=[single.node];}else{stage='download';const response=await downloadSubscription(url||old?.url,{...this.downloadOptions,onStage:report});stage='parse';report({stage});nodes=parseNodes(response.text);target=response.url;}}report({stage:'parsed',nodeCount:nodes.length});stage='persist';const title=label(name||old?.name||single?.name);const previous=new Map((old?.nodes||[]).map(n=>[n.name,n]));const changes={added:nodes.filter(n=>!previous.has(n.name)).length,removed:(old?.nodes||[]).filter(n=>!nodes.some(x=>x.name===n.name)).length,changed:nodes.filter(n=>previous.has(n.name)&&JSON.stringify(previous.get(n.name))!==JSON.stringify(n)).length};const source={changes,enabledHints:old?.enabledHints||[],id:sourceId,name:title,url:target,nodes,excluded:old?.excluded||[],updatedAt:new Date().toISOString()};this.commit(old?this.data.sources.map(s=>s.id===id?source:s):[...this.data.sources,source]);report({stage:'persisted',nodeCount:nodes.length});this.trace?.finish(traceId,{result:'success',nodeCount:nodes.length});return source.id;}catch(error){this.trace?.record(traceId,{stage:stage+'-error',...(stage==='parse'?{code:'PARSE_FAILED',reason:'节点配置解析或校验失败；未采集订阅原文'}:require('./network-trace.cjs').errorFields(error))});this.trace?.finish(traceId,{result:'failed'});throw error;}}
 // Verified free nodes live in one source flagged "free". A merge leaves the existing nodes and updatedAt untouched,
 // so their earlier check results stay valid; nodes the user deleted are dropped for good and their names can be reused.
 freeSource(){return this.data.sources.find(s=>s.free===true)||null;}
 saveFree(nodes,{replace=false}={}){
  if(!Array.isArray(nodes)||!nodes.length)throw Error('没有可保存的免费节点');
  const old=this.freeSource();if(!old&&this.data.sources.length>=30)throw Error('最多保存 30 个订阅或本地节点源');
  const excluded=new Set(old?.excluded||[]),kept=old&&!replace?old.nodes.filter(n=>!excluded.has(n.name)):[];
  const names=new Set(kept.map(n=>n.name)),added=[];
  for(const node of nodes){if(kept.length+added.length>=3000)break;const base=String(node?.name||'').trim().slice(0,72);if(!base||hintNode(base))throw Error('免费节点名称无效');let name=base;for(let i=2;names.has(name);i++)name=base+' '+i;names.add(name);added.push({...node,name});}
  if(!added.length)throw Error('免费节点源已满（3000 个），请先删除不用的节点');
  const checked=parseNodes(JSON.stringify({proxies:added})),removed=old?old.nodes.filter(n=>!kept.includes(n)).map(n=>n.name):[],now=new Date().toISOString();
  const source={changes:{added:checked.length,removed:removed.length,changed:0},enabledHints:[],id:old?.id||crypto.randomUUID(),name:old?.name||'免费节点',url:null,free:true,nodes:[...checked,...kept],excluded:[],updatedAt:old&&!replace?old.updatedAt:now,fetchedAt:now};
  this.commit(old?this.data.sources.map(s=>s.id===old.id?source:s):[...this.data.sources,source]);
  return {id:source.id,names:checked.map(n=>n.name),removed,created:!old,replaced:!!old&&replace};
 }
 rename(id,name){this.get(id);const title=label(name);this.commit(this.data.sources.map(s=>s.id===id?{...s,name:title}:s));}
 removeNodes(id,names){const source=this.get(id);if(!Array.isArray(names)||!names.length||names.length>3000||names.some(name=>typeof name!=='string'||!source.nodes.some(n=>n.name===name)))throw Error('请选择有效节点');const excluded=[...new Set([...(source.excluded||[]),...names])];this.commit(this.data.sources.map(s=>s.id===id?{...s,excluded}:s));}
 restoreNodes(id){this.get(id);this.commit(this.data.sources.map(s=>s.id===id?{...s,excluded:[]}:s));}
 remove(id){this.get(id);this.commit(this.data.sources.filter(s=>s.id!==id));}
}
module.exports={Library,hintNode};
