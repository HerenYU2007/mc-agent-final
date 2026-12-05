'use strict'

const shapes=require('minecraft-data')('1.21.11').blockCollisionShapes.blocks
const horizontal=[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]
const faces=[[0,-1,0],...horizontal,[0,1,0]]
const materials=['cobblestone','cobbled_deepslate','blackstone','basalt','andesite','diorite','granite','netherrack']
const add=(p,d)=>p.map((v,i)=>v+d[i])
const up=(p,h)=>add(p,[0,h,0])
const same=(p,q)=>p.every((v,i)=>v===q[i])
const key=p=>p.join(',')
const air=b=>['air','cave_air','void_air','nether_portal'].includes(b.name)
const lining=b=>shapes[b.name]===1 && !/gravel|sand$|magma_block|leaves|wood|planks|_log$|_stem$|tnt|ice$/.test(b.name)
const replaceable=b=>air(b) && b.name!=='nether_portal' || ['lava','fire','soul_fire'].includes(b.name)
const excavate=b=>/^(?:netherrack|blackstone|polished_blackstone|(?:cracked_)?polished_blackstone_bricks|(?:smooth_|polished_)?basalt|soul_soil|nether_bricks|(?:crimson|warped)_nylium|cobblestone|cobbled_deepslate|andesite|diorite|granite)$/.test(b.name)
const stop_on=['hurt','death']

// The far wall stays closed while the two temporary plugs are excavated.
// Build floors first so every next block in a lava lake can attach to the lining.
async function segment(a,dir,rise=0,{ore,confirm,onMined,report,returnOpening}={}) {
  a=a.tunnelIO || a
  const p=a.here(),q=up(add(p,dir),rise)
  if(a.status.dimension!=='the_nether' || !a.status.on_ground || a.status.in_lava ||
      !horizontal.some(d=>same(d,dir)) || ![-1,0,1].includes(rise)) return false
  const passage=[q,up(q,1)]
  if(rise<0) passage.push(up(q,2))
  if(rise>0) passage.push(up(p,2))
  const inside=new Set([p,up(p,1),...passage].map(key)), shell=new Map()
  for(const cell of passage) for(const d of faces) {
    const face=add(cell,d)
    if(!inside.has(key(face))) shell.set(key(face),face)
  }
  const boundary=[...shell.values()].sort((x,y)=>x[1]-y[1])
  // Magma seals a wall or ceiling. Never route the walking floor over it.
  const wall=(b,pos)=>lining(b) || b.name==='magma_block' && pos[1]>=q[1] && !same(pos,up(p,-1))
  const cached=new Map()
  async function read(pos) {
    if(!cached.has(key(pos))) cached.set(key(pos),await a.block(pos))
    return cached.get(key(pos))
  }
  const reject=(reason,pos,b)=>{report?.({dir,rise,reason,pos,block:b?.name});return false}
  const types=await Promise.all(passage.map(read))
  const obstruction=types.findIndex((b,i)=>!air(b) && !replaceable(b) && !excavate(b) &&
      !(ore && same(passage[i],ore) && b.name==='ancient_debris'))
  if(obstruction!==-1) return reject('通道受阻',passage[obstruction],types[obstruction])
  const seals=[], plugs=[]
  const openings=new Set()
  for(const pos of boundary) {
    const b=await read(pos)
    if(wall(b,pos)) continue
    if(returnOpening?.has(key(pos)) && air(b) && pos[1]>=q[1] && pos[1]<=q[1]+1 &&
       (pos[0]!==q[0] || pos[2]!==q[2]) && (pos[0]!==p[0] || pos[2]!==p[2]) &&
       (await Promise.all(faces.map(d=>read(add(pos,d))))).every(b=>lining(b)||air(b))) {
      openings.add(key(pos))
      continue
    }
    if(!replaceable(b)) return reject('围壁受阻',pos,b)
    seals.push(pos)
  }
  for(let i=0;i<passage.length;i++) if(types[i].name==='lava') plugs.push(passage[i])
  if(seals.length+plugs.length>materials.reduce((n,id)=>n+a.count(id),0)) return false
  const pending=[...plugs,...seals]
  while(pending.length) {
    let placed=false
    for(let i=0;i<pending.length;i++) {
      const pos=pending[i]
      if(Math.hypot(...pos.map((v,j)=>v+.5-a.status.pos[j]-(j===1?1.6:0)))>4.4) continue
      if(!(await Promise.all(faces.map(d=>read(add(pos,d))))).some(lining)) continue
      const item=materials.find(id=>a.count(id))
      if(!item) return false
      const result=await a.call('place',{item,pos,stop_on})
      if(result.interrupted_by || result.dimension_changed) return false
      cached.delete(key(pos))
      if(!lining(await read(pos))) return false
      await a.refresh()
      if(!same(a.here(),p) || a.status.in_lava) return false
      pending.splice(i,1);placed=true;break
    }
    if(!placed) {
      // A freestanding ceiling needs an edge block on top of a finished wall.
      // Keep that support outside both the passage and the portal opening.
      let supported=false
      for(const pos of pending) {
        for(const d of horizontal) {
          const edge=add(pos,d)
          if(inside.has(key(edge)) || shell.has(key(edge)) ||
             Math.hypot(...edge.map((v,j)=>v+.5-a.status.pos[j]-(j===1?1.6:0)))>4.4) continue
          const b=await read(edge)
          if(!replaceable(b) || !lining(await read(up(edge,-1)))) continue
          const item=materials.find(id=>a.count(id))
          if(!item) return reject('缺少支撑方块',edge)
          const r=await a.call('place',{item,pos:edge,stop_on})
          cached.delete(key(edge))
          if(r.interrupted_by || r.dimension_changed || !lining(await read(edge))) return reject('支撑放置失败',edge)
          await a.refresh()
          if(!same(a.here(),p) || a.status.in_lava) return false
          supported=true
          break
        }
        if(supported) break
      }
      if(!supported) return reject('缺少可贴放的相邻面',pending[0])
    }
  }
  async function sealed(){
    const blocks=await Promise.all(boundary.map(a.block))
    for(const [i,b] of blocks.entries()){
      if(wall(b,boundary[i]))continue
      const pos=boundary[i]
      if(!openings.has(key(pos)) || !air(b) ||
         !(await Promise.all(faces.map(d=>a.block(add(pos,d))))).every(b=>lining(b)||air(b)))return false
    }
    return true
  }
  if(!await sealed()) return false
  for(const pos of [...passage].sort((x,y)=>y[1]-x[1])) {
    const b=await a.block(pos)
    if(air(b)) continue
    const debris=b.name==='ancient_debris'
    if(debris ? !ore || !same(pos,ore) || !confirm || !await confirm(ore) : !excavate(b)) return false
    const tool=a.tool('pickaxe')
    if(!tool || debris && !['diamond_pickaxe','netherite_pickaxe'].includes(tool)) return false
    const result=await a.call('dig',{pos,tool,collect:false,stop_on})
    if(result.interrupted_by || result.dimension_changed || !air(await a.block(pos))) return false
    if(debris) onMined?.(pos)
  }
  if(!(await Promise.all(passage.map(a.block))).every(air) ||
      !await sealed()) return false
  return walkCell(a,p,q)
}

async function walkCell(a,p,q) {
  const rise=q[1]-p[1]
  // Short control pulses cannot pathfind around the protected cell.
  for(let attempt=0;attempt<9;attempt++) {
    await a.refresh()
    if(a.status.dimension!=='the_nether'||a.status.in_lava) return false
    const dx=q[0]+.5-a.status.pos[0],dz=q[2]+.5-a.status.pos[2]
    if(same(a.here(),q) && a.status.on_ground && Math.hypot(dx,dz)<.22) return true
    if(![p,q].some(c=>c[0]===a.here()[0] && c[2]===a.here()[2])) return false
    const forward=Math.hypot(dx,dz)>.14,jump=rise>0&&a.status.on_ground&&a.here()[1]<q[1]
    if(!forward && !jump) {await new Promise(resolve=>setTimeout(resolve,100));continue}
    const result=await a.call('control',{forward,jump,
      yaw:Math.atan2(-dx,-dz),pitch:0,ms:Math.min(185,Math.max(60,Math.hypot(dx,dz)*200)),stop_on})
    if(result.interrupted_by||result.dimension_changed) return false
  }
  return false
}

async function toward(a,target,options={}) {
  const p=a.here(), dy=Math.sign(target[1]-p[1])
  const choices=horizontal.flatMap(d=>(dy?[dy,0]:[0]).map(h=>({d,h,to:up(add(p,d),h)})))
  choices.sort((u,v)=>Math.hypot(...u.to.map((x,i)=>x-target[i]))-Math.hypot(...v.to.map((x,i)=>x-target[i])))
  for(const c of choices) {
    try{
      if(await segment(a,c.d,c.h,options)) return true
    }catch(error){
      if(!['place_failed','no_support','occupied','out_of_reach','unsafe_dig_target'].includes(error.code))throw error
      options.report?.({reason:error.code,dir:c.d,rise:c.h})
      await a.refresh()
    }
    if(!same(a.here(),p)) return false
  }
  return false
}

module.exports={segment,toward,lining,excavate,materials,walkCell}
