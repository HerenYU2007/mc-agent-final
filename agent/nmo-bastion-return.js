'use strict'
const fs=require('node:fs')
const tunnel=require('./nmo-nether-tunnel')
const clear=b=>['air','cave_air','void_air','nether_portal'].includes(b.name)
const xz=(p,q)=>p[0]===q[0] && p[2]===q[2]
const horizontal=(p,q)=>Math.abs(p[0]-q[0])+Math.abs(p[2]-q[2])
const stop_on=['hurt','death']
async function lift(io,p){
  const at=(dx,dy,dz)=>[p[0]+dx,p[1]+dy,p[2]+dz]
  const cap=at(0,2,0), roof=at(0,3,0)
  const shell=[roof,...[[0,1],[0,-1],[1,0],[-1,0]].map(([x,z])=>at(x,2,z))]
  const item=tunnel.materials.find(id=>io.count(id)>0)
  if(!item) return '缺少垫高方块'
  for(const q of shell){
    const b=await io.block(q)
    if(tunnel.lining(b) || b.name==='magma_block')continue
    if(!['air','cave_air','lava','fire','soul_fire'].includes(b.name))return '竖井围壁受阻 '+b.name+' '+q
    const result=await io.call('place',{item,pos:q,stop_on})
    if(result.interrupted_by || !tunnel.lining(await io.block(q)))return '复核护壁 '+q
  }
  const above=await io.block(cap)
  if(!clear(above)){
    if(!tunnel.excavate(above) && above.name!=='magma_block')return '竖井顶板受阻 '+above.name+' '+cap
    const result=await io.call('dig',{pos:cap,tool:io.tool('pickaxe'),collect:false,stop_on})
    if(result.interrupted_by || !clear(await io.block(cap)))return '复核竖井顶板'
  }
  await io.refresh()
  if(!io.status.on_ground || !p.every((v,i)=>v===io.here()[i]))return '等待站稳'
  const jump=await io.call('control',{jump:true,ms:160,stop_on})
  if(jump.interrupted_by)return '起跳中断'
  await io.call('place',{item,pos:p,stop_on})
  await io.refresh()
  return '沿受保护的原路竖井垫高至 Y'+io.here()[1]
}

function readOutbound(file,entry,here) {
  let groups=[],dimension
  for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
    if(!line) continue
    let row
    try{row=JSON.parse(line)}catch{continue}
    if(row.kind==='status'){
      if(row.dimension!==dimension){groups=[];dimension=row.dimension}
    }
    if(dimension!=='the_nether') continue
    const raw=row.kind==='status'?row.pos:row.endpoint==='control'?row.result?.pos:null
    if(!Array.isArray(raw)) continue
    const p=raw.map(Math.floor)
    if(!groups.length || !xz(groups.at(-1).p,p)) groups.push({p,ground:null})
    const last=groups.at(-1)
    last.p=p
    if(row.result?.on_ground) last.ground=p[1]
  }
  if(!groups.length || !xz(groups[0].p,entry) || !xz(groups.at(-1).p,here)) throw Error('下界实走记录与传送门或当前位置不一致')
  const path=[],index=new Map()
  for(const g of groups){
    const p=[g.p[0],g.ground??g.p[1],g.p[2]],key=p.join(',')
    if(index.has(key)){
      while(path.length>index.get(key)+1)index.delete(path.pop().join(','))
    }else{
      if(path.length && horizontal(path.at(-1),p)!==1) throw Error('下界实走记录有缺口')
      index.set(key,path.length);path.push(p)
    }
  }
  path[0]=entry
  return path
}

async function retrace(a,r,save) {
  const io=a.tunnelIO,p=io.here()
  // A restart can occur between the final control receipt and persisting the cursor.
  while(r.cursor>0 && xz(p,r.path[r.cursor-1])){r.cursor--;save()}
  if(!r.cursor) return '已回到原下界传送门'
  const next=r.path[r.cursor-1],dir=[next[0]-p[0],0,next[2]-p[2]]
  if(horizontal(p,next)!==1 || !io.status.on_ground) return '核实原路脚位'
  if(next[1]>p[1]+1 && xz(p,r.path[r.cursor])){
    try{return await lift(io,p)}catch(e){
      if(!['blocked_by_self','place_failed','no_reference_block','out_of_reach','no_support','occupied'].includes(e.code))throw e
      return '复核原路竖井 '+p+' '+e.code
    }
  }
  const offsets=[-1,0,1].sort((u,v)=>Math.abs(p[1]+u-next[1])-Math.abs(p[1]+v-next[1]))
  const column=await Promise.all([-2,-1,0,1,2].map(d=>io.block([next[0],p[1]+d,next[2]])))
  for(const dy of offsets){
    const q=[next[0],p[1]+dy,next[2]],i=dy+2
    if(!tunnel.lining(column[i-1]) || !clear(column[i]) || !clear(column[i+1])) continue
    if(dy<0 && !clear(column[3]) || dy>0 && !clear(await io.block([p[0],p[1]+2,p[2]])))continue
    const around=await Promise.all([[1,0],[-1,0],[0,1],[0,-1]].flatMap(([dx,dz])=>
      [0,1].map(h=>io.block([q[0]+dx,q[1]+h,q[2]+dz]))))
    around.push(await io.block([q[0],q[1]+2,q[2]]))
    if(around.some(b=>['lava','fire','soul_fire'].includes(b.name)))break
    if(await tunnel.walkCell(io,p,q)){r.cursor--;save()}
    return '沿原隧道返回传送门，剩余 '+r.cursor+' 格'
  }
  // If a seal now occupies the old passage, reopen only the recorded adjacent cell.
  const onward=r.path[r.cursor-2]
  const returnOpening=new Set(onward?[onward.join(','),[onward[0],onward[1]+1,onward[2]].join(',')]:[])
  let why
  if(await tunnel.segment(io,dir,offsets[0],{returnOpening,report:v=>{why=v}})){r.cursor--;save()}
  else if(why)return '原隧道受阻 '+why.reason+' '+why.pos+' '+(why.block||'')
  return '修复原隧道已封的路段，剩余 '+r.cursor+' 格'
}
module.exports={readOutbound,retrace}
