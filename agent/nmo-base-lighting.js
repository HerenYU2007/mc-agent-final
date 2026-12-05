const { AIR, add, dist, recoverable } = require('./nmo-actions')
const { clearSight } = require('./nmo-defense')
const { followRecordedExit, isSafeTravelFloor } = require('./nmo-return')
const MIN_SMELTING_FUEL = 4
const BASE_LIGHT_RADIUS = 48
const APPROACHING_TORCH_SITE = Symbol('approaching torch site')
const miningTorchSticks = (a,m) => m.ironRecovery==='pending' && a.tool('pickaxe')==='iron_pickaxe' ? 3 : 1

const safeGround = /^(?:grass_block|dirt|dirt_path|coarse_dirt|podzol|stone|cobblestone|cobbled_deepslate|deepslate|andesite|diorite|granite|calcite|tuff|sandstone|obsidian|moss_block|snow_block|terracotta)$/
const replaceable = /^(?:short_grass|tall_grass|short_dry_grass|tall_dry_grass|fern|large_fern|dandelion|poppy|cornflower|oxeye_daisy|wildflowers|leaf_litter|bush|snow)$/
const isTorch = name => name === 'torch' || name === 'wall_torch'
const wet = ({name,properties}) => /^(?:water|lava|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/.test(name) ||
  properties?.waterlogged === true || properties?.waterlogged === 'true'
const torchSpace = block => !wet(block) && (AIR.has(block.name) || replaceable.test(block.name))
const directions = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1]]
const siteDeltas = [[0, 0, 0], ...[1, 2, 3].flatMap(r => directions.map(d => d.map(v => v * r)))]
const surfaceTiles = []
const tileExtent = Math.ceil(BASE_LIGHT_RADIUS/16)
for (let x = -tileExtent; x <= tileExtent; x++) for (let z = -tileExtent; z <= tileExtent; z++) {
  const nearest = n => n < 0 ? n * 16 + 15 : n * 16
  if (Math.hypot(nearest(x),nearest(z)) <= BASE_LIGHT_RADIUS) surfaceTiles.push([x,z])
}
surfaceTiles.sort((a,b) => Math.hypot(...a) - Math.hypot(...b))

function pickNextLightingTile(lighting, anchor, origin) {
  const now = Date.now()
  const distance = ([x,z]) => Math.hypot(anchor[0]+16*x+8-origin[0],anchor[2]+16*z+8-origin[2])
  const available = tile => (lighting.retryTiles?.[tile.join(',')] || 0) <= now
  lighting.tiles.sort((a,b) => Number(available(b))-Number(available(a)) || distance(a)-distance(b))
}

const verifiedSurfaceTile = ({dark,unloaded,missing_light}) => !dark.length && !unloaded && !missing_light

function recordVerifiedTile(lighting, survey) {
  const key = lighting.tiles.shift().join(',')
  delete lighting.attempts[key]
  delete lighting.retryTiles[key]
  lighting.checked += survey.checked
  lighting.verifiedFromTorchPaths = (lighting.verifiedFromTorchPaths || 0) + (survey.torch_coverage || 0)
  lighting.verified++
  delete lighting.localExitAttempts
}

async function lightConstruction(a, m, reserved, save, log, { afterBuild=false }={}) {
  if (!m.hutSkipped && hutNight(a.status)) return '天亮后继续施工照明'
  const store = afterBuild ? m.nether.lighting : m
  const keyName = afterBuild ? 'surface' : 'prebuildLighting'
  const previous = store[keyName]
  if (previous?.method !== 2 || previous.radius !== BASE_LIGHT_RADIUS) {
    store[keyName] = {...previous,method:2,radius:BASE_LIGHT_RADIUS,tiles:surfaceTiles.slice(),
      verified:0,checked:0,verifiedFromTorchPaths:0,
      placed:previous?.placed || (afterBuild ? [...(m.prebuildLighting?.placed || []),...(store.placed || [])] : []),
      attempts:{},retryTiles:{},finalCheck:afterBuild || previous?.method===2,finalStarted:false,done:false}
    save()
  }
  const lighting = store[keyName]
  if (lighting.done) return
  if (a.status?.in_water && a.leaveWater)
    return await a.leaveWater() ? '先上岸再继续施工照明' : '正在游向施工区干岸'
  const coal = a.count('coal')
  const torchBatch = lighting.useAvailableCoal ? 1 : 6
  const needsWood = coal >= torchBatch && a.count('stick') < Math.min(6,coal) &&
    !a.sum?.(name=>name.endsWith('_log') || name.endsWith('_planks'))
  const depth = m.anchor[1]-a.here()[1]
  const hasTorches = a.count('torch') > 0
  const retreatFromDeepCoal=!hasTorches && !needsWood &&
    (lighting.coalReturn ? !lighting.coalReturn.reachedBuildSurface : depth>=30 && lighting.coalStall?.count>=2)
  if ((hasTorches || needsWood || retreatFromDeepCoal) && (lighting.coalTrip || lighting.coalReturn || depth>=7)) {
    const roof = await Promise.all([2,3,4,5,6,7].map(y=>a.block(add(a.here(),[0,y,0]))))
    if (!lighting.coalReturn?.reachedBuildSurface &&
        (roof.some(block=>safeGround.test(block.name)) || ((lighting.coalTrip || lighting.coalReturn) && depth>3))) {
      const journal = process.env.MC_NMO_RETURN_JOURNAL
      if (journal) {
        const route = lighting.coalReturn ??= {}
        await followRecordedExit(a,route,m.anchor,save,log,journal,'已沿矿道回到施工地面',
          {shortClimb:retreatFromDeepCoal, handDigAroundWater:retreatFromDeepCoal})
      } else await a.stair(m.anchor[1])
      if (retreatFromDeepCoal) return '深层煤矿接近受阻，沿原矿道返回地表找煤'
      return hasTorches ? '带火把沿原矿道返回地表' : '带已采煤块回地面补木棍'
    }
    if (hasTorches && (lighting.coalTrip || lighting.coalReturn)) {
      delete lighting.coalTrip
      delete lighting.coalReturn
      delete lighting.coalStall
      delete lighting.useAvailableCoal
      delete lighting.placementFailures
      pickNextLightingTile(lighting,m.anchor,a.here())
      save()
    }
  }
  if (lighting.finalCheck && !lighting.finalStarted) {
    if (!lighting.coalTrip && dist(a.here(),m.anchor)>8) {
      try { await a.move(m.anchor,5); await a.refresh() }
      catch (error) { if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error }
    }
    pickNextLightingTile(lighting,m.anchor,a.here())
    lighting.finalStarted = true
    save()
    return afterBuild ? '开始小屋完工后的表层光照复核' : '开始开工前表层光照复核'
  }
  const retryTiles = lighting.retryTiles ??= {}
  if ((retryTiles[lighting.tiles[0].join(',')] || 0) > Date.now()) {
    pickNextLightingTile(lighting,m.anchor,a.here())
    if ((retryTiles[lighting.tiles[0].join(',')] || 0) > Date.now()) return '等待未核验分区重新可达'
  }
  const tile = lighting.tiles[0]
  const key = tile.join(',')
  const attempts = lighting.attempts[key] ??= {}
  const sources = lighting.placed.slice(-512)
  const scanTile = tile => a.call('surface_light',{center:m.anchor,radius:BASE_LIGHT_RADIUS,tile,sources})
  const survey = await scanTile(tile)
  const { dark, approach } = survey
  if (verifiedSurfaceTile(survey)) {
    recordVerifiedTile(lighting,survey)
    if (lighting.finalCheck) {
      for (const next of lighting.tiles.slice(0,4)) {
        if ((retryTiles[next.join(',')] || 0)>Date.now()) break
        const scan = await scanTile(next)
        if (!verifiedSurfaceTile(scan)) break
        recordVerifiedTile(lighting,scan)
      }
    }
    if (!lighting.tiles.length && !lighting.finalCheck) {
      lighting.finalCheck = true
      lighting.tiles = surfaceTiles.slice()
      lighting.checked = lighting.verifiedFromTorchPaths = lighting.verified = 0
      save()
      return '施工区首轮照明完成，返回中心做开工前复核'
    }
    if (!lighting.tiles.length) {
      lighting.done = true
      log((afterBuild ? '小屋完工后' : '施工前') + '地面照明已核验，基地中心 ' + BASE_LIGHT_RADIUS + ' 格范围内共检查 ' + lighting.checked + ' 个表层站位')
    }
    pickNextLightingTile(lighting,m.anchor,a.here())
    save()
    const label = afterBuild ? '复核小屋完工后的表层光照 ' : lighting.finalCheck ? '开工前复核表层光照 ' : '核验施工区表层光照 '
    return lighting.done ? afterBuild ? '小屋和基地地表照明已核验' : '施工前照明通过，恢复基地施工' : label + lighting.verified + '/' + surfaceTiles.length
  }
  if (!dark.length) {
    const goal = approach || add(m.anchor,[tile[0]*16+8,0,tile[1]*16+8])
    if (dist(a.here(),goal) > 5) {
      try { await (a.moveForLighting || a.move)(goal,4) }
      catch (error) { if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error }
    }
    lighting.tiles.push(lighting.tiles.shift())
    retryTiles[key] = Date.now()+20000
    pickNextLightingTile(lighting,m.anchor,a.here())
    save()
    return '前往补测未加载的施工区光照'
  }
  if (!a.count('torch')) {
    if (!lighting.coalTrip) { lighting.coalTrip = true; save() }
    const from = a.here()
    const stall = lighting.coalStall
    if (stall?.count >= 2 && dist(stall.pos,from)<1 && stall.coal===coal) {
      if (coal >= 3 && coal < 6 && !lighting.useAvailableCoal) {
        lighting.useAvailableCoal = true
        save()
        return '先用已采到的煤制作火把'
      }
      if (coal < torchBatch && a.explore) {
        await a.explore()
        await a.refresh()
        delete lighting.coalStall
        save()
        return '煤矿接近受阻，换一个干地入口继续找煤'
      }
    }
    await torchSupply(a,torchBatch)
    await a.refresh()
    if (!a.count('torch') && a.count('coal')===coal && dist(from,a.here())<1) {
      const repeats = stall && dist(stall.pos,from)<1 && stall.coal===coal ? stall.count + 1 : 1
      lighting.coalStall = {pos:from,coal,count:repeats}
    } else delete lighting.coalStall
    save()
    if (a.count('torch')) return '已补充施工火把'
    if (needsWood) return '采木补足火把用的木棍'
    return '采煤补充施工火把'
  }
  const at = Date.now()
  const origin = a.here()
  const candidates = dark.filter(p => !reserved.has(p.join(',')) && (attempts[p.join(',')] ?? 0) <= at)
  const coverage = p => dark.filter(d => Math.abs(d[0]-p[0]) + Math.abs(d[1]-p[1]) + Math.abs(d[2]-p[2]) <= 11).length
  const ranked = candidates.map(p => ({p,score:coverage(p) - 2*dist(p,a.here())})).sort((x,y) => y.score - x.score)
  for (const {p} of ranked.slice(0,3)) {
    try {
      const placed = await placeSurfaceTorch(a,p,{guardThreat:true,reserved})
      if (placed === APPROACHING_TORCH_SITE) return '继续接近当前施工区暗点'
      if (!placed) {
        attempts[p.join(',')] = at + 45000
        continue
      }
      lighting.placed.push(placed)
      delete lighting.placementFailures
      delete lighting.localExitAttempts
      log((afterBuild ? '完工后补插火把 ' : '施工前已插火把 ') + placed.join(',') + '，当前分区暗点 ' + dark.length)
      save()
      return (afterBuild ? '完工后补亮表层暗点 ' : '施工前照亮表层暗点 ') + lighting.verified + '/' + surfaceTiles.length
    } catch (error) {
      if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
      attempts[p.join(',')] = at + 45000
    }
  }
  let escaped = false, openedStair = false
  if (dist(origin,a.here())<1 && ranked.length) {
    const cell = a.here().join(',')
    const count = (lighting.placementFailures?.cell===cell ? lighting.placementFailures.count : 0)+1
    lighting.placementFailures = {cell,count}
    if (count>=3) {
      if (depth>3) lighting.coalTrip = true
      else if (a.explore && a.status.on_ground && !a.status.in_water && !a.status.in_lava) {
        delete lighting.placementFailures
        const toward=ranked[0].p
        lighting.localExitAttempts=(lighting.localExitAttempts || 0)+1
        const exitLimit=lighting.tiles.length<=3 ? 2 : 4
        if (lighting.localExitAttempts>=exitLimit && !(a.status.nearest_hostile?.dist<=8)) {
          delete lighting.localExitAttempts
          openedStair=Boolean(await a.stair?.(origin[1]+1,{toward,exploreIfBlocked:false,
            handSoftOnly:true,avoidBacktrack:true}))
        }
        if (openedStair || await a.explore(undefined,{localExit:true,toward,minY:origin[1]-1,lighting:true})) {
          await a.refresh()
          escaped=dist(origin,a.here())>=1
        }
      }
    }
  } else if (dist(origin,a.here())>=1) delete lighting.placementFailures
  lighting.tiles.push(lighting.tiles.shift())
  retryTiles[key] = Date.now()+20000
  pickNextLightingTile(lighting,m.anchor,a.here())
  save()
  if (!escaped) return '暂缓当前暗点，尝试其他施工区站位'
  return openedStair ? '挖出安全台阶，继续施工照明' : '短步离开受阻站位，继续施工照明'
}

const readTorchSite = (a,p) => Promise.all([p,add(p,[0,1,0]),add(p,[0,-1,0])].map(pos=>a.block(pos)))
const dryTorchSite = ([body,head,floor]) => torchSpace(body) && torchSpace(head) && !wet(floor)

async function placeSurfaceTorch(a,p,{guardThreat=false,reserved}={}) {
  let site = await readTorchSite(a,p)
  if (reserved && site[0].name==='sugar_cane') {
    const neighbors=directions.slice(0,4).flatMap(direction=>[0,1,-1].map(dy=>add(add(p,direction),[0,dy,0])))
      .filter(point=>!reserved.has(point.join(',')))
      .sort((left,right)=>dist(a.here(),left)-dist(a.here(),right))
    const adjacent=await Promise.all(neighbors.map(async point=>({point,site:await readTorchSite(a,point)})))
    const valid=adjacent.find(({site})=>dryTorchSite(site)&&isSafeTravelFloor(site[2]))
    if (!valid) return false
    p=valid.point
    site=valid.site
  }
  if (!dryTorchSite(site)) return false
  const startDistance = dist(a.here(),p)
  if (startDistance > 4) {
    const move=guardThreat && a.moveForLighting || a.move
    try { await move(p,2) }
    catch (error) {
      if (!guardThreat || !recoverable.has(error.code) || error.code==='movement_interrupted') throw error
      await a.refresh?.()
      const remaining = dist(a.here(),p)
      if (remaining>4) {
        if (startDistance-remaining>=2) return APPROACHING_TORCH_SITE
        const stands=directions.slice(0,4).flatMap(([x,,z])=>[-2,-1,0].map(y=>add(p,[x,y,z])))
          .sort((left,right)=>dist(a.here(),left)-dist(a.here(),right))
        let tried=0, reached=false
        for (const stand of stands) {
          const ground=await readTorchSite(a,stand)
          if (!dryTorchSite(ground) || !isSafeTravelFloor(ground[2])) continue
          try { await move(stand,0); reached=true; break }
          catch (failure) {
            if (!recoverable.has(failure.code) || failure.code==='movement_interrupted') throw failure
            if (++tried>=2) break
          }
        }
        if (!reached) throw error
        await a.refresh?.()
      }
    }
    site = await readTorchSite(a,p)
    if (!dryTorchSite(site)) return false
  }
  if (guardThreat && a.nearThreat) {
    const [{pos},{entities}] = await Promise.all([
      a.call('status'),
      a.call('get_entities',{types:['hostile'],radius:10}),
    ])
    if (await a.nearThreat(pos,entities,8))
      throw Object.assign(Error('施工火把暂停，重新评估接近的怪物'),{code:'movement_interrupted'})
  }
  if (replaceable.test(site[0].name)) {
    await a.call('dig',{pos:p,collect:false,stop_on:['hurt','death']})
    if (!dryTorchSite(await readTorchSite(a,p))) return false
  }
  await a.refresh?.()
  if (hutNight(a.status)) return false
  await a.placeAt('torch',p)
  return isTorch((await a.block(p)).name) ? p : false
}

async function crossHutDoor(a, entry, target) {
  if (dist(a.here(),target) <= 0.5) return true
  const gate = await a.block(entry)
  const {facing,hinge,open} = gate.properties || {}
  if (gate.name.endsWith('_door') && open && ['north','south'].includes(facing) &&
      ['left','right'].includes(hinge) && target[0]===entry[0] && a.status.pos &&
      Math.abs(a.status.pos[0]-entry[0]-.5)<.55 && Math.abs(a.status.pos[1]-target[1])<.6 &&
      Math.abs(a.status.pos[2]-entry[2]-.5)<2.2) {
    const panelAtMinX=(facing==='north')===(hinge==='left')
    const lane=entry[0]+(panelAtMinX?.59:.41)
    for (let attempt=0;attempt<7;attempt++) {
      const {pos,health}=a.status
      const dx=lane-pos[0], dz=target[2]+.5-pos[2]
      const align=Math.abs(dx)>.065
      const motion=await a.call('control',{forward:true,pitch:0,
        yaw:align ? -Math.sign(dx)*Math.PI/2 : dz>0 ? Math.PI : 0,
        ms:align ? Math.min(125,Math.max(52,Math.round(Math.abs(dx)*280))) : Math.min(320,Math.max(100,Math.round(Math.abs(dz)*180))),
        stop_on:['hurt','death']})
      await a.refresh()
      if (motion.interrupted_by || a.status.health<health || !a.status.on_ground) return false
      if (dist(a.here(),target)===0) return true
      if (dist(pos,a.status.pos)<.025 && attempt>=2) break
    }
  }
  try {
    await a.move(target,0)
    return true
  } catch (error) {
    if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
  }
  const door = await a.block(entry)
  if (!door.name.endsWith('_door') || !door.properties?.open) return false
  const start = a.status.pos
  if (Math.abs(start[0]-(target[0]+0.5))>0.48 || Math.abs(start[1]-target[1])>0.5 ||
      Math.abs(start[2]-(target[2]+0.5))>3.2) return false
  for (let attempt=0;attempt<5;attempt++) {
    const {pos,health}=a.status
    await a.call('look',{pos:[target[0]+0.5,target[1]+1.62,target[2]+0.5]})
    await a.call('control',{forward:true,ms:175,stop_on:['hurt','death']})
    await a.refresh()
    if (a.status.health<health || !a.status.on_ground) return false
    if (dist(a.here(),target)===0) return true
    if (dist(pos,a.status.pos)<0.05 && attempt>=2) return false
  }
  return false
}

async function torchSupply(a, coalTarget = 1) {
  if (a.count('torch')) return true
  if (await a.takeStored?.('torch', 1)) return true
  if (a.count('coal') < coalTarget) await a.takeStored?.('coal', coalTarget)
  if (a.count('coal') >= coalTarget) {
    const recipes = Math.min(6,a.count('coal'))
    if (await a.ensureSticks(recipes)) await a.craft('torch',4*recipes)
    return a.count('torch') > 0
  }
  const options = {recoverDrops:true,quickPickup:true,attemptLimit:3}
  if (!await a.gatherNearby?.('coal',options)) await a.gather('coal',options)
  return false
}

async function lightTravel(a, m) {
  if (!a.status.on_ground || a.status.in_water || a.status.dimension !== 'overworld' || !a.tool('pickaxe')) return
  const p = a.here()
  if (m.anchor && dist(p,m.anchor)<70) return
  if (m.surface && p[1] >= m.surface[1]-5) return
  const feet = await a.block(p)
  if (feet.block_light >= 3 || feet.sky_light >= 7) return
  if (!Number.isFinite(feet.sky_light) && p[1]>=55) {
    // The official API omits skylight. A valley below spawn can still be open to the sky.
    const ceiling=async (from,to)=>{
      const layers=Array.from({length:to-from+1},(_,i)=>a.block(add(p,[0,from+i,0])))
      return (await Promise.all(layers)).some(({name})=>safeGround.test(name) ||
        /^(?:dripstone_block|.*_ore|.*_terracotta)$/.test(name))
    }
    if (!await ceiling(2,9)) {
      const floor=await a.block(add(p,[0,-1,0]))
      if (/^(?:grass_block|podzol|mycelium|dirt_path|snow_block)$/.test(floor.name) || !await ceiling(10,24)) return
    }
  }
  for (const torch of await a.find(['torch','wall_torch'],8,4)) {
    if (await clearSight(a.call,add(p,[0.5,0.5,0.5]),add(torch.pos,[0.5,0.5,0.5]))) return
  }
  if (!a.count('torch')) {
    if (a.inventory.empty_slots === 0) return
    if (a.count('coal') + a.count('charcoal') > MIN_SMELTING_FUEL &&
        await a.ensureSticks(miningTorchSticks(a,m))) {
      await a.craft('torch')
      return '为矿道制作火把'
    }
    return
  }
  for (const direction of directions.slice(0,4)) {
    const target = add(p,direction)
    const [body, head, floor] = await readTorchSite(a,target)
    if (!AIR.has(body.name) || wet(head) || wet(floor) || !safeGround.test(floor.name)) continue
    try {
      await a.placeAt('torch',target)
      if (isTorch((await a.block(target)).name)) return '在昏暗矿道插火把'
    } catch (error) {
      if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
    }
  }
}

async function buildLight(a, anchor, zone, placed) {
  for (const delta of siteDeltas) {
    for (const y of [0, -1, 1, -2, 2, -3, 3]) {
      const p = add(add(zone, delta), [0, y, 0])
      if (Math.hypot(p[0]-anchor[0],p[2]-anchor[2])>BASE_LIGHT_RADIUS) continue
      try {
        const lower = await a.block(add(p, [0, -1, 0]))
        if (!safeGround.test(lower.name) || wet(lower)) continue
        const existing = await a.block(p)
        if (isTorch(existing.name)) return { pos:p, torch:true }
        if (!torchSpace(existing) || !torchSpace(await a.block(add(p,[0,1,0])))) continue
        if (existing.block_light > 0) return { pos:p, torch:false }
        const nearby = placed.filter(torch => p.reduce((distance,coordinate,i) => distance + Math.abs(coordinate-torch[i]),0)<=6)
        for (const torch of nearby) {
          if (isTorch((await a.block(torch)).name) &&
              await clearSight(a.call,add(p,[0.5,0.5,0.5]),add(torch,[0.5,0.5,0.5]))) return { pos:p, torch:false }
        }
        if (!a.count('torch')) return { needsTorch:true }
        if (await placeSurfaceTorch(a,p)) return { pos:p, torch:true }
      } catch (error) {
        if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
      }
    }
  }
  return null
}

function lightingZones(m) {
  const around = []
  for (let x=-BASE_LIGHT_RADIUS;x<=BASE_LIGHT_RADIUS;x+=8) for (let z=-BASE_LIGHT_RADIUS;z<=BASE_LIGHT_RADIUS;z+=8) {
    if (Math.hypot(x,z)<=BASE_LIGHT_RADIUS) around.push([x,0,z])
  }
  around.sort((a,b)=>Math.hypot(a[0],a[2])-Math.hypot(b[0],b[2]))
  return [
    ...directions.map(d => add(m.hut.center, d.map(v => v * 5))),
    ...directions.slice(0,4).map(d => add(m.anchor, d.map(v => v * 4))),
    ...around.map(offset=>add(m.anchor,offset)),
  ]
}

async function lightBase(a, m, save, log) {
  if (hutNight(a.status)) return '天亮后继续小屋照明'
  const n = m.nether
  const lighting = n.lighting ??= { placed: [], blocked: [], index: 0 }
  if (lighting.done && (!a.surfaceLightSurvey || lighting.surface?.done)) return
  if (lighting.done && a.surfaceLightSurvey) {
    lighting.done = false
    n.torchesPlaced = false
    save()
  }
  if (lighting.radius!==BASE_LIGHT_RADIUS) {
    Object.assign(lighting,{radius:BASE_LIGHT_RADIUS,blocked:[],unresolved:[],index:0})
    save()
  }
  lighting.wallIndex ??= 0
  const fixtures = [[0,1,-1],[-1,1,1],[-1,1,3],[1,1,3]]
  if (lighting.wallIndex < fixtures.length) {
    const fixture=fixtures[lighting.wallIndex]
    const p=add(m.hut.center,fixture)
    const door=add(m.hut.center,[0,0,2])
    const outside=add(m.hut.center,[0,0,3])
    const inside=add(m.hut.center,[0,0,1])
    const relative=a.here().map((part,i)=>part-m.hut.center[i])
    const indoors=Math.abs(relative[0])<=1 && Math.abs(relative[2])<=1 && relative[1]===0
    if (!isTorch((await a.block(p)).name)) {
      if (!await torchSupply(a)) return '补充小屋火把材料'
      if (lighting.wallIndex<2 && !indoors) {
        if (dist(a.here(),outside)>0.5) await a.move(outside,0)
        if (!(await a.block(door)).properties?.open) await a.call('interact',{pos:door})
        if (!await crossHutDoor(a,door,inside)) return '从门口进入小屋布置照明'
      }
      if (lighting.wallIndex<2) {
        await a.refresh?.()
        if (hutNight(a.status)) return '天亮后继续小屋照明'
        await a.placeAt('torch',p)
        if (!isTorch((await a.block(p)).name)) return '核查小屋墙上火把'
      } else {
        const alternate = add(p,[fixture[0],0,0])
        let installed = false
        for (const site of [p,alternate]) {
          try {
            if (!isTorch((await a.block(site)).name)) {
              await a.refresh?.()
              if (hutNight(a.status)) return '天亮后继续小屋照明'
              await a.placeAt('torch',site)
            }
            if (isTorch((await a.block(site)).name)) { installed = true; break }
          } catch (error) {
            if (!['no_support','occupied','place_failed'].includes(error.code)) throw error
          }
        }
        if (!installed) log('小屋外墙火把无可用支撑 '+p.join(',')+'，交由地表光照复核补亮')
      }
    }
    if (lighting.wallIndex===1 && (await a.block(door)).properties?.open) {
      if (!await crossHutDoor(a,door,outside)) return '离开小屋关门'
      await a.call('interact',{pos:door})
      if ((await a.block(door)).properties?.open) return '核对小屋关门'
    }
    lighting.wallIndex++
    save()
    return '安装小屋墙上火把'
  }
  if (a.surfaceLightSurvey) {
    const reserved = new Set([...fixtures,[0,0,2],[0,0,3]].map(point=>add(m.hut.center,point).join(',')))
    const result = await lightConstruction(a,m,reserved,save,log,{afterBuild:true})
    if (lighting.surface?.done) {
      lighting.done=true
      n.torchesPlaced=true
      save()
    }
    return result
  }
  const zones = lightingZones(m)
  const pending = lighting.index >= zones.length
  const index = pending ? lighting.blocked[0] : lighting.index
  if (index === undefined) {
    lighting.done = true
    n.torchesPlaced = !lighting.unresolved?.length
    save()
    log('基地 '+BASE_LIGHT_RADIUS+' 格照明巡检结束，地面火把 '+lighting.placed.length+
      '，未核验区域 '+(lighting.unresolved?.length ?? 0))
    return '基地第一轮照明巡检完成'
  }
  const result = await buildLight(a, m.anchor, zones[index], lighting.placed)
  if (result?.needsTorch) {
    await torchSupply(a)
    return '补充基地照明材料'
  }
  if (result?.torch && !lighting.placed.some(p=>dist(p,result.pos)===0)) {
    lighting.placed.push(result.pos)
    log('服务器已确认火把 ' + result.pos.join(','))
  } else if (!result) {
    if (pending) (lighting.unresolved ??= []).push(zones[index])
    else lighting.blocked.push(index)
  }
  if (pending) lighting.blocked.shift()
  else lighting.index++
  save()
  return '沿工坊和小屋四周布置火把'
}

const hutNight = status => status?.time_of_day >= 12000 && status.time_of_day < 24000
const hutBedtime = status => Boolean(status.thundering || status.time_of_day >= 12542 && status.time_of_day <= 23459)

module.exports = { torchSupply, lightBase, lightConstruction, lightTravel, crossHutDoor, hutNight, hutBedtime,
  BASE_LIGHT_RADIUS, MIN_SMELTING_FUEL, miningTorchSticks }
