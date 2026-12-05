'use strict'

const { blockCollisionShapes } = require('minecraft-data')('1.21.11')
const air = new Set(['air','cave_air','void_air'])
const outdoorSpace = b => air.has(b.name) || /^(?:short_grass|tall_grass|fern|large_fern|leaf_litter|wildflowers|dandelion|poppy|pink_petals)$/.test(b.name)
const sides = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]
const offset = (p,d) => p.map((v,i)=>v+d[i])
const above = (p,h) => offset(p,[0,h,0])
const same = (p,q) => p.every((v,i)=>v===q[i])
const distance = (p,q) => Math.hypot(...p.map((v,i)=>v-q[i]))
const solid = b => b && blockCollisionShapes.blocks[b.name]===1 &&
  !/^(?:gravel|sand|red_sand|suspicious_.*|.*concrete_powder|.*anvil|magma_block|.*ice|.*leaves|tnt)$/.test(b.name) &&
  String(b.properties?.waterlogged)!=='true'
const rock = b => solid(b) && b.diggable!==false &&
  /^(?:stone|deepslate|cobbled_deepslate|cobblestone|granite|diorite|andesite|calcite|dripstone_block|clay|(?:rooted_)?dirt|grass_block|sandstone|(?:polished_|chiseled_)?tuff(?:_bricks)?|(?:waxed_)?(?:(?:exposed|weathered|oxidized)_)?(?:cut_copper|copper_block)|(?:deepslate_)?(?:coal|copper|iron|gold|redstone|lapis|emerald|diamond)_ore)$/.test(b.name)
const sealItem = a => ['cobblestone','cobbled_deepslate','dirt','andesite','granite','diorite','tuff'].find(name=>a.count(name))
const foodOrder = ['cooked_beef','cooked_porkchop','cooked_chicken','cooked_mutton','cooked_salmon','cooked_cod','cooked_rabbit','baked_potato','golden_carrot','bread','apple','carrot']
const rawFood = ['beef','porkchop','mutton','chicken','rabbit','salmon','cod','potato']
const stopped = r => r?.interrupted_by || r?.dimension_changed
const grounded = a => a.status.alive!==false && a.status.on_ground && !a.status.in_lava && !a.status.on_fire

function terrain(a) {
  const cache=new Map(), sections=new Map()
  const read=p=>{
    const key=p.join(',')
    if (!cache.has(key)) cache.set(key,a.block(p))
    return cache.get(key)
  }
  read.skyBlock=async p=>{
    const [cx,cy,cz]=p.map(v=>Math.floor(v/16)),key=[cx,cy,cz].join(',')
    if(!sections.has(key)) sections.set(key,a.call('get_section',{cx,cy,cz,encoding:'flat'}).catch(()=>null))
    const s=await sections.get(key)
    if (s?.order==='yzx' && s.data?.length===4096 && s.origin?.every((v,i)=>v===[cx,cy,cz][i]*16)) {
      const name=s.palette[s.data[((p[1]-cy*16)*16+p[2]-cz*16)*16+p[0]-cx*16]]
      if (typeof name==='string' && name!=='occluded') return {name}
    }
    return read(p)
  }
  return read
}

// Walk in one column or across one checked face. Never ask a pathfinder for a detour.
async function shortWalk(a,dest) {
  const from=a.here()
  for (let i=0;i<8;i++) {
    const s=a.status, p=a.here()
    if (!grounded(a) || s.in_water || s.dimension!=='overworld' ||
        ![from,dest].some(q=>q[0]===p[0] && q[2]===p[2])) return false
    const dx=dest[0]+.5-s.pos[0], dz=dest[2]+.5-s.pos[2]
    if (Math.abs(dx)<.19 && Math.abs(dz)<.19) return p[1]===dest[1]
    if (stopped(await a.call('control',{forward:true,yaw:Math.atan2(-dx,-dz),pitch:0,
      ms:Math.min(150,Math.max(50,Math.round(Math.hypot(dx,dz)*190))),stop_on:['hurt','death']}))) return false
    await a.refresh()
  }
  return false
}

async function safeShaft(origin,feet,read) {
  const bottom=above(origin,-3)
  if (!solid(await read(above(bottom,-1)))) return false
  for (let depth=1;depth<=3;depth++) {
    const p=above(origin,-depth), b=await read(p)
    if (p[1]<feet[1] ? !rock(b) : !air.has(b.name)) return false
  }
  const walls=await Promise.all([-2,-3].flatMap(h=>sides.map(d=>read(offset(above(origin,h),d)))))
  const rim=await Promise.all(sides.map(d=>read(offset(above(origin,-1),d))))
  return walls.every(solid) && rim.some(solid) && rim.every(b=>solid(b)||air.has(b.name))
}

// Install against a solid backing so opening a single workstation niche never
// opens the refuge to the cave. Record the slot before digging for safe retries.
async function kitchenSlot(a,r,station,feet,save) {
  const read=terrain(a)
  for (const dir of sides) {
    const pos=offset(feet,dir), b=await read(pos)
    if (b.name===station) return pos
  }
  if (!a.count(station)) return null
  for (const dir of sides) {
    const pos=offset(feet,dir), b=await read(pos)
    const pending=r.niche && same(r.niche,pos)
    if (!(rock(b) || pending && air.has(b.name))) continue
    if (!await backedNiche(read,feet,pos)) continue
    r.niche=pos
    save()
    if (!air.has(b.name)) {
      await a.call('dig',{pos,tool:a.tool('pickaxe'),collect:false,stop_on:['hurt','death']})
      if (!air.has((await a.block(pos)).name)) return null
    }
    await a.call('place',{item:station,pos,stop_on:['hurt','death']})
    if ((await a.block(pos)).name!==station) return null
    delete r.niche
    save()
    return pos
  }
  return null
}

async function backedNiche(read,feet,pos) {
  const faces=[above(pos,-1),above(pos,1),...sides.map(dir=>offset(pos,dir)).filter(p=>!same(p,feet))]
  return (await Promise.all(faces.map(read))).every(solid)
}

async function cookInRefuge(a,r,feet,save) {
  const raw=rawFood.find(name=>a.count(name))
  if (!raw && !r.cooking) return null
  const furnace=await kitchenSlot(a,r,'furnace',feet,save)
  if (!furnace && !a.count('furnace') && a.count('cobblestone')+a.count('cobbled_deepslate')>=8) {
    const table=await kitchenSlot(a,r,'crafting_table',feet,save)
    if (table) {
      // The adjacent table is already in reach. No navigation or station search.
      await a.call('craft',{item:'furnace',count:1})
      return '在井内工作台合成熔炉'
    }
    if (a.inventory.items.filter(i=>i.name.endsWith('_planks')).reduce((n,i)=>n+i.count,0)>=4) {
      await a.call('craft',{item:'crafting_table',count:1})
      return '为井内熔炉制作工作台'
    }
    const log=a.inventory.items.find(i=>/_(?:log|stem)$/.test(i.name))
    if (log) {
      await a.call('craft',{item:log.name.replace(/_(?:log|stem)$/,'_planks'),count:4})
      return '用随身原木制作工作台材料'
    }
  }
  if (!furnace) return null
  const fuel=['coal','charcoal'].find(i=>a.count(i)) || a.inventory.items.find(i=>i.name.endsWith('_planks'))?.name
  const {sections,info}=await a.call('window/view',{target:{pos:furnace}})
  const pending=sections.input.some(i=>rawFood.includes(i.name))
  const ready=sections.output.some(i=>foodOrder.includes(i.name))
  if (!ready && ((!pending && !raw) || (!fuel && !info.burning && !sections.fuel.length))) {
    if (r.cooking) {delete r.cooking;save()}
    return null
  }
  if (!r.cooking) {r.cooking=true;save()}
  await a.smelt(raw,fuel,8,furnace)
  await a.refresh()
  if (foodOrder.some(name=>a.count(name))) {
    if (!pending && !raw) {delete r.cooking;save()}
    return '已从熔炉取出熟食'
  }
  return '在封闭井内用熔炉烹饪'
}

async function refugeStep(a,m,save,log) {
  const r=m.rejoinRefuge, p=a.here()
  if (a.status.dimension!=='overworld') return '等待核对自救维度'
  if (a.status.in_lava || a.status.on_fire) {await a.safety();return '先脱离熔岩和火焰'}
  if (a.status.in_water) {await a.leaveWater();return '先离水到干燥落脚点再挖自救井'}
  if (!grounded(a)) return '落地后核查脚下岩层'
  const plug=sealItem(a)
  const read=terrain(a)
  if (r.origin && (r.origin[0]!==p[0] || r.origin[2]!==p[2] || p[1]>r.origin[1] || p[1]<r.origin[1]-3)) {
    delete r.origin
    save()
  }
  if (!r.origin) {
    if (!plug) return '自救前缺少封口方块'
    for (const candidate of [p,...sides.map(d=>offset(p,d))]) {
      if (!same(candidate,p) && !(await Promise.all([read(candidate),read(above(candidate,1))])).every(b=>air.has(b.name))) continue
      if (!await safeShaft(candidate,candidate,read)) continue
      if (!await shortWalk(a,candidate)) return '对准已核验的自救井口'
      r.origin=candidate
      save()
      break
    }
    if (!r.origin) {
      // A narrow shelf may be one block away from safe ground. Check both
      // the intermediate footing and the complete shaft before moving.
      for (const dir of sides) {
        const step=offset(p,dir), next=offset(step,dir)
        if (!(await Promise.all([step,next,above(step,1),above(next,1)].map(read))).every(b=>air.has(b.name)) ||
            !solid(await read(above(step,-1))) || !await safeShaft(next,next,read)) continue
        await shortWalk(a,step)
        return '沿已核验的实心地面靠近安全井口'
      }
      return '脚下缺少连续安全岩层，暂缓开井'
    }
  }
  const feet=a.here(), depth=r.origin[1]-feet[1], cap=above(r.origin,-1)
  if (depth<3) {
    if (!await safeShaft(r.origin,feet,terrain(a))) return '等待核实自救井底与侧壁'
    if (!await shortWalk(a,feet)) return '对准井底，防止卡在井沿'
    const target=above(feet,-1)
    const tool=a.tool('pickaxe')
    await a.call('dig',{pos:target,collect:false,...(tool?{tool}:{}),timeout:5000,stop_on:['hurt','death']})
    return '在实心岩层逐格下挖三格避险'
  }
  if (!solid(await read(cap))) {
    if (!plug) return '井底等待可用的封口方块'
    await a.call('place',{item:plug,pos:cap,stop_on:['hurt','death']})
    if (!solid(await a.block(cap))) return '重试头顶封口'
  }
  const shell=await Promise.all([above(feet,-1),...sides.flatMap(d=>[offset(feet,d),above(offset(feet,d),1)])].map(read))
  if (!shell.every(solid)) {
    if (!r.niche || !sides.some(d=>same(offset(feet,d),r.niche)) || !await backedNiche(read,feet,r.niche) ||
        !(await Promise.all([above(feet,-1),...sides.flatMap(d=>[offset(feet,d),above(offset(feet,d),1)])]
          .filter(pos=>!same(pos,r.niche)).map(read))).every(solid)) return '核查井底围护'
  }
  const meal=foodOrder.find(name=>a.count(name))
  if (a.status.food<20 && meal) {
    await a.call('use_item',{item:meal,stop_on:['hurt','death']})
    return '封口后用熟食或现成口粮回血'
  }
  if (r.allowRawMeat && !meal && a.status.food<20 && a.status.health<(a.status.max_health || 20)) {
    const meat=['beef','porkchop','mutton','rabbit'].find(name=>a.count(name))
    if (meat) {
      await a.call('use_item',{item:meat,stop_on:['hurt','death']})
      return '封闭井内吃生肉补饱食'
    }
  }
  if (!meal && (a.status.health<(a.status.max_health || 20) || a.status.food<20 || r.cooking)) {
    const action=await cookInRefuge(a,r,feet,save)
    if (action) return action
    if (a.status.health<(a.status.max_health || 20)) return '井内等待回血，缺少可用的熟食或烹饪条件'
  }
  if (a.status.health<(a.status.max_health || 20)) return '留在封闭井底等生命回满'
  delete m.rejoinRefuge
  save()
  log('已核验三格自救井封口及满血状态，恢复墙内掘进')
  return '封口自救完成'
}

// The previous cell is the only allowed opening. The candidate and its other
// faces must stay encased even after the full two/three-block cut is removed.
async function wallEnvelope(read,from,to) {
  const height=from[1]>to[1]?3:2
  const shell=[above(to,-1),above(to,height)]
  for (const d of sides) {
    for (let h=0;h<height;h++) {
      const face=above(offset(to,d),h)
      if (!same(face,from) && !same(face,above(from,1))) shell.push(face)
    }
  }
  return (await Promise.all(shell.map(read))).every(solid)
}

async function wallStep(a,state,target,save) {
  const from=a.here(), read=terrain(a)
  if (!grounded(a) || a.status.in_water) return false
  const down=from[1]>target[1]
  const dirs=[...sides].sort((u,v)=>distance(offset(from,u),target)-distance(offset(from,v),target))
  const candidates=(down?[-1,0]:[0]).flatMap(dy=>dirs.map(d=>above(offset(from,d),dy)))
  for (const to of candidates) {
    const pending=state.wallCut
    const retry=pending && same(pending.from,from) && same(pending.to,to)
    const height=from[1]>to[1]?3:2
    const cells=Array.from({length:height},(_,i)=>above(to,height-i-1))
    const interior=await Promise.all(cells.map(read))
    if (!interior.every(b=>rock(b) || retry && air.has(b.name)) || !await wallEnvelope(read,from,to)) continue
    state.wallCut={from,to}
    save()
    for (let i=0;i<cells.length;i++) {
      if (air.has(interior[i].name)) continue
      if (!same(a.here(),from)) return false
      await a.guardedDig(cells[i],false,a.tool('pickaxe'))
      if (!air.has((await a.block(cells[i])).name)) return false
    }
    await a.refresh()
    if (!same(a.here(),from) || !await wallEnvelope(terrain(a),from,to)) return false
    if (!await shortWalk(a,to)) return false
    delete state.wallCut
    save()
    return true
  }
  return false
}

// A fall on the return trip invalidates the exposed route. Carve one checked
// cell at a time; the emergency entry never invokes roaming or combat routing.
async function walkUp(a,from,to) {
  for (let i=0;i<18;i++) {
    const s=a.status,p=a.here()
    if (s.dimension!=='overworld' || s.alive===false || s.in_lava || s.in_water || s.on_fire ||
        ![from,to].some(q=>q[0]===p[0] && q[2]===p[2]) || s.pos[1]<Math.min(from[1],to[1])-.1) return false
    const dx=to[0]+.5-s.pos[0],dz=to[2]+.5-s.pos[2]
    if (Math.hypot(dx,dz)<.18 && same(p,to) && s.on_ground) return true
    const moving=Math.hypot(dx,dz)>=.15
    const result=await a.call('control',{forward:moving,jump:to[1]>from[1] && same(p,from) && s.on_ground,
      yaw:Math.atan2(-dx,-dz),pitch:0,ms:moving?Math.min(160,Math.max(50,Math.round(Math.hypot(dx,dz)*190))):70,
      stop_on:['hurt','death']})
    if (stopped(result)) return false
    await a.refresh()
  }
  return false
}

async function surfaceLanding(read,p,knownY) {
  if (p[1]<knownY-16 || !solid(await read(above(p,-1))) || !outdoorSpace(await read(p))) return false
  return skyColumn(read,above(p,1))
}

async function skyColumn(read,p) {
  const first=await read(p)
  if (!outdoorSpace(first)) return false
  // Older responses may omit skylight. An uninterrupted air column distinguishes
  // the actual surface from a large underground cavern.
  for (let y=p[1]+1;y<=319;y+=8) {
    const cells=Array.from({length:Math.min(8,320-y)},(_,i)=>[p[0],y+i,p[2]])
    if (!(await Promise.all(cells.map(read.skyBlock || read))).every(b=>outdoorSpace(b) || b.name.endsWith('_leaves'))) return false
    if (first.sky_light===15) return true
  }
  return true
}

function coverFaces(p,from) {
  return [above(p,2),...sides.flatMap(d=>[offset(p,d),above(offset(p,d),1)])]
    .filter(q=>!same(q,from) && !same(q,above(from,1)))
}

async function entrance(read,from,to) {
  const parts=await Promise.all([to,above(to,1)].map(read))
  if (!parts.some(rock) || !parts.every(b=>rock(b) || air.has(b.name)) || !solid(await read(above(to,-1)))) return null
  const dir=to.map((v,i)=>v-from[i])
  if (!solid(await read(offset(to,dir)))) return null
  const faces=coverFaces(to,from)
  const blocks=await Promise.all(faces.map(read))
  if (!blocks.every(b=>solid(b) || air.has(b.name))) return null
  return faces.filter((_,i)=>air.has(blocks[i].name))
}

// Search only for safe standing space and a backed recess. Section data is a
// planning hint; re-read the actual next step before movement or excavation.
async function approachWall(a,p,dirs,read) {
  const sections=new Map(),cache=new Map()
  const sample=async q=>{
    const sec=q.map(v=>Math.floor(v/16)),key=sec.join(',')
    if (!sections.has(key)) sections.set(key,a.call('get_section',{cx:sec[0],cy:sec[1],cz:sec[2],encoding:'flat'}).catch(()=>null))
    const s=await sections.get(key)
    if (s?.order==='yzx' && s.data?.length===4096 && sec.every((v,i)=>s.origin?.[i]===v*16)) {
      const [x,y,z]=q.map((v,i)=>v-16*sec[i])
      const name=s.palette[s.data[(y*16+z)*16+x]]
      if (typeof name==='string' && name!=='occluded') return {name}
    }
    return read(q)
  }
  const lookup=q=>{const k=q.join(',');if(!cache.has(k))cache.set(k,sample(q));return cache.get(k)}
  const queue=[{p,first:null,hops:0}],seen=new Set([p.join(',')])
  for(let i=0;i<queue.length && i<160;i++){
    const at=queue[i]
    for(const d of dirs){
      const face=offset(at.p,d)
      if (at.first && await entrance(lookup,at.p,face)) {
        const step=at.first
        if (!solid(await read(above(step,-1))) || !(await Promise.all([step,above(step,1)].map(read))).every(b=>air.has(b.name))) continue
        if(step[1]>p[1] && !air.has((await read(above(p,2))).name)) continue
        if(step[1]<p[1] && !air.has((await read(above(step,2))).name)) continue
        await walkUp(a,p,step)
        return true
      }
      if(at.hops>=7)continue
      for(const h of [0,1,-1]){
        const q=above(face,h),k=q.join(',')
        if(seen.has(k) || !solid(await lookup(above(q,-1))))continue
        const clearance=[q,above(q,1)]
        if(h>0)clearance.push(above(at.p,2))
        if(h<0)clearance.push(above(q,2))
        if(!(await Promise.all(clearance.map(lookup))).every(b=>air.has(b.name)))continue
        seen.add(k);queue.push({p:q,first:at.first || q,hops:at.hops+1})
      }
    }
  }
  return false
}

async function wallEscapeStep(a,m,save) {
  const r=m.wallEscape,p=a.here(),read=terrain(a)
  if (a.status.dimension!=='overworld' || !grounded(a) || a.status.in_water) return '等待在主世界干燥落脚点站稳'
  const target=r.target || m.nether.hutTrial.surface
  if (r.cut && same(p,r.cut.to)) {
    if (!await walkUp(a,p,p)) return '向岩壁内侧站稳'
    const last=r.cut
    if (!r.inside) {
      for (const door of [last.from,above(last.from,1),...(last.patch || []).sort((u,v)=>u[1]-v[1])]) {
        if (solid(await a.block(door))) continue
        const item=sealItem(a)
        if (!item) return '缺少封住背后箭线的方块'
        await a.call('place',{item,pos:door,stop_on:['hurt','death']})
        if (!solid(await a.block(door))) return '核实身后矿洞已封住'
      }
      r.inside=true
    }
    delete r.cut
    r.last=p
    save()
  }
  if (r.lift && same(p,above(r.lift,1)) && solid(await read(r.lift))) {
    r.last=p;delete r.lift;save()
  }
  if (r.last && !same(r.last,p) && (!r.cut || !same(r.cut.from,p))) {
    r.inside=false;delete r.cut;delete r.last;save()
  }
  if (!r.inside && !sealItem(a)) return '进墙前缺少封口方块'
  if (r.inside && await surfaceLanding(read,p,target[1]) &&
      (await Promise.all(sides.map(async dir=>{
        const q=offset(p,dir)
        for (const h of [0,1,-1]) if (await surfaceLanding(read,above(q,h),target[1])) return true
        return false
      }))).some(Boolean)) {
    if (r.purpose==='netherSupplies') m.nether.harvestTrip.surfacedWithGold=true
    else {
      m.nether.trialWheat ??= {}
      m.nether.trialWheat.reachedBuildSurface=true
    }
    delete m.rejoinRefuge
    delete m.wallEscape
    save()
    return r.purpose==='netherSupplies'?'携粗金抵达露天地表，开始准备口粮':'已从岩壁楼梯抵达露天地表，恢复打草播种'
  }
  if (r.inside && a.status.health<(a.status.max_health || 20)) {
    const meal=[...foodOrder,'beef','porkchop','mutton','rabbit'].find(n=>a.count(n))
    if (meal && a.status.food<20) {
      await a.call('use_item',{item:meal,stop_on:['hurt','death']})
      return '在封闭矿道内进食回血'
    }
  }
  if (r.inside && !r.cut) {
    const cap=above(p,2), roof=above(p,3)
    const clearance=await read(cap)
    const faces=[roof,...sides.map(d=>offset(cap,d))]
    const closed=await Promise.all(faces.map(async q=>{
      const b=await read(q)
      return solid(b) || p[1]>=target[1]-16 && outdoorSpace(b) && skyColumn(read,q)
    }))
    const item=sealItem(a)
    let protectedLift=false
    if (item && r.purpose==='netherSupplies' && !closed.every(Boolean) &&
        (rock(clearance) || air.has(clearance.name))) {
      const gaps=faces.filter((_,i)=>!closed[i])
      const gapTypes=await Promise.all(gaps.map(read))
      if (gapTypes.every(b=>air.has(b.name))) {
        // Support each guard wall from the shaft floor before opening the roof.
        for (const d of sides) {
          const side=offset(p,d)
          for (const h of [-1,0,1,2]) {
            const q=above(side,h),b=await read(q)
            if (solid(b)) continue
            if (!air.has(b.name)) break
            const bases=await Promise.all([...sides,[0,-1,0],[0,1,0]].map(v=>read(offset(q,v))))
            if (!bases.some(solid)) break
            try {
              await a.call('place',{item,pos:q,stop_on:['hurt','death']})
              if (solid(await a.block(q))) return '在侧洞边续筑护壁，再垫高一格'
            } catch(e) {
              if (!['blocked_by_self','place_failed','no_reference_block','out_of_reach'].includes(e.code)) throw e
            }
            break
          }
        }
        protectedLift=(await Promise.all(sides.flatMap(d=>[0,1,2].map(h=>read(above(offset(p,d),h)))))).every(solid)
      }
    }
    if (item && (rock(clearance) || outdoorSpace(clearance)) && (closed.every(Boolean) || protectedLift)) {
      if (!await walkUp(a,p,p)) return '对准竖井中心'
      r.lift=p;save()
      if (!air.has(clearance.name)) {
        const result=await a.call('dig',{pos:cap,tool:a.tool('pickaxe'),collect:false,timeout:6000,stop_on:['hurt','death']})
        if(stopped(result) || !air.has((await a.block(cap)).name)) return '复核竖井顶板'
      }
      for (const ms of [140,100,170]) {
        await a.refresh()
        if (!grounded(a) || !same(a.here(),p)) break
        const jump=await a.call('control',{jump:true,ms,stop_on:['hurt','death']})
        if(stopped(jump)) break
        try {
          await a.call('place',{item,pos:p,stop_on:['hurt','death']})
        } catch(e) {
          if (!['blocked_by_self','place_failed'].includes(e.code)) throw e
        }
        if(solid(await a.block(p))) return '竖井上挖，已垫高一格'
        await new Promise(resolve=>setTimeout(resolve,350))
      }
      return '核对起跳和脚下垫块'
    }
  }
  const dirs=[...sides].sort((u,v)=>distance(offset(p,u),target)-distance(offset(p,v),target))
  const candidates=(r.inside?[1,0]:[0]).flatMap(h=>dirs.map(d=>above(offset(p,d),h)))
  if (r.cut && same(r.cut.from,p)) candidates.unshift(r.cut.to)
  for (const to of candidates) {
    const up=to[1]>p[1], cap=above(p,2)
    const retry=r.cut && same(r.cut.from,p) && same(r.cut.to,to)
    let surface=r.inside && await surfaceLanding(read,to,target[1])
    if (!surface && up && to[1]>=target[1]-16) {
      // In the last two steps a layer of turf may still cover the staircase.
      for (const h of [1,2]) {
        if (await surfaceLanding(read,above(to,h),target[1])) {surface=true;break}
      }
    }
    const cells=[...(up?[cap]:[]),above(to,1),to]
    const blocks=await Promise.all(cells.map(read))
    if (!blocks.every((b,i)=>rock(b) || air.has(b.name) && (retry || surface || up && i===0))) continue
    if (!solid(await read(above(to,-1)))) continue
    const shell=[above(to,2),...sides.flatMap(d=>[offset(to,d),above(offset(to,d),1)])]
    if (up) shell.push(above(cap,1),...sides.map(d=>offset(cap,d)))
    const outside=shell.filter(q=>!cells.some(c=>same(q,c)) && !same(q,p) && !same(q,above(p,1)))
    const enclosed=(await Promise.all(outside.map(async q=>{
      const b=await read(q)
      if (solid(b)) return true
      return surface && outdoorSpace(b) && skyColumn(read,q)
    }))).every(Boolean)
    let patch=retry?r.cut.patch:undefined
    if (!enclosed && !r.inside) patch=patch || await entrance(read,p,to)
    if (!enclosed && (!patch || r.inside)) continue
    r.cut={from:p,to,patch};save()
    for (let i=0;i<cells.length;i++) {
      if (air.has(blocks[i].name)) continue
      // The geometry above has been verified, so a nearby archer must not
      // veto emergency cover merely by proximity. Hits still interrupt digging.
      const result=await a.call('dig',{pos:cells[i],tool:a.tool('pickaxe'),collect:false,timeout:6000,stop_on:['hurt','death']})
      if (stopped(result) || !air.has((await a.block(cells[i])).name)) return '重新核实岩壁掘进面'
      await a.refresh()
      if (!grounded(a) || !same(a.here(),p)) return '受击移位后重新找墙'
    }
    await walkUp(a,p,to)
    return r.inside?'沿墙内楼梯向地表掘进':'钻入侧墙，准备封住身后'
  }
  if (!r.inside) {
    // A natural wall can already have one air block where the player will stand.
    for (const dir of dirs) {
      const face=offset(p,dir),patch=await entrance(read,p,face)
      if (!patch || r.cut && same(r.cut.to,face)) continue
      r.cut={from:p,to:face,patch};save()
      return '选定可用随身石料封严的岩壁入口'
    }
    if(await approachWall(a,p,dirs,read)) return '绕过拐角和台阶靠近已核实的侧墙'
  }
  if (r.inside && r.purpose==='netherSupplies') {
    for (const dir of dirs) {
      const dest=above(offset(p,dir),1)
      const [floor,feet,head]=await Promise.all([-1,0,1].map(h=>read(above(dest,h))))
      if (!solid(floor) || !rock(feet) || !(rock(head) || air.has(head.name))) continue
      if (await a.stair(dest[1],{toward:dest,exactLanding:true,exploreIfBlocked:false,avoidBacktrack:true})) {
        await a.refresh()
        if (same(a.here(),dest)) {r.last=dest;save()}
        return '已绕过竖井侧洞，沿岩壁上升一级'
      }
    }
  }
  const diagnostic=await Promise.all(sides.map(async d=>(await Promise.all([-1,0,1,2].map(h=>read(above(offset(p,d),h))))).map(b=>b.name).join('/')))
  diagnostic.push('竖井 '+(await Promise.all([2,3].map(h=>read(above(p,h))))).map(b=>b.name).join('/'))
  const signature=p.join(',')+' '+diagnostic.join(' ')
  if(r.lastObstruction!==signature){r.lastObstruction=signature;save();console.log('墙内返程受阻：四邻支撑、脚部、头部、顶板',signature)}
  return '等待核实可进的实心侧墙或上行掘进面'
}

module.exports={refugeStep,wallStep,wallEnvelope,wallEscapeStep,solid,rock}
