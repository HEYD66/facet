'use strict';
// 标签栏和宫格的拖动排序：拖到谁身上就占谁的位置，指针不必越过目标的中线。
// 直接运行 src/renderer/grid.js 里的拖动排序代码，页面元素和后端请求用替身。
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const lines=fs.readFileSync(path.join(__dirname,'../src/renderer/grid.js'),'utf8').split('\n');
const start=lines.findIndex(line=>line.startsWith('let dragReorderState=')),end=lines.findIndex(line=>line.startsWith("document.addEventListener('dragend'"));
assert(start>=0&&end>start,'grid.js 里没有找到拖动排序代码');
const source=lines.slice(start,end+1).join('\n');
const plain=value=>JSON.parse(JSON.stringify(value));
const tick=()=>new Promise(resolve=>setImmediate(resolve));

// 每个标签或格子宽 100，从左到右排在 0、100、200……；格子的标题栏是拖动手柄。
function harness(order){
 const listeners={},calls=[],all=[];
 const element=(id,index,data)=>{const classes=new Set();const el={dataset:data,classes,classList:{add:(...names)=>names.forEach(name=>classes.add(name)),remove:(...names)=>names.forEach(name=>classes.delete(name)),toggle:(name,on)=>{if(on)classes.add(name);else classes.delete(name);}},getBoundingClientRect:()=>({left:index*100,width:100})};all.push(el);return el;};
 const tabs=new Map(order.map((id,index)=>[id,element(id,index,{tabId:id})])),tiles=new Map(order.map((id,index)=>[id,element(id,index,{gridId:id})]));
 const onTab=id=>({closest:selector=>selector.includes('.tab[data-tab-id]')?tabs.get(id):null});
 const onTile=id=>{const tile=tiles.get(id),head={closest:selector=>selector==='.grid-tile'?tile:null};return {closest:selector=>selector.includes('.grid-tile-head')?head:selector.includes('.grid-tile[data-grid-id]')?tile:null};};
 const rows=()=>order.map(id=>({id}));
 const context=vm.createContext({document:{addEventListener:(type,listener)=>{listeners[type]=listener;},querySelectorAll:()=>all},view:'grid',modal:null,gridZoom:null,state:{},runningTabs:rows,gridRows:rows,request:async(action,payload)=>{calls.push({action,payload:plain(payload??null)});return {};},render(){},gridSendLayout(){},toast(){}});
 vm.runInContext(source,context);
 const fire=(type,target,clientX=0)=>{const event={target,clientX,prevented:false,preventDefault(){this.prevented=true;},dataTransfer:{effectAllowed:'',dropEffect:'',setData(){}}};listeners[type](event);return event;};
 return {context,calls,tabs,tiles,onTab,onTile,fire};
}

test('拖到另一项上就占它的位置，不看指针在它的哪半边',()=>{
 const {context}=harness(['a','b','c','d']),side=context.reorderDropSide,ids=['a','b','c','d'];
 // 往前拖：以前指针在目标后半边时得到 after，等于原地不动。
 assert.equal(side(ids,'c','b',false),'before');assert.equal(side(ids,'c','b',true),'before');assert.equal(side(ids,'d','a',false),'before');
 // 往后拖：以前指针在目标前半边时得到 before，等于原地不动。
 assert.equal(side(ids,'b','c',true),'after');assert.equal(side(ids,'b','c',false),'after');assert.equal(side(ids,'a','d',true),'after');
 // 有一项不在当前顺序里：退回按指针所在的半边。
 assert.equal(side(ids,'x','b',true),'before');assert.equal(side(ids,'x','b',false),'after');
});

test('每个位置都能拖到：拖到第 n 项上，被拖项就排到第 n 位',()=>{
 const {context}=harness(['a','b','c','d','e']),ids=['a','b','c','d','e'];
 for(const drag of ids)for(const target of ids){if(drag===target)continue;const rest=ids.filter(id=>id!==drag),at=rest.indexOf(target)+(context.reorderDropSide(ids,drag,target,true)==='after'?1:0);rest.splice(at,0,drag);assert.equal(rest.indexOf(drag),ids.indexOf(target),`${drag} 拖到 ${target}`);}
});

test('标签栏：往前拖到前一个标签的后半边，标记画在它前面，松手后排到它前面',async()=>{
 const {calls,tabs,onTab,fire}=harness(['a','b','c','d']);
 fire('dragstart',onTab('c'));assert(tabs.get('c').classes.has('dragging'));
 const over=fire('dragover',onTab('b'),180);
 assert.equal(over.prevented,true);assert.deepEqual([...tabs.get('b').classes],['drop-before']);
 fire('drop',onTab('b'),180);await tick();
 assert.deepEqual(calls,[{action:'instance-row-reorder',payload:{id:'c',targetId:'b',position:'before',groupId:'all',ids:['a','b','c','d']}},{action:'snapshot',payload:null}]);
 assert.equal(tabs.get('b').classes.size,0);assert.equal(tabs.get('c').classes.size,0);
});

test('标签栏：拖回自己身上不接受放下，也不发请求',async()=>{
 const {calls,onTab,fire}=harness(['a','b','c']);
 fire('dragstart',onTab('b'));assert.equal(fire('dragover',onTab('b'),150).prevented,false);
 fire('drop',onTab('b'),150);await tick();assert.deepEqual(calls,[]);
});

test('宫格：往后拖到后一个格子的前半边，标记画在它后面，松手后排到它后面',async()=>{
 const {calls,tiles,onTile,fire}=harness(['a','b','c','d']);
 fire('dragstart',onTile('b'));assert(tiles.get('b').classes.has('dragging'));
 const over=fire('dragover',onTile('c'),210);
 assert.equal(over.prevented,true);assert.deepEqual([...tiles.get('c').classes],['grid-drop-after']);
 fire('drop',onTile('c'),210);await tick();
 assert.deepEqual(calls,[{action:'instance-row-reorder',payload:{id:'b',targetId:'c',position:'after',groupId:'all',ids:['a','b','c','d']}},{action:'snapshot',payload:null}]);
});

test('宫格：隔着几格往前拖，直接占目标格子的位置',async()=>{
 const {calls,onTile,fire}=harness(['a','b','c','d']);
 fire('dragstart',onTile('d'));fire('dragover',onTile('a'),90);fire('drop',onTile('a'),90);await tick();
 assert.deepEqual(calls[0],{action:'instance-row-reorder',payload:{id:'d',targetId:'a',position:'before',groupId:'all',ids:['a','b','c','d']}});
});
