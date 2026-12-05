const {add,dist,recoverable} = require('./nmo-actions')
const {isDryWalkSpace,isSafeTravelFloor} = require('./nmo-return')
const {clearSight} = require('./nmo-defense')

const sides=[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]
const key=point=>point.join(',')
const center=point=>add(point,[.5,0,.5])
const hot=name=>!name || /^(?:lava|magma_block|fire|soul_fire)$/.test(name)
const bridgeMaterials=['cobblestone','cobbled_deepslate','netherrack','blackstone','basalt']
const localBridgeMaterials=['netherrack','blackstone','basalt']
const air=name=>/^(?:air|cave_air|void_air)$/.test(name)
const routes=new WeakMap()
const returnRamps=new WeakMap()
const inaccessibleFire=new WeakMap()
const structureBridgeBanks=new WeakMap()

function terrain(a, lavaBuffer=false) {
  const blocks=new Map(), stands=new Map()
  const block=point=>{
    const id=key(point)
    if (!blocks.has(id)) blocks.set(id,a.block(point).catch(error=>{
      if (error.code==='not_loaded') return {name:''}
      throw error
    }))
    return blocks.get(id)
  }
  function stand(pos) {
    const id=key(pos)
    if (!stands.has(id)) stands.set(id,(async()=>{
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>block(add(pos,[0,y,0]))))
      if (!isSafeTravelFloor(floor) || !isDryWalkSpace(feet) || !isDryWalkSpace(head) ||
          feet.name==='nether_portal' || head.name==='nether_portal') return false
      const beside=await Promise.all(sides.map(side=>block(add(pos,side))))
      if (!beside.every(neighbor=>!hot(neighbor.name))) return false
      if (!lavaBuffer) return true
      // A hit can push the player over one dry block and into lava.
      const openSides=sides.filter((_,index)=>isDryWalkSpace(beside[index]))
      const rim=await Promise.all(openSides.flatMap(direction=>{
        const edge=add(pos,direction)
        return [add(edge,[0,-1,0]),add(edge,direction),add(add(edge,direction),[0,-1,0])].map(block)
      }))
      return rim.every(neighbor=>neighbor.name && neighbor.name!=='lava')
    })())
    return stands.get(id)
  }
  return {block,stand}
}

async function exposedEdge(a,land,point,ghasts) {
  if (!ghasts.length) return false
  const rim=await Promise.all(sides.map(async side=>{
    const neighbor=add(point,side)
    const [body,floor]=await Promise.all([land.block(neighbor),land.block(add(neighbor,[0,-1,0]))])
    return isDryWalkSpace(body) && !isSafeTravelFloor(floor)
  }))
  return rim.some(Boolean) && await a.nearThreat(center(point),ghasts,42)
}

async function clearNearbyFire(a,from,target) {
  if (!a.find || a.status.health<17) return false
  const eye=add(a.status.pos,[0,1.62,0])
  const fires=(await a.find(['fire','soul_fire'],5,12))
    .filter(({pos})=>dist(eye,add(pos,[.5,.25,.5]))<=3.65 && dist(pos,target)<=dist(from,target)+1)
    .sort((x,y)=>dist(from,x.pos)-dist(from,y.pos))
  if (!fires.length) return false
  const {entities}=await a.call('get_entities',{types:['hostile','ghast'],radius:44})
  if (await a.nearThreat(a.status.pos,entities,6) ||
      await exposedEdge(a,terrain(a),from,entities.filter(foe=>foe.name==='ghast'))) return false
  const failures=inaccessibleFire.get(a) ?? new Map()
  inaccessibleFire.set(a,failures)
  for (const {pos} of fires) {
    const id=key(pos)
    if ((failures.get(id) ?? 0)>Date.now() || !await clearSight(a.call,eye,add(pos,[.5,.25,.5]))) continue
    try {
      await a.call('dig',{pos,collect:false,timeout:2100,stop_on:['hurt','death']})
      if (air((await a.block(pos)).name)) return true
    } catch (error) {
      if (error.code==='interrupted' || error.code==='movement_interrupted' || !recoverable.has(error.code)) throw error
    }
    failures.set(id,Date.now()+12000)
    break
  }
  return false
}

async function collectBridgeBlock(a,from,target,protectedPath) {
  if (!a.find || !a.tool('pickaxe') || a.status.health<16 || !a.status.on_ground) return false
  const eye=add(a.status.pos,[0,1.62,0])
  const dx=target[0]-from[0], dz=target[2]-from[2], progress=Math.hypot(dx,dz)
  const nearby=(await a.find(localBridgeMaterials,5,48)).filter(({pos})=>{
    const x=pos[0]-from[0], z=pos[2]-from[2], horizontal=Math.hypot(x,z)
    if (!horizontal || dist(eye,add(pos,[.5,.5,.5]))>3.55) return false
    if (pos[1]>=from[1]) return true
    return pos[1]===from[1]-1 && horizontal>=2 && x*dx+z*dz<=.6*horizontal*progress &&
      !protectedPath.some(foot=>foot[1]===pos[1]+1 && Math.abs(foot[0]-pos[0])+Math.abs(foot[2]-pos[2])<=1)
  })
  if (!nearby.length) return false
  const {entities}=await a.call('get_entities',{types:['hostile','ghast'],radius:44})
  const land=terrain(a)
  if (await a.nearThreat(a.status.pos,entities,7) ||
      await exposedEdge(a,land,from,entities.filter(foe=>foe.name==='ghast'))) return false
  nearby.sort((x,y)=>a.count(y.name)-a.count(x.name) || dist(x.pos,from)-dist(y.pos,from))
  for (const {pos} of nearby.slice(0,8)) {
    if (pos[1]<from[1] && !isSafeTravelFloor(await land.block(add(pos,[0,-1,0])))) continue
    const neighbors=await Promise.all([...sides,[0,1,0]].map(side=>land.block(add(pos,side))))
    if (neighbors.some(block=>hot(block.name)) || !await clearSight(a.call,eye,add(pos,[.5,.5,.5]))) continue
    try {
      await a.call('dig',{pos,collect:true,timeout:2300,stop_on:['hurt','death']})
      await a.refresh()
      return true
    } catch (error) {
      if (error.code==='interrupted' || error.code==='movement_interrupted' || !recoverable.has(error.code)) throw error
    }
  }
  return false
}

async function choosePath(a,from,target,history,minY,lavaBuffer) {
  const land=terrain(a,lavaBuffer)
  const nearby=(await a.call('get_entities',{types:['hostile','ghast'],radius:44})).entities
  const threats=await a.activeFoes(nearby)
  const ghasts=threats.filter(foe=>foe.name==='ghast')
  const remaining=dist(from,target)
  const start={point:from,cost:0,left:remaining,previous:null}
  const open=[start], costs=new Map([[key(from),0]])
  const deadline=Date.now()+1650
  let toward, detour
  for (let attempts=0;open.length && attempts<180 && Date.now()<deadline;attempts++) {
    open.sort((x,y)=>(x.cost+x.left*1.6)-(y.cost+y.left*1.6))
    const current=open.shift()
    if (current.cost>costs.get(key(current.point))) continue
    const progress=current.previous && Math.hypot(current.point[0]-from[0],current.point[2]-from[2])
    if (progress>=1 && !history.has(key(current.point))) {
      if (current.left<remaining-.3 && (!toward || current.left<toward.left)) toward=current
      if (!detour || current.left<detour.left) detour=current
    }
    if (toward && (toward.left<3 || remaining-toward.left>=8)) break
    if (current.cost>23) continue
    const adjacent=await Promise.all(sides.flatMap(side=>[0,1,-1].map(async rise=>{
      const point=add(add(current.point,side),[0,rise,0])
      const cost=current.cost+1+Math.abs(rise)*.55+(history.has(key(point))?1.35:0)
      if (cost>=(costs.get(key(point)) ?? Infinity) || point[1]<minY || Math.abs(point[1]-from[1])>8 ||
          Math.hypot(point[0]-from[0],point[2]-from[2])>16 || !await land.stand(point)) return null
      if (rise && !isDryWalkSpace(await land.block(add(rise>0?current.point:point,[0,2,0])))) return null
      if (threats.length && await a.nearThreat(center(point),threats,4.5)) return null
      if (await exposedEdge(a,land,point,ghasts)) return null
      return {point,cost,left:dist(point,target),previous:current}
    })))
    for (const next of adjacent.filter(Boolean)) {
      costs.set(key(next.point),next.cost)
      open.push(next)
    }
  }
  const path=[]
  for (let node=toward || detour;node?.previous;node=node.previous) path.unshift(node.point)
  return path
}

async function bridgeSteps(land,from,points) {
  const steps=[]
  let placed=0, previous=from
  for (const point of points) {
    const rise=point[1]>previous[1]
    const descend=point[1]<previous[1]
    const clearance=rise ? [add(previous,[0,2,0])] : descend ? [add(point,[0,2,0])] : []
    const [floor,feet,head,lower,...beside]=await Promise.all([
      ...[-1,0,1,-2].map(y=>land.block(add(point,[0,y,0]))),
      ...sides.map(side=>land.block(add(point,side))),
    ])
    if (!isDryWalkSpace(feet) || !isDryWalkSpace(head) || beside.some(block=>hot(block.name)) ||
        !(await Promise.all(clearance.map(land.block))).every(isDryWalkSpace) ||
        (!isSafeTravelFloor(floor) && !air(floor.name)) ||
        rise && air(floor.name) && !air(lower.name) && !isSafeTravelFloor(lower)) return null
    const support=[]
    if (air(floor.name)) {
      if (descend) {
        const brace=add(previous,[0,-2,0])
        const original=await land.block(brace)
        if (air(original.name)) support.push(brace)
        else if (!isSafeTravelFloor(original)) return null
      }
      if (rise && air(lower.name)) support.push(add(point,[0,-2,0]))
      support.push(add(point,[0,-1,0]))
    }
    placed+=support.length
    steps.push({point,support})
    previous=point
  }
  return {steps,placed}
}

async function alternateBridgeRamp(land,from,forward,span,rise,budget) {
  const low=Math.min(0,rise)-2, high=Math.max(0,rise)+6
  let current=new Map([[0,{point:from,cost:0,placed:0,steps:[]}]])
  for (let distance=1;distance<=span;distance++) {
    const next=new Map()
    const expected=distance*rise/span
    for (const [height,previous] of current) {
      for (const change of [0,1,-1]) {
        const offset=height+change
        if (offset<low || offset>high || Math.abs(rise-offset)>span-distance) continue
        const point=forward(distance,offset)
        const segment=await bridgeSteps(land,previous.point,[point])
        if (!segment || previous.placed+segment.placed>budget) continue
        const placed=previous.placed+segment.placed
        const cost=previous.cost+segment.placed+Math.abs(offset-expected)*.3
        if (cost>=(next.get(offset)?.cost ?? Infinity)) continue
        next.set(offset,{point,cost,placed,steps:[...previous.steps,...segment.steps]})
      }
    }
    if (!next.size) return null
    current=next
  }
  return current.get(rise) ?? null
}

async function planBridge(a,from,target,{extended=false,allowDetour=false,excluded=[],check}={}) {
  const reject=reason=>{check?.(reason);return null}
  const material=bridgeMaterials.find(name=>a.count(name)>=8)
  if (!material || a.status.health<17 || !a.has('shield')) return reject('材料、生命或盾牌不足')
  const {entities}=await a.call('get_entities',{types:['hostile','ghast'],radius:44})
  if (await a.nearThreat(a.status.pos,entities,13) ||
      await a.nearThreat(a.status.pos,entities.filter(foe=>foe.name==='ghast'),42)) return reject('起点有可攻击的敌对生物')
  const land=terrain(a), remaining=dist(from,target)
  if (!await land.stand(from)) return reject('起点脚位不满足安全条件')
  const directions=sides.filter(side=>allowDetour || dist(add(from,side),target)<remaining-.15)
    .sort((x,y)=>dist(add(from,x),target)-dist(add(from,y),target))
  const rays=directions.map(([dx,,dz])=>(distance,rise)=>add(from,[dx*distance,rise,dz*distance]))
  const dx=target[0]-from[0], dz=target[2]-from[2]
  if (extended && !allowDetour && Math.abs(dx)>3 && Math.abs(dz)>3) {
    const ratio=Math.abs(dx)/(Math.abs(dx)+Math.abs(dz))
    for (const split of new Set([ratio,.5,.25,.75])) rays.push((distance,rise)=>{
      const x=Math.round(distance*split)
      return add(from,[Math.sign(dx)*x,rise,Math.sign(dz)*(distance-x)])
    })
  }
  const available=a.count(material)
  const maxSpan=allowDetour ? 16 : extended && available>=32 ? Math.min(36,available-6) : 19
  const heights=extended ? [0,1,2,3,4,5,6,7,8,-1,-2,-3,-4,-5,-6,-7,-8] :
    [0,1,2,3,4,5,-1,-2,-3,-4,-5,-6]
  let checkedBanks=0
  for (let span=2;span<=maxSpan;span++) {
    for (const forward of rays) {
      const prior=forward(span-1,0), last=forward(span,0)
      const incoming=prior.map((value,index)=>value-last[index])
      const banks=(await Promise.all(heights.map(async rise=>{
        const point=forward(span,rise)
        const distance=dist(point,target)
        if ((allowDetour ? rise<2 || distance>remaining+16 : distance>remaining-1.5) ||
            excluded.some(bank=>dist(point,bank)<4) || !await land.stand(point)) return null
        if (!(await Promise.all(sides.filter(side=>side[0]!==incoming[0] || side[2]!==incoming[2]).map(side=>
          land.stand(add(point,side))))).some(Boolean)) return null
        return {point,rise}
      }))).filter(Boolean)
      for (const bank of banks) {
        if (Math.abs(bank.rise)>=span) continue
        checkedBanks++
        const points=Array.from({length:span},(_,index)=>index===span-1 ? bank.point :
          forward(index+1,Math.trunc((index+1)*bank.rise/span)))
        let ramp=await bridgeSteps(land,from,points)
        if (extended && (!ramp || ramp.placed+6>available))
          ramp=await alternateBridgeRamp(land,from,forward,span,bank.rise,available-6)
        if (ramp?.placed && ramp.placed+6<=available) return {material,steps:ramp.steps,bank:bank.point}
      }
    }
  }
  return reject(checkedBanks ? '候选落脚岸 '+checkedBanks+' 处，桥身净空或材料不足' : '未核实到可落脚的对岸')
}

async function advanceBridge(a,route,moveWithPreview) {
  const {material,steps}=route.bridge, next=steps[0]
  const stop=reason=>{
    route.bridge.log?.('暂停搭桥 '+next.point.join(',')+' '+reason)
    delete route.bridge
    return false
  }
  if (a.status.health<17 || dist(a.here(),next.point)>1.5 || !a.has('shield')) return stop('状态或脚位已变化')
  const {entities}=await a.call('get_entities',{types:['hostile','ghast'],radius:44})
  if (await a.nearThreat(a.status.pos,entities,13) ||
      await a.nearThreat(a.status.pos,entities.filter(foe=>foe.name==='ghast'),42)) return stop('附近有可攻击的敌对生物')
  for (const pos of next.support) {
    if (isSafeTravelFloor(await a.block(pos))) continue
    await a.call('place',{item:material,pos,stop_on:['hurt','death']})
    if ((await a.block(pos)).name!==material) return stop('桥块未核验')
  }
  if (!await terrain(a).stand(next.point)) return stop('桥面或相邻危险复核未通过')
  await moveWithPreview({pos:next.point,range:.4,timeout:2100,stop_on:['hurt','death']},[center(next.point)])
  await a.refresh()
  if (dist(a.status.pos,center(next.point))>.68 || a.status.on_fire || a.status.in_lava) {
    return stop('实际坐标未到达下一格')
  }
  steps.shift()
  if (!steps.length) {
    if (route.bridge.structure) {
      const previous=structureBridgeBanks.get(a) ?? []
      structureBridgeBanks.set(a,[...previous.slice(-10),route.bridge.departure,next.point])
    }
    delete route.bridge
    route.stalled=0
  }
  return true
}

async function climbNetherReturnRamp(a,landmark,moveWithPreview) {
  const route=returnRamps.get(a) ?? {}
  returnRamps.set(a,route)
  if (route.bridge) return advanceBridge(a,route,moveWithPreview)
  if (!landmark || !a.status.on_ground || a.status.on_fire || a.status.in_lava ||
      a.status.health<17 || !a.has('shield')) return false
  const material=[...bridgeMaterials].sort((x,y)=>a.count(y)-a.count(x))[0]
  const stock=a.count(material), from=a.here(), retry=key(from)+':'+stock+':'+key(landmark)
  if (stock<8 || route.retry===retry && Date.now()<route.retryAt) return false
  route.retry=retry
  route.retryAt=Date.now()+5000
  const {entities}=await a.call('get_entities',{types:['hostile','ghast'],radius:44})
  if (await a.nearThreat(a.status.pos,entities,13) ||
      await a.nearThreat(a.status.pos,entities.filter(foe=>foe.name==='ghast'),42)) return false
  const land=terrain(a)
  if (!await land.stand(from)) return false
  const candidates=[landmark,...sides.flatMap(side=>[1,2].flatMap(distance=>[-1,0,1].map(y=>
    add(landmark,[side[0]*distance,y,side[2]*distance]))))]
    .map(point=>({point,span:Math.abs(point[0]-from[0])+Math.abs(point[2]-from[2]),rise:point[1]-from[1]}))
    .filter(({span,rise})=>rise>=2 && span>=rise && span<=16 && span+rise-2<=stock)
    .sort((x,y)=>x.span+x.rise-y.span-y.rise)
  for (const {point,span,rise} of candidates) {
    if (!await land.stand(point)) continue
    for (const axes of [[0,2],[2,0]]) {
      const path=[], feet=from.slice()
      for (const axis of axes) {
        while (feet[axis]!==point[axis]) {
          feet[axis]+=Math.sign(point[axis]-feet[axis])
          feet[1]=from[1]+Math.floor((path.length+1)*rise/span)
          path.push(feet.slice())
        }
      }
      const ramp=await bridgeSteps(land,from,path)
      if (ramp?.placed && ramp.placed<=stock) {
        route.bridge={material,steps:ramp.steps}
        return advanceBridge(a,route,moveWithPreview)
      }
    }
  }
  return false
}

async function advanceNetherPath(a,target,moveWithPreview,{allowBridge=true,protectedPath=[],minY=-Infinity,
  openBlockedRoute=false,bridgeOnly=false,bridgeLog}={}) {
  if (a.status.on_fire || a.status.in_lava) return false
  const from=a.here(), id=key(target)+':'+allowBridge+':'+minY+':'+openBlockedRoute
  if (a.status.on_ground===false && (a.status.pos[1]-from[1]>.18 ||
      !isSafeTravelFloor(await a.block(add(from,[0,-1,0]))))) return false
  let route=routes.get(a)
  if (route?.id!==id) {
    route={id,history:new Set(),points:[],best:dist(from,target),stalled:0}
    routes.set(a,route)
  }
  if (route.bridge) return advanceBridge(a,route,moveWithPreview)
  if (bridgeOnly) {
    if (!a.count || !allowBridge || route.bridgeRetryAt>Date.now()) return false
    const forward=sides.filter(side=>dist(add(from,side),target)<dist(from,target)-.15)
    const footings=await Promise.all(forward.map(side=>a.block(add(add(from,side),[0,-1,0]))))
    if (!footings.some(footing=>air(footing.name))) return false
    route.bridgeRetryAt=Date.now()+8500
    const excluded=structureBridgeBanks.get(a) ?? []
    const checks=new Set()
    const check=reason=>checks.add(reason)
    route.bridge=await planBridge(a,from,target,{extended:openBlockedRoute,excluded,check}) ||
      await planBridge(a,from,target,{extended:openBlockedRoute,allowDetour:true,excluded,check})
    if (!route.bridge) {
      bridgeLog?.('桥线暂不可用 '+from.join(',')+' '+[...checks].join('，'))
      return false
    }
    route.bridge.structure=true
    route.bridge.departure=from
    route.bridge.log=bridgeLog
    bridgeLog?.('已核实桥线 '+from.join(',')+' → '+route.bridge.bank.join(','))
    route.points=[]
    return advanceBridge(a,route,moveWithPreview)
  }
  if (allowBridge && a.count && Date.now()>=(route.supplyRetryAt ?? 0)) {
    const stock=Math.max(...bridgeMaterials.map(name=>a.count(name)))
    route.stocking=stock<8 || route.stocking && stock<24
    if (route.stocking) {
      if (await collectBridgeBlock(a,from,target,[...protectedPath,...route.points])) {route.points=[];return true}
      route.supplyRetryAt=Date.now()+4500
    }
  }
  if (route.stalled>=5 && allowBridge && a.count) {
    route.stalled=0
    if (await clearNearbyFire(a,from,target)) {route.points=[];return true}
    route.bridge=await planBridge(a,from,target)
    if (route.bridge) {route.points=[];return advanceBridge(a,route,moveWithPreview)}
    if (openBlockedRoute) {route.points=[];return false}
  }
  if (route.points.length && dist(from,route.points[0])>1.5) route.points=[]
  if (!route.points.length) route.points=await choosePath(a,from,target,route.history,minY,openBlockedRoute)
  const first=route.points[0]
  if (!first) {
    if (await clearNearbyFire(a,from,target)) return true
    if (!allowBridge || !a.count) return false
    route.bridge=await planBridge(a,from,target)
    return route.bridge ? advanceBridge(a,route,moveWithPreview) : false
  }
  if (route.points.length<=2 && dist(from,target)>16 &&
      dist(route.points.at(-1),target)>dist(from,target)-2.5 && await clearNearbyFire(a,from,target)) {
    route.points=[]
    return true
  }
  const delta=first.map((value,i)=>value-from[i])
  let length=1
  if (!delta[1]) {
    while (length<Math.min(4,route.points.length) &&
           dist(route.points[length],add(from,delta.map(v=>v*(length+1))))===0) length++
  }
  const segment=route.points.slice(0,length), goal=segment.at(-1)
  const fresh=terrain(a,openBlockedRoute)
  const {entities:flying}=await a.call('get_entities',{types:['ghast'],radius:44})
  const stable=await Promise.all(segment.map(async point=>await fresh.stand(point) &&
    !await exposedEdge(a,fresh,point,flying)))
  if (!stable.every(Boolean)) {route.points=[];return false}
  const request={pos:goal,range:.55,timeout:1450+length*240,stop_on:['hurt','death']}
  try {await moveWithPreview(request,route.points.map(center))}
  catch (error) {
    if (error.code==='interrupted' || error.code==='movement_interrupted') throw error
    if (!recoverable.has(error.code)) throw error
  }
  await a.refresh()
  if (a.status.on_fire || a.status.in_lava || a.status.alive===false || a.status.dimension!=='the_nether') return false
  if (dist(a.status.pos,center(goal))>.78 && dist(a.status.pos,center(first))<=1.65) {
    const [dx,,dz]=center(first).map((value,i)=>value-a.status.pos[i])
    const jump=first[1]-a.status.pos[1]>.45
    await a.call('control',{yaw:Math.atan2(-dx,-dz),pitch:0,forward:true,jump,
      ms:Math.min(390,Math.max(jump?290:115,Math.round(Math.hypot(dx,dz)*240))),stop_on:['hurt','death']})
    await a.refresh()
  }
  const actual=route.points.findIndex(point=>dist(a.status.pos,center(point))<=.72)
  route.history.add(key(from))
  if (route.history.size>38) route.history.delete(route.history.values().next().value)
  if (actual>=0) {
    route.points.splice(0,actual+1)
    const left=dist(a.here(),target)
    if (left<route.best-.85) {route.best=left;route.stalled=0}
    else route.stalled++
    return true
  }
  route.points=[]
  return false
}

module.exports={advanceNetherPath,climbNetherReturnRamp}
