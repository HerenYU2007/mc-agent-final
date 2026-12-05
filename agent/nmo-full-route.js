const { setTimeout: sleep } = require('node:timers/promises')
const fs = require('node:fs')
const { landmarks } = require('./nmo-landmarks')
const netherTunnel=require('./nmo-nether-tunnel')
const { AIR, FOOD, add, dist, recoverable, refugeExitOpen } = require('./nmo-actions')
const { brewAtBase } = require('./nmo-brew')
const { waitForNightCover } = require('./nmo-survival')
const { postBrewAchievementStep, postBrewCandidates, plant, PLANT_SEED } = require('./nmo-post-brew')
const { ruinedPortalStep } = require('./nmo-ruined-portal')
const { lightBase, crossHutDoor, hutNight, hutBedtime } = require('./nmo-base-lighting')
const { climbBackForSupplies, material } = require('./nmo-base')
const { clearBucketSight, fillBucket, findLavaSources, flowingWater, waterScoopSight } = require('./nmo-water-bucket')
const { castLastObsidian } = require('./nmo-obsidian-cast')
const { cutReturnPassage, followRecordedExit, retraceWorkshopTrip, readObsidianTrail, readTrail,
  isDryWalkSpace, isSafeTravelFloor, buildReturnStep } = require('./nmo-return')
const { advanceNetherPath, climbNetherReturnRamp } = require('./nmo-nether-path')

const sides = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]
const lavaShoreProgress = '已向岩浆岸边掘通一格安全通道 '
const armor = /^diamond_|^netherite_/
const dry = /^(?:obsidian|dirt|grass_block|dirt_path|stone|cobblestone|cobbled_deepslate|deepslate|andesite|diorite|granite|calcite|tuff|sandstone|netherrack|blackstone|basalt|nether_brick.*|soul_soil)$/
const portalFrame = [[0,-1,0],[1,-1,0],[-1,0,0],[2,0,0],[-1,1,0],[2,1,0],
  [-1,2,0],[2,2,0],[0,3,0],[1,3,0]]
const scaffold = [[-1,-1,0],[2,-1,0],[-1,3,0]]
const portalParts = [
  ...scaffold.slice(0,2).map(offset => ({offset,support:true})),
  ...portalFrame.slice(0,-2).map(offset => ({offset})),
  {offset:scaffold[2],support:true},
  ...portalFrame.slice(-2).map(offset => ({offset})),
]
const solidSupports = ['cobblestone','cobbled_deepslate','dirt']
const plants = /^(?:short_grass|tall_grass|fern|large_fern|dandelion|poppy|cornflower|oxeye_daisy|snow)$/
const nextCall = new WeakMap()
const attempted = new WeakMap()
const lavaSearches = new WeakMap()
const netherReturnBanks = new WeakMap()
const netherStructurePassages = new WeakMap()
const TRIAL_ADVANCEMENT = 'adventure/minecraft_trials_edition'
const SLEEP_ADVANCEMENT = 'minecraft:adventure/sleep_in_bed'
const LAVA_ADVANCEMENT = 'minecraft:story/lava_bucket'
const lavaChecked = new WeakSet()
const nextHutSleep = new WeakMap()
const nextStandaloneBed = new WeakMap()

async function openNetherStructureApproach(a, destination, log, entrance) {
  const origin=a.here()
  if (!a.status.on_ground || a.status.in_water ||
      a.status.in_lava || a.status.on_fire) return false
  const recorded=netherStructurePassages.get(a)
  const route=recorded && dist(origin,recorded.last)<=8 ? recorded :
    {last:origin,visited:[],active:false,lateralSteps:0}
  const atTargetLevel=origin[1]<=destination[1]
  const minimumHeight=destination[1]-8
  const climb=destination[1]-origin[1]>=1 &&
    Math.hypot(destination[0]-origin[0],destination[2]-origin[2])<=14
  const heights=climb ? [1,0] : atTargetLevel ? (origin[1]>minimumHeight ? [0,-1] : [0]) :
    route.lateralSteps<4 ? [-1,0] : [-1]
  const steps=heights.flatMap(y=>sides.map(([x,,z])=>add(origin,[x,y,z])))
    .filter(point=>!route.visited.some(previous=>dist(point,previous)===0) &&
      (!atTargetLevel || dist(point,destination)<dist(origin,destination)-.05 ||
        route.lateralSteps<4 && dist(point,destination)<=dist(origin,destination)+1.05))
    .sort((left,right)=>(atTargetLevel ? right[1]-left[1] : left[1]-right[1]) ||
      dist(left,destination)-dist(right,destination))
  for (const step of steps) {
    const floor=add(step,[0,-1,0])
    const [footing,...surroundings]=await Promise.all([
      a.block(floor),
      ...[0,1,2].flatMap(y=>sides.map(side=>a.block(add(add(floor,side),[0,y,0])))),
    ])
    if (!isSafeTravelFloor(footing) ||
        surroundings.some(block=>!block.name || /^(?:lava|magma_block|fire|soul_fire|water)$/.test(block.name))) continue
    const message=step[1]>origin[1] ? '沿有支撑的干燥上行台阶接近下界入口 ' :
      step[1]<origin[1] ? '沿有支撑的干燥下行台阶接近下界结构 ' : '沿干燥侧壁掘进，绕开下界地形障碍 '
    const netherEntranceFence=entrance && dist(step,entrance)<=5 &&
      Math.abs(step[1]-entrance[1])<=1 && dist(step,entrance)<dist(origin,entrance)
    if (await cutReturnPassage(a,destination,log,message,{exactStep:step,netherClimb:climb,netherEntranceFence}) ||
        dist(a.here(),origin)>0) {
      route.last=a.here()
      route.visited=[...route.visited.slice(-31),origin]
      const progressed=(!climb && route.last[1]<origin[1]) ||
        (climb && route.last[1]>origin[1]) ||
        atTargetLevel && dist(route.last,destination)<dist(origin,destination)-.05
      route.lateralSteps=progressed ? 0 : route.lateralSteps+1
      route.active=true
      netherStructurePassages.set(a,route)
      return true
    }
  }
  route.active=false
  route.lateralSteps=0
  netherStructurePassages.set(a,route)
  return false
}

async function reachNearbyFortressFloor(a, target) {
  const origin=a.here()
  if (!a.find || !a.status.on_ground || dist(origin,target.entrance)>18) return false
  const blocks=await a.find(['nether_bricks','nether_brick_stairs'],9,32)
  const stands=blocks.map(block=>add(block.pos,[0,1,0]))
    .filter(point=>dist(origin,point)<=8 && Math.abs(point[1]-origin[1])<=2)
    .sort((u,v)=>dist(origin,u)-dist(origin,v))
  const tried=target.floorAttempts ??= []
  let attempts=0
  for (const stand of stands) {
    const key=stand.join(',')
    if (tried.includes(key) || !await safeStand(a,stand)) continue
    tried.push(key)
    try {
      await a.move(stand,0,{localStep:true})
      await a.refresh()
      if (dist(a.here(),stand)===0 && a.status.on_ground) return true
    } catch(error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    }
    if (++attempts>=3) break
  }
  return false
}

const nextSleepCheck = new WeakMap()
const trialFloor = /^(?:(?:polished_|chiseled_)?tuff(?:_bricks)?|(?:(?:waxed|exposed|weathered|oxidized)_)*copper_grate)$/

function readyToBrew(a,n) {
  const standRods=n.brewingStandReady || a.count('brewing_stand') ? 0 : 1
  const fuelRods=a.count('blaze_powder') ? 0 : 1
  return a.count('nether_wart')>0 && a.count('blaze_rod')>=standRods+fuelRods
}

async function safeStand(a, p, allowClay=false) {
  const [floor, feet, head] = await Promise.all([a.block(add(p,[0,-1,0])),a.block(p),a.block(add(p,[0,1,0]))])
  const support=dry.test(floor.name) || allowClay && floor.name==='clay' && isSafeTravelFloor(floor)
  return support && AIR.has(feet.name) && AIR.has(head.name)
}
async function collect(a, names, radius = 48, pick = null, toward) {
  const safe=(a.status.nearest_hostile?.dist ?? Infinity)>=8
  const points=(await a.find(names,radius,16)).filter(point=>safe && point.dist<=radius)
  let target = points[0]
  if (!target && toward && safe && dist(a.here(),toward)<=8 && names.includes((await a.block(toward)).name))
    target={pos:toward}
  if (names.includes('sugar_cane')) {
    if (target) for (const point of (points.length ? points : [target]).slice(0,4))
      if (await a.harvestCane(point.pos)) return true
    return a.explore(undefined,{toward:safe?(target?.pos || toward):undefined,seekUnvisited:true})
  }
  if (!target) return toward && safe ? a.explore(undefined,{toward}) : a.explore()
  if (pick) await a.equip(pick)
  return a.call('dig', {pos:target.pos,collect:true,stop_on:['hurt','death']})
}
async function collectFlint(a,n,save) {
  if (a.status.in_water || a.status.submerged) return a.move(n.portal,3)
  if (n.flintGravel) {
    const pos=n.flintGravel
    if ((await a.block(pos)).name==='gravel') {
      await a.call('dig',{pos,collect:true,stop_on:['hurt','death']})
    }
    delete n.flintGravel
    save()
    return
  }
  if (a.status.on_ground && a.count('gravel')) {
    for (const dir of sides) {
      const pos=add(a.here(),dir)
      const [floor,space,head]=await Promise.all([-1,0,1].map(y=>a.block(add(pos,[0,y,0]))))
      if (!isSafeTravelFloor(floor) || !AIR.has(space.name) || !AIR.has(head.name)) continue
      await a.placeAt('gravel',pos)
      n.flintGravel=pos
      save()
      return
    }
  }
  return a.harvestNaturalGravel()
}
async function craft(a, item, count = 1) {
  if (await a.station('crafting_table')) await a.craft(item, count)
}
async function prepareIron(a,m,save,log,quantity) {
  if (a.count('iron_ingot')>=quantity || await a.takeStored?.('iron_ingot',quantity)) return true
  const ironNeeded = quantity - a.count('iron_ingot')
  if (a.count('raw_iron')<ironNeeded) await a.takeStored?.('raw_iron',ironNeeded)
  let rawIron = a.count('raw_iron')
  if (ironNeeded > rawIron && m.furnaceLoaded && m.furnace && dist(a.here(),m.furnace)<=4 &&
      (await a.block(m.furnace)).name==='furnace') {
    const {sections}=await a.call('window/view',{target:{pos:m.furnace}})
    rawIron += sections.input.filter(item=>item.name==='raw_iron').reduce((count,item)=>count+item.count,0)
    rawIron += sections.output.filter(item=>item.name==='iron_ingot').reduce((count,item)=>count+item.count,0)
  }
  if (ironNeeded > rawIron) {await a.gather('iron');return false}
  if (a.here()[1]<m.anchor[1]-3) {await climbBackForSupplies(a,m,save,log);return false}
  const fuel = a.count('coal') ? 'coal' : a.count('charcoal') ? 'charcoal' : null
  if (fuel) await a.smelt('raw_iron',fuel,ironNeeded)
  else if (await a.ensurePlanks(Math.ceil(ironNeeded*2/3))) {
    const plank=a.inventory.items.find(item=>item.name.endsWith('_planks'))
    if (plank) await a.smelt('raw_iron',plank.name,ironNeeded)
  }
  return false
}
async function prepareBucket(a,m,save,log) {
  if (a.inventory?.empty_slots===0) return
  if (await prepareIron(a,m,save,log,3)) return craft(a,'bucket')
}

const obsidianPick = tool => /^(diamond|netherite)_pickaxe$/.test(tool || '')
async function prepareObsidianPick(a,m,save,log) {
  if (a.count('diamond')<3) await a.takeStored?.('diamond',3)
  if (a.count('diamond')>=3) {
    if (await a.ensureSticks(2)) await craft(a,'diamond_pickaxe')
    return '用三颗钻石补做黑曜石采集镐'
  }
  if (a.tool('pickaxe')!=='iron_pickaxe') {
    if (await prepareIron(a,m,save,log,3) && await a.ensureSticks(2)) await craft(a,'iron_pickaxe')
    return '先补铁镐以采集备用钻石'
  }
  await a.gather('diamond')
  return '为黑曜石采集镐补充钻石'
}

async function prepareNetherBoots(a,m,save,log) {
  if (a.inventory.armor?.feet?.name==='golden_boots') {
    if (!m.nether.goldBootsForNether) {
      m.nether.goldBootsForNether=true
      save()
      log('出发前已核实穿上金靴')
    }
    return null
  }
  if (a.count('golden_boots') || await a.takeStored?.('golden_boots',1)) {
    await a.equip('golden_boots','feet')
    await a.refresh()
    if (a.inventory.armor?.feet?.name==='golden_boots') {
      m.nether.goldBootsForNether=true
      save()
      log('出发前已核实穿上金靴')
    }
    return '穿上并核实下界用金靴'
  }
  if (a.count('gold_ingot')<4) await a.takeStored?.('gold_ingot',4)
  const missing=4-a.count('gold_ingot')
  if (missing<=0) {
    await craft(a,'golden_boots')
    return '制作下界用金靴'
  }
  const fromNuggets=Math.min(missing,Math.floor(a.count('gold_nugget')/9))
  if (fromNuggets) {
    await craft(a,'gold_ingot',fromNuggets)
    return '把已有金粒合成金锭'
  }
  if (a.count('raw_gold')<missing) await a.takeStored?.('raw_gold',missing)
  if (a.count('raw_gold')<missing) {
    if (m.minePassage?.pos && m.anchor && dist(a.here(),m.anchor)<10) {
      const p=a.here(), destination=[m.minePassage.pos[0],p[1],m.minePassage.pos[2]]
      if (dist(p,destination)>12) {
        try {
          await a.call('move_to',{pos:destination,range:4,timeout:5500,allow_partial:true,stop_on:['hurt','death']})
        } catch(e) {
          if (!['stalled','path_not_found','path_timeout','timeout'].includes(e.code)) throw e
        }
        await a.refresh()
        if (dist(a.here(),p)>1) return '离开基地建筑，向原矿道方向准备金料'
      }
    }
    await a.gather('gold',{recoverDrops:true,officialGold:true})
    return '为下界金靴采集金矿'
  }
  if (a.here()[1]<m.anchor[1]-3) {
    await climbBackForSupplies(a,m,save,log)
    return '带粗金沿矿道返回地面'
  }
  const coal=a.count('coal') ? 'coal' : a.count('charcoal') ? 'charcoal' : null
  const planks=a.inventory.items.filter(item=>item.name.endsWith('_planks'))
    .sort((x,y)=>y.count-x.count)
  const woodNeeded=Math.ceil(missing*2/3)
  if (!coal && planks.reduce((total,item)=>total+item.count,0)<woodNeeded) {
    if (!await a.takeStored?.('coal',1) && !await a.gather('coal',{nearby:true})) {
      const ceiling=await Promise.all([2,3,4,5].map(y=>a.block(add(a.here(),[0,y,0]))))
      if (ceiling.some(block=>dry.test(block.name))) {
        await climbBackForSupplies(a,m,save,log)
        return '沿矿道继续上地面取燃料'
      }
      await a.ensurePlanks(woodNeeded)
    }
    return '为整批粗金备足燃料'
  }
  const units=coal ? missing : Math.min(missing,Math.floor(planks[0].count*1.5))
  await a.smelt('raw_gold',coal || planks[0].name,units)
  return '熔炼制作金靴所需的金锭'
}

async function followKnownQuarry(a,m,search,log,{shortSteps=false}={}) {
  const journal=process.env.MC_NMO_RETURN_JOURNAL
  if (!journal || !m.nether.table && (!m.nether.lavaAdvancement || search.searches<2) ||
      search.quarryFinished || search.quarryBlockedUntil>Date.now()) return false
  if (!search.quarryRoute) {
    try { search.quarryRoute=readObsidianTrail(journal,m.anchor[1]) }
    catch (error) { if (error.code==='ENOENT') return false; throw error }
  }
  const route=search.quarryRoute
  if (route.length<2) return false
  const origin=a.here()
  if (dist(origin,route.at(-1))<=7) {
    search.quarryFinished=true
    return false
  }
  const nearest=route.reduce((best,point,index)=>dist(point,origin)<=dist(route[best],origin)?index:best,0)
  const nearby=dist(route[nearest],origin)<=10
  if (!nearby && dist(origin,route[0])>48) return false
  const join=route[nearby?nearest:0]
  const targets=nearby ? route.slice(nearest+1,nearest+7)
    .filter(point=>dist(point,origin)<=(shortSteps?4:10) && Math.abs(point[1]-origin[1])<=(shortSteps?2:6)) : []
  if (!shortSteps) targets.reverse()
  if (dist(origin,join)>0) targets.push(join)
  let attempts=0
  for (const point of targets) {
    if (nearby) {
      const [floor,body,head]=await Promise.all([-1,0,1].map(y=>a.block(add(point,[0,y,0]))))
      if (!isSafeTravelFloor(floor) || !isDryWalkSpace(body) || !isDryWalkSpace(head)) continue
    }
    if (point!==join && ++attempts>2) continue
    try {
      if (shortSteps && nearby) await a.move(point,0,{localStep:true})
      else await a.move(point,point===join?(nearby?0:3):1)
    } catch (error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    }
    await a.refresh()
    if (dist(a.here(),point)<dist(origin,point)-0.7) {
      log('沿已走矿道接近旧黑曜石采集区 '+a.here().join(','))
      return true
    }
  }
  if (shortSteps && nearby) {
    const down=targets.find(point=>point[1]===origin[1]-1 &&
      Math.abs(point[0]-origin[0])+Math.abs(point[2]-origin[2])===1)
    if (down && await a.stair(down[1],{toward:down,exactLanding:true,exploreIfBlocked:false,avoidBacktrack:true})) {
      log('沿已记录的相邻台阶下到旧矿道 '+down.join(','))
      return true
    }
  }
  if (dist(join,origin)>0) {
    const rise=Math.sign(join[1]-origin[1])
    const steps=sides.flatMap(([x,,z])=>[...new Set([rise,0])].map(y=>add(origin,[x,y,z])))
      .filter(point=>dist(point,join)<dist(origin,join))
      .sort((left,right)=>dist(left,join)-dist(right,join))
    for (const step of steps) {
      if (await cutReturnPassage(a,join,log,'已向旧矿道掘通一格安全通道 ',{exactStep:step})) return true
    }
  } else {
    const next=route[nearest+1]
    if (next && next[1]<origin[1] && await a.stair(next[1],{toward:next,exploreIfBlocked:false})) {
      await a.refresh()
      if (dist(a.here(),next)<dist(origin,next)) {
        log('沿旧矿道台阶前往黑曜石采集区 '+a.here().join(','))
        return true
      }
    }
  }
  search.quarryBlockedUntil=Date.now()+(shortSteps?3000:45000)
  return false
}

async function resumeKnownQuarry(a,m,save,log,search,journal) {
  const recovery=search.quarryRecovery
  if (!recovery.reachedBuildSurface && !recovery.nearEntrance) {
    await followRecordedExit(a,recovery,m.anchor,save,log,journal,'已回到地表，准备复用旧黑曜石矿道',
      {shortClimb:true,allowLocalSurface:true,allowCanopy:true,exploreIfBlocked:false})
    return '先沿实测脚位离开陷入循环的矿道'
  }
  const origin=a.here()
  const quarry=search.quarryRoute
  if (dist(origin,quarry[0])>18 && recovery.entrance) {
    try { await a.move(recovery.entrance,4) }
    catch (error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    }
    await a.refresh()
    if (dist(origin,a.here())>=1) return '在地表接近已走通的黑曜石矿道'
  }
  if (search.quarryBlockedUntil>Date.now()) return '短暂等待重新核对旧矿道脚位'
  if (await followKnownQuarry(a,m,search,log,{shortSteps:true})) {
    recovery.joinAttempts=0
    return '沿原矿道回到已验证的黑曜石采集区'
  }
  if (search.quarryFinished || ++recovery.joinAttempts>=8) {
    delete search.quarryRecovery
    search.quarryRecoveryAfter=Date.now()+120000
    search.searches=0
    return false
  }
  return '重新核对旧黑曜石矿道入口'
}

function repeatedQuarryLanding(journal,origin) {
  const recent=new Map(), now=Date.now()
  for (const line of fs.readFileSync(journal,'utf8').trimEnd().split(/\r?\n/).slice(-3000).reverse()) {
    let entry
    try { entry=JSON.parse(line) } catch { continue }
    if (now-Date.parse(entry.time)>120000) break
    if (entry.kind!=='bot') continue
    const hit=entry.message?.match(/^确认落地水已放出 (-?\d+),(-?\d+),(-?\d+)$/)
    if (!hit || dist(hit.slice(1).map(Number),origin)>12) continue
    const count=(recent.get(hit[0]) ?? 0)+1
    if (count>=3) return true
    recent.set(hit[0],count)
  }
  return false
}

async function pourForObsidian(a,m,save,search,water,lava) {
  const buckets=a.count('water_bucket')
  const result=await a.call('interact',{item:'water_bucket',pos:water,stop_on:['hurt','death']})
  const target=result?.target ?? water
  if ((await a.block(target)).name==='water') {
    search.searches=0
    if (search.quarryBank?.lava.join(',')===lava.join(',')) delete search.quarryBank
    m.nether.waterPlaced={pos:target,lava,started:Date.now()}
    save()
    return true
  }
  await a.refresh()
  if (a.count('water_bucket')<buckets) throw Error('放水后未确认水源格，暂停黑曜石处理')
  return false
}

async function waterFromUpperLedge(a,m,save,search,sources,log) {
  const origin=a.here()
  const failed = search.upperWater ??= new Map()
  for (const {pos:lava} of sources.filter(point=>dist(point.pos,origin)<=7).slice(0,12)) {
    const liveSource = await a.block(lava)
    if (liveSource.name!=='lava' || Number(liveSource.properties?.level)!==0) continue
    const mouth=add(lava,[0,2,0])
    const column=await Promise.all([a.block(mouth),a.block(add(mouth,[0,-1,0]))])
    if (!column.every(block=>AIR.has(block.name))) continue
    for (const dir of sides) {
      for (const length of [1,2]) {
        const water=add(mouth,dir.map(value=>value*length))
        const [cell,support]=await Promise.all([a.block(water),a.block(add(water,[0,-1,0]))])
        if (!AIR.has(cell.name)) break
        if (!dry.test(support.name) || failed.get(water.join(','))>Date.now() ||
            m.nether.waterTried?.[lava.join(',')+'/'+water.join(',')]>Date.now()) continue
        const stands=[origin,...[1,0,2].flatMap(y=>sides.map(([x,,z])=>add(water,[x,y,z])))].filter(pos=>
          pos[1]>=water[1] && dist(pos,water)>0 && (pos[0]-water[0])*dir[0]+(pos[2]-water[2])*dir[2]>=0)
        const aim=add(water,[.5,-.01,.5])
        for (const stand of stands) {
          const eye=add(stand,[.5,1.62,.5])
          if (dist(eye,aim)>4.5 || !await safeStand(a,stand) || !await clearBucketSight(a,eye,aim)) continue
          failed.set(water.join(','),Date.now()+30000)
          try {
            if (dist(stand,a.here())>0) await a.move(stand,0)
            await a.refresh()
            const actualEye=add(a.status.pos,[0,1.62,0])
            if (a.status.in_water || a.status.in_lava || a.status.on_fire ||
                dist(actualEye,aim)>4.5 || !await clearBucketSight(a,actualEye,aim)) return false
            if (await pourForObsidian(a,m,save,search,water,lava)) {
              log('已从上方干燥台阶放水冷却岩浆 '+water.join(','))
              return true
            }
          } catch (error) {
            if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          }
          return false
        }
      }
    }
  }
  return false
}

async function climbToKnownQuarry(a,m,search,log) {
  const journal=process.env.MC_NMO_RETURN_JOURNAL
  if (!journal || !m.nether.lavaAdvancement || !m.anchor || search.searches<3) return false
  if (!search.quarryRoute) {
    try { search.quarryRoute=readObsidianTrail(journal,m.anchor[1]) }
    catch (error) { if (error.code==='ENOENT') return false; throw error }
  }
  const quarry=search.quarryRoute.at(-1)
  if (!quarry || a.here()[1]>=quarry[1]-3) return false
  const climb=search.quarryClimb ??= {}
  if (!climb.returnTrail) log('深层岩浆池暂无安全矿面，沿已走矿道去上层黑曜石采集区')
  return followRecordedExit(a,climb,quarry,()=>{},log,journal,undefined,{requireOpenSurface:false,shortClimb:true})
}

async function openObsidianStand(a, stand, log) {
  const head=add(stand,[0,1,0])
  const [floor,feet,ceiling,...borders]=await Promise.all([
    add(stand,[0,-1,0]),stand,head,...[...sides,[0,1,0]].map(side=>add(head,side)),
  ].map(p=>a.block(p)))
  if (!dry.test(floor.name) || !AIR.has(feet.name) ||
      !/^(?:stone|deepslate|andesite|diorite|granite|tuff|calcite)$/.test(ceiling.name) ||
      !borders.every(block=>dry.test(block.name) || AIR.has(block.name))) return false
  const origin=a.here(), aim=add(head,[.5,.5,.5])
  const accessPoints=[origin,...sides.flatMap(side=>[add(stand,side),add(stand,side.map(value=>2*value))])]
  for (const access of accessPoints) {
    const eye=add(access,[.5,1.62,.5])
    if (dist(eye,aim)>4.5) continue
    const [support,body,above]=await Promise.all([-1,0,1].map(dy=>a.block(add(access,[0,dy,0]))))
    if (!isSafeTravelFloor(support) || !isDryWalkSpace(body) || !isDryWalkSpace(above) ||
        !await clearBucketSight(a,eye,aim)) continue
    try {
      if (dist(access,origin)>0) await a.move(access,0)
      await a.refresh()
      const actualEye=add(a.status.pos,[0,1.62,0])
      if (!a.status.on_ground || a.status.in_water || a.status.in_lava ||
          dist(actualEye,aim)>4.5 || !await clearBucketSight(a,actualEye,aim)) return false
      await a.call('dig',{pos:head,collect:false,stop_on:['hurt','death']})
      if (AIR.has((await a.block(head)).name)) {
        log('已清理黑曜石旁干燥站位的顶板 '+head.join(','))
        return true
      }
    } catch (error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    }
  }
  return false
}

// Open the bank above the lava surface so it cannot spill into the access tunnel.
const quarryRock = block => block.diggable === true && ![true,'true'].includes(block.properties?.waterlogged) &&
  /^(?:stone|deepslate|granite|diorite|andesite|tuff|calcite|clay)$/.test(block.name)
const safeBesideQuarryOpening = block =>
  ![true,'true'].includes(block.properties?.waterlogged) &&
  (AIR.has(block.name) || dry.test(block.name) || ['clay','torch','wall_torch'].includes(block.name))

async function canOpenQuarryBlock(a,eye,pos,block,read) {
  const aim=add(pos,[.5,.5,.5])
  if (!quarryRock(block) || dist(eye,aim)>4.5) return false
  const adjacent=await Promise.all([...sides,[0,1,0]].map(dir=>read(add(pos,dir))))
  return adjacent.every(safeBesideQuarryOpening) && clearBucketSight(a,eye,aim,read)
}

async function canWorkFromSide(a,stand,water,openings,sample) {
  const eye=add(stand,[.5,1.62,.5]),cleared=new Set()
  const read=p=>cleared.has(p.join(',')) ? {name:'air'} : sample(p)
  for (const pos of openings) {
    const block=await read(pos)
    if (AIR.has(block.name)) continue
    if (!await canOpenQuarryBlock(a,eye,pos,block,read)) return false
    cleared.add(pos.join(','))
  }
  const aim=add(water,[.5,-.01,.5])
  return dist(eye,aim)<=4.5 && clearBucketSight(a,eye,aim,read)
}

async function approachQuarryBank(a,m,save,log,search,sources) {
  const origin=a.here(), now=Date.now(), status=a.status
  if (!status.on_ground || status.in_lava || status.in_water || status.on_fire || status.health<12) return false
  const skipped=search.quarrySkipped ??= new Map()
  for (const [key,until] of skipped) if (until<=now) skipped.delete(key)
  const reject=pos=>{skipped.set(pos.join(','),now+90000);delete search.quarryBank;delete search.retrySource}
  let bank=search.quarryBank
  if (!bank) {
    const sampled=new Map()
    const sample=pos=>{
      const key=pos.join(',')
      if (!sampled.has(key)) sampled.set(key,a.block(pos))
      return sampled.get(key)
    }
    const candidates=sources.filter(p=>!skipped.has(p.pos.join(',')))
    if (search.retrySource) candidates.sort((u,v)=>
      Number(v.pos.join(',')===search.retrySource)-Number(u.pos.join(',')===search.retrySource))
    for (const {pos:lava} of candidates.slice(0,8)) {
      const live=await a.block(lava), cap=add(lava,[0,1,0]), top=await a.block(cap)
      if (live.name!=='lava' || Number(live.properties?.level)!==0 || !AIR.has(top.name) && !quarryRock(top)) {
        reject(lava);continue
      }
      const candidates=sides.flatMap(dir=>{
        const water=add(cap,dir),stand=add(water,dir)
        const banks=[{water,stand,side:false}]
        if (dist(origin,lava)<=8) {
          const left=[dir[2],0,-dir[0]],right=left.map(n=>-n)
          for (const pos of [add(water,left),add(water,right),add(stand,dir),add(stand,left),add(stand,right)])
            banks.push({water,stand:pos,side:true})
        }
        return banks
      }).sort((u,v)=>Number(u.side)-Number(v.side) || dist(origin,u.stand)-dist(origin,v.stand))
      for (const {water,stand,side} of candidates) {
        if (skipped.has([lava,water,stand].join('/')) ||
            m.nether.waterTried?.[lava.join(',')+'/'+water.join(',')]>now) continue
        const footing=await Promise.all([water,stand].map(p=>sample(add(p,[0,-1,0]))))
        if (!footing.every(b=>dry.test(b.name))) continue
        const lip=add(water,[0,1,0]),openings=[lip,water,cap]
        const clearance=await Promise.all([stand,add(stand,[0,1,0]),...openings].map(sample))
        if (!clearance.every(b=>AIR.has(b.name) || quarryRock(b))) continue
        if (side && (!footing.every(b=>isSafeTravelFloor(b) && !/_(?:fence|wall|slab|stairs)$/.test(b.name)) ||
            !clearance.slice(0,2).every(b=>AIR.has(b.name)) ||
            !await canWorkFromSide(a,stand,water,openings,sample))) continue
        bank=search.quarryBank={lava,stand,water,openings,side,visited:[],closest:dist(origin,stand),detours:0}
        log('沿安全台阶勘探已核实的岩浆岸 '+stand.join(',')+'，源 '+lava.join(','))
        break
      }
      if (bank) break
      reject(lava)
    }
  }
  if (!bank) return false
  const {lava,stand,water}=bank, live=await a.block(lava)
  if (live.name!=='lava' || Number(live.properties?.level)!==0) {reject(lava);return false}
  const tryAnotherBank=()=>{
    if (dist(origin,lava)>12) {reject(lava);return false}
    search.retrySource=lava.join(',')
    skipped.set([lava,water,stand].join('/'),now+90000)
    delete search.quarryBank
    return true
  }
  if (dist(origin,stand)>0) {
    const rise=Math.sign(stand[1]-origin[1])
    const remaining=dist(origin,stand),near=remaining<=8
    const detourBudget=near ? 4 : 3
    const protectedFloor=new Set([water,stand].map(p=>add(p,[0,-1,0]).join(',')))
    const candidates=sides.flatMap(dir=>[0,1,-1].map(dy=>{
      const step=add(add(origin,dir),[0,dy,0]),distance=dist(step,stand)
      const direct=(dy===0 || dy===rise) && distance<=remaining+.01
      return {step,distance,direct}
    })).filter(({step,direct,distance})=>!bank.visited.includes(step.join(',')) &&
      (distance<bank.closest-.01 || bank.detours<detourBudget && (direct || distance<=bank.closest+2)))
      .sort((u,v)=>Number(v.direct)-Number(u.direct) || u.distance-v.distance)
    for (const {step,direct} of candidates) {
      const clearance=[step,add(step,[0,1,0])]
      if (step[1]>origin[1]) clearance.push(add(origin,[0,2,0]))
      if (step[1]<origin[1]) clearance.push(add(step,[0,2,0]))
      if (clearance.some(p=>protectedFloor.has(p.join(',')))) continue
      // When still far from the bank, only detour through existing headroom.
      if (!direct && !near && !(await Promise.all(clearance.map(p=>a.block(p)))).every(isDryWalkSpace)) continue
      if (await cutReturnPassage(a,stand,log,'沿岩浆岸外围安全开路 ',{exactStep:step})) {
        bank.visited.push(origin.join(','))
        const distance=dist(step,stand)
        bank.detours=distance<bank.closest-.01 ? 0 : bank.detours+1
        bank.closest=Math.min(bank.closest,distance)
        return true
      }
    }
  } else if (await safeStand(a,stand)) {
    if (bank.side) {
      await a.refresh()
      if (dist(a.here(),stand)>0 || !a.status.on_ground || a.status.in_water || a.status.in_lava ||
          a.status.on_fire || a.status.health<12) return tryAnotherBank()
    }
    const eye=add(a.status.pos || add(origin,[.5,0,.5]),[0,1.62,0])
    for (const pos of bank.openings) {
      const block=await a.block(pos)
      if (AIR.has(block.name)) continue
      if (!await canOpenQuarryBlock(a,eye,pos,block,p=>a.block(p))) return tryAnotherBank()
      const receipt=await a.call('dig',{pos,collect:false,stop_on:['hurt','death']})
      if (receipt.interrupted_by) throw Object.assign(Error('岩浆岸开口中断'),{code:'movement_interrupted'})
      if (!AIR.has((await a.block(pos)).name)) return tryAnotherBank()
      return true
    }
    const aim=add(water,[.5,-.01,.5])
    if (dist(eye,aim)<=4.5 && await clearBucketSight(a,eye,aim) &&
        await pourForObsidian(a,m,save,search,water,lava)) {
      delete search.quarryBank
      return true
    }
  }
  return tryAnotherBank()
}

const failedWaterSteps = new WeakMap()
const waterStepKey=(p,next)=>p.join(',')+'/'+next.join(',')

async function approachDryScoop(a,source,read,blocked,log) {
  const origin=a.here(), cap=add(source,[0,1,0]), aim=add(source,[.5,.85,.5])
  const lid=await read(cap)
  if (a.status.in_water || !a.status.on_ground || Math.abs(origin[1]-cap[1])>1 || !quarryRock(lid)) return false
  const shores=sides.map(dir=>add(cap,dir)).sort((p,q)=>dist(origin,p)-dist(origin,q))
  for (const shore of shores) {
    if (dist(shore,origin)>8 || !isSafeTravelFloor(await read(add(shore,[0,-1,0])))) continue
    const stand=add(shore,[.5,1.62,.5]), cleared=[shore,add(shore,[0,1,0])]
    const atShore=p=>cleared.some(q=>dist(p,q)===0)?{name:'air'}:read(p)
    const top=add(cap,[0,1,0]), openings=[]
    const opened=p=>openings.some(q=>dist(q,p)===0)?{name:'air'}:atShore(p)
    if (!await canOpenQuarryBlock(a,stand,cap,lid,atShore)) {
      if (!await canOpenQuarryBlock(a,stand,top,await read(top),atShore)) continue
      openings.push(top)
      if (!await canOpenQuarryBlock(a,stand,cap,lid,opened)) continue
    }
    openings.push(cap)
    if (!await clearBucketSight(a,stand,aim,opened,waterScoopSight)) continue
    if (dist(origin,shore)===0) {
      const pos=openings[0], eye=add(a.status.pos,[0,1.62,0])
      if (!await canOpenQuarryBlock(a,eye,pos,await a.block(pos),p=>a.block(p))) continue
      const result=await a.call('dig',{pos,collect:false,stop_on:['hurt','death']})
      if (result.interrupted_by) throw Object.assign(Error('干岸取水口开挖中断'),{code:'movement_interrupted'})
      if (!AIR.has((await a.block(pos)).name)) return false
      log('已从干岸清开取水口 '+pos.join(','))
      await a.refresh()
      await fillBucket(a,log,{source,moveLimit:0})
      return true
    }
    const seen=new Set([origin.join(',')]), queue=[{p:origin,step:null}]
    for (let i=0;i<queue.length && i<80;i++) {
      const {p,step}=queue[i]
      if (dist(p,shore)===0) {
        if (await cutReturnPassage(a,shore,log,'沿水面上方干岸接近取水口 ',{exactStep:step})) return true
        blocked.set(waterStepKey(origin,step),Date.now()+15000)
        break
      }
      const toward=Math.sign(shore[1]-p[1])
      for (const dir of sides) for (const dy of toward?[toward,0]:[0]) {
        const next=add(add(p,dir),[0,dy,0]),key=next.join(',')
        if (seen.has(key) || dist(next,shore)>=dist(p,shore) || dist(next,cap)===0 ||
            blocked.has(waterStepKey(p,next)) || !isSafeTravelFloor(await read(add(next,[0,-1,0])))) continue
        const volume=[next,add(next,[0,1,0])]
        if (dy) volume.push(add(dy>0?p:next,[0,2,0]))
        let safe=true
        for (const opening of volume) {
          const block=await read(opening)
          if (isDryWalkSpace(block)) continue
          if (opening[1]<cap[1] || !quarryRock(block) ||
              !(await Promise.all([...sides,[0,1,0]].map(dir=>read(add(opening,dir))))).every(safeBesideQuarryOpening)) {
            safe=false
            break
          }
        }
        if (!safe) continue
        seen.add(key)
        queue.push({p:next,step:step||next})
      }
    }
  }
  return false
}

// In running water an idle decision interval can undo a whole block of progress.
// Follow the checked lane with short controls and fresh positions between pulses.
async function walkQuarryWater(a,route,source,log,blocked) {
  const health=a.status.health
  for (const next of route) {
    const from=a.here(), wet=flowingWater(await a.block(next))
    if (!wet || next[1]!==from[1]) {
      try { await a.move(next,0,{localStep:true}) }
      catch (error) { if (!['path_not_found','stalled','move_unconfirmed','path_timeout'].includes(error.code)) throw error }
      await a.refresh()
      if (dist(a.here(),next)!==0) blocked.set(waterStepKey(from,next),Date.now()+15000)
      return {advanced:dist(a.here(),from)>0}
    }
    let closest=Infinity, stagnant=0
    for (let pulse=0;pulse<18;pulse++) {
      const actual=a.status, cell=a.here()
      if (actual.health<health || actual.in_lava || actual.on_fire || actual.submerged || actual.nearest_hostile?.dist<=8 ||
          (dist(from,cell)>0 && dist(next,cell)>0)) return {advanced:false}
      const [floor,body,head]=await Promise.all([-1,0,1].map(y=>a.block(add(next,[0,y,0]))))
      if (!isSafeTravelFloor(floor) || !(isDryWalkSpace(body)||flowingWater(body)) || !isDryWalkSpace(head)) return {advanced:false}
      if (dist(actual.pos,source)<=3.4 && await fillBucket(a,log,{source,moveLimit:0})) return {advanced:true}
      const dx=next[0]+.5-actual.pos[0], dz=next[2]+.5-actual.pos[2], left=Math.hypot(dx,dz)
      if (left<.38 && dist(cell,next)===0) break
      if (left<closest-.08) { closest=left; stagnant=0 }
      else if (++stagnant>=4) break
      const receipt=await a.call('control',{forward:true,jump:false,sprint:actual.food>6,
        yaw:Math.atan2(-dx,-dz),ms:Math.min(420,Math.max(210,Math.round(left*420))),stop_on:['hurt','death']})
      if (receipt.interrupted_by) throw Object.assign(Error('浅水取水途中受伤'),{code:'movement_interrupted'})
      await a.refresh()
    }
    if (a.status.health<health || a.status.submerged || a.status.in_lava || a.status.on_fire ||
        a.status.nearest_hostile?.dist<=8 || dist(a.here(),next)>0) {
      blocked.set(waterStepKey(from,next),Date.now()+15000)
      return {advanced:false}
    }
  }
  return {atStand:true}
}

// A low ceiling may be mined only if removing that block gives a clear shot.
async function approachQuarryWater(a,source,log) {
  const origin=a.here(), cap=add(source,[0,1,0]), aim=add(source,[.5,.85,.5])
  if (!a.status.pos || !(a.status.on_ground || a.status.in_water && a.status.pos[1]-origin[1]<.65) ||
      a.status.submerged || a.status.in_lava || a.status.on_fire ||
      a.status.health<12 || a.status.nearest_hostile?.dist<=8 || dist(origin,source)>10) return false
  const cache=new Map(),read=p=>{
    const key=p.join(',')
    if (!cache.has(key)) cache.set(key,a.block(p))
    return cache.get(key)
  }
  const wet=await read(source)
  if (wet.name!=='water' || Number(wet.properties?.level)!==0) return false
  const [ground,body,head]=await Promise.all([-1,0,1].map(y=>read(add(origin,[0,y,0]))))
  if (!isSafeTravelFloor(ground) || !isDryWalkSpace(head) ||
      !(isDryWalkSpace(body) || flowingWater(body) && a.status.in_water && a.status.submerged===false)) return false
  const lid=await read(cap)
  const afterOpening=p=>dist(p,cap)===0 ? {name:'air'} : read(p)
  const blocked=failedWaterSteps.get(a) || new Map()
  failedWaterSteps.set(a,blocked)
  for (const [key,until] of blocked) if (until<=Date.now()) blocked.delete(key)
  if (await approachDryScoop(a,source,read,blocked,log)) return true
  const seen=new Set([origin.join(',')]), queue=[{p:origin,route:[]}]
  for (let i=0;i<queue.length && i<120;i++) {
    const {p,route}=queue[i]
    const feet=route.length ? add(p,[.5,0,.5]) : a.status.pos, eye=add(feet,[0,1.62,0])
    if (dist(feet,source)<=3.4 && dist(eye,aim)<=4.5) {
      const visible=await clearBucketSight(a,eye,aim,read,waterScoopSight)
      const canOpen=!visible && dist(p,cap)>0 && dist(add(p,[0,-1,0]),cap)>0 &&
        dist(feet,cap)<=3.8 && await canOpenQuarryBlock(a,eye,cap,lid,read) &&
        await clearBucketSight(a,eye,aim,afterOpening,waterScoopSight)
      if ((visible && route.length) || canOpen) {
        if (route.length) {
          const reached=await walkQuarryWater(a,route,source,log,blocked)
          if (!reached.atStand) return reached.advanced
        }
        if (await fillBucket(a,log,{source,moveLimit:0})) return true
        const actual=a.here(), actualEye=add(a.status.pos,[0,1.62,0])
        const afterActualOpening=p=>dist(p,cap)===0 ? {name:'air'} : a.block(p)
        if (!canOpen || dist(actual,cap)===0 || dist(add(actual,[0,-1,0]),cap)===0 || dist(a.status.pos,cap)>3.8 ||
            !await canOpenQuarryBlock(a,actualEye,cap,await a.block(cap),p=>a.block(p)) ||
            !await clearBucketSight(a,actualEye,aim,afterActualOpening,waterScoopSight)) return false
        const receipt=await a.call('dig',{pos:cap,collect:false,stop_on:['hurt','death']})
        if (receipt.interrupted_by) throw Object.assign(Error('开取水口中断'),{code:'movement_interrupted'})
        if (!AIR.has((await a.block(cap)).name)) return false
        log('已安全清除水源上方遮挡 '+cap.join(','))
        await a.refresh()
        await fillBucket(a,log,{source,moveLimit:0})
        return true
      }
    }
    for (const dir of sides) {
      for (const dy of [0,1,-1]) {
        const next=add(p,[dir[0],dy,dir[2]]), key=next.join(',')
        if (seen.has(key) || blocked.has(waterStepKey(p,next)) || dist(next,source)>10 ||
            dist(next,origin)>8 || Math.abs(next[1]-source[1])>2) continue
        const [floor,body,head]=await Promise.all([-1,0,1].map(y=>read(add(next,[0,y,0]))))
        if (!isSafeTravelFloor(floor) || !(isDryWalkSpace(body) || flowingWater(body)) || !isDryWalkSpace(head)) continue
        if (dy && !isDryWalkSpace(await read(add(dy>0?p:next,[0,2,0])))) continue
        if (flowingWater(body)) {
          const edges=await Promise.all(sides.map(offset=>read(add(next,offset))))
          if (edges.some(block=>/lava|magma|fire|bubble_column/.test(block.name))) continue
        }
        seen.add(key)
        queue.push({p:next,route:[...route,next]})
      }
    }
  }
  return false
}

async function openLevelLavaFooting(a, source, visited, log) {
  const origin = a.here()
  if (!source || !a.status.on_ground || a.status.in_water || a.status.in_lava ||
      a.status.on_fire || a.status.health<12 || a.status.nearest_hostile?.dist<=8 ||
      origin[1]-source[1]<1 || origin[1]-source[1]>2 || dist(origin,source)>8) return false
  const candidates = sides.map(side=>add(origin,side))
    .filter(step=>dist(step,source)<dist(origin,source) &&
      (step[0]!==source[0] || step[2]!==source[2]) &&
      !visited.some(pos=>dist(pos,step)===0))
    .sort((left,right)=>dist(left,source)-dist(right,source))
  for (const step of candidates) {
    const floor = await a.block(add(step,[0,-1,0]))
    const bridge = AIR.has(floor.name)
    if (!bridge && !isSafeTravelFloor(floor)) continue
    if (bridge) {
      const [feet,head] = await Promise.all([a.block(step),a.block(add(step,[0,1,0]))])
      if (!isDryWalkSpace(feet) || !isDryWalkSpace(head)) continue
    }
    const label = bridge ? '已垫块并站稳，沿同层接近岩浆源 ' : '已开通干燥同层落脚点 '
    if (await cutReturnPassage(a,source,log,label,{exactStep:step,bridgeFloor:bridge})) return true
  }
  return false
}

async function convertObsidian(a, m, save, log, lavaOnly=false, bucketApproach, lavaProbe, nearbyLava) {
  if (m.nether.waterPlaced) {
    const saved=m.nether.waterPlaced
    const job=Array.isArray(saved) ? {pos:saved} : saved
    const p=job.pos
    if (job.lava && (await a.block(job.lava)).name==='lava' && Date.now() - job.started < 4500) return
    const placement=await a.block(p)
    if (placement.name==='water' && Number(placement.properties?.level ?? 0)===0) {
      const recovered=await fillBucket(a,log,{source:p,radius:6,moveLimit:2,moveRise:2})
      if (!recovered) {
        job.scoopAttempts=(job.scoopAttempts || 0)+1
        job.firstAttempt ??= Date.now()
        const moved=!a.count('water_bucket') && await approachQuarryWater(a,p,log)
        if (moved || job.scoopAttempts<4 || Date.now()-job.firstAttempt<12000) {
          m.nether.waterPlaced=job
          save()
          return
        }
        log('当前放水点无法安全收回，改找其他可达水源 '+p.join(','))
        m.nether.quarryWaterRetry={pos:p,after:Date.now()+15000}
      }
    }
    await a.refresh()
    if (job.lava && (await a.block(job.lava)).name==='lava') {
      const tried = m.nether.waterTried ??= {}
      tried[job.lava.join(',') + '/' + p.join(',')] = Date.now() + 30000
      for (const [key,expiry] of Object.entries(tried)) if (expiry < Date.now()) delete tried[key]
    }
    delete m.nether.waterPlaced
    save()
    return
  }
  if (!lavaOnly) {
    if (a.inventory?.empty_slots===0 && !a.count('obsidian')) return '先清出黑曜石拾取空位'
    if (await a.recoverValuableDrops?.({target:a.here(),names:['obsidian'],quick:true})) return '追回就近掉落的黑曜石'
    if (!obsidianPick(a.tool('pickaxe'))) return prepareObsidianPick(a,m,save,log)
  }
  const search = lavaSearches.get(m) ?? { failed: new Map(), searches: 0 }
  lavaSearches.set(m, search)
  if (!lavaOnly && a.count('water_bucket') && search.quarryBank &&
      await approachQuarryBank(a,m,save,log,search,[])) {
    return '沿已核实岩浆源的干岸路线采集黑曜石'
  }
  const returnJournal=process.env.MC_NMO_RETURN_JOURNAL
  if (!lavaOnly && returnJournal && !search.quarryRecovery && !(search.quarryRecoveryAfter>Date.now()) &&
      m.anchor && a.here()[1]>=m.anchor[1]-8 && a.count('obsidian')>0 &&
      repeatedQuarryLanding(returnJournal,a.here())) {
    const quarry=readObsidianTrail(returnJournal,m.anchor[1])
    if (quarry.length>=2 && dist(a.here(),quarry[0])<=18) {
      search.quarryRoute=quarry
      search.quarryFinished=false
      delete search.quarryBlockedUntil
      search.quarryRecovery={nearEntrance:true,joinAttempts:0}
      log('旧矿道入口反复触发落地水，改走已核对的短段脚位')
    }
  }
  if (!lavaOnly && search.quarryRecovery && returnJournal) {
    const resumed=await resumeKnownQuarry(a,m,save,log,search,returnJournal)
    if (resumed) return resumed
  }
  const now = Date.now()
  for (const [key, failure] of search.failed) if (failure.until<=now) search.failed.delete(key)
  const origin = a.here()
  const recentLavaFeet = lavaOnly ? (search.lavaSearchTrail ??= []) : []
  if (lavaOnly && !recentLavaFeet.some(pos=>dist(pos,origin)===0)) {
    recentLavaFeet.push(origin)
    if (recentLavaFeet.length>48) recentLavaFeet.shift()
  }
  const sameLevel = pos => Math.abs(pos[1]-origin[1])<=10
  const approachBlocked = pos => {
    const failed = search.failed.get(pos.join(','))
    return failed && dist(pos,origin)>failed.distance-4
  }
  const blockApproach = pos => search.failed.set(pos.join(','),{until:Date.now()+90000,distance:dist(pos,origin)})
  let approach=bucketApproach
  const rememberApproach = pos => {
    if (!approach || dist(pos,origin)<dist(approach,origin)) approach=pos
  }
  const natural = (lavaOnly ? [] : await a.find(['obsidian'],24,16))
    .filter(point=>sameLevel(point.pos) && dist(point.pos,origin)<=24)
  const lowStands = []
  const touchingSources=new Map()
  let miningAttempts = 0
  for (const point of natural) {
    const faces=[...sides,[0,1,0],[0,-1,0]].map(d=>add(point.pos,d))
    const neighbors=await Promise.all(faces.map(p=>a.block(p)))
    if (neighbors.some(b => /^lava$|fire|magma/.test(b.name))) {
      neighbors.forEach((b,i)=>{
        if (b.name==='lava' && Number(b.properties?.level)===0)
          touchingSources.set(faces[i].join(','),{pos:faces[i]})
      })
      continue
    }
    if (miningAttempts>=2) continue
    const stands = sides.flatMap(([x,,z])=>[add(point.pos,[x,0,z]),add(point.pos,[x,1,z])])
      .sort((u,v)=>u[1]-v[1] || dist(u,origin)-dist(v,origin))
    for (const stand of stands) {
      if (!await safeStand(a,stand,true)) {
        if (!approachBlocked(stand)) lowStands.push(stand)
        continue
      }
      rememberApproach(stand)
      if (approachBlocked(stand)) continue
      if (miningAttempts>=2) break
      miningAttempts++
      try {
        await a.move(stand,0)
        await a.refresh()
        if (dist(a.here(),stand)!==0 || a.status.on_ground===false ||
            a.status.in_water || a.status.in_lava || a.status.on_fire) {
          blockApproach(stand)
          continue
        }
        await a.equip(a.tool('pickaxe'))
        const before = a.count('obsidian')
        const result = await a.call('dig',{pos:point.pos,collect:true,timeout:20000,stop_on:['hurt','death']})
        if (result.interrupted_by) throw Object.assign(Error('黑曜石采集中断'),{code:'movement_interrupted'})
        await a.refresh()
        if (a.count('obsidian') === before)
          await a.recoverValuableDrops({target:point.pos,names:['obsidian'],preferStand:true})
        if (a.count('obsidian') > before) search.searches = 0
        return
      } catch (error) {
        if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
        blockApproach(stand)
      }
    }
  }
  if (a.count('obsidian')===13 && a.status.health>=16 && a.status.on_ground && !a.status.in_water &&
      !a.status.in_lava && !a.status.on_fire && !(a.status.nearest_hostile?.dist<=8)) {
    for (const stand of lowStands.slice(0,8)) {
      if (await openObsidianStand(a,stand,log)) return
      blockApproach(stand)
    }
  }
  if (!lavaOnly && a.count('obsidian')===13) {
    const action=await castLastObsidian(a,m.nether,save,log)
    if (action) return action
  }
  if (!lavaOnly && !a.count('water_bucket')) {
    if (!a.count('bucket')) return prepareBucket(a,m,save,log)
    let nearby
    if (!await fillBucket(a,log,{onSource:p=>{
      if (!nearby && dist(a.here(),p)<=10 && Math.abs(a.here()[1]-p[1])<=2) nearby=p
    }})) {
      const retry=m.nether.quarryWaterRetry
      if (nearby && (!retry || dist(nearby,retry.pos)>0 || Date.now()>=retry.after) &&
          await approachQuarryWater(a,nearby,log)) {
        m.nether.waterPlaced={pos:nearby,firstAttempt:Date.now()}
        delete m.nether.quarryWaterRetry
        save()
        return '沿安全站位重新接近矿场水源'
      }
      return a.explore()
    }
    return
  }
  const pool=!lavaOnly ? [...touchingSources.values()].filter(p=>dist(p.pos,origin)<=16)
    .sort((u,v)=>dist(u.pos,origin)-dist(v.pos,origin)) : []
  const found=lavaOnly ? [] : await findLavaSources(a,56,48)
  const others=found.filter(p=>!pool.some(q=>dist(p.pos,q.pos)===0))
  async function useOpenBanks(sources) {
    let tries=0
    for (const lava of sources) {
      if (!sameLevel(lava.pos) || dist(lava.pos,origin)>56) continue
      const liveSource = await a.block(lava.pos)
      if (liveSource.name!=='lava' || Number(liveSource.properties?.level)!==0 ||
          !AIR.has((await a.block(add(lava.pos,[0,1,0]))).name)) continue
      for (const direction of sides) {
        const support=add(lava.pos,direction), water=add(support,[0,1,0]), stand=add(water,direction)
        if (m.nether.waterTried?.[lava.pos.join(',') + '/' + water.join(',')] > Date.now()) continue
        if (!dry.test((await a.block(support)).name) ||
            !AIR.has((await a.block(water)).name) || !await safeStand(a,stand)) continue
        rememberApproach(stand)
        if (approachBlocked(stand)) continue
        if (++tries > 3) return false
        try {
          if (dist(a.here(),stand)>0) await a.move(stand,0)
        } catch (error) {
          if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
          blockApproach(stand)
          continue
        }
        if (await pourForObsidian(a,m,save,search,water,lava.pos)) return true
        blockApproach(stand)
      }
    }
    return !lavaOnly && waterFromUpperLedge(a,m,save,search,sources,log)
  }
  if (pool.length) {
    if (await useOpenBanks(pool)) return
    const active=search.quarryBank
    const paused=active && !pool.some(p=>dist(p.pos,active.lava)<=2) ? active : null
    if (paused) delete search.quarryBank
    if (await approachQuarryBank(a,m,save,log,search,pool)) return '先冷却紧邻黑曜石的岩浆源'
    if (paused) search.quarryBank=paused
  }
  if (await useOpenBanks(others)) return
  if (!lavaOnly && natural.length && (search.quarryBank || search.searches>=2) &&
      (!approach || approachBlocked(approach)) && await approachQuarryBank(a,m,save,log,search,others))
    return '沿已核实岩浆源的干岸路线采集黑曜石'
  if (!lavaOnly && search.quarryClimb && await climbToKnownQuarry(a,m,search,log))
    return '沿已走矿道前往上层黑曜石采集区'
  if (!lavaOnly && !approach && await followKnownQuarry(a,m,search,log)) return '沿已走矿道前往黑曜石采集区'
  search.searches++
  if (lavaOnly && (!approach || approach[1]!==origin[1]) &&
      await openLevelLavaFooting(a,nearbyLava,recentLavaFeet,log)) return
  let repeatedLavaApproach = false
  if (lavaOnly && !approach && lavaProbe) {
    if (origin[1]>lavaProbe[1] && await a.stair(lavaProbe[1],{toward:lavaProbe,exploreIfBlocked:false})) {
      const probeKey = lavaProbe.join(',')
      if (search.lavaProbe !== probeKey) {
        search.lavaProbe = probeKey
        log('向已复核岩浆源外围下探 '+probeKey)
      }
      return
    }
    if (origin[1]===lavaProbe[1] && dist(origin,lavaProbe)>1) {
      const nextSteps = sides.map(side=>add(origin,side))
        .filter(step=>dist(step,lavaProbe)<dist(origin,lavaProbe))
        .sort((left,right)=>dist(left,lavaProbe)-dist(right,lavaProbe))
      for (const step of nextSteps) {
        if (recentLavaFeet.some(pos=>dist(pos,step)===0)) {
          repeatedLavaApproach = true
          continue
        }
        if (await cutReturnPassage(a,lavaProbe,log,'沿岩浆源外围掘通一格 ',{exactStep:step})) return
      }
    }
  }
  if (!lavaOnly && !search.quarryClimb && await climbToKnownQuarry(a,m,search,log))
    return '沿已走矿道前往上层黑曜石采集区'
  if (!lavaOnly && !natural.length && (search.quarryBank || search.searches>=3) &&
      (!approach || approachBlocked(approach)) && await approachQuarryBank(a,m,save,log,search,others))
    return '沿已核实岩浆源的干岸路线采集黑曜石'
  if (!lavaOnly && search.searches>=6 && origin[1]<=14 && a.status.on_ground &&
      !a.status.in_water && !a.status.in_lava && !a.status.on_fire) {
    const deeper = (await findLavaSources(a,48,24)).find(({pos})=>
      origin[1]-pos[1]>=12 && Math.hypot(origin[0]-pos[0],origin[2]-pos[2])<=28)
    if (deeper) {
      const source=await a.block(deeper.pos)
      if (source.name==='lava' && Number(source.properties?.level)===0) {
        const [x,y,z]=deeper.pos
        const dx=origin[0]-x, dz=origin[2]-z
        const probe = Math.abs(dx)>=Math.abs(dz) ? [x+6*(Math.sign(dx)||1),y+6,z] :
          [x,y+6,z+6*Math.sign(dz)]
        if (await a.stair(probe[1],{toward:probe,exploreIfBlocked:false,avoidBacktrack:true})) {
          if (search.deepQuarryProbe!==probe.join(',')) {
            search.deepQuarryProbe=probe.join(',')
            log('同层找不到安全矿面，向赛事接口找到的深层岩浆外围下探 '+probe.join(','))
          }
          return '向已核实的深层岩浆外围下探'
        }
        const visited=search.deepQuarryDetour ??= []
        const steps=sides.flatMap(side=>[0,-1,1].map(dy=>add(add(origin,side),[0,dy,0])))
          .filter(point=>!visited.some(used=>dist(point,used)===0))
          .sort((left,right)=>dist(left,probe)-dist(right,probe))
        for (const step of steps) {
          if (await cutReturnPassage(a,probe,log,'深层岩浆外围台阶不通，沿有支撑的干侧路绕行 ',
            {exactStep:step,bridgeFloor:true})) {
            if (!visited.some(used=>dist(used,origin)===0)) visited.push(origin)
            if (visited.length>24) visited.shift()
            return '沿有支撑的干侧路接近深层岩浆'
          }
        }
      }
    }
  }
  if (!lavaOnly && returnJournal && search.searches>=12 && origin[1]<=14 && m.anchor &&
      !(search.quarryRecoveryAfter>Date.now())) {
    const quarry=readObsidianTrail(returnJournal,m.anchor[1])
    if (quarry.length>=2 && dist(origin,quarry.at(-1))>20) {
      const entrance=readTrail(returnJournal).find(point=>point[1]>=m.anchor[1]-3 && dist(point,quarry[0])<=20)
      search.quarryRoute=quarry
      search.quarryFinished=false
      delete search.quarryBlockedUntil
      search.quarryRecovery={ entrance, joinAttempts:0 }
      log('黑曜石新矿道反复无进展，先退出后复用已走通的采集路线')
      return resumeKnownQuarry(a,m,save,log,search,returnJournal)
    }
  }
  if (lavaOnly && !approach && !lavaProbe) {
    const cached=search.distantBank
    if (!cached || Date.now()>=cached.until || dist(origin,cached.origin)>=8) {
      const sources=await findLavaSources(a,128,12)
      search.distantBank={origin:[...origin],until:Date.now()+12000}
      for (const {pos} of sources.filter(hit=>dist(origin,hit.pos)>48).slice(0,4)) {
        const banks=sides.map(side=>add(pos,[side[0],1,side[2]])).sort((l,r)=>dist(l,origin)-dist(r,origin))
        for (const bank of banks) {
          if (!await safeStand(a,bank,true)) continue
          search.distantBank.pos=bank
          break
        }
        if (search.distantBank.pos) break
      }
    }
    if (search.distantBank.pos && !approachBlocked(search.distantBank.pos)) approach=search.distantBank.pos
  }
  if (!approach && search.searches === 3) log('附近未找到同层安全岩浆口，沿台阶下降并逐层复查')
  if (bucketApproach || lavaOnly && approach || search.searches >= 3) {
    const targetY = approach ? (lavaOnly ? approach[1] : Math.min(11,approach[1]))
      : lavaOnly && search.searches>=6 ? -54 : 11
    const needsStep = a.here()[1]>targetY || lavaOnly && approach && a.here()[1]<targetY
    if (needsStep &&
        await a.stair(targetY,{toward:approach,exploreIfBlocked:false})) return
    const progress = lavaOnly ? lavaShoreProgress : '已向黑曜石采集点掘通一格安全通道 '
    const levelBucketApproach = lavaOnly && approach?.[1]===origin[1]
    if (approach && await cutReturnPassage(a,approach,log,progress,{bridgeFloor:levelBucketApproach})) {
      if (lavaOnly && bucketApproach) search.bucketRoute={shore:approach,remaining:3,until:Date.now()+30000}
      return
    }
  }
  if (lavaOnly && origin[1] < (m.anchor?.[1] ?? 64) - 8) {
    const previous = search.lavaStall
    const attempts = previous && dist(origin,previous.pos)===0 ? previous.attempts+1 : 1
    search.lavaStall = { pos:origin, attempts }
    if (repeatedLavaApproach || !approach && origin[1]<=-54 || attempts>=3) {
      const destination = approach ?? lavaProbe
      if (repeatedLavaApproach || attempts===3)
        log('原岩浆进路重复或受阻，尝试从干燥脚位绕行 '+origin.join(','))
      const exits = sides.map(side=>add(origin,side))
        .filter(next=>!recentLavaFeet.some(pos=>dist(pos,next)===0))
        .sort((left,right)=>destination ? dist(left,destination)-dist(right,destination) :
          dist(right,m.anchor ?? origin)-dist(left,m.anchor ?? origin))
      for (const next of exits) {
        if (await cutReturnPassage(a,next,log,'岩浆搜索台阶受阻，沿干燥侧壁开路 ',
          {exactStep:next,allowSupportedGravel:attempts>=3})) return
      }
      const journal = process.env.MC_NMO_RETURN_JOURNAL
      if (attempts>=3 && journal && a.status.on_ground && !a.status.in_water && !a.status.in_lava &&
          !a.status.on_fire && !(a.status.nearest_hostile?.dist<=10)) {
        const used = search.lavaRetreats ??= new Set()
        const feet = readTrail(journal).slice(-200).reverse().filter(point=>point[1]>origin[1] &&
          point[1]<=origin[1]+4 && dist(point,origin)<=7 && !used.has(point.join(',')))
        for (const point of feet.slice(0,8)) {
          const [floor,body,head] = await Promise.all([-1,0,1].map(y=>a.block(add(point,[0,y,0]))))
          if (!isSafeTravelFloor(floor) || !dry.test(floor.name) ||
              !isDryWalkSpace(body) || !isDryWalkSpace(head)) continue
          used.add(point.join(','))
          try {
            await a.move(point,0)
          } catch (error) {
            if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          }
          await a.refresh()
          if (dist(a.here(),origin)>=1) {
            log('岩浆进路受阻，已回退到干燥旧脚位 '+a.here().join(','))
            return
          }
        }
      }
    }
  }
  return a.explore()
}
async function lavaBucketStep(a,m,save,log) {
  const n=m.nether
  if (!lavaChecked.has(a) || a.count('lava_bucket')) {
    const {advancements}=await a.call('advancements',{status:'completed',include_recipes:false,ids:[LAVA_ADVANCEMENT]})
    lavaChecked.add(a)
    if (advancements.some(item=>item.id===LAVA_ADVANCEMENT)) {
      n.lavaAdvancement=true
      delete n.lavaTask
      save()
      log('服务端已确认进度：热腾腾的')
      return '已获得热腾腾的'
    }
    if (a.count('lava_bucket')) return '等待服务端确认热腾腾的'
  }
  if (!n.lavaTask) { n.lavaTask=true; save() }
  if (n.waterPlaced) {
    await convertObsidian(a,m,save,log,true)
    return '先收回放出的水'
  }
  if (!a.count('bucket')) {
    await prepareBucket(a,m,save,log)
    return a.count('water_bucket') ? '保留水桶，准备另一只空桶装岩浆' : '准备用于装岩浆的空桶'
  }
  if (a.inventory?.empty_slots===0 && a.count('bucket')>1) return '先腾出岩浆桶空位'
  const health=a.status.health
  const origin=a.here()
  const search = lavaSearches.get(m)
  const route = search?.bucketRoute
  if (route) {
    if (route.remaining && route.until>Date.now() && origin[1]===route.shore[1] &&
        dist(origin,route.shore)>2 && await cutReturnPassage(a,route.shore,log,lavaShoreProgress)) {
      route.remaining--
      return '沿已确认的干岸路线前进'
    }
    delete search.bucketRoute
  }
  let shore, probe, nearbyLava
  const filled=await fillBucket(a,log,{fluid:'lava',radius:48,moveRadius:20,moveRise:5,moveLimit:1,
    onApproach:stand=>{shore=stand},
    onSource: source => {
      const [x,y,z]=source
      const dx=origin[0]-x, dz=origin[2]-z
      const distance = Math.hypot(dx,dz)
      const above = origin[1]-y
      if (!nearbyLava && above>=1 && above<=2 && dist(origin,source)<=8) nearbyLava=source
      const near = distance<7
      const offset = near ? 4 : 6
      const height = near ? 2 : 5
      if (probe || above<height || distance<offset) return
      const next = Math.abs(dx)>=Math.abs(dz)
        ? [x+offset*Math.sign(dx),y+height,z] : [x,y+height,z+offset*Math.sign(dz)]
      if (dist(origin,next)>1) probe=next
    }})
  if (!filled && !(a.status.health<health))
    await convertObsidian(a,m,save,log,true,shore,probe,nearbyLava)
  return '从干燥岸边装一桶岩浆'
}
async function portalSite(a, anchor) {
  for(const [x,z] of [[8,0],[0,8],[-8,0],[0,-8],[10,5],[-10,-5],[-10,5],[10,-5],[12,0],[-12,0]]) {
    for (const y of [1,0,-1,2,3,-2]) {
      const p=add(anchor,[x,y,z])
      const floors=await Promise.all([-1,0,1,2].map(x=>a.block(add(p,[x,-2,0]))))
      if (!floors.every(b=>dry.test(b.name))) continue
      const blocks=await Promise.all([...portalFrame,...scaffold,[0,0,0],[1,0,0],[0,1,0],[1,1,0],[0,2,0],[1,2,0]]
        .map(d=>a.block(add(p,d))))
      if (blocks.every(b=>AIR.has(b.name)||plants.test(b.name))) return p
    }
  }
  return null
}

async function siteForTable(a, anchor) {
  for (const [x,z] of [[3,-2],[3,2],[-3,-2],[-3,2],[0,4],[0,-4],[5,0],[-5,0]]) {
    for (const y of [0,1,-1,2,-2]) {
      const p=add(anchor,[x,y,z])
      const [floor,feet,head]=await Promise.all([a.block(add(p,[0,-1,0])),a.block(p),a.block(add(p,[0,1,0]))])
      if (dry.test(floor.name) && (AIR.has(feet.name)||plants.test(feet.name)) && AIR.has(head.name))
        return {p,clear:plants.test(feet.name)}
    }
  }
  return null
}
async function setHutSpawn(a, m, save, log, { rest = false } = {}) {
  const n = m.nether
  if (a.status.is_sleeping) return '在小屋床上等天亮'
  const center = m.hut.center
  const foot = add(center, [-1, 0, 0])
  const head = add(foot, [0, 0, -1])
  const entry = add(center, [0, 0, 2])
  const outside = add(center, [0, 0, 3])
  const interior = add(center, [0, 0, 1])
  const inside = () => {
    const p=a.here()
    return p[1]>=center[1] && p[1]<=center[1]+1 && Math.abs(p[0]-center[0])<=1 && Math.abs(p[2]-center[2])<=1
  }
  const [bed, other] = await Promise.all([a.block(foot), a.block(head)])
  const validBed = bed.name.endsWith('_bed') && bed.name === other.name &&
    bed.properties?.part === 'foot' && other.properties?.part === 'head'
  if (!validBed && !m.hut.bedOmitted) {
    m.hut.bedOmitted=true
    save()
  }
  let door = await a.block(entry)
  if (!door.name.endsWith('_door')) {
    if (rest) throw Object.assign(Error('小屋门不可用'), {code:'path_not_found'})
    return '等待小屋门校验'
  }
  if ((validBed && !n.bedVerified) || rest) {
    if (!inside()) {
      if (dist(a.here(), outside) > .5 && dist(a.here(),entry) > .5) await a.move(outside, .45)
      if (!door.properties?.open) await a.call('interact', { pos: entry })
      if (!await crossHutDoor(a,entry,interior)) {
        if (rest) throw Object.assign(Error('无法通过小屋门槛'), {code:'path_not_found'})
        return '重新核对小屋门口站位'
      }
      door = await a.block(entry)
    }
    if (door.properties?.open) {
      await a.call('interact', { pos: entry })
      if ((await a.block(entry)).properties?.open) return '入睡前重试关好小屋门'
    }
    const settingSpawn=!n.bedVerified
    if (n.bedDoorClosed !== false) {
      n.bedDoorClosed=false
      save()
    }
    await a.refresh()
    if (rest) {
      if (!validBed || !hutBedtime(a.status) || other.properties?.occupied ||
          Date.now() < (nextHutSleep.get(a) ?? 0)) return '小屋内关门等天亮'
      nextHutSleep.set(a,Date.now()+20000)
    }
    const before = settingSpawn ? await a.call('events', { since: 0, limit: 500 }) : null
    const receipt = await a.call('interact', { pos: head })
    if (settingSpawn) {
      const { events } = await a.call('events', { since: before.last_seq, limit: 30 })
      const spawnEvent = events.some(e => e.type === 'chat' &&
        /respawn point set|spawn point set|重生点已设置|已设置重生点|重生点已设定/i.test(e.text))
      if (!spawnEvent && !receipt.slept) return '等待服务器确认床的重生点'
      n.bed = head
      n.bedVerified = true
      save()
      log('已由床交互确认重生点 ' + head.join(','))
    }
    if (receipt.slept) {
      log('已在小屋关门入睡')
      n.triedHutSleep=true
      save()
      await verifySleepAdvancement(a,n,save,log,true)
      return '在小屋床上等天亮'
    }
    if (rest) return '床暂时无法入睡，在小屋内等天亮'
    return '小屋重生点已设置，准备出门'
  }
  if (inside()) {
    if (dist(a.here(),interior)>.5) await a.move(interior,.45)
    if (!door.properties?.open) {
      await a.call('interact', { pos: entry })
      door = await a.block(entry)
    }
    if (!await crossHutDoor(a,entry,outside)) return '从小屋门口离开'
  }
  if (door.properties?.open) {
    await a.call('interact', { pos: entry })
    if ((await a.block(entry)).properties?.open) return '重试关好小屋门'
  }
  n.bedDoorClosed = true
  save()
  if (n.triedHutSleep && !n.sleepAdvancement) await verifySleepAdvancement(a,n,save,log,true)
  return '离开小屋并关门'
}

async function verifySleepAdvancement(a,n,save,log,force=false) {
  if (n.sleepAdvancement) return true
  if (!force && Date.now()<(nextSleepCheck.get(a) ?? 0)) return false
  nextSleepCheck.set(a,Date.now()+5000)
  const {advancements}=await a.call('advancements',{status:'completed',include_recipes:false,ids:[SLEEP_ADVANCEMENT]})
  if (!advancements.some(item=>item.id===SLEEP_ADVANCEMENT)) return false
  n.sleepAdvancement=true
  delete n.triedHutSleep
  save()
  log('服务端已确认进度：甜美的梦')
  return true
}

async function standaloneBedStep(a,m,save,log,rest=false) {
  const n=m.nether, s=a.status
  if (s.is_sleeping) return '在基地床上等天亮'
  if (n.bedVerified && (!rest && n.sleepAdvancement || !hutBedtime(s)) ||
      !s.on_ground || s.in_water || s.in_lava || s.on_fire || s.nearest_hostile?.dist<=8 ||
      dist(a.here(),m.anchor)>12 || Date.now()<(nextStandaloneBed.get(a) ?? 0)) return

  const foot = n.standaloneBedFoot ?? (m.hut?.center && add(m.hut.center,[-1,0,0]))
  let head = n.bed
  if (!head && foot) {
    const bed = await a.block(foot)
    const dirs = {north:[0,0,-1],south:[0,0,1],east:[1,0,0],west:[-1,0,0]}
    const facing = dirs[bed.properties?.facing]
    if (bed.name.endsWith('_bed') && bed.properties?.part==='foot' && facing) {
      const other = add(foot,facing), block = await a.block(other)
      if (block.name===bed.name && block.properties?.part==='head' &&
          block.properties?.facing===bed.properties.facing) head=other
    }
  }
  if (!head) {
    const item = a.inventory.items.find(stack=>stack.name.endsWith('_bed'))
    if (!item) {
      if (!a.inventory.items.some(stack=>stack.name.endsWith('_wool') && stack.count>=3)) return
      nextStandaloneBed.set(a,Date.now()+20000)
      if (await material(a,'bed')) {
        nextStandaloneBed.delete(a)
        return '制作基地备用床'
      }
      return
    }
    for (const offset of [[0,0,1],[2,0,0],[0,0,-1],[1,1,0],[-1,-1,0]]) {
      const site = add(m.anchor,offset)
      const stand = add(site,[0,0,1])
      const clear = await Promise.all([site,add(site,[0,0,-1]),stand].map(pos=>safeStand(a,pos)))
      if (!clear.every(Boolean)) continue
      nextStandaloneBed.set(a,Date.now()+20000)
      try {
        await a.move(stand,0)
        n.standaloneBedFoot=site
        save()
        await a.placeAt(item.name,site)
        nextStandaloneBed.delete(a)
        return '在补给站旁放置独立床位'
      } catch (error) {
        if (error.code==='movement_interrupted' || error.code==='interrupted') return '危险中断床位布置'
        if (!recoverable.has(error.code) &&
            !['no_support','occupied','place_failed','blocked_by_self'].includes(error.code)) throw error
      }
    }
    return
  }
  nextStandaloneBed.set(a,Date.now()+20000)
  const current = await a.block(head)
  if (!current.name.endsWith('_bed') || current.properties?.part!=='head') {
    delete n.bed
    delete n.bedVerified
    save()
    return
  }
  const before = !n.bedVerified ? await a.call('events',{since:0,limit:500}) : null
  const result = await a.call('interact',{pos:head})
  if (before) {
    const {events} = await a.call('events',{since:before.last_seq,limit:30})
    if (result.slept || events.some(e=>e.type==='chat' &&
        /respawn point set|spawn point set|重生点已设置|已设置重生点|重生点已设定/i.test(e.text))) {
      n.bed=head
      n.bedVerified=true
      save()
      log('已由独立床位确认重生点 ' + head.join(','))
    }
  }
  if (result.slept) {
    n.triedHutSleep=true
    save()
    await verifySleepAdvancement(a,n,save,log,true)
    return '在基地床上等天亮'
  }
  if (before && n.bedVerified) return '已设置基地重生点'
}

async function firstTableEnchant(a,n,save,log) {
  if (!n.table || n.enchanted) return
  const enchanted = name=>a.inventory.items.some(item=>item.name===name && item.enchantments?.length)
  if (!n.firstEnchantItem || !enchanted(n.firstEnchantItem)) {
    if (!(a.status.xp_level>0) || !a.count('lapis_lazuli')) return
    const name=['diamond_sword','diamond_pickaxe','iron_sword','iron_pickaxe'].find(item=>a.count(item) && !enchanted(item))
    if (!name) return
    if (dist(a.here(),n.table)>4) {
      await a.move(n.table,3)
      return '回附魔台完成第一次附魔'
    }
    n.firstEnchantItem=name
    save()
    await a.call('window/act',{target:{pos:n.table},ops:[
      {op:'put',item:name,count:1,to:'item',enchanted:false},
      {op:'put',item:'lapis_lazuli',count:1,to:'lapis'},
      {op:'select',option:0},{op:'take',from:'item'}]})
    await a.refresh()
  }
  if (enchanted(n.firstEnchantItem)) {
    n.enchanted=true
    save()
    log('附魔台已完成首次附魔 '+n.firstEnchantItem)
  }
  return '首次附魔并核对背包'
}

async function returnWithObsidian(a,m,save,log,forPortal=false) {
  const n=m.nether
  const done=forPortal?'portalReturned':'tableReturned'
  if (n[done]==='verified') return
  if (n[done]) {
    delete n[done]
    save()
  }
  const from=a.here()
  const undergroundTerrain=/^(?:stone|deepslate|tuff|calcite|diorite|andesite|granite|sandstone|dirt|grass_block|podzol|gravel|sand|clay|terracotta|dripstone_block)$/
  const deep = from[1]<m.anchor[1]-12
  const roof = !deep && from[1]<=m.anchor[1]+4
    ? await Promise.all([2,3,4,5,6,7,8].map(y=>a.block(add(from,[0,y,0])))) : []
  if (deep || roof.some(block=>undergroundTerrain.test(block.name))) {
    if (n.tableSurfaceReturn) {delete n.tableSurfaceReturn;save()}
    if (from[1]>=m.anchor[1]) await a.stair(from[1]+1)
    else await climbBackForSupplies(a,m,save,log)
    return forPortal ? '带门框黑曜石沿矿道返回基地' : '带黑曜石沿矿道返回基地制作附魔台'
  }
  if (dist(from,m.anchor)<=9 && from[1]>=m.anchor[1]-2) {
    n[done]='verified'
    delete n.tableSurfaceReturn
    delete m.workshopReturn
    save()
    return
  }
  if (from[1]<m.anchor[1]-1 && a.status.on_ground) {
    const exits=await Promise.all(sides.flatMap(dir=>[0,1].map(async rise=>{
      const stand=add(add(from,dir),[0,rise,0])
      const [floor,feet,head,overhead]=await Promise.all([-1,0,1,2].map(y=>a.block(add(stand,[0,y,0]))))
      return isSafeTravelFloor(floor) && [feet,head,overhead].every(isDryWalkSpace)
    })))
    if (!exits.some(Boolean) && await a.stair(from[1]+1,{exploreIfBlocked:false}))
      return '带黑曜石挖出台阶离开低坑'
  }
  if (!n.tableSurfaceReturn) {
    n.tableSurfaceReturn={anchor:m.anchor,workshopFoodReturnAt:Date.now()}
    delete m.workshopReturn
    save()
  }
  try {
    await a.move(m.anchor,5)
  } catch(error) {
    if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    await a.refresh()
    if (dist(a.here(),m.anchor)>=dist(from,m.anchor)-1.5) {
      const journal=process.env.MC_NMO_RETURN_JOURNAL
      const followed=journal && await retraceWorkshopTrip(a,n.tableSurfaceReturn,save,log,journal)
      if (!followed) await cutReturnPassage(a,m.anchor,log)
    }
  }
  return '从地表带黑曜石回基地'
}

async function overworld(a,m,save,context) {
  const n=m.nether
  if (context.env?.MC_NMO_TRIAL_AFTER_HUT && n.trialAchievement && !n.trialWheat?.complete)
    return leaveTrial(a,m,save,context)
  if (context.env?.MC_NMO_TRIAL_AFTER_HUT && n.trialWheat?.complete && !n.harvestTrip?.done)
    return prepareHarvestTrip(a,m,save,context)
  if (m.portalHutTask==='portal' && n.immediatePortalVisit && n.portalVerified && !n.entry) {
    if (a.inventory.armor?.feet?.name!=='golden_boots' && a.count('golden_boots')) {
      await a.equip('golden_boots','feet')
      return '穿好随身金靴再过门'
    }
    if (dist(a.here(),n.portal)<=8 && (await a.block(n.portal)).name!=='nether_portal') {
      n.portalVerified=false
      save()
      return '门已熄灭，重新点火'
    }
    await a.move(n.portal,0)
    await sleep(4200)
    await a.refresh()
    return a.status.dimension==='the_nether' ? '已通过指定下界门' : '对准指定下界门等待传送'
  }
  if (m.portalHutTask==='awaitDay') {
    if (hutNight(a.status)) return waitForNightCover(a,m,save,context.log,'天亮后制作附魔台和下界门')
    m.portalHutTask='portal'
    save()
    context.log('天亮，开始指定的附魔与下界门任务')
  }
  if (m.hutSkipped && m.shelter)
    return waitForNightCover(a,m,save,context.log,'夜间暂停外出找制书材料，留在掩护中')
  if (n.lastObsidianCast) {
    const action=await castLastObsidian(a,n,save,context.log)
    if (action) return action
  }
  if (m.hut?.complete && context.env?.MC_NMO_TRIAL_AFTER_HUT && !n.trialAchievement &&
      (!hutNight(a.status) || n.hutTrial?.surface && a.here()[1]<n.hutTrial.surface[1]-3))
    {
      if (!m.hut.planksOnly && !hutNight(a.status) && n.bedDoorClosed===false && dist(a.here(),m.hut.center)<=3)
        return setHutSpawn(a,m,save,context.log)
      return visitTrialChamber(a,m,save,context)
    }
  if (m.hut?.complete && hutNight(a.status)) {
    if (m.hut.planksOnly) return waitForNightCover(a,m,save,context.log,'夜间在临时掩体等天亮')
    return setHutSpawn(a,m,save,context.log,{rest:true})
  }
  const enchanting=await firstTableEnchant(a,n,save,context.log)
  if (enchanting) return enchanting
  if (n.triedHutSleep && !a.status.is_sleeping) await verifySleepAdvancement(a,n,save,context.log)
  if (m.hutSkipped && m.portalHutTask!=='portal') {
    const bedAction = await standaloneBedStep(a,m,save,context.log)
    if (bedAction) return bedAction
  } else if (!m.hut?.planksOnly && ((!m.hut?.bedOmitted && !n.bedVerified) || !n.bedDoorClosed) && m.hut?.center) return setHutSpawn(a,m,save,context.log)
  if (n.completed) {
    if (n.trialChamber || n.trialReturning)
      return await trialChamberStep(a,m,save,context) || '核对试炼密室侦察结果'
    await postBrewAchievementStep(a,m,save,context,undefined,{selectedId:null})
    const options=[...postBrewCandidates(a,m),...await trialOptions(a,m,context)]
    if (!options.length) return '继续核对可完成的成就'
    const selected=options.length===1 ? options[0] : await plan(a,n,context,options,'酿药后的计分任务')
    if (!selected) return '等待 AIA 选择下一项计分任务'
    if (selected.kind==='visit') return trialChamberStep(a,m,save,context,selected)
    return await postBrewAchievementStep(a,m,save,context,undefined,{selectedId:selected.id}) ||
      '核对选中计分任务的现场条件'
  }
  if (n.entry && n.returning) {
    if (n.brewSand) {
      if (a.count('sand')<3) {
        await collect(a,['sand'])
        return '采集酿药瓶所需的沙子'
      }
      delete n.brewSand
      save()
    }
    if (dist(a.here(),m.anchor)>8) { await a.move(m.anchor,3); return '回到补给站' }
    if (a.count('ancient_debris') && !n.storedDebris) {
      const chests=await a.find(['barrel','chest'],12,12)
      const box=chests.find(b=>dist(b.pos,m.anchor)<8)
      if (box) {
        await a.call('window/act',{target:{pos:box.pos},ops:[{op:'put',to:'container',item:'ancient_debris',count:1}]})
        n.storedDebris=true; save()
        return '存放远古残骸'
      }
    }
    const station=n.brewingStand ?? add(m.anchor,[3,0,2])
    if (a.count('nether_wart')) {
      const ready=(await a.block(station)).name==='brewing_stand'
      if (Boolean(n.brewingStandReady)!==ready) {n.brewingStandReady=ready;save()}
    }
    if (readyToBrew(a,n)) {
      const result=await brewAtBase(a,{base:m.anchor,brewingStand:station,waterSource:n.brewWater},
        (kind,data)=>context.log('基地酿药 '+kind+' '+JSON.stringify(data)))
      if(result.ok) {n.completed=true;save();return '基地酿造和返程已确认'}
      if (result.missing?.includes('glass_bottle')) {
        if (a.count('sand')<3) {n.brewSand=true;save();return '为酿药准备玻璃瓶'}
        const fuel=a.inventory.items.find(item=>/^(?:coal|charcoal|.*_planks)$/.test(item.name))
        if (fuel) await a.smelt('sand',fuel.name,3)
        else await a.ensurePlanks(2)
        return '熔炼玻璃以制作酿药瓶'
      }
      if (result.missing?.includes('cobblestone')) {
        await a.gather('cobble',{nearby:true})
        return '为酿造台补充圆石'
      }
      if (result.reason==='station_space_occupied') {
        const site=await siteForTable(a,m.anchor)
        if (site) {
          if (site.clear) await a.call('dig',{pos:site.p,collect:false,stop_on:['hurt','death']})
          n.brewingStand=site.p
          save()
        }
        return '为酿造台核实空位'
      }
      if (result.reason==='water_source_not_found') {
        const water=(await a.find(['water'],32,12)).find(block=>block.properties?.level===0 || block.properties?.level==='0')
        if (water) {n.brewWater=water.pos;save()}
        return '为酿造核实附近水源'
      }
      return '检查酿造材料'
    }
    if (a.status.health<17 && a.status.food<19 && a.sum(name=>FOOD.test(name))) {
      await a.food({onlyEat:true})
      return '在基地进食并回血'
    }
    if (a.status.health<17 || (a.status.nearest_hostile?.dist ?? Infinity)<8) return '在基地休整'
    if(n.restUntil && Date.now()<n.restUntil) return '在基地复盘并等待下一次出发'
    n.returning=false
    n.breadcrumbs=[n.entry]
    delete n.returnTrailChecked
    save()
  }
  if (m.hut?.complete && !n.entry) {
    const light = await lightBase(a,m,save,context.log)
    if (light) return light
  }
  const baseReady = m.hut?.complete || m.hutSkipped
  if (baseReady && !n.entry) {
    if (!n.lavaAdvancement) return lavaBucketStep(a,m,save,context.log)
    const continuation = !n.table
      ? { label:'采集黑曜石并准备首次附魔', score:a.count('obsidian')?0:15, followUpScore:60 }
      : { label:'完成下界门并进入下界', score:30, followUpScore:60 }
    const portalWork = m.portalHutTask==='portal' ? null : await ruinedPortalStep(a,n,save,context,plan,continuation)
    if (portalWork) return portalWork
  }
  if (!n.table) {
    if (!a.count('enchanting_table')) {
      const requiredObsidian=n.portal ? 4 : 4+portalFrame.length
      if (a.count('obsidian')<requiredObsidian) {
        const action=await convertObsidian(a,m,save,context.log)
        return typeof action==='string' ? action : '一次采齐附魔台和门框黑曜石 '+a.count('obsidian')+'/'+requiredObsidian
      }
      if (baseReady) {
        const returning=await returnWithObsidian(a,m,save,context.log)
        if (returning) return returning
      }
      if (a.count('diamond')<2) {
        if (m.diamondsBanked>=2 && dist(a.here(),m.anchor)>8) {
          await a.move(m.anchor,4)
          return '回基地领取储存的钻石'
        }
        if (!await a.takeStored('diamond',2)) {
          await a.gather('diamond')
          return '补充附魔台钻石'
        }
      }
      if (!a.count('book')) {
        const missingLeather=!a.count('leather')
        const needsOuting=missingLeather || a.count('paper')<3 && a.count('sugar_cane')<3
        if (needsOuting && m.hutSkipped && hutNight(a.status)) {
          if (dist(a.here(),m.anchor)<=8 && a.takeStored) {
            const needed=missingLeather ? [['book',1],['leather',1]] : [['book',1],['paper',3],['sugar_cane',3]]
            for (const [item,count] of needed)
              if (await a.takeStored(item,count,3)) return '从身边的基地箱取得制书材料'
          }
          const bed=await standaloneBedStep(a,m,save,context.log,true)
          return bed || waitForNightCover(a,m,save,context.log,'夜间暂停外出找制书材料，留在掩护中')
        }
        if (!a.count('leather')) {
          await a.food({leather:true,searchRadius:128})
          return '为书本获取皮革'
        }
        if(a.count('paper')<3) {
          if (a.count('sugar_cane')<3) {
            await collect(a,['sugar_cane'],128)
            return '收集甘蔗制纸'
          }
          await craft(a,'paper',3);return '制作纸张'
        }
        await craft(a,'book');return '制作书本'
      }
      await craft(a,'enchanting_table')
      return '制作附魔台'
    }
    if (dist(a.here(),m.anchor)>12) {
      const journal=process.env.MC_NMO_RETURN_JOURNAL
      if (journal) {
        const trip=n.enchantTableReturn ??= {anchor:m.anchor,workshopFoodReturnAt:Date.now()}
        if (await retraceWorkshopTrip(a,trip,save,context.log,journal,{allowDetours:true}))
          return '带附魔台沿采甘蔗的来路回基地'
        if (await a.explore(undefined,{localExit:true,toward:m.anchor}))
          return '换到附近落脚点接回基地路线'
      }
      await a.move(m.anchor,3)
      return '携带附魔台回基地'
    }
    if (n.enchantTableReturn) {delete n.enchantTableReturn;save()}
    const site = await siteForTable(a,m.anchor)
    if(!site) return '检查基地附近附魔台站位'
    if (site.clear) await a.call('dig',{pos:site.p,collect:false,stop_on:['hurt','death']})
    await a.placeAt('enchanting_table',site.p)
    if((await a.block(site.p)).name==='enchanting_table') {
      n.table=site.p;save();context.log('已核验基地附魔台 '+site.p.join(','))
      const enchanted=await firstTableEnchant(a,n,save,context.log)
      if (enchanted) return enchanted
    }
    return '摆放并核验附魔台'
  }
  if (m.portalHutTask==='portal' && !n.enchantAwardVerified) {
    if (await confirmedAward(a,'minecraft:story/enchant_item')) {
      n.enchantAwardVerified=true
      save()
      context.log('赛事 API 已确认首次附魔成就')
    } else {
      if (!a.count('lapis_lazuli') || !(a.status.xp_level>0)) await a.gather('lapis')
      return '准备附魔材料并等待首次附魔成就确认'
    }
  }
  if (!n.portal) {
    if(a.count('obsidian')<portalFrame.length) {
      const action=await convertObsidian(a,m,save,context.log)
      return typeof action==='string' ? action : '为下界门采集黑曜石'
    }
    if (baseReady) {
      const returning=await returnWithObsidian(a,m,save,context.log,true)
      if (returning) return returning
    }
    const site=await portalSite(a,m.anchor)
    if(!site) {await a.explore();return '寻找下界门的干燥站位'}
    n.portal=site;save()
  }
  const canInspectPortal=!n.portalVerified || dist(a.here(),n.portal)<=32
  for(const part of canInspectPortal ? portalParts : []) {
    const p=add(n.portal,part.offset), block=await a.block(p)
    if (part.support ? solidSupports.includes(block.name) || block.name==='obsidian' : block.name==='obsidian') continue
    if (plants.test(block.name)) {
      await a.call('dig',{pos:p,collect:false,stop_on:['hurt','death']})
      return '清理下界门施工格'
    }
    if (!AIR.has(block.name)) throw Object.assign(Error('门框位置受阻 '+p),{code:'place_failed'})
    const item=part.support?solidSupports.find(name=>a.count(name)):'obsidian'
    if (!item) {await a.gather('cobble');return '补足下界门角部支撑'}
    if (!a.count(item)) return await convertObsidian(a,m,save,context.log) || '补足下界门框'
    await a.placeAt(item,p);return '逐块搭建下界门'
  }
  if (canInspectPortal && (await a.block(n.portal)).name!=='nether_portal') {
    if (!a.count('flint_and_steel')) {
      if (!a.count('flint')) {await collectFlint(a,n,save);return '在干燥位置获取燧石'}
      if (!await prepareIron(a,m,save,context.log,1)) return '补充打火石所需铁锭'
      await craft(a,'flint_and_steel');return '制作打火石'
    }
    await a.call('interact',{item:'flint_and_steel',pos:add(n.portal,[0,-1,0])})
    return '点亮下界门'
  }
  if (!n.portalVerified) {
    n.portalVerified = true
    save()
    context.log('已核验点亮的下界门 ' + n.portal.join(','))
  }
  if (!obsidianPick(a.tool('pickaxe'))) return prepareObsidianPick(a,m,save,context.log)
  if (a.sum(name=>FOOD.test(name))<8) {
    if (m.hutSkipped && !n.entry && hutNight(a.status))
      return waitForNightCover(a,m,save,context.log,'夜间暂停外出狩猎，留在掩护中备下界口粮')
    await a.food({stock:8,batch:true})
    return '进下界前补充食物'
  }
  if (a.has?.('shield')===false) return '等盾牌补齐再进入下界'
  if(a.status.health<16) {
    if(a.status.food<19) await a.food()
    return '基地恢复生命后进入下界'
  }
  if (!m.hutSkipped && !m.hut?.bedOmitted && !n.entry && !await verifySleepAdvancement(a,n,save,context.log)) {
    if (dist(a.here(),m.hut.center)>16) {
      await a.move(add(m.hut.center,[0,0,3]),2)
      return '回小屋准备首次过夜'
    }
    return '等待夜晚睡觉，取得甜美的梦后进下界'
  }
  const goldBoots=await prepareNetherBoots(a,m,save,context.log)
  if (goldBoots) return goldBoots
  const journal=process.env.MC_NMO_RETURN_JOURNAL
  if (journal && dist(a.here(),n.portal)>14) {
    const minimumY=Math.min(60,n.portal[1]-10)
    if (a.here()[1]<minimumY) {
      await climbBackForSupplies(a,m,save,context.log)
      return '先沿矿道回地表再返回下界门'
    }
    const trip=n.portalRationsReturn ??= {anchor:n.portal,workshopFoodReturnAt:Date.now()}
    if (await retraceWorkshopTrip(a,trip,save,context.log,journal,{allowDetours:true,minimumY}))
      return '带熟食沿来路返回下界门'
  } else if (n.portalRationsReturn) {
    delete n.portalRationsReturn
    save()
  }
  await a.move(n.portal,0)
  await sleep(4200)
  return '通过下界门'
}

async function plantAfterTrial(a,m,save,context) {
  const n=m.nether
  const farm=n.trialWheat ??= {}
  const start=n.hutTrial?.surface || m.anchor
  if (!farm.reachedBuildSurface) {
    const journal=process.env.MC_NMO_RETURN_JOURNAL
    if (journal) {
      await followRecordedExit(a,farm,start,save,context.log,journal,'已返回地表，开始打草收种',
        {shortClimb:true,allowLocalSurface:true,allowCanopy:true,minSurfaceY:start[1]-12,preferVerifiedStairs:true})
    } else if (a.here()[1]>=start[1]-3 && await refugeExitOpen(a.here(),a.block,{allowCanopy:true})) {
      farm.reachedBuildSurface=true
      save()
    } else await a.stair(start[1],{toward:start,exploreIfBlocked:true,avoidBacktrack:true})
    return '沿试炼密室来路回地表收集小麦种子'
  }
  if (farm.crop) {
    const crop=await a.block(farm.crop)
    if (crop.name==='wheat' && await confirmedAward(a,PLANT_SEED)) {
      farm.complete=true
      save()
      context.log('已核验小麦幼苗及赛事种植成就 '+PLANT_SEED+' '+farm.crop.join(','))
      return '已取得开荒垦地成就'
    }
    if (crop.name==='wheat' && Date.now()-farm.sownAt<10000) return '等待服务器确认种植成就'
    delete farm.crop
    save()
  }
  if (!farm.collected || !a.count('wheat_seeds')) {
    if (farm.grass && a.count('wheat_seeds')<=farm.grass.before) {
      await a.recoverValuableDrops?.({target:farm.grass.pos,names:['wheat_seeds'],quick:true,shallow:true})
      await a.refresh()
    }
    if (farm.grass && a.count('wheat_seeds')>farm.grass.before) {
      farm.collected=true
      delete farm.grass
      save()
      context.log('已从打草掉落物拾取小麦种子')
      return '已拾取小麦种子，准备耕地'
    }
    const p=a.here()
    const grass=(await a.find(['short_grass','tall_grass'],32,32))
      .filter(b=>Math.abs(b.pos[1]-p[1])<=8 && (farm.avoid?.[b.pos.join(',')] || 0)<Date.now())
      .sort((a,b)=>dist(p,a.pos)-dist(p,b.pos))[0]
    if (!grass) {
      await a.explore(undefined,{seekUnvisited:true})
      return '在地表寻找短草或高草'
    }
    try {
      if (dist(p,grass.pos)>3) await a.move(grass.pos,2)
      farm.grass={pos:grass.pos,before:a.count('wheat_seeds')}
      save()
      await a.guardedDig(grass.pos,true)
      await a.refresh()
    } catch (error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
      farm.avoid ??= {}
      farm.avoid[grass.pos.join(',')]=Date.now()+30000
      save()
    }
    return '打草并收集小麦种子'
  }
  const hoe=a.tool('hoe')
  if (!hoe) {
    await material(a,'wooden_hoe')
    return '为播种制作木锄'
  }
  const action=await plant(a,[{item:'wheat_seeds',soil:'farmland',crop:'wheat',hoe}],pos=>{
    farm.crop=pos
    farm.sownAt=Date.now()
    save()
  })
  if (action) return action
  const ground=(await a.find(['grass_block','dirt','farmland'],20,24)).find(b=>dist(a.here(),b.pos)>4 &&
    Math.abs(a.here()[1]-b.pos[1])<=3)
  await a.explore(undefined,{toward:ground?.pos,seekUnvisited:true})
  return '寻找可锄地播种的位置'
}

async function prepareHarvestTrip(a,m,save,context) {
  const n=m.nether, trip=n.harvestTrip ??= {}
  if (!trip.pickCrafted) {
    if (trip.pickBefore!==undefined && a.count('diamond_pickaxe')>trip.pickBefore) {
      trip.pickCrafted=true;save()
      context.log('播种后新合成的钻石镐已入包')
      return '新钻石镐已核实，准备下界行装'
    }
    if (a.count('diamond')<3) {
      const depot=m.anchor && add(m.anchor,[-2,0,-1])
      if (depot && m.diamondsBanked>0 && dist(a.here(),depot)>4) {
        const start=a.here()
        try {
          await a.call('move_to',{pos:depot,range:2.5,timeout:7000,allow_partial:true,stop_on:['hurt','death']})
        } catch(e) {
          if (!['stalled','path_not_found','path_timeout','timeout'].includes(e.code)) throw e
        }
        await a.refresh()
        if (dist(a.here(),start)<1 && dist(a.here(),depot)>4) await context.advanceOnSurface(depot)
        return '回基地取制作新钻石镐的库存钻石'
      }
      if (!await a.takeStored('diamond',3,20)) {
        await a.gather('diamond')
        return '为新钻石镐补齐三颗钻石'
      }
    }
    if (!await a.ensureSticks(2)) return '准备新钻石镐的两根木棍'
    if (!await a.station('crafting_table')) return '准备合成新钻石镐的工作台'
    trip.pickBefore=a.count('diamond_pickaxe');save()
    await a.craft('diamond_pickaxe',1)
    trip.pickCrafted=true;save()
    context.log('播种后新合成的钻石镐已入包')
    return '已合成一把新钻石镐'
  }
  if (trip.surfacedWithGold && m.furnaceLoaded && m.furnace) {
    const pos=m.furnace
    if (dist(a.here(),pos)>3) {
      await a.call('move_to',{pos,range:2.5,timeout:5000,allow_partial:true,stop_on:['hurt','death']})
      return '沿地表回到已装料的熔炉'
    }
    if ((await a.block(pos)).name==='furnace') {
      const target={pos},v=await a.call('window/view',{target})
      if (v.sections.output.length) {
        await a.call('window/act',{target,ops:[{op:'take',from:'output'}]})
        await a.refresh()
        return '已取出炉内成品，核实口粮和金锭'
      }
      if (v.sections.input.length) {
        const fuel=['coal','charcoal'].find(id=>a.count(id)) || a.inventory.items.find(i=>i.name.endsWith('_planks'))?.name
        if (!v.info.burning && !v.sections.fuel.length && fuel)
          await a.call('window/act',{target,ops:[{op:'put',to:'fuel',item:fuel,count:1}]})
        if (v.info.burning || v.sections.fuel.length || fuel) return '守在已装料的熔炉旁，等成品出炉'
      }
    }
    delete m.furnaceLoaded;save()
  }
  if (trip.surfacedWithGold && a.count('chicken')) {
    if (m.furnace && dist(a.here(),m.furnace)>3) {
      await a.call('move_to',{pos:m.furnace,range:2.5,timeout:6000,allow_partial:true,stop_on:['hurt','death']})
      return '带鸡肉回已放置的熔炉'
    }
    const fuel=['coal','charcoal'].find(id=>a.count(id)) || a.inventory.items.find(i=>i.name.endsWith('_planks'))?.name
    if (!fuel) {await a.ensurePlanks(2);return '准备烤鸡肉的燃料'}
    await a.smelt('chicken',fuel,a.count('chicken'))
    return '先把随身鸡肉全部烤熟'
  }
  const boots=await prepareNetherBoots(a,m,save,context.log)
  if (boots) return boots
  if (dist(a.here(),n.portal)>8) {
    await context.advanceOnSurface(n.portal)
    return '前往已点亮的下界门获取远古残骸'
  }
  if (!trip.departing) {
    trip.departing=true;n.returning=false;delete n.returnTrailChecked;save()
  }
  await a.move(n.portal,0)
  await sleep(4200)
  return '通过下界门前往远古残骸矿层'
}

// Keep the previous tunnel cell as the exit. Record any plug in that
// direction before placing it, so a reconnect can reopen the same doorway.
async function protectTrialRoom(a,trip,save,awarded) {
  const p=a.here()
  let room=trip.cover
  if (room && dist(room.pos,p)!==0) {delete trip.cover;save();room=null}
  const adjacent=sides.flatMap(d=>[0,1].map(y=>add(p,[d[0],y,d[2]])))
  const roof=add(p,[0,2,0])
  const cells=[...adjacent,roof]
  const blocks=await Promise.all(cells.map(pos=>a.block(pos)))
  if (!room) {
    const prev=trip.lastTunnelCell || trip.wallCut?.from
    const isBack=pos=>prev && pos[0]===prev[0] && pos[2]===prev[2]
    if (!cells.some((pos,i)=>!isBack(pos) && isDryWalkSpace(blocks[i]))) return null
    if (!awarded) {
      const floor=await a.block(add(p,[0,-1,0]))
      if (![floor,...blocks].some(b=>/tuff_bricks|polished_tuff|copper_(?:grate|bulb|door|trapdoor)|trial_spawner|^vault$/.test(b.name))) return null
    }
    const back=prev && Math.abs(prev[0]-p[0])+Math.abs(prev[2]-p[2])===1 ? prev :
      process.env.MC_NMO_RETURN_JOURNAL && readTrail(process.env.MC_NMO_RETURN_JOURNAL).reverse().find(q=>
        Math.abs(q[0]-p[0])+Math.abs(q[2]-p[2])===1 && Math.abs(q[1]-p[1])<=1)
    if (!back) return null
    room=trip.cover={pos:p,back,doorPlugs:[]}
    save()
  }
  if (room.closed) return null
  const backSide=pos=>pos[0]===room.back[0] && pos[2]===room.back[2]
  const openings=cells.map((pos,i)=>({pos,b:blocks[i]})).filter(c=>isDryWalkSpace(c.b))
    .sort((u,v)=>Number(backSide(u.pos))-Number(backSide(v.pos)))
  for (const {pos} of openings) {
    const item=['cobblestone','cobbled_deepslate','dirt','andesite','diorite','granite','tuff'].find(name=>a.count(name))
    if (!item) return awarded ? null : '等待封闭大厅入口的方块'
    if ((backSide(pos) || dist(pos,roof)===0 && room.back[1]>p[1]) && !room.doorPlugs.some(q=>dist(q.pos,pos)===0)) {
      room.doorPlugs.push({pos,item});save()
    }
    await a.call('place',{pos,item,stop_on:['hurt','death']})
    if (!isSafeTravelFloor(await a.block(pos))) return '核实大厅掩体封口'
  }
  room.closed=true
  save()
  return null
}

async function leaveTrial(a,m,save,context) {
  const trip=m.nether.hutTrial
  if (trip && !trip.returnStarted) {
    const action=await protectTrialRoom(a,trip,save,true)
    if (action) return action
    if (!await reopenTrialTunnel(a,trip.cover)) return '打开来路一侧的临时封口'
    trip.returnStarted=true
    save()
  }
  return plantAfterTrial(a,m,save,context)
}

async function reopenTrialTunnel(a,cover) {
  for (const door of cover?.doorPlugs || []) {
    const block=await a.block(door.pos)
    if (isDryWalkSpace(block)) continue
    if (block.name!==door.item) return false
    await a.guardedDig(door.pos,false,a.tool('pickaxe'))
    if (!isDryWalkSpace(await a.block(door.pos))) return false
  }
  return true
}

async function visitTrialChamber(a,m,save,context) {
  const n=m.nether
  if (await confirmedAward(a,'minecraft:'+TRIAL_ADVANCEMENT)) {
    n.trialAchievement=true
    save()
    context.log('赛事接口已核验试炼密室成就，停止向密室挖掘')
    return leaveTrial(a,m,save,context)
  }
  if (!n.hutTrial?.blockLocated) {
    const hit=(await landmarks(a,n,'trial')).find(site=>!(n.trialSitesUnavailable?.[site.pos.join(',')]>Date.now()))
    if (!hit) {
      await a.explore(undefined,{seekUnvisited:true})
      return '沿地表继续寻找试炼密室的铜质方块'
    }
    n.hutTrial={pos:hit.pos,blockLocated:true}
    save()
    context.log('通过赛事方块查询定位试炼候选 '+hit.name+' '+hit.pos.join(','))
  }
  const trip=n.hutTrial
  const [x,y,z]=trip.pos
  const p=a.here()
  if (dist(p,trip.pos)<=3) {
    trip.nearChecks=(trip.nearChecks || 0)+1
    if (trip.nearChecks>=6) {
      (n.trialSitesUnavailable ??= {})[trip.pos.join(',')]=Date.now()+900000
      delete n.hutTrial
      save()
      return '铜质方块附近未取得试炼成就，改查其他候选'
    }
  }
  if (!trip.surface) {
    if (Math.hypot(x-p[0],z-p[2])>8) {
      if (!await context.advanceOnSurface([x,p[1],z])) await a.explore(undefined,{toward:[x,p[1],z]})
      return '沿地表前往试炼密室正上方'
    }
    // Resolve the height from the local terrain above the detected block.
    for (const dy of [0,1,-1,2,-2,3,-3,4,-4,5,-5,6,-6,7,-7,8,-8]) {
      const stand=[x,p[1]+dy,z]
      const [floor,feet,head]=await Promise.all([-1,0,1].map(h=>a.block(add(stand,[0,h,0]))))
      if (!isSafeTravelFloor(floor) || !isDryWalkSpace(feet) || !isDryWalkSpace(head) ||
          !await refugeExitOpen(stand,a.block,{allowCanopy:true})) continue
      if (dist(p,stand)>0) {
        await a.move(stand,0)
        await a.refresh()
        if (dist(a.here(),stand)>0) return '对准目标点正上方的地表'
      }
      trip.surface=stand
      save()
      context.log('已实到试炼密室正上方 '+stand.join(','))
      break
    }
    if (!trip.surface) {
      await context.advanceOnSurface([x,p[1],z])
      return '核实目标点的地表高度'
    }
  }
  if (m.wallMining) {
    if (dist(p,trip.pos)<64 || trip.cover) {
      const alreadyClosed=trip.cover?.closed && dist(trip.cover.pos,p)===0
      const action=await protectTrialRoom(a,trip,save,false)
      if (action) return action
      if (trip.cover?.closed) {
        if (!alreadyClosed) return '已在大厅封好掩体，核对进入成就'
        // Nearby chamber masonry can precede the advancement boundary.
        // Reopen only our tunnel door and let mineWall verify the next cut.
        if (!await reopenTrialTunnel(a,trip.cover)) return '核实来路一侧的临时封口'
      }
    }
    const advanced=await a.mineWall(trip,trip.pos)
    if (a.here()[0]!==p[0] || a.here()[2]!==p[2]) {trip.lastTunnelCell=p;save()}
    return advanced
      ? '沿实心岩壁向试炼密室掘进' : '岩壁路线受阻，在掩护中寻找安全掘进面'
  }
  if (p[1]>y+2 && await a.stair(y,{toward:trip.pos,exploreIfBlocked:false,avoidBacktrack:true}))
    return '朝试炼密室向下挖台阶'
  if (dist(p,trip.pos)<20) {
    const markers=await a.find(['trial_spawner','vault','tuff_bricks','copper_grate'],16,12)
    for (const mark of markers.sort((left,right)=>dist(left.pos,trip.pos)-dist(right.pos,trip.pos))) {
      for (const side of [[0,1,0],...sides]) {
        const stand=add(mark.pos,side)
        if (dist(p,stand)<1 || trip.visited?.includes(stand.join(','))) continue
        const [floor,feet,head]=await Promise.all([-1,0,1].map(h=>a.block(add(stand,[0,h,0]))))
        if (!isSafeTravelFloor(floor) || !isDryWalkSpace(feet) || !isDryWalkSpace(head)) continue
        try {await a.move(stand,0)} catch(error) {
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          continue
        }
        await a.refresh()
        if (dist(a.here(),stand)>1) continue
        ;(trip.visited??=[]).push(stand.join(','))
        save()
        return '走入密室并核验成就'
      }
    }
  }
  if (!await cutReturnPassage(a,trip.pos,context.log,'向试炼密室掘进 ',{trialEntry:true}))
    await a.explore(undefined,{localExit:true,toward:trip.pos})
  return '从安全落脚点接近试炼密室'
}

function trialReady(a) {
  return a.status.on_ground !== false && !a.status.in_water && !a.status.in_lava && !a.status.on_fire &&
    a.status.health >= 17 && a.status.food >= 16 &&
    (a.status.nearest_hostile?.dist ?? Infinity) > 10 && a.sum(name => FOOD.test(name)) >= 8 &&
    a.inventory.offhand?.name === 'shield' &&
    Object.values(a.inventory.armor || {}).filter(item => armor.test(item?.name || '')).length >= 3
}

async function trialOptions(a,m,context) {
  const n=m.nether
  if (n.trialAchievement || !context.env.LLM_API_KEY || !m.anchor ||
      Date.now() < (n.trialRetryAt || 0) || !trialReady(a)) return []
  return (await landmarks(a,n,'trial')).filter(site=>dist(site.pos,m.anchor)<=320 &&
    !(n.trialSitesUnavailable?.[site.pos.join(',')]>Date.now())).slice(0,1)
    .map(site => ({kind:'visit',blockLocated:true,label:'探访试炼密室解锁成就',pos:site.pos,score:15,
      achievement:TRIAL_ADVANCEMENT,distance:Math.round(dist(site.pos,a.here()))}))
}

async function trialChamberStep(a,m,save,context,selected) {
  const n = m.nether
  if (n.trialReturning) {
    if (dist(a.here(),m.anchor) > 5) {
      await a.move(m.anchor,4)
      return '试炼密室侦察后返回基地'
    }
    delete n.trialReturning
    save()
    return '试炼密室侦察已返回基地'
  }
  if (n.trialAchievement || !context.env.LLM_API_KEY || !m.anchor) return null
  const safe = trialReady(a)
  if (!safe && !n.trialChamber) return null
  if (!safe) {
    n.trialReturning = true
    delete n.trialChamber
    save()
    return '试炼密室途中补给不足，返回基地'
  }
  let target = n.trialChamber
  if (!target) {
    if (!selected) return null
    target = n.trialChamber = selected
    save()
  }
  const completed = await a.call('advancements', {status:'completed',include_recipes:false,ids:['minecraft:'+TRIAL_ADVANCEMENT]})
  if (completed.advancements.some(item => item.id.replace(/^minecraft:/,'') === TRIAL_ADVANCEMENT)) {
    n.trialAchievement = true
    n.trialReturning = true
    delete n.trialChamber
    save()
    context.log('赛事接口已核验试炼密室成就')
    return '已获得试炼密室成就，返回基地'
  }
  if (!target.blockLocated) {
    delete n.trialChamber
    save()
    return '重新通过赛事方块查询定位试炼目标'
  }
  try {
    if (dist(a.here(),target.pos) > 9) {
      await a.move(target.pos,8)
      return '沿安全进路接近试炼密室'
    }
    const markers = (await a.find(['trial_spawner','tuff_bricks','chiseled_tuff_bricks'],12,12))
      .filter(block => dist(block.pos,target.pos) < 20)
    const visited = target.visited ??= []
    for (const marker of markers) for (const offset of [[0,1,0], ...sides]) {
      const stand = add(marker.pos,offset)
      if (dist(a.here(),stand) < 2 || visited.includes(stand.join(','))) continue
      const [floor, feet, head] = await Promise.all([a.block(add(stand,[0,-1,0])),a.block(stand),a.block(add(stand,[0,1,0]))])
      if (!(dry.test(floor.name) || trialFloor.test(floor.name)) || !AIR.has(feet.name) || !AIR.has(head.name)) continue
      await a.move(stand,1)
      visited.push(stand.join(','))
      save()
      return '进入已核实的试炼密室站位'
    }
  } catch (error) {
    if (!recoverable.has(error.code)) throw error
    if (error.code === 'movement_interrupted') return '试炼密室进路中断，检查周围危险'
  }
  n.trialRetryAt = Date.now() + 180000
  const unavailable = n.trialSitesUnavailable ??= {}
  unavailable[target.pos.join(',')] = Date.now() + 15 * 60000
  n.trialReturning = true
  delete n.trialChamber
  save()
  return '试炼密室未找到可达站位，返回基地'
}

async function plan(a,n,context,options,objective='下界探索') {
  const {env,signal,observeModel,log}=context
  const next=nextCall.get(n)||0
  if(Date.now()<next || !options.length) return null
  nextCall.set(n,Date.now()+30000)
  if(!env.LLM_API_KEY) throw Error('动态规划缺少 AIA 配置')
  try {
    const observation={objective,position:a.status.pos,health:a.status.health,food:a.status.food,inventory:a.inventory.items.map(i=>[i.name,i.count]),
      equipped:a.inventory.armor,nearestHostile:a.status.nearest_hostile,portal:n.entry,confirmedAchievements:n.achievements,
      previous:n.lastDecision && {kind:n.lastDecision.kind,label:n.lastDecision.label,key:n.lastDecision.key},options}
    const time=AbortSignal.timeout(15000)
    const response=await fetch('https://api.nju-aia.com/v1/chat/completions',{
      method:'POST',redirect:'error',signal:signal?AbortSignal.any([signal,time]):time,
      headers:{Authorization:'Bearer '+env.LLM_API_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({model:env.LLM_MODEL,temperature:.1,max_tokens:280,stream:false,chat_template_kwargs:{enable_thinking:false},
        messages:[{role:'system',content:'你负责 Minecraft 生存任务规划。只从实测候选 options 选一个。满足生命、装备、补给和退路要求后，主要追求尚未取得的赛事分数。score 表示可直接争取的分数，followUpScore 是完成后可解锁、尚未保证的分数。结合距离、入口证据、风险和预计耗时判断。同等条件优先更高的分数。缺烈焰棒或地狱疣时考虑有入口的下界要塞。要塞入口是步行站位，无需点火；地狱疣块无法用来酿药。下界不能放水，没有攻击证据的僵尸猪灵按中立处理。输出 JSON {"choice":从0开始的索引,"steps":["短中文步骤","..."]}，最多三步，不写坐标或未经观测的战利品。'},
          {role:'user',content:JSON.stringify(observation)}]})})
    if(!response.ok) throw Error('HTTP '+response.status)
    const result=await response.json()
    observeModel?.({usage:result.usage})
    const text=result.choices?.[0]?.message?.content
    const picked=JSON.parse(String(text||'').trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,''))
    if(!Number.isInteger(picked.choice)||!options[picked.choice]||!Array.isArray(picked.steps))return null
    const choice=options[picked.choice], steps=picked.steps.filter(s=>typeof s==='string'&&s.trim()).slice(0,3).map(s=>s.slice(0,45))
    if(!steps.length)return null
    const resultPlan={...choice,steps}
    observeModel?.({objective:choice.label,option:choice,plan:steps.join(' → ')})
    log('AIA '+objective+'规划 '+JSON.stringify(resultPlan))
    return resultPlan
  }catch(error){
    signal?.throwIfAborted()
    log('AIA '+objective+'规划失败 '+(/^HTTP \d{3}$/.test(error.message)?error.message:error.name))
    return null
  }
}

async function confirmedAward(a,id) {
  const {advancements}=await a.call('advancements',{status:'completed',include_recipes:false,ids:[id]})
  return advancements.some(item=>item.id?.replace(/^minecraft:/,'')===id.replace(/^minecraft:/,''))
}

async function crossReturnPortal(a,entry,settle) {
  const origin=a.here()
  const stopOn=a.status.on_fire ? ['death'] : ['hurt','death']
  const blocks=await a.find(['nether_portal'],12,12)
  const bottoms=(await Promise.all(blocks.filter(block=>dist(block.pos,entry)<=5).map(async ({pos})=>{
    const [floor,above]=await Promise.all([a.block(add(pos,[0,-1,0])),a.block(add(pos,[0,1,0]))])
    return floor.name==='obsidian' && above.name==='nether_portal' ? pos : null
  }))).filter(Boolean).sort((x,y)=>dist(origin,x)-dist(origin,y))
  if (!bottoms.length) {
    const floor=add(entry,[0,-1,0])
    if (a.count?.('flint_and_steel') && dist(origin,entry)<5 &&
        AIR.has((await a.block(entry)).name) && (await a.block(floor)).name==='obsidian') {
      await a.call('interact',{item:'flint_and_steel',pos:floor,stop_on:stopOn})
      return '重新点亮下界返程门'
    }
    return '寻找已记录的返程门'
  }
  const inside=bottoms.some(pos=>pos[0]===origin[0] && pos[2]===origin[2] && origin[1]>=pos[1] && origin[1]<=pos[1]+1)
  if (!inside || settle && !settle.ready) {
    const approaches=(await Promise.all(bottoms.flatMap(pos=>sides.flatMap(side=>[0,-1,1].map(async rise=>{
      const stand=add(add(pos,side),[0,rise,0])
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>a.block(add(stand,[0,y,0]))))
      if (rise<0 && !isDryWalkSpace(await a.block(add(stand,[0,2,0])))) return null
      return isSafeTravelFloor(floor) && isDryWalkSpace(feet) && isDryWalkSpace(head) &&
        feet.name!=='nether_portal' && head.name!=='nether_portal' ? {stand,pos} : null
    }))))).filter(Boolean).sort((x,y)=>dist(origin,x.stand)-dist(origin,y.stand))
    const approach=approaches[0]
    if (!approach) return '寻找返程门旁的安全落脚点'
    if (settle && !settle.ready) {
      if ((await a.block(origin)).name==='nether_portal' || inside) {
        delete settle.outsideSince
        await a.move(approach.stand,.45)
        return '先走出下界门，等待返程冷却'
      }
      settle.outsideSince ??= Date.now()
      if (Date.now()-settle.outsideSince<16000) return '在门旁等待返程冷却'
      settle.ready=true
    }
    if (dist(origin,approach.stand)>0) {
      if (a.status.on_fire) await a.call('move_to',{pos:approach.stand,range:.45,timeout:2400,stop_on:stopOn})
      else await a.move(approach.stand,.45)
      return '走到返程门旁的安全落脚点'
    }
    const [x,y,z]=a.status.pos
    const dx=approach.pos[0]+.5-x, dz=approach.pos[2]+.5-z
    const jump=approach.pos[1]-y>.45
    await a.call('control',{yaw:Math.atan2(-dx,-dz),pitch:0,forward:true,jump,
      ms:Math.min(425,Math.max(jump?300:175,Math.round(110+Math.hypot(dx,dz)*240))),stop_on:stopOn})
    await a.refresh()
    if (a.status.dimension==='the_nether' && dist(a.here(),approach.pos)>1) return '对准返程门底层入口'
  }
  const expires=Date.now()+5300
  while (a.status.dimension==='the_nether' && Date.now()<expires) {
    await sleep(280)
    await a.refresh()
    if (a.status.alive===false || a.status.in_lava || a.status.on_fire || a.status.health<10) break
  }
  return a.status.dimension==='overworld' ? '穿过下界门回基地' : '在返程门内等待传送'
}

async function leaveNetherLava(a) {
  if (!a.status.jumping) await a.call('posture',{jump:true,stop_on:['death']})
  const p=a.here()
  const probe=(dir,step,y)=>add(p,[dir[0]*step,y,dir[2]*step])
  const column=await Promise.all(Array.from({length:12},(_,y)=>a.block(add(p,[0,y,0]))))
  const surface=column.findIndex(block=>isDryWalkSpace(block))
  const samples=await Promise.all(sides.map(async dir=>{
    for (const step of [1,2,3,4,5,6]) {
      const elevations=[0,Math.max(0,surface-1),Math.max(0,surface)]
      for (const y of new Set(elevations)) {
        const [floor,feet,head]=await Promise.all([y,y+1,y+2].map(dy=>a.block(probe(dir,step,dy))))
        if (isSafeTravelFloor(floor) && isDryWalkSpace(feet) && isDryWalkSpace(head)) return {dir,step}
      }
      const corridor=await a.block(probe(dir,step,Math.max(0,surface-1)))
      if (corridor.name!=='lava' && !isDryWalkSpace(corridor)) break
    }
    return null
  }))
  const shore=samples.filter(Boolean).sort((x,y)=>x.step-y.step)[0]
  if (shore) await a.call('control',{yaw:Math.atan2(-shore.dir[0],-shore.dir[2]),pitch:0,forward:true,
    jump:true,ms:850,stop_on:['death']})
  return shore ? '靠向已核实的岩浆边缘' : '在岩浆中先上浮寻找边缘'
}

async function stableNetherPoint(a,point) {
  try {
    const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>a.block(add(point,[0,y,0]))))
    return isSafeTravelFloor(floor) && isDryWalkSpace(feet) && isDryWalkSpace(head)
  } catch (error) {
    if (error.code==='not_loaded') return null
    throw error
  }
}

async function returnPoint(a,n,save) {
  const p=a.here(), trail=n.breadcrumbs
  let changed=false
  const joined=trail.findIndex((point,index)=>index<trail.length-1 && dist(p,point)<2.5)
  if (joined>=0 && await stableNetherPoint(a,trail[joined])) {
    trail.splice(joined+1)
    changed=true
  }
  while (trail.length>1) {
    const point=trail.at(-1)
    if (dist(p,point)>=2.5 && (dist(p,point)>36 || await stableNetherPoint(a,point)!==false)) break
    trail.pop()
    changed=true
  }
  if (changed) save()
  return trail.at(-1) || n.entry
}

async function higherReturnBank(a,n,p) {
  const previous=netherReturnBanks.get(n)
  if (previous && previous[1]>p[1] && dist(p,previous)<=14 && await stableNetherPoint(a,previous)) return previous
  const headings=[...sides,[1,0,1],[-1,0,1],[1,0,-1],[-1,0,-1]]
  const probes=[3,5,7].flatMap(length=>headings.flatMap(([x,,z])=>
    [2,3,4,5,6,7,8].map(y=>add(p,[x*length,y,z*length]))))
    .sort((x,y)=>dist(p,x)-dist(p,y) || dist(x,n.entry)-dist(y,n.entry))
  for (let i=0;i<probes.length;i+=16) {
    const points=await Promise.all(probes.slice(i,i+16).map(async point=>
      await stableNetherPoint(a,point) ? point : null))
    const bank=points.find(Boolean)
    if (bank) {netherReturnBanks.set(n,bank);return bank}
  }
  return null
}

async function nether(a,m,save,context) {
  const n=m.nether
  if (n.harvestTrip?.departing) {
    delete n.harvestTrip.departing
    n.entry=a.here();n.breadcrumbs=[n.entry];save()
  }
  if (n.harvestTrip?.pickCrafted && !n.harvestTrip.done && a.count('ancient_debris')>0 &&
      await confirmedAward(a,'minecraft:nether/obtain_ancient_debris')) {
    n.harvestTrip.done=true;n.debris=true;save()
    context.log('已核验远古残骸入包及深藏不露成就')
  }
  if(!n.entry) {n.entry=a.here();n.breadcrumbs=[n.entry];save(); context.log('实际进入下界 '+n.entry.join(','))}
  const p=a.here()
  if (!n.returning && a.status.on_ground && !a.status.in_lava && !a.status.on_fire &&
      dist(p,n.breadcrumbs.at(-1))>=5 && await stableNetherPoint(a,p)) {
    n.breadcrumbs.push(p)
    save()
  }
  if((a.status.in_lava || a.status.on_fire || a.status.health<10) && !n.returning) {n.returning=true;save()}
  if(a.status.in_lava) {
    if (!n.lavaExposure || Date.now()-n.lavaExposure.at>1800 || dist(p,n.lavaExposure.pos)>2) {
      n.lavaExposure={pos:p,at:Date.now()}
      save()
    }
    return leaveNetherLava(a)
  }
  if (m.portalHutTask==='portal') {
    if (!await confirmedAward(a,'minecraft:story/enter_the_nether')) return '等待赛事确认首次进入下界成就'
    m.portalHutTask='return'
    n.portalVisitVerified=true
    n.returning=true
    n.hutReturnCooldown={}
    save()
    context.log('赛事 API 已确认进入下界成就，立即原门返回主世界建屋')
  }
  if (a.status.on_ground===false && a.status.pos && a.status.pos[1]-p[1]>.18)
    return '等到落脚后继续下界行动'
  if (a.status.jumping && a.status.on_ground && a.status.on_fire) await a.call('posture',{jump:false})
  if(n.bastionChestVisit?.boxes?.length===2 &&
     n.bastionChestVisit.boxes.every(b=>b.done) && !n.chestReturn?.arrived) {
    const recorded=require('./nmo-bastion-return')
    if(!n.chestReturn){
      const path=recorded.readOutbound(context.journal || process.env.MC_NMO_RETURN_JOURNAL,n.entry,p)
      n.chestReturn={path,cursor:path.length-1}
      n.returning=true
      delete n.objective
      save()
      context.log('双箱处理完成，沿本次实走隧道返程 '+(path.length-1)+' 格')
    }
    if(n.chestReturn.cursor>0) {
      const initialHealth=a.status.health, started=Date.now()
      let stage
      do {
        const before=n.chestReturn.cursor
        stage=await recorded.retrace(a,n.chestReturn,save)
        if(n.chestReturn.cursor>=before || a.status.nearest_hostile?.dist<=8 || a.status.food<17 ||
          a.status.health<initialHealth || a.status.in_lava || a.status.on_fire) break
      } while(n.chestReturn.cursor>0 && Date.now()-started<4500 && a.status.dimension==='the_nether')
      return stage
    }
    return crossReturnPortal(a,n.entry,null)
  }
  if(n.returning) {
    if(dist(p,n.entry)>1.5) {
      await netherTunnel.toward(a,n.entry)
      return '沿封闭下界隧道返回传送门'
    }
    const stage=await crossReturnPortal(a,n.entry,m.portalHutTask==='return' ? n.hutReturnCooldown : null)
    if (a.status.dimension==='overworld') {n.restUntil=Date.now()+30000;save()}
    return stage
  }
  const chestVisit=n.bastionChestVisit
  if (a.status.health>=15 && a.status.food>=14 && (chestVisit?.marker || chestVisit?.boxes?.some(box=>!box.done))) {
    const marker=chestVisit.marker || chestVisit.boxes[0].pos
    const action=await require('./nmo-bastion-chests').step(a,chestVisit,marker,save,context.log)
    if (chestVisit.unavailable) {
      const skip=attempted.get(n) || new Map()
      skip.set('bastion:'+marker.join(','),Date.now()+180000)
      attempted.set(n,skip)
      delete n.bastionChestVisit
      delete n.objective
      save()
    }
    return action
  }
  if(!n.debris) {
    if(a.count('ancient_debris')>0) {
      n.debris=true;save();context.log('第一块远古残骸已入包')
    } else {
      return require('./nmo-official-debris').step(a,context.log)
    }
  }
  if (a.status.on_ground && a.status.health<18 && a.status.food<18 && a.sum(name=>FOOD.test(name))) {
    await a.food({onlyEat:true})
    return '趁脱战进食恢复生命'
  }
  const gain=a.count('blaze_rod'), wart=a.count('nether_wart')
  const options=[{kind:'scout',label:'继续沿封闭隧道探索',score:0}]
  const skip=attempted.get(n)||new Map()
  attempted.set(n,skip)
  const explorationArmor=m.ironRecovery==='complete' ? /^(?:iron|diamond|netherite)_/ : armor
  const comfortable=a.status.health>=15 && a.status.food>=14 && a.sum(s=>FOOD.test(s))>=5 &&
    Object.values(a.inventory.armor||{}).filter(i=>explorationArmor.test(i?.name||'')).length>=3
  const brewingReady=readyToBrew(a,n)
  if (comfortable && !brewingReady && (n.objective?.kind!=='visit' || !n.objective.blockLocated || n.loot!==gain+':'+wart)) {
    const earned = new Set((n.achievements ?? []).map(id => id.replace(/^minecraft:/, '')))
    for (const [type,label] of [['fortress','下界要塞'],['bastion','堡垒遗迹']]) {
      const achievement=type==='fortress'?'nether/find_fortress':'nether/find_bastion'
      const hits=await landmarks(a,n,type)
      const site=hits.find(b=>!(skip.get(type+':'+b.pos.join(','))>Date.now()))
      if (!site) continue
      options.push({kind:'visit',blockLocated:true,key:type+':'+site.pos.join(','),label,pos:site.pos,landmark:site.pos,
        distance:Math.round(dist(site.pos,p)),achievement,score:earned.has(achievement)?0:30,
        followUpScore:type==='fortress' ? 15+(gain || earned.has('nether/obtain_blaze_rod') ? 0 : 30) : 0})
    }
  }
  if (brewingReady) options.length=0
  if (!comfortable || brewingReady || options.length > 1) {
    options.push({kind:'return',label:brewingReady?'带材料回基地酿药':'返回基地补给',score:brewingReady?15:0})
  }
  const availableLoot = gain + ':' + wart
  if (n.loot !== availableLoot) {
    n.loot = availableLoot
    delete n.objective
    save()
  }
  let target=n.objective
  if (target?.kind==='visit' && !target.blockLocated) {
    delete n.objective
    target=undefined
    save()
  }
  if(!target || target.kind==='scout') {
    const input=context.env.LLM_API_KEY ? await plan(a,n,context,options) :
      options.find(option=>option.kind==='visit') || options.find(option=>option.kind==='return') || options[0]
    if(input){target=input;n.objective=input;n.lastDecision=input;save()}
  }
  if(!comfortable){n.returning=true;delete n.objective;save();return '低补给，返程整备'}
  if (!target || target.kind==='scout') {
    const heading=n.scoutHeading || 0
    const moved=await netherTunnel.toward(a,add(p,sides[heading % sides.length].map(v=>v*12)))
    if (!moved) {n.scoutHeading=(heading+1)%sides.length;save()}
    return '沿封闭隧道探索，继续搜索结构方块'
  }
  if(target.kind==='return'){n.returning=true;delete n.objective;save();return target.label}
  try {
    const fortress=target.key.startsWith('fortress:')
    if (!fortress && dist(p,target.pos)<=16 && await confirmedAward(a,'minecraft:nether/find_bastion')) {
      n.bastionChestVisit={marker:target.pos}
      save()
      return '赛事已确认进入堡垒遗迹，开始定位底层箱子'
    }
    const onFortressFloor=fortress && target.entrance && dist(p,target.entrance)<=20 &&
      a.status.on_ground && /^(?:nether_bricks|nether_brick_stairs)$/.test((await a.block(add(p,[0,-1,0]))).name) &&
      await safeStand(a,p)
    if (onFortressFloor && !target.entered) {
      target.entered=true
      save()
      context.log('已核实到达下界要塞走廊，从当前脚位搜索 '+p.join(','))
      return '从核实的走廊进入下界要塞'
    }
    if (dist(p,target.pos)>12 && !onFortressFloor) {
      if (await netherTunnel.toward(a,target.entrance || target.pos)) return '沿封闭下界隧道接近'+target.label
      skip.set(target.key,Date.now()+30000)
      delete n.objective
      save()
      return '结构进路没有安全站位，重新规划'
    }
    if (target.entrance && !target.entered) {
      if (dist(p,target.entrance)>1) {
        await netherTunnel.toward(a,target.entrance)
        return '沿封闭下界隧道接近结构入口'
      }
      target.entered=true
      save()
      context.log('已抵达要塞入口 '+target.entrance.join(','))
      return '从核实的入口进入下界要塞'
    }
    if(fortress){
      const crops=await a.find(['nether_wart'],28,12)
      if(!wart && crops.length && (a.status.nearest_hostile?.dist??Infinity)>8) {
        for (const crop of crops) {
          if ((await a.block(add(crop.pos,[0,-1,0]))).name!=='soul_sand') continue
          if (dist(p,crop.pos)>3.5) {
            const stand=(await Promise.all(sides.map(async direction=>{
              const point=add(crop.pos,direction)
              return await safeStand(a,point) ? point : null
            }))).filter(Boolean).sort((x,y)=>dist(x,p)-dist(y,p))[0]
            if (!stand) continue
            await netherTunnel.toward(a,stand)
            return '走到地狱疣附近的安全落脚点'
          }
          await a.call('dig',{pos:crop.pos,collect:true,stop_on:['hurt','death']})
          await a.refresh()
          if (a.count('nether_wart')) context.log('已核实拾取地狱疣 '+crop.pos.join(','))
          return '沿实际站位采集地狱疣'
        }
      }
      const blaze=(await a.call('get_entities',{types:['blaze'],radius:20})).entities.find(e=>e.dist<12)
      if(blaze && gain<2 && comfortable) {
        const sword=a.tool('sword')
        if(sword)await a.equip(sword)
        await a.call('attack',{entity_id:blaze.id,weapon:sword,chase:false,max_hits:2,timeout:4000,stop_on:['hurt','death']})
        return '分段迎击烈焰人'
      }
    }
    const markers=fortress?['nether_bricks','nether_brick_stairs']:['polished_blackstone_bricks','gilded_blackstone']
    const nearbyLandmark=onFortressFloor ? p : target.entrance ?? target.landmark ?? target.pos
    const candidates=(await a.find(markers,16,12)).filter(b=>dist(b.pos,nearbyLandmark)<18)
    const visited=target.visited ??= []
    for (const block of candidates) {
      const stand=add(block.pos,[0,1,0]), key=stand.join(',')
      if (visited.includes(key) || dist(stand,p)<2.5 || !await safeStand(a,stand)) continue
      visited.push(key)
      save()
      try {
        await netherTunnel.toward(a,stand)
        return '经实测站位搜索'+target.label
      } catch(error) {
        if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
      }
    }
    const obtained=await a.call('advancements',{status:'completed',include_recipes:false,
      ids:['nether/find_fortress','nether/find_bastion','nether/obtain_blaze_rod']})
    n.achievements=obtained.advancements.map(item=>item.id)
    await netherTunnel.toward(a,add(p,[1,0,0]))
    skip.set(target.key,Date.now()+60000)
    delete n.objective;save()
    return '核验结构进度后重新规划'
  }catch(error){
    if (error.code==='interrupted' || error.code==='movement_interrupted') return '结构进路受突发威胁中断'
    if(!recoverable.has(error.code))throw error
    skip.set(target.key,Date.now()+120000);delete n.objective;save()
    context.log('结构目标暂不可达，重新规划 '+target.label+' '+error.code)
    return '当前结构进路受阻，评估退路'
  }
}

async function step(a,m,save,context) {
  if(!m.nether){m.nether={};save()}
  if(a.status.dimension==='overworld' && m.nether.chestReturn) {
    if(!m.nether.chestReturn.arrived) {
      m.nether.chestReturn.arrived=a.here()
      m.nether.returning=false
      save()
      context.log('官方已确认携带双箱战利品回到主世界 '+a.here().join(','))
    }
    if (context.env.MC_NMO_ARMOR_AFTER_CHEST === true || context.env.MC_NMO_ARMOR_AFTER_CHEST === '1')
      return require('./nmo-armored').step(a,m,save,context,siteForTable)
    return '已回主世界，等候下一项任务'
  }
  return a.status.dimension==='the_nether'?nether(a,m,save,context):overworld(a,m,save,context)
}

module.exports={step,plan};
