const AIR = new Set(['air', 'cave_air', 'void_air'])
const { blocksByName } = require('minecraft-data')('1.21.11')
const water = (b) => b.name === 'water'
const aquaticPlants = new Set(['seagrass','tall_seagrass','kelp','kelp_plant'])
const waterSurface = cell => water(cell) && Number(cell.properties?.level)===0 || aquaticPlants.has(cell.name)
const hazard = (b) => /lava|magma|campfire|bubble_column|cactus|powder_snow/.test(b.name)
const solid = (b) =>
  /^(?:stone|deepslate|grass_block|dirt|sand|gravel|clay|bedrock|sea_lantern|cobblestone|.*_planks)$/.test(
    b.name,
  )
async function swimToward(call, target, range, initial, safe) {
  const block = (pos) => call('get_block', { pos })
  const passableWater = cell => water(cell) || Boolean(safe) && aquaticPlants.has(cell.name)
  const end = target.map((v, i) => (i !== 1 && Number.isInteger(v) ? v + 0.5 : v))
  let s = initial,
    entered = s.in_water,
    stalled = 0
  const yaw = (dx, dz) => Math.atan2(-dx, -dz)
  const until = Date.now() + 20000
  let startDry = 0
  while (Date.now() < until && s.alive && s.ready && s.dimension === initial.dimension) {
    if (s.in_lava || s.on_fire || s.health < initial.health || s.nearest_hostile?.dist < 6 || safe && !safe(s)) return false
    const [x, y, z] = s.pos,
      dx = end[0] - x,
      dz = end[2] - z,
      remaining = Math.hypot(dx, dz)
    if (!s.in_water && entered && s.on_ground) return true
    if (!s.in_water && !entered && ++startDry > 8) return false
    if (remaining < Math.max(0.2, range) && !s.in_water) return true
    if (remaining < 0.15 && !s.submerged) return false
    const ahead = (step, h) => [
      Math.floor(x + (dx / Math.max(0.1, remaining)) * step),
      Math.floor(y) + h,
      Math.floor(z + (dz / Math.max(0.1, remaining)) * step),
    ]
    const [feet, head, above, floor, further, under, below] = await Promise.all(
      [
        ahead(0.85, 0),
        ahead(0.85, 1),
        ahead(0.85, 2),
        ahead(0.85, -1),
        ahead(2, -1),
        ahead(2, 0),
        ahead(2, -2),
      ].map(block),
    )
    if ([feet, head, above, floor, further, under, below].some(hazard)) return false
    if (!s.in_water && !entered && ![feet, head, floor, further, under, below].some(passableWater)) return false
    if (!AIR.has(head.name) && !passableWater(head)) return false
    if (!AIR.has(feet.name) && !passableWater(feet) && !(solid(feet) && AIR.has(above.name))) return false
    // A dry approach requires either water or a known support immediately under the next step.
    if (!s.in_water && !entered && !(passableWater(feet) || passableWater(floor) || solid(floor))) return false
    if (s.submerged && (s.oxygen ?? 20) < 12) {
      if (!(passableWater(head) || AIR.has(head.name))) return false
      await call('control', { jump: true, ms: 220 })
    } else {
      await call('control', {
        forward: true,
        jump: s.in_water,
        sprint: s.food > 6,
        yaw: yaw(dx, dz),
        ms: 270,
      })
    }
    const next = await call('status')
    if (Math.hypot(...s.pos.map((v, i) => v - next.pos[i])) < 0.08) stalled++
    else stalled = 0
    if (stalled >= 4) return false
    s = next
    entered ||= s.in_water
  }
  return false
}
const waterHeadings = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]
const dry = block => !hazard(block) && !water(block) &&
  String(block.properties?.waterlogged) !== 'true' && !/kelp|seagrass|cobweb/.test(block.name)
const open = block => dry(block) && blocksByName[block.name]?.boundingBox === 'empty'

async function crossingBank(status, target, read) {
  const [sx,sy,sz]=status.pos
  const origin=Math.floor(sy)
  const distance=(x,z)=>Math.hypot(target[0]+.5-x,target[2]+.5-z)
  const angle=Math.atan2(target[2]+.5-sz,target[0]+.5-sx)
  // A straight, open surface lane lets the same heading work for both swimming and climbing out.
  for (const offset of [0,-30,30,-60,60,-80,80]) {
    const dx=Math.cos(angle+offset*Math.PI/180), dz=Math.sin(angle+offset*Math.PI/180)
    let surfaceY, previous, wet=false
    for (let stride=status.in_water ? 0 : .7;stride<=16;stride+=.5) {
      const x=Math.floor(sx+dx*stride),z=Math.floor(sz+dz*stride),key=x+','+z
      if (key===previous) continue
      previous=key
      if (surfaceY===undefined) {
        const levels=[origin+1,origin,origin-1,origin-2]
        const start=await Promise.all(levels.map(y=>read([x,y,z])))
        const i=start.findIndex(waterSurface)
        if (i<0) {
          if (!status.in_water && stride<1.8) continue
          break
        }
        surfaceY=levels[i]
      }
      const [floor,surface,feet,head]=await Promise.all([-1,0,1,2].map(dy=>read([x,surfaceY+dy,z])))
      if (waterSurface(surface) && !hazard(floor) && open(feet) && open(head)) {
        wet=true
        continue
      }
      if (!wet || stride<.7 || distance(x+.5,z+.5)>distance(sx,sz)-.7) break
      if (solid(surface) && dry(surface) && AIR.has(feet.name) && AIR.has(head.name)) return [x,surfaceY+1,z]
      break
    }
  }
}

async function verifiedShore(status, block) {
  if (!status.on_ground || status.in_water || status.in_lava) return false
  const feet=status.pos.map(Math.floor)
  const [body,floor]=await Promise.all([block(feet),block([feet[0],feet[1]-1,feet[2]])])
  return open(body) && dry(floor) && blocksByName[floor.name]?.boundingBox==='block'
}

async function findBreathingLane(at, origin, swimmable, canStart) {
  const [x,y,z] = origin
  const seen = new Set([`${x},${z}`])
  let frontier = [{x,z}]
  for (let depth=1;depth<=4 && frontier.length;depth++) {
    const next = []
    for (const cell of frontier) for (const [dx,dz] of waterHeadings.slice(0,4)) {
      const nx=cell.x+dx, nz=cell.z+dz
      const key=`${nx},${nz}`
      if (seen.has(key) || !cell.first && !canStart(dx,dz)) continue
      seen.add(key)
      next.push({x:nx,z:nz,first:cell.first ?? {x:nx+.5,z:nz+.5}})
    }
    const lanes = await Promise.all(next.map(async cell=>{
      const [feet,head,above,higher] = await Promise.all([0,1,2,3].map(dy=>at(cell.x,y+dy,cell.z)))
      if (!swimmable(feet) || !swimmable(head)) return null
      const breath = AIR.has(above.name) || swimmable(above) && AIR.has(higher.name)
      return {...cell,breath}
    }))
    const exit=lanes.find(cell=>cell?.breath)
    if (exit) return exit.first
    frontier=lanes.filter(Boolean)
  }
}

function createWaterEscape(call, {stepMaterial=()=>undefined,log=()=>{}}={}) {
  const blocked = new Map()
  const stalled = new Map()
  const visits = new Map()
  let pulses=0
  let shoreAttempt
  let lastColumn, backtrack, nextStepAttempt=0
  return async function escape(s, foes) {
    const origin = s.pos.map(Math.floor)
    const cells = new Map()
    const at = (x,y,z) => {
      const key = [x,y,z].join(',')
      if (!cells.has(key)) cells.set(key,call('get_block',{pos:[x,y,z]}).catch(error=>{
        if (error.code !== 'not_loaded') throw error
        return {name:'magma_block'}
      }))
      return cells.get(key)
    }
    const now = Date.now()
    for (const [key,until] of blocked) if (until <= now) blocked.delete(key)
    for (const [key,until] of stalled) if (until <= now) stalled.delete(key)
    for (const [key,at] of visits) if (now-at>=12000) visits.delete(key)
    const columnKey = (x,z) => [s.dimension,x,z].join(',')
    const currentColumn=columnKey(origin[0],origin[2])
    if (lastColumn && lastColumn.dimension===s.dimension && lastColumn.key!==currentColumn)
      backtrack={key:lastColumn.key,until:now+5000}
    lastColumn={key:currentColumn,dimension:s.dimension}
    visits.set(currentColumn,now)
    const headingKey = (dx,dz) => [s.dimension,origin[0],origin[2],dx,dz].join(',')
    const reversesLastStep=(dx,dz)=>!foes.length && backtrack?.until>now &&
      columnKey(origin[0]+dx,origin[2]+dz)===backtrack.key
    const swimmable = block => !hazard(block) && blocksByName[block.name]?.boundingBox==='empty'
    if (s.submerged && (s.oxygen ?? 20)<12) {
      const overhead = await Promise.all([1,2,3].map(y=>at(origin[0],origin[1]+y,origin[2])))
      const rise = overhead.every(swimmable) || swimmable(overhead[0]) && AIR.has(overhead[1].name)
      const lane = rise ? null : await findBreathingLane(at,origin,swimmable,
        (dx,dz)=>!blocked.has(headingKey(dx,dz)))
      if (rise || lane) {
        if (s.blocking || s.sneaking) await call('posture',{shield:false,jump:false,sneak:false})
        const motion = rise ? {jump:true,ms:650} : {jump:false,forward:true,sprint:s.food>6,
          yaw:yawToward(s.pos,lane),pitch:0,ms:550}
        await call('control',{...motion,stop_on:['death']})
        if (lane) {
          const actual=await call('status')
          const key=headingKey(Math.floor(lane.x)-origin[0],Math.floor(lane.z)-origin[2])
          if (actual.submerged && Math.hypot(actual.pos[0]-s.pos[0],actual.pos[2]-s.pos[2])<.18) {
            if (stalled.has(key)) {
              stalled.delete(key)
              blocked.set(key,Date.now()+5000)
            } else stalled.set(key,Date.now()+4000)
          } else stalled.delete(key)
          if (await verifiedShore(actual,pos=>call('get_block',{pos}))) return true
        }
        return false
      }
    }
    const closest = (x,z) => foes.length ? Math.min(...foes.map(foe=>Math.hypot(x-foe.pos[0],z-foe.pos[2]))) : 0
    const initialDanger = closest(s.pos[0],s.pos[2])
    const nearest = async (heading, steps) => {
      const [dx,dz] = heading
      const x = origin[0] + dx*steps, z = origin[2] + dz*steps
      const key = headingKey(dx,dz)
      if (blocked.has(key) || reversesLastStep(dx,dz) || closest(x+.5,z+.5)<Math.min(3,initialDanger-.4)) return null
      const blocks = await Promise.all([-1,0,1,2,3,4].map(y=>at(x,origin[1]+y,z)))
      for (const i of [2,3,1,4]) {
        const floor=blocks[i-1]
        if (!dry(floor) || blocksByName[floor.name]?.boundingBox !== 'block' || !open(blocks[i]) || !open(blocks[i+1])) continue
        const lane = await Promise.all(Array.from({length:Math.max(1,steps-1)},(_,i)=>
          at(origin[0]+dx*(i+1),origin[1]+2,origin[2]+dz*(i+1))))
        if (lane.some(block=>hazard(block) || steps>1 && !swimmable(block))) continue
        return {x:x+.5,z:z+.5,key,score:closest(x+.5,z+.5)-initialDanger-steps*.9}
      }
      return null
    }
    let shore
    if (pulses>=4) {
      const surfaceLevels=await Promise.all([-2,-1,0,1,2].map(y=>at(origin[0],origin[1]+y,origin[2])))
      const surfaceIndex=surfaceLevels.findLastIndex(water)
      if (surfaceIndex>=0) {
        const wetY=origin[1]+surfaceIndex-2
        const seen=new Set([columnKey(origin[0],origin[2])])
        let frontier=[{x:origin[0],z:origin[2]}]
        let best
        const stepCandidates=[]
        const material=pulses>=8 && now>=nextStepAttempt && !s.submerged &&
          !foes.some(foe=>Math.hypot(...foe.pos.map((value,i)=>value-s.pos[i]))<8) && stepMaterial()
        for (let depth=1;depth<=9 && frontier.length;depth++) {
          const adjacent=[]
          for (const point of frontier) for (const [dx,dz] of waterHeadings.slice(0,4)) {
            if (!point.first && reversesLastStep(dx,dz)) continue
            const x=point.x+dx,z=point.z+dz,key=columnKey(x,z)
            const first=point.first ?? {x:x+.5,z:z+.5,key:headingKey(dx,dz)}
            const blockedHeading=blocked.has(first.key)
            if (seen.has(key) || blockedHeading && (!material || depth!==1)) continue
            seen.add(key)
            adjacent.push({x,z,key,first,blockedHeading})
          }
          const layers=await Promise.all(adjacent.map(async point=>{
            const [floor,feet,head]=await Promise.all([0,1,2].map(y=>at(point.x,wetY+y,point.z)))
            if (open(feet) && open(head) && dry(floor) && blocksByName[floor.name]?.boundingBox==='block')
              return {...point,dry:true}
            return water(floor) && swimmable(feet) && swimmable(head)?
              {...point,step:material && open(feet) && open(head) && depth<=4}:null
          }))
          const bank=layers.find(point=>point?.dry && !point.blockedHeading &&
            closest(point.x+.5,point.z+.5)>=Math.min(3,initialDanger-.4))
          if (bank) {shore=bank.first;break}
          for (const point of layers) if (point?.step) stepCandidates.push(point)
          frontier=layers.filter(point=>point && !point.dry && !point.blockedHeading)
          for (const point of frontier) {
            const score=depth-(visits.has(point.key)?3:0)
            if (!best || score>best.score) best={first:point.first,score}
          }
        }
        if (!shore && stepCandidates.length) {
          for (const step of stepCandidates) {
            const pos=[step.x,wetY,step.z]
            if (Math.hypot(step.x+.5-s.pos[0],wetY+.5-s.pos[1],step.z+.5-s.pos[2])>3.5) continue
            const shores=await Promise.all(waterHeadings.slice(0,4).map(async ([dx,dz])=>{
              const bank=await Promise.all([0,1,2,3].map(y=>at(step.x+dx,wetY+y,step.z+dz)))
              return bank.slice(0,2).every(block=>dry(block)&&blocksByName[block.name]?.boundingBox==='block') &&
                bank.slice(2).every(open)
            }))
            if (!shores.some(Boolean)) continue
            nextStepAttempt=Date.now()+5000
            try {
              await call('place',{item:material,pos,stop_on:['hurt','death']})
              if ((await call('get_block',{pos})).name===material) {
                shore=step.first
                blocked.delete(shore.key)
                log('水岸高两格，已垫上岸台阶 '+pos.join(','))
              }
            } catch (error) {
              if (!['no_support','place_failed','protected_region','blocked_by_self','occupied','path_not_found',
                'timeout','stalled','movement_interrupted','interrupted'].includes(error.code)) throw error
            }
            break
          }
        }
        shore ??= best?.first
      }
    }
    for (const steps of shore?[]:[1,2,3,5,8]) {
      const candidates = (await Promise.all(waterHeadings.map(heading=>nearest(heading,steps)))).filter(Boolean)
        .sort((a,b)=>b.score-a.score)
      if (candidates.length) { shore = candidates[0]; break }
    }
    if (!shore) {
      const channels=[]
      for (const [dx,dz] of waterHeadings) {
        const x=origin[0]+dx,z=origin[2]+dz
        const key=headingKey(dx,dz)
        const [feet,head] = await Promise.all([at(x,origin[1]+1,z),at(x,origin[1]+2,z)])
        if (blocked.has(key) || reversesLastStep(dx,dz) || ![feet,head].every(swimmable)) continue
        const lane=await Promise.all([2,3].map(step=>at(origin[0]+dx*step,origin[1]+2,origin[2]+dz*step)))
        const score=closest(x+.5,z+.5)+lane.filter(swimmable).length-(visits.has(columnKey(x,z))?3:0)
        channels.push({x:x+.5,z:z+.5,key,score})
      }
      shore=channels.sort((a,b)=>b.score-a.score)[0]
    }
    if (s.blocking || s.sneaking) await call('posture',{shield:false,jump:true,sneak:false})
    const shoreDistance = shore ? Math.hypot(s.pos[0]-shore.x,s.pos[2]-shore.z) : 0
    const motion = {jump:true,ms:shore ? Math.min(650,390+Math.round(70*shoreDistance)) : 260,stop_on:['death']}
    if (shore) Object.assign(motion,{forward:true,sprint:s.food>6 && shoreDistance>1.6,yaw:yawToward(s.pos,shore),pitch:0})
    await call('control',motion)
    const actual=await call('status')
    if (!actual.in_water && actual.jumping) await call('posture',{jump:false})
    const landed=await verifiedShore(actual,pos=>call('get_block',{pos}))
    pulses=landed?0:pulses+1
    if (landed) lastColumn=backtrack=undefined
    const shoreProgress = shore ? shoreDistance-Math.hypot(actual.pos[0]-shore.x,actual.pos[2]-shore.z) : 0
    if (!shore || landed) shoreAttempt=undefined
    else if (shoreAttempt?.key!==shore.key || shoreAttempt.distance-shoreDistance>=.45)
      shoreAttempt={key:shore.key,distance:shoreDistance,pulses:1}
    else shoreAttempt.pulses++
    if (shoreAttempt?.pulses>=3) {
      stalled.delete(shore.key)
      blocked.set(shore.key,Date.now()+5000)
      shoreAttempt=undefined
    } else if (shore && !landed && shoreProgress<.18) {
      if (stalled.has(shore.key)) {
        stalled.delete(shore.key)
        blocked.set(shore.key,Date.now()+5000)
      } else stalled.set(shore.key,Date.now()+4000)
    } else if (shore) stalled.delete(shore.key)
    return landed
  }
}

const yawToward = (pos, target) => Math.atan2(pos[0]-target.x,pos[2]-target.z)
module.exports = { swimToward, createWaterEscape, verifiedShore, crossingBank }
