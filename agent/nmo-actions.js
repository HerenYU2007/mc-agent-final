const { wallStep, solid: tunnelSolid } = require('./nmo-wall-mining')
// All world observations and actions go through the competition HTTP API.
const {setTimeout:delay} = require('node:timers/promises')
const { createMovement } = require('./nmo-movement')
const { createWaterEscape, swimToward, verifiedShore, crossingBank } = require('./nmo-swim')
const ORE_KINDS = {
  coal: ['coal_ore', 'deepslate_coal_ore'],
  iron: ['iron_ore', 'deepslate_iron_ore'],
  copper: ['copper_ore', 'deepslate_copper_ore'],
  gold: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  diamond: ['diamond_ore', 'deepslate_diamond_ore'],
  lapis: ['lapis_ore', 'deepslate_lapis_ore'],
  redstone: ['redstone_ore', 'deepslate_redstone_ore'],
  emerald: ['emerald_ore', 'deepslate_emerald_ore'],
  quartz: ['nether_quartz_ore'],
  debris: ['ancient_debris'],
}
const { createDefense, clearSight } = require('./nmo-defense')
const { createWaterClutch } = require('./nmo-water-bucket')
const { planBlastGuard, createEmergencyCover } = require('./nmo-emergency-cover')
const { LOG_NAMES, STONE_TARGETS, STONE_DROPS, RUBBLE } = require('./config')
const {blocksByName,itemsByName,blockCollisionShapes} = require('minecraft-data')('1.21.11')
const AIR = new Set(['air', 'cave_air', 'void_air'])
const itemName = entity => (entity.item || '').replace(/x\d+$/, '').replace(/^minecraft:/, '')
const DANGER = /water|lava|bubble_column|magma|campfire|cactus|powder_snow|fire$/
const archer = name => /^(skeleton|stray|bogged|pillager)$/.test(name)
const recoveryMelee = ['zombie','zombie_villager','husk','spider','cave_spider']
const recoveryMeleeRange = 7
const shoreMelee = foe => recoveryMelee.includes(foe.name) || foe.name==='drowned' || foe.name==='vindicator'
const possibleTridentThrower = foe => foe.name==='drowned' && foe.dist>5
const archerPressureRange = name => name==='pillager' ? 24 : name==='drowned' ? 16 : 20
const neutralUntilAttacked = new Set(['enderman', 'zombified_piglin'])
const retreatSpace = ({name,properties}) => blocksByName[name]?.boundingBox === 'empty' &&
  !DANGER.test(name) && !/cobweb|berry_bush|pointed_dripstone|seagrass|kelp/.test(name) &&
  String(properties?.waterlogged) !== 'true'
const retreatFloor = ({name,properties}) => blocksByName[name]?.boundingBox === 'block' &&
  !DANGER.test(name) && String(properties?.waterlogged) !== 'true'
const walkSpace = block => AIR.has(block.name) ||
  (block.name==='snow' && Number(block.properties?.layers)===1 ||
    /^(?:leaf_litter|short_grass|tall_grass|fern|large_fern|short_dry_grass|tall_dry_grass|bush)$/.test(block.name)) &&
  retreatSpace(block)
const stairSpace = block => walkSpace(block) ||
  /^(?:soul_)?(?:wall_)?torch$/.test(block.name) && retreatSpace(block)
const SOFT = /^(dirt|grass_block|podzol|rooted_dirt|clay|gravel|andesite|diorite|granite|tuff|stone|deepslate|netherrack|sandstone)$/
const isLeaf = name => name.endsWith('_leaves')
const STAIR_STONE = /^(?:calcite|dripstone_block|cobblestone|cobbled_deepslate|(?:deepslate_)?(?:iron|coal|copper|gold|redstone|lapis|emerald|diamond)_ore)$/
const STAIR_HAZARD = /^(?:gravel|sand|red_sand|pointed_dripstone)$/
const FOOD =
  /^(bread|cooked_.+|apple|carrot|baked_potato|sweet_berries|melon_slice)$/
const RAW_FOOD = /^(beef|mutton|porkchop|chicken|rabbit|cod|salmon|potato)$/
const DELTAS = [
  [1, 0, 0],
  [0, 0, 1],
  [-1, 0, 0],
  [0, 0, -1],
]
const ORES = {
  wood: [...LOG_NAMES],
  cobble: ['stone'],
  stone: [...STONE_TARGETS],
  ...ORE_KINDS,
}
const ORE_DROPS = {
  coal: 'coal', iron: 'raw_iron', copper: 'raw_copper', gold: 'raw_gold', diamond: 'diamond',
  lapis: 'lapis_lazuli', redstone: 'redstone', emerald: 'emerald', quartz: 'quartz', debris: 'ancient_debris',
}
const ORE_LEVEL = { coal: 60, iron: 18, copper: 48, gold: -16, diamond: -53,
  lapis: 0, redstone: -48, emerald: 100, quartz: 48, debris: 15 }
const canHarvestOre = (name, pick) => Boolean(blocksByName[name]?.harvestTools?.[itemsByName[pick]?.id])
const add = (a, b) => a.map((v, i) => v + b[i])
const dist = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]))
async function refugeExitOpen(origin, block, {allowCanopy=false}={}) {
  const column = await Promise.all([1,2,3,4,5,6].map(height=>block(add(origin,[0,height,0]))))
  if (allowCanopy && AIR.has(column[0].name) &&
      column.slice(1).some(cell=>cell.name.endsWith('_leaves')) &&
      column.slice(1).every(cell=>AIR.has(cell.name) || cell.name.endsWith('_leaves')) &&
      /^(?:grass_block|podzol|mycelium)$/.test((await block(add(origin,[0,-1,0]))).name)) return true
  return column.every(cell=>AIR.has(cell.name)) &&
    (column[0].sky_light === undefined || column[0].sky_light === 15)
}
const gearRank = (name) =>
  ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite'].indexOf(name.split('_')[0])
const recoverable = new Set([
  'movement_interrupted',
  'move_unconfirmed',
  'path_not_found',
  'stalled',
  'out_of_reach',
  'not_loaded',
  'nothing_to_dig',
  'undiggable',
  'dig_unconfirmed',
  'unsafe_dig_target',
  'protected_region',
  'timeout',
  'path_timeout',
  'no_support',
  'occupied',
  'place_failed',
])
function actions(api, memory, save, log, chooseTarget, {
  batchTerrain = false, fastWoodApproach = false,
} = {}) {
  let status,
    inventory,
    cooldown = new Map(),
    direction = 0
  const oreRouteCooldown = new Map()
  const recentMiningStands = new Map()
  const recentlyLeftStand = pos => recentMiningStands.get([status.dimension,...pos].join(','))>Date.now()
  const rawCall=(name,body)=>api.call(name,body)
  const tunnelIO={call:rawCall,block:pos=>rawCall('get_block',{pos}),
    here:()=>here(),refresh:()=>refresh(),count:id=>count(id),tool:kind=>tool(kind),get status(){return status}}
  const netherTravel=require('./nmo-nether-tunnel')
  const stoppedTravel=()=>Object.assign(Error('下界隧道尚未抵达目标，重新观测'),{code:'movement_interrupted'})
  async function call(name,body={}) {
    if(status?.dimension!=='the_nether' || status.in_lava) return rawCall(name,body)
    if(name==='attack') return rawCall(name,{...body,chase:false})
    if(name==='control' && (body.forward || body.back || body.left || body.right)) {
      const yaw=body.yaw ?? status.yaw
      if(!Number.isFinite(yaw)) throw stoppedTravel()
      const forward=Number(!!body.forward)-Number(!!body.back), side=Number(!!body.right)-Number(!!body.left)
      const dx=-Math.sin(yaw)*forward+Math.cos(yaw)*side,dz=-Math.cos(yaw)*forward-Math.sin(yaw)*side
      const d=Math.abs(dx)>Math.abs(dz)?[Math.sign(dx),0,0]:[0,0,Math.sign(dz)]
      const before=[...status.pos]
      if(!await netherTravel.segment(tunnelIO,d,0)) throw stoppedTravel()
      return {pos:status.pos,moved:dist(before,status.pos),on_ground:status.on_ground}
    }
    if(name==='move_to') {
      let target=body.pos
      if(!Array.isArray(target) && body.entity_id!==undefined)
        target=(await rawCall('get_entities',{radius:32})).entities.find(e=>e.id===body.entity_id)?.pos
      if(!Array.isArray(target)) throw stoppedTravel()
      const goal=target.map(Math.floor),range=body.range ?? 1
      if(dist(here(),goal)>range && !await netherTravel.toward(tunnelIO,goal)) throw stoppedTravel()
      const arrived=dist(here(),goal)<=range
      if(!arrived && !body.allow_partial) throw stoppedTravel()
      return {pos:status.pos,dist:dist(here(),goal),partial:!arrived}
    }
    // These APIs may otherwise pathfind to a distant block or chase a drop.
    if(['dig','place','interact_block','window/view','window/act'].includes(name)) {
      const pos=body.pos || body.target?.pos
      const underWindow=name.startsWith('window/') && Array.isArray(pos) &&
        here()[0]===pos[0] && here()[2]===pos[2] && pos[1]-here()[1]===3
      if(Array.isArray(pos) && !underWindow && dist(status.pos,pos)>3) {
        await netherTravel.toward(tunnelIO,pos)
        throw stoppedTravel()
      }
      if(name==='dig' && Array.isArray(pos)) {
        if((await block(pos)).name==='ancient_debris') throw stoppedTravel()
        return rawCall(name,{...body,collect:false})
      }
    }
    return rawCall(name,body)
  }
  async function refresh() {
    ;[status, inventory] = await Promise.all([call('status'), call('inventory')])
  }
  const count = (name) => inventory.items.reduce((v, i) => v + (i.name === name ? i.count : 0), 0)
  const sum = (predicate) => inventory.items.reduce((v, i) => v + (predicate(i.name) ? i.count : 0), 0)
  const has = (name) =>
    !!count(name) ||
    [...Object.values(inventory.armor || {}), inventory.offhand].some((i) => i?.name === name)
  const vulnerableToArrows = s => s.health<=12 || !has('shield') &&
    Object.values(inventory.armor || {}).filter(item=>item?.name).length<2
  const tool = (kind) =>
    inventory.items
      .filter((i) => i.name.endsWith('_' + kind))
      .sort((a, b) => gearRank(b.name) - gearRank(a.name))[0]?.name
  const remainingUses = item => item?.durability?.[0] ??
    (itemsByName[item?.name]?.maxDurability ?? 0)-(item?.durability_used ?? 0)
  const here = () => status.pos.map(Math.floor)
  const block = (pos) => call('get_block', { pos })
  function terrainReads() {
    const reads = new Map()
    return pos => {
      const key = pos.join(',')
      if (!reads.has(key)) reads.set(key, block(pos))
      return reads.get(key)
    }
  }
  const find = async (types, radius = 32, limit = 24, opts = {}) =>
    (await call('find_blocks', { types, radius, limit, ...opts })).blocks
  const move = createMovement(call)
  let refugeDrop
  const clutch = createWaterClutch(call, () => inventory && count('water_bucket') > 0, log)
  const waterClutch = {
    ...clutch,
    check:s=>refugeDrop && Array.isArray(s.pos) && s.dimension==='overworld' && !s.in_lava && !s.on_fire &&
      Math.floor(s.pos[0])===refugeDrop[0] && Math.floor(s.pos[2])===refugeDrop[2] &&
      s.pos[1]>=refugeDrop[1] && s.pos[1]<=refugeDrop[1]+3.25 ? false : clutch.check(s),
  }
  const defense = createDefense(call, waterClutch, {
    sheltering:()=>Boolean(memory.rejoinRefuge),
    retreating:()=>Boolean(retreatState),
    keepShield:()=>Boolean(retreatState?.caveStand),
  })
  const escapeWater = createWaterEscape(call,{
    stepMaterial:()=>['cobblestone','cobbled_deepslate','dirt'].find(name=>count(name)>0),log,
  })
  let waterEscapeActive = false
  let shoreGuardUntil = 0
  let waterEscapeDeath
  let shoreHealth, shoreHits = []
  const failedFireRoutes = new Map()
  const emergencyCover = createEmergencyCover({call,block,count,tool,food,recoverable,log})
  let blastGuard
  const retreatMotion = (name,body) => defense.duringRetreatMovement(() => call(name,body))
  const retreatMove = createMovement((name,body) =>
    name === 'control' || name === 'move_to' ? retreatMotion(name,body) : call(name,body))
  let stationExit
  let committedOre
  let nearbyPhantoms = [], nextPhantomScan = 0
  const sightCache = new Map()
  const attackingNeutralMobs = new Map()
  let neutralEventCursor=0, nextNeutralPoll=0, lastNeutralHealth, nextEndermanAvoidance=0
  const endermanAvoidanceRange = s => s.health<16 || !has('shield') ? 10 : 5
  async function activeFoes(foes) {
    const wearingGold=Object.values(inventory.armor || {}).some(item=>item?.name?.startsWith('golden_'))
    const neutral = name=>neutralUntilAttacked.has(name) || wearingGold && name==='piglin'
    if (!foes.some(foe=>neutral(foe.name))) return foes
    const now=Date.now()
    const justHurt=status.health<lastNeutralHealth
    lastNeutralHealth=status.health
    if (now>=nextNeutralPoll || justHurt) {
      nextNeutralPoll=now+650
      const {events,last_seq}=await call('events',{since:neutralEventCursor,limit:500})
      neutralEventCursor=last_seq
      for (const event of events) {
        if (event.type==='death' || event.type==='spawn') attackingNeutralMobs.clear()
        if (event.type==='hurt' && now-event.t<30000 &&
            (neutralUntilAttacked.has(event.source_entity?.name) || event.source_entity?.name==='piglin'))
          attackingNeutralMobs.set(event.source_entity.id,event.t+30000)
      }
      for (const [id,until] of attackingNeutralMobs) if (until<=now) attackingNeutralMobs.delete(id)
    }
    return foes.filter(foe=>!neutral(foe.name) || attackingNeutralMobs.has(foe.id))
  }
  async function exposedThreat(origin, foe) {
    const distance = dist(origin, foe.pos)
    if (status.on_ground && !status.in_water && /^(zombie|husk|zombie_villager)$/.test(foe.name) &&
        origin[1]-foe.pos[1]>3.5) return false
    const key = [foe.id, status.dimension, ...origin.map(v => Math.floor(v * 2)), ...foe.pos.map(v => Math.floor(v * 2))].join(',')
    const cached = sightCache.get(key)
    if (cached && cached.until > Date.now()) return cached.result
    if (sightCache.size >= 128) sightCache.clear()
    const lowMob = /spider|slime|silverfish|mite/.test(foe.name || '')
    const heights = lowMob ? [0.45, 0.75] : [0.85, 1.45]
    const result = Promise.all(heights.map((height, i) =>
      clearSight(call, add(origin, [0, i ? 1.55 : 1.1, 0]), add(foe.pos, [0, height, 0]))
    )).then(rays => rays.some(Boolean) || archer(foe.name) &&
      clearSight(call,add(origin,[0,1.75,0]),add(foe.pos,[0,1.74,0]))).catch(error => {
      if (error.code === 'not_loaded') return distance <= 3
      throw error
    })
    sightCache.set(key, { until: Date.now() + 420, result })
    return result
  }
  async function nearThreat(origin, foes, radius = 8) {
    const near = await activeFoes(foes.filter(foe => dist(origin, foe.pos) <= radius))
    return (await Promise.all(near.map(foe => exposedThreat(origin, foe)))).some(Boolean)
  }
  const eye = () => add(status.pos, [0,1.62,0])
  const center = pos => add(pos, [.5, .5, .5])
  async function canReachBlockFace(pos, read, from = eye()) {
    const to = center(pos)
    if (dist(from,to) > 4.35) return false
    const readSight = (_, {pos}) => read(pos)
    if (await clearSight(readSight, from, to)) return true
    for (const axis of [0,1,2]) {
      if (Math.abs(from[axis] - to[axis]) < 0.5) continue
      const face = [...to]
      face[axis] += Math.sign(from[axis] - to[axis]) * 0.49
      if (dist(from,face) <= 4.35 && await clearSight(readSight,from,face)) return true
    }
    return false
  }
  async function harvestApproachStand(target, read, unsafe, {distant=false, batchSize=1}={}) {
    const start=here()
    const level=distant ? target[1]+1 : start[1]
    const offsets=[[0,0,0],...DELTAS.flatMap(dir=>[1,2].map(step=>dir.map(value=>value*step)))]
    const candidates=offsets.flatMap(offset=>[0,1,-1,2,-2].map(y=>
      [target[0]+offset[0],level+y,target[2]+offset[2]]))
      .filter(pos=>dist(start,pos)>0 && (distant || dist(start,pos)<=7) && Math.abs(pos[1]-target[1])<=4 &&
        (pos[0]!==target[0] || pos[2]!==target[2] || target[1]>=pos[1]+2))
      .sort((a,b)=>dist(start,a)-dist(start,b))
      .filter(pos=>dist(add(pos,[.5,1.62,.5]),center(target))<=4.35)
    for (let startIndex=0;startIndex<candidates.length;startIndex+=batchSize) {
      const group=candidates.slice(startIndex,startIndex+batchSize)
      const terrain=await Promise.allSettled(group.map(pos=>
        Promise.all([-1,0,1].map(y=>read(add(pos,[0,y,0]))))))
      for (const [index,pos] of group.entries()) {
        const result=terrain[index]
        if (result.status==='rejected') throw result.reason
        const [floor,feet,head]=result.value
        if (!retreatFloor(floor) || !retreatSpace(feet) || !retreatSpace(head) ||
            !await canReachBlockFace(target,read,add(pos,[.5,1.62,.5])) || unsafe && await unsafe(pos)) continue
        return pos
      }
    }
    return null
  }
  async function openWoodApproach(target, read, unsafe) {
    const start=here()
    const overhead=add(start,[0,2,0])
    const ceiling=await read(overhead)
    if (isLeaf(ceiling.name) && ceiling.diggable && String(ceiling.properties?.waterlogged)!=='true' &&
        await canReachBlockFace(overhead,read) &&
        await canReachBlockFace(target,pos=>dist(pos,overhead)===0 ? Promise.resolve({name:'air'}) : read(pos)) &&
        !await unsafe(start)) {
      await guardedDig(overhead,false)
      return true
    }
    const candidates=DELTAS.map(dir=>add(start,dir))
      .filter(pos=>dist(pos,target)<dist(start,target))
      .sort((a,b)=>dist(a,target)-dist(b,target))
    for (const pos of candidates) {
      const cells=[pos,add(pos,[0,1,0])]
      const [floor,...space]=await Promise.all([read(add(pos,[0,-1,0])),...cells.map(read)])
      if (!retreatFloor(floor) || isLeaf(floor.name) || STAIR_HAZARD.test(floor.name) ||
          !space.every(block=>retreatSpace(block) || isLeaf(block.name) && block.diggable &&
            String(block.properties?.waterlogged)!=='true') ||
          !space.some(block=>isLeaf(block.name)) || await unsafe(pos)) continue
      const leaves=cells.filter((_,index)=>isLeaf(space[index].name))
      if (!await canReachBlockFace(leaves[0],read)) continue
      await guardedDig(leaves[0],false)
      return true
    }
    return false
  }
  async function equip(item, slot = 'hand') {
    const receipt = await call('equip', { item, slot })
    if (slot === 'hand' && receipt?.held?.name === item) status = {...status, held:receipt.held}
    return receipt
  }
  async function craft(item, quantity = 1) {
    const before = count(item)
    const request = { item, count: quantity }
    try { await call('craft', request) }
    catch (error) {
      if (error.code!=='path_not_found' || !memory.crafting_table) throw error
      await refresh()
      const table = memory.crafting_table
      const origin = here()
      const inTableChunk = ([x,,z]) => (x>>4)===(table[0]>>4) && (z>>4)===(table[2]>>4)
      if (inTableChunk(origin) || dist(origin,table)>4 || (await block(table)).name!=='crafting_table') throw error
      let reached = false
      for (const side of DELTAS) {
        const stand = add(table,side)
        if (!inTableChunk(stand)) continue
        const [floor,feet,head] = await Promise.all([block(add(stand,[0,-1,0])),block(stand),block(add(stand,[0,1,0]))])
        if (!retreatFloor(floor) || !retreatSpace(feet) || !retreatSpace(head)) continue
        try {
          await walkWithDangerCheck(()=>move(stand,0,{localStep:true}))
          await refresh()
          if (inTableChunk(here()) && dist(here(),table)<=2) { reached = true; break }
        } catch (moveError) {
          if (!recoverable.has(moveError.code) || moveError.code==='movement_interrupted') throw moveError
        }
      }
      if (!reached) {
        if (!(await reclaim('crafting_table')) || !(await station('crafting_table',{sameChunk:true}))) throw error
      }
      await call('craft', request)
    }
    await refresh()
    if (count(item) <= before) throw Error('合成后未在背包确认 ' + item)
    log('已合成 ' + item + ' × ' + (count(item) - before))
  }
  async function prioritize(objective, entries, describe) {
    if (!chooseTarget || entries.length < 2) return entries
    const origin = here()
    const health = status.health
    const options = entries.slice(0, 12).map(describe)
    const choice = await chooseTarget({ objective, position: origin, health, food: status.food, options })
    if (choice === undefined) return entries
    const fresh = await call('status')
    if (
      !fresh.ready ||
      fresh.alive === false ||
      fresh.busy ||
      fresh.gamemode !== 'survival' ||
      fresh.dimension !== status.dimension ||
      fresh.health < health ||
      dist(fresh.pos, origin) > 3
    )
      return []
    if (fresh.nearest_hostile?.dist <= 8) {
      const { entities } = await call('get_entities', { types: ['hostile'], radius: 8 })
      if (await nearThreat(fresh.pos, entities)) return []
    }
    if (choice === null || choice === 0) return entries
    return [entries[choice], ...entries.filter((_, i) => i !== choice)]
  }
  const explorationTrail = new Map()
  const explorationFailures = new Map()
  async function walkWithDangerCheck(walk, {lighting=false,rearmingWood=false,hunting=false,dryHunt=false,cane=false}={}) {
    if (status.dimension!=='overworld' || !lighting && !rearmingWood && !hunting && !dryHunt && !cane &&
        (!status.on_ground || status.in_water || has('shield'))) return walk()
    const monitor=new AbortController()
    let interrupted
    const watch=(async()=>{
      while (!monitor.signal.aborted) {
        await delay(240,undefined,{signal:monitor.signal})
        if (monitor.signal.aborted) return
        const fresh=await call('status')
        if (fresh.busy!=='move_to') continue
        if ((lighting || rearmingWood || dryHunt || cane) && fresh.in_water) {
          if (!monitor.signal.aborted) {
            interrupted={message:lighting ? '照明途中进入水道，停止寻路并优先上岸' :
              cane ? '接近甘蔗时进入水道，检查目标侧干岸' :
              dryHunt ? '备粮途中进入水道，停止寻路' :
              '装备重整途中进入水道，停止采木寻路',enteredWater:true}
            await call('stop',{})
          }
          return
        }
        const watchArchers=rearmingWood || fresh.health<12 && !has('shield')
        const watchMelee=rearmingWood && !has('shield') &&
          Object.values(inventory.armor || {}).filter(item=>item?.name).length<2
        const endermanRange=fresh.in_water ? 0 : endermanAvoidanceRange(fresh)
        const radius=watchArchers ? 18 : 6
        const scanRadius=Math.max(radius,endermanRange)
        if (!(fresh.nearest_hostile?.dist<=scanRadius)) continue
        const types=watchArchers ? ['creeper','skeleton','stray','bogged','pillager'] : ['creeper']
        if (watchMelee) types.push(...recoveryMelee)
        if (endermanRange) types.push('enderman')
        const {entities}=await call('get_entities',{types,radius:scanRadius})
        const threats=entities.filter(foe=>foe.name==='creeper' ? foe.dist<=6 :
          watchArchers && archer(foe.name) || watchMelee && recoveryMelee.includes(foe.name) && foe.dist<=recoveryMeleeRange)
        const endermen=entities.filter(foe=>foe.name==='enderman' && foe.dist<=endermanRange)
        const approachingEnderman=endermen.length>0 &&
          (await Promise.all(endermen.map(foe=>exposedThreat(fresh.pos,foe)))).some(Boolean)
        if (!approachingEnderman && !await nearThreat(fresh.pos,threats,radius)) continue
        if (!monitor.signal.aborted) {
          const message=approachingEnderman ? '移动期间接近可见末影人，停止寻路并低头绕行'
            : watchArchers ? '移动期间发现可见威胁，停止寻路并寻找掩体'
              : '移动期间有苦力怕接近，立即交回避险'
          interrupted={message}
          await call('stop',{})
        }
        return
      }
    })().catch(()=>{})
    try {
      return await walk()
    } finally {
      monitor.abort()
      await watch
      if (interrupted)
        throw Object.assign(Error(interrupted.message),{code:'movement_interrupted',enteredWater:interrupted.enteredWater})
    }
  }
  async function guardEscapeDetour(walk,origin,{watchCreepers,watchMelee}) {
    const monitor=new AbortController()
    const types = [...(watchCreepers ? ['creeper'] : []), ...(watchMelee ? recoveryMelee : [])]
    let dangerousDetour
    const watch=(async()=>{
      while (!monitor.signal.aborted) {
        await delay(120,undefined,{signal:monitor.signal})
        const fresh=await call('status')
        if (monitor.signal.aborted || fresh.busy!=='move_to' ||
            !(fresh.nearest_hostile?.dist<=6) || dist(origin,fresh.pos)<.3) continue
        const {entities}=await call('get_entities',{types,radius:6})
        let detour
        for (const foe of entities) {
          if (!types.includes(foe.name) || dist(fresh.pos,foe.pos)>(foe.name==='creeper'?4.5:4.1) ||
              dist(fresh.pos,foe.pos)+.3>=dist(origin,foe.pos)) continue
          if (foe.name!=='creeper' && !await exposedThreat(fresh.pos,foe)) continue
          detour=foe.name
          break
        }
        if (!detour || monitor.signal.aborted) continue
        dangerousDetour=detour
        await call('stop',{})
        return
      }
    })().catch(()=>{})
    try {
      return await walk()
    } finally {
      monitor.abort()
      await watch
      if (dangerousDetour==='creeper')
        throw Object.assign(Error('撤离路径折回苦力怕附近，已中断寻路'),{code:'creeper_detour'})
      if (dangerousDetour)
        throw Object.assign(Error('撤离路径折回近战怪附近，已中断寻路'),{code:'melee_detour'})
    }
  }
  async function explore(away, {seekWood=false, seekUnvisited=false, localExit=false, toward, rearmingWood=false, lighting=false,
    minY=-Infinity, coverFrom=[]}={}) {
    const floor = here()
    const dimension = status.dimension
    const now = Date.now()
    for (const [spot, expiry] of explorationFailures) if (expiry <= now) explorationFailures.delete(spot)
    if (localExit) for (const [spot, expiry] of recentMiningStands) if (expiry <= now) recentMiningStands.delete(spot)
    const recent = (explorationTrail.get(dimension) || []).filter(point => point.until > now)
    if (!away) {
      recent.push({ pos: floor, until: now + 100000 })
      if (recent.length > 40) recent.splice(0, recent.length - 40)
      explorationTrail.set(dimension, recent)
    }
    let choices = DELTAS.map((_, i) => DELTAS[(direction + i) % 4])
    direction = (direction + 1) % 4
    if (away) choices.sort((a, b) => dist(add(floor, b), away) - dist(add(floor, a), away))
    else if (toward) choices.sort((a,b)=>dist(add(floor,a),toward)-dist(add(floor,b),toward))
    const leavingSearchedArea = (seekWood || seekUnvisited && !toward && !away) && recent.length>=5
    if (leavingSearchedArea) {
      const visited = direction => {
        const edge=add(floor,direction.map(value=>value*18))
        return recent.reduce((total,point)=>total+Math.max(0,14-Math.hypot(point.pos[0]-edge[0],point.pos[2]-edge[2])),0)
      }
      choices.sort((a,b)=>visited(a)-visited(b))
      const options=choices.filter(dir=>visited(dir)<=visited(choices[0])+4)
      const selected=await prioritize('explore',options,direction=>({direction}))
      if (!selected.length) return false
      choices=[...selected,...choices.filter(dir=>!options.includes(dir))]
    } else if (!away && !toward) choices = await prioritize('explore', choices, (direction) => ({ direction }))
    const distances = localExit ? [2,1,4] : rearmingWood ? [6,3] :
      away ? [8,4,2] : leavingSearchedArea ? [18,14,8,4,2] : [8,14,4,2]
    const heightOffsets = localExit && !toward ? [0] : [0,1,-1]
    if (!localExit) heightOffsets.push(2,-2)
    for (const v of choices) {
      for (const steps of distances) {
        const x = floor[0] + steps * v[0],
          z = floor[2] + steps * v[2]
        if (!away && !localExit && recent.some(point =>
          (point.pos[0]!==floor[0] || point.pos[2]!==floor[2]) &&
          Math.hypot(point.pos[0]-x, point.pos[2]-z) < 2.6))
          continue
        for (const dy of heightOffsets) {
          const pos = [x, floor[1] + dy, z]
          if (pos[1]<minY) continue
          const spot = [dimension, ...pos].join(',')
          const attempt = localExit ? spot + ',local' : spot
          if ((!away || localExit) && explorationFailures.has(attempt) ||
              localExit && (recentlyLeftStand(pos) || explorationFailures.has(spot+',water'))) continue
          const [below, feet, head] = await Promise.all(
            [
              [0, -1, 0],
              [0, 0, 0],
              [0, 1, 0],
            ].map((off) => block(add(pos, off))),
          )
          const space = localExit ? retreatSpace : walkSpace
          if (!retreatFloor(below) || !space(feet) || !space(head))
            continue
          if (coverFrom.length) {
            const stand=add(pos,[.5,0,.5])
            const midpoint=stand.map((value,index)=>(value+status.pos[index])/2)
            if (await nearThreat(stand,coverFrom) || await nearThreat(midpoint,coverFrom)) continue
          }
          try {
            const walk=()=>move(pos,localExit ? 0 : 1,coverFrom.length ? {localStep:true} :
              lighting ? {skipDetour:recentlyLeftStand} : undefined)
            const moved = await (away ? walk() : walkWithDangerCheck(walk,{rearmingWood,lighting}))
            if (localExit) recentMiningStands.set([dimension,...floor].join(','), Date.now() + 90000)
            if (chooseTarget && moved?.pos) log('探索移动至 ' + moved.pos.join(','))
            return true
          } catch (e) {
            if (rearmingWood && e.enteredWater) {
              explorationFailures.set(attempt, Date.now() + 120000)
              explorationFailures.set(spot+',water', Date.now() + 120000)
            }
            if (!recoverable.has(e.code) || e.code==='movement_interrupted') throw e
            if (!away || localExit) explorationFailures.set(attempt, Date.now() + 12000)
            if (!away && !localExit) {
              const fresh=await call('status')
              if (fresh.alive===false || fresh.dimension && fresh.dimension!==dimension || fresh.health<status.health ||
                  fresh.nearest_hostile?.dist<=8 && await nearThreat(fresh.pos,
                    (await call('get_entities',{types:['hostile'],radius:8})).entities)) {
                throw Object.assign(Error('探索路线失败后发现近处威胁'),{code:'movement_interrupted'})
              }
            }
          }
        }
      }
    }
    return false
  }
  let sectionUnavailableUntil = 0
  async function passageBlocks(positions) {
    const read = terrainReads()
    if (!batchTerrain || Date.now() < sectionUnavailableUntil) return Promise.all(positions.map(read))
    const groups = new Map()
    for (const pos of positions) {
      const section = pos.map(value=>Math.floor(value/16))
      const key = section.join(',')
      if (!groups.has(key)) groups.set(key,{section,positions:new Map()})
      groups.get(key).positions.set(pos.join(','),pos)
    }
    const known = new Map()
    // A passage is short-lived. Refresh sections for each check, including after block placement.
    for (const {section,positions:members} of groups.values()) {
      if (members.size<3 || Date.now()<sectionUnavailableUntil) continue
      const [cx,cy,cz]=section
      let reply
      try {
        reply=await call('get_section',{cx,cy,cz,encoding:'flat'})
      } catch (error) {
        if (error.code==='unknown_api' || error.code==='not_found') sectionUnavailableUntil=Infinity
        else if (error.code==='rate_limited') sectionUnavailableUntil=Date.now()+1000
        else if (!['not_loaded','out_of_range'].includes(error.code)) throw error
        continue
      }
      const origin=section.map(value=>value*16)
      if (reply?.encoding!=='flat' || reply.order!=='yzx' || reply.data?.length!==4096 ||
          !origin.every((value,index)=>reply.origin?.[index]===value) || !Array.isArray(reply.palette)) continue
      for (const [key,pos] of members) {
        const [x,y,z]=pos.map((value,index)=>value-origin[index])
        const name=reply.palette[reply.data[(y*16+z)*16+x]]
        if (typeof name==='string' && name!=='occluded') known.set(key,{name})
      }
    }
    return Promise.all(positions.map(pos=>known.get(pos.join(',')) ?? read(pos)))
  }
  async function unsafePassage(cells, checkBelow=false) {
    const offsets=checkBelow?[...DELTAS,[0,-1,0]]:DELTAS
    const wallsAt=offsets.flatMap(off=>cells.map(pos=>add(pos,off)))
    const ceilingAt=cells.map(pos=>add(pos,[0,1,0]))
    const blocks=await passageBlocks([...wallsAt,...ceilingAt])
    const walls=blocks.slice(0,wallsAt.length), ceiling=blocks.slice(wallsAt.length)
    return walls.some(b=>DANGER.test(b.name) || b.name==='pointed_dripstone') ||
      ceiling.some(b=>DANGER.test(b.name) || STAIR_HAZARD.test(b.name))
  }

  async function descendLeafPerch({allowShortFall=false,recoveryDrop=false}={}) {
    if (!status.on_ground || status.in_water || status.in_lava || status.on_fire) return false
    const origin = here()
    const support = add(origin,[0,-1,0])
    const leaf = await block(support)
    if (!isLeaf(leaf.name) || !leaf.diggable || !retreatFloor(leaf)) return false
    const canDropForRecovery=recoveryDrop && status.health>=18 && status.food>=18 &&
      [0,2].every(axis=>Math.abs(status.pos[axis]-origin[axis]-.5)<=.2)
    // The landing is depth−1 blocks below the player. Leave at least 12 health after normal fall damage.
    const maxDepth = canDropForRecovery ? Math.min(12,Math.floor(status.health-12)+4)
      : allowShortFall && status.health >= 16 && status.food >= 14 ? 6 : 4
    for (let depth = 2; depth <= maxDepth; depth++) {
      const floor = await block(add(origin,[0,-depth,0]))
      if (retreatFloor(floor) && !STAIR_HAZARD.test(floor.name)) {
        const landing = add(origin,[.5,1-depth,.5])
        const longDrop=canDropForRecovery && depth>6
        if (longDrop && blockCollisionShapes.blocks[floor.name]!==1) return false
        const {entities} = await call('get_entities',{types:['hostile'],radius:longDrop?depth+12:12})
        if (depth > 4 && entities.some(enemy=>dist(landing,enemy.pos)<10) || await nearThreat(landing,entities)) return false
        const cut = await call('dig',{pos:support,collect:false,stop_on:['hurt','death']})
        if (cut.interrupted_by) return false
        await delay(350)
        await refresh()
        for (let i=0;longDrop && i<10 && status.alive && !status.on_ground;i++) {
          await delay(150)
          await refresh()
        }
        if (here()[1] >= origin[1] || longDrop && (!status.alive || !status.on_ground)) return false
        log('已从有安全支撑的树冠下到 '+here().join(','))
        return true
      }
      if (!retreatSpace(floor)) return false
    }
    return false
  }

  async function stepOffIsolatedPerch() {
    const s=status
    if (s.dimension!=='overworld' || !s.on_ground || s.in_water || s.in_lava || s.on_fire ||
        s.health<16 || s.food<18 || s.nearest_hostile?.dist<=12) return false
    const origin=here()
    if ([0,2].some(i=>Math.abs(origin[i]+.5-s.pos[i])>.15)) return false
    const read=terrainReads()
    const edges=DELTAS.map(dir=>add(origin,dir))
    const missingSupport=await Promise.all(edges.map(edge=>read(add(edge,[0,-1,0]))))
    if (!missingSupport.every(b=>AIR.has(b.name))) return false
    // Reserve health after the worst checked landing, including one point of margin.
    const depth=Math.min(16,Math.floor(s.health-4))
    const positions=(dir,steps,y)=>add(origin,[dir[0]*steps,y,dir[2]*steps])
    const clearDrop=async (dir,steps)=>{
      try {
        for (let y=1;y>=-depth;y--) {
          const b=await read(positions(dir,steps,y))
          if (walkSpace(b)) continue
          if (y<=-3 && retreatFloor(b) && !STAIR_HAZARD.test(b.name) &&
              blockCollisionShapes.blocks[b.name]===1) return -y-1
          break
        }
      } catch (e) {
        if (e.code!=='not_loaded') throw e
      }
      return Infinity
    }
    const exits=await Promise.all(DELTAS.map(async dir=>({dir,drops:await Promise.all(
      [1,2,3].map(steps=>clearDrop(dir,steps)))})))
    const exit=exits.filter(({drops})=>drops.every(drop=>drop<=15))
      .sort((a,b)=>Math.max(...a.drops)-Math.max(...b.drops))[0]
    if (!exit) return false
    const foes=(await call('get_entities',{types:['hostile'],radius:26})).entities
    if (exit.drops.some((drop,i)=>foes.some(foe=>dist(positions(exit.dir,i+1,-drop),foe.pos)<10))) return false
    const fresh=await call('status')
    if (!fresh.alive || fresh.health<s.health || !fresh.on_ground || fresh.dimension!==s.dimension ||
        dist(fresh.pos,s.pos)>.1 || fresh.nearest_hostile?.dist<=12) return false
    const yaw=Math.atan2(-exit.dir[0],-exit.dir[2])
    const receipt=await retreatMotion('control',{yaw,pitch:0,forward:true,sprint:false,ms:300,stop_on:['hurt','death']})
    if (!receipt.pos || dist(receipt.pos,fresh.pos)<.45) return false
    log('已核对悬空落点与血量，步行下落')
    return true
  }
  async function stair(targetY, {toward, exploreIfBlocked=true, openLanding=false, exactLanding=false,
    handSoftOnly=false, handClearStone=false, avoidBacktrack=false, rearmingWood=false,
    allowWaterStep=false}={}) {
    const start = here(),
      rise = Math.sign(targetY - start[1])
    if (!rise) return exploreIfBlocked ? explore() : false
    const pick = tool('pickaxe')
    const equippedPick=inventory.items.find(item=>item.name===pick)
    const sparePick=equippedPick && remainingUses(equippedPick)<=Math.ceil(itemsByName[pick].maxDurability/10)
      ? inventory.items.filter(item=>item.name!==pick && item.name.endsWith('_pickaxe') &&
          gearRank(item.name)>=gearRank('stone_pickaxe') &&
          remainingUses(item)>Math.ceil(itemsByName[item.name].maxDurability/10))
        .sort((a,b)=>gearRank(b.name)-gearRank(a.name))[0]?.name
      : undefined
    const canCut = (b,pos) => {
      if (stairSpace(b)) return true
      const hut=memory.hut
      if (status.dimension==='overworld' && hut?.prepared &&
          Math.abs(pos[0]-hut.center[0])<=2 && Math.abs(pos[2]-hut.center[2])<=2 &&
          pos[1]>=hut.center[1]-4 && pos[1]<hut.center[1]) return false
      if (!(SOFT.test(b.name) || STAIR_STONE.test(b.name) || isLeaf(b.name) || b.name==='snow') || !b.diggable)
        return false
      if (!b.name.endsWith('_ore')) return true
      return canHarvestOre(b.name,pick) && b.harvest_tool_ok!==false
    }
    const headings = DELTAS.map((_,i)=>DELTAS[(direction+i)%4])
    if (toward) headings.sort((x,y)=>dist(add(start,x),toward)-dist(add(start,y),toward))
    const waterStepMaterial = allowWaterStep && rise>0 && status.dimension==='overworld' &&
      status.on_ground && !status.in_lava && !status.on_fire && !(status.nearest_hostile?.dist<=12) &&
      ['cobblestone','cobbled_deepslate','dirt'].find(name=>count(name)>0)
    const buildingFromWater = waterStepMaterial && (await block(start)).name==='water'
    let unsupported=0
    for (const v of headings) {
      const next = add(start, [v[0], rise, v[2]])
      if (exactLanding && dist(next,toward)!==0) continue
      if (avoidBacktrack && recentlyLeftStand(next)) continue
      const step = add(next, [0, -1, 0])
      let floor = await block(step)
      const addWaterStep = buildingFromWater && floor.name==='water'
      if (addWaterStep) {
        const foundation = await block(add(step,[0,-1,0]))
        if (!retreatFloor(foundation) || STAIR_HAZARD.test(foundation.name)) continue
      }
      if (stairSpace(floor)) {unsupported++;continue}
      if (!addWaterStep && (DANGER.test(floor.name) || STAIR_HAZARD.test(floor.name) || floor.name.endsWith('sand'))) continue
      const cells = [add(next, [0, 1, 0]), next]
      if (openLanding) {
        const clearance = await Promise.all([1, 2].map(height => block(add(next, [0, height, 0]))))
        if (!clearance.every(stairSpace)) continue
      }
      if (rise < 0) cells.unshift(add(next, [0, 2, 0]))
      if (rise > 0) cells.unshift(add(start, [0, 2, 0]))
      const queried = await Promise.all(cells.map(block))
      if (!queried.every((block,index)=>canCut(block,cells[index]))) continue
      const cut = queried.filter(b=>!stairSpace(b))
      const handSoft = /^(?:dirt|grass_block|podzol|rooted_dirt|snow|.*_leaves)$/
      if (handSoftOnly && !pick && cut.some(b=>!handSoft.test(b.name))) {
        const ordinaryStone = handClearStone && rise>0 && cut.every(b=>b.name==='stone' || handSoft.test(b.name)) &&
          status.health>=6 && status.on_ground && !status.in_water && !status.in_lava &&
          !status.on_fire && !(status.nearest_hostile?.dist<=12)
        if (!ordinaryStone) continue
      }
      if (await unsafePassage(cells)) continue
      try {
        if (addWaterStep) {
          const {entities} = await call('get_entities',{types:['hostile'],radius:12})
          if (await nearThreat(status.pos,entities) || await nearThreat(center(next),entities,6)) continue
          const receipt=await call('place',{item:waterStepMaterial,pos:step,stop_on:['hurt','death']})
          if (receipt.interrupted_by || receipt.dimension_changed)
            throw Object.assign(Error('垫水坑台阶时动作被中断'),{code:'movement_interrupted'})
          floor = await block(step)
          if (floor.name!==waterStepMaterial) continue
          log('已在浅水坑中垫台阶 '+step.join(','))
        }
        const diggingPick=sparePick && cut.every(b=>!b.name.endsWith('_ore')) ? sparePick : pick
        if (cut.length && diggingPick && status.held?.name!==diggingPick) await equip(diggingPick)
        for (const b of cut) await guardedDig(b.pos,false)
        const beforeStep=status
        try {
          const walk=()=>move(next,0,{localStep:rearmingWood})
          await (rearmingWood || status.health<12 && !has('shield') ?
            walkWithDangerCheck(walk,{rearmingWood}) : walk())
        } catch (error) {
          if (error.code !== 'path_not_found' || !retreatFloor(floor)) throw error
          await refresh()
          if (!status.alive || status.dimension!==beforeStep.dimension || status.health<beforeStep.health) {
            throw Object.assign(Error('台阶寻路后状态变化，重新观测'),{code:'movement_interrupted'})
          }
          if (dist(here(), start) !== 0 || !status.on_ground || status.in_water || status.in_lava) throw error
          const { entities } = await call('get_entities', {types:['hostile'],radius:12})
          if (await nearThreat(status.pos, entities) || await nearThreat(add(next,[.5,0,.5]), entities, 6)) throw error
          const yaw = Math.atan2(status.pos[0]-next[0]-.5, status.pos[2]-next[2]-.5)
          const result = await call('control',{forward:true,jump:rise>0,yaw,pitch:0,ms:rise>0?380:260,stop_on:['hurt','death']})
          if (result.interrupted_by || result.dimension_changed) {
            throw Object.assign(Error('短步通过台阶时动作被中断'),{code:'movement_interrupted'})
          }
          await refresh()
          if (dist(here(),next) !== 0) throw error
          log('短步通过官方寻路未能到达的台阶 '+next.join(','))
        }
        direction = DELTAS.indexOf(v)
        if (avoidBacktrack) recentMiningStands.set([status.dimension,...start].join(','), Date.now() + 90000)
        return true
      } catch (e) {
        if (!recoverable.has(e.code) || e.code==='movement_interrupted') throw e
      }
    }
    if (rise<0 && unsupported===headings.length && pick && status.dimension==='overworld') {
      for (const heading of headings) {
        const step=add(start,heading)
        if (avoidBacktrack && recentlyLeftStand(step)) continue
        const solid=async (pos,depth)=> {
          const floor=await block(add(pos,[0,-depth,0]))
          return retreatFloor(floor) && !STAIR_HAZARD.test(floor.name)
        }
        if (!await solid(step,1)) continue
        let connects=false
        for (const span of [2,3,4]) {
          const landing=add(start,heading.map(value=>value*span))
          if (await solid(landing,2)) {connects=true;break}
          if (!await solid(landing,1)) break
        }
        if (!connects) continue
        const cells=[add(step,[0,1,0]),step]
        const wall=await Promise.all(cells.map(block))
        if (!wall.every((block,index)=>canCut(block,cells[index])) || await unsafePassage(cells)) continue
        try {
          const cut=wall.filter(b=>!stairSpace(b))
          if (cut.length && status.held?.name!==pick) await equip(pick)
          for (const b of cut) {
            const receipt=await call('dig',{pos:b.pos,collect:false,stop_on:['hurt','death']})
            if (receipt.interrupted_by) throw Object.assign(Error('横向开路被中断'),{code:'movement_interrupted'})
          }
          const walk=()=>move(step,0)
          await (rearmingWood ? walkWithDangerCheck(walk,{rearmingWood}) : walk())
          direction=DELTAS.indexOf(heading)
          if (avoidBacktrack) recentMiningStands.set([status.dimension,...start].join(','), Date.now() + 90000)
          return true
        } catch(error) {
          if(!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
        }
      }
    }
    return exploreIfBlocked ? explore() : false
  }

  async function guardedDig(pos, collect, tool) {
    const abort = () => Object.assign(Error('挖掘已中断，重新检查附近威胁'), { code: 'movement_interrupted' })
    const timeout = () => Object.assign(Error('挖掘超过本地时限'),{code:'timeout'})
    const unsafe = async () => {
      const [s, mobs] = await Promise.all([
        call('status'),
        call('get_entities', { types: ['hostile'], radius: 36 }),
      ])
      if (!s.ready || !s.alive || s.dimension!==status.dimension || await nearThreat(s.pos,mobs.entities))
        return 'movement'
      if (await nearThreat(center(pos),mobs.entities,5)) return 'target'
    }
    const initialThreat=await unsafe()
    if (initialThreat==='movement') throw abort()
    if (initialThreat==='target')
      throw Object.assign(Error('挖掘点另一侧有敌怪，改试其他方向'),{code:'unsafe_dig_target'})
    let active = true,
      interrupted = false,
      timedOut = false
    const deadline = Date.now()+8500
    const monitor = (async () => {
      while (active) {
        await new Promise((resolve) => setTimeout(resolve, 120))
        if (!active) return
        if (Date.now()>=deadline || await unsafe()) {
          timedOut = Date.now()>=deadline
          interrupted = !timedOut
          if (active && (await call('status')).busy === 'dig') await call('stop', {})
          return
        }
      }
    })().catch(() => {
      interrupted = true
    })
    try {
      const result = await call('dig', { pos, collect, ...(tool ? {tool} : {}), timeout: 8500, stop_on: ['hurt', 'death'] })
      if (timedOut) throw timeout()
      if (interrupted || result.interrupted_by) throw abort()
      return result
    } catch (error) {
      if (timedOut) throw timeout()
      if (interrupted || error.code === 'interrupted') throw abort()
      throw error
    } finally {
      active = false
      await monitor
    }
  }
  async function reachSeam(target) {
    const feet = here(),
      eye = [status.pos[0], status.pos[1] + 1.62, status.pos[2]]
    const aim = target.map((v) => v + 0.5)
    const length = dist(eye, aim)
    if (length <= 2.8 || (length <= 4.4 && target[1] < feet[1])) {
      const cells = new Map()
      for (let k = 0.12; k < length; k += 0.12) {
        const p = eye.map((v, i) => Math.floor(v + ((aim[i] - v) * k) / length))
        if (p.every((v, i) => v === target[i])) break
        cells.set(p.join(','), p)
      }
      const cover = (await Promise.all([...cells.values()].map(block))).filter(b => !walkSpace(b))
      if (!cover.length) return 'reachable'
      if (status.on_ground && !status.in_water && length <= 3.2 &&
          cover.length === 1 && SOFT.test(cover[0].name) && cover[0].diggable &&
          dist(cover[0].pos, add(feet, [0, -1, 0])) > 0) {
        const borders = await Promise.all([...DELTAS, [0, 1, 0], [0, -1, 0]].map(d => block(add(cover[0].pos, d))))
        if (!borders.some(b => DANGER.test(b.name) || /^(gravel|red_sand|sand)$/.test(b.name))) {
          await guardedDig(cover[0].pos, false)
          return 'approaching'
        }
      }
    }
    const rise = Math.max(-1, Math.min(1, target[1] - feet[1] - (target[1] > feet[1] ? 1 : 0)))
    const rises = rise === 0 ? [0] : [rise, 0]
    const candidates = rises.flatMap(dy => DELTAS
      .map(d => ({next:add(feet, [d[0], dy, d[2]]),dy}))
      .sort((a, b) => dist(a.next, target) - dist(b.next, target)))
    for (const {next,dy} of candidates) {
      if (next.every((v, i) => v === target[i]) || dist(next, target) >= dist(feet, target)) continue
      if (recentMiningStands.has([status.dimension,...next].join(','))) continue
      const floor = add(next, [0, -1, 0])
      const support = await block(floor)
      let footing
      if (
        STAIR_HAZARD.test(support.name) || !SOFT.test(support.name) &&
        !['cobblestone', 'bedrock', 'cobbled_deepslate', 'sea_lantern'].includes(support.name)
      ) {
        if (dy !== 0 || !status.on_ground || status.in_water || status.in_lava) continue
        footing = ['cobblestone','cobbled_deepslate','dirt'].find(name => count(name) > 0)
        if (!footing || support.name !== 'water' &&
            (!AIR.has(support.name) || (await block(add(floor,[0,-1,0]))).name !== 'water')) continue
        if (!retreatFloor(await block(add(feet,[0,-1,0])))) continue
      }
      const cells = [add(next, [0, 1, 0]), next]
      if (dy > 0) cells.unshift(add(feet, [0, 2, 0]))
      if (dy < 0) cells.unshift(add(next, [0, 2, 0]))
      const blocks = await Promise.all(cells.map(block))
      if (blocks.some(b => !walkSpace(b) && (!b.diggable || !SOFT.test(b.name)))) continue
      if (await unsafePassage(cells,!footing)) continue
      if (footing) {
        try {
          await call('place',{item:footing,pos:floor})
        } catch (error) {
          if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
          continue
        }
        if ((await block(floor)).name !== footing || await unsafePassage(cells,true)) continue
        log('矿道下方是水，已垫稳落脚方块 ' + floor.join(','))
      }
      for (const b of blocks) if (!walkSpace(b)) await guardedDig(b.pos, false)
      await move(next, 0)
      recentMiningStands.set([status.dimension,...feet].join(','), Date.now() + 90000)
      const lastPassage = memory.minePassage
      const now = Date.now()
      if (status.dimension === 'overworld' && memory.surface?.[1] - next[1] >= 3 &&
          (footing || blocks.some(b => !walkSpace(b)) ||
            (lastPassage?.until > now && dist(feet,lastPassage.pos) <= 2))) {
        memory.minePassage = {pos:next,until:now + 180000}
        save()
      }
      return 'approaching'
    }
    return 'blocked'
  }

  const lootRetry = new Map()
  const lootStandRetry = new Map()
  let lastLootScan = 0
  async function tryOrePickupStand(stand, attemptedStands) {
    const key = stand.join(',')
    const route = [status.dimension,...here(),...stand].join(',')
    if (attemptedStands.size >= 2 || attemptedStands.has(key) || lootStandRetry.has(route)) return false
    attemptedStands.add(key)
    try {
      const receipt = await call('move_to', {pos:stand,range:0.25,timeout:1600,stop_on:['hurt','death']})
      if (receipt.interrupted_by || receipt.dimension_changed)
        throw Object.assign(Error('拾取矿物已中断'), {code:'movement_interrupted'})
      return true
    } catch (error) {
      if (error.code === 'interrupted')
        throw Object.assign(Error('拾取矿物已中断'), {code:'movement_interrupted'})
      if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
      lootStandRetry.set(route,Date.now()+12000)
      return false
    }
  }

  async function recoverValuableDrops({target=null,names=['diamond','ancient_debris'],quick=false,shallow=false,
    preferStand=false,attemptedStands,stepDown=false} = {}) {
    if (status.in_lava || status.on_fire || status.health < 12) return false
    const at=Date.now()
    if (!target && at-lastLootScan<1200) return false
    if (!target) lastLootScan=at
    for (const [id,expiry] of lootRetry) if (expiry<=at) lootRetry.delete(id)
    for (const [route,expiry] of lootStandRetry) if (expiry<=at) lootStandRetry.delete(route)
    const {entities}=await call('get_entities',{types:['item'],radius:shallow?6:target?16:quick?8:32})
    const items=entities.filter(item=>names.includes(itemName(item)) && !lootRetry.has(item.id) &&
      (!target || dist(item.pos,center(target))<=6)).slice(0,quick ? 2 : 4)
    if (!items.length) return false
    const {entities:foes}=await call('get_entities',{types:['hostile'],radius:32})
    if (await nearThreat(status.pos,foes)) return false
    const pickupStands = attemptedStands ?? (preferStand ? new Set() : undefined)
    for (const item of items) {
      if (await nearThreat(item.pos,foes,6)) continue
      const name=itemName(item)
      const before=count(name)
      const p=item.pos.map(Math.floor)
      const support=name=>SOFT.test(name)||['podzol','coarse_dirt','rooted_dirt','mycelium',
        'cobbled_deepslate','cobblestone','basalt','blackstone',
        'soul_soil','nether_bricks','bedrock','tuff','obsidian'].includes(name)
      const points=[p,...DELTAS.flatMap(d=>[0,-1,1].map(y=>add(p,[d[0],y,d[2]])))]
      const nearby=[]
      for (const stand of points) {
        const foot=[stand[0]+0.5,stand[1],stand[2]+0.5]
        if (shallow && Math.abs(stand[1] - here()[1]) > 1) continue
        if (Math.hypot(foot[0]-item.pos[0],foot[2]-item.pos[2])>0.93 ||
            stand[1]>item.pos[1]+0.65 || stand[1]+1.8<item.pos[1]) continue
        const [floor,body,head,...sides]=await Promise.all([
          block(add(stand,[0,-1,0])),block(stand),block(add(stand,[0,1,0])),
          ...DELTAS.map(d=>block(add(stand,d)))
        ])
        const firmFloor=support(floor.name) || retreatFloor(floor) &&
          blockCollisionShapes.blocks[floor.name]===1 && !STAIR_HAZARD.test(floor.name)
        if (!firmFloor || !(stairSpace(body) || body.name==='moss_carpet') || !stairSpace(head) ||
            sides.some(b=>DANGER.test(b.name))) continue
        nearby.push(stand)
      }
      if (!nearby.length) {
        lootRetry.set(item.id,Date.now()+7500)
        continue
      }
      if (pickupStands) {
        for (const stand of nearby) {
          if (pickupStands.size >= 2) break
          const start=status
          if (!await tryOrePickupStand(stand,pickupStands)) {
            if (!stepDown) continue
            await refresh()
            if (!status.alive || status.dimension!==start.dimension || status.health<start.health)
              throw Object.assign(Error('拾取圆石时状态变化'),{code:'movement_interrupted'})
            const feet=here()
            const adjacentLowerStep=status.on_ground && !status.in_water && !status.in_lava && !status.on_fire &&
              feet[1]===stand[1]+1 && Math.abs(feet[0]-stand[0])+Math.abs(feet[2]-stand[2])===1
            if (!adjacentLowerStep ||
                !await stair(stand[1],{toward:stand,exactLanding:true,exploreIfBlocked:false,openLanding:true})) continue
          }
          for (let i=0;i<3;i++) {
            await refresh()
            const gained=count(name)-before
            if (gained>0) {
              log('追回掉落 '+name+' × '+gained+'，原实体 '+item.id+'，坐标 '+item.pos.join(','))
              return true
            }
            if (i<2) await new Promise(resolve=>setTimeout(resolve,120))
          }
        }
        lootRetry.set(item.id,Date.now()+9000)
        continue
      }
      const collision=nearby[0]
      try {
        if (collision.every((v,i)=>v===p[i])) {
          try {
            await call('move_to',{entity_id:item.id,range:0.35,timeout:quick ? 1500 : 3800})
          } catch(e) {
            if (!recoverable.has(e.code) && e.code!=='no_such_entity') throw e
          }
        } else if (quick) await call('move_to',{pos:collision,range:0.25,timeout:1500})
        else await move(collision,0)
      } catch(e) {
        if (!recoverable.has(e.code)) throw e
      }
      for (let i=0;i<4;i++) {
        await refresh()
        const gained=count(name)-before
        if (gained>0) {
          log('追回掉落 '+name+' × '+gained+'，原实体 '+item.id+'，坐标 '+item.pos.join(','))
          return true
        }
        if (!quick && i===1 && collision.every((v,index)=>v===p[index]) && dist(status.pos,item.pos)>0.7) {
          try {
            await move(collision,0)
          } catch (error) {
            if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
            const feet = here()
            const adjacentDrop = feet[1]-collision[1] === 1 &&
              Math.abs(feet[0]-collision[0])+Math.abs(feet[2]-collision[2]) === 1
            if (error.code === 'path_not_found' && adjacentDrop && tool('pickaxe')) {
              await stair(collision[1],{toward:collision,exactLanding:true,exploreIfBlocked:false})
            }
          }
        }
        await new Promise(resolve=>setTimeout(resolve,120))
      }
      if (!quick && name==='diamond' && dist(here(),p)<=5 &&
          await approachOreDrop(p,[name],new Set([collision.join(',')]),true)) {
        await refresh()
        if (count(name)>before) {
          log('追回掉落 '+name+' × '+(count(name)-before)+'，原实体 '+item.id+'，坐标 '+item.pos.join(','))
          return true
        }
        lootRetry.set(item.id,Date.now()+3000)
        continue
      }
      lootRetry.set(item.id,Date.now()+9000)
    }
    return false
  }

  async function approachOreDrop(target, drops, attemptedStands, allowIntermediate = false) {
    if (attemptedStands?.size >= 2 && !allowIntermediate) return
    const entities = (await call('get_entities', { types: ['item','hostile'], radius: 16 })).entities
    const item = entities.find(e => drops.includes(itemName(e)) &&
      dist(e.pos, target.map(v => v + 0.5)) < 3)
    if (!item) return
    const foes = entities.filter(e => e.type === 'hostile')
    if ((await nearThreat(status.pos, foes)) || (await nearThreat(item.pos, foes, 5))) return
    const feet = here()
    const pos = item.pos.map(Math.floor)
    const diamondDrop = drops.includes('diamond')
    const dropDepth = feet[1]-pos[1]
    if (dropDepth > (diamondDrop || allowIntermediate ? 2 : 1) || dropDepth < -1 || dist(feet, pos) > 5) return
    // Cut a level access into a low ledge so the drop can fall into the corridor.
    // Never remove support beneath the Bot or open a liquid or gravel pocket.
    const stand = [pos[0], Math.min(pos[1], feet[1]), pos[2]]
    if (stand[0] === feet[0] && stand[2] === feet[2] && stand[1] < feet[1]) return
    if (dropDepth===2) {
      if (!status.on_ground || status.in_water) return
      const lowerSteps=DELTAS.map(([x,,z])=>[feet[0]+x,feet[1]-1,feet[2]+z])
        .filter(step=>dist(step,stand)<dist(feet,stand))
        .sort((a,b)=>dist(a,stand)-dist(b,stand))
      for (const step of lowerSteps)
        if (await stair(step[1],{toward:step,exactLanding:true,exploreIfBlocked:false})) return true
      return
    }
    const directTried=attemptedStands?.size>=2 || attemptedStands?.has(stand.join(','))
    if (directTried && !allowIntermediate) return
    const moreThanOneStep=Math.abs(feet[0]-stand[0])+Math.abs(feet[2]-stand[2])>1
    const intermediate = directTried || allowIntermediate && moreThanOneStep
      ? DELTAS.map(([x,,z])=>[feet[0]+x,stand[1],feet[2]+z])
        .filter(step=>dist(step,stand)<dist(feet,stand) && !attemptedStands?.has(step.join(',')))
      : []
    const approach=directTried ? intermediate : [stand,...intermediate]
    for (const step of approach) {
      const adjacentLower = feet[1]===step[1]+1 && Math.abs(feet[0]-step[0])+Math.abs(feet[2]-step[2])===1
      if (diamondDrop && adjacentLower && status.on_ground && !status.in_water) {
        if (await stair(step[1],{toward:step,exactLanding:true,exploreIfBlocked:false})) return true
        continue
      }
      if (await openOrePickupStand(step,attemptedStands,step!==stand)) return true
    }
  }

  async function openOrePickupStand(stand, attemptedStands, intermediate) {
    const support = await block(add(stand, [0,-1,0]))
    if (!SOFT.test(support.name) && !['bedrock','cobbled_deepslate','cobblestone','sea_lantern'].includes(support.name)) return
    const cells = [stand, add(stand,[0,1,0])]
    for (const cell of cells) {
      const around = await Promise.all([...DELTAS,[0,1,0],[0,-1,0]].map(d => block(add(cell,d))))
      if (around.some(b => DANGER.test(b.name) || /^(gravel|red_sand|sand)$/.test(b.name))) return
      const b = await block(cell)
      if (!stairSpace(b) && (!SOFT.test(b.name) || !b.diggable || dist(status.pos,cell)>4)) return
    }
    for (const cell of cells) {
      if (!stairSpace(await block(cell))) await guardedDig(cell,false)
    }
    if (attemptedStands) return tryOrePickupStand(stand,intermediate?new Set():attemptedStands)
    const receipt=await move(stand,0)
    return !receipt?.interrupted_by && !receipt?.dimension_changed
  }

  let missedStone, missedOrePickup
  async function leaveWater() {
    const foes = await activeFoes((await call('get_entities',{types:['hostile'],radius:20})).entities)
    const landed = await defense.duringRetreatMovement(() => escapeWater(status,foes))
    if (landed) log('已从浅水上岸')
    return landed
  }

  let rearmingCliff, rearmingWoodMisses=0, rearmingWoodTarget
  const rearmingWoodProgress = new Map()
  const mineWall = (state,target) => wallStep({
    here,block,tool,guardedDig,refresh,call,get status(){return status},
  },state,target,save)

  async function gather(kind, { nearby = false, recoverDrops = !nearby, within, quickPickup = false,
    attemptLimit, rearmingWood = false, officialGold = false, minY = -Infinity } = {}) {
    if (inventory.empty_slots===0 && ORE_DROPS[kind] &&
        !inventory.items.some(stack=>stack.name===ORE_DROPS[kind] && stack.count<64)) return false
    if (kind==='wood' && recoverDrops && !nearby && !rearmingWood &&
        await recoverValuableDrops({names:[...LOG_NAMES],quick:true,preferStand:true})) return true
    if (kind==='wood' && rearmingWood && status.in_water) return leaveWater()
    if (kind==='wood' && rearmingWood && status.on_ground===false) return false
    const targetNames = ORES[kind],
      before = here(),
      selected = tool(kind === 'wood' ? 'axe' : 'pickaxe')
    const basicStone = kind === 'stone' || kind === 'cobble'
    if (basicStone && !selected) return false
    if (selected && status.held?.name !== selected) await equip(selected)
    for (const [key, end] of cooldown) if (end <= Date.now()) cooldown.delete(key)
    for (const [key, progress] of rearmingWoodProgress) {
      if (progress.until <= Date.now()) rearmingWoodProgress.delete(key)
    }
    for (const [key, end] of oreRouteCooldown) if (end <= Date.now()) oreRouteCooldown.delete(key)
    for (const [key, end] of recentMiningStands) if (end <= Date.now()) recentMiningStands.delete(key)
    const isOre = Object.hasOwn(ORE_KINDS, kind)
    if (!officialGold && memory.wallMining && status.dimension==='overworld' && (isOre || basicStone) &&
        (isOre || before[1]<(memory.surface?.[1] ?? 64)-3)) {
      const sites=(await find(targetNames,32,32)).filter(b=>b.pos[1]>=minY &&
        (!within || dist(b.pos,within.center)<=within.radius)).sort((a,b)=>dist(before,a.pos)-dist(before,b.pos))
      for (const b of sites) {
        const [dx,dy,dz]=b.pos.map((v,i)=>v-before[i])
        if (Math.abs(dx)+Math.abs(dz)!==1 || dy<0 || dy>1) continue
        const faces=[[0,1,0],[0,-1,0],...DELTAS.filter(d=>d[0]!==-dx || d[2]!==-dz)]
        if (!(await Promise.all(faces.map(d=>block(add(b.pos,d))))).every(tunnelSolid)) continue
        await guardedDig(b.pos,true,selected)
        return true
      }
      if (nearby || within) return false
      const target=sites[0]?.pos || [before[0],Math.max(minY,ORE_LEVEL[kind] ?? before[1]-1),before[2]]
      return mineWall(memory.wallGather ??= {},target)
    }
    const stoneStand = before.join(',')
    const pickupKey = kind + ':' + stoneStand
    const retryStoneCollect = basicStone && missedStone?.stand === stoneStand
    if (retryStoneCollect && !nearby && missedStone.attempts >= 3 && before[1]>minY) {
      missedStone = undefined
      return stair(before[1] - 1)
    }
    const nearbyOres = isOre ? await find(targetNames, 7, 32) : []
    const woodRadius=rearmingWood ? (rearmingWoodMisses>=3 && !(status.nearest_hostile?.dist<=18) ? 32 : 16) : 56
    const remote = nearby ? (isOre ? [] : await find(targetNames, 6, 18))
      : await find(targetNames, kind === 'wood' ? woodRadius : basicStone ? 12 : 32, 40)
    const distinct = new Map(remote.map(point => [point.pos.join(','), point]))
    if (kind==='wood' && rearmingWood && !nearby && rearmingWoodTarget) {
      const {point,dimension}=rearmingWoodTarget
      const key=point.pos.join(',')
      const column=[dimension,'wood',point.pos[0],point.pos[2]].join(',')
      if (dimension!==status.dimension || dist(before,point.pos)>32 || cooldown.has(key) || cooldown.has(column))
        rearmingWoodTarget=undefined
      else if (!(status.nearest_hostile?.dist<=18) && !distinct.has(key))
        distinct.set(key,point)
    }
    for(const entry of nearbyOres) distinct.set(entry.pos.join(','), {...entry,exposed:true})
    const found = [...distinct.values()]
    if (kind==='wood' && rearmingWood && !nearby)
      rearmingWoodMisses=Math.min(rearmingWoodMisses+1,3)
    const monsters = (isOre || basicStone || rearmingWood) && found.length
      ? (await call('get_entities', { types: ['hostile'], radius: 48 })).entities : []
    const danger = async (pos) => {
      if (!monsters.length) return false
      const delta = pos.map((v, i) => v - before[i])
      const length = delta.reduce((n, v) => n + v * v, 0)
      const near = monsters.filter(enemy => {
        const t = length ? Math.max(0, Math.min(1, delta.reduce((n,v,i)=>n+v*(enemy.pos[i]-before[i]),0)/length)) : 0
        return dist(before.map((v,i)=>v+t*delta[i]), enemy.pos) <= (rearmingWood && archer(enemy.name) ? 14 : 8)
      })
      if (!near.length) return false
      const range=rearmingWood ? 14 : 8
      return (await nearThreat(status.pos, near,range)) || (await nearThreat(center(pos), near,range))
    }
    const candidates = found.filter(({ pos }) => {
      if (cooldown.has(pos.join(','))) return false
      if (kind==='wood' && !nearby && cooldown.has([status.dimension,'wood',pos[0],pos[2]].join(','))) return false
      if (within && dist(pos,within.center) > within.radius) return false
      if (pos[0] === before[0] && pos[2] === before[2] &&
          (isOre ? pos[1] === before[1] - 1 : kind !== 'wood' || pos[1] <= before[1]))
        return false
      return kind !== 'wood' || pos[1] <= before[1] + 5
    })
    const read = terrainReads()
    if(isOre) {
      const close = await Promise.all(candidates.map(async point => {
        const tilt = Math.abs(point.pos[1] - before[1])
        const distance = dist(center(point.pos), status.pos)
        if (quickPickup && distance <= 5.5 && point.pos[1] < before[1]) {
          const [below,above]=await Promise.all([-1,1].map(y=>read(add(point.pos,[0,y,0]))))
          if (tilt>1 || blocksByName[below.name]?.boundingBox!=='block' ||
              DANGER.test(below.name) || !AIR.has(above.name)) return null
        }
        const direct = distance <= 5.5 && await canReachBlockFace(point.pos,read)
        return {...point,distance,direct,cost:distance + tilt * 1.35 + (direct ? 0 : point.exposed ? 3 : 5)}
      }))
      candidates.splice(0,candidates.length,...close
        .filter(point=>point && (point.direct || (!nearby && !oreRouteCooldown.has(point.pos.join(',')))))
        .sort((a,b)=>Number(b.direct)-Number(a.direct) ||
          (a.direct && b.direct ? a.distance-b.distance : a.cost-b.cost)))
    }
    const direct = candidates.filter(point=>point.direct)
    let targets = candidates
    if (isOre && !nearby) {
      let ongoing = candidates.find(point=>point.pos.join(',')===committedOre?.key)
      const now = Date.now()
      if (ongoing && !ongoing.direct) {
        if (ongoing.distance < committedOre.distance - 0.35) {
          committedOre.distance=ongoing.distance
          committedOre.lastProgress=now
          committedOre.stale=0
        } else committedOre.stale++
        if (now-committedOre.lastProgress >= 22000 || committedOre.stale >= 3) {
          log('矿点接近没有足够进展，换近处候选 ' + committedOre.key)
          oreRouteCooldown.set(committedOre.key,now+45000)
          targets=candidates.filter(point=>point!==ongoing)
          ongoing=null
        }
      }
      if (!ongoing && committedOre) {
        committedOre=undefined
      }
      if (direct.length) {
        const close=targets.filter(point=>point.direct)
        targets=[...close,...targets.filter(point=>!point.direct)]
      } else if (!nearby && targets.length) {
        if (ongoing && ongoing.cost <= targets[0].cost + 0.75) {
          targets=[ongoing,...targets.filter(point=>point!==ongoing)]
        } else {
          const comparable=targets.filter(point=>point.cost<=targets[0].cost+1.25 &&
            point.distance<=targets[0].distance+1.25)
          const ranked=await prioritize(kind,comparable,point=>({name:point.name,pos:point.pos,
            distance:point.distance,route_cost:Math.round(point.cost)}))
          if (!ranked.length) return false
          targets=[...ranked,...targets.filter(point=>!comparable.includes(point))]
        }
      }
    } else if (basicStone) {
      const local = candidates.filter(point =>
        point.pos[1] >= Math.max(before[1] - 1,minY-1) && point.pos[1] <= before[1] + 3)
      const ranked = (await Promise.all(local.map(async point => ({
        ...point,
        direct: await canReachBlockFace(point.pos,read),
        cost: dist(point.pos, before) + 2 * Math.abs(point.pos[1] - before[1]),
      })))).sort((a,b) => Number(b.direct) - Number(a.direct) || a.cost - b.cost)
      const close = ranked.filter(point => point.direct)
      targets = await prioritize(kind, (close.length ? close : ranked).slice(0, 3),
        point => ({ name:point.name, pos:point.pos, distance:point.dist, route_cost:Math.round(point.cost) }))
      if (ranked.length && !targets.length) return false
    } else if (!isOre) {
      let options=candidates
      if (rearmingWood) {
        const byDistance=candidates.sort((a,b)=>dist(a.pos,before)-dist(b.pos,before))
        const reachable=[]
        const approaches=new Map()
        for (const point of byDistance) {
          const [x,,z]=point.pos
          const column=[status.dimension,'wood',x,z].join(',')
          if (cooldown.has(column)) continue
          if (await canReachBlockFace(point.pos,read)) {
            reachable.push(point)
            if (reachable.length===3) break
          } else if (!approaches.has(column)) approaches.set(column,point)
        }
        options=(reachable.length ? reachable : [...approaches.values()]).slice(0,3)
      }
      targets=await prioritize(kind,options,({name,pos,dist})=>({name,pos,distance:dist}))
      if (options.length && !targets.length) return false
    }
    if (isOre && candidates.length && !targets.length) return false
    const actionable = targets.slice(0, attemptLimit ?? targets.length)
    let remoteWoodAttempts = 0
    for (const b of actionable) {
      const key = b.pos.join(',')
      const woodColumn = [status.dimension,'wood',b.pos[0],b.pos[2]].join(',')
      if (kind==='wood' && !nearby && cooldown.has(woodColumn)) continue
      try {
        if ((isOre || basicStone || rearmingWood) && await danger(b.pos)) continue
        const actual = await block(b.pos)
        if (!targetNames.includes(actual.name)) {
          cooldown.set(key, Date.now() + 15000)
          continue
        }
        if (isOre && (actual.diggable===false || !canHarvestOre(actual.name,selected))) {
          cooldown.set(key, Date.now() + 15000)
          continue
        }
        if (
          kind !== 'wood' &&
          (await Promise.all((basicStone ? [...DELTAS,[0,1,0],[0,-1,0]] : DELTAS).map((v) => block(add(b.pos, v))))).some((k) => DANGER.test(k.name))
        )
          continue
        if (isOre) {
          if (nearby && !b.direct) continue
          const progress = b.direct ? 'reachable' : await reachSeam(b.pos)
          if (progress === 'approaching') {
            if (committedOre?.key !== key) {
              committedOre = {key,pos:b.pos,lastProgress:Date.now(),distance:b.distance,stale:0}
              log('已核实矿点 ' + b.name + ' ' + key + '，正在接近')
            }
            return false
          }
          if (progress === 'blocked') {
            if (committedOre?.key === key) committedOre=undefined
            oreRouteCooldown.set(key, Date.now() + 30000)
            continue
          }
          // The API uses canDigBlock here, so distant blocks also report false.
          if (actual.harvest_tool_ok===false) {
            cooldown.set(key,Date.now()+15000)
            continue
          }
        }
        const wood = kind === 'wood'
        if (wood && (dist(status.pos,center(b.pos))>5 || !await canReachBlockFace(b.pos,read))) {
          if (nearby || remoteWoodAttempts>=2) continue
          remoteWoodAttempts++
          const initial=status
          const beforeApproach = dist(initial.pos,center(b.pos))
          let receipt
          try {
            receipt=await walkWithDangerCheck(()=>call('move_to',{pos:b.pos,range:3.5,timeout:2400,
              allow_partial:true,stop_on:['hurt','death']}),{rearmingWood})
          } catch (error) {
            if (error.code==='movement_interrupted' && rearmingWood)
              cooldown.set(key,Date.now()+(error.enteredWater ? 120000 : 30000))
            if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          }
          if (receipt?.interrupted_by || receipt?.dimension_changed)
            throw Object.assign(Error('接近原木时动作中断'),{code:'movement_interrupted'})
          await refresh()
          if (!status.alive || status.dimension!==initial.dimension || status.health<initial.health)
            throw Object.assign(Error('接近原木时动作中断'),{code:'movement_interrupted'})
          const afterApproach = dist(status.pos,center(b.pos))
          if (afterApproach>5 || !await canReachBlockFace(b.pos,terrainReads())) {
            const progress=rearmingWoodProgress.get(woodColumn)
            const madeProgress=!progress || progress.best-afterApproach>=.7
            if (beforeApproach-afterApproach>=1.2 && (!rearmingWood || madeProgress)) {
              if (rearmingWood) {
                rearmingWoodProgress.set(woodColumn,{best:afterApproach,until:Date.now()+60000})
                rearmingWoodTarget={point:b,dimension:status.dimension}
                rearmingWoodMisses=0
              }
              return false
            }
            const stand=status.on_ground && !status.in_water && afterApproach<=8
              ? await harvestApproachStand(b.pos,terrainReads(),danger,{batchSize:fastWoodApproach ? 3 : 1}) : null
            if (stand) {
              const step=await walkWithDangerCheck(()=>call('move_to',{pos:stand,range:.35,timeout:1500,
                allow_partial:false,stop_on:['hurt','death']}),{rearmingWood})
              await refresh()
              if (step?.interrupted_by || !status.alive || status.dimension!==initial.dimension || status.health<initial.health)
                throw Object.assign(Error('接近原木时动作中断'),{code:'movement_interrupted'})
            }
            if (!stand || !status.on_ground || status.in_water || !await canReachBlockFace(b.pos,terrainReads())) {
              if (!stand && status.on_ground && !status.in_water && afterApproach<=8 &&
                  !(status.nearest_hostile?.dist<=10) &&
                  await openWoodApproach(b.pos,terrainReads(),danger)) return false
              cooldown.set(key,Date.now()+15000)
              cooldown.set(woodColumn,Date.now()+(rearmingWood?30000:60000))
              continue
            }
          }
        }
        const closeBy = dist(status.pos,center(b.pos)) <= 4.5
        const ordinaryOre = kind==='coal' || kind==='iron'
        const ordinaryClose = !nearby && closeBy && ordinaryOre &&
          Math.abs(here()[1]-b.pos[1])<=1
        const useFastPickup = (basicStone || quickPickup || ordinaryClose && b.pos[1]>=here()[1]) && closeBy
        const drops = wood ? [...LOG_NAMES] : basicStone ? [...STONE_DROPS] :
          isOre ? [b.name,b.name === 'nether_gold_ore' ? 'gold_nugget' : ORE_DROPS[kind]] : []
        const hasDrop = name => drops.includes(name)
        if (committedOre?.key === key) committedOre = undefined
        const beforeLoot = drops.length ? sum(hasDrop) : 0
        const res = await guardedDig(b.pos, !wood &&
          (!useFastPickup || retryStoneCollect || missedOrePickup===pickupKey),
          isOre && selected ? selected : undefined)
        cooldown.set(key, Date.now() + 15000)
        if (res.interrupted_by) return false
        await refresh()
        if (drops.length) {
          const attemptedStands = ordinaryOre ? new Set() : undefined
          for (let i = 0; i < 4 && sum(hasDrop) <= beforeLoot; i++) {
            if (i === 1 && (wood || basicStone || recoverDrops || kind==='diamond' || kind==='debris'))
              await recoverValuableDrops({target:b.pos,names:drops,quick:wood||basicStone||quickPickup||ordinaryClose,
                shallow:basicStone||quickPickup||ordinaryClose,preferStand:wood||basicStone||ordinaryClose,
                stepDown:ordinaryOre && !nearby,attemptedStands})
            if (i === 2 && isOre && recoverDrops && !quickPickup && sum(hasDrop) <= beforeLoot &&
                await approachOreDrop(b.pos,drops,attemptedStands,ordinaryOre)) {
              await refresh()
              if (ordinaryOre && status.on_ground && !status.in_water && sum(hasDrop)<=beforeLoot)
                await approachOreDrop(b.pos,drops,new Set())
            }
            await new Promise(resolve => setTimeout(resolve, 250))
            await refresh()
          }
          const gain = sum(hasDrop) - beforeLoot
          if (gain <= 0) {
            if (basicStone) missedStone = {stand:stoneStand,attempts:missedStone?.stand === stoneStand ? missedStone.attempts+1 : 1}
            if (isOre && useFastPickup) missedOrePickup = pickupKey
            log('目标已挖掘，尚未在背包确认掉落物 ' + key)
            return false
          }
          if (basicStone) missedStone = undefined
          if (wood && rearmingWood) {
            rearmingWoodMisses=0
            rearmingWoodProgress.delete(woodColumn)
          }
          if (missedOrePickup===pickupKey) missedOrePickup = undefined
          log((wood ? '已拾取原木 ×' : '已拾取矿物 ×') + gain + ' ' + key)
        }
        log(
          '采集 ' +
            b.name +
            ' ' +
            key +
            (wood ? '，原木入包 ' + (sum(hasDrop)-beforeLoot) :
              chooseTarget && res.gained ? '，背包增量 ' + JSON.stringify(res.gained) : ''),
        )
        return true
      } catch (e) {
        if (!recoverable.has(e.code)) throw e
        if (e.code === 'movement_interrupted') throw e
        cooldown.set(key, Date.now() + 90000)
        if (kind==='wood' && !nearby && ['path_not_found','timeout','out_of_range'].includes(e.code))
          cooldown.set(woodColumn,Date.now()+(rearmingWood?30000:60000))
      }
    }
    if (nearby) return false
    if (kind === 'debris' && !found.length) return false
    if (kind === 'wood') {
      if (status.in_water) return leaveWater()
      const origin = here()
      const rebuildingUnderground = memory.ironRecovery==='pending' && !tool('pickaxe') &&
        /^(?:stone|andesite|diorite|granite|tuff|dirt|grass_block)$/.test((await block(add(origin,[0,2,0]))).name)
      const stairOptions={exploreIfBlocked:false,handSoftOnly:true,avoidBacktrack:true,rearmingWood,
        handClearStone:memory.ironRecovery==='pending'}
      if (rebuildingUnderground && await stair(origin[1]+1,{...stairOptions,toward:memory.surface})) {
        log('失装采木前已开出安全的上行台阶')
        return true
      }
      if (here()[1] < 56) {
        if (!rearmingWood) return stair(80)
        if (await stair(80,{exploreIfBlocked:false,handSoftOnly:true,rearmingWood})) return true
      }
      if (await explore(undefined,{seekWood:!rebuildingUnderground,rearmingWood,localExit:rebuildingUnderground,
        minY:rebuildingUnderground?origin[1]:-Infinity})) return true
      await refresh()
      if (await descendLeafPerch({allowShortFall:true})) return true
      if (rearmingWood && await stepOffIsolatedPerch()) return true
      if (!rearmingWood && await leaveNarrowWaterBank()) return true
      if (!status.on_ground || status.in_water || status.in_lava) return false
      if (status.nearest_hostile?.dist<=6) return rearmingWood && openRearmingStep()
      const climbed = await stair(here()[1]+1,stairOptions)
      if (climbed) log('采木寻路受阻，已挖一级台阶离开低洼处')
      if (climbed || !rearmingWood) return climbed
      await refresh()
      if (!status.on_ground || status.in_water || status.in_lava || status.nearest_hostile?.dist<=6) return false
      if (await explore(undefined,{localExit:true,rearmingWood,minY:here()[1]})) return true
      const descended=await stair(here()[1]-1,stairOptions)
      if (descended) log('采木寻路受阻，经低一格的干燥落脚点绕出')
      return descended || openRearmingStep()
    }
    if (basicStone) {
      await refresh()
      if (here()[1]<=minY)
        return await explore(undefined,{localExit:true,minY}) ||
          stair(here()[1]+1,{exploreIfBlocked:false,avoidBacktrack:true})
      return stair(here()[1] - 1)
    }
    const level = { stone: 52, cobble: 56, ...ORE_LEVEL }[kind]
    return stair(level)
  }
  async function openRearmingStep() {
    const key=[status.dimension,...here()].join(',')
    if (rearmingCliff?.key!==key) rearmingCliff={key,since:Date.now(),blocked:new Map()}
    if (Date.now()-rearmingCliff.since<4500) return false
    const {entities}=await call('get_entities',{types:['hostile'],radius:12})
    return openRetreatStep(status,entities,rearmingCliff)
  }
  let lastDiscard = 0
  let discardBlocked
  let discardInterrupted
  const discardedNames = new Map()
  async function extendDiscardRoute(route, origin, avoidsReturnPath) {
    const pick=tool('pickaxe')
    if (!pick || dist(route.exit,origin)>=3.5) return route
    const stands=[1,2].map(step=>add(route.exit,route.dir.map(axis=>axis*step)))
    const exit=stands.at(-1)
    if (dist(exit,origin)<3.5 || !avoidsReturnPath(exit,route.dir)) return route
    const cuts=[]
    for (const stand of stands) {
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>block(add(stand,[0,y,0]))))
      if (!retreatFloor(floor) || STAIR_HAZARD.test(floor.name) ||
          ![feet,head].every(part=>AIR.has(part.name) || part.diggable && SOFT.test(part.name))) return route
      cuts.push(...[feet,head].filter(part=>!AIR.has(part.name)).map(part=>part.pos))
    }
    if (await unsafePassage(cuts)) return route
    if (status.held?.name!==pick) await equip(pick)
    for (const pos of cuts) await guardedDig(pos,false)
    try {
      await move(exit,0)
      return {...route,exit}
    } catch (error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
      return route
    }
  }
  async function clearBackpack() {
    // Walking a sealed structure route needs building stock, but no free loot slot.
    if(status.dimension==='the_nether' && ((memory.nether?.objective?.key?.startsWith('bastion:') &&
       !memory.nether.returning) || memory.nether?.chestReturn)) return false
    const returning = memory.woodReturn?.returnTrail || (!memory.unlocked && memory.returnTrail) ||
      memory.workshopReturn?.returnTrail
    const isReturning = returning || memory.woodReturn || memory.workshopReturn
    if (!Number.isFinite(inventory.empty_slots) || !status.on_ground ||
        status.in_water || status.in_lava || status.on_fire || status.nearest_hostile?.dist <= 6 ||
        (isReturning && inventory.empty_slots > 0) || memory.shelter ||
        Date.now()-lastDiscard < 1600) return false
    const origin=here()
    if (discardInterrupted?.dimension===status.dimension && discardInterrupted.until>Date.now() &&
        dist(origin,discardInterrupted.origin)<=8) return false
    const markInterrupted = error => {
      if (error.code==='movement_interrupted') {
        discardInterrupted={dimension:status.dimension,origin,until:Date.now()+45000}
        log('清理背包时移动遇险，暂缓在这段地形丢弃物品 '+origin.join(','))
      }
    }
    const items = inventory.items
    const maxUses = {wooden:59,stone:131,copper:190,iron:250,diamond:1561,netherite:2031}
    const held = status.held?.name
    const rubble = sum(name=>RUBBLE.has(name))
    const usableStone = sum(name=>STONE_DROPS.has(name))
    const required = ['pickaxe','axe','sword','shovel','hoe']
    const armorSlot = {helmet:'head',chestplate:'chest',leggings:'legs',boots:'feet'}
    const armorRank = name => ['leather','golden','chainmail','copper','iron','diamond','netherite'].indexOf(name.split('_')[0])
    const protectedStack = stack => stack.enchantments?.length || stack.custom_name || stack.name === held ||
      stack.name==='netherrack' && memory.nether?.armorUpgrade && memory.nether.armorUpgrade.stage!=='done'
    const obsolete = stack=>{
      const [material,type]=stack.name.split('_')
      if (stack.name==='golden_boots' && memory.nether && !memory.nether.completed) return false
      // The HTTP drop action selects by item name, so only use it when every copy is unprotected.
      if (items.some(item => item.name === stack.name && protectedStack(item))) return false
      if (armorSlot[type]) {
        const worn=inventory.armor?.[armorSlot[type]]?.name
        return worn && armorRank(worn)>armorRank(stack.name)
      }
      if (!required.includes(type) || !(material in maxUses)) return false
      return items.some(other=>{
        const [tier,kind]=other.name.split('_')
        return kind===type && gearRank(other.name)>gearRank(stack.name) &&
          (maxUses[tier]||0)-(other.durability_used||0)>12
      })
    }
    const ordered=[...new Map(items.map(item=>[item.name,item]).reverse()).values()]
      .filter(item=>(discardedNames.get(item.name) || 0) <= Date.now())
    const scrap=ordered.filter(item=>!protectedStack(item) && (
      RUBBLE.has(item.name) && rubble-item.count>=128 && (!STONE_DROPS.has(item.name)||usableStone-item.count>=32) ||
      item.name==='dirt' && count('dirt')-item.count>=64
    )).sort((x,y)=>y.count-x.count)
    const obsoleteTool=ordered.find(obsolete)
    const junk=ordered.find(item=>/^(?:leaf_litter|.*_sapling|wildflowers|egg|rotten_flesh)$/.test(item.name) &&
      !items.some(stack=>stack.name===item.name && protectedStack(stack)))
    const target=inventory.empty_slots === 0 ? scrap[0] || junk || obsoleteTool :
      obsoleteTool || (inventory.empty_slots < 2 ? scrap[0] || junk : undefined)
    if (!target) return false
    const before = count(target.name)
    const freeBefore=inventory.empty_slots
    const cursor=returning?.cursor
    const upcoming=Number.isInteger(cursor) ? returning.points?.slice(Math.max(0,cursor-24),cursor+1) || [] : []
    const avoidsReturnPath=(exit,dir=[0,0,0]) => [exit,add(exit,dir)].every(drop=>upcoming.every(point=>
      Math.abs(point[1]-drop[1])>2 || Math.hypot(point[0]-drop[0],point[2]-drop[2])>1.65))
    const cellKey = [status.dimension,...origin].join(',')
    if (discardBlocked?.key === cellKey && discardBlocked.until > Date.now()) return false
    const work=committedOre?.pos
    const exits=await Promise.all(DELTAS.map(async dir=>{
      const path = [1,2,3,4].map(step => add(origin,dir.map(v=>v*step)))
      const clear = await Promise.all(path.map(async pos=>{
        const [floor,body,head] = await Promise.all([block(add(pos,[0,-1,0])),block(pos),block(add(pos,[0,1,0]))])
        return (SOFT.test(floor.name) || RUBBLE.has(floor.name) || /^(?:bedrock|.*_planks)$/.test(floor.name)) &&
          (AIR.has(body.name) || /^(?:wall_)?torch$/.test(body.name)) && AIR.has(head.name)
      }))
      return clear.every(Boolean) ? {dir, exit:path.at(-1)} : null
    }))
    const routes = exits.filter(Boolean)
    // Keep routine discards out of corridors the Bot has to retrace. At a T-junction,
    // the branch off the main passage is usable when it leads away from the mine target.
    const available = routes.filter(({dir,exit}) => {
      if (freeBefore < 2 || routes.length === DELTAS.length) return true
      if (routes.length !== DELTAS.length - 1) return false
      const hasOpposite = routes.some(other => other.dir[0] === -dir[0] && other.dir[2] === -dir[2])
      return !hasOpposite && (!work || dist(exit,work) >= dist(origin,work))
    })
    available.sort((x,y) => work ? dist(y.exit,work)-dist(x.exit,work) : 0)
    if (freeBefore===0 && !available.length) {
      const diagonal = [[1,0,1],[1,0,-1],[-1,0,1],[-1,0,-1]]
      const alternatives = [3,4].flatMap(step=>[1,0,-1].flatMap(y=>[...DELTAS,...diagonal]
        .map(([x,,z])=>({dir:[x,0,z],exit:add(origin,[x*step,y,z*step])}))))
        .filter(({exit})=>dist(exit,origin)>3)
      const stands = await Promise.all(alternatives.map(async route=>{
        const [floor,feet,head] = await Promise.all([-1,0,1].map(y=>block(add(route.exit,[0,y,0]))))
        return retreatFloor(floor) && !/pointed_dripstone|gravel|sand$/.test(floor.name) &&
          retreatSpace(feet) && retreatSpace(head) ? route : null
      }))
      available.push(...stands.filter(Boolean))
    }
    const rejected = new Set()
    async function reachableRoute(candidates) {
      for (const candidate of candidates.filter(({exit,dir})=>
        !rejected.has(exit.join(',')) && avoidsReturnPath(exit,dir)).slice(0,3)) {
        try { await move(candidate.exit,0,{localStep:true}); return candidate }
        catch (error) {
          markInterrupted(error)
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          rejected.add(candidate.exit.join(','))
        }
      }
      return null
    }
    let route = await reachableRoute(available)
    if (freeBefore===0 && !route) {
      const seen = new Set([origin.join(',')])
      const read = terrainReads()
      const shortRoutes = []
      let frontier = [origin]
      for (let depth=0; depth<6 && frontier.length && !route; depth++) {
        const neighbors = []
        for (const from of frontier) {
          for (const dir of DELTAS) {
            for (const rise of [0,1,-1]) {
              const exit = add(from,[dir[0],rise,dir[2]])
              const key = exit.join(',')
              if (seen.has(key)) continue
              seen.add(key)
              neighbors.push({exit,dir})
            }
          }
        }
        const dry = await Promise.all(neighbors.map(async route => {
          const [floor,feet,head] = await Promise.all([-1,0,1].map(y=>read(add(route.exit,[0,y,0]))))
          return retreatFloor(floor) && !STAIR_HAZARD.test(floor.name) &&
            retreatSpace(feet) && retreatSpace(head) ? route : null
        }))
        const stands = dry.filter(Boolean)
        route=await reachableRoute(stands.filter(({exit}) => dist(origin,exit)>=3.5))
        shortRoutes.push(...stands.filter(({exit})=>dist(origin,exit)>=2.4 && dist(origin,exit)<3.5))
        frontier = stands.map(({exit}) => exit)
      }
      if (!route) route=await reachableRoute(shortRoutes.sort((a,b)=>dist(origin,b.exit)-dist(origin,a.exit)))
    }
    if (!route) {
      if (freeBefore === 0) {
        for (const dir of DELTAS) {
          const recess = add(add(origin,dir),[0,-1,0])
          if (!avoidsReturnPath(recess)) continue
          const [floor,feet,head] = await Promise.all([-1,0,1].map(y=>block(add(recess,[0,y,0]))))
          if (!retreatFloor(floor) || !AIR.has(feet.name) || !AIR.has(head.name)) continue
          await call('look',{pos:add(recess,[.5,1.25,.5])})
          await call('drop',{item:target.name,count:target===junk?before:target.count})
          lastDiscard=Date.now()
          await new Promise(resolve=>setTimeout(resolve,2200))
          await refresh()
          if (inventory.empty_slots > 0 && count(target.name) < before) {
            discardedNames.set(target.name,Date.now()+60000)
            log('将多余物品丢入低处凹槽 '+target.name+'，确认背包空出 '+inventory.empty_slots+' 格')
            return true
          }
          break
        }
      }
      discardBlocked = {key:cellKey,until:Date.now()+8000}
      return false
    }
    if (freeBefore===0) {
      try { route=await extendDiscardRoute(route,origin,avoidsReturnPath) }
      catch (error) { markInterrupted(error); throw error }
    }
    const {dir,exit}=route
    const shortRoute = dist(origin,exit)<3.5
    await refresh()
    if (status.nearest_hostile?.dist <= 6 || status.in_water || status.in_lava || !status.on_ground) return true
    await call('look',{pos:add(eye(),[2*dir[0],0.25,2*dir[2]])})
    let amount=target.count
    if (target===junk) amount=before
    if (RUBBLE.has(target.name)) {
      const same=items.filter(stack=>stack.name===target.name)
      for(const stack of same.slice(1,3-freeBefore)) {
        const extra=amount+stack.count
        if (rubble-extra<128 || (STONE_DROPS.has(target.name)&&usableStone-extra<32)) break
        amount=extra
      }
    }
    await call('drop',{item:target.name,count:amount})
    lastDiscard=Date.now()
    try {
      await move(origin,0)
      if (shortRoute) await new Promise(resolve=>setTimeout(resolve,2200))
    } catch (error) {
      markInterrupted(error)
      if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
      await new Promise(resolve=>setTimeout(resolve,2100))
    }
    await refresh()
    if (dist(status.pos,center(exit)) < (shortRoute ? 2.4 : 3) || count(target.name) >= before ||
        freeBefore===0 && !inventory.empty_slots) {
      discardBlocked = {key:cellKey,until:Date.now()+8000}
      return false
    }
    discardedNames.set(target.name,Date.now()+60000)
    log('清理背包 '+target.name+' × '+(before-count(target.name))+'，空位 '+freeBefore+' → '+inventory.empty_slots)
    return true
  }

  async function ensurePlanks(quantity, {rearmingWood=false}={}) {
    if (sum((n) => n.endsWith('_planks')) >= quantity) return true
    const wood = inventory.items.find((i) => LOG_NAMES.has(i.name))
    if (!wood) {
      await gather('wood',{rearmingWood})
      return false
    }
    await craft(
      wood.name.replace(/_log$/, '_planks'),
      Math.min(wood.count * 4, quantity - sum((n) => n.endsWith('_planks'))),
    )
    return sum((n) => n.endsWith('_planks')) >= quantity
  }
  async function ensureSticks(n, options) {
    const missing = n - count('stick')
    if (missing <= 0) return true
    if (!(await ensurePlanks(2*Math.ceil(missing/4),options))) return false
    await craft('stick', missing)
    return count('stick') >= n
  }
  async function placeAt(item, pos) {
    try {
      return await call('place', { item, pos })
    } catch (error) {
      if (error.code !== 'blocked_by_self') throw error
    }
    await refresh()
    const feet = here()
    for (const height of [0,1,-1]) for (const side of DELTAS) {
      const step = add(add(feet, side),[0,height,0])
      if (dist(step,pos)===0 || dist(add(step,[0,1,0]),pos)===0) continue
      const [floor, body, head] = await Promise.all(
        [
          [0, -1, 0],
          [0, 0, 0],
          [0, 1, 0],
        ].map((v) => block(add(step, v))),
      )
      if (!retreatFloor(floor) || STAIR_HAZARD.test(floor.name) || !retreatSpace(body) || !retreatSpace(head) ||
          height>0 && !retreatSpace(await block(add(feet,[0,2,0]))))
        continue
      try {
        await move(step, 0,{localStep:true})
        return await call('place', { item, pos })
      } catch (e) {
        if (e.code==='movement_interrupted' || e.code !== 'blocked_by_self' && !recoverable.has(e.code)) throw e
      }
    }
    throw Object.assign(Error('施工格被角色占用，附近没有可站立的空位'), { code: 'stalled' })
  }
  let depotTableFailure
  async function station(item,{rearmingWood=false,sameChunk=false}={}) {
    if (item === 'crafting_table' && memory.anchor) {
      const depot = add(memory.anchor, [-2, 0, -1])
      const origin = here()
      if (dist(origin,depot)<=12 && (await block(depot)).name==='crafting_table') {
        const canUseDepot=()=>dist(status.pos,center(depot))<=3 &&
          canReachBlockFace(depot,terrainReads())
        if (await canUseDepot()) return depot
        const localSupplies=count(item) ||
          sum(name=>name.endsWith('_planks'))+4*sum(name=>LOG_NAMES.has(name))>=4
        if (!localSupplies) {
          const key=[status.dimension,...depot].join(',')
          if (depotTableFailure?.key!==key || depotTableFailure.until<=Date.now()) {
            try {
              const result=await walkWithDangerCheck(()=>call('move_to',{pos:depot,range:2.5,timeout:2500,
                allow_partial:true,stop_on:['hurt','death']}),{rearmingWood})
              if (result.interrupted_by || result.dimension_changed)
                throw Object.assign(Error('接近基地工作台时动作被中断'),{code:'movement_interrupted'})
              await refresh()
              if (await canUseDepot()) return depot
            } catch (error) {
              if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
              await refresh()
            }
            depotTableFailure={key,until:Date.now()+15000}
            log('基地工作台暂时走不到，先寻找近处工作台或上行出口')
          }
          if (!memory[item] && here()[1]<depot[1]-2 &&
              await stair(here()[1]+1,{toward:depot,exploreIfBlocked:false,avoidBacktrack:true})) return null
        }
      }
    }
    const pos = memory[item]
    const useLocalTable = item === 'crafting_table' && pos && (tablePickupDeferred() ||
      dist(here(), pos) > 4 && (rearmingWood && dist(here(),pos)>12 || count(item) ||
        sum(name => name.endsWith('_planks')) + 4 * sum(name => LOG_NAMES.has(name)) >= 4))
    if (pos && !useLocalTable) {
      let reachable = true
      if (dist(here(), pos) > 4) {
        try {
          const walk=()=>move(pos)
          await (rearmingWood ? walkWithDangerCheck(walk,{rearmingWood}) : walk())
        } catch (error) {
          if (item !== 'crafting_table' || error.code !== 'path_not_found') throw error
          reachable = false
          log('旧工作台走不到，改用附近木材搭建工作台')
        }
      }
      if (reachable && (await block(pos)).name === item) return pos
      delete memory[item]
      if (item === 'furnace') delete memory.furnaceLoaded
      save()
    }
    if (!count(item)) {
      if (item === 'crafting_table') {
        if (!(await ensurePlanks(4,{rearmingWood}))) return null
      } else {
        if (count('cobblestone') + count('cobbled_deepslate') < 8) {
          if (await recoverValuableDrops({
            names:['cobblestone','cobbled_deepslate'],quick:true,preferStand:true,
          })) return null
          if (!tool('pickaxe')) {
            if (await ensureSticks(2) && await station('crafting_table') && await ensurePlanks(3)) {
              await craft('wooden_pickaxe')
            }
            return null
          }
          await gather('stone')
          return null
        }
        if (!(await station('crafting_table'))) return null
      }
      await craft(item)
    }
    // Only reclaim the confirmed station. A narrow shaft may have no automatic placement site.
    let placed
    const belowSurface = memory.surface && here()[1] <= memory.surface[1] - 5
    try {
      if (item !== 'furnace' && !belowSurface && !sameChunk) placed = await call('place', { item })
    } catch (error) {
      if (!['no_support','blocked_by_self','occupied','place_failed','path_not_found'].includes(error.code)) throw error
    }
    if (!placed) {
      await refresh()
      const origin = here()
      const exitKey = [status.dimension, ...origin, ...(memory.surface || [])].join(',')
      if (stationExit?.key === exitKey && stationExit.until > Date.now()) return null
      const solid = /^(stone|cobble.*|dirt|grass_block|clay|(?:cobbled_)?deepslate|andesite|diorite|granite|tuff|sandstone|netherrack|.*_planks)$/
      const sameSection = ([x,,z]) => !sameChunk || (x>>4)===(origin[0]>>4) && (z>>4)===(origin[2]>>4)
      const points = [0,1,-1].flatMap(y => [1,2,3].flatMap(distance =>
        DELTAS.map(dir => add(origin,[dir[0]*distance,y,dir[2]*distance])))).filter(sameSection)
      for (let i = 0; i < points.length && !placed; i += 12) {
        const supported = await Promise.all(points.slice(i, i + 12).map(async pos => {
          const [floor, feet, head] = await Promise.all([block(add(pos, [0,-1,0])), block(pos), block(add(pos,[0,1,0]))])
          return solid.test(floor.name) && AIR.has(feet.name) &&
            (AIR.has(head.name) || pos[1] === origin[1] && dist(pos, origin) === 1) ? pos : null
        }))
        for (const pos of supported.filter(Boolean)) {
          if (dist(pos, origin) > 3.25) continue
          if (belowSurface && item==='crafting_table' && dist(pos,origin)>1 &&
              !await canReachBlockFace(pos,terrainReads())) continue
          if (item === 'furnace' && dist(pos, origin) > 1) {
            if (pos[1] !== origin[1]) continue
            const between = pos.map((v,i) => origin[i] + Math.sign(v - origin[i]))
            const path = await Promise.all([block(between),block(add(between,[0,1,0]))])
            if (path.some(cell=>!AIR.has(cell.name))) continue
          }
          try { placed = await placeAt(item, pos); break }
          catch (candidateError) {
            if (candidateError.code==='movement_interrupted' ||
                !recoverable.has(candidateError.code) && candidateError.code !== 'blocked_by_self') throw candidateError
          }
        }
      }
      if (!placed && item === 'crafting_table' && LOG_NAMES.has((await block(add(origin,[0,-1,0]))).name)) {
        for (const offset of DELTAS) {
          const pos = add(origin,offset)
          if (!sameSection(pos)) continue
          const cells = await Promise.all([block(add(pos,[0,-1,0])),block(pos),block(add(pos,[0,1,0]))])
          if (!isLeaf(cells[0].name) || !cells.slice(1).every(b=>AIR.has(b.name) || isLeaf(b.name))) continue
          try {
            for (const leaf of cells.slice(1).filter(b=>isLeaf(b.name))) {
              await call('dig',{pos:leaf.pos,collect:false,stop_on:['hurt','death']})
            }
            placed = await placeAt(item,pos)
            break
          } catch (error) {
            if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
          }
        }
      }
      if (!placed && status.on_ground && !status.in_water && !status.in_lava) {
        const pick = tool('pickaxe')
        const shovel = tool('shovel')
        for (const offset of DELTAS) {
          const pos = add(origin, offset)
          if (!sameSection(pos)) continue
          const [floor, wall, ...neighbors] = await Promise.all(
            [[0,-1,0], [0,0,0], [0,1,0], ...DELTAS].map(dir => block(add(pos,dir))),
          )
          const toolName = /^(dirt|grass_block)$/.test(wall.name) ? shovel : pick
          if (!solid.test(floor.name) || !SOFT.test(wall.name) || !wall.diggable ||
            (!toolName && !/^(dirt|grass_block)$/.test(wall.name)) ||
            neighbors.some(cell => !cell.name || DANGER.test(cell.name) || /^(gravel|sand|red_sand)$/.test(cell.name)))
            continue
          try {
            if (toolName) await equip(toolName)
            await guardedDig(pos, false)
            placed = await placeAt(item, pos)
            log('在矿道侧壁开出一格工作站位 ' + pos.join(','))
            break
          } catch (error) {
            if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
          }
        }
      }
      if (!placed) {
        stationExit = { key: exitKey, until: Date.now() + 20000 }
        if (useLocalTable && !tablePickupDeferred() && dist(origin,pos)<=12 && !(status.nearest_hostile?.dist<=10) &&
            (await block(pos)).name==='crafting_table') {
          try {
            await walkWithDangerCheck(()=>move(pos,3),{rearmingWood})
            await refresh()
            if (dist(here(),pos)<=4 && (await block(pos)).name==='crafting_table') {
              log('近处放不下工作台，已回到可用的旧工作台')
              return pos
            }
            if (dist(here(),origin)>=1) return null
          } catch (error) {
            if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
            await refresh()
            if (dist(here(),origin)>=1) return null
          }
        }
        if (!rearmingWood && memory.surface && dist(origin, memory.surface) > 6) {
          try {
            await move(memory.surface, 3)
            return null
          } catch (error) {
            if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
          }
        }
        log('附近无法放置工作站，尝试从邻近台阶脱困')
        await stair(origin[1] + 1,{allowWaterStep:true})
        return null
      }
    }
    if (!Array.isArray(placed.pos) || placed.placed !== item) throw Error('无法确认放置 ' + item)
    if (item==='crafting_table' && memory.pickup?.item===item && memory.pickup.retryAt)
      delete memory.pickup
    memory[item] = placed.pos
    if (item === 'furnace') memory.furnaceLoaded = false
    save()
    return placed.pos
  }
  function tablePickupDeferred() {
    const job=memory.pickup
    const table=memory.crafting_table
    return job?.item==='crafting_table' && !job.dropPos && !job.attempts && job.retryAt && table &&
      (job.retryAt>Date.now() || dist(here(),table)>6)
  }
  function deferTablePickup(pos) {
    memory.pickup.retryAt=Date.now()+30000
    save()
    log('临时工作台附近出现威胁，暂缓回收 '+pos.join(','))
  }
  async function reclaim(item) {
    const pending=memory.pickup?.item===item ? memory.pickup : undefined
    const pos = pending?.dropPos || memory[item]
    if (!pos) {
      if (memory.pickup?.item===item) {
        delete memory.pickup
        save()
      }
      return true
    }
    const isTable = item==='crafting_table'
    if (isTable && tablePickupDeferred()) return false
    function rememberTableDrop(job) {
      job.dropPos=pos
      if (memory[item] && dist(memory[item],pos)===0) delete memory[item]
      delete job.retryAt
      save()
    }
    // Previous versions only incremented attempts after observing the empty station cell.
    if (isTable && pending?.attempts>0 && !pending.dropPos) rememberTableDrop(pending)
    const distance = dist(here(),pos)
    if (distance > 4 && !pending?.dropPos) {
      if (isTable && pending && distance<=22) {
        const {entities}=await call('get_entities',{types:['hostile'],radius:Math.ceil(distance)+10})
        if (await nearThreat(center(pos),entities,10)) {
          deferTablePickup(pos)
          return false
        }
        if ((await block(pos)).name!==item) rememberTableDrop(pending)
      }
      if (!pending?.dropPos) {
        try { await move(pos) }
        catch (error) {
          if (!isTable || !pending || error.code!=='path_not_found') throw error
          pending.retryAt=Date.now()+30000
          save()
          return false
        }
      }
    }
    if (!pending?.dropPos && (await block(pos)).name === item) {
      if (item === 'furnace') {
        const view = await call('window/view', { target: { pos } })
        if (Object.values(view.sections).some((section) => section.length)) return false
        const pick = tool('pickaxe')
        if (!pick) return false
        await equip(pick)
      }
      if (item === 'crafting_table' && tool('axe')) await equip(tool('axe'))
      if (!memory.pickup) {
        memory.pickup = { item, before: count(item), attempts: 0 }
        save()
      }
      try {
        await guardedDig(pos,true)
      } catch (error) {
        if (isTable && error.code==='movement_interrupted' && memory.pickup?.item===item) deferTablePickup(pos)
        throw error
      }
      await refresh()
      if ((await block(pos)).name === item) return false
    }
    if (memory.pickup?.item === item) {
      const job = memory.pickup
      if (isTable && !job.dropPos) rememberTableDrop(job)
      if (count(item) <= job.before) {
        await recoverValuableDrops({target:pos,names:[item],quick:isTable,preferStand:isTable})
        await refresh()
        if (count(item) <= job.before) {
          job.attempts++
          save()
          if (job.attempts < 3) return false
          log('空工作站已拆除，掉落物三次未拾到 ' + item + ' ' + pos.join(','))
        }
      }
      delete memory.pickup
      if (isTable) {
        save()
        return true
      }
    }
    delete memory[item]
    if (item === 'furnace') delete memory.furnaceLoaded
    save()
    return true
  }
  async function smelt(raw, fuel, limit = 8, nearbyFurnace) {
    const pos = nearbyFurnace ?? await station('furnace')
    if (!pos) return
    const target = { pos },
      v = await call('window/view', { target })
    const op = (ops) => call('window/act', { target, ops })
    const fuelFor = units => Math.min(count(fuel), fuel.endsWith('_planks') ? Math.ceil(units*2/3) : 1)
    if (v.sections.output.length) {
      if (nearbyFurnace && !FOOD.test(v.sections.output[0].name)) return false
      await op([{ op: 'take', from: 'output' }])
      await refresh()
      return true
    }
    if (nearbyFurnace && !fuel && !v.info.burning && !v.sections.fuel.length &&
        (v.sections.input.length ? RAW_FOOD.test(v.sections.input[0].name) : raw)) return makeRationFuel()
    if (v.sections.input.length) {
      if (nearbyFurnace && !RAW_FOOD.test(v.sections.input[0].name)) return false
      if (!v.info.burning && !v.sections.fuel.length && fuel && count(fuel)) {
        await op([{ op: 'put', item: fuel, count: fuelFor(v.sections.input[0].count), to: 'fuel' }])
        return true
      }
      return false
    }
    if (!raw) {
      if (nearbyFurnace) return false
      if (v.sections.fuel.length) await op([{ op: 'take', from: 'fuel' }])
      await reclaim('furnace')
      return
    }
    if (!fuel && !v.info.burning && !v.sections.fuel.length) return
    const units = Math.min(count(raw),limit)
    const ops = [{ op: 'put', item: raw, count: units, to: 'input' }]
    if (fuel && count(fuel) && !v.sections.fuel.length && !v.info.burning)
      ops.push({ op: 'put', item: fuel, count: fuelFor(units), to: 'fuel' })
    if (!nearbyFurnace || memory.furnace && dist(nearbyFurnace,memory.furnace)===0) {
      memory.furnaceLoaded = true
      save()
    }
    await op(ops)
    return true
  }
  const foodRouteRetry = new Map()
  const cropRouteRetry = new Map()
  let nextWaterBankAttempt = 0
  async function leaveNarrowWaterBank() {
    const start=status
    const now=Date.now()
    if (!start.on_ground || start.in_water || start.in_lava || start.on_fire ||
        start.health<14 || start.nearest_hostile?.dist<=10 || now<nextWaterBankAttempt) return false
    const origin=here()
    const adjacent=await Promise.all(DELTAS.map(dir=>block(add(origin,dir))))
    if (adjacent.filter(cell=>cell.name==='water').length<2) return false
    nextWaterBankAttempt=now+12000
    const directions=DELTAS.filter((_,i)=>adjacent[i].name==='water')
    const diagonals=directions.filter(dir=>dir[0]).flatMap(xDir=>
      directions.filter(dir=>dir[2]).map(zDir=>add(xDir,zDir)))
    const read=terrainReads()
    for (const distance of [2,4,6]) {
      const sites=[...directions,...diagonals].flatMap(dir=>[0,1,-1].map(y=>
        add(origin,[dir[0]*distance,y,dir[2]*distance])))
      const candidates=await Promise.all(sites.map(async p=>{
        const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>read(add(p,[0,y,0]))))
        return retreatFloor(floor) && retreatSpace(feet) && retreatSpace(head) ? p : null
      }))
      for (const bank of candidates.filter(Boolean).slice(0,2)) {
        const cells=new Map()
        for (let i=1;i<distance*3;i++) {
          const ratio=i/(distance*3)
          const p=[Math.floor(start.pos[0]+(bank[0]+.5-start.pos[0])*ratio),origin[1],
            Math.floor(start.pos[2]+(bank[2]+.5-start.pos[2])*ratio)]
          if (!p.every((value,axis)=>axis===1 || value===bank[axis])) cells.set(p.join(','),p)
        }
        const shallow=await Promise.all([...cells.values()].map(async p=>{
          const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>read(add(p,[0,y,0]))))
          return retreatFloor(floor) && (feet.name==='water' || retreatSpace(feet)) && retreatSpace(head)
        }))
        if (!shallow.every(Boolean)) continue
        const landed=await defense.duringRetreatMovement(()=>swimToward(call,bank,.5,status))
        await refresh()
        if (status.in_water) waterEscapeActive=true
        if (status.in_water || !status.alive || dist(start.pos,status.pos)>.8) {
          if (landed) log('已游离狭窄的临水站位')
          return true
        }
      }
    }
    return false
  }
  async function cookAvailableFood(raw, exploreIfMissing, batch) {
    const fuel = inventory.items.find(i => /^(coal|charcoal|.*_planks)$/.test(i.name))
    if (fuel) {
      const units = /_planks$/.test(fuel.name) ? (batch ? Math.min(8,Math.floor(fuel.count*1.5)) : 2) : 8
      await smelt(raw.name, fuel.name, units)
      return true
    }
    if (sum(n => LOG_NAMES.has(n))) {
      await ensurePlanks(2)
      return true
    }
    if (await gather('coal', { nearby:true })) return true
    if (exploreIfMissing) {
      await gather('wood')
      return true
    }
    return false
  }
  async function makeRationFuel() {
    const wood=inventory.items.find(item=>LOG_NAMES.has(item.name))
    if (!wood) return false
    await craft(wood.name.replace(/_log$/,'_planks'),4)
    return true
  }
  async function foodWithinReach(stock) {
    const raw=inventory.items.find(item=>RAW_FOOD.test(item.name))
    const nearby=await find(['chest','trapped_chest','barrel','furnace','smoker','crafting_table'],3,16)
    const sites=[]
    const read=terrainReads()
    for (const point of nearby)
      if (dist(here(),point.pos)<=3 && await canReachBlockFace(point.pos,read)) sites.push(point)
    for (const box of sites.filter(site=>['barrel','chest','trapped_chest'].includes(site.name))) {
      const target={pos:box.pos}, view=await call('window/view',{target})
      const item=view.sections.container?.find(stack=>FOOD.test(stack.name))
      if (!item) continue
      await call('window/act',{target,ops:[{op:'take',from:'container',item:item.name,
        count:Math.min(item.count,stock-sum(name=>FOOD.test(name)))}]})
      return true
    }
    const furnace=sites.find(site=>site.name==='furnace' || site.name==='smoker')
    const fuel=inventory.items.find(item=>/^(?:coal|charcoal|.*_planks)$/.test(item.name))
    if (furnace && await smelt(raw?.name,fuel?.name,8,furnace.pos)) return true
    if (!raw || furnace) return false
    if (!fuel) return makeRationFuel()
    if (!count('furnace')) {
      if (!sites.some(site=>site.name==='crafting_table') || count('cobblestone')+count('cobbled_deepslate')<8)
        return false
      await craft('furnace')
      return true
    }
    for (const offset of DELTAS) {
      const pos=add(here(),offset),floor=add(pos,[0,-1,0])
      if (!AIR.has((await read(pos)).name) || !retreatFloor(await read(floor)) ||
          !await canReachBlockFace(floor,read)) continue
      try {
        await call('place',{item:'furnace',pos,stop_on:['hurt','death']})
        return true
      } catch (error) {
        if (!['no_support','blocked_by_self','occupied','place_failed'].includes(error.code)) throw error
      }
    }
    return false
  }
  let foodClimbHint
  async function foodClimbTarget(origin) {
    const [x,y,z]=origin
    if (!foodClimbHint || foodClimbHint.dimension!==status.dimension || foodClimbHint.until<=Date.now()) {
      const read=terrainReads()
      const candidates=await Promise.all(DELTAS.map(async ([dx,,dz])=>{
        const base=[x+dx*12,y,z+dz*12]
        const samples=await Promise.all([8,12,16,20].map(async height=>{
          const cells=await Promise.all([height,height+3,height+6].map(dy=>read(add(base,[0,dy,0]))))
          return cells.every(b=>AIR.has(b.name)) && (cells[0].sky_light===undefined || cells[0].sky_light===15)
        })).catch(error=>{if(error.code==='not_loaded') return [];throw error})
        return {base,opening:samples.findIndex(Boolean)}
      }))
      const best=candidates.filter(entry=>entry.opening>=0).sort((a,b)=>a.opening-b.opening)[0]
      const current=candidates[direction]
      const goal=best && (current.opening<0 || best.opening<current.opening)
        ? add(best.base,[0,8+4*best.opening,0]) : null
      foodClimbHint={dimension:status.dimension,goal,until:Date.now()+90000}
      if (goal) log('补给上行改朝较低的开阔处 '+goal.join(','))
    }
    const goal=foodClimbHint.goal
    return goal && Math.hypot(goal[0]-x,goal[2]-z)>2 ? [goal[0],y+1,goal[2]] : [x,y+1,z]
  }
  async function food({ stock = 0, exploreIfMissing = true, leather = false, onlyEat = false, searchRadius,
    batch = false, dryHunt = false, withinReach = false, toward } = {}) {
    const edible = inventory.items.find((i) => FOOD.test(i.name))
    if (!leather && edible && status.food < 19) {
      await call('use_item', { item: edible.name, stop_on: ['hurt', 'death'] })
      return true
    }
    if (onlyEat) return false
    if (!leather && stock && sum(name => FOOD.test(name)) >= stock) return false
    if (withinReach) return foodWithinReach(stock)
    if (!leather && count('wheat') >= 3) {
      if (await station('crafting_table')) await craft('bread', Math.min(4, Math.floor(count('wheat') / 3)))
      return true
    }
    const raw = !leather && inventory.items.find(i => RAW_FOOD.test(i.name))
    const deferCooking = raw && batch && status.health>=16 && status.food>=16 &&
      sum(name=>FOOD.test(name) || RAW_FOOD.test(name))<stock
    if (raw && !deferCooking && await cookAvailableFood(raw,exploreIfMissing,batch)) return true
    if (!leather && !deferCooking && count('mutton') + count('beef') + count('porkchop') + count('chicken') >= 4 && stock) {
      return false
    }
    if (leather) {
      if (inventory.empty_slots===0 && !inventory.items.some(item=>item.name==='leather' && item.count<64)) {
        if (await clearBackpack()) return true
        return exploreIfMissing && explore(undefined,{toward,seekUnvisited:true})
      }
      if (await recoverValuableDrops({names:['leather'],quick:true})) return true
    }
    const kinds = leather ? ['cow','mooshroom','mushroom_cow'] : ['cow','pig','sheep','rabbit','chicken']
    const radius=searchRadius ?? (leather ? 128 : stock ? 80 : 40)
    const animals = (await call('get_entities',{types:kinds,radius})).entities
    const deepForaging = status.dimension==='overworld' && here()[1]<60
    const eligibleFoodHeight = pos => !deepForaging || Math.abs(pos[1]-status.pos[1])<=8
    const needsWool = !leather && memory.needed==='bed' && !inventory.items.some(item=>
      item.name.endsWith('_wool') && count(item.name)>=3)
    const now = Date.now()
    for (const [id,until] of foodRouteRetry) if (until<=now) foodRouteRetry.delete(id)
    for (const [key,until] of cropRouteRetry) if (until<=now) cropRouteRetry.delete(key)
    if (tool('sword') || tool('axe') || status.food <= 8) {
      const candidates=animals.filter(animal=>kinds.includes(animal.name) && !foodRouteRetry.has(animal.id) && eligibleFoodHeight(animal.pos) &&
        (!dryHunt || Math.abs(animal.pos[1]-status.pos[1])<=3))
      if (needsWool || leather) {
        const cost=animal=>animal.dist+Math.abs(animal.pos[1]-here()[1])-(needsWool && animal.name==='sheep'?8:0)
        candidates.sort((left,right)=>cost(left)-cost(right))
      }
      for (const animal of candidates.slice(0,2)) {
        const beforeHunt=status
        const stationaryStrike=dryHunt || leather
        const approachRange=stationaryStrike?3.1:8
        const confirmApproach=async()=>{
          await refresh()
          if (stationaryStrike && status.in_water) foodRouteRetry.set(animal.id,Date.now()+30000)
          if (!status.alive || status.dimension!==beforeHunt.dimension || status.health<beforeHunt.health ||
              (!beforeHunt.in_water && status.in_water))
            throw Object.assign(Error('接近食物来源时状态变化'),{code:'movement_interrupted'})
          const remaining=dist(status.pos,animal.pos)
          return stationaryStrike && remaining<=approachRange || dist(beforeHunt.pos,animal.pos)-remaining>=1.5
        }
        try {
          if (animal.dist>approachRange) {
            const shortApproach=stationaryStrike || beforeHunt.health<8 && animal.dist>18
            const target=leather ? {entity_id:animal.id} : {pos:animal.pos}
            const receipt=await walkWithDangerCheck(()=>shortApproach
              ? call('move_to',{...target,range:stationaryStrike?2:5,timeout:3200,allow_partial:true,stop_on:['hurt','death']})
              : move(animal.pos,5),{hunting:true,dryHunt:stationaryStrike})
            if (receipt?.interrupted_by || receipt?.dimension_changed)
              throw Object.assign(Error('接近食物来源时动作中断'),{code:'movement_interrupted'})
            if (!shortApproach || await confirmApproach()) return true
            foodRouteRetry.set(animal.id,Date.now()+12000)
            continue
          }
          const beforeLeather=leather && count('leather')
          const strike=await call('attack', { entity_id: animal.id, timeout: stationaryStrike?1600:4500,
            ...(stationaryStrike ? {chase:false} : {}), stop_on: ['hurt', 'death'] })
          if (stationaryStrike && ['out_of_reach','blocked_by_wall'].includes(strike?.stop_reason)) {
            foodRouteRetry.set(animal.id,Date.now()+12000)
            continue
          }
          if (leather) {
            await refresh()
            if (strike?.interrupted_by || strike?.stop_reason==='interrupted' || !status.alive ||
                status.dimension!==beforeHunt.dimension || status.health<beforeHunt.health)
              throw Object.assign(Error('取皮革途中状态变化'),{code:'movement_interrupted'})
            return count('leather')>beforeLeather ||
              recoverValuableDrops({target:animal.pos.map(Math.floor),names:['leather'],quick:true})
          }
          const drops = await call('get_entities', { types: ['item'], radius: 8 })
          const meat=findFoodDrop(drops,animal.pos)
          const wool=needsWool && animal.name==='sheep' && drops.entities
            .filter(drop=>itemName(drop).endsWith('_wool') && dist(drop.pos,animal.pos)<5)
            .sort((left,right)=>count(itemName(right))-count(itemName(left)) || left.dist-right.dist)[0]
          if (strike?.hits===0 && !strike.killed && !meat && !wool) {
            foodRouteRetry.set(animal.id,Date.now()+12000)
            continue
          }
          for (const drop of [meat,wool].filter(Boolean)) {
            const pickUp=()=>call('move_to',{entity_id:drop.id,range:0.35,timeout:2800,stop_on:['hurt','death']})
            if (!dryHunt) await pickUp()
            else if (Math.abs(drop.pos[1]-status.pos[1])<=3) {
              await walkWithDangerCheck(pickUp,{dryHunt})
              await refresh()
              if (status.in_water) return true
            }
          }
          return true
        } catch (error) {
          if (stationaryStrike && error.enteredWater) foodRouteRetry.set(animal.id,Date.now()+30000)
          if (error.code==='movement_interrupted' || (!recoverable.has(error.code) && error.code!=='no_such_entity')) throw error
          if (animal.dist>approachRange && ['timeout','stalled','path_not_found'].includes(error.code) && await confirmApproach())
            return true
          foodRouteRetry.set(animal.id,Date.now()+12000)
        }
      }
    }
    const crops = leather ? [] : await find(['sweet_berry_bush', 'wheat', 'carrots', 'potatoes'],
      Math.min(32,searchRadius ?? 32), 6, { mature: true })
    const cropKey = ({pos}) => [status.dimension,...pos].join(',')
    for (const crop of crops.filter(crop=>eligibleFoodHeight(crop.pos) && !cropRouteRetry.has(cropKey(crop))).slice(0,2)) {
      const {pos} = crop, key = cropKey(crop)
      try {
        if (dist(here(),pos)>3.5) {
          const walk=()=>call('move_to',{pos,range:3,timeout:2400,allow_partial:false,stop_on:['hurt','death']})
          const result=await (status.health<12 && !has('shield') ? walkWithDangerCheck(walk) : walk())
          if (result.interrupted_by || result.dimension_changed)
            throw Object.assign(Error('采集食物的移动被中断'),{code:'movement_interrupted'})
          await refresh()
        }
        const current=await block(pos)
        if (current.name===crop.name && current.mature && await canReachBlockFace(pos,block)) {
          await call('dig',{pos,collect:true,stop_on:['hurt','death']})
          return true
        }
      } catch (error) {
        if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
      }
      cropRouteRetry.set(key,Date.now()+30000)
    }
    if (deferCooking && await cookAvailableFood(raw,exploreIfMissing,batch)) return true
    if (!exploreIfMissing) return false
    const [x,y,z]=here()
    let underRock = false
    let thinRoof = false
    if (y>=60 && status.dimension==='overworld' && status.on_ground && !status.in_water) {
      const roof = (await Promise.all([2,3,4,5].map(dy=>block([x,y+dy,z])))).map(b=>SOFT.test(b.name) ||
        STAIR_STONE.test(b.name) && !b.name.startsWith('cobbl'))
      underRock=roof.some((natural,i)=>natural && roof[i+1])
      thinRoof=roof[0] && !underRock
    }
    if (y>=60 && !underRock && !thinRoof && !leather && status.dimension==='overworld' && status.on_ground &&
        !status.in_water && !status.in_lava && !status.on_fire && status.health>=12 && status.food>8 && status.food<=16 &&
        !tool('sword') && !tool('axe') && !(status.nearest_hostile?.dist<=10) &&
        animals.some(animal=>kinds.includes(animal.name) && animal.dist<=24)) {
      const woodOptions={rearmingWood:true}
      const table=memory.crafting_table
      const planks=count('crafting_table') || table && dist(here(),table)<=4 ? 2 : 6
      if (await ensureSticks(1,woodOptions) && await ensurePlanks(planks,woodOptions) &&
          await station('crafting_table',woodOptions)) {
        await craft('wooden_sword')
        await reclaim('crafting_table')
      }
      return true
    }
    if (y<60 || underRock) {
      const exit=underRock && !tool('pickaxe') ? await foodClimbTarget([x,y,z]) : undefined
      if (await stair(y+1,{toward:exit,exploreIfBlocked:false,avoidBacktrack:true})) return true
      await explore(undefined,{localExit:true,toward:exit ?? [x,y+1,z],minY:y-1})
    } else if (!await explore(undefined,{toward,seekUnvisited:leather})) {
      await refresh()
      if (await descendLeafPerch({allowShortFall:true})) return true
      if (await leaveNarrowWaterBank()) return true
      if (status.dimension === 'overworld' && status.on_ground && !status.in_water && !status.in_lava) {
        const targetY = here()[1] + 1
        const stepped = await stair(targetY, {exploreIfBlocked: false, openLanding: true})
        if (!stepped && (tool('pickaxe') || thinRoof && dist(here(),[x,y,z])===0)) {
          await refresh()
          if (here()[1] < targetY && status.on_ground && !status.in_water && !status.in_lava) {
            await stair(targetY, {exploreIfBlocked: false})
          }
        }
      }
    }
    return true
  }

  function findFoodDrop({ entities }, animalPos) {
    return entities.find(e => dist(e.pos, animalPos)<5 && (RAW_FOOD.test(itemName(e)) || itemName(e)==='leather'))
  }

  const caneSwimSafe=s=>s.ready && s.alive && s.dimension==='overworld' && s.time_of_day>=0 &&
    s.time_of_day<12000 && !s.thundering && s.health>=14 && s.food>6 && s.oxygen>=16 &&
    !s.in_lava && !s.on_fire && !(s.nearest_hostile?.dist<=12)
  async function crossForCane(target, initial) {
    const safe=s=>caneSwimSafe(s) && s.health>=initial.health && s.dimension===initial.dimension
    if (safe(status)) {
      const bank=await crossingBank(status,target,terrainReads()).catch(error=>{
        if (error.code!=='not_loaded') throw error
      })
      if (bank) {
        const start=await call('status')
        if (safe(start) && dist(start.pos,status.pos)<1) {
          await swimToward(call,bank,.5,start,safe)
          await refresh()
          const overBank=()=>Math.hypot(status.pos[0]-bank[0]-.5,status.pos[2]-bank[2]-.5)<1.6 &&
            !status.in_water && safe(status)
          // The defense posture can retain jump after a control pulse ends. Keep its shield while landing.
          if (overBank() && (status.jumping || !status.on_ground)) {
            const foot=[Math.floor(status.pos[0]),bank[1],Math.floor(status.pos[2])]
            const [floor,body,head]=await Promise.all([-1,0,1].map(dy=>block(add(foot,[0,dy,0]))))
            if (retreatFloor(floor) && retreatSpace(body) && retreatSpace(head)) {
              if (status.jumping) await call('posture',{jump:false,shield:Boolean(status.blocking),sneak:Boolean(status.sneaking)})
              for (let i=0;i<8 && overBank() && !status.on_ground;i++) {
                await delay(100)
                status=await call('status')
              }
            }
          }
          if (overBank() && await verifiedShore(status,block)) {
            log('采甘蔗途中已到达目标侧干岸 '+bank.join(','))
            return true
          }
        }
      }
    }
    await refresh()
    if (status.in_water || !safe(status)) {
      if (status.in_water) waterEscapeActive=true
      throw Object.assign(Error('采甘蔗渡水中止，交回生存避险'),{code:'movement_interrupted'})
    }
    return false
  }
  async function harvestCane(pos) {
    const key=[status.dimension,'sugar_cane',...pos].join(',')
    const initial=status
    if (initial.in_water) return crossForCane(pos,initial)
    if (cropRouteRetry.get(key)>Date.now() || !initial.on_ground ||
        initial.in_lava || initial.on_fire || initial.nearest_hostile?.dist<8) return false
    const read=terrainReads()
    const distance=dist(initial.pos,center(pos))
    if (distance<=6 && await canReachBlockFace(pos,read)) {
      if ((await read(pos)).name!=='sugar_cane') return false
      await call('dig',{pos,collect:true,stop_on:['hurt','death']})
      return true
    }
    const close=distance<=7
    const stand=close ? await harvestApproachStand(pos,read) : pos
    if (stand) {
      let receipt
      try {
        receipt=await walkWithDangerCheck(()=>call('move_to',{pos:stand,range:close ? 0.35 : 3,
          timeout:3000,allow_partial:!close,stop_on:['hurt','death']}),{cane:true})
      } catch (error) {
        if (!error.enteredWater && (!recoverable.has(error.code) || error.code==='movement_interrupted')) throw error
      }
      await refresh()
      if (receipt?.interrupted_by || receipt?.dimension_changed || !status.alive ||
          status.health<initial.health || status.dimension!==initial.dimension)
        throw Object.assign(Error('接近甘蔗时状态变化'),{code:'movement_interrupted'})
      if (status.in_water) return crossForCane(pos,initial)
      if (close ? await canReachBlockFace(pos,terrainReads()) : distance-dist(status.pos,center(pos))>=1)
        return true
      if (!close && caneSwimSafe(status) && await crossForCane(pos,initial)) return true
    }
    cropRouteRetry.set(key,Date.now()+15000)
    return false
  }

  const gravelRetry=new Map()
  async function harvestNaturalGravel() {
    const origin=status
    if (!origin.on_ground || origin.in_water || origin.in_lava || origin.on_fire) return false
    const names=['flint','gravel']
    if (await recoverValuableDrops({names,quick:true})) return true
    const now=Date.now()
    for (const [key,until] of gravelRetry) if (until<=now) gravelRetry.delete(key)
    const read=terrainReads(), start=here()
    const cost=point=>point.dist+3*Math.abs(point.pos[1]-start[1])
    const candidates=(await find(['gravel'],48,48)).sort((a,b)=>cost(a)-cost(b))
    for (const {pos} of candidates) {
      const key=[origin.dimension,...pos].join(',')
      if (gravelRetry.has(key) || Math.abs(pos[1]-start[1])>4+Math.hypot(pos[0]-start[0],pos[2]-start[2])) continue
      const [above,below]=await Promise.all([read(add(pos,[0,1,0])),read(add(pos,[0,-1,0]))])
      if (!retreatFloor(below) || DANGER.test(above.name) || /^(?:gravel|red_sand|sand)$/.test(above.name)) continue
      if (pos[0]===start[0] && pos[2]===start[2]) continue
      try {
        if (await canReachBlockFace(pos,read)) {
          if ((await read(pos)).name!=='gravel') continue
          await call('dig',{pos,collect:false,stop_on:['hurt','death']})
          await refresh()
          if (!status.alive || status.dimension!==origin.dimension || status.health<origin.health || status.in_water)
            throw Object.assign(Error('挖砂砾时状态变化'),{code:'movement_interrupted'})
          if (!count('flint') && !count('gravel')) await recoverValuableDrops({target:pos,names,quick:true})
          return true
        }
        const stand=await harvestApproachStand(pos,read,undefined,{distant:true})
        if (stand) {
          let receipt
          try {
            receipt=await walkWithDangerCheck(()=>call('move_to',{pos:stand,range:.35,timeout:3000,
              allow_partial:true,stop_on:['hurt','death']}),{dryHunt:true})
          } catch (error) {
            if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          }
          await refresh()
          if (receipt?.interrupted_by || receipt?.dimension_changed || !status.alive || status.dimension!==origin.dimension ||
              status.health<origin.health || status.in_water)
            throw Object.assign(Error('接近干岸砂砾时状态变化'),{code:'movement_interrupted'})
          if (await canReachBlockFace(pos,terrainReads()) || dist(origin.pos,stand)-dist(status.pos,stand)>=1) return true
        }
      } catch (error) {
        if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
      }
      gravelRetry.set(key,Date.now()+20000)
    }
    return explore(undefined,{seekUnvisited:true})
  }

  let encounter,
    combatApproach,
    meleeFocus,
    retreatState,
    lastMeal = 0,
    lastSwing = 0
  const rangedFoe = foe => archer(foe.name) || retreatState?.watchDrowned && possibleTridentThrower(foe)
  async function battleChoice(enemy, weak, preferShield = false, stalled = false) {
    const key = String(enemy.id) + (weak ? ':low' : ':ready')
    if (encounter?.key === key) return encounter
    const low = status.health < 12
    const options = weak
      ? ['撤往掩体', low ? '拉开距离后进食' : '保持距离并重新观察']
      : ['持剑接战', '举盾等待反击']
    const current = { key, choice: options[preferShield ? 1 : 0], started: Date.now() }
    encounter = current
    if (chooseTarget) {
      // The reflex and the first evasive step run immediately while the model chooses the continuation.
      Promise.resolve(
        chooseTarget({
          objective: low ? '低血撤离与补给'
            : enemy.name === 'creeper' ? '避开苦力怕爆炸'
            : stalled ? '接敌没有进展，寻找撤离点'
              : weak ? '装备不足，寻找撤离点' : '应对正在接近的怪物',
          position: status.pos,
          health: status.health,
          food: status.food,
          enemy: enemy.name,
          distance: enemy.dist,
          options,
        }),
      )
        .then((i) => {
          if (encounter === current && Number.isInteger(i) && options[i]) current.choice = options[i]
        })
        .catch(() => {})
    }
    return current
  }
  async function shooterHasLine(observe, position, shooters) {
    const reads=new Map()
    const coverBlock=(_,body)=>{
      const key=body.pos.join(',')
      if (!reads.has(key)) reads.set(key,Promise.resolve(observe('get_block',body)).then(block=>{
        const shape=blockCollisionShapes.blocks[block.name]
        return shape===1 || Array.isArray(shape) && shape.every(part=>part===1) ? block : {name:'air'}
      }))
      return reads.get(key)
    }
    const rays=shooters.flatMap(foe=>{
      const dx=foe.pos[0]-position[0], dz=foe.pos[2]-position[2]
      const sideways=.28/Math.max(.28,Math.hypot(dx,dz))
      return [[1.1,.85,0],[1.55,1.45,0],[1.75,1.74,0],
        [1.45,1.5,sideways],[1.45,1.5,-sideways]].map(([eye,aim,offset])=>
        clearSight(coverBlock,add(position,[dz*offset,eye,-dx*offset]),add(foe.pos,[0,aim,0])))
    })
    return (await Promise.all(rays)).some(Boolean)
  }

  async function takeArcherCover(s, foes, { build = false, containMelee = false } = {}) {
    const nearbyShooter = foe => (containMelee ? /^(?:zombie|zombie_villager|husk)$/.test(foe.name) :
      rangedFoe(foe) || foe.name==='witch') && foe.dist<=24
    const ranged = foes.filter(nearbyShooter)
    if (!s.on_ground || s.in_water || !ranged.length) return false
    const origin=s.pos.map(Math.floor)
    const melee = foes.filter(foe=>!nearbyShooter(foe) && foe.dist<=12)
    const meleeClearance = has('shield') ? 4 : 6
    const crossesMelee = (stand, enemies = melee) => {
      const path=stand.map((value,index)=>value-s.pos[index])
      const lengthSquared=path.reduce((sum,value)=>sum+value*value,0)
      return enemies.some(foe=>{
        const projection=path.reduce((sum,value,index)=>sum+value*(foe.pos[index]-s.pos[index]),0)
        const fraction=Math.min(1,Math.max(0,projection/lengthSquared))
        const closest=s.pos.map((value,index)=>value+path[index]*fraction)
        const clearance=foe.name==='creeper' ? 9 : meleeClearance
        return dist(closest,foe.pos)<Math.min(clearance,dist(s.pos,foe.pos)-.25)
      })
    }
    if (build) {
      if (foes.some(foe=>!rangedFoe(foe) && foe.dist<(containMelee?4:5))) return false
      const materials=['dirt','cobblestone','cobbled_deepslate'].filter(name=>count(name)>0)
      if (!materials.length) return false
      const coverHasLine = containMelee ? async (read,pos,foes)=>(await Promise.all(foes.flatMap(foe=>
        [[1.1,.85],[1.55,1.45]].map(([eye,aim])=>clearSight(read,add(pos,[0,eye,0]),add(foe.pos,[0,aim,0])))))).some(Boolean)
        : shooterHasLine
      const primary=ranged[0]
      const [dx,,dz]=primary.pos.map((value,i)=>value-s.pos[i])
      const toward=([x,,z])=>x*dx+z*dz
      let cover
      for (const heading of DELTAS.filter(dir=>toward(dir)>0).sort((a,b)=>toward(b)-toward(a))) {
        const foot=add(origin,heading), head=add(foot,[0,1,0])
        const blocks=await Promise.all([block(add(foot,[0,-1,0])),block(foot),block(head)])
          .catch(error=>{if(error.code==='not_loaded') return null; throw error})
        if (!blocks) continue
        const [floor,feet,upper]=blocks
        const fillFoot=AIR.has(feet.name)
        if ((fillFoot ? !retreatFloor(floor) : !retreatFloor(feet)) || !AIR.has(upper.name)) continue
        const item=materials.find(name=>count(name)>=(fillFoot?2:1))
        if (!item) continue
        const wall = new Set((fillFoot ? [foot,head] : [head]).map(pos=>pos.join(',')))
        if (await coverHasLine((_,{pos})=>wall.has(pos.join(','))?{name:item}:block(pos),s.pos,ranged)) continue
        cover={foot,head,fillFoot,item}
        break
      }
      if (!cover) return false
      const {foot,head,fillFoot,item}=cover
      return defense.duringRetreatMovement(async()=>{
        try {
          if (fillFoot) await call('place',{item,pos:foot,stop_on:['death']})
          await call('place',{item,pos:head,stop_on:['death']})
          if ((await block(head)).name!==item) return false
          const fresh=await call('status')
          if (!fresh.alive) return false
          const shooters=(await call('get_entities',{types:['hostile'],radius:24})).entities.filter(nearbyShooter)
          if (await coverHasLine(call,fresh.pos,shooters)) return false
          sightCache.clear()
          retreatState.rangedCover = {pos:fresh.pos,at:Date.now()}
          log(containMelee ? '矿道撤离受阻，已封住近战怪方向' : '撤离受阻，提高掩体挡住射线')
          return true
        } catch(error) {
          if (!recoverable.has(error.code) && !['interrupted','blocked_by_self'].includes(error.code)) throw error
          return false
        }
      })
    }
    const candidate = []
    for (const step of [2,4]) {
      for (const dir of DELTAS) {
        for (const dy of [0,1,-1]) {
          const pos = add(add(origin, dir.map(v=>v*step)),[0,dy,0])
          if (retreatState.blocked.has(pos.join(','))) continue
          const stand=add(pos,[.5,0,.5])
          if (crossesMelee(stand) ||
              ranged.some(foe=>dist(stand,foe.pos)<Math.min(4,foe.dist-.2))) continue
          candidate.push({pos,stand,step,dir})
        }
      }
    }
    let nearbyCreepers
    const readCoverBlock=terrainReads()
    const standing=async pos=>{
      const [below,feet,head]=await Promise.all([-1,0,1].map(dy=>readCoverBlock(add(pos,[0,dy,0]))))
      return retreatFloor(below) && retreatSpace(feet) && retreatSpace(head)
    }
    for (const {pos,stand,step,dir} of candidate) {
      try {
        if (!await standing(pos)) continue
        const corridor=await Promise.all(Array.from({length:step-1},async (_,index)=>{
          const cell=add(origin,dir.map(value=>value*(index+1)))
          return await standing(cell) || pos[1]!==cell[1] && await standing([cell[0],pos[1],cell[2]])
        }))
        if (!corridor.every(Boolean)) continue
        if (await shooterHasLine(call,stand,ranged)) continue
        nearbyCreepers ??= (await call('get_entities',{types:['hostile'],radius:14})).entities
          .filter(foe=>foe.name==='creeper')
        if (crossesMelee(stand,nearbyCreepers)) continue
        if (s.health<12 && !has('shield')) {
          const sides=await Promise.all(DELTAS.flatMap(dir=>[0,1].map(y=>block(add(add(pos,dir),[0,y,0])))))
            .catch(error=>{if(error.code==='not_loaded') return null; throw error})
          if (!sides || sides.some(({name,properties})=>
            /^(?:water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/.test(name) ||
            String(properties?.waterlogged)==='true')) continue
        }
        await defense.duringRetreatMovement(async()=>{
          if (s.blocking) await call('posture',{shield:false,jump:false,sneak:false})
          await call('move_to',{pos,range:0.5,timeout:900+150*step,allow_partial:false,stop_on:['hurt','death']})
        })
        const fresh=await call('status')
        if (!fresh.alive) return true
        if (fresh.dimension!==s.dimension) return true
        const moved=dist(fresh.pos,s.pos)>.8
        if (!moved) {
          retreatState.blocked.set(pos.join(','),Date.now()+6000)
          continue
        }
        if (fresh.on_ground && !fresh.in_water && dist(fresh.pos,stand)<1.1) {
          const threats=await activeFoes((await call('get_entities',{types:['hostile'],radius:24})).entities)
          if (!threats.some(foe=>!nearbyShooter(foe) && foe.dist<(foe.name==='creeper' ? 9 : meleeClearance)) &&
              !await shooterHasLine(call,fresh.pos,threats.filter(nearbyShooter))) {
            retreatState.blocked.set(origin.join(','),Date.now()+6000)
            retreatState.rangedCover = {pos:fresh.pos,at:Date.now()}
            log(ranged.some(foe=>foe.name==='witch') ? '已绕到能遮挡女巫视线的地形后方' : '已绕到能挡箭的地形后方')
            return true
          }
        }
        retreatState.blocked.set(pos.join(','),Date.now()+6000)
        return true
      } catch(error) {
        if (!recoverable.has(error.code) && error.code!=='interrupted') throw error
        retreatState.blocked.set(pos.join(','),Date.now()+6000)
        if (error.code==='interrupted') return true
      }
    }
    return false
  }
  async function retreat(enemy, position, foes, {sprintOnly=false}={}) {
    const s = await call('status')
    if (s.alive===false || !Array.isArray(s.pos)) return true
    const origin = s.pos.map(Math.floor)
    const nether = s.dimension === 'the_nether'
    const guardedTerrain = foes.length>1 || retreatState.groupPursuit && !retreatState.phantomEscape || origin[1]<56
    let read = terrainReads()
    const safeLanding = async goal => {
      try {
        const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>read(add(goal,[0,y,0]))))
        if (!retreatFloor(floor) || !retreatSpace(feet) || !retreatSpace(head)) return false
        if (!guardedTerrain || s.in_water) return true
        const edges=await Promise.all(DELTAS.map(async dir=>{
          const side=add(goal,dir)
          const [body,support]=await Promise.all([read(side),read(add(side,[0,-1,0]))])
          if (body.name==='lava' || support.name==='lava') return false
          if (!retreatSpace(body) || retreatFloor(support)) return true
          return retreatFloor(await read(add(side,[0,-2,0])))
        }))
        return edges.every(Boolean)
      } catch (error) {
        if (error.code !== 'not_loaded') throw error
        return false
      }
    }
    const clearRun = async (start, dir, limit) => {
      let clear = 0
      for (let step = 1; step <= limit; step += 4) {
        const cells = Array.from({ length: Math.min(4, limit - step + 1) }, (_, i) =>
          add(start, dir.map(value => value * (step + i))))
        const checked = await Promise.all(cells.map(safeLanding))
        const blocked = checked.indexOf(false)
        if (blocked >= 0) return clear + blocked
        clear += checked.length
      }
      return clear
    }
    const groundSprint = (body,{allowRecentHit=false,lowerShield=false}={}) => defense.duringRetreatMovement(async () => {
      const fresh = await call('status')
      if (!fresh.alive || !fresh.on_ground || fresh.in_water || fresh.in_lava ||
          fresh.dimension!==s.dimension || fresh.health<s.health && !allowRecentHit ||
          dist(fresh.pos,s.pos)>.4 || allowRecentHit && dist(fresh.pos.map(Math.floor),origin)>0) return null
      if (lowerShield && fresh.blocking) await call('posture',{shield:false,jump:false,sneak:false})
      return call('control',body)
    })
    const repeatsRoute = target => {
      const dx = target[0] - origin[0], dz = target[2] - origin[2]
      const length = Math.hypot(dx,dz)
      if (!length) return false
      return retreatState.path.some((pos,index) => {
        const x = pos[0] - origin[0], z = pos[2] - origin[2]
        const forward = (x*dx + z*dz) / length
        const across = Math.abs(x*dz - z*dx) / length
        const reversesLastLeg = index === retreatState.path.length - 2
        return forward > (reversesLastLeg ? .6 : 2) && (reversesLastLeg || forward <= length+1) &&
          across < 2 && Math.abs(pos[1]-target[1]) <= 2
      })
    }
    const distanceFromGroup = dir => {
      const end=add(origin,dir.map(v=>v*3))
      return Math.min(...foes.map(foe=>dist(end,foe.pos)))
    }
    const dirs = [...DELTAS].sort((a,b)=>distanceFromGroup(b)-distanceFromGroup(a))
    const closesOnAnotherFoe = (from, to) => {
      const dx=to[0]-from[0], dz=to[2]-from[2]
      const squared=dx*dx+dz*dz
      if (!squared) return false
      return foes.some(foe=>{
        if (foe.id===enemy.id) return false
        const along=Math.max(0,Math.min(1,((foe.pos[0]-from[0])*dx+(foe.pos[2]-from[2])*dz)/squared))
        const closest=from.map((value,index)=>value+(to[index]-value)*along)
        return dist(closest,foe.pos)<Math.min(6,dist(from,foe.pos)-.2)
      })
    }
    const rangedDodge = rangedFoe(enemy) && enemy.dist<=(enemy.name==='drowned'?16:14) && s.health<=12 && !has('shield') &&
      !foes.some(foe=>!rangedFoe(foe) && foe.dist<=6)
    const spiderPursuit = enemy.dist<5 && (enemy.name==='spider' || enemy.name==='cave_spider') &&
      !foes.some(foe=>foe.id!==enemy.id && foe.dist<=6)
    const closeMeleePursuit = spiderPursuit || !has('shield') && enemy.dist<=3 &&
      /^(?:zombie|zombie_villager|husk|enderman)$/.test(enemy.name)
    const groupEscape = retreatState.groupPursuit && s.dimension==='overworld' && s.pos[1]>=56 &&
      enemy.dist<=8 && foes.some(rangedFoe)
    if (!nether && (enemy.dist<5 || rangedDodge || groupEscape) && s.on_ground && !s.in_water && s.food > 6) {
      const awayX=s.pos[0]-position[0], awayZ=s.pos[2]-position[2]
      const dodgeScore=dir=>distanceFromGroup(dir)+(rangedDodge ?
        4*Math.abs(awayX*dir[2]-awayZ*dir[0])/Math.max(.1,Math.hypot(awayX,awayZ)*Math.hypot(dir[0],dir[2])) : 0)
      const headings = [...dirs,[1,0,1],[1,0,-1],[-1,0,1],[-1,0,-1]]
        .sort((a,b)=>dodgeScore(b)-dodgeScore(a))
      for (const dir of headings) {
        const start = rangedDodge ? s.pos : origin
        if (dist(add(start,dir),position) <= dist(start,position)) continue
        if (dir[0]&&dir[2]) {
          const corners = await Promise.all([[dir[0],0,0],[0,0,dir[2]]].flatMap(side=>
            [block(add(origin,side)),block(add(origin,add(side,[0,1,0])))]))
            .catch(error=>{if(error.code==='not_loaded') return null; throw error})
          if (!corners?.every(retreatSpace)) continue
        }
        const straight = !dir[0] || !dir[2]
        const clearDistance = await clearRun(origin,dir,straight ? 10 : 6)
        const end=add(origin,dir.map(v=>v*clearDistance))
        if (clearDistance<(groupEscape ? 5 : 3) || repeatsRoute(end) ||
            closesOnAnotherFoe(s.pos,add(end,[.5,0,.5])) ||
            rangedDodge && foes.some(foe=>dist(end,foe.pos)<Math.min(6,foe.dist))) continue
        const direction = Math.atan2(-dir[0],-dir[2])
        let jump=false
        if (spiderPursuit && straight && clearDistance>=5) {
          const overhead=Array.from({length:clearDistance+1},(_,i)=>add(origin,[i*dir[0],2,i*dir[2]]))
          const clearance=await Promise.all(overhead.map(block)).catch(error=>{
            if (error.code==='not_loaded') return []
            throw error
          })
          jump=clearance.length===overhead.length && clearance.every(retreatSpace)
        }
        const duration = Math.min(straight ? 1550 : 1000, (jump ? 115 : 165) * clearDistance)
        const motion=await groundSprint({forward:true,sprint:true,...(jump ? {jump:true} : {}),
          yaw:direction,pitch:0,ms:duration,stop_on:['death']},{
          lowerShield:groupEscape,
          allowRecentHit:rangedDodge || closeMeleePursuit || retreatState.phantomEscape})
        if (!motion || dist(s.pos,motion.pos) > 1.4) return true
      }
      if (sprintOnly) return false
      for (const dir of dirs) {
        const step=add(origin,dir)
        const landing=add(step,[0,1,0])
        if (dist(step,position) <= dist(origin,position) ||
            retreatState.blocked.has(landing.join(',')) || repeatsRoute(add(origin,dir.map(v=>v*3))) ||
            closesOnAnotherFoe(s.pos,add(landing,[.5,0,.5]))) continue
        const cells = await Promise.all([
          block(step),block(add(step,[0,1,0])),block(add(step,[0,2,0])),block(add(origin,[0,2,0])),
        ]).catch(error=>{if(error.code==='not_loaded') return null; throw error})
        if (!cells) continue
        const [floor,feet,head,clearance]=cells
        if (!retreatFloor(floor) || ![feet,head,clearance].every(retreatSpace)) continue
        // Sprint-jumping can carry through the raised step into the next two columns.
        const runout=await Promise.all([2,3].map(async distance=>{
          const column=add(origin,dir.map(value=>value*distance))
          const [lower,support,upper,headroom]=await Promise.all([-1,0,1,2].map(y=>block(add(column,[0,y,0]))))
          const footing=retreatSpace(support)?lower:support
          return retreatFloor(footing) && !STAIR_HAZARD.test(footing.name) && [upper,headroom].every(retreatSpace)
        })).catch(error=>{if(error.code==='not_loaded') return null; throw error})
        if (!runout?.every(Boolean)) continue
        const yaw=Math.atan2(-dir[0],-dir[2])
        const motion=await groundSprint({forward:true,jump:true,sprint:true,yaw,pitch:0,ms:400,stop_on:['death']})
        if (!motion) return true
        const forward=(motion.pos[0]-s.pos[0])*dir[0]+(motion.pos[2]-s.pos[2])*dir[2]
        if (forward<.35) retreatState.blocked.set(landing.join(','),Date.now()+5000)
        return true
      }
    }
    if (sprintOnly) return false
    const nearMelee = enemy.dist>=5 && enemy.dist<=8 &&
      /^(?:zombie|zombie_villager|husk|spider|cave_spider|enderman)$/.test(enemy.name)
    const canUseShortStep = !nether && s.on_ground && !s.in_water && s.food>6
    let narrowWaterEdge = false
    if (canUseShortStep && nearMelee) {
      const supports=await Promise.all(DELTAS.map(dir=>block(add(add(origin,dir),[0,-1,0]))))
        .catch(error=>{if(error.code==='not_loaded') return []; throw error})
      narrowWaterEdge=supports.some(cell=>cell.name==='water') &&
        supports.filter(cell=>!retreatFloor(cell)).length>=2
    }
    if (canUseShortStep && (enemy.dist<5 || rangedDodge || narrowWaterEdge)) {
      for (const dir of dirs) {
        if (dist(add(origin,dir),position) <= dist(origin,position) ||
            repeatsRoute(add(origin,dir.map(v=>v*3)))) continue
        for (const dy of nearMelee ? [0,-1,1] : [0,-1]) {
          const p=add(add(origin,dir),[0,dy,0])
          const target=center(p)
          const key=p.join(',')
          if (retreatState.blocked.has(key) || closesOnAnotherFoe(s.pos,target)) continue
          const cells=await Promise.all([block(add(p,[0,-1,0])),block(p),block(add(p,[0,1,0]))])
            .catch(error=>{if(error.code==='not_loaded') return null; throw error})
          if (!cells) continue
          const [floor,feet,head]=cells
          if (!retreatFloor(floor) || !retreatSpace(feet) || !retreatSpace(head) ||
              guardedTerrain && !await safeLanding(p)) continue
          if (dy===-1 && !retreatSpace(await block(add(p,[0,2,0])))) continue
          if (dy===1) {
            if (!retreatSpace(await block(add(origin,[0,2,0])))) continue
            try {
              const motion=await retreatMotion('move_to',{pos:p,range:0,timeout:1150,allow_partial:false,
                stop_on:['hurt','death']})
              if (motion.interrupted_by || motion.dimension_changed || motion.pos && dist(motion.pos,target)<.7) return true
            } catch (error) {
              if (error.code==='interrupted' || error.code==='movement_interrupted') return true
              if (!recoverable.has(error.code)) throw error
            }
            retreatState.blocked.set(key,Date.now()+5000)
            return true
          }
          let ms=260
          if ((closeMeleePursuit || dy===-1 && s.health<=12 && !archer(enemy.name)) && !STAIR_HAZARD.test(floor.name) &&
              !foes.some(foe=>dist(add(p,[.5,0,.5]),foe.pos)<Math.min(6,foe.dist)) &&
              retreatSpace(await block(add(p,[0,2,0])))) {
            let previous=p, steps=1
            for (;steps<4;steps++) {
              const next=add(previous,dir)
              const cells=await Promise.all([-2,-1,0,1,2].map(y=>block(add(next,[0,y,0])))).catch(error=>{
                if (error.code==='not_loaded') return null
                throw error
              })
              if (!cells) break
              const [below,floor,feet,head,above]=cells
              if (![feet,head,above].every(retreatSpace)) break
              const lower=retreatSpace(floor)
              const support=lower?below:floor
              const landing=lower?add(next,[0,-1,0]):next
              if (!retreatFloor(support) || STAIR_HAZARD.test(support.name) ||
                  foes.some(foe=>dist(add(landing,[.5,0,.5]),foe.pos)<Math.min(6,foe.dist))) break
              previous=landing
            }
            if (steps>=3) ms=145*steps
          }
          const yaw=Math.atan2(s.pos[0]-target[0],s.pos[2]-target[2])
          const safeRunout=ms>260 || await safeLanding(add(p,dir))
          const approachDistance=Math.hypot(s.pos[0]-target[0],s.pos[2]-target[2])
          if (!safeRunout) ms=Math.min(ms,Math.max(100,Math.round(approachDistance*220)))
          const motion=await groundSprint({forward:true,sprint:safeRunout,yaw,pitch:0,ms,stop_on:['death']})
          if (!motion || motion.interrupted_by || motion.dimension_changed) return true
          const forward=(motion.pos[0]-s.pos[0])*dir[0]+(motion.pos[2]-s.pos[2])*dir[2]
          if (forward>Math.min(.45,approachDistance*.6)) return true
          retreatState.blocked.set(key,Date.now()+5000)
        }
      }
    }
    const shortCreeperExit = async (afterDetour = false) => {
      const blast=foes.filter(foe=>foe.name==='creeper' && dist(s.pos,foe.pos)<=6)
      if (nether || (!afterDetour && (!blast.length || !s.on_ground || s.in_water || s.in_lava))) return false
      const fresh=await call('status')
      if (!fresh.alive || !fresh.on_ground || fresh.dimension!==s.dimension ||
          fresh.in_water || fresh.in_lava || fresh.on_fire || (!afterDetour && dist(s.pos,fresh.pos)>.35)) return true
      const from=fresh.pos.map(Math.floor)
      const nearby=await activeFoes((await call('get_entities',{types:['hostile'],radius:12})).entities)
      const creepers=nearby.filter(foe=>foe.name==='creeper' && dist(fresh.pos,foe.pos)<=6)
      if (!creepers.length) return false
      const separation=pos=>Math.min(...creepers.map(foe=>dist(pos,foe.pos)))
      const exits=[...dirs,[1,0,1],[1,0,-1],[-1,0,1],[-1,0,-1]].flatMap(direction=>
        [0,-1].map(y=>({direction,pos:add(from,[direction[0],y,direction[2]])})))
        .filter(({pos})=>!retreatState.blocked.has(pos.join(',')) &&
          separation(center(pos))>=separation(fresh.pos)+.4 &&
          nearby.every(foe=>dist(center(pos),foe.pos)>=Math.min(6,dist(fresh.pos,foe.pos)-.1)))
        .sort((left,right)=>separation(center(right.pos))-separation(center(left.pos)))
      for (const {pos,direction} of exits) {
        if (!await safeLanding(pos)) continue
        const [x,,z]=direction
        if (x && z && !(await Promise.all([add(from,[x,0,0]),add(from,[0,0,z])].map(safeLanding))).every(Boolean))
          continue
        if (pos[1]<from[1] && !retreatSpace(await block(add(pos,[0,2,0])))) continue
        const dx=pos[0]+.5-fresh.pos[0], dz=pos[2]+.5-fresh.pos[2]
        const yaw=Math.atan2(-dx,-dz)
        const ms=Math.min(260,Math.max(145,Math.round(Math.hypot(dx,dz)*175)))
        const moved=await retreatMotion('control',{forward:true,sprint:true,yaw,pitch:0,ms,stop_on:['death']})
        if (moved.interrupted_by || moved.dimension_changed) return true
        if (separation(moved.pos)>separation(fresh.pos)+.25) {
          if (afterDetour) log('从折返处短步拉开与苦力怕的距离')
          return true
        }
        retreatState.blocked.set(pos.join(','),Date.now()+5000)
        return false
      }
      return false
    }
    const useful = goal => dist(goal, position) >= enemy.dist + 2 && !repeatsRoute(goal) &&
      !foes.some(foe => dist(goal, foe.pos) < Math.min(6, foe.dist)) && !retreatState.blocked.has(goal.join(','))
    const walkSegment = async (goal, steps, checkedBacktrack = false) => {
      let receipt
      let interrupted=false
      try {
        const fragile=s.health<=12 || !has('shield') &&
          Object.values(inventory.armor || {}).filter(item=>item?.name).length<2
        const watchCreepers=!nether && (guardedTerrain ||
          foes.some(foe=>foe.name==='creeper' && dist(s.pos,foe.pos)<=9))
        const watchMelee=!nether && !s.in_water && fragile &&
          foes.some(foe=>recoveryMelee.includes(foe.name) && dist(s.pos,foe.pos)<=8)
        const guard=watchCreepers || watchMelee
        const walk=()=>s.in_water ? retreatMove(goal,0) : retreatMotion('move_to',{
          pos: goal, range: 0, timeout: Math.min(2500, 900 + steps * 135),
          ...(nether || checkedBacktrack || guard ? {allow_partial:false} : {}),
          ...(nether || checkedBacktrack || guard || fragile ? {stop_on:['hurt','death']} : {}),
        })
        receipt=await (guard ? guardEscapeDetour(walk,s.pos,{watchCreepers,watchMelee}) : walk())
      } catch (error) {
        if (error.code==='creeper_detour') {
          retreatState.blocked.set(goal.join(','),Date.now()+8000)
          log(error.message)
          read=terrainReads()
          await shortCreeperExit(true)
          return true
        }
        if (error.code==='melee_detour') {
          retreatState.blocked.set(goal.join(','),Date.now()+8000)
          log(error.message)
          return true
        }
        if (error.code==='interrupted' || error.code==='movement_interrupted') interrupted=true
        else if (!recoverable.has(error.code)) throw error
      }
      const updated = await call('status')
      if (!updated.ready || !updated.alive || updated.dimension!==s.dimension ||
          updated.last_death?.t!==s.last_death?.t || receipt?.dimension_changed) return true
      if (updated.health<s.health || receipt?.interrupted_by==='hurt') {
        retreatState.blocked.set(goal.join(','),Date.now()+8000)
        return true
      }
      if (interrupted || receipt?.interrupted_by) return true
      const target = add(goal, [0.5,0,0.5])
      const progress = steps===1 ? .55 : 1.4
      if (dist(s.pos, updated.pos) > progress && dist(s.pos, target) - dist(updated.pos, target) > progress) return true
      retreatState.blocked.set(goal.join(','), Date.now() + 5000)
      return false
    }
    // The player can still be grounded with their center over the edge of a supporting block.
    if (!nether && s.on_ground && !s.in_water && !s.in_lava && !retreatFloor(await block(add(origin,[0,-1,0])))) {
      const threatDistance=point=>enemy.dist<8 ? dist(point,position) :
        Math.hypot(point[0]-position[0],point[2]-position[2])
      const corner = [0,2].map(axis=>s.pos[axis]-origin[axis]).map(value=>value<.29?-1:value>.71?1:0)
      const exits = corner.every(Boolean) ? [...dirs,[corner[0],0,corner[1]]] : dirs
      for (const dir of exits) for (const dy of [0,-1]) {
        const step=add(add(origin,dir),[0,dy,0])
        const stand=add(step,[.5,0,.5])
        if (retreatState.blocked.has(step.join(',')) || closesOnAnotherFoe(s.pos,stand) ||
            threatDistance(stand)<threatDistance(s.pos)+.25 || !await safeLanding(step)) continue
        if (dir[0] && dir[2]) {
          const clearance=await Promise.all([[dir[0],0,0],[0,0,dir[2]]].flatMap(side=>
            [0,1].map(y=>block(add(add(origin,side),[0,y,0])))))
            .catch(error=>{if (error.code==='not_loaded') return []; throw error})
          if (clearance.length!==4 || !clearance.every(retreatSpace)) continue
        }
        if (await walkSegment(step,1,true)) return true
        const yaw=Math.atan2(s.pos[0]-stand[0],s.pos[2]-stand[2])
        const motion=await groundSprint({forward:true,yaw,pitch:0,ms:220,stop_on:['hurt','death']})
        if (!motion || motion.interrupted_by || dist(s.pos,stand)-dist(motion.pos,stand)>.35) return true
      }
    }
    const sprintSegment = async (dir, steps) => {
      if (nether || steps < 7 || s.food <= 6) return false
      const across = dir[0] ? 2 : 0
      if (Math.abs(s.pos[across]-origin[across]-0.5)>0.22) return false
      const axis = dir[0] ? 0 : 2
      const distance = steps-1
      if (foes.some(foe => {
        const ahead = Math.max(0,Math.min(distance,(foe.pos[axis]-s.pos[axis])*dir[axis]))
        return dist(foe.pos,add(s.pos,dir.map(value=>value*ahead))) < Math.min(6,foe.dist-0.1)
      })) return false
      if (s.blocking) {
        const shooters=foes.filter(foe=>rangedFoe(foe) || foe.name==='witch')
        if (shooters.length) {
          const route=[0,Math.floor(distance/2),distance].map(n=>add(s.pos,dir.map(axis=>axis*n)))
          if ((await Promise.all(route.map(point=>shooterHasLine(call,point,shooters)))).some(Boolean))
            return false
        }
      }
      try {
        const yaw=Math.atan2(-dir[0],-dir[2])
        const result=await groundSprint({forward:true,sprint:true,yaw,pitch:0,
          ms:Math.min(1650,Math.floor(distance*160)),stop_on:['hurt','death']},{lowerShield:s.blocking})
        return !result || Boolean(result.interrupted_by || (result.pos[axis]-s.pos[axis])*dir[axis]>1.4)
      } catch (error) {
        if (error.code === 'interrupted' || error.code === 'movement_interrupted') return true
        if (!recoverable.has(error.code)) throw error
        return false
      }
    }
    let misses = 0
    if (s.on_ground && !s.in_water) {
      for (const dir of dirs) {
        let clear = await clearRun(origin, dir, 12)
        let goal = add(origin, dir.map(value => value * clear))
        if (clear > 0 && clear <= 3) {
          // Reach a turn while the mob is still behind the bot.
          for (const side of dirs.filter(value => dir[0] * value[0] + dir[2] * value[2] === 0)) {
            const lateral = await clearRun(goal, side, 12 - clear)
            if (lateral < 3) continue
            const beyondTurn = add(goal, side.map(value => value * lateral))
            if (!useful(beyondTurn)) continue
            if (guardedTerrain && !useful(goal)) continue
            if (await walkSegment(guardedTerrain?goal:beyondTurn, guardedTerrain?clear:clear+lateral)) return true
            if (++misses >= 2) return shortCreeperExit()
          }
        }
        if (clear < 3) {
          const edge = add(goal, dir)
          for (const rise of guardedTerrain ? [1,-1] : [-1,1]) {
            const landing = add(edge, [0,rise,0])
            if (!await safeLanding(landing)) continue
            const clearance = rise < 0 ? add(edge, [0,1,0]) : add(goal, [0,2,0])
            if (!retreatSpace(await block(clearance))) continue
            const beyond = await clearRun(landing, dir, 11 - clear)
            const across = add(landing, dir.map(value => value * beyond))
            if (clear + 1 + beyond < 3 || !useful(across)) continue
            clear += 1 + beyond
            goal = across
            break
          }
        }
        if (clear < 3 || !useful(goal)) continue
        if (goal[1]===origin[1] && await sprintSegment(dir,clear)) return true
        if (await walkSegment(goal, clear)) return true
        if (++misses >= 2) return shortCreeperExit()
      }
    }
    if (nether) {
      if (!s.on_ground) return false
      for (const dir of dirs) {
        const edge=add(origin,dir)
        for (const rise of [0,1,-1]) {
          const step=add(edge,[0,rise,0])
          if (dist(step,position)<enemy.dist+.25 || retreatState.blocked.has(step.join(',')) ||
              !await safeLanding(step)) continue
          const clearance=rise>0 ? add(origin,[0,2,0]) : add(edge,[0,1,0])
          if (rise && !retreatSpace(await block(clearance))) continue
          return walkSegment(step,1)
        }
      }
      return false
    }
    // A short detour can reach a nearby safe block across a bend or a step.
    for (const dir of guardedTerrain && !s.in_water ? [] : dirs) {
      for (const steps of s.in_water ? [20, 14, 8, 5, 3] : [8, 5, 3]) {
        const goal = add(origin, dir.map(value => value * steps))
        if (!useful(goal) || !await safeLanding(goal)) continue
        if (await walkSegment(goal, steps)) return true
        if (++misses >= 2) return shortCreeperExit()
      }
    }
    if (s.on_ground && !s.in_water && !s.in_lava && enemy.name==='creeper') {
      for (const goal of retreatState.path.slice(0,-1).reverse()) {
        const steps=dist(origin,goal), stand=add(goal,[.5,0,.5])
        if (steps<2 || steps>8 || retreatState.blocked.has(goal.join(',')) ||
            dist(stand,position)<enemy.dist+1 ||
            foes.some(foe=>dist(stand,foe.pos)<Math.min(6,foe.dist)) || !await safeLanding(goal)) continue
        if (await walkSegment(goal,steps,true)) {
          retreatState.blocked.set(origin.join(','),Date.now()+5000)
          return true
        }
        break
      }
    }
    if (!guardedTerrain && s.on_ground && !s.in_water && !s.in_lava && s.food>6 && enemy.dist<=8 && !rangedFoe(enemy) &&
        !foes.some(foe=>foe.name==='creeper' && foe.dist<=9) &&
        [0,2].every(axis=>Math.abs(s.pos[axis]-origin[axis]-.5)<.2) &&
        retreatFloor(await block(add(origin,[0,-1,0])))) {
      for (const dir of [[1,0,1],[1,0,-1],[-1,0,1],[-1,0,-1]]) {
        const goal=add(origin,dir), target=center(goal)
        if (retreatState.blocked.has(goal.join(',')) || repeatsRoute(goal) ||
            dist(target,position)<dist(s.pos,position)+.5 || closesOnAnotherFoe(s.pos,target) ||
            !await safeLanding(goal)) continue
        const corners=[add(origin,[dir[0],0,0]),add(origin,[0,0,dir[2]])]
        const noDryCorner=await Promise.all(corners.map(async pos=>{
          const floor=await block(add(pos,[0,-1,0]))
          return AIR.has(floor.name) || floor.name==='water'
        }))
        if (!noDryCorner.every(Boolean)) continue
        const clearance=await Promise.all([
          add(origin,[0,2,0]),add(goal,[0,2,0]),
          ...corners.flatMap(pos=>[0,1,2].map(y=>add(pos,[0,y,0]))),
        ].map(block))
        if (!clearance.every(retreatSpace)) continue
        if (await walkSegment(goal,1,true)) return true
        const yaw=Math.atan2(-dir[0],-dir[2])
        const motion=await groundSprint({forward:true,jump:true,yaw,pitch:0,ms:360,stop_on:['hurt','death']})
        if (!motion || motion.interrupted_by || dist(s.pos,target)-dist(motion.pos,target)>.35) return true
      }
    }
    return shortCreeperExit()
  }

  async function holdAgainstCreepers(s,foes) {
    const plan=planBlastGuard(s,foes)
    if (!plan) { blastGuard=undefined; return false }
    const now=Date.now()
    const key=foes.filter(foe=>foe.name==='creeper').map(foe=>foe.id).sort().join(',')
    if (blastGuard?.key===key && now<blastGuard.disabledUntil) return false
    if (blastGuard?.disabledUntil) blastGuard=undefined
    if (blastGuard?.key===key && (s.health<blastGuard.health || now-blastGuard.started>7000)) {
      blastGuard.disabledUntil=now+10000
      return false
    }
    if (!await defense.holdFacing(plan.pos)) return false
    if (blastGuard?.key!==key) {
      blastGuard={key,health:s.health,started:now,disabledUntil:0}
      log(plan.mixed?'苦力怕和怪群在正前方，举盾等待爆炸':'原地举盾防苦力怕')
    }
    return true
  }

  async function sealRetreatBurrow(burrow) {
    const item = ['dirt','cobblestone','cobbled_deepslate','stone'].find(name=>count(name))
    if (!item) return false
    await retreatMotion('place',{item,pos:burrow.cap,stop_on:['hurt','death']})
    if ((await block(burrow.cap)).name!==item) return false
    burrow.sealedAt = Date.now()
    recordRefuge(burrow,burrow.landing)
    log('已挖入地下并封住入口')
    return true
  }

  function recordRefuge(burrow,room) {
    const previous=memory.combatRefuge
    burrow.previousRoom=previous && dist(previous.room,room)>0 ? previous.room : previous?.previousRoom
    memory.combatRefuge={dimension:retreatState.dimension,death:retreatState.death ?? memory.death,
      room,previousRoom:burrow.previousRoom,surfaceY:burrow.surfaceY,sealedAt:burrow.sealedAt,
      holdUntilDawn:burrow.holdUntilDawn,sideEntrance:burrow.sideEntrance}
    save()
  }

  function forgetRefuge() {
    if (retreatState) delete retreatState.burrow
    if (!memory.combatRefuge) return
    delete memory.combatRefuge
    save()
  }

  function canDigRefuge(b) {
    return b.diggable && (/^(?:dirt|grass_block|rooted_dirt|podzol|coarse_dirt|mycelium)$/.test(b.name) ||
      tool('pickaxe') && /^(?:stone|andesite|diorite|granite|tuff)$/.test(b.name))
  }

  async function tunnelFromRefuge(s, foes, origin, burrow,
    {stayCovered=false,escapeExposed=false,firstRoom=false,coveredApproach=false}={}) {
    const seal = stayCovered && ['cobblestone','cobbled_deepslate','dirt'].find(name=>count(name)>=2)
    if (stayCovered && !seal) return false
    const separation = pos => Math.min(...foes.map(foe=>dist(add(pos,[.5,0,.5]),foe.pos)))
    const ends=DELTAS.map(dir=>add(origin,dir)).sort((a,b)=>separation(b)-separation(a))
    const landings=escapeExposed ? [...ends,...ends.map(pos=>add(pos,[0,-1,0]))] : ends
    for (const next of landings) {
      if (stayCovered && !escapeExposed && burrow.previousRoom && dist(next,burrow.previousRoom)===0) continue
      if (!foes.length && recentlyLeftStand(next)) continue
      if (separation(next)<separation(origin)+(firstRoom?-.35:.4)) continue
      const lower=next[1]<origin[1]
      const ceiling=add(next,[0,2,0])
      const cells=lower?[ceiling,add(next,[0,1,0]),next]:[add(next,[0,1,0]),next]
      const [floor,roof,...wall]=await Promise.all([block(add(next,[0,-1,0])),block(ceiling),...cells.map(block)])
      if (!retreatFloor(floor) || !retreatFloor(roof) || STAIR_HAZARD.test(roof.name) ||
          !wall.every(b=>AIR.has(b.name)||canDigRefuge(b) ||
            stayCovered && b.diggable && b.name==='deepslate' && tool('pickaxe')) ||
          await unsafePassage(cells,true)) continue
      if (stayCovered) {
        const sides=DELTAS.map(dir=>add(next,dir)).filter(pos=>pos[0]!==origin[0] || pos[2]!==origin[2])
        const enclosure=await Promise.all(sides.flatMap(pos=>[block(pos),block(add(pos,[0,1,0]))]))
        if (!enclosure.every(wall=>retreatFloor(wall) && blocksByName[wall.name]?.filterLight===15)) continue
        const clear = (_, {pos}) => cells.some(cell=>cell.every((value,i)=>value===pos[i])) ? {name:'air'} : block(pos)
        const raysFrom = (from,reader) => Promise.all(foes.flatMap(foe=>
          [[1.1,.85],[1.55,1.45]].map(([eye,aim])=>clearSight(reader,add(from,[0,eye,0]),add(foe.pos,[0,aim,0])))))
        const roomView=firstRoom ? (name,{pos})=>
          pos[0]===origin[0] && pos[2]===origin[2] && pos[1]>=origin[1] && pos[1]<=origin[1]+1
            ? {name:seal} : clear(name,{pos}) : clear
        if ((await raysFrom(add(next,[.5,0,.5]),roomView)).some(Boolean)) continue
        const opened=await raysFrom(s.pos,clear)
        if (opened.some(Boolean)) {
          if (!escapeExposed && !firstRoom) continue
          const prior=await raysFrom(s.pos,call)
          if (opened.some((visible,index)=>visible && !prior[index])) continue
        }
      }
      try {
        return await defense.duringRetreatMovement(async()=>{
          const safeToFinish=async(meleeGap)=>{
            const [fresh,{entities}]=await Promise.all([call('status'),call('get_entities',{types:['hostile'],radius:13})])
            if (!fresh.alive || !fresh.on_ground || fresh.dimension!==s.dimension || fresh.health<s.health ||
                dist(fresh.pos,s.pos)>=.65) return false
            const threats=await activeFoes(entities)
            if (threats.some(foe=>dist(fresh.pos,foe.pos)<(foe.name==='creeper'?9:
              rangedFoe(foe) && !coveredApproach?8:meleeGap))) return false
            return !coveredApproach || !await shooterHasLine(call,fresh.pos,threats.filter(rangedFoe))
          }
          let remaining=wall.filter(b=>!AIR.has(b.name)).length
          for (let i=0;i<cells.length;i++) {
            if (AIR.has(wall[i].name)) continue
            if (firstRoom && !await safeToFinish(3.3+remaining*1.15)) return false
            const pick=firstRoom ? tool('pickaxe') : undefined
            const mined=await call('dig',{pos:cells[i],collect:false,...(pick?{tool:pick}:{}),timeout:2600,stop_on:['hurt','death']})
            if (mined.interrupted_by || !AIR.has((await block(cells[i])).name)) return false
            remaining--
          }
          if (firstRoom && !await safeToFinish(3.3)) return false
          await call('move_to',{pos:next,range:0,timeout:1200,allow_partial:false,stop_on:['hurt','death']})
          const receipt=await call('status')
          if (!receipt.alive || receipt.dimension!==s.dimension || firstRoom && !receipt.on_ground ||
              dist(receipt.pos,add(next,[.5,0,.5]))>.65) return false
          if (stayCovered) {
            const barrier=lower?ceiling:add(origin,[0,1,0])
            for (const pos of firstRoom?[origin,barrier]:[barrier,origin]) {
              await call('place',{item:seal,pos,stop_on:['hurt','death']})
              if ((await block(pos)).name!==seal) return false
            }
            sightCache.clear()
          }
          if (firstRoom) {
            retreatState.burrow={surfaceY:origin[1]+1,sealedAt:Date.now(),sideEntrance:origin}
            recordRefuge(retreatState.burrow,next)
            log('撤离无法拉开，已挖入侧壁并封住入口')
            return true
          }
          if (foes.length && !burrow.tunneled) log('对手还在入口附近，改从地下向外绕行')
          burrow.tunneled=true
          if (burrow===retreatState?.burrow) recordRefuge(burrow,next)
          return true
        })
      } catch(error) {
        if (error.code==='interrupted' || error.code==='movement_interrupted') {
          sightCache.clear()
          return false
        }
        if (recoverable.has(error.code)) continue
        throw error
      }
    }
    return false
  }

  async function refugeShaft(origin,dir,read) {
    const lip=add(origin,dir)
    const cut=[1,2,3].map(depth=>add(lip,[0,-depth,0]))
    const landing=cut.at(-1)
    const [feet,head,floor,...cells]=await Promise.all([
      read(lip),read(add(lip,[0,1,0])),read(add(landing,[0,-1,0])),...cut.map(read),
    ])
    const supports=b=>retreatFloor(b) && !STAIR_HAZARD.test(b.name)
    if (!retreatSpace(feet) || !retreatSpace(head) || !supports(floor) || !cells.every(canDigRefuge)) return
    const [rim,...walls]=await Promise.all(cut.map(cell=>Promise.all(DELTAS.map(side=>read(add(cell,side))))))
    if (!rim.some(supports) || !rim.every(b=>supports(b) || retreatSpace(b)) ||
        !walls.every(row=>row.every(supports))) return
    return {cells,cut,landing}
  }

  async function cutRefugeBelow(s,shaft,shovel,holdUntilDawn) {
    const {cut,landing}=shaft
    const origin=s.pos.map(Math.floor)
    const refuge={landing,cap:cut[0],surfaceY:origin[1],holdUntilDawn}
    const centerOffset=pos=>[origin[0]+.5-pos[0],origin[2]+.5-pos[2]]
    const centered=pos=>centerOffset(pos).every(offset=>Math.abs(offset)<=.19)
    refugeDrop=landing
    try {
      const entered=await defense.duringRetreatMovement(async()=>{
        if (!centered(s.pos)) {
          const [dx,dz]=centerOffset(s.pos)
          await call('control',{forward:true,yaw:Math.atan2(-dx,-dz),pitch:0,
            ms:Math.max(50,Math.min(100,Math.round(170*Math.hypot(dx,dz)))),stop_on:['hurt','death']})
          await new Promise(resolve=>setTimeout(resolve,110))
        }
        if (s.held?.name!==shovel) await equip(shovel)
        for (const cell of cut) {
          const before=await call('status')
          if (!before.alive || !before.on_ground || before.dimension!==s.dimension ||
              before.in_water || before.in_lava || before.on_fire || before.health<s.health || !centered(before.pos) ||
              dist(before.pos.map(Math.floor),add(cell,[0,1,0]))!==0) return false
          const mined=await call('dig',{pos:cell,tool:shovel,collect:false,timeout:1600,stop_on:['hurt','death']})
          if (mined.interrupted_by) return false
          let settled=false
          for (let i=0;i<8;i++) {
            const after=await call('status')
            if (!after.alive || after.dimension!==s.dimension || after.in_water || after.in_lava || after.on_fire)
              return false
            if (after.on_ground && dist(after.pos.map(Math.floor),cell)===0) { settled=true; break }
            await new Promise(resolve=>setTimeout(resolve,60))
          }
          if (!settled) return false
        }
        return true
      })
      if (!entered) return false
      retreatState.burrow=refuge
      return sealRetreatBurrow(refuge)
    } finally {
      refugeDrop=undefined
    }
  }

  async function retreatBurrow(s, foes, {preferEarlyShelter=false}={}) {
    if (s.alive===false || !Array.isArray(s.pos)) return true
    const origin = s.pos.map(Math.floor)
    const underground = retreatState.burrow
    if (underground) {
      if (s.pos[1]>=underground.surfaceY && s.on_ground) {
        forgetRefuge()
        return false
      }
      if (!underground.sealedAt && underground.landing.every((value,i)=>value===origin[i])) {
        if (await sealRetreatBurrow(underground)) return true
        forgetRefuge()
        return false
      }
      const foesAtRoomHeight=foes.filter(foe=>foe.pos[1]<origin[1]+2)
      if (await nearThreat(s.pos,foesAtRoomHeight,4)) {
        forgetRefuge()
        log('怪物已进入临时掩体，重新处理近身威胁')
        return false
      }
      if (s.health<16 && s.food<19 && await food({onlyEat:true})) return true
      const now=Date.now()
      if (now-underground.sealedAt<2500) return true
      if (underground.sideEntrance) {
        if (!s.on_ground || s.in_water || s.in_lava || s.on_fire) return true
        const outside=foes.filter(foe=>dist(s.pos,foe.pos)<(rangedFoe(foe)?24:12))
        if (outside.length) {
          if (now-underground.sealedAt>=4500 && now>=(underground.nextTunnelAt||0)) {
            underground.nextTunnelAt=now+1800
            if (await tunnelFromRefuge(s,outside,origin,underground,{stayCovered:true})) {
              delete underground.sideEntrance
              recordRefuge(underground,memory.combatRefuge.room)
            }
          }
          return true
        }
        const entrance=underground.sideEntrance
        for (const cell of [add(entrance,[0,1,0]),entrance]) {
          const wall=await block(cell)
          if (AIR.has(wall.name)) continue
          if (!['dirt','cobblestone','cobbled_deepslate'].includes(wall.name)) return true
          await guardedDig(cell,false)
          return true
        }
        forgetRefuge()
        return false
      }
      if (underground.holdUntilDawn && s.time_of_day>=12000) return true
      const close=foes.filter(foe=>dist(s.pos,foe.pos)<9)
      if (close.length) {
        if (s.on_ground && now-underground.sealedAt>=4000 && now>=(underground.nextTunnelAt||0)) {
          underground.nextTunnelAt=now+1100
          await tunnelFromRefuge(s,close,origin,underground,{stayCovered:true})
        }
        return true
      }
      if (s.on_ground && !s.in_water && !s.in_lava && origin[1]>=underground.surfaceY-4 &&
          await refugeExitOpen(origin,block,{allowCanopy:true})) {
        forgetRefuge()
        log('已从较低的露天出口离开临时掩体')
        return false
      }
      if (s.on_ground && !s.in_water && !s.in_lava && !s.on_fire) {
        if (await stair(origin[1]+1,{exploreIfBlocked:false,handSoftOnly:true,avoidBacktrack:true})) {
          await refresh()
          recordRefuge(underground,here())
        } else if ((underground.exitTunnels ?? 0)<3 && now>=(underground.nextTunnelAt||0)) {
          underground.nextTunnelAt=now+1800
          if (await tunnelFromRefuge(s,[],origin,underground,{stayCovered:true})) {
            underground.exitTunnels=(underground.exitTunnels ?? 0)+1
            recentMiningStands.set([s.dimension,...origin].join(','),now+90000)
            log('上行台阶不通，已从干燥侧面绕开')
          }
        }
      }
      return true
    }
    if (s.dimension!=='overworld' || !s.on_ground || s.in_water || s.in_lava || s.on_fire) return false
    const shovel=tool('shovel')
    const fastSoilTool = /^(?:iron|diamond|netherite|golden)_shovel$/.test(shovel||'')
    const diggingClearance = (foe,fast) => {
      if (foe.name==='creeper') return 7
      if (fast) return 4
      if (/^(?:cave_)?spider$/.test(foe.name)) return 12
      return s.health<=4 ? 9 : 5
    }
    if (!fastSoilTool && await nearThreat(s.pos,foes.filter(foe=>rangedFoe(foe) || foe.name==='witch'),24))
      return false
    if (foes.some(foe=>dist(s.pos,foe.pos)<diggingClearance(foe,fastSoilTool))) return false
    if (Date.now()<(retreatState.burrowRetryAt||0)) return false
    retreatState.burrowRetryAt=Date.now()+1500
    const hasCover = ['dirt','cobblestone','cobbled_deepslate','stone'].some(name=>count(name))
    const earth = /^(?:dirt|grass_block|rooted_dirt|podzol|coarse_dirt|mycelium)$/
    const read=terrainReads()
    if (preferEarlyShelter && fastSoilTool && hasCover && retreatState.groupPursuit && origin[1]>=56) {
      const shaft=await refugeShaft(origin,[0,0,0],read)
      if (shaft?.cells.every(b=>earth.test(b.name))) {
        const [fresh,{entities}]=await Promise.all([
          call('status'),call('get_entities',{types:['hostile'],radius:9}),
        ])
        if (fresh.alive && fresh.on_ground && fresh.health>=s.health && fresh.dimension===s.dimension &&
            dist(fresh.pos,s.pos)<=.4 && !(await activeFoes(entities))
              .some(foe=>dist(fresh.pos,foe.pos)<(foe.name==='creeper'?9:5))) {
          return await cutRefugeBelow(fresh,shaft,shovel,s.time_of_day>=12000).catch(error=>{
            if (recoverable.has(error.code) || error.code==='interrupted') return true
            throw error
          })
        }
      }
    }
    const distanceFromFoes = dir=>Math.min(...foes.map(foe=>dist(add(s.pos,dir),foe.pos)))
    const dirs = [...DELTAS].sort((a,b)=>distanceFromFoes(b)-distanceFromFoes(a))
    for (const dir of dirs) {
      const shaft=await refugeShaft(origin,dir,read)
      if (!shaft || !hasCover && !shaft.cells.some(b=>earth.test(b.name))) continue
      const {cells,cut,landing}=shaft
      const refuge={landing,cap:cut[0],surfaceY:origin[1]}
      const fastCut=fastSoilTool && cells.every(b=>earth.test(b.name))
      if (preferEarlyShelter && !fastCut) continue
      if (preferEarlyShelter && s.time_of_day>=12000 && await refugeExitOpen(origin,block,{allowCanopy:true}))
        refuge.holdUntilDawn=true
      try {
        const worked = await defense.duringRetreatMovement(async()=>{
          let held=s.held?.name
          for (const [i,cell] of cut.entries()) {
            const [fresh,{entities}]=await Promise.all([
              call('status'),call('get_entities',{types:['hostile'],radius:fastCut ? 8 : 13}),
            ])
            if (!fresh.alive || fresh.health<s.health || fresh.dimension!==s.dimension || dist(fresh.pos,s.pos)>.65 ||
                (await activeFoes(entities)).some(foe=>dist(fresh.pos,foe.pos)<diggingClearance(foe,fastCut))) {
              if (!fastCut && i>0) retreatState.burrowRetryAt=Date.now()+5000
              log('敌怪逼近或站位变化，中止开挖撤离掩体')
              return false
            }
            const preferred=earth.test(cells[i].name) ? shovel : tool('pickaxe')
            if (preferred && held!==preferred) {
              await equip(preferred)
              held=preferred
            }
            const receipt=await call('dig',{pos:cell,collect:false,timeout:3000,stop_on:['hurt','death']})
            if (receipt.interrupted_by || !AIR.has((await block(cell)).name)) return false
          }
          const yaw=Math.atan2(-dir[0],-dir[2])
          refugeDrop=landing
          try {
            try {
              await call('move_to',{pos:landing,range:0,timeout:1400,allow_partial:false,stop_on:['hurt','death']})
            } catch (error) {
              if (error.code!=='path_not_found') throw error
              await call('control',{forward:true,yaw,pitch:0,ms:310,stop_on:['hurt','death']})
            }
            for (let i=0;i<4;i++) {
              await refresh()
              if (!status.alive || status.on_ground && landing.every((value,j)=>value===here()[j])) break
              await new Promise(resolve=>setTimeout(resolve,90))
            }
          } finally {
            refugeDrop=undefined
          }
          if (!status.alive || !landing.every((value,i)=>value===here()[i])) return false
          retreatState.burrow=refuge
          return true
        })
        if (worked) {
          await sealRetreatBurrow(refuge)
          return true
        }
        return false
      } catch(error) {
        if (error.code==='not_loaded') return false
        if (recoverable.has(error.code) || ['interrupted','blocked_by_self','occupied'].includes(error.code)) return true
        throw error
      }
    }
    return false
  }

  async function trySideRefuge(s,foes,hurt,{covered=false}={}) {
    if (hurt || s.dimension!=='overworld' || !s.on_ground || s.in_water || s.in_lava || s.on_fire ||
        !tool('pickaxe') || s.pos[1]>=56 && foes.length<2 ||
        foes.some(foe=>foe.dist<(foe.name==='creeper'?9:rangedFoe(foe) && !covered?8:5.5)) ||
        Date.now()<(retreatState.sideRefugeRetryAt||0)) return false
    retreatState.sideRefugeRetryAt=Date.now()+1800
    return tunnelFromRefuge(s,foes,s.pos.map(Math.floor),{},
      {stayCovered:true,firstRoom:true,coveredApproach:covered})
  }

  async function approachCoveredShaft(s,foes) {
    if (s.dimension!=='overworld' || !s.on_ground || s.in_water || s.in_lava || s.on_fire ||
        !/^(?:iron|diamond|netherite|golden)_shovel$/.test(tool('shovel')||'') ||
        !['dirt','cobblestone','cobbled_deepslate','stone'].some(name=>count(name)) ||
        Date.now()<(retreatState.shaftScoutAt||0)) return false
    retreatState.shaftScoutAt=Date.now()+1800
    const origin=s.pos.map(Math.floor)
    const read=terrainReads()
    const shooters=foes.filter(foe=>rangedFoe(foe) || foe.name==='witch')
    const safeStand=async feet=>{
      const [floor,body,head]=await Promise.all([-1,0,1].map(y=>read(add(feet,[0,y,0]))))
      return retreatFloor(floor) && !STAIR_HAZARD.test(floor.name) && retreatSpace(body) && retreatSpace(head)
    }
    const candidates=DELTAS.flatMap(direction=>[1,2,3,4].map(steps=>({
      direction,steps,feet:add(origin,direction.map(value=>value*steps)),
    })))
    candidates.sort((a,b)=>a.steps-b.steps)
    for (const {direction,steps,feet} of candidates) {
      const stand=add(feet,[.5,0,.5])
      if (retreatState.path.some(point=>dist(point,feet)===0) ||
          foes.some(foe=>dist(stand,foe.pos)<(foe.name==='creeper'?9:6))) continue
      const corridor=Array.from({length:steps},(_,index)=>add(origin,direction.map(value=>value*(index+1))))
      if (corridor.some(cell=>foes.some(foe=>dist(add(cell,[.5,0,.5]),foe.pos)<
          Math.min(foe.name==='creeper'?9:4,dist(s.pos,foe.pos)-.2))) ||
          !(await Promise.all(corridor.map(safeStand))).every(Boolean) ||
          await shooterHasLine(call,stand,shooters)) continue
      for (const lip of DELTAS) {
        if (lip[0]===-direction[0] && lip[2]===-direction[2]) continue
        const shaft=await refugeShaft(feet,lip,read)
        if (!shaft?.cells.every(block=>/^(?:dirt|grass_block|rooted_dirt|podzol|coarse_dirt|mycelium)$/.test(block.name))) continue
        try {
          await retreatMotion('move_to',{pos:feet,range:0,timeout:850+200*steps,allow_partial:false,stop_on:['hurt','death']})
          await refresh()
          if (!status.alive || status.health<s.health || status.dimension!==s.dimension) return true
          if (dist(here(),feet)!==0 || !status.on_ground) return false
          retreatState.burrowRetryAt=0
          retreatState.shaftStand=feet
          log('已绕到可快速挖掩体的背射线落脚点')
          return true
        } catch(error) {
          if (error.code==='interrupted' || error.code==='movement_interrupted') return true
          if (!recoverable.has(error.code)) throw error
        }
      }
    }
    return false
  }

  let nextCoveredExit = 0
  async function openCoveredExit(s,shooter) {
    if (Date.now()<nextCoveredExit || s.dimension!=='overworld' || !s.on_ground || s.in_water ||
        s.in_lava || s.on_fire || s.pos[1]<60 || s.health>=12 || s.food>=18 ||
        inventory.items.some(item=>FOOD.test(item.name))) return false
    nextCoveredExit=Date.now()+3000
    const origin=here()
    const away=[2*s.pos[0]-shooter.pos[0],origin[1]+2,2*s.pos[2]-shooter.pos[2]]
    const {cutReturnPassage}=require('./nmo-return')
    return cutReturnPassage({status:s,here,tool,call:retreatMotion,block,move:retreatMove,refresh,activeFoes},
      away,log,'在掩体内挖通干燥撤离口 ',{preferClimb:true,coveredHandDig:true})
  }

  async function retreatAlongMiningTrail(s,foes,escape) {
    const journal=process.env.MC_NMO_RETURN_JOURNAL
    const now=Date.now()
    if (!journal || !s.on_ground || s.in_water || s.in_lava || s.on_fire || now<(escape.mineTrailRetryAt || 0))
      return false
    escape.mineTrailRetryAt=now+4000
    const {readTrail}=require('./nmo-return')
    let points
    try { points=readTrail(journal).slice(-80) }
    catch (error) {
      if (error.code==='ENOENT') return false
      throw error
    }
    const separation=pos=>Math.min(...foes.map(foe=>dist(pos,foe.pos)))
    const candidates=[...new Map(points.map(pos=>[pos.join(','),pos])).values()].filter(pos=>
      dist(center(pos),s.pos)>=1 && dist(center(pos),s.pos)<=8 && pos[1]>=Math.floor(s.pos[1]) &&
      separation(center(pos))>=separation(s.pos)+.5 && !escape.blocked.has(pos.join(',')))
      .sort((a,b)=>separation(center(b))-separation(center(a)))
    const read=terrainReads()
    for (const pos of candidates.slice(0,3)) {
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>read(add(pos,[0,y,0]))))
      if (!retreatFloor(floor) || !retreatSpace(feet) || !retreatSpace(head)) continue
      try {
        const receipt=await retreatMotion('move_to',{pos,range:.45,timeout:2200,allow_partial:false,stop_on:['hurt','death']})
        await refresh()
        if (receipt.interrupted_by || !status.alive || status.dimension!==s.dimension || status.health<s.health) return true
        if (!status.in_water && separation(status.pos)>separation(s.pos)+.5) {
          log('沿已走矿道拉开与近战怪的距离 '+here().join(','))
          return true
        }
      } catch (error) {
        if (!recoverable.has(error.code) && error.code!=='interrupted') throw error
        await refresh()
        if (!status.alive || status.dimension!==s.dimension || status.health<s.health) return true
        if (!status.in_water && separation(status.pos)>separation(s.pos)+.5) return true
      }
      escape.blocked.set(pos.join(','),Date.now()+12000)
    }
    return false
  }

  async function guardedArcherStep(s,shooters,foes,{caveDetour=false}={}) {
    const shooter=shooters[0]
    const origin=s.pos.map(Math.floor)
    const aim=add(shooter.pos,[0,1.4,0])
    const delta=aim.map((value,index)=>value-s.pos[index])
    const yaw=Math.atan2(-delta[0],-delta[2])
    const pitch=Math.atan2(delta[1]-1.62,Math.hypot(delta[0],delta[2]))
    const read=terrainReads()
    const gap=pos=>Math.min(...shooters.map(enemy=>dist(pos,enemy.pos)))
    const dryStand=async pos=>{
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>read(add(pos,[0,y,0]))))
      return retreatFloor(floor) && retreatSpace(feet) && retreatSpace(head)
    }
    let best
    const steps=DELTAS.flatMap(direction=>(caveDetour ? [0,-1] : [0]).map(dy=>({
      direction,dy,pos:add(add(origin,direction),[0,dy,0]),
    })))
    for (const {direction,dy,pos} of steps) {
      const destination=[pos[0]+.5,pos[1],pos[2]+.5]
      if (retreatState.blocked.has(pos.join(',')) || foes.some(enemy=>!archer(enemy.name) &&
          dist(destination,enemy.pos)<Math.min(4,dist(s.pos,enemy.pos)-.1))) continue
      if (!await dryStand(pos)) continue
      if (dy && !retreatSpace(await read(add(pos,[0,2,0])))) continue
      let ledge=false
      if (origin[1]<56) {
        const rim=await Promise.all(DELTAS.map(side=>Promise.all([-1,0].map(y=>read(add(add(pos,side),[0,y,0]))))))
        if (rim.some(column=>column.some(block=>block.name==='lava'))) continue
        if (caveDetour) {
          const edges=await Promise.all(rim.map(async ([floor,body],index)=>
            !retreatFloor(floor) && retreatSpace(body) &&
            !retreatFloor(await read(add(add(pos,DELTAS[index]),[0,-2,0])))))
          ledge=edges.some(Boolean)
          if (dy && ledge) continue
        }
      }
      const covered=!await shooterHasLine(call,destination,shooters)
      const separation=gap(destination)-gap(s.pos)
      let corner
      if (caveDetour && !covered) {
        for (const turn of DELTAS.filter(turn=>turn[0]*direction[0]+turn[2]*direction[2]===0)) {
          const exit=add(pos,turn), stand=add(exit,[.5,0,.5])
          if (!retreatState.blocked.has(exit.join(',')) && await dryStand(exit) &&
              foes.every(enemy=>dist(stand,enemy.pos)>=Math.min(5,enemy.dist)) &&
              !await shooterHasLine(call,stand,shooters)) {
            corner=exit
            break
          }
        }
      }
      const planned=caveDetour && retreatState.caveTurn?.until>Date.now() &&
        dist(retreatState.caveTurn.pos,pos)===0
      if (!covered && !corner && !planned && separation<(caveDetour?-.1:.3)) continue
      const heading=Math.atan2(-direction[0],-direction[2])
      const difference=Math.atan2(Math.sin(heading-yaw),Math.cos(heading-yaw))
      const quadrant=Math.round(difference/(Math.PI/2))
      if (!quadrant) continue
      const key=Math.abs(quadrant)===2?'back':quadrant===1?'left':'right'
      if ((!covered || caveDetour) && retreatState.path.some(cell=>dist(cell,pos)===0)) continue
      const rank=(planned?16:covered?10:corner?5:0)+separation+dy*.4-(ledge?2:0)
      if (!best || best.rank<rank) best={pos,direction,key,rank,ledge,corner,yaw:heading-quadrant*(Math.PI/2)}
    }
    if (!best) {
      if (!caveDetour && !s.blocking && !foes.some(foe=>!archer(foe.name) && foe.dist<=4))
        await defense.holdFacing(aim)
      return false
    }
    const runout=add(best.pos,best.direction)
    const axis=best.direction[0] ? 0 : 2
    const room=Math.abs(best.pos[axis]+.5-s.pos[axis])
    const ms=!caveDetour && await dryStand(runout) ? 480 : Math.max(130,Math.min(320,Math.round(room*190)))
    const receipt=await defense.holdFacing(aim,{[best.key]:true,yaw:best.yaw,pitch,ms,
      ...(best.ledge?{sneak:true}:{}),stop_on:['hurt','death']})
    if (!receipt) return false
    if (!receipt.interrupted_by && (!receipt.pos || dist(s.pos,receipt.pos)<.18))
      retreatState.blocked.set(best.pos.join(','),Date.now()+2200)
    if (caveDetour && !receipt.interrupted_by && (!receipt.pos || dist(s.pos,receipt.pos)<.18)) return false
    if (caveDetour && best.corner && receipt.pos &&
        dist(receipt.pos.map(Math.floor),best.pos)===0)
      retreatState.caveTurn={pos:best.corner,until:Date.now()+1800}
    return true
  }

  async function continueRetreat(observed) {
    const s = status
    if (retreatState.dimension !== s.dimension || retreatState.death !== s.last_death?.t) {
      forgetRefuge()
      retreatState = undefined
      return false
    }
    const now = Date.now()
    const observedFoes = observed ?? (await call('get_entities', {types:['hostile'],radius:32})).entities
    const foes = await activeFoes([...new Map([
      ...(s.dimension==='overworld' ? nearbyPhantoms : []), ...observedFoes,
    ].map(foe=>[foe.id,foe])).values()])
    if (retreatState.burrow && await retreatBurrow(s,foes)) return true
    const active = []
    const hurt = s.health < retreatState.health
    retreatState.health = s.health
    for (const [key,until] of retreatState.blocked) if (until <= now) retreatState.blocked.delete(key)
    for (const foe of foes) {
      const previous = retreatState.tracked.get(foe.id)
      const ranged = rangedFoe(foe) || foe.name==='witch'
      if (previous === undefined && foe.dist > 12 && foe.name!=='phantom' &&
          !(s.dimension==='overworld' && foe.dist<=24 && ranged && vulnerableToArrows(s))) continue
      const following = previous !== undefined && foe.dist < previous - 0.6 && foe.dist<=(ranged ? 27 : 18)
      const pressure = foe.name==='phantom' ? foe.dist<=24 : ranged
        ? foe.dist<=archerPressureRange(foe.name) || following || hurt
        : foe.dist<=14 || following || hurt && foe.dist<=18
      const visible = pressure && foe.dist<=27 && await exposedThreat(s.pos,foe)
      const closePursuer = previous !== undefined && !ranged && s.health<=4 && foe.dist<=7 &&
        Math.abs(s.pos[1]-foe.pos[1])<=(foe.name==='drowned' ? 3.5 : 2.5)
      if (visible || following || closePursuer) active.push(foe)
      if (visible || previous !== undefined) retreatState.tracked.set(foe.id,foe.dist)
    }
    const cover=retreatState.rangedCover
    if (cover && hurt && dist(s.pos,cover.pos)<.8) {
      retreatState.blocked.set(cover.pos.map(Math.floor).join(','),now+6000)
      delete retreatState.rangedCover
    }
    if (cover && !hurt && s.health<(has('shield')?12:14) && s.on_ground && !s.in_water && !s.in_lava && !s.on_fire &&
        dist(s.pos,cover.pos)<.8 && !active.some(foe=>!rangedFoe(foe) && foe.name!=='witch' && foe.dist<=6)) {
      const shooters=foes.filter(foe=>foe.dist<=24 && (rangedFoe(foe) || foe.name==='witch'))
      if (!await shooterHasLine(call,s.pos,shooters)) {
        if (active.length>1 && await trySideRefuge(s,active,false)) return true
        if (s.time_of_day>=12000 && active.length>1 && active.every(foe=>foe.dist>=6) &&
            await retreatBurrow(s,active,{preferEarlyShelter:true})) return true
        if (!shooters.some(foe=>foe.dist<=4.5) && s.food<18 && now-lastMeal>2000 &&
            inventory.items.some(item=>FOOD.test(item.name))) {
          lastMeal=now
          if (await food({onlyEat:true})) return true
        }
        if (shooters.length && now-cover.at>=3000 && await openCoveredExit(s,shooters[0])) {
          delete retreatState.rangedCover
          return true
        }
        if (s.food>=18 || now-cover.at<2000 || has('shield') && shooters.length) return true
      } else delete retreatState.rangedCover
    }
    if (active.length>=3 && !hurt && !emergencyCover.active() && !retreatState.phantomEscape &&
        retreatState.path.length>=2 && s.time_of_day>=12000 && active.every(foe=>foe.dist>=6) &&
        !await shooterHasLine(call,s.pos,active.filter(foe=>rangedFoe(foe) || foe.name==='witch'))) {
      if (await trySideRefuge(s,active,false) || await retreatBurrow(s,active,{preferEarlyShelter:true})) return true
    }
    if (active.length && !retreatState.phantomEscape && await emergencyCover.step(s,active)) return true
    if (!active.length) {
      delete retreatState.separation
      delete retreatState.refugeWindow
      const closeShooter = s.health < 12 && foes.find(foe=>retreatState.tracked.has(foe.id) &&
        (rangedFoe(foe) || foe.name === 'witch') && foe.dist <= 8)
      if (closeShooter) {
        retreatState.calmSince = 0
        if (closeShooter.dist>4.5 && !await shooterHasLine(call,s.pos,[closeShooter]) &&
            s.food < 19 && now-lastMeal > 2000 && inventory.items.some(item=>FOOD.test(item.name))) {
          lastMeal = now
          await food({onlyEat:true})
        } else if (s.health<=4 && s.on_ground && !s.in_water && s.food<18 &&
            now>=(retreatState.coverTunnelAt || 0)) {
          retreatState.coverTunnelAt=now+1800
          retreatState.coverTunnel ??= {}
          await tunnelFromRefuge(s,[closeShooter],s.pos.map(Math.floor),retreatState.coverTunnel,{stayCovered:true})
        } else if (s.health>4 && !has('shield')) {
          await retreat(closeShooter,closeShooter.pos,[closeShooter])
        }
        return true
      }
      if (hurt || !retreatState.calmSince) retreatState.calmSince = now
      if (now - retreatState.calmSince < 2500) return true
      log('已脱离追击，恢复原任务')
      retreatState = undefined
      encounter = null
      if (s.health < 16 && s.food < 20 && now-lastMeal > 2000 &&
          inventory.items.some(item=>FOOD.test(item.name))) {
        lastMeal = now
        await food()
        return true
      }
      return false
    }
    retreatState.calmSince = 0
    const standingCell=s.pos.map(Math.floor)
    if (!retreatState.path.length || dist(standingCell,retreatState.path.at(-1)) > 0) {
      retreatState.path.push(standingCell)
      if (retreatState.path.length > 8) retreatState.path.shift()
    }
    const foe = active.sort((a,b)=>a.dist-b.dist)[0]
    retreatState.groupPursuit ||= active.length>=3
    const window=retreatState.refugeWindow
    if (!window || foe.dist>=window.gap+2.5) retreatState.refugeWindow={gap:foe.dist,at:now}
    const noSeparation=now-retreatState.refugeWindow.at>=2100
    const caveArchers=foes.filter(candidate=>archer(candidate.name) && candidate.dist<=16 &&
      Math.abs(candidate.pos[1]-s.pos[1])<=5)
    const caveMelee=foes.filter(candidate=>recoveryMelee.includes(candidate.name) && candidate.dist<=10 &&
      Math.abs(candidate.pos[1]-s.pos[1])<=3)
    const caveMixed=s.dimension==='overworld' && s.pos[1]<56 && caveArchers.length>0 && caveMelee.length>0 &&
      !active.some(candidate=>candidate.name==='creeper' && candidate.dist<=9)
    retreatState.cavePursuit ||= caveMixed
    if (retreatState.cavePursuit && s.health<16 && s.food<19 && s.on_ground &&
        !s.in_water && !s.in_lava && !s.on_fire && !hurt && now-lastMeal>2000 &&
        active.every(candidate=>candidate.dist>=(candidate.name==='creeper'?12:8)) &&
        inventory.items.some(item=>FOOD.test(item.name)) &&
        !await shooterHasLine(call,s.pos,foes.filter(candidate=>rangedFoe(candidate) && candidate.dist<=24))) {
      lastMeal=now
      if (await food({onlyEat:true})) return true
    }
    if (caveMixed && s.on_ground && !s.in_water && !s.in_lava && !s.on_fire) {
      const prior=retreatState.caveStand
      if (!prior || dist(prior.pos,s.pos)>=1.25) retreatState.caveStand={pos:s.pos,at:now}
      const stalled=now-retreatState.caveStand.at>=950
      const nearby=[...new Map([...active,...caveArchers,...caveMelee].map(foe=>[foe.id,foe])).values()]
      if (!hurt && nearby.every(candidate=>candidate.dist>=5.5)) {
        const covered=!await shooterHasLine(call,s.pos,caveArchers)
        if ((noSeparation || stalled || covered) && await trySideRefuge(s,nearby,false,{covered})) return true
      }
      if ((stalled || noSeparation) && await takeArcherCover(s,nearby)) return true
      if (s.offhand?.name==='shield' && await guardedArcherStep(s,caveArchers,nearby,{caveDetour:true})) return true
    } else delete retreatState.caveStand
    if (noSeparation && await trySideRefuge(s,active,hurt)) return true
    if (!hurt && retreatState.groupPursuit && !retreatState.phantomEscape && s.pos[1]>=56) {
      const shooters=foes.filter(foe=>foe.dist<=24 && (rangedFoe(foe) || foe.name==='witch'))
      const nearby=[...new Map([...active,...shooters].map(foe=>[foe.id,foe])).values()]
      const atScoutedStand=retreatState.shaftStand && dist(standingCell,retreatState.shaftStand)===0
      const hasDiggingGap=nearby.every(foe=>foe.dist>=(foe.name==='creeper'?9:5.5))
      const shieldedOpening=s.blocking && s.health>=10 && shooters.every(foe=>foe.dist>=8)
      if (hasDiggingGap && (retreatState.path.length>=2 || atScoutedStand) &&
          (shieldedOpening || !await shooterHasLine(call,s.pos,shooters)) &&
          await retreatBurrow(s,nearby,{preferEarlyShelter:true})) return true
      if ((noSeparation || hasDiggingGap || retreatState.path.length===1) &&
          await approachCoveredShaft(s,nearby)) return true
    }
    const blast = active.filter(candidate=>candidate.name==='creeper' && candidate.dist<=6)
    if (blast.length) {
      if (await retreat(foe,foe.pos,active)) return true
      const fresh=await call('status')
      if (fresh.alive && fresh.dimension===s.dimension) {
        const {entities}=await call('get_entities',{types:['creeper'],radius:4})
        const closest = entities.filter(candidate=>candidate.name==='creeper' && dist(fresh.pos,candidate.pos)<=3.5)
          .sort((a,b)=>dist(fresh.pos,a.pos)-dist(fresh.pos,b.pos))[0]
        if (closest) await defense.holdFacing(add(closest.pos,[0,1.1,0]))
      }
      return true
    }
    if (retreatState.phantomEscape && await retreatBurrow(s,active)) return true
    const separation=retreatState.separation
    if (foe.dist>10) delete retreatState.separation
    else if (!separation || foe.dist>=separation.distance+2)
      retreatState.separation={distance:foe.dist,at:now}
    const meleePriorityRange = has('shield') ? 3.5 : 6
    const rangedUnderPressure = active.some(candidate=>rangedFoe(candidate) || candidate.name==='witch') &&
      !active.some(candidate=>!rangedFoe(candidate) && candidate.name!=='witch' && candidate.dist<=meleePriorityRange)
    const visibleArchers=active.filter(candidate=>archer(candidate.name))
    const closeMelee=active.find(candidate=>recoveryMelee.includes(candidate.name) && candidate.dist<=4)
    if (retreatState.groupPursuit && visibleArchers.length && foe.dist<=8 &&
        await retreat(foe,foe.pos,active,{sprintOnly:true})) return true
    if (s.offhand?.name==='shield' && visibleArchers.length && closeMelee && noSeparation &&
        await retreat(closeMelee,closeMelee.pos,active,{sprintOnly:true})) return true
    if (!caveMixed && s.health<12 && s.offhand?.name==='shield' && s.on_ground && !s.in_water && !s.in_lava &&
        visibleArchers.length && await guardedArcherStep(s,visibleArchers,active)) return true
    if (!hurt && s.time_of_day>=12000 && !active.some(candidate=>rangedFoe(candidate) || candidate.name==='witch') &&
        retreatState.path.length>=2 && active.every(candidate=>candidate.dist>=8) &&
        await retreatBurrow(s,active,{preferEarlyShelter:true})) return true
    if (rangedUnderPressure && !has('shield') && hurt && s.health>=12 && s.health<=16 &&
        await takeArcherCover(s,active,{build:true})) return true
    if (rangedUnderPressure && !has('shield') && hurt && s.health<=6 && rangedFoe(foe) &&
        await retreat(foe,foe.pos,active,{sprintOnly:true})) return true
    if (rangedUnderPressure && await takeArcherCover(s,active)) return true
    if (rangedUnderPressure && s.health<12 && await takeArcherCover(s,active,{build:true})) return true
    if (s.health<=12 && !has('shield') && active.some(rangedFoe) &&
        retreatState.path.length>=2 && await retreatBurrow(s,active)) return true
    if (!rangedUnderPressure && retreatState.separation && now-retreatState.separation.at>=4500 &&
        await retreatBurrow(s,active)) return true
    if (!caveMixed && s.blocking && s.on_ground && !s.in_water && !defense.guarding())
      await call('posture',{shield:false,jump:s.jumping,sneak:s.sneaking})
    if (await retreat(foe,foe.pos,active)) return true
    if (await trySideRefuge(s,active,hurt)) return true
    if (await retreatBurrow(await call('status'),active)) return true
    if (!rangedUnderPressure && !hurt && retreatState.separation &&
        now-retreatState.separation.at>=4500 && await openRetreatStep(s,foes,retreatState)) return true
    if (memory.ironRecovery==='pending' && s.dimension==='overworld' && s.health>=8 && has('shield') &&
        !hurt && retreatState.separation && now-retreatState.separation.at>=4500 &&
        active.every(candidate=>/^(?:zombie|zombie_villager|husk)$/.test(candidate.name) && candidate.dist>=4) &&
        await retreatAlongMiningTrail(s,active,retreatState)) return true
    if (memory.ironRecovery==='pending' && s.dimension==='overworld' && s.health>=8 && s.health<14 &&
        has('shield') && !hurt && retreatState.separation && now-retreatState.separation.at>=4500 &&
        active.every(candidate=>/^(?:zombie|zombie_villager|husk)$/.test(candidate.name) && candidate.dist>=4) &&
        await takeArcherCover(s,active,{build:true,containMelee:true})) return true
    if (rangedUnderPressure && s.health<=4 && s.food<18 && s.on_ground && !s.in_water &&
        !has('shield') && now>=(retreatState.coverTunnelAt || 0)) {
      retreatState.coverTunnelAt=now+1800
      retreatState.coverTunnel ??= {}
      const fresh=await call('status')
      if (fresh.alive && fresh.dimension===s.dimension && fresh.on_ground && !fresh.in_water &&
          !fresh.in_lava && !fresh.on_fire && dist(fresh.pos,s.pos)<.65 &&
          await tunnelFromRefuge(fresh,foes,fresh.pos.map(Math.floor),retreatState.coverTunnel,
            {stayCovered:true,escapeExposed:true})) return true
    }
    if (rangedFoe(foe)) {
      const fresh=await call('status')
      if (!fresh.alive) return true
      if (s.health>6 || dist(fresh.pos,s.pos)>0.5) {
        const refreshed=await activeFoes((await call('get_entities',{types:['hostile'],radius:18})).entities)
        if (await takeArcherCover(fresh,refreshed,{build:true})) return true
      }
    }
    if (s.health<8 && !has('shield') && await braceFallEdge(s,active)) return true
    if (caveMixed && s.offhand?.name==='shield' && s.health<4) {
      const fresh=await call('status')
      if (!fresh.alive || fresh.dimension!==s.dimension || dist(fresh.pos,s.pos)>.75) return true
      const melee=active.find(candidate=>recoveryMelee.includes(candidate.name) &&
        dist(fresh.pos,candidate.pos)<=2.55)
      const shooter=caveArchers.find(candidate=>dist(fresh.pos,candidate.pos)<=1.65)
      const target=shooter && (!melee || dist(fresh.pos,shooter.pos)<dist(fresh.pos,melee.pos))
        ? shooter : melee && !await shooterHasLine(call,fresh.pos,caveArchers) ? melee : undefined
      if (target) {
        const weapon=tool('sword') || tool('axe')
        if (weapon && await strikeWithHeldWeapon(target,weapon)) return true
        await defense.holdFacing(add(target.pos,[0,1.2,0]))
      } else if (!defense.guarding()) await defense.holdFacing(add(caveArchers[0].pos,[0,1.4,0]))
      return true
    }
    if (foe.name === 'creeper' || s.health < 4 || now<shoreGuardUntil && rangedFoe(foe)) {
      if (has('shield')) {
        await call('look',{entity_id:foe.id})
        await call('posture',{shield:true,jump:s.jumping})
      }
    } else {
      const weapon = tool('sword') || tool('axe')
      const focus=retreatState.counterTarget
      const prior=focus?.until>now && active.find(candidate=>candidate.id===focus.id && candidate.dist<=2.8)
      const target=prior || foe
      if (weapon && target.dist<=2.8) {
        const hit=await strikeWithHeldWeapon(target,weapon)
        if (hit && (!prior || hit.id===prior.id) && active.some(candidate=>candidate.id===hit.id && candidate.name!=='creeper'))
          retreatState.counterTarget={id:hit.id,until:Date.now()+2500}
      }
    }
    return true
  }

  async function openRetreatStep(initial,foes,escape) {
    if (initial.dimension!=='overworld' || initial.health<14 ||
        Date.now()<(escape.stepRetryAt||0)) return false
    const s=await call('status')
    const nearby=foes.filter(foe=>dist(s.pos,foe.pos)<=12)
    if (!s.alive || !s.on_ground || s.in_water || s.in_lava || s.on_fire || s.health<initial.health ||
        dist(s.pos,initial.pos)>.4 || !nearby.every(foe=>
          /^(?:zombie|husk|zombie_villager)$/.test(foe.name) && s.pos[1]-foe.pos[1]>=2)) return false
    const origin=s.pos.map(Math.floor)
    const read=terrainReads()
    if (!retreatSpace(await read(add(origin,[0,2,0])))) return false
    for (const direction of DELTAS) {
      const support=add(origin,direction)
      const step=add(support,[0,1,0])
      const [floor,cut,head]=await Promise.all([support,step,add(step,[0,1,0])].map(read))
      if (!retreatFloor(floor) || STAIR_HAZARD.test(floor.name) || !retreatSpace(head) ||
          !cut.diggable || !/^(?:stone|andesite|diorite|granite|dirt|grass_block)$/.test(cut.name) ||
          nearby.some(foe=>dist(center(step),foe.pos)<=dist(s.pos,foe.pos)) ||
          !await canReachBlockFace(step,read,add(s.pos,[0,1.62,0])) || await unsafePassage([step])) continue
      if (escape.blocked.get(step.join(','))>Date.now()) continue
      escape.stepRetryAt=Date.now()+4000
      try {
        const dig=await call('dig',{pos:step,collect:false,timeout:8500,stop_on:['hurt','death']})
        if (dig.interrupted_by || dig.dimension_changed) return true
        await refresh()
        if (!status.alive || status.health<s.health || status.dimension!==s.dimension ||
            !retreatSpace(await block(step))) return true
        log((nearby.length ? '近战怪被高差挡在下方，已开出一级撤离台阶 ' :
          '悬崖边没有低风险落点，已开出一级上行台阶 ') + step.join(','))
        const moved=await retreatMotion('move_to',{pos:step,range:0,timeout:1600,allow_partial:false,stop_on:['hurt','death']})
        await refresh()
        if (!moved.interrupted_by && !moved.dimension_changed && status.alive &&
            status.dimension===s.dimension && here().every((value,index)=>value===step[index])) {
          recentMiningStands.set([s.dimension,...origin].join(','),Date.now()+90000)
        }
        return true
      } catch (error) {
        if (!recoverable.has(error.code) && error.code!=='interrupted') throw error
        escape.blocked.set(step.join(','),Date.now()+10000)
        return true
      }
    }
    return false
  }

  async function braceFallEdge(initial,foes) {
    const item=['dirt','cobblestone','cobbled_deepslate'].find(name=>count(name)>0)
    const shooter=foes.find(foe=>archer(foe.name) && foe.dist<=12)
    if (!item || !shooter || foes.some(foe=>foe.name==='creeper' && foe.dist<=8)) return false
    const fresh=await call('status')
    if (!fresh.alive || fresh.dimension!==initial.dimension || !fresh.on_ground ||
        fresh.in_water || fresh.in_lava || fresh.on_fire || dist(fresh.pos,initial.pos)>.65) return false
    const origin=fresh.pos.map(Math.floor)
    const [dx,,dz]=fresh.pos.map((value,i)=>value-shooter.pos[i])
    const push=([x,,z])=>x*dx+z*dz
    const heading=DELTAS.filter(dir=>push(dir)>0).sort((a,b)=>push(b)-push(a))[0]
    if (!heading || !await exposedThreat(fresh.pos,shooter)) return false
    const edge=add(origin,heading), footing=add(edge,[0,-1,0])
    const cells=await Promise.all([add(origin,[0,-1,0]),edge,add(edge,[0,1,0]),footing,
      ...[2,3,4].map(depth=>add(edge,[0,-depth,0]))].map(block))
      .catch(error=>{if(error.code==='not_loaded') return null;throw error})
    if (!cells || !retreatFloor(cells[0]) || !cells.slice(1).every(b=>AIR.has(b.name))) return false
    try {
      const result=await retreatMotion('place',{item,pos:footing,stop_on:['hurt','death']})
      if (result.interrupted_by) return true
      if ((await block(footing)).name!==item) return false
      log('撤离受阻，已在可能被击退的一侧补落脚块 '+footing.join(','))
      return true
    } catch (error) {
      if (error.code==='interrupted' || error.code==='movement_interrupted') return true
      if (!recoverable.has(error.code) && !['blocked_by_self','occupied'].includes(error.code)) throw error
      return false
    }
  }

  async function strikeWithHeldWeapon(foe, weapon, countering = false) {
    let current
    if (foe.dist > 2.8) {
      let approach
      try {
        if (countering && status.blocking) await call('posture',{shield:false,jump:false,sneak:false})
        approach=await call('move_to',{entity_id:foe.id,range:2.5,timeout:countering ? 1350 : 1000,stop_on:['hurt','death']})
      } catch (error) {
        if (!recoverable.has(error.code) && !['interrupted','no_such_entity'].includes(error.code)) throw error
      }
      if (!countering || !archer(foe.name) || !(approach?.dist<=2.8) ||
          approach.interrupted_by || approach.dimension_changed) return
      current=await call('status')
      if (!current.ready || !current.alive || current.health<12 || current.in_water || current.in_lava) return
      const {entities}=await call('get_entities',{types:[foe.name],radius:5})
      const nearby=entities.find(entity=>entity.id===foe.id && entity.dist<=2.8)
      if (!nearby || !await exposedThreat(current.pos,nearby)) return
      foe=nearby
    }
    const cooldown = weapon?.endsWith('_sword') ? 650 : weapon?.endsWith('_axe') ? 1000 : 260
    if (Date.now()-lastSwing < cooldown) return
    current ??= await call('status')
    if (current.in_water) return
    if (weapon && current.held?.name !== weapon) await equip(weapon)
    if (current.blocking) await call('posture',{shield:false,jump:current.jumping})
    try {
      await call('look',{entity_id:foe.id})
      const hit = await call('control',{hit:true,ms:80,stop_on:['death']})
      lastSwing = Date.now()
      const landed=hit.hits?.find(swing=>swing.entity)?.entity
      if (landed) log('近战挥击 '+(hit.held || weapon || '空手'))
      return landed
    } catch (error) {
      if (!['no_such_entity','interrupted'].includes(error.code)) throw error
    }
  }

  async function avoidEnderman(s,foe) {
    const now=Date.now()
    if (now<nextEndermanAvoidance || !s.on_ground || s.in_water || s.in_lava || !await exposedThreat(s.pos,foe)) return false
    nextEndermanAvoidance=now+1000
    const origin=s.pos.map(Math.floor)
    const ordered=DELTAS.map(dir=>({dir,pos:add(origin,dir)}))
      .sort((a,b)=>dist(b.pos,foe.pos)-dist(a.pos,foe.pos))
    for (const {dir,pos} of ordered) {
      if (dist(add(pos,[.5,0,.5]),foe.pos)<foe.dist+.5) continue
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>block(add(pos,[0,y,0]))))
      if (!retreatFloor(floor) || !retreatSpace(feet) || !retreatSpace(head)) continue
      const yaw=Math.atan2(-dir[0],-dir[2])
      await retreatMotion('control',{yaw,pitch:-.65,forward:true,ms:240,stop_on:['hurt','death']})
      log('低头绕开中立末影人')
      return true
    }
    if (!(s.pitch<=-.6)) await call('look',{pitch:-.65})
    return false
  }

  async function startShoreRetreat(foes) {
    if (retreatState) return false
    const near = foes.filter(foe=>foe.dist<=recoveryMeleeRange && shoreMelee(foe))
    const underPressure = shoreHits.length>=2 || status.health<12
    if (!near.length || near.length===1 && !underPressure) return false
    const sight = await Promise.all(near.map(foe=>exposedThreat(status.pos,foe)))
    const visible = near.filter((_,index)=>sight[index])
    if (!visible.length || visible.length===1 && !underPressure) return false
    retreatState = {dimension:status.dimension,death:status.last_death?.t,health:status.health,
      tracked:new Map(visible.map(foe=>[foe.id,foe.dist])),blocked:new Map(),path:[],calmSince:0}
    log('水边遭遇近战追击，上岸后继续撤离')
    return true
  }

  async function safety({recovering=false}={}) {
    if (await require('./nmo-wall-escape').escapeWall(call,block,status,retreatFloor,retreatSpace)) return true
    if (await waterClutch.check(status)) return true
    if (!retreatState && memory.combatRefuge) {
      const saved=memory.combatRefuge
      const lastDeath=status.last_death?.t
      if (saved.dimension===status.dimension && saved.death===(lastDeath ?? memory.death) &&
          saved.room.every((value,index)=>value===here()[index]) && here()[1]<saved.surfaceY) {
        retreatState={dimension:saved.dimension,death:lastDeath,health:status.health,
          tracked:new Map(),blocked:new Map(),path:[],calmSince:0,burrow:{
            surfaceY:saved.surfaceY,sealedAt:saved.sealedAt,previousRoom:saved.previousRoom,
            holdUntilDawn:saved.holdUntilDawn,sideEntrance:saved.sideEntrance,
          }}
      } else forgetRefuge()
    }
    const time = status.time_of_day
    if (status.dimension==='overworld' && (time>=12000 || time<=1500 || nearbyPhantoms.length) && Date.now()>=nextPhantomScan) {
      nearbyPhantoms = (await call('get_entities',{types:['phantom'],radius:24})).entities.filter(foe=>foe.name==='phantom')
      nextPhantomScan = Date.now()+1000
    }
    const phantoms = status.dimension==='overworld' ? nearbyPhantoms : []
    const lastWaterDeath=[status.dimension,status.last_death?.t ?? memory.death].join(':')
    if (lastWaterDeath!==waterEscapeDeath) {
      waterEscapeDeath=lastWaterDeath
      waterEscapeActive=false
      shoreGuardUntil=0
      shoreHealth=undefined
      shoreHits=[]
    }
    if (status.in_water || waterEscapeActive || Date.now()<shoreGuardUntil) {
      const now=Date.now()
      if (status.health<shoreHealth) shoreHits.push(now)
      shoreHits=shoreHits.filter(at=>now-at<=5000)
      shoreHealth=status.health
    } else {
      shoreHealth=undefined
      shoreHits=[]
    }
    if (waterEscapeActive && !status.in_water) {
      if (!status.on_ground && !status.in_lava) return true
      if (status.in_lava) waterEscapeActive=false
      else if (await verifiedShore(status,block)) {
        waterEscapeActive=false
        shoreGuardUntil=Date.now()+5000
        log('在水中遇险，已游到岸上')
      }
    }
    const waterThreat = status.nearest_hostile
    const lowHealthUnderFire = status.health<12 && waterThreat?.dist<=24 &&
      (archer(waterThreat.name) || waterThreat.name==='drowned')
    if (waterEscapeActive || status.in_water && (retreatState || phantoms.length ||
        waterThreat?.dist <= 12 || lowHealthUnderFire || status.submerged && status.oxygen < 12)) {
      waterEscapeActive = true
      const foes = await activeFoes((await call('get_entities',{types:['hostile'],radius:24})).entities)
      if (!(status.submerged && status.oxygen<12)) await startShoreRetreat(foes)
      const ashore=await defense.duringRetreatMovement(()=>escapeWater(status,foes))
      if (ashore) {
        waterEscapeActive = false
        shoreGuardUntil=Date.now()+5000
        log('在水中遇险，已游到岸上')
      }
      return true
    }
    if (status.submerged && status.oxygen < 12) {
      await call('posture', { jump: true })
      return true
    }
    if (status.jumping && !status.in_water) await call('posture', { jump: false })
    if (status.dimension==='overworld' && !status.in_water && (status.in_lava || status.on_fire)) {
      const now = Date.now()
      for (const [key, until] of failedFireRoutes) if (until<=now) failedFireRoutes.delete(key)
      // The closest water in a cave can be on the far side of a lava pool.
      const lavaNearby=status.pos[1]<56 && (await find(['lava'],16,1)).length>0
      const water = lavaNearby ? undefined :
        (await find(['water'], 16, 8)).find(cell=>!failedFireRoutes.has(cell.pos.join(',')))
      if (water) {
        const initial = status
        try {
          // Burning ticks would otherwise cancel every approach before the bot can reach water.
          await retreatMotion('move_to',{pos:water.pos,range:0,timeout:2300,allow_partial:false,stop_on:['death']})
        } catch (error) {
          if (!recoverable.has(error.code) && !['interrupted','dead'].includes(error.code)) throw error
        }
        await refresh()
        if (!status.alive || status.dimension!==initial.dimension || status.in_water ||
            !status.on_fire && !status.in_lava || dist(status.pos,water.pos)<dist(initial.pos,water.pos)-1.2) return true
        failedFireRoutes.set(water.pos.join(','), Date.now()+5000)
      }
    }
    if (phantoms.length && await nearThreat(status.pos,phantoms,24)) {
      if (!retreatState) {
        retreatState={dimension:status.dimension,death:status.last_death?.t,health:status.health,
          tracked:new Map(),blocked:new Map(),path:[],calmSince:0,phantomEscape:true}
        log('发现幻翼，立即撤离并寻找地下掩体')
      } else retreatState.phantomEscape=true
    }
    if (retreatState && await continueRetreat()) return true
    if (emergencyCover.active()) {
      const nearby=await activeFoes((await call('get_entities',{types:['hostile'],radius:20})).entities)
      if (await emergencyCover.step(status,nearby)) return true
    }
    const enemy = status.nearest_hostile
    const extendedArcherRange = status.dimension==='overworld' && !status.in_water &&
      enemy?.dist<=24 && vulnerableToArrows(status)
    const watchDrowned=extendedArcherRange && !has('shield') && (recovering || status.health<=12)
    const isRanged = foe => archer(foe.name) || watchDrowned && possibleTridentThrower(foe)
    const hostileRadius = extendedArcherRange ? 24 : 12
    if (!enemy || enemy.dist > hostileRadius) {
      if (
        encounter?.key.endsWith(':low') &&
        status.health < 16 &&
        status.food < 20 &&
        Date.now() - lastMeal > 2000 &&
        inventory.items.some((i) => FOOD.test(i.name))
      ) {
        lastMeal = Date.now()
        await food()
        return true
      }
      encounter = null
      return false
    }
    const nearby = (await call('get_entities', { types: ['hostile'], radius: hostileRadius })).entities
      .filter(foe => foe.dist <= 12 || extendedArcherRange && isRanged(foe) &&
        foe.dist <= archerPressureRange(foe.name))
      .sort((a, b) => a.dist - b.dist)
    const foes=await activeFoes(nearby)
    const danger = await Promise.all(foes.map(candidate=>exposedThreat(status.pos,candidate)))
    const visible=foes.filter((_,index)=>danger[index])
    const meleePack=visible.length>=2 && visible.every(candidate=>recoveryMelee.includes(candidate.name))
    if (!meleePack || meleeFocus?.dimension!==status.dimension || meleeFocus.until<=Date.now()) meleeFocus=undefined
    const foe=(meleeFocus && visible.find(candidate=>candidate.id===meleeFocus.id && candidate.dist<=2.8)) || visible[0]
    if (!foe) {
      encounter = null
      const shooter=foes.find(candidate=>(archer(candidate.name) || candidate.name==='witch') && candidate.dist<=8)
      const shelterThreat=shooter ?? (memory.ironRecovery==='pending' &&
        foes.find(candidate=>isRanged(candidate) && candidate.dist<=12))
      if (shelterThreat && await openCoveredExit(status,shelterThreat)) return true
      if (status.health<=4 && shooter) {
        retreatState = {
          dimension:status.dimension, death:status.last_death?.t, health:status.health,
          tracked:new Map([[shooter.id,shooter.dist]]), blocked:new Map(), path:[], calmSince:0
        }
        return continueRetreat(foes)
      }
      if (status.blocking && !defense.guarding()) await call('posture', { shield: false, jump: status.jumping, sneak: status.sneaking })
      const neutral=nearby.filter(candidate=>candidate.name==='enderman' && candidate.dist<=endermanAvoidanceRange(status) &&
        !attackingNeutralMobs.has(candidate.id))
      for (const candidate of neutral) if (await avoidEnderman(status,candidate)) return true
      return false
    }
    if (Date.now()<shoreGuardUntil && await startShoreRetreat(visible)) return continueRetreat(foes)
    if (await holdAgainstCreepers(status,visible)) return true
    if (await emergencyCover.step(status,visible)) return true
    const weapon = tool('sword') || tool('axe')
    const armed = Boolean(weapon)
    const shield = has('shield')
    const armorPieces = Object.values(inventory.armor || {}).filter(item=>item?.name).length
    const protectedLoadout = !recovering || shield || armorPieces>=2
    const nearRecoveryMelee=visible.some(candidate=>recoveryMelee.includes(candidate.name) && candidate.dist<=recoveryMeleeRange)
    if (recovering && (!armed || !protectedLoadout) && foe.name!=='creeper' && foe.dist > 5 && !nearRecoveryMelee && status.health >= 12 &&
        !visible.some(candidate=>isRanged(candidate) || candidate.name==='witch')) return false
    const ranged = isRanged(foe)
    const piglinPressure = foe.name === 'zombified_piglin' && (visible.length > 1 || !shield)
    const endermanPressure = foe.name === 'enderman' && foe.dist > 2.8
    const exposedToZombie = !shield && armorPieces<2 && (status.health<16 || weapon?.startsWith('wooden_')) &&
      /^(?:zombie|zombie_villager|husk)$/.test(foe.name)
    const outnumbered=status.health<16 && visible.filter(candidate=>candidate.dist<=6 &&
      recoveryMelee.includes(candidate.name)).length>=2
    const caveMixedPressure=status.dimension==='overworld' && status.pos[1]<56 && status.on_ground &&
      !status.in_water && visible.some(candidate=>archer(candidate.name)) &&
      visible.some(candidate=>recoveryMelee.includes(candidate.name) && candidate.dist<=8)
    const now = Date.now()
    let stalled = false
    if (armed && status.on_ground && !status.in_water && !status.in_lava) {
      if (!combatApproach || combatApproach.id!==foe.id || combatApproach.dimension!==status.dimension ||
          now-combatApproach.seenAt>12000 || foe.dist < combatApproach.distance-.75) {
        combatApproach={id:foe.id,dimension:status.dimension,distance:foe.dist,started:now,seenAt:now}
      } else {
        combatApproach.seenAt=now
        stalled=now-combatApproach.started>=8000
      }
    }
    const weak = stalled || status.health < 12 || now<shoreGuardUntil && ranged && status.health<16 ||
      !armed || !protectedLoadout || foe.name === 'creeper' || piglinPressure || endermanPressure ||
      exposedToZombie || outnumbered || caveMixedPressure || (ranged && !shield && armorPieces<2)
    if (!weak && memory.nether?.returning && status.dimension==='the_nether' && foe.dist>2.8) {
      if (ranged && has('shield')) await defense.tick()
      return false
    }
    const loneMelee = !weak && shield && !status.in_water && visible.length===1 &&
      recoveryMelee.includes(foe.name)
    const tactical = await battleChoice(foe, weak, loneMelee, stalled)
    if (weak) {
      const closeGroup=visible.length>=3 || visible.some(isRanged) && foes.filter(candidate=>
        candidate.dist<=8 && Math.abs(candidate.pos[1]-status.pos[1])<=2.5).length>=3
      retreatState = {
        dimension:status.dimension, death:status.last_death?.t, health:status.health,
        tracked:new Map(visible.map(candidate=>[candidate.id,candidate.dist])), blocked:new Map(),
        path:[], calmSince:0,watchDrowned,groupPursuit:closeGroup
      }
      if (stalled) log('接敌没有进展，转入撤离 ' + foe.name)
      combatApproach=undefined
      log('持续撤离 ' + foe.name)
      return continueRetreat(foes)
    }
    if (has('shield') && ranged) await defense.tick()
    // Let a melee pursuer close to sword range on the verified bank during the brief shore guard.
    if (!ranged && shoreMelee(foe) && now<shoreGuardUntil && foe.dist>2.8) return true
    const countering = defense.counterReady() || ranged && Date.now()-tactical.started>=1200
    if (!loneMelee && defense.guarding() && !countering) return true
    const waitForShot = ranged && foe.dist > 3 && foes.length === 1 && !countering && shield
    if (loneMelee && foe.dist<=3.5) {
      const wear = (status.offhand ?? inventory.offhand)?.durability_used ?? 0
      const guard = tactical.meleeGuard ??= {since:now,wear}
      if (foe.dist<=2.8) guard.contactSince ??= now
      const elapsed = guard.contactSince===undefined ? now-guard.since : now-guard.contactSince
      if (wear<=guard.wear && elapsed<(guard.contactSince===undefined ? 1600 : 2300) &&
          await defense.holdFacing(add(foe.pos,[0,1.1,0]))) return true
    }
    const waitForMelee = loneMelee && foe.dist>3.5 && now-tactical.started<4200
    if (tactical.choice === '举盾等待反击' && (waitForShot || waitForMelee)) {
      await call('look', { entity_id: foe.id })
      await call('posture', { shield: true, jump: status.jumping })
      return true
    }
    const previousSwing = lastSwing
    const landed = ranged || loneMelee || meleePack
      ? await defense.duringRetreatMovement(()=>strikeWithHeldWeapon(foe,weapon,countering))
      : await strikeWithHeldWeapon(foe,weapon,countering)
    if (lastSwing!==previousSwing) delete tactical.meleeGuard
    if (landed) {
      combatApproach=undefined
      if (meleePack && visible.some(candidate=>candidate.id===landed.id))
        meleeFocus={id:landed.id,dimension:status.dimension,until:Date.now()+4000}
    }
    return true
  }
  return {
    call,
    tunnelIO,
    activeFoes,
    nearThreat,
    refresh,
    count,
    sum,
    has,
    here,
    block,
    find,
    move,
    recentlyLeftStand,
    moveForLighting: (target,range) => walkWithDangerCheck(()=>move(target,range,{skipDetour:recentlyLeftStand}),{lighting:true}),
    craft,
    equip,
    tool,
    explore,
    descendLeafPerch,
    stair,
    gather,
    get approachingOre() { return Boolean(committedOre && Date.now()-committedOre.lastProgress<22000) },
    guardedDig,
    unsafePassage,
    gatherNearby: (kind, options) => gather(kind,{...options,nearby:true}),
    clearBackpack,
    recoverValuableDrops,
    ensurePlanks,
    ensureSticks,
    placeAt,
    station,
    reclaim,
    tablePickupDeferred,
    leaveWater,
    smelt,
    food,
    harvestCane,
    harvestNaturalGravel,
    safety,
    mineWall,
    startDefense: defense.start,
    get retreating() { return Boolean(retreatState) },
    get status() {
      return status
    },
    get inventory() {
      return inventory
    },
  }
}
module.exports = { actions, add, dist, itemName, AIR, FOOD, RAW_FOOD, ORES, recoverable, refugeExitOpen }
