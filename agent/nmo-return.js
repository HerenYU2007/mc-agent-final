const fs = require('node:fs')
const { AIR, recoverable, add, dist, refugeExitOpen } = require('./nmo-actions')
const { clearSight } = require('./nmo-defense')
const { blocksByName, blockCollisionShapes } = require('minecraft-data')('1.21.11')

const directions = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]
const danger = /water|lava|magma|fire|cactus|powder_snow|gravel|sand$/
const travelHazard = /water|lava|bubble_column|magma|fire|cactus|powder_snow|cobweb|berry_bush|wither_rose|pointed_dripstone|seagrass|kelp/
const dryTravelBlock = ({name,properties}) => !travelHazard.test(name) && ![true,'true'].includes(properties?.waterlogged)
const isDryWalkSpace = block => dryTravelBlock(block) && blocksByName[block.name]?.boundingBox==='empty'
const isSafeTravelFloor = block => dryTravelBlock(block) && blocksByName[block.name]?.boundingBox==='block'
const excavatable = /^(?:dirt|grass_block|podzol|rooted_dirt|clay|stone|deepslate|andesite|diorite|granite|tuff|calcite|sandstone|red_sandstone|netherrack|basalt|blackstone|soul_soil|.*_leaves)$/
const netherGrowth = /^(?:nether_wart_block|warped_wart_block|crimson_stem|warped_stem|shroomlight)$/

async function hasSurfaceStep(a,origin) {
  const hasHeadroom = isDryWalkSpace(await a.block(add(origin,[0,2,0])))
  const heights = hasHeadroom ? [0,1,-1] : [0,-1]
  const columns = await Promise.all(directions.map(dir=>Promise.all([-2,-1,0,1,2].map(y=>
    a.block(add(add(origin,dir),[0,y,0]))))))
  for (const [index,column] of columns.entries()) {
    for (const y of heights) {
      if (!isSafeTravelFloor(column[y+1]) || !isDryWalkSpace(column[y+2]) || !isDryWalkSpace(column[y+3])) continue
      const step=add(add(origin,directions[index]),[0,y,0])
      if (await refugeExitOpen(step,a.block,{allowCanopy:true})) return true
    }
  }
  return false
}

async function buildReturnStep(a, origin, toward, {materials=['cobblestone','cobbled_deepslate','dirt'],
  scaffold=false,clearRoof=false,allowSideSediment=false,exactLanding=false}={}) {
  if (!materials.some(name=>a.count(name))) return false
  const reads = new Map()
  const read = pos => {
    const key = pos.join(',')
    if (!reads.has(key)) reads.set(key,a.block(pos))
    return reads.get(key)
  }
  const underfoot = await read(add(origin,[0,-1,0]))
  if (AIR.has(underfoot.name) || danger.test(underfoot.name)) return false
  if (toward && !isDryWalkSpace(await read(add(origin,[0,2,0])))) return false
  const nearbyHostile=clearRoof && a.status.nearest_hostile?.dist<=10
  const exposedToHostile=async pos=>{
    if (!nearbyHostile) return false
    if (!a.nearThreat) return true
    const {entities}=await a.call('get_entities',{types:['hostile'],radius:14})
    return a.nearThreat(pos,entities,12)
  }
  if (nearbyHostile && await exposedToHostile(a.status.pos ?? add(origin,[.5,0,.5]))) return false
  const ordered = toward ? [...directions].sort((left,right)=>dist(add(origin,left),toward)-dist(add(origin,right),toward)) : directions
  for (const dir of ordered) {
    const step = add(origin,dir)
    if (exactLanding && dist(add(step,[0,1,0]),toward)!==0) continue
    const base = add(step,[0,-1,0])
    const [floor,feet,head,lower,...neighbors] = await Promise.all([
      read(step),read(add(step,[0,1,0])),read(add(step,[0,2,0])),read(base),
      ...directions.map(offset=>read(add(step,offset))),
    ])
    const stableSide = exactLanding && neighbors.some(block=>isSafeTravelFloor(block) && !danger.test(block.name))
    const looseSide = block => /^(?:sand|red_sand|gravel)$/.test(block.name)
    if (!AIR.has(floor.name) || !isDryWalkSpace(feet) || danger.test(lower.name) ||
        neighbors.some(block=>danger.test(block.name) && !(stableSide && looseSide(block)))) continue
    const ceiling = [add(origin,[0,2,0]),add(step,[0,2,0])]
    let roofCuts = []
    if (clearRoof) {
      if (!a.status.on_ground || a.status.in_water || a.status.in_lava || a.status.on_fire ||
          !a.tool('pickaxe')) continue
      if (!isSafeTravelFloor(lower) &&
          !(AIR.has(lower.name) && isSafeTravelFloor(await read(add(base,[0,-1,0]))))) continue
      const roof = await Promise.all([read(ceiling[0]),head])
      if (roof.some(block=>!isDryWalkSpace(block) &&
          (!excavatable.test(block.name) || !block.diggable || !dryTravelBlock(block)))) continue
      roofCuts = ceiling.filter((_,index)=>!isDryWalkSpace(roof[index]))
      const around = await Promise.all(roofCuts.flatMap(pos=>[...directions,[0,1,0]].map(async dir=>({
        above:dir[1]===1,block:await read(add(pos,dir)),
      }))))
      if (around.some(({above,block})=>!dryTravelBlock(block) || danger.test(block.name) &&
          !(allowSideSediment && !above && /^(?:sand|red_sand|gravel)$/.test(block.name)))) continue
    } else if (!isDryWalkSpace(head)) continue
    if (toward && !scaffold) {
      if (blocksByName[lower.name]?.boundingBox!=='block' || !dryTravelBlock(lower) ||
          dist(step,toward)>dist(origin,toward)+0.6) continue
      const exits = await Promise.all(directions.map(async offset=>{
        const bank = add(step,offset)
        if (dist(bank,origin)===0) return false
        const [base,lip,space,clearance] = await Promise.all([0,1,2,3].map(y=>read(add(bank,[0,y,0]))))
        return [base,lip,space,clearance].every(dryTravelBlock) &&
          [base,lip].some(block=>blocksByName[block.name]?.boundingBox==='block' && !danger.test(block.name)) &&
          isDryWalkSpace(space) && isDryWalkSpace(clearance)
      }))
      if (!exits.some(Boolean)) continue
    }
    const needsFoundation=AIR.has(lower.name) && !stableSide
    const needed=needsFoundation?2:1
    const building=materials.find(name=>a.count(name)>=needed)
    if (!building) continue
    reads.clear()
    try {
      for (const pos of roofCuts) {
        const report = nearbyHostile && a.guardedDig ? await a.guardedDig(pos,false) :
          await a.call('dig',{pos,collect:false,stop_on:['hurt','death']})
        if (report.interrupted_by) throw Object.assign(Error('开挖返程台阶净空时中断'),{code:'movement_interrupted'})
        if (!isDryWalkSpace(await a.block(pos))) return false
      }
      if (await exposedToHostile(add(step,[.5,1,.5]))) return false
      if (needsFoundation) await a.placeAt(building,base)
      await a.placeAt(building,step)
      await a.move(add(step,[0,1,0]),0)
      await a.refresh()
      if (a.here()[1]>origin[1]) return true
    } catch(error) {
      if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
    }
  }
  return false
}

function readTrail(file, {before=Infinity, endStage, includeDryControl=false}={}) {
  const points=[]
  let dimension='overworld'
  let stageEnd
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue
    let entry
    try { entry=JSON.parse(line) } catch { continue }
    if (before!==Infinity && Date.parse(entry.time)>before) break
    if (endStage && entry.kind==='bot' && entry.message===endStage) stageEnd=points.length
    if (entry.kind==='status' || entry.kind==='damage') dimension=entry.dimension ?? dimension
    if (dimension!=='overworld') continue
    const dryControl = includeDryControl && entry.endpoint==='control' &&
      entry.result?.on_ground === true && entry.result?.in_water === false
    const pos=entry.kind==='status'||entry.kind==='damage'?entry.pos:
      entry.kind==='action'&&(entry.endpoint==='move_to'||dryControl)?entry.result?.pos:null
    if (!Array.isArray(pos) || pos.length!==3 || !pos.every(Number.isFinite)) continue
    const cell=pos.map(Math.floor)
    if (points.length && dist(cell,points.at(-1))===0) continue
    points.push(cell)
  }
  return stageEnd===undefined ? points : points.slice(0,stageEnd)
}

function readObsidianTrail(file, surfaceY) {
  let ore
  let minedObsidian = false
  let points=[]
  let dimension='overworld'
  for (const line of fs.readFileSync(file,'utf8').split(/\r?\n/)) {
    if (!line) continue
    let entry
    try { entry=JSON.parse(line) } catch { continue }
    if (entry.kind==='status' || entry.kind==='damage') dimension=entry.dimension ?? dimension
    if (dimension!=='overworld') continue
    if (entry.kind==='action' && entry.endpoint==='dig' && entry.result?.dug==='obsidian') {
      ore=entry.body?.pos
      minedObsidian=true
      points=[]
      continue
    }
    if (!minedObsidian && entry.kind==='bot') {
      const source=entry.message?.match(/^已从干燥岸边装好岩浆桶 (-?\d+),(-?\d+),(-?\d+)$/)
      if (source) {
        ore=source.slice(1).map(Number)
        points=[]
        continue
      }
    }
    if (!ore) continue
    const pos = entry.kind==='status' || entry.kind==='damage' ||
      entry.kind==='api_error' && entry.endpoint==='move_to' ? entry.pos :
      entry.kind==='action' && entry.endpoint==='move_to' ? entry.result?.pos : null
    if (!Array.isArray(pos) || pos.length!==3 || !pos.every(Number.isFinite)) continue
    const cell=pos.map(Math.floor)
    if (!points.length || dist(cell,points.at(-1))!==0) points.push(cell)
  }
  const surface=points.findIndex(p=>p[1]>=surfaceY-5)
  if (surface<=0) return []
  const mine=points.slice(0,surface).findLastIndex(p=>p[1]>=ore[1] && dist(p,ore)<=6)
  return mine>=0 ? points.slice(mine,surface+1).reverse() : []
}

async function retraceWorkshopTrip(a, m, save, log, file, {allowDetours=false,minimumY=-Infinity}={}) {
  const origin = a.here()
  if (m.workshopFoodTrail?.version!==2) {
    const points = readTrail(file,{
      before:m.workshopFoodReturnAt ?? Infinity,
      endStage:m.workshopFoodReturnAt ? undefined : '当前阶段 已备足口粮，先返回基地继续施工',
    })
    const start = points.findLastIndex(point=>dist(point,m.anchor)<12 && point[1]>=m.anchor[1]-4)
    if (start<0 || points.length-start<2) return false
    const outward=[]
    for (const point of points.slice(start)) {
      const earlier=outward.findIndex(used=>dist(used,point)===0)
      if (earlier>=0) outward.splice(earlier+1)
      else outward.push(point)
    }
    m.workshopFoodTrail = {version:2,points:outward,cursor:null,blocked:{}}
    save()
  }
  const route = m.workshopFoodTrail
  const now = Date.now()
  route.best ??= {}
  const highEnough = point => point[1]>=minimumY
  const beforePoint = index => Math.max(0,route.points.findLastIndex((point,i)=>i<index && highEnough(point)))
  if (route.cursor!==null && (!route.points[route.cursor] || !highEnough(route.points[route.cursor])))
    route.cursor=null
  if (route.cursor===null) {
    const underfoot = route.points.findIndex(point=>highEnough(point) && dist(origin,point)<=2.3)
    if (underfoot>=0) route.cursor=beforePoint(underfoot)
  }
  const reconnecting = route.cursor===null
  const minimum = reconnecting ? 0 : Math.max(0,route.cursor-12)
  const maximum = reconnecting ? route.points.length-1 : route.cursor
  const toBase = dist(origin,m.anchor)
  const options = route.points.slice(minimum,maximum+1).map((point,i)=>({point,index:i+minimum,distance:dist(origin,point)}))
    .filter(({index,distance,point})=>highEnough(point) && distance<=26 && (route.blocked[index]??0)<=now &&
      (reconnecting || allowDetours || dist(point,m.anchor)<=toBase+2))
    .sort((x,y)=>reconnecting ? x.distance-y.distance :
      Number(x.distance>15)-Number(y.distance>15) ||
      Math.abs(x.point[1]-origin[1])-Math.abs(y.point[1]-origin[1]) || x.index-y.index)
  if (allowDetours && !reconnecting) {
    // A long recorded detour can end close to an earlier section of the same route.
    const shortcut = route.points.slice(0,minimum).map((point,index)=>({point,index,distance:dist(origin,point)}))
      .filter(({point,index,distance})=>highEnough(point) && distance>2.3 && distance<=18 &&
        Math.abs(point[1]-origin[1])<=2 &&
        dist(point,m.anchor)<=toBase+2 && (route.blocked[index]??0)<=now)
      .sort((x,y)=>x.index-y.index)[0]
    if (shortcut) options.unshift(shortcut)
  }
  let attempts=0
  for (const {point,index,distance} of options) {
    if (distance<=2.3) {
      route.cursor=beforePoint(index)
      save()
      continue
    }
    if (route.cursor!==null && index>route.cursor) continue
    try {
      const [floor,feet,head] = await Promise.all([-1,0,1].map(y=>a.block(add(point,[0,y,0]))))
      if (!isSafeTravelFloor(floor) || !isDryWalkSpace(feet) || !isDryWalkSpace(head)) continue
      attempts++
      const motion = await a.call('move_to',{pos:point,range:1.8,timeout:Math.min(4800,1200+Math.round(distance*190)),
        allow_partial:reconnecting,stop_on:['hurt','death']})
      if (motion.interrupted_by || motion.dimension_changed)
        throw Object.assign(Error('补给返程被中断'),{code:'movement_interrupted'})
    } catch(error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    }
    await a.refresh()
    const actual=a.here()
    const left=dist(actual,point)
    const best=route.best[index] ?? distance
    if (left<=2.3 || left<Math.min(best,distance)-1.5 &&
        (reconnecting || allowDetours || dist(actual,m.anchor)<toBase-0.5)) {
      if (left<=2.3) route.cursor=beforePoint(index)
      route.best[index]=left
      log('沿补给去程返回 '+actual.join(',')+'，剩余原路点 '+route.cursor)
      save()
      return true
    }
    route.blocked[index]=Date.now()+45000
    if (attempts>=3 || dist(actual,origin)>2) break
  }
  save()
  return false
}

async function climbWorkshopLedge(a, m, log) {
  const s = a.status
  if (!s.on_ground || s.in_water || s.in_lava || s.on_fire || s.nearest_hostile?.dist <= 8) return false
  const origin = a.here()
  const route = m.workshopFoodTrail
  const nearby = (route?.points || []).slice(0,route?.cursor == null ? undefined : route.cursor+1)
    .filter(point=>point[1]>origin[1]+1 && point[1]<=origin[1]+5 && dist(point,origin)<=15 &&
      dist(point,m.anchor)<dist(origin,m.anchor))
    .sort((left,right)=>dist(left,origin)-dist(right,origin))
  const toward = nearby[0] ?? [m.anchor[0],origin[1]+2,m.anchor[2]]
  if (!await buildReturnStep(a,origin,toward)) return false
  log('已用方块搭台阶并上升到 '+a.here().join(','))
  return true
}

async function leaveWorkshopEdge(a, target, log) {
  const s = a.status
  if (!s.on_ground || s.in_lava || s.on_fire || s.nearest_hostile?.dist <= 8) return false
  const origin = a.here()
  if (isSafeTravelFloor(await a.block(add(origin,[0,-1,0])))) return false
  const goals = directions.map(dir=>add(origin,dir)).sort((a,b)=>dist(a,target)-dist(b,target))
  for (const next of goals) {
    for (const dy of [0,1]) {
      const stand=add(next,[0,dy,0])
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>a.block(add(stand,[0,y,0]))))
      if (!isSafeTravelFloor(floor) || !isDryWalkSpace(feet) || !isDryWalkSpace(head)) continue
      if (dy && !isDryWalkSpace(await a.block(add(origin,[0,2,0])))) continue
      const yaw=Math.atan2(s.pos[0]-stand[0]-.5,s.pos[2]-stand[2]-.5)
      const motion=await a.call('control',{forward:true,jump:dy>0 || Boolean(s.in_water),yaw,pitch:0,
        ms:dy || s.in_water ? 365 : 205,stop_on:['hurt','death']})
      await a.refresh()
      if (motion.interrupted_by) throw Object.assign(Error('岸边横移被中断'),{code:'movement_interrupted'})
      const landed=a.here()
      if (dist(landed,stand)<1 && !a.status.in_water && isSafeTravelFloor(await a.block(add(landed,[0,-1,0])))) {
        log('已从水边挪到实地 '+landed.join(','))
        return true
      }
      if (dist(a.status.pos,s.pos)>.35) return true
    }
  }
  return false
}

async function safeRecoveryOpening(a, from, stand, cut, foes) {
  const to=add(stand,[.5,0,.5])
  const middle=to.map((n,i)=>(n+from[i])/2)
  const views=[from,middle,to]
  if (foes.some(foe=>views.some(p=>dist(p,foe.pos)<(foe.name==='creeper'?8:5)))) return false
  const removed=new Set(cut.map(p=>p.join(',')))
  const reads=new Map()
  const afterCut=(_, {pos})=>{
    const key=pos.join(',')
    if (removed.has(key)) return {name:'air'}
    if (!reads.has(key)) reads.set(key,a.block(pos).then(block=>{
      const shape=blockCollisionShapes.blocks[block.name]
      return shape===1 || Array.isArray(shape) && shape.length && shape.every(id=>id===1) ? block : {name:'air'}
    }))
    return reads.get(key)
  }
  for (const foe of foes) {
    const ranged=/^(skeleton|stray|bogged|pillager|witch|drowned|blaze|phantom)$/.test(foe.name)
    if (!views.some(p=>dist(p,foe.pos)<=(ranged?26:9))) continue
    for (const p of views) {
      const rays=[[1.1,.7],[1.55,1.45],[1.75,1.74]].map(([eye,aim])=>
        clearSight(afterCut,add(p,[0,eye,0]),add(foe.pos,[0,aim,0])))
      if ((await Promise.all(rays)).some(Boolean)) return false
    }
  }
  return true
}

async function cutReturnPassage(a, destination, log, message='返程绕行受阻，已掘通并走过 ',
  {netherClimb=false, allowSupportedGravel=false, lateralOnly=false, preferClimb=false, visited=[], handDig=false,
    coveredHandDig=false, bridgeFloor=false, exactStep, recoveryStep=false, netherEntranceFence=false, trialEntry=false}={}) {
  const s = a.status
  if (!s.on_ground || s.in_water || s.in_lava || s.on_fire) return false
  const unarmed = !a.tool('pickaxe')
  if (unarmed && !(s.dimension==='overworld' &&
      (recoveryStep || handDig && lateralOnly && s.health>=14 || coveredHandDig && s.health>=6))) return false
  const nearbyRadius=recoveryStep?28:unarmed?14:10
  const nearby = recoveryStep || s.nearest_hostile?.dist<=nearbyRadius
    ? (await a.call('get_entities',{types:['hostile'],radius:nearbyRadius})).entities
    : []
  const foes = a.activeFoes ? await a.activeFoes(nearby) : nearby
  const origin = a.here()
  if (exactStep && (Math.abs(exactStep[1]-origin[1])>1 ||
      Math.abs(exactStep[0]-origin[0])+Math.abs(exactStep[2]-origin[2])!==1)) return false
  const currentDistance = dist(origin,destination)
  const steps = directions.map(dir=>add(origin,netherClimb?[dir[0],1,dir[2]]:dir))
    .filter(p=>recoveryStep || allowSupportedGravel || lateralOnly || preferClimb || dist(p,destination)<currentDistance-0.15)
    .sort((left,right)=>dist(left,destination)-dist(right,destination))
  const candidates = exactStep ? [{step:exactStep,rise:exactStep[1]-origin[1]}] :
    (allowSupportedGravel || preferClimb) ? [1,0].flatMap(rise=>steps.map(step=>({step,rise}))) :
    steps.flatMap(step=>(lateralOnly?[0]:netherClimb?[1]:[0,1]).map(rise=>({step,rise})))
  for (const {step,rise} of candidates) {
      const stand = exactStep || (netherClimb?step:add(step,[0,rise,0]))
      if (recoveryStep && (rise && destination[1]<=origin[1] || dist(stand,destination)>currentDistance+.3)) continue
      if (coveredHandDig && dist(stand,destination)>=currentDistance-.15) continue
      if (visited.some(pos=>dist(pos,stand)===0)) continue
      const floorPos = add(stand,[0,-1,0])
      const floor = await a.block(floorPos)
      let footing
      if (bridgeFloor && !rise && AIR.has(floor.name)) {
        const edges=await Promise.all([...directions,[0,-1,0]].map(dir=>a.block(add(floorPos,dir))))
        const support=await a.block(add(origin,[0,-1,0]))
        if (isSafeTravelFloor(support) && !danger.test(support.name) &&
            edges.every(block=>dryTravelBlock(block) && !danger.test(block.name)))
          footing=['cobblestone','cobbled_deepslate','dirt'].find(item=>a.count(item)>0)
      }
      let supportedGravel = false
      if (allowSupportedGravel && !rise && floor.name==='gravel') {
        for (let depth=1; depth<=4; depth++) {
          const support = await a.block(add(floorPos,[0,-depth,0]))
          if (support.name==='gravel') continue
          supportedGravel = isSafeTravelFloor(support) && !danger.test(support.name)
          break
        }
      }
      if ((!isSafeTravelFloor(floor) && !footing) || danger.test(floor.name) && !supportedGravel) continue
      const volume = [add(stand,[0,1,0]),stand]
      if (rise>0) volume.unshift(add(origin,[0,2,0]))
      if (rise<0) volume.unshift(add(stand,[0,2,0]))
      const states = await Promise.all(volume.map(p=>a.block(p)))
      const cut = volume.filter((_,i)=>!isDryWalkSpace(states[i]))
      if (!cut.length && !footing && !exactStep && !recoveryStep || states.some(state=>!isDryWalkSpace(state) &&
          (!(excavatable.test(state.name) || trialEntry && /^(?:(?:polished_|chiseled_)?tuff(?:_bricks)?|(?:waxed_)?(?:(?:exposed|weathered|oxidized)_)?(?:cut_copper|copper_grate))$/.test(state.name) || netherClimb && netherGrowth.test(state.name) ||
            netherEntranceFence && s.dimension==='the_nether' && state.name==='nether_brick_fence' ||
            allowSupportedGravel && !rise && state.name==='gravel') ||
           state.diggable !== true || !dryTravelBlock(state) || unarmed &&
           !/^(?:stone|andesite|diorite|granite|tuff|dirt|grass_block)$/.test(state.name)))) continue
      if (recoveryStep && states.some(block=>!isDryWalkSpace(block) && !/^(dirt|grass_block)$/.test(block.name))) continue
      const neighbors = new Map()
      const overhead = new Set(cut.map(pos=>add(pos,[0,1,0]).join(',')))
      for (const p of cut) {
        for (const side of [...directions,[0,1,0]]) {
          const neighbor = add(p,side)
          neighbors.set(neighbor.join(','),neighbor)
        }
      }
      const walls = await Promise.all([...neighbors].map(async ([key,p])=>({key,block:await a.block(p)})))
      if (walls.some(({key,block})=>!dryTravelBlock(block) || danger.test(block.name) &&
          !(allowSupportedGravel && !rise && !overhead.has(key) && /^(?:sand|red_sand|gravel)$/.test(block.name)))) continue
      if (recoveryStep) {
        if (!await safeRecoveryOpening(a,s.pos,stand,cut,foes)) continue
      } else if (foes.length) {
        const removed = new Set(cut.map(pos=>pos.join(',')))
        const afterDig = (_,{pos}) => removed.has(pos.join(',')) ? {name:'air'} : a.block(pos)
        const viewpoints = [s.pos ?? add(origin,[.5,0,.5]),add(stand,[.5,0,.5])]
        const visible = await Promise.all(viewpoints.flatMap(from=>foes.filter(foe=>dist(foe.pos,from)<=(unarmed?14:8))
          .flatMap(foe=>[.7,1.5].map(y=>clearSight(afterDig,add(from,[0,1.5,0]),add(foe.pos,[0,y,0]))))))
        if (visible.some(Boolean)) continue
      }
      try {
        const stillCovered=async remaining=>{
          await a.refresh()
          const live=a.status
          if (!live.alive || live.dimension!==s.dimension || !live.on_ground || live.in_water ||
              live.in_lava || live.on_fire || live.health<s.health || dist(live.pos,s.pos)>.5) return false
          const {entities}=await a.call('get_entities',{types:['hostile'],radius:28})
          return safeRecoveryOpening(a,live.pos,stand,remaining,entities)
        }
        for (const pos of cut) {
          if (recoveryStep && pos!==cut[0] && !await stillCovered(cut)) return false
          const report = await a.call('dig',{pos,collect:false,timeout:unarmed?8500:5500,stop_on:['hurt','death']})
          if (report.interrupted_by) throw Object.assign(Error('挖掘返程通道被中断'),{code:'movement_interrupted'})
          if (!isDryWalkSpace(await a.block(pos))) return false
        }
        if (footing) {
          await a.placeAt(footing,floorPos)
          if ((await a.block(floorPos)).name!==footing) return false
        }
        if (recoveryStep) {
          if (!await stillCovered([])) return false
          await a.move(stand,0,{localStep:true})
        } else await a.move(stand,0)
        await a.refresh()
        if (dist(a.here(),stand)>0.9) return false
        log(message+stand.join(','))
        return true
      } catch (error) {
        if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
        return false
      }
  }
  return false
}

async function descendRecordedScaffold(a,origin,route,file,log) {
  const trail=[...readTrail(file).slice(-150),...(route.shallowVisited || [])].reverse()
  const next=trail.find(point=>point[1]===origin[1]-1 && Math.abs(point[0]-origin[0])+Math.abs(point[2]-origin[2])===1)
  if (!(a.status.nearest_hostile?.dist<=10) && next?.length===3 && next.every(Number.isInteger) &&
      next[1]>=origin[1]-1 && next[1]<=origin[1] &&
      Math.abs(next[0]-origin[0])+Math.abs(next[2]-origin[2])===1) {
    const footing=add(next,[0,-1,0])
    const [floor,feet,head,...supports]=await Promise.all([
      a.block(footing),a.block(next),a.block(add(next,[0,1,0])),
      ...[...directions,[0,-1,0]].map(offset=>a.block(add(footing,offset))),
    ])
    if (AIR.has(floor.name) && isDryWalkSpace(feet) && isDryWalkSpace(head) && supports.every(dryTravelBlock)) {
      const material=['cobblestone','cobbled_deepslate'].find(name=>a.count(name))
      try {
        if (AIR.has(floor.name) && material && supports.some(block=>isSafeTravelFloor(block) && !danger.test(block.name)))
          await a.call('place',{item:material,pos:footing})
        const verifiedFloor=await a.block(footing)
        if (isSafeTravelFloor(verifiedFloor) && !danger.test(verifiedFloor.name)) {
          const receipt=await a.call('move_to',{pos:next,range:0,timeout:2300,allow_partial:false,stop_on:['hurt','death']})
          if (receipt.interrupted_by || receipt.dimension_changed)
            throw Object.assign(Error('接回地面时动作中断'),{code:'movement_interrupted'})
          await a.refresh()
          if (a.status.on_ground && dist(a.here(),next)<.9) {
            log('沿侧向台阶接回地面 '+next.join(','))
            return true
          }
        }
      } catch(error) {
        if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
        await a.refresh()
      }
      if (dist(a.here(),origin)>=1) return true
    }
  }
  const steps=new Map(trail.filter(point=>point[1]===origin[1]-1 &&
    Math.abs(point[0]-origin[0])+Math.abs(point[2]-origin[2])===1).map(point=>[point.join(','),point]))
  for (const point of steps.values()) {
    const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>a.block(add(point,[0,y,0]))))
    if (!isSafeTravelFloor(floor) || danger.test(floor.name) || !isDryWalkSpace(feet) || !isDryWalkSpace(head))
      continue
    try {
      const receipt=await a.call('move_to',{pos:point,range:0,timeout:2300,allow_partial:false,stop_on:['hurt','death']})
      if (receipt.interrupted_by || receipt.dimension_changed)
        throw Object.assign(Error('沿临时台阶下降时中断'),{code:'movement_interrupted'})
      await a.refresh()
      if (a.status.on_ground && dist(a.here(),point)<.9) {
        log('沿已搭的干燥台阶下降 '+point.join(','))
        return true
      }
    } catch(error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
      await a.refresh()
    }
    if (dist(a.here(),origin)>=1) return true
  }
  return false
}

async function followRecordedExit(a,m,surface,save,log,file,completion='已带备用钻石回到可营建的地表',
  {requireOpenSurface=true,shortClimb=false,allowLocalSurface=false,handDigAroundWater=false,minSurfaceY=-Infinity,
    allowCanopy=false,exploreIfBlocked=true,requireSurfaceStep=false,preferVerifiedStairs=false}={}) {
  if (!m.returnTrail) {
    const points=readTrail(file)
    let at=points.length-2
    while (at>0 && dist(points[at],a.here())>8) at--
    if(points.length<2)return a.stair(surface[1])
    m.returnTrail={points,cursor:at+1}
    save()
  }
  const route=m.returnTrail
  const origin=a.here()
  const shallowReturn = requireOpenSurface && origin[1]>=surface[1]-3
  route.blocked ??= {}
  if (requireOpenSurface && (shallowReturn || route.scaffoldDescent || allowLocalSurface && origin[1]>=60) &&
      a.status.on_ground && !a.status.in_water) {
    const ground=(await a.block(add(origin,[0,-1,0]))).name
    const surfaceBlock=/^(grass_block|dirt|sand|red_sand|stone|gravel|podzol|mycelium|snow_block|terracotta)$/
    const openSky = async point => {
      const sky=await Promise.all(Array.from({length:32},(_,i)=>a.block(add(point,[0,i+1,0]))))
      return sky.every((block,index)=>AIR.has(block.name) ||
        allowCanopy && index>=(requireSurfaceStep?1:2) && block.name.endsWith('_leaves'))
    }
    let landing
    if (surfaceBlock.test(ground) && await openSky(origin)) landing=origin
    // A staircase can be above ground but still have player-placed blocks underfoot.
    const openScaffold = !landing && /^(cobblestone|cobbled_deepslate)$/.test(ground) && await openSky(origin)
    if (openScaffold) {
      for (const direction of directions) {
        for (const dy of [0,-1,1,-2]) {
          const point=add(add(origin,direction),[0,dy,0])
          const [floor,feet,head]=await Promise.all([-1,0,1].map(offset=>a.block(add(point,[0,offset,0]))))
          if (!surfaceBlock.test(floor.name) || !isSafeTravelFloor(floor) ||
              !isDryWalkSpace(feet) || !isDryWalkSpace(head) || !await openSky(point)) continue
          try {
            await a.move(point,0)
            await a.refresh()
            if (a.status.on_ground && !a.status.in_water && dist(a.here(),point)===0) landing=point
          } catch(error) {
            if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          }
          if (landing) break
          if (dist(origin,a.here())!==0) return true
        }
        if (landing) break
      }
    }
    if (landing) {
      if (landing[1]>=minSurfaceY && (!requireSurfaceStep || await hasSurfaceStep(a,landing))) {
        m.surface=landing
        m.reachedBuildSurface=true
        delete m.returnTrail
        save()
        log(completion+' '+landing.join(','))
        return true
      }
      if (dist(origin,landing)>0) return true
    }
    if (route.scaffoldDescent || openScaffold && origin[1]>=surface[1]) {
      if (!route.scaffoldDescent) {
        route.scaffoldDescent=true
        save()
      }
      if (await descendRecordedScaffold(a,origin,route,file,log)) return true
      if (!requireSurfaceStep) return false
      delete route.scaffoldDescent
      save()
    }
  }
  if (requireOpenSurface && route.waterDetour) {
    const detour=route.waterDetour
    const moved=await cutReturnPassage(a,surface,log,'已从原台阶的干侧绕开水袋 ',
      {preferClimb:true,visited:detour.previous})
    delete route.waterDetour
    save()
    if (moved) return true
  }
  const chronological = Array.from({length: Math.min(22,route.cursor)},(_,i)=>Math.max(0,route.cursor-22)+i)
  const remaining = dist(origin,surface)
  const nearby = route.points.map((point,index)=>({point,index,distance:dist(point,origin),remaining:dist(point,surface)}))
  const buildClimb = () => buildReturnStep(a,origin,undefined,{clearRoof:true,allowSideSediment:shallowReturn})
  const previousClimb = route.verifiedClimb
  if (shortClimb && a.status.on_ground && !a.status.in_water && !a.status.in_lava &&
      !a.status.on_fire && !(a.status.nearest_hostile?.dist<=10)) {
    const gap = nearby.findLast(({point,index})=>index<route.cursor && point[1]===origin[1]+1 &&
      Math.abs(point[0]-origin[0])+Math.abs(point[2]-origin[2])===1)
    if (gap && await buildReturnStep(a,origin,gap.point,{scaffold:true,exactLanding:true})) {
      route.cursor=gap.index
      delete route.returnStall
      save()
      log('已垫回原矿道缺失的上行台阶 '+gap.point.join(','))
      return true
    }
  }
  const continuingClimb = preferVerifiedStairs && shortClimb && requireOpenSurface && previousClimb?.remaining>0 &&
    dist(previousClimb.pos,origin)===0 && a.status.on_ground && !a.status.in_water && !a.status.in_lava &&
    !a.status.on_fire && !(a.status.nearest_hostile?.dist<=10)
  if (continuingClimb) {
    delete route.verifiedClimb
    if (await buildClimb()) {
      route.verifiedClimb={pos:a.here(),remaining:previousClimb.remaining-1}
      save()
      return true
    }
    if (dist(a.here(),origin)>=1) return true
  }
  const priority = requireOpenSurface
    ? nearby.filter(({point,distance})=>point[1]>origin[1] && point[1]<origin[1]+7 && distance<=9)
      .sort((x,y)=>y.point[1]-x.point[1]||x.distance-y.distance)
    : nearby.filter(waypoint=>waypoint.distance<=11 && waypoint.remaining<remaining-0.5)
      .sort((x,y)=>x.remaining-y.remaining||x.distance-y.distance)
  const closerStep = shortClimb ? priority.find(({point,distance})=>point[1]===origin[1]+1 && distance<=2) : null
  const ordered = closerStep ? [priority[0].index,closerStep.index,...priority.map(({index})=>index)] : priority.map(({index})=>index)
  const fallback = shortClimb ? chronological.filter(index=>route.points[index][1]===origin[1]) :
    shallowReturn ? chronological.filter(index=>route.points[index][1]>=origin[1]) : chronological
  const options = [...new Map([...ordered,...fallback].map(index=>
    [route.points[index].join(','),index])).values()].slice(0,28)
  let attempted = 0
  for(const index of options) {
    const point=route.points[index]
    if ((route.blocked[index] || 0) > Date.now() || shortClimb && point[1]<origin[1]) continue
    const distance=dist(point,origin)
    if((distance<1.5 && point[1]<=origin[1]) || distance>11 || Math.abs(point[1]-origin[1])>6) continue
    const [floor,feet,head]=await Promise.all([a.block(add(point,[0,-1,0])),a.block(point),a.block(add(point,[0,1,0]))])
    if(!isSafeTravelFloor(floor)||!isDryWalkSpace(feet)||!isDryWalkSpace(head))continue
    try {
      attempted++
      if (shortClimb) {
        const receipt=await a.call('move_to',{pos:point,range:.45,timeout:Math.min(3200,1000+Math.round(distance*310)),
          allow_partial:point[1]>=origin[1]+2,stop_on:['hurt','death']})
        if (receipt.interrupted_by || receipt.dimension_changed)
          throw Object.assign(Error('沿矿道返程被中断'),{code:'movement_interrupted'})
      } else if (requireOpenSurface) await a.move(point,1)
      else await a.call('move_to',{pos:point,range:1,timeout:2200,stop_on:['hurt','death']})
      await a.refresh()
    } catch(error) {
      if(!recoverable.has(error.code) || error.code==='movement_interrupted')throw error
      route.blocked[index]=Date.now()+30000
      if (shortClimb) await a.refresh()
      else {
        if (!requireOpenSurface && attempted>=2) break
        continue
      }
    }
    const actual=a.here()
    const reached=dist(actual,point)<=1.5
    if (shortClimb ? actual[1]>origin[1] || actual[1]===origin[1] && reached && dist(actual,origin)>=1 : dist(actual,origin)>=1) {
      delete route.lateralRejoin
      delete route.returnStall
      const joined=shortClimb&&!reached ? route.points.findLastIndex((pos,i)=>i<=route.cursor &&
        pos[1]===actual[1] && dist(pos,actual)<1.5) : index
      if (joined>=0) route.cursor=Math.min(route.cursor,joined)
      log('沿已走矿道返程 '+actual.join(',')+'，剩余记录点 '+route.cursor)
      save()
      return true
    }
    if (shortClimb) {
      route.blocked[index]=Date.now()+18000
      if (actual[1]<origin[1] || dist(actual,origin)>=2) {
        save()
        return false
      }
    }
    if ((shortClimb || !requireOpenSurface) && attempted>=2) break
  }
  if (shortClimb && requireOpenSurface && a.status.on_ground && !a.status.in_water &&
      !a.status.in_lava && !a.status.on_fire) {
    const count=(route.returnStall && dist(origin,route.returnStall.origin)===0 ? route.returnStall.count : 0)+1
    route.returnStall={origin,count}
    if (count >= 2) {
      const used = route.lowerRejoins ??= []
      const lowerFootprints = nearby.filter(({point,index,distance})=>
        point[1]===origin[1]-1 && distance<=5 && index<=route.cursor+8 &&
        !used.some(pos=>dist(pos,point)===0)).sort((left,right)=>left.distance-right.distance)
      for (const {point} of lowerFootprints) {
        const [floor,feet,head] = await Promise.all([-1,0,1].map(y=>a.block(add(point,[0,y,0]))))
        if (!isSafeTravelFloor(floor) || danger.test(floor.name) ||
            !isDryWalkSpace(feet) || !isDryWalkSpace(head)) continue
        try {
          const receipt = await a.call('move_to', {pos:point,range:0,timeout:2400,
            allow_partial:false,stop_on:['hurt','death']})
          if (receipt.interrupted_by || receipt.dimension_changed)
            throw Object.assign(Error('接回低一格的矿道时中断'), {code:'movement_interrupted'})
          await a.refresh()
          if (!a.status.on_ground || a.status.in_water || dist(a.here(),point)>.9) continue
          used.push(origin,point)
          route.lowerRejoins = used.slice(-16)
          delete route.lateralRejoin
          save()
          log('爬升受阻，先回到已走过的低一格矿道 '+point.join(','))
          return true
        } catch (error) {
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          await a.refresh()
          if (dist(a.here(),origin)>=1) return true
        }
      }
    }
    let rejoin=route.lateralRejoin
    if (!rejoin && count>=2) {
      const nearbyTrail=chronological.map(index=>route.points[index])
        .filter(point=>point[1]===origin[1] && dist(point,origin)>1.5 && dist(point,origin)<=8)
        .sort((left,right)=>dist(left,origin)-dist(right,origin))
      for (const point of nearbyTrail) {
        const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>a.block(add(point,[0,y,0]))))
        if (isSafeTravelFloor(floor) && isDryWalkSpace(feet) && isDryWalkSpace(head)) {
          rejoin=route.lateralRejoin={point,visited:[]}
          break
        }
      }
    }
    if (rejoin && dist(origin,rejoin.point)>1 &&
        await cutReturnPassage(a,rejoin.point,log,'已横向打通返程支路，接回原矿道 ',
          {lateralOnly:true,bridgeFloor:true,visited:rejoin.visited})) {
      rejoin.visited.push(origin)
      save()
      return true
    }
    delete route.lateralRejoin
  }
  // When the next historical footprint was damaged, use the existing guarded stair fallback.
  const climbedWithBlocks = await buildReturnStep(a,origin) || (requireOpenSurface && !continuingClimb && await buildClimb())
  if(climbedWithBlocks ||
      await a.stair(requireOpenSurface ? Math.max(surface[1],origin[1]+1) : surface[1],{exploreIfBlocked:false}) ||
      (requireOpenSurface && await cutReturnPassage(a,surface,log,undefined,
        {allowSupportedGravel:shallowReturn,visited:route.shallowVisited}))) {
    await a.refresh()
    const nearest=route.points.findLastIndex((p,index)=>index<route.cursor && dist(p,a.here())<=3)
    if(nearest>=0)route.cursor=nearest+1
    if (preferVerifiedStairs && shortClimb && climbedWithBlocks) route.verifiedClimb={pos:a.here(),remaining:2}
    if (shallowReturn && dist(origin,a.here())>=1) route.shallowVisited=[...(route.shallowVisited || []),origin].slice(-24)
    save()
    return true
  }
  if (shallowReturn) {
    const lower = (route.shallowVisited || []).findLast(point=>point[1]===origin[1]-1 && dist(point,origin)<=6)
    if (lower) {
      const [floor,feet,head] = await Promise.all([-1,0,1].map(y=>a.block(add(lower,[0,y,0]))))
      if (isSafeTravelFloor(floor) && !danger.test(floor.name) && isDryWalkSpace(feet) && isDryWalkSpace(head)) {
        try {
          await a.move(lower,0)
          await a.refresh()
          if (dist(a.here(),lower)<=0.9) {
            route.shallowVisited=[...route.shallowVisited,origin].slice(-24)
            save()
            log('浅层返程遇到落沙，退回已走通的下一层绕行 '+lower.join(','))
            return true
          }
        } catch (error) {
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
        }
      }
    }
  }
  if (allowLocalSurface && (origin[1]>=60 || handDigAroundWater)) {
    const roofSides = await Promise.all(directions.map(dir=>a.block(add(add(origin,[0,2,0]),dir))))
    if (roofSides.some(block=>/^(water|bubble_column)$/.test(block.name)) &&
        await cutReturnPassage(a,surface,log,undefined,{lateralOnly:true,visited:route.localDetours,handDig:handDigAroundWater})) {
      route.localDetours=[...(route.localDetours || []),origin].slice(-12)
      save()
      return true
    }
  }
  if (requireOpenSurface && a.status.on_ground && !a.status.in_water && !a.status.in_lava &&
      !a.status.on_fire && !(a.status.nearest_hostile?.dist<=10)) {
    const roofSides=await Promise.all(directions.map(dir=>a.block(add(add(origin,[0,2,0]),dir))))
    if (roofSides.some(block=>/^(water|bubble_column)$/.test(block.name) ||
        [true,'true'].includes(block.properties?.waterlogged)) &&
        !(route.waterBacktracks ?? []).some(pos=>dist(pos,origin)===0)) {
      const recent=readTrail(file).slice(-16)
      const lower=recent.filter(point=>origin[1]-point[1]>=1 && origin[1]-point[1]<=3 && dist(origin,point)<=5)
        .sort((left,right)=>left[1]-right[1])
      for (const point of lower) {
        const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>a.block(add(point,[0,y,0]))))
        if (!isSafeTravelFloor(floor) || danger.test(floor.name) || !isDryWalkSpace(feet) || !isDryWalkSpace(head)) continue
        try {
          const receipt=await a.call('move_to',{pos:point,range:0,timeout:2400,allow_partial:false,stop_on:['hurt','death']})
          if (receipt.interrupted_by || receipt.dimension_changed)
            throw Object.assign(Error('水袋绕行时返程被中断'),{code:'movement_interrupted'})
          await a.refresh()
          if (!a.status.on_ground || a.status.in_water || dist(a.here(),point)>.9) continue
          route.waterBacktracks=[...(route.waterBacktracks || []),origin].slice(-12)
          route.waterDetour={previous:[origin,...recent.filter(pos=>pos[1]>=point[1] && dist(pos,point)<=5)]}
          save()
          log('返程上方遇水，退回已验证的干燥台阶 '+point.join(','))
          return true
        } catch (error) {
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          await a.refresh()
          if (dist(a.here(),origin)>=1) return true
        }
      }
    }
  }
  if (!exploreIfBlocked && shortClimb && a.status.on_ground && !a.status.in_water &&
      !a.status.in_lava && !a.status.on_fire && !(a.status.nearest_hostile?.dist<=10)) {
    const detours=route.localDetours ??= []
    if (detours.length<24 && await cutReturnPassage(a,surface,log,'已从有承重的干燥侧壁绕开返程障碍 ',
      {lateralOnly:true,bridgeFloor:true,visited:detours})) {
      detours.push(origin)
      save()
      return true
    }
  }
  if (exploreIfBlocked && await a.explore?.()) {
    await a.refresh()
    const nearest=route.points.findLastIndex((p,index)=>index<route.cursor && dist(p,a.here())<=3)
    if(nearest>=0)route.cursor=nearest+1
    save()
    return true
  }
  return false
}
module.exports={readTrail,readObsidianTrail,followRecordedExit,retraceWorkshopTrip,isDryWalkSpace,isSafeTravelFloor,cutReturnPassage,
  buildReturnStep,climbWorkshopLedge,leaveWorkshopEdge,hasSurfaceStep}
