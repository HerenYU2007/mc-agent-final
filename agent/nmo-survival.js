const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { createNmoPlanner } = require('./nmo-planner')
const { NmoClient, waitReady } = require('./nmo-workbench')
const createProgression = require('./progression')
const createEquipment = require('./equipment')
const { LOG_NAMES, STONE_DROPS, ARMOR_SLOTS } = require('./config')
const { actions, add, dist, itemName, AIR, FOOD, RAW_FOOD, recoverable, refugeExitOpen } = require('./nmo-actions')
const { refugeStep, wallEscapeStep } = require('./nmo-wall-mining')
const { baseStep, climbBackForSupplies, usePlankWalls } = require('./nmo-base')
const { crossHutDoor, lightTravel, hutNight, hutBedtime, MIN_SMELTING_FUEL, miningTorchSticks } = require('./nmo-base-lighting')
const { followRecordedExit, retraceWorkshopTrip, isDryWalkSpace, isSafeTravelFloor, cutReturnPassage,
  climbWorkshopLedge, leaveWorkshopEdge, hasSurfaceStep } = require('./nmo-return')
const { createStorageLedger, recordNmoStorage, isStorageBlock } = require('./storage-ledger')
const { fillBucket } = require('./nmo-water-bucket')
const { advanceNetherPath } = require('./nmo-nether-path')
const { recoverAlongRecordedPath } = require('./nmo-corpse-path')
const { swimToward } = require('./nmo-swim')
const { DEPOT } = require('../supply-base')
const depotStorageOffset = DEPOT.find(part=>part.id==='storage').offset
const {itemsByName:equipmentData,blockCollisionShapes} = require('minecraft-data')('1.21.11')
const OPENING_COAL_TARGET = 32
const COAL_TOP_UP_THRESHOLD = 8
const OPENING_LOG_TARGET = 12
const WORKSHOP_FOOD_TARGET = 8
const WORKSHOP_FOOD_RESERVE = 6
const BASE_LAPIS_TARGET = 10
const hasNearbyTable = (a, m) => Boolean(m.crafting_table && dist(a.here(), m.crafting_table) <= 4)
const nextShieldSupply = new WeakMap()
const lastIronAdvance = new WeakMap()
const nextWaterRefill = new WeakMap()
const nextWorkshopMeal = new WeakMap()
const nextWorkshopWalk = new WeakMap()
const nextRearmStorage = new WeakMap()
const wornPickReturn = new WeakMap()
const workshopReturnClimb = new WeakMap()
const workshopFoodSurface = new WeakMap()
const gearCosts = {pickaxe:3,sword:2,axe:3,shovel:1,hoe:2,helmet:5,chestplate:8,leggings:7,boots:4}
const gearMaterial = {wooden:'planks',stone:'stone',copper:'copper_ingot',iron:'iron_ingot',
  golden:'gold_ingot',diamond:'diamond',netherite:'diamond'}
const gearOre = {diamond:'diamond',iron_ingot:'iron',copper_ingot:'copper',gold_ingot:'gold'}
const ironGrade = name => /^(?:iron|diamond|netherite)_/.test(name || '')
const diamondGradePick = a => /^(?:diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '')
const ironEquipmentReady = (a,{nether=false}={}) => ['head','chest','legs','feet'].every(slot=>{
  const name=a.inventory.armor?.[slot]?.name
  return ironGrade(name) || nether && slot==='feet' && name==='golden_boots'
}) &&
  ironGrade(a.tool('pickaxe')) && ironGrade(a.tool('sword')) && a.inventory.offhand?.name==='shield'

function checkpoint(env, api, status) {
  const world = JSON.stringify([
    api.base,
    status.server || '',
    status.username,
    env.MC_NMO_LATE_STAGES ? 'cross-dimension' : status.dimension,
    env.MC_NMO_WORLD || '',
  ])
  const id = createHash('sha256').update(world).digest('hex').slice(0, 24)
  const file = env.MC_NMO_STATE_PATH || path.join(os.homedir(), '.mc-agent', 'nmo', id + '.json')
  let memory = { world, diamonds: 0, plankWallsOnly: true }
  try {
    const previous = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (previous.world !== world) throw Error('存档归属不同，请为这个角色和世界指定独立的 MC_NMO_STATE_PATH')
    memory = previous
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = file + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(memory), { mode: 0o600 })
    fs.renameSync(temp, file)
  }
  return { memory, save, file }
}
function strategy(a, m) {
  const inventory = {
    get slots() {
      return [...a.inventory.items, ...Object.values(a.inventory.armor || {}), a.inventory.offhand].filter(
        Boolean,
      )
    },
    items: () => a.inventory.items,
  }
  const equippedDiamond = () =>
    ['head', 'chest', 'legs', 'feet'].every((slot) =>
      /^(diamond|netherite)_/.test(a.inventory.armor?.[slot]?.name || ''),
    )
  const rt = {
    bot: { inventory },
    get rebuildingIronKit() {
      return m.ironRecovery==='pending'
    },
    supplyBase: { active: () => m.ironRecovery!=='pending' &&
      (m.unlocked || m.ironRecovery==='complete' || equippedDiamond() && a.count('diamond') >= 10) },
    get nightsSheltered() {
      return m.nights || 0
    },
  }
  const f = {
    inventoryItemCount: a.count,
    inventoryCount: (names) => a.sum((n) => names.has(n)),
    plankCount: () => a.sum((n) => n.endsWith('_planks')),
    findNearestBlock: () => hasNearbyTable(a, m),
    getEdibleFoods: () => a.inventory.items.filter((i) => FOOD.test(i.name)),
    isNightShelterTime: (t) => t >= 12000 && t <= 23500,
  }
  Object.assign(f, createEquipment(rt, f))
  const progression = createProgression(rt, f)
  function snapshot({skipNightShelter = false} = {}) {
    const raw = a.count('raw_iron'),
      iron = raw + a.count('iron_ingot'),
      p = a.here()
    return {
      timeOfDay: a.status.time_of_day,
      food: a.status.food,
      position: { x: p[0], y: p[1], z: p[2] },
      nightShelterTerrain: !skipNightShelter && m.surface && Math.abs(p[1] - m.surface[1]) < 8 ? 'open' : 'covered',
      logs: a.sum((n) => LOG_NAMES.has(n)),
      planks: f.plankCount(),
      sticks: a.count('stick'),
      canCraftWoodenPick: f.plankCount() + 4 * a.sum(n=>LOG_NAMES.has(n)) >=
        3 + (a.count('stick') >= 2 ? 0 : 2) + (a.count('crafting_table') || hasNearbyTable(a, m) ? 0 : 4),
      cobblestone: a.sum((n) => STONE_DROPS.has(n)),
      hasPickaxe: !!a.tool('pickaxe'),
      hasSword: !!a.tool('sword'),
      hasIronPickaxe: /^(iron|diamond|netherite)_/.test(a.tool('pickaxe') || ''),
      iron,
      rawIron: raw,
      coal: a.count('coal'),
      charcoal: a.count('charcoal'),
      openingCoalTarget: m.openingCoalStocked ? 0 : OPENING_COAL_TARGET,
      torches: a.count('torch'),
    }
  }
  return {
    stage: options => progression.computeStage(snapshot(options)),
    gear: f,
    equippedDiamond,
  }
}
async function removeShelterBarriers(a, refuge) {
  const pieces = refuge?.placedBlocks?.length ? refuge.placedBlocks : refuge?.doorBlocks || []
  for (const {pos,item} of pieces.slice().reverse()) {
    const matches = name => name===item || item==='dirt' && (name==='grass_block' || name==='mycelium')
    if (dist(a.here(),pos) >= 4 || !matches((await a.block(pos)).name)) continue
    await a.guardedDig(pos,false)
    if (matches((await a.block(pos)).name))
      throw Object.assign(Error('临时掩体封口尚未拆除 '+pos.join(',')),{code:'dig_unconfirmed'})
  }
}

async function hasMineRoof(a, refuge) {
  if (a.status.dimension !== 'overworld' || !a.status.on_ground || a.status.in_water) return false
  const origin = a.here()
  const natural = /^(?:stone|deepslate|tuff|calcite|andesite|diorite|granite|sandstone|dirt|grass_block|podzol|clay|terracotta)$/
  const placed = new Set((refuge?.placedBlocks || refuge?.doorBlocks || []).map(piece=>piece.pos.join(',')))
  const probe = pos => placed.has(pos.join(',')) ? {name:'air'} : a.block(pos)
  async function roofAt(pos) {
    const blocks = await Promise.all([2,3,4,5,6,7].map(y=>probe(add(pos,[0,y,0]))))
    return blocks.some((block,i)=>natural.test(block.name) && natural.test(blocks[i+1]?.name))
  }
  try {
    if (!await roofAt(origin)) return false
    return (await Promise.all([[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]].map(async offset=>{
      const pos=add(origin,offset)
      const [feet,head]=await Promise.all([probe(pos),probe(add(pos,[0,1,0]))])
      if (!isDryWalkSpace(head)) return true
      if (isDryWalkSpace(feet)) return roofAt(pos)
      if (!isSafeTravelFloor(feet)) return true
      const clearance=await Promise.all([probe(add(origin,[0,2,0])),probe(add(pos,[0,2,0]))])
      return !clearance.every(isDryWalkSpace) || await roofAt(add(pos,[0,1,0]))
    }))).every(Boolean)
  } catch (error) {
    if (error.code==='not_loaded') return false
    throw error
  }
}

function deferShelter(m,origin,save,log) {
  const now=Date.now()
  const failures=(m.shelterRetry?.until>now ? m.shelterRetry.failures || 1 : 0)+1
  m.shelterRetry={origin,failures,until:now+(failures>=2 ? 90000 : 30000)}
  delete m.shelter
  save()
  log('掩体无法封闭，暂缓建造并继续原任务')
}

const shelterOffsets = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],
  [1,1,0],[-1,1,0],[0,1,1],[0,1,-1],[1,2,0],[0,2,0]]

async function shelter(a, m, save, log, { construction = false, digIfMissing = false } = {}) {
  const night = construction ? hutNight(a.status) : a.status.time_of_day >= 12000 && a.status.time_of_day <= 23500
  if (!night) {
    await removeShelterBarriers(a, m.shelter)
    delete m.shelter
    delete m.shelterRetry
    m.nights = (m.nights || 0) + 1
    save()
    return
  }
  const bed = !construction && (await a.find(['white_bed', 'red_bed', 'yellow_bed', 'blue_bed', 'brown_bed'], 16, 1))[0]
  if (bed) {
    await a.call('interact', { pos: bed.pos })
    return
  }
  if (!m.shelter) {
    const origin = a.here()
    // Build an emergency refuge around the player on verified supporting ground.
    const offsets = shelterOffsets
    const support=await Promise.all(offsets.slice(0,4).map(async offset=>{
      const target=add(origin,offset)
      const [body,floor]=await Promise.all([a.block(target),a.block(add(target,[0,-1,0]))])
      return isSafeTravelFloor(body) || isSafeTravelFloor(floor)
    }))
    if (!support.every(Boolean)) {
      deferShelter(m,origin,save,log)
      return
    }
    m.shelter = { origin, entrance: add(origin, [0, 1, -1]), offsets }
    save()
  }
  if (dist(a.here(), m.shelter.origin) > 2) {
    delete m.shelter
    save()
    return
  }
  const refuge = m.shelter
  const rejected = new Set(refuge.rejected)
  const reject = (key, reason) => {
    rejected.add(key)
    refuge.rejected = [...rejected]
    save()
    log('夜间掩体跳过站不住的墙格 ' + key + '（' + reason + '）')
  }
  for (const offset of refuge.offsets) {
    if (offset[1] > 0 && refuge.offsets.some(base =>
      base[1] === 0 && rejected.has(add(refuge.origin, base).join(',')))) break
    const pos = add(refuge.origin, offset)
    const key = pos.join(',')
    if (rejected.has(key)) continue
    if (!AIR.has((await a.block(pos)).name)) continue
    if (offset[1] === 0) {
      const floor = (await a.block(add(pos, [0,-1,0]))).name
      if (AIR.has(floor) || /^(?:water|lava|bubble_column)$/.test(floor)) {
        reject(key, '无实心墙脚')
        continue
      }
    }
    const item = a.inventory.items.find(
      (i) => STONE_DROPS.has(i.name) || i.name === 'dirt' || i.name.endsWith('_planks'),
    )
    if (!item) {
      if (a.sum((n) => LOG_NAMES.has(n))) {
        await a.ensurePlanks(4)
        return
      }
      const earth = (await a.find(['dirt', 'grass_block'], 5, 16)).find(
        (b) => dist(b.pos, m.shelter.origin) > 2.5,
      )
      if (earth) await a.guardedDig(earth.pos,true)
      else if (digIfMissing) await a.stair(a.here()[1]-1,{exploreIfBlocked:false,avoidBacktrack:true})
      else if (!construction) await a.gather('wood')
      return
    }
    try {
      await a.placeAt(item.name, pos)
    } catch (error) {
      if (error.code === 'movement_interrupted' ||
          (!recoverable.has(error.code) && error.code !== 'blocked_by_self')) throw error
      reject(key, error.code)
      continue
    }
    m.shelter.placedBlocks ??= []
    m.shelter.placedBlocks.push({ pos, item: item.name })
    if (offset[0] === 0 && offset[2] === -1 && offset[1] <= 1) {
      m.shelter.doorBlocks ??= []
      m.shelter.doorBlocks.push({ pos, item: item.name })
    }
    save()
    return
  }
  if (rejected.size) {
    await removeShelterBarriers(a, refuge)
    deferShelter(m,refuge.origin,save,log)
  }
}
async function waitForNightCover(a,m,save,log,activity) {
  if (!hutNight(a.status)) {
    await shelter(a,m,save,log,{construction:true})
    return '天亮后打开临时掩体'
  }
  const origin=a.here()
  const rationNight=m.hutSkipped && m.nether?.portalVerified && !m.nether.entry
  const rations=rationNight ? a.sum(name=>FOOD.test(name)) : 0
  if (rationNight && m.shelter && rations>=8 && diamondGradePick(a) && a.has('shield') &&
      a.inventory.armor?.feet?.name==='golden_boots' && a.status.health>=16 &&
      !(a.status.nearest_hostile?.dist<=12) && dist(origin,m.nether.portal)<=10) {
    await removeShelterBarriers(a,m.shelter)
    delete m.shelter
    save()
    return '下界口粮与装备已齐，打开临时掩体前往近处传送门'
  }
  const underground = !m.shelter?.offsets && await hasMineRoof(a,m.shelter)
  const needsRations=rationNight && rations<8
  const needsMeal=a.status.food<18 && a.status.health<20 && a.sum(name=>FOOD.test(name))
  if ((needsRations || needsMeal) && a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire) {
    let covered=false
    if (underground || m.shelter && dist(origin,m.shelter.origin)===0) {
      const shell=underground ? [] : await Promise.all(shelterOffsets.map(offset=>a.block(add(origin,offset))))
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>a.block(add(origin,[0,y,0]))))
      covered=shell.every(b=>isSafeTravelFloor(b) && blockCollisionShapes.blocks[b.name]===1) &&
        isSafeTravelFloor(floor) && isDryWalkSpace(feet) && isDryWalkSpace(head)
    }
    if (covered && needsMeal && await a.food({onlyEat:true})) return '在夜间掩体内进食回血'
    if (needsRations && (covered || !(a.status.nearest_hostile?.dist<=12)) && await a.food({stock:8,withinReach:true}))
      return '就地进食或在身边的箱炉补充下界口粮'
  }
  if (underground) return '在地下掩护中等天亮'
  if (a.status.in_water && a.leaveWater) {
    await a.leaveWater()
    return '上岸寻找夜间掩护'
  }
  if (!a.status.on_ground) return '落地后寻找夜间掩护'
  const retry=m.shelterRetry
  if (!m.shelter && retry?.until>Date.now() && dist(a.here(),retry.origin)<4) {
    await a.stair?.(a.here()[1]-1,{exploreIfBlocked:false,avoidBacktrack:true})
  } else await shelter(a,m,save,log,{construction:true,digIfMissing:m.hutSkipped})
  return activity
}
const blockedRecoverySteps = new WeakMap()
const emptyRecoveryCheck = new WeakMap()
const recoveryPickup = new WeakMap()
const recoveryFootsteps = new WeakMap()
const RECOVERY_ITEM_RADIUS = 8
const RECOVERY_VALUABLE_RADIUS = 20
const RECOVERY_TIMEOUT_MS = 480000
const RECOVERY_DROP_GRACE_MS = 90000
const ITEM_DESPAWN_MS = 300000
const nextRecoverySleep = new WeakMap()
const nextFoodStock = new WeakMap()
const nextFurnaceWork = new WeakMap()
const nextOpeningWoodStock = new WeakMap()

async function leaveHutForRecovery(a, m) {
  if (!m.hut?.complete || m.hut.planksOnly || (!m.hut.bedOmitted && !m.nether?.bedVerified)) return
  if (a.status.is_sleeping) return '在小屋睡到天亮再回收'
  const center = m.hut.center
  const current = a.here()
  const offset = current.map((coordinate, index) => coordinate - center[index])
  const inside = offset[1] === 0 && Math.abs(offset[0]) <= 1 && Math.abs(offset[2]) <= 1
  const entry = add(center, [0,0,2])
  const outside = add(center, [0,0,3])
  if (!inside && dist(current, entry) !== 0 && dist(current, outside) !== 0) return
  if (inside && hutBedtime(a.status) &&
      Date.now() >= (nextRecoverySleep.get(a) ?? 0)) {
    nextRecoverySleep.set(a, Date.now() + 12000)
    const sleep = await a.call('interact', { pos: m.nether.bed })
    if (sleep.slept) return '在小屋睡到天亮再回收'
  }
  const door = await a.block(entry)
  if (!door.name.endsWith('_door')) return
  if (dist(current, outside) === 0) {
    if (door.properties?.open) await a.call('interact', { pos: entry })
    return
  }
  const staging = add(center, [0,0,1])
  if (inside && dist(current, staging) !== 0) await a.move(staging,0)
  if (!door.properties?.open) await a.call('interact', { pos: entry })
  if (!await crossHutDoor(a, entry, outside)) return '重新对准小屋门以便回收'
  if ((await a.block(entry)).properties?.open) await a.call('interact', { pos: entry })
  return '从小屋出门回收并关门'
}

async function advanceToRecovery(a, target, {
  fullPath = false, guarded = false, avoidBacktrack = false, avoidWaterEntry = false,
} = {}) {
  const p = a.here()
  const horizontal = Math.hypot(target[0]-p[0],target[2]-p[2])
  const sensed = guarded ? (await a.call('get_entities',{types:['hostile'],radius:28})).entities : null
  if (horizontal <= 14 && (!guarded || dist(p,target) <= 8 &&
      !sensed.some(enemy => dist(enemy.pos,p) < 7 || dist(enemy.pos,target) < 7))) {
    try {
      await a.move(target,2)
      await a.refresh()
      return true
    }
    catch (error) {
      if (!fullPath || !recoverable.has(error.code) || error.code==='movement_interrupted') throw error
      await a.refresh()
      if (dist(a.here(),p)>1.5) return true
    }
  }
  if (horizontal < 1 && !guarded) return
  const dx = horizontal < 1 ? 1 : (target[0]-p[0])/horizontal
  const dz = horizontal < 1 ? 0 : (target[2]-p[2])/horizontal
  const entities = sensed ?? (await a.call('get_entities',{types:['hostile'],radius:28})).entities
  const failed = blockedRecoverySteps.get(a) ?? new Map()
  blockedRecoverySteps.set(a,failed)
  const now = Date.now()
  for (const [key,until] of failed) if (until<=now) failed.delete(key)
  const remaining=dist(p,target)
  const strides=fullPath ? [...new Set((guarded ? [7,4,2] : [13,7,4]).map(n=>Math.min(n,Math.max(2,Math.floor(horizontal)-1))))] : [13]
  let attempts = 0
  const markWetRoute = key => {
    if (!avoidWaterEntry || !a.status.in_water) return false
    failed.set(key,Date.now()+60000)
    return true
  }
  routeSteps:
  for (const stride of strides) for (const offset of [0,-7,7,-12,12]) {
    const lateral=offset*stride/13
    const x = Math.round(p[0]+dx*stride-dz*lateral)
    const z = Math.round(p[2]+dz*stride+dx*lateral)
    const blocked = entities.some(enemy => {
      if (Math.hypot(enemy.pos[0]-p[0],enemy.pos[2]-p[2])>25 || Math.abs(enemy.pos[1]-p[1])>6) return false
      const stride = [x-p[0],z-p[2]]
      const along = Math.max(0,Math.min(1,
        ((enemy.pos[0]-p[0])*stride[0]+(enemy.pos[2]-p[2])*stride[1])/(stride[0]**2+stride[1]**2)))
      return Math.hypot(enemy.pos[0]-p[0]-along*stride[0],enemy.pos[2]-p[2]-along*stride[1])<5
    })
    if (blocked) continue
    const heights = guarded && target[1] < p[1] ? [0,-1,-2,-3,-4,-5,1,2] : [0,1,-1,2,-2,3,-3]
    for (const y of heights) {
      const goal = [x,p[1]+y,z]
      const key=goal.join(',')
      if (failed.has(key) || avoidBacktrack && a.recentlyLeftStand?.(goal) ||
          fullPath && dist(goal,target)>=remaining-1) continue
      if (guarded && entities.some(enemy => dist(enemy.pos, goal) < 7)) continue
      try {
        const [beneath,feet,head] = await Promise.all([a.block([x,goal[1]-1,z]),a.block(goal),a.block([x,goal[1]+1,z])])
        if (!isSafeTravelFloor(beneath) || !isDryWalkSpace(feet) || !isDryWalkSpace(head)) continue
        if (++attempts>(fullPath ? 2 : 3)) {
          if (!guarded) return false
          break routeSteps
        }
        const receipt=await a.call('move_to',{pos:goal,range:1.2,
          timeout:fullPath ? Math.min(4000,1100+stride*190) : 4000,allow_partial:!fullPath,stop_on:['hurt','death']})
        if (receipt?.interrupted_by || receipt?.dimension_changed)
          throw Object.assign(Error('返程动作被中断'),{code:'movement_interrupted'})
        await a.refresh()
        if (markWetRoute(key)) return true
        if (fullPath ? dist(a.here(),target)<remaining-0.8 : dist(a.here(),p)>1.5) return true
      } catch (error) {
        if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
        if (fullPath) await a.refresh()
        if (markWetRoute(key)) return true
      }
      failed.set(key,Date.now()+15000)
      if (fullPath && dist(a.here(),p)>1.5) return true
    }
  }
  if (!fullPath) return a.move(target,2)
  if (!avoidWaterEntry && guarded && horizontal<=24 && Math.abs(p[1]-target[1])<=3 && a.status.health>=14 &&
      !entities.some(enemy=>dist(enemy.pos,p)<10 || dist(enemy.pos,target)<10)) {
    const goal=target.map(Math.floor)
    const [surface,above]=await Promise.all([a.block(goal),a.block(add(goal,[0,1,0]))])
    if (surface.name==='water' && AIR.has(above.name)) {
      await swimToward((endpoint,body)=>a.call(endpoint,body),target,.4,a.status)
      await a.refresh()
      if (dist(a.here(),target)<remaining-.8) return true
    }
  }
  if (guarded && target[1] < p[1] && !entities.some(enemy=>dist(enemy.pos,p)<8))
    return Boolean(await a.descendLeafPerch?.({allowShortFall:true,recoveryDrop:true}))
  return false
}

const nextWorkshopCrossing = new WeakMap()
async function crossWorkshopChannel(a, anchor) {
  const s=a.status
  if (!a.find || s.dimension!=='overworld' || s.health<18 || s.food<16 || s.in_lava || s.on_fire ||
      !s.in_water && !s.on_ground || Date.now()<(nextWorkshopCrossing.get(a)||0)) return false
  const origin=a.here()
  nextWorkshopCrossing.set(a,Date.now()+12000)
  const axis=Math.abs(anchor[0]-origin[0])>Math.abs(anchor[2]-origin[2]) ? 0 : 2
  const dir=[0,0,0]
  dir[axis]=Math.sign(anchor[axis]-origin[axis])
  if (!dir[axis]) return false
  const hits=await a.find(['water'],36,256)
  const water=new Set(hits.map(b=>b.pos.join(',')))
  let start, bank
  for (const hit of hits) {
    const surface=hit.pos
    if (Math.abs(surface[1]+1-origin[1])>1) continue
    const first=surface.map((v,i)=>v-dir[i])
    if (water.has(first.join(',')) || dist(first,origin)>7) continue
    let last=surface.map((v,i)=>v+dir[i])
    while (water.has(last.join(','))) last=last.map((v,i)=>v+dir[i])
    if (dist(first,last)<6 || dist(last,anchor)>=dist(first,anchor)-5) continue
    start=add(first,[0,1,0]);bank=add(last,[0,1,0]);break
  }
  if (!start) return false
  const length=dist(start,bank)
  if (start[1]!==bank[1] || start[0]!==bank[0] && start[2]!==bank[2] ||
      length<3 || length>36 || dist(bank,anchor)>=dist(start,anchor)-5) return false
  const along=p=> Math.max(0,Math.min(1,bank.reduce((sum,v,i)=>sum+(p[i]-start[i])*(v-start[i]),0)/length**2))
  const onChannel=p=>dist(p,start.map((v,i)=>v+(bank[i]-v)*along(p)))<2.2
  if (s.in_water ? !onChannel(a.here()) : dist(a.here(),start)>7) return false
  const now=Date.now()
  try {
    const count=Math.ceil(length)
    const channel=Array.from({length:count-1},(_,i)=>start.map((v,j)=>Math.round(v+(bank[j]-v)*(i+1)/count)))
    const stand=async p=>{
      const [floor,feet,head]=await Promise.all([-1,0,1].map(y=>a.block(add(p,[0,y,0]))))
      return isSafeTravelFloor(floor)&&isDryWalkSpace(feet)&&isDryWalkSpace(head)
    }
    const open=await Promise.all(channel.map(async p=>{
      const [surface,air]=await Promise.all([a.block(add(p,[0,-1,0])),a.block(p)])
      return surface.name==='water' && isDryWalkSpace(air)
    }))
    if (!open.every(Boolean) || !await stand(start) || !await stand(bank)) return false
    const {entities}=await a.call('get_entities',{types:['hostile'],radius:48})
    if (entities.length>=40 || entities.some(foe=>dist(foe.pos,start.map((v,i)=>v+(bank[i]-v)*along(foe.pos)))<10))
      return false
    if (!s.in_water && dist(a.here(),start)>0) {
      const move=await a.call('move_to',{pos:start,range:0,timeout:3000,stop_on:['hurt','death']})
      if (move.interrupted_by || move.dimension_changed)
        throw Object.assign(Error('前往水道入口时被中断'),{code:'movement_interrupted'})
      await a.refresh()
      const reached=dist(a.here(),start)===0
      if (reached) nextWorkshopCrossing.delete(a)
      return reached
    }
    nextWorkshopCrossing.set(a,now+20000)
    const landed=await swimToward((endpoint,body)=>a.call(endpoint,body),bank,.5,s)
    await a.refresh()
    return landed || a.status.in_water && dist(a.here(),bank)<dist(s.pos,bank)-1
  } catch (error) {
    if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    nextWorkshopCrossing.set(a,now+20000)
    return false
  }
}

async function rebuildLateEquipment(a,m,save,log) {
  const woodOptions={rearmingWood:true}
  if (a.status.in_water && await a.leaveWater?.()) return '先上岸再整备装备'
  if (a.here()[1]<m.anchor[1]-3 && !a.tool('pickaxe') && await hasMineRoof(a)) {
    await climbBackForSupplies(a,m,save,log)
    return '沿已走矿道回地面整备'
  }
  const nearBase = dist(a.here(),m.anchor) <= 8
  if (a.tool('pickaxe') === 'wooden_pickaxe') {
    if (a.sum(name=>STONE_DROPS.has(name)) < 3) {
      if (!await a.gatherNearby?.('stone',{recoverDrops:true})) await a.gather('stone')
      return '采集圆石升级应急木镐'
    }
    if (await a.ensureSticks(2,woodOptions) && await a.station('crafting_table',woodOptions)) await a.craft('stone_pickaxe')
    return '制作应急石镐'
  }
  const sword=a.tool('sword')
  const item = !a.tool('pickaxe') ? ['diamond_pickaxe',3,2] :
    !sword || sword==='wooden_sword' ? ['stone_sword',0,1] : null
  if (item) {
    const [name,diamonds,sticks] = item
    if (!await a.ensureSticks(sticks,woodOptions)) return '补充装备制作木棍'
    const checkStorage = Date.now()>=(nextRearmStorage.get(a) || 0)
    const localWood=a.sum(name=>name.endsWith('_planks'))+4*a.sum(name=>LOG_NAMES.has(name))
    if (!nearBase && checkStorage && diamonds && m.diamondsBanked >= diamonds && a.count('diamond') < diamonds &&
        localWood < (a.count('crafting_table') ? 3 : 7)) {
      await advanceToRecovery(a,m.anchor)
      return '回基地补齐丢失的装备'
    }
    if (diamonds && a.count('diamond')<diamonds) {
      if (nearBase && checkStorage && !await a.takeStored?.('diamond',diamonds))
        nextRearmStorage.set(a,Date.now()+60000)
      if (a.count('diamond')<diamonds) {
        if (await a.ensurePlanks(3,woodOptions) && await a.station('crafting_table',woodOptions) &&
            await a.ensurePlanks(3,woodOptions))
          await a.craft('wooden_pickaxe')
        return '制作失装后的应急工具'
      }
    }
    if (name==='stone_sword' && a.sum(block=>STONE_DROPS.has(block))<2) {
      if (!await a.gatherNearby?.('stone',{recoverDrops:true})) await a.gather('stone')
      return '为应急石剑采两块圆石'
    }
    if (await a.station('crafting_table',woodOptions)) await a.craft(name)
    return name==='stone_sword' ? '制作应急石剑' : '用备用钻石重做钻石镐'
  }
  delete m.rearm
  nextRearmStorage.delete(a)
  save()
  log('剑和镐已重新整备')
  return '剑镐已补齐，继续施工'
}

async function restoreShield(a, m, save, log) {
  if (a.inventory.offhand?.name === 'shield') return null
  if (a.count('shield')) {
    await a.equip('shield', 'off-hand')
    return '装备盾牌'
  }
  if (!(m.unlocked || /^(iron|diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || ''))) return null
  const nearBase = m.anchor && dist(a.here(), m.anchor) <= 12
  if (nearBase && await a.takeStored?.('shield', 1)) {
    await a.equip('shield', 'off-hand')
    return '装上基地的备用盾牌'
  }
  if (a.count('iron_ingot') || nearBase && await a.takeStored?.('iron_ingot', 1)) {
    const planks = a.sum(name => name.endsWith('_planks'))
    const wood = planks + 4 * a.sum(name => LOG_NAMES.has(name))
    const hasTable = a.count('crafting_table') || hasNearbyTable(a, m)
    if (!m.unlocked && wood < 6 + (hasTable ? 0 : 4)) {
      const time = Date.now()
      if (!m.shelter && m.surface && a.status.dimension==='overworld' &&
          a.here()[1]>=m.surface[1]-6 && time>=(nextShieldSupply.get(a)||0)) {
        nextShieldSupply.set(a,time+12000)
        if (await a.gather('wood')) return '先采木材制作失去的盾牌'
      }
      return null
    }
    if (m.unlocked && m.surface && a.status.dimension==='overworld' && wood < 6 + (hasTable ? 0 : 4)) {
      const level=a.here()[1]
      if (level<m.surface[1]-6 && (level<50 || await hasMineRoof(a))) {
        await returnForToolWood(a,m,save,log,{shortClimb:true})
        return '沿矿道返回补充盾牌用木材'
      }
      await a.gather('wood',{rearmingWood:true,minY:level-2})
      return '补充盾牌用木板'
    }
    if (!await a.ensurePlanks(6)) return '补充盾牌用木板'
    if (!await a.station('crafting_table')) return '准备盾牌用工作台'
    if (a.sum(name=>name.endsWith('_planks'))<6 && !await a.ensurePlanks(6)) return '补充盾牌用木板'
    await a.craft('shield')
    await a.equip('shield', 'off-hand')
    await a.refresh()
    if (a.inventory.offhand?.name === 'shield') log('盾牌缺失，已补做并核对副手')
    return '补做并装备盾牌'
  }
  // Let the existing furnace step finish an outstanding batch before loading another one.
  if (!m.unlocked || m.furnace) return null
  if (a.count('raw_iron')) {
    const fuel = a.inventory.items.find(item => /^(?:coal|charcoal|.*_planks)$/.test(item.name))
    if (fuel) await a.smelt('raw_iron', fuel.name, 1)
    else await a.ensurePlanks(1)
    return '准备并熔炼盾牌用的铁'
  }
  if (a.status.dimension === 'overworld' && /^(stone|copper|iron|diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '') &&
      (!m.rearm || a.tool('sword')) && Date.now() >= (nextShieldSupply.get(a) || 0)) {
    nextShieldSupply.set(a, Date.now() + 12000)
    if (await a.gatherNearby?.('iron', { recoverDrops: true })) return '采集盾牌所需的铁'
    if (nearBase) {
      await a.gather('iron', { recoverDrops: true })
      return '寻找盾牌所需的铁'
    }
  }
  return null
}

function lowDurability(item) {
  const max=equipmentData[item?.name]?.maxDurability
  if (!max) return false
  const threshold = Math.ceil(max/10)
  const reserve = item.name.endsWith('_pickaxe') ? threshold : Math.min(96,threshold)
  const remaining = Array.isArray(item.durability) ? item.durability[0] : max-(item.durability_used ?? 0)
  return remaining<=reserve
}

async function returnForToolWood(a,m,save,log,{shortClimb=false}={}) {
  const journal = process.env.MC_NMO_RETURN_JOURNAL
  if (!journal) return a.stair(m.surface[1])
  const route=m.woodReturn ??= {}
  await followRecordedExit(a,route,m.surface,save,log,journal,'已回到可补充木材的地表',
    {allowLocalSurface:true,shortClimb,handDigAroundWater:shortClimb})
  if (route.reachedBuildSurface) {
    m.surface=route.surface
    delete m.woodReturn
    save()
  }
}

async function prepareWornGearMaterials(a,m,save,log) {
  const tools=(m.unlocked ? ['pickaxe','sword','axe','shovel','hoe'] : ['pickaxe'])
    .map(type=>a.inventory.items.find(item=>item.name===a.tool(type)))
  const equipped=m.unlocked ? [...Object.values(a.inventory.armor || {}),a.inventory.offhand] : []
  const worn=[...tools,...equipped].filter(item=>lowDurability(item) &&
    !a.inventory.items.some(spare=>spare!==item && spare.name===item.name && !lowDurability(spare)))
  const needsDiamondPick = worn.some(item=>item.name==='diamond_pickaxe') ||
    a.tool('pickaxe')==='iron_pickaxe' && m.wornGearMaterials?.split(',').includes('diamond_pickaxe')
  const needsIronPick = !diamondGradePick(a) && (worn.some(item=>item.name==='iron_pickaxe') ||
    !a.count('iron_pickaxe') && m.wornGearMaterials?.split(',').includes('iron_pickaxe'))
  const trip=wornPickReturn.get(a) || {stalls:0,until:0}
  const recoveryPick=m.ironRecovery==='pending' && needsIronPick &&
    ironGrade(a.tool('sword')) && a.inventory.offhand?.name==='shield' &&
    ['head','chest','legs','feet'].every(slot=>ironGrade(a.inventory.armor?.[slot]?.name))
  const recoveryDepot=recoveryPick && a.count('diamond')<3 && trip.until<=Date.now() &&
    a.findStoredSupply?.('diamond',3-a.count('diamond'),128)
  const needsStonePick = m.unlocked && worn.some(item=>item.name==='stone_pickaxe')
  const replacement = needsDiamondPick || recoveryDepot || recoveryPick && a.count('diamond')>=3
    ? ['diamond_pickaxe','diamond','钻石镐'] :
    needsIronPick ? ['iron_pickaxe','iron_ingot','铁镐'] :
    needsStonePick ? ['stone_pickaxe','stone','石镐'] : undefined
  const count = item=>item==='stone'?a.sum(name=>STONE_DROPS.has(name)):
    item==='planks'?a.sum(name=>name.endsWith('_planks')):a.count(item)
  const needed={}
  for (const item of worn) {
    const [material,type]=item.name.split('_')
    const ingredient=gearMaterial[material]
    if (ingredient && gearCosts[type]) {
      needed[ingredient]=(needed[ingredient] || 0)+gearCosts[type]
      if (tools.includes(item)) needed.stick=(needed.stick || 0)+(['shovel','sword'].includes(type)?1:2)
    } else if (item.name==='shield') {
      needed.iron_ingot=(needed.iron_ingot || 0)+1
      needed.planks=(needed.planks || 0)+6
    }
  }
  if (replacement) {
    const [pickaxe,ingredient,label]=replacement
    needed[ingredient] = Math.max(3,needed[ingredient] || 0)
    needed.stick = Math.max(2,needed.stick || 0)
    if (count(ingredient)>=3) {
      const tableWood = a.sum(name=>name.endsWith('_planks')) + 4*a.sum(name=>LOG_NAMES.has(name))
      if (a.count('stick')<2) {
        if (tableWood<2 && m.surface && a.here()[1]<m.surface[1]-6) {
          await returnForToolWood(a,m,save,log,{shortClimb:true})
          return '沿原矿道回地表补备用镐所需木材'
        }
        await a.ensureSticks(2)
        return '为低耐久装备预备材料 stick '+a.count('stick')+'/2'
      }
      if (m.anchor && a.here()[1]<m.anchor[1]-3 && !hasNearbyTable(a,m) &&
          !a.count('crafting_table') && (tableWood<4 || a.inventory.empty_slots===0)) {
        await climbBackForSupplies(a,m,save,log)
        return '材料已齐，沿矿道回工作台补做'+label
      }
      const previousTable = m.crafting_table
      if (!await a.station('crafting_table')) return '准备补做'+label+'用的工作台'
      await a.craft(pickaxe)
      if (pickaxe==='diamond_pickaxe') wornPickReturn.delete(a)
      if (m.crafting_table && m.crafting_table!==previousTable) await a.reclaim('crafting_table')
      return '已补做一把'+label
    }
  }
  const details=Object.entries(needed)
  const next=replacement ? [replacement[1],needed[replacement[1]]] : details.find(([item,amount])=>count(item)<amount)
  if (!next) {
    if (m.wornGearMaterials) {
      delete m.wornGearMaterials
      save()
      log('低耐久装备的备用材料已备齐')
    }
    return null
  }
  const names=[...new Set([...worn.map(item=>item.name),...(needsIronPick?['iron_pickaxe']:[]),
    ...(replacement?[replacement[0]]:[])])].join(',')
  if (m.wornGearMaterials!==names) {
    m.wornGearMaterials=names
    save()
    log('开始为低耐久装备备料 '+names)
  }
  const [item,amount]=next
  if (item==='stick') await a.ensureSticks(amount)
  else if (item==='planks') await a.ensurePlanks(amount)
  else if (item==='stone') await a.gather('stone',{nearby:true})
  else if (!await a.takeStored?.(item,amount)) {
    const hasBankedPickMaterials = needsDiamondPick && m.anchor && m.diamondsBanked>=3-count(item)
    if (item==='diamond' && count(item)<3 && (recoveryDepot || hasBankedPickMaterials)) {
      const depot=recoveryDepot?.pos ?? add(m.anchor,depotStorageOffset)
      const origin=a.here()
      const start=dist(origin,depot)
      if (start>3) {
        if (trip.until>Date.now()) return '暂缓回库寻路，等待重新规划补镐返程'
        const climbing = recoveryDepot ? origin[1]<depot[1]-4 && await hasMineRoof(a) :
          !trip.reachedSurface && (origin[1]<depot[1]-4 || await hasMineRoof(a))
        try {
          if (recoveryDepot && climbing)
            await returnForToolWood(a,m,save,log,{shortClimb:true})
          else if (recoveryDepot && hutNight(a.status))
            return waitForNightCover(a,m,save,log,'夜间在掩体等天亮，再回库取钻石')
          else if (climbing)
            trip.reachedSurface=Boolean(await climbBackForSupplies(a,m,save,log,{allowLocalSurface:true}))
          else await a.move(depot,2)
        } catch (error) {
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
        }
        await a.refresh()
        const here=a.here()
        const bestHeight=Math.max(origin[1],trip.bestHeight ?? origin[1])
        const progressed=dist(here,depot)<start-.5 || climbing && here[1]>bestHeight
        trip.bestHeight=Math.max(bestHeight,here[1])
        trip.stalls=progressed ? 0 : trip.stalls+1
        if (trip.stalls>=3) { trip.stalls=0; trip.until=Date.now()+(hasBankedPickMaterials?5000:60000) }
        wornPickReturn.set(a,trip)
        return '沿原路回基地取备用钻石补镐'
      }
      if (recoveryDepot) {
        wornPickReturn.set(a,{stalls:0,until:Date.now()+60000})
        return '库内钻石暂不可取，重新选择补镐材料'
      }
    }
    const raw=item==='diamond'?null:'raw_'+gearOre[item]
    if (raw && a.count(raw)>=amount-count(item)) {
      const fuel=['coal','charcoal'].find(name=>a.count(name)) ??
        a.inventory.items.find(stack=>stack.name.endsWith('_planks'))?.name
      if (fuel) await a.smelt(raw,fuel,amount-count(item))
      else await a.gather('coal')
    } else {
      if (raw==='raw_iron' && !/^(stone|copper|iron|diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '')) {
        const benchPlanks=a.count('crafting_table') || hasNearbyTable(a,m) ? 0 : 4
        const sticksPlanks=a.count('stick')>=2 ? 0 : 2
        const pickPlanks=a.tool('pickaxe') ? 0 : 3
        const wood=a.sum(name=>name.endsWith('_planks'))+4*a.sum(name=>LOG_NAMES.has(name))
        if (wood<benchPlanks+sticksPlanks+pickPlanks && m.surface && a.here()[1]<m.surface[1]-6) {
          await returnForToolWood(a,m,save,log,{shortClimb:true})
          return '没有可采铁的镐，沿原矿道回地表补工具'
        }
        return null
      }
      await a.gather(gearOre[item],{recoverDrops:true})
    }
  }
  return '为低耐久装备预备材料 '+item+' '+count(item)+'/'+amount
}

function setRecoverySite(m, site) {
  m.recovery = site?.pos
  m.recoveryDimension = site?.dimension
  m.recoveryUntil = site?.until
  m.recoveryTrailAt = site ? site.until-RECOVERY_TIMEOUT_MS : undefined
  m.recoveryPriority = Boolean(site)
  delete m.recoveryDeaths
  delete m.recoveryPrepUntil
  delete m.recoveryGraceUntil
}

function finishRecoverySite(m, now = Date.now()) {
  const pending = (m.recoveryQueue || []).filter(site => site.until > now)
  setRecoverySite(m, pending.shift())
  if (pending.length) m.recoveryQueue = pending
  else delete m.recoveryQueue
  if (!m.recovery && m.recoveringDiamondGear) {
    delete m.recoveringDiamondGear
    m.ironRecovery = 'pending'
    delete m.ironRecoveryPickVerified
    delete m.ironRecoveryWoodRestock
    delete m.rearm
  }
}

function recoveryRank(entity) {
  const name = itemName(entity)
  if (/^(?:diamond|ancient_debris|netherite_scrap|netherite_ingot)$/.test(name)) return 3
  if (/^(?:diamond_|netherite_|shield$)/.test(name)) return 2
  return /^(?:(?:stone|copper|iron)_(?:pickaxe|sword|axe)|.*_(?:wool|bed)|glass)$/.test(name) ? 1 : 0
}

function isRecoveryDrop(entity, site) {
  if (/^(?:dirt|coarse_dirt|rooted_dirt|leaf_litter|.*_sapling)$/.test(itemName(entity))) return false
  const distance = dist(entity.pos, site)
  return distance < RECOVERY_ITEM_RADIUS || (distance <= RECOVERY_VALUABLE_RADIUS && recoveryRank(entity) > 0)
}

async function keepExpiredRecovery(a,m,now) {
  if (!m.recovery || (m.recoveryDimension && m.recoveryDimension!==a.status.dimension)) return false
  if (m.recoveryGraceUntil>now) return true
  const deadline=m.recoveryUntil+RECOVERY_DROP_GRACE_MS
  if (now>=deadline) return false
  const near=dist(a.status.pos,m.recovery)
  if (near>12) {
    if (a.status.dimension!=='overworld') return false
    try {
      await a.block(m.recovery.map(Math.floor))
      return false
    } catch (error) {
      if (error.code!=='not_loaded') throw error
    }
  } else {
    const {entities}=await a.call('get_entities',{types:['item'],radius:Math.ceil(near)+RECOVERY_VALUABLE_RADIUS})
    if (!entities.some(entity=>recoveryRank(entity)>0 && isRecoveryDrop(entity,m.recovery))) return false
  }
  m.recoveryGraceUntil=deadline
  return true
}

async function recoveryDropsGone(a,m) {
  const now=Date.now(), near=dist(a.status.pos,m.recovery)
  const diedAt=m.recoveryTrailAt ?? m.recoveryUntil-RECOVERY_TIMEOUT_MS
  if (near>24 || !Number.isFinite(diedAt) || now-diedAt<ITEM_DESPAWN_MS) {
    emptyRecoveryCheck.delete(a)
    return false
  }
  try {
    const block=await a.block(m.recovery.map(Math.floor))
    if (!block?.name) {
      emptyRecoveryCheck.delete(a)
      return false
    }
    const {entities}=await a.call('get_entities',{types:['item'],radius:Math.ceil(near)+RECOVERY_VALUABLE_RADIUS})
    if (entities.length>=40 || entities.some(item=>isRecoveryDrop(item,m.recovery))) {
      emptyRecoveryCheck.delete(a)
      return false
    }
  } catch (error) {
    emptyRecoveryCheck.delete(a)
    if (error.code!=='not_loaded') throw error
    return false
  }
  const key=[a.status.dimension,diedAt,...m.recovery].join(',')
  const previous=emptyRecoveryCheck.get(a)
  if (previous?.key===key && now-previous.at>=1000) {
    emptyRecoveryCheck.delete(a)
    return true
  }
  if (previous?.key!==key) emptyRecoveryCheck.set(a,{key,at:now})
  return false
}

async function eatEmergencyFood(a) {
  const item=a.inventory.items.find(stack=>FOOD.test(stack.name))?.name
  if (!item) return false
  await a.call('use_item',{item,stop_on:['hurt','death']})
  return true
}

function deferFurnace(m) {
  const deferred=m.workshopFurnacesToRecover ??= []
  if (!deferred.some(pos=>dist(pos,m.furnace)===0)) deferred.push(m.furnace)
  delete m.furnace
  delete m.furnaceLoaded
  delete m.furnaceReturn
  if (m.pickup?.item==='furnace') delete m.pickup
}

async function followFoodSupplyExit(a,m,save,log) {
  const journal=process.env.MC_NMO_RETURN_JOURNAL
  if (!journal || !m.surface || a.status.dimension!=='overworld' || !a.status.on_ground ||
      a.status.in_water || a.status.in_lava || a.status.on_fire) return null
  const y=a.here()[1]
  if (!m.foodSupplyReturn && (y>=m.surface[1] || y>=60 &&
      await refugeExitOpen(a.here(),a.block,{allowCanopy:true}) && await hasSurfaceStep(a,a.here()))) return null
  if (!m.foodSupplyReturn && y<60 && await a.food({exploreIfMissing:false})) return '就地补给矿道口粮'
  const route=m.foodSupplyReturn ??= {}
  await followRecordedExit(a,route,m.surface,save,log,journal,'已沿矿道出洞补食',
    {allowLocalSurface:true,shortClimb:true,allowCanopy:true,exploreIfBlocked:false,requireSurfaceStep:true})
  if (!route.reachedBuildSurface) return '缺少口粮，沿已走矿道出洞'
  delete m.foodSupplyReturn
  save()
  return null
}

async function runStep(a, m, save, plan, log, expeditionStep, chooseScoringTask, trialAfterHut) {
  const trip=m.nether?.harvestTrip
  if (trialAfterHut && trip?.pickCrafted && !trip.done && !trip.surfacedWithGold && !m.wallEscape &&
      !m.rearm && !m.recoveryPriority && a.status.dimension==='overworld' && m.anchor &&
      a.here()[1]<m.anchor[1]-8 && a.count('raw_gold')+a.count('gold_ingot')>=4) {
    m.wallEscape={purpose:'netherSupplies',target:m.anchor}
    save()
  }
  if (m.wallEscape && a.status.dimension==='overworld') return wallEscapeStep(a,m,save)
  if (m.rejoinRefuge) return refugeStep(a,m,save,log)
  // Keep chamber excavation in its protected corridor even when roaming combat
  // or supply navigation would normally replace an underground movement goal.
  if (m.wallMining && expeditionStep && m.nether?.hutTrial?.copper &&
      (!m.nether.trialAchievement || !m.nether.trialWheat?.reachedBuildSurface) &&
      !m.recoveryPriority && !m.rearm && a.status.dimension==='overworld' &&
      a.here()[1]<m.nether.hutTrial.surface[1]-3 &&
      Math.hypot(a.here()[0]-m.nether.hutTrial.pos[0],a.here()[2]-m.nether.hutTrial.pos[2])<200) {
    if (a.status.in_lava || a.status.on_fire) {await a.safety(); return '脱离火焰与熔岩'}
    if (a.status.in_water) {await a.leaveWater(); return '回到干燥的岩壁落脚点'}
    if (a.status.health<12) {m.rejoinRefuge={};save();return refugeStep(a,m,save,log)}
    return expeditionStep(a,m,save)
  }
  if (a.status.dimension==='overworld' && m.portalHutTask==='return' && m.nether.entry && m.nether.portalVisitVerified) {
    m.portalHutTask='build'
    m.hutSkipped=false
    save()
    log('已返回主世界，转入指定的小屋施工任务')
  }
  usePlankWalls(m,save)
  if (m.portalHutTask==='build' && m.hut?.complete) {
    m.portalHutTask='done'
    save()
    log('指定的小屋施工任务已完成')
  }
  const baseReady = m.hut?.complete || m.hutSkipped
  if (a.status.is_sleeping) return '在床上等天亮'
  if (!m.surface) {
    m.surface = a.here()
    save()
  }
  if (!m.diamondArmorReached && plan.equippedDiamond()) {
    m.diamondArmorReached = true
    save()
  }
  if (m.ironRecovery==='complete' && !m.ironRecoveryPickVerified) {
    m.ironRecovery='pending'
    save()
  }
  const death = a.status.last_death
  const dimension = a.status.dimension
  const lava=m.nether?.lavaExposure
  const matchingLava=death?.t && lava && death.t>=lava.at && death.t-lava.at<5500 &&
    Array.isArray(death.pos) && dist(death.pos,lava.pos)<5
  const recordedLavaDeath=!death?.t && m.death && lava && m.death>=lava.at && m.death-lava.at<5500
  const lavaDeathAt=matchingLava ? death.t : recordedLavaDeath ? m.death : undefined
  if (lavaDeathAt && !m.nether.dryLavaRecovery && dimension==='the_nether' &&
      dist(a.here(),lava.pos)<28) {
    const {entities}=await a.call('get_entities',{types:['item'],radius:32})
    for (const drop of entities) {
      if (!/^(?:minecraft:)?(?:diamond|netherite|iron)_(?:helmet|boots|leggings|chestplate|pickaxe|sword)(?:x\d+)?$/.test(drop.item) ||
          !drop.pos || dist(drop.pos,lava.pos)>12) continue
      const pos=drop.pos.map(Math.floor)
      const [feet,floor]=await Promise.all([a.block(pos),a.block(add(pos,[0,-1,0]))])
      if (!isDryWalkSpace(feet) || !isSafeTravelFloor(floor)) continue
      m.nether.dryLavaRecovery={pos,death:lavaDeathAt}
      save()
      break
    }
  }
  if (lavaDeathAt && lavaDeathAt===m.death && m.diamondArmorReached && !m.ironRecovery && !m.recovery &&
      (!death?.dimension || death.dimension==='the_nether') && !ironEquipmentReady(a)) {
    m.recoveringDiamondGear=true
    finishRecoverySite(m)
    save()
  }
  if (death?.t && death.t !== m.death) {
    m.death = death.t
    const deathDimension=death.dimension || m.lastActiveDimension || dimension
    const lostInLava=deathDimension==='the_nether' && matchingLava
    const valuable = !!m.wasArmed && !lostInLava
    if (m.recoveryPriority && m.recovery && m.recoveryUntil>death.t) {
      m.recoveryDeaths = (m.recoveryDeaths || 0) + 1
      delete m.recoveryPrepUntil
    }
    if (lostInLava && m.wasArmed) {
      delete m.recovery
      delete m.recoveryPriority
      delete m.recoveryDimension
      delete m.recoveryUntil
      delete m.recoveryQueue
      if (m.diamondArmorReached) m.recoveringDiamondGear=true
      else m.rearm=true
      log(m.nether.dryLavaRecovery?.death===death.t ? '先补齐装备，再检查已记录的干地掉落点' :
        '上次生命结束于已观测的岩浆位置，返回基地补齐装备')
    }
    const now = Date.now()
    if (!m.recoveryPriority || (now >= m.recoveryUntil && !await keepExpiredRecovery(a,m,now)))
      finishRecoverySite(m, now)
    if (valuable) {
      if (m.diamondArmorReached || m.unlocked && !m.ironRecovery) m.recoveringDiamondGear = true
      const site = {pos:death.pos, dimension:deathDimension, until:death.t+RECOVERY_TIMEOUT_MS}
      if (!m.recovery) setRecoverySite(m, site)
      else if (m.recoveryDimension === site.dimension && dist(m.recovery,site.pos)<4) {
        m.recoveryUntil = Math.max(m.recoveryUntil,site.until)
      } else {
        m.recoveryQueue = [...(m.recoveryQueue || []).filter(other=>other.until>now &&
          (other.dimension!==site.dimension || dist(other.pos,site.pos)>=4)),site].slice(-3)
        log('记下新的装备掉落点，保留原回收目标 '+site.pos.join(','))
      }
    }
    m.wasArmed = false
    delete m.wornGearMaterials
    delete m.shelter
    save()
  }
  const dryLavaRecovery=m.nether?.dryLavaRecovery
  if (dryLavaRecovery && !dryLavaRecovery.started && !m.recovery &&
      (dryLavaRecovery.awaitingGear || dryLavaRecovery.death===m.death) &&
      dimension==='the_nether' && m.ironRecovery==='complete' && ironEquipmentReady(a,{nether:true}) && diamondGradePick(a)) {
    setRecoverySite(m,{pos:dryLavaRecovery.pos,dimension,until:Date.now()+RECOVERY_TIMEOUT_MS})
    dryLavaRecovery.started=true
    save()
  }
  if (dimension==='the_nether' && m.recoveryPriority && m.recoveryDimension===dimension &&
      m.nether?.entry && m.nether.debris && !m.nether.storedDebris) {
    if (a.count('ancient_debris')) {
      setRecoverySite(m)
      delete m.recoveryQueue
      delete m.recoveringDiamondGear
      delete m.nether.objective
      m.nether.returning=true
      save()
      log('远古残骸已核实入包，停止搜寻其余掉落并撤回')
      return '带回拾获的远古残骸'
    }
    const latest = m.recoveryQueue?.findLast(site=>site.dimension===dimension &&
      site.until>Math.max(m.recoveryUntil,Date.now()))
    if (latest) {
      m.recoveryQueue=[...m.recoveryQueue.filter(site=>site!==latest),
        {pos:m.recovery,dimension,until:m.recoveryUntil}]
      setRecoverySite(m,latest)
      save()
      log('下界回收先检查最近一次遗物掉落点 '+latest.pos.join(','))
    }
  }
  if (m.recovery && dimension==='the_nether' && (!m.recoveryDimension || m.recoveryDimension===dimension) &&
      dist(a.here(),m.recovery)<48) {
    const drop=m.recovery.map(Math.floor)
    const feet=await a.block(drop).catch(error=>{
      if (error.code==='not_loaded') return null
      throw error
    })
    if (feet?.name==='lava') {
      setRecoverySite(m)
      m.rearm=true
      if (m.nether) {m.nether.returning=true;delete m.nether.objective}
      save()
      log('掉落坐标已核实在岩浆中 '+drop.join(','))
      return '岩浆中的装备无法安全回收，先返回基地'
    }
  }
  if (m.recoveryPriority && m.recoveryDimension==='the_nether' && m.nether?.entry &&
      (dimension==='overworld' || dimension==='the_nether') &&
      (!ironEquipmentReady(a,{nether:true}) || !diamondGradePick(a))) {
    const latest = m.recoveryQueue?.findLast(site=>site.dimension==='the_nether' &&
      site.until>Math.max(m.recoveryUntil,Date.now()))
    const site=latest ?? {pos:m.recovery,until:m.recoveryUntil}
    m.nether.dryLavaRecovery={pos:site.pos,death:site.until-RECOVERY_TIMEOUT_MS,awaitingGear:true}
    delete m.recoveryQueue
    m.recoveringDiamondGear=true
    finishRecoverySite(m)
    m.nether.returning=dimension==='the_nether'
    delete m.nether.objective
    save()
    log('下界遗物坐标已保留，先补齐铁装、盾牌和钻石镐')
    return '先补齐下界回收装备'
  }
  if (dimension && m.lastActiveDimension!==dimension) {
    m.lastActiveDimension=dimension
    save()
  }
  const carryingDiamondTools = m.unlocked && a.inventory.items.some(item=>/^(?:diamond|netherite)_(?:pickaxe|sword)$/.test(item.name))
  const carriedRecoveryGear=m.recoveryPriority && [...a.inventory.items,...Object.values(a.inventory.armor || {}),a.inventory.offhand]
    .some(item=>/^(?:(?:diamond|netherite)_(?:helmet|chestplate|leggings|boots)|shield)$/.test(item?.name || ''))
  const carryingConstructionTools = m.unlocked && m.hut?.prepared && !m.hut.complete &&
    dimension==='overworld' && dist(a.here(),m.hut.center)<=32 &&
    /^(?:stone|copper|iron|diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '') &&
    /^(?:stone|copper|iron|diamond|netherite)_sword$/.test(a.tool('sword') || '')
  const carryingConstructionMaterials = m.unlocked && m.hut && !m.hut.complete && a.inventory.items.some(item=>
    m.needed==='bed' && (item.name.endsWith('_bed') || item.name.endsWith('_wool') && item.count>=3) ||
    m.needed==='glass' && item.name==='glass')
  const carryingIronRecoveryTools = m.ironRecovery==='pending' &&
    (a.inventory.offhand?.name==='shield' || a.count('shield')>0) &&
    /^(?:iron|diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '')
  if (!m.wasArmed && (carriedRecoveryGear || carryingIronRecoveryTools || carryingDiamondTools ||
      carryingConstructionTools || carryingConstructionMaterials ||
      plan.equippedDiamond() || a.tool('sword') && a.tool('pickaxe') &&
      Object.values(a.inventory.armor || {}).filter(item => item?.name).length >= 3)) {
    m.wasArmed = true
    save()
  }
  if (m.recoveryPriority) {
    if (a.count('shield') && !a.inventory.offhand) {
      await a.equip('shield','off-hand')
      return '立即装备拾回的盾牌'
    }
    const canEquip=!a.status.in_water && !a.status.in_lava && !a.status.on_fire &&
      (a.status.health>=14 || !(a.status.nearest_hostile?.dist<=4))
    for (const [slot,kind] of canEquip ? ARMOR_SLOTS : []) {
      const equipped=slot==='torso'?'chest':slot
      const recovered=['netherite','diamond','iron']
        .map(tier=>tier+'_'+kind).find(item=>a.count(item))
      if (recovered && !a.inventory.armor?.[equipped]) {
        await a.equip(recovered,slot)
        return '立即穿回 '+recovered
      }
    }
    const diamondKit = plan.equippedDiamond() &&
      /^(diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '') &&
      /^(diamond|netherite)_sword$/.test(a.tool('sword') || '') &&
      a.inventory.offhand?.name === 'shield'
    const returnedIronKit = m.ironRecovery==='complete' && ironEquipmentReady(a) && diamondGradePick(a)
    const restored=diamondKit || returnedIronKit
    if (restored) {
      delete m.recovery
      delete m.recoveryDimension
      delete m.recoveryPriority
      delete m.recoveryUntil
      delete m.recoveryQueue
      delete m.recoveringDiamondGear
      save()
      log('护甲、剑、钻石级镐和盾均核实拾回，恢复原任务')
      return '装备已拾回，恢复施工'
    }
  }
  const currentPick = a.tool('pickaxe')
  if (m.unlocked && m.anchor && !m.recoveryPriority && !m.rearm && m.ironRecovery!=='pending' &&
      (!a.tool('sword') || !currentPick || currentPick === 'wooden_pickaxe')) {
    m.rearm = true
    save()
  }
  if (expeditionStep && dimension==='the_nether' && (a.status.in_lava || a.status.on_fire))
    return expeditionStep(a,m,save)
  const unprotected = m.unlocked && !a.has('shield') &&
    Object.values(a.inventory.armor || {}).filter(item=>item?.name).length<2
  if (await a.safety({recovering:!!(m.recoveryPriority || m.rearm || unprotected)}))
    return a.retreating ? '持续撤离直到脱战' : '应对附近危险'
  if (expeditionStep && m.nether?.chestReturn && dimension==='overworld' &&
      !m.recoveryPriority && !m.rearm) {
    if (a.status.food<18 && await a.food({onlyEat:true})) return '合金护甲任务途中补充饱食'
    return expeditionStep(a,m,save)
  }
  if (trialAfterHut && expeditionStep && m.nether?.trialAchievement && m.nether.trialWheat?.reachedBuildSurface &&
      !m.nether.harvestTrip?.done && !m.recoveryPriority && !m.rearm) {
    if (a.status.food<18 && await a.food({onlyEat:true})) return '出发前补充饱食'
    if (a.inventory.empty_slots===0 && await a.clearBackpack()) return '为种子和新装备腾出背包位置'
    return expeditionStep(a,m,save)
  }
  if (expeditionStep && m.nether?.immediatePortalVisit && m.nether.portalVerified &&
      !m.recoveryPriority && !m.rearm && !a.status.in_lava && !a.status.on_fire &&
      ((dimension==='overworld' && m.portalHutTask==='portal' && !m.nether.entry) ||
       (dimension==='the_nether' && ['portal','return'].includes(m.portalHutTask))))
    return expeditionStep(a,m,save)
  if (!m.unlocked && !m.recoveryPriority && dimension==='overworld' && a.status.on_ground &&
      !a.status.in_water && !a.status.in_lava && !a.status.on_fire && a.status.health <= 4) {
    if (a.status.food >= 18) return '脱战恢复生命'
    if (await a.food({onlyEat:true})) return '脱战后进食回血'
    if (await eatEmergencyFood(a)) return '危急时补足饱食以恢复生命'
    if (hutNight(a.status) && await hasMineRoof(a,m.shelter)) return waitForNightCover(a,m,save,log)
    const origin=a.here()
    if (origin[1] < m.surface[1] - 5 && (origin[1]<50 || !await refugeExitOpen(origin,a.block))) {
      const journal = process.env.MC_NMO_RETURN_JOURNAL
      if (journal) {
        const route=m.criticalFoodReturn ??= {}
        await followRecordedExit(a,route,m.surface,save,log,journal)
      } else await a.stair(m.surface[1],{exploreIfBlocked:false})
      return '生命危急且无口粮，沿安全矿道回地面'
    }
    await a.food({stock:2})
    return '在地表补充恢复用食物'
  }
  const rebuildingNeedsFood=m.unlocked && m.ironRecovery==='pending' && a.status.health<8 && a.status.food<18
  if (m.criticalFoodReturn && (dimension!=='overworld' ||
      !rebuildingNeedsFood && (m.unlocked || a.status.health > 4))) {
    delete m.criticalFoodReturn
    save()
  }
  const openingOrWaitingInShelter=m.shelter && dimension==='overworld'
  if (m.unlocked && a.status.health < 15 && !m.recoveryPriority && !openingOrWaitingInShelter) {
    if (a.status.food < 18 && a.sum(name=>FOOD.test(name))) {
      await a.food()
      return '脱战后进食回血'
    }
    if (a.status.food < 18 && a.count('wheat')>=3 && m.anchor && dist(a.here(),m.anchor)<12) {
      if (await a.station('crafting_table')) await a.craft('bread',Math.min(4,Math.floor(a.count('wheat')/3)))
      return '用基地储备小麦做恢复用面包'
    }
    if (a.status.food < 18 && await eatEmergencyFood(a)) {
      return '危急时补足饱食以恢复生命'
    }
    if (a.status.health<12 && a.status.food<18 && hutNight(a.status) && await hasMineRoof(a,m.shelter))
      return waitForNightCover(a,m,save,log)
    if ((m.ironRecovery==='pending' || m.rearm || m.hut && !baseReady) &&
        dimension==='overworld' && a.status.health<8 && a.status.food<18 &&
        a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire) {
      const y=a.here()[1]
      const underground=rebuildingNeedsFood && y<m.surface[1]-6 && (y<60 || await hasMineRoof(a))
      const safeToLook=!(a.status.nearest_hostile?.dist<=12) || underground && a.nearThreat &&
        !await a.nearThreat(a.status.pos,(await a.call('get_entities',{types:['hostile'],radius:12})).entities,12)
      if (safeToLook && await a.food({stock:2,searchRadius:12,exploreIfMissing:false}))
        return '脱战后先收集近处口粮回血'
      const journal=process.env.MC_NMO_RETURN_JOURNAL
      if (safeToLook && journal && underground) {
        const route=m.criticalFoodReturn ??= {}
        if (await followRecordedExit(a,route,m.surface,save,log,journal,'已沿安全矿道回地表补食',
          {shortClimb:true,allowLocalSurface:true,handDigAroundWater:true,allowCanopy:true})) {
          if (route.reachedBuildSurface) {
            m.surface=route.surface
            delete m.criticalFoodReturn
            save()
          }
          return '低血缺食，先走已验证的矿道出口'
        }
      }
      if (safeToLook && rebuildingNeedsFood && !underground &&
          await a.food({stock:2,searchRadius:64,exploreIfMissing:false}))
        return '在地表接近可安全取得的口粮'
    }
    if (baseReady && a.status.health < 12 && a.status.food < 18) {
      if (dimension==='overworld' && m.hutSkipped && m.nether?.portalVerified && !m.nether.entry && hutNight(a.status))
        return waitForNightCover(a,m,save,log,'夜间留在掩护中恢复并补充下界口粮')
      if (m.ironRecovery==='pending') {
        const returning=await followFoodSupplyExit(a,m,save,log)
        if (returning) return returning
      }
      const recoverySearch = m.ironRecovery==='pending' && dimension==='overworld' &&
        !hutNight(a.status) && a.here()[1]>=60
      await a.food(recoverySearch ? {stock:2,searchRadius:96,dryHunt:true} : undefined)
      return '脱战后寻找食物恢复生命'
    }
    if (a.status.food >= 18) return '脱战恢复生命'
  }
  if (dimension==='overworld' && (m.hut?.complete || m.unlocked && (!m.hutSkipped || m.shelter))) {
    if (hutNight(a.status)) {
      if (m.hut?.complete && expeditionStep && !m.shelter) {
        try { return await expeditionStep(a,m,save) }
        catch (error) {
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
        }
      }
      return waitForNightCover(a,m,save,log,m.hutSkipped ? '夜间暂停外出找制书材料，留在掩护中' : '暂停施工，在临时掩体等天亮')
    }
    if (m.shelter) {
      return waitForNightCover(a,m,save,log)
    }
  }
  if (expeditionStep && a.status.dimension==='overworld' && m.nether?.table && !m.nether.enchanted &&
      a.status.xp_level>0 && a.count('lapis_lazuli') && a.inventory.items.some(item=>
        /^(?:diamond|iron)_(?:sword|pickaxe)$/.test(item.name) && (!item.enchantments?.length || item.name===m.nether.firstEnchantItem)))
    return expeditionStep(a,m,save)
  if (!m.unlocked) {
    const reserve = a.count('diamond')
    if (reserve !== (m.diamonds || 0)) {
      m.diamonds = reserve
      save()
    }
  }
  if (await a.clearBackpack?.()) return '清理背包'
  if (a.status.pos[1] < 32 && /^(iron|diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '') &&
      await a.recoverValuableDrops?.()) return '拾取附近掉落的贵重矿物'
  const recoveryNow=Date.now()
  if (m.recovery && recoveryNow > m.recoveryUntil) {
    const priorGrace=m.recoveryGraceUntil
    if (!await keepExpiredRecovery(a,m,recoveryNow)) {
      finishRecoverySite(m,recoveryNow)
      save()
    } else if (m.recoveryGraceUntil!==priorGrace) save()
  }
  if (m.recovery) {
    if (m.ironRecovery==='pending' && m.recoveryDeaths>=1 && dimension==='overworld' &&
        m.recoveryDimension===dimension && hutNight(a.status) && !a.has('shield') &&
        Object.values(a.inventory.armor || {}).filter(item=>item?.name).length<2 &&
        dist(a.here(),m.recovery)>16) {
      return waitForNightCover(a,m,save,log,'夜间回收再次阵亡，先躲到天亮')
    }
    if (m.recoveryDeaths>=2 && m.recoveryDimension===dimension && dimension==='overworld' &&
        !a.tool('sword') && !a.has('shield') && a.status.on_ground && !a.status.in_water &&
        !a.status.on_fire && a.status.health>=12 && dist(a.here(),m.recovery)>20 &&
        !(a.status.nearest_hostile?.dist<=12) && m.recoveryUntil-Date.now()>45000) {
      if (!m.recoveryPrepUntil) {
        m.recoveryPrepUntil=Date.now()+25000
        save()
      }
      if (Date.now()<m.recoveryPrepUntil) {
        const tablePlanks = a.count('crafting_table') || hasNearbyTable(a,m) ? 0 : 4
        const supplies = a.sum(name=>LOG_NAMES.has(name) || name.endsWith('_planks'))
        if (supplies && await a.ensureSticks(1) && await a.ensurePlanks(2+tablePlanks) &&
            await a.station('crafting_table')) {
          await a.craft('wooden_sword')
          return '连续回收受阻，先在安全处补一把木剑'
        }
        if (!supplies) {
          if (await a.gatherNearby?.('wood')) return '就近采木，准备回收用木剑'
          if (!(a.status.nearest_hostile?.dist<=20) &&
              await a.gather('wood',{rearmingWood:true,minY:a.here()[1]-2}))
            return '沿安全短路接近木料，准备回收用木剑'
        }
      }
    }
    const exit = await leaveHutForRecovery(a,m)
    if (exit) return exit
    if (m.recoveryDimension && m.recoveryDimension!==dimension) {
      const portal = m.recoveryDimension==='the_nether' && dimension==='overworld' && m.nether?.portal
      if (portal) {
        if (dist(a.here(),portal)>14) await advanceToRecovery(a,portal)
        else if ((await a.block(portal)).name!=='nether_portal') {
          if (!a.count('flint_and_steel')) {
            delete m.recovery
            delete m.recoveryPriority
            delete m.recoveryDimension
            delete m.recoveryUntil
            m.rearm=true
            save()
            return '回收用的下界门已熄灭，先整备装备'
          }
          await a.call('interact',{item:'flint_and_steel',pos:add(portal,[0,-1,0]),stop_on:['hurt','death']})
          return '先重新点亮回收用下界门'
        } else {await a.move(portal,0);await delay(4200)}
        return '先穿过下界门回收装备'
      }
      return '等待可用的跨维度回收入口'
    }
    const siteDistance = dist(a.status.pos, m.recovery)
    const criticalRecovery=dimension==='overworld' && a.status.health<=6 && a.status.food<18 &&
      a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire &&
      !a.has('shield') && Object.values(a.inventory.armor || {}).filter(item=>item?.name).length<2
    const finishMissingSite=async()=>{
      if (!await recoveryDropsGone(a,m)) return
      log('死亡点已加载且连续两次未见剩余掉落物 '+m.recovery.join(','))
      finishRecoverySite(m)
      save()
      return m.recovery ? '继续回收其他死亡点的装备' : '原掉落物已消失，恢复补给整备'
    }
    if (criticalRecovery && !(a.status.nearest_hostile?.dist<=5)) {
      if (siteDistance>4) {
        const finished=await finishMissingSite()
        if (finished) return finished
      }
      if (a.sum(name=>FOOD.test(name)) && await a.food({onlyEat:true}) || await eatEmergencyFood(a))
        return '回收途中先吃随身口粮回血'
      if (siteDistance<=32) {
        const {entities}=await a.call('get_entities',{types:['item'],radius:24})
        const rank=drop=>{
          const name=itemName(drop)
          if (FOOD.test(name) || a.status.health<=4 && /^(porkchop|beef|mutton|rabbit|chicken)$/.test(name)) return 1
          return name==='shield' ? 2 : 0
        }
        const supplies=entities.filter(drop=>rank(drop) && dist(a.status.pos,drop.pos)<=24)
          .sort((left,right)=>rank(left)-rank(right) || dist(a.status.pos,left.pos)-dist(a.status.pos,right.pos))
        if (supplies.length) {
          let trail=recoveryFootsteps.get(a)
          if (!trail || trail.death!==m.death) recoveryFootsteps.set(a,trail={death:m.death,visited:[]})
          const origin=a.here()
          const directions=new Set()
          for (const drop of supplies) {
            const key=drop.pos.map(Math.floor).join(',')
            if (directions.has(key) || directions.size>=3) continue
            directions.add(key)
            if (await cutReturnPassage(a,drop.pos,log,'沿遮挡接近掉落的'+itemName(drop)+' ',{
              recoveryStep:true,visited:trail.visited,
            })) {
              trail.visited=[...trail.visited,origin].slice(-8)
              return '从有掩护的邻格靠近回收补给'
            }
          }
          return '检查掉落补给周围有掩护的落脚点'
        }
      }
    }
    const pinned = recoveryPickup.get(a)
    const atRecoverySite = siteDistance <= 4
    const followingDrop = pinned?.site === m.recovery && siteDistance <= RECOVERY_VALUABLE_RADIUS + 4
    const nearbyRecovery = siteDistance<=12 && a.status.health>=12 && a.status.on_ground &&
      !a.status.in_water && !a.status.in_lava && !a.status.on_fire && !(a.status.nearest_hostile?.dist<=8)
    if (atRecoverySite || followingDrop || nearbyRecovery) {
      const {entities} = await a.call('get_entities', {
        types:['item'], radius:atRecoverySite ? RECOVERY_VALUABLE_RADIUS+4 : followingDrop ? RECOVERY_VALUABLE_RADIUS : 8,
      })
      const drops = entities.filter(entity => isRecoveryDrop(entity,m.recovery))
      const pinnedDrop = !atRecoverySite && followingDrop && drops.find(entity=>entity.id===pinned.id)
      const candidates = drops
        .filter(entity=>entity!==pinnedDrop && (atRecoverySite ||
          (nearbyRecovery && recoveryRank(entity)>0 && dist(entity.pos,a.status.pos)<=8)))
        .sort((x,y)=>recoveryRank(y)-recoveryRank(x) || x.dist-y.dist)
      if (pinnedDrop) candidates.unshift(pinnedDrop)
      let contestedDrop
      for (const dropped of candidates) {
        if (dimension==='overworld' && a.status.nearest_hostile?.dist<=20) {
          const cell = await a.block(dropped.pos.map(Math.floor))
          if (/^(water|bubble_column|seagrass|tall_seagrass|kelp|kelp_plant)$/.test(cell.name) ||
              String(cell.properties?.waterlogged)==='true') {
            contestedDrop ??= dropped
            continue
          }
        }
        recoveryPickup.set(a,{site:m.recovery,id:dropped.id})
        await a.call('move_to',{entity_id:dropped.id,range:0.4,timeout:4000,stop_on:['hurt','death']})
        return '拾回掉落物'
      }
      if (contestedDrop) {
        recoveryPickup.set(a,{site:m.recovery,id:contestedDrop.id})
        await delay(400)
        return '附近有怪，等安全后回收水中装备'
      }
      recoveryPickup.delete(a)
    }
    if (!atRecoverySite) {
      if ((!criticalRecovery || a.status.nearest_hostile?.dist<=5) && dimension==='overworld') {
        const finished=await finishMissingSite()
        if (finished) return finished
      }
      const guarded = !a.has('shield') && Object.values(a.inventory.armor || {}).filter(item=>item?.name).length < 2
      if (guarded && a.here()[1]>=m.recovery[1]+5 && await a.descendLeafPerch?.({allowShortFall:true,recoveryDrop:true}))
        return '从树冠下到安全地面后继续回收装备'
      if (guarded && await recoverAlongRecordedPath(a,m,{
        journal:process.env.MC_NMO_RETURN_JOURNAL, log,
        advance:waypoint=>advanceToRecovery(a,waypoint,{fullPath:true,guarded:true}),
      })) return '沿已走矿道返回掉落点'
      const recoveringFromDryLavaSite=dimension==='the_nether' && dryLavaRecovery &&
        dist(m.recovery,dryLavaRecovery.pos)===0
      const moved = recoveringFromDryLavaSite
        ? await advanceNetherPath(a,m.recovery,request=>a.call('move_to',request),{openBlockedRoute:true})
        : await advanceToRecovery(a,m.recovery,{fullPath:guarded,guarded,avoidBacktrack:guarded})
      if (!moved && guarded && dimension==='overworld' && a.status.health<=6 && a.status.food<18 &&
          a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire &&
          !(a.status.nearest_hostile?.dist<=5)) {
        if (a.sum(name=>FOOD.test(name)) && await a.food({onlyEat:true}) ||
            await eatEmergencyFood(a) || await a.food({stock:2,searchRadius:10,exploreIfMissing:false}))
          return '回收路线受阻，先就近补给回血'
        const spot=a.here()
        const away=[2*spot[0]-m.recovery[0],spot[1],2*spot[2]-m.recovery[2]]
        if (await a.explore?.(undefined,{localExit:true,toward:away,minY:spot[1]-1}))
          return '先退到安全地形找口粮，保留装备回收目标'
      }
      if (!moved && guarded && a.status.on_ground && !a.status.in_water && !a.status.in_lava &&
          !a.status.on_fire && a.status.health>=12 && !(a.status.nearest_hostile?.dist<=10)) {
        const level=a.here()[1]
        if (dimension==='overworld' && level-m.recovery[1]>=4 &&
            a.status.health>=14 && !(a.status.nearest_hostile?.dist<=12) &&
            await a.stair?.(level-1,{toward:m.recovery,exploreIfBlocked:false,openLanding:true,
              handSoftOnly:true,avoidBacktrack:true}))
          return '沿安全下坡继续回收装备'
        if (await a.explore?.(undefined,{localExit:true,toward:m.recovery,minY:Math.min(level,Math.floor(m.recovery[1])-2)}))
          return '短步绕开地形后继续回收装备'
        if (a.status.health>=14 && m.recovery[1]>=level && await a.stair?.(level+1,{toward:m.recovery,exploreIfBlocked:false,
          handSoftOnly:true,handClearStone:true,avoidBacktrack:true}))
          return '挖出安全台阶后继续回收装备'
      }
      return '优先返回有装备的死亡点'
    }
    finishRecoverySite(m)
    save()
    if (m.recovery) return '继续回收其他死亡点的装备'
  }
  for (const [slot, kind] of ARMOR_SLOTS) {
    const armorSlot = slot === 'torso' ? 'chest' : slot
    const worn = a.inventory.armor?.[armorSlot]?.name
    if (armorSlot==='feet' && worn==='golden_boots' && (dimension==='the_nether' ||
        m.nether?.goldBootsForNether && !m.nether.returning && !m.nether.completed)) continue
    const tiers = ['netherite', 'diamond', 'iron', 'chainmail', 'golden', 'leather']
    const better = tiers
      .map((t) => t + '_' + kind)
      .find((n) => a.count(n) && (!worn || tiers.indexOf(n.split('_')[0]) < tiers.indexOf(worn.split('_')[0])))
    if (better) {
      await a.equip(better, slot)
      return '装备 ' + better
    }
  }
  const recoveryNeedsPick = m.ironRecovery==='pending' && !m.recoveryPriority && ironEquipmentReady(a)
  if (recoveryNeedsPick && diamondGradePick(a)) {
    m.ironRecovery = 'complete'
    m.ironRecoveryPickVerified = true
    delete m.ironRecoveryWoodRestock
    delete m.rearm
    save()
    log('已核实铁级护甲、铁级剑、副手盾牌和钻石级镐，继续原任务')
    return '铁级装备和钻石镐已补齐，继续原任务'
  }
  const safeForSupplies = a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire &&
    !(a.status.nearest_hostile?.dist <= 8)
  if (safeForSupplies) {
    const shield = await restoreShield(a, m, save, log)
    if (shield) return shield
    if (m.ironRecovery==='pending' && !m.recoveryPriority && dimension==='overworld' &&
        a.status.health>=16 && !hutNight(a.status) && !ironGrade(a.tool('pickaxe')) &&
        a.findStoredSupply && a.takeStored) {
      if (a.count('diamond')>=3 && (a.count('stick')>=2 ||
          a.sum(name=>LOG_NAMES.has(name) || name.endsWith('_planks'))>0) &&
          await a.ensureSticks(2) && await a.station('crafting_table')) {
        await a.craft('diamond_pickaxe')
        await a.reclaim('crafting_table')
        return '已补做一把钻石镐'
      }
      if (a.count('diamond')<3 && Date.now()>=(nextRearmStorage.get(a) || 0)) {
        const depot=a.findStoredSupply('diamond',3-a.count('diamond'),16)
        if (depot && Math.abs(depot.pos[1]-a.here()[1])<=2) {
          nextRearmStorage.set(a,Date.now()+6000)
          if (await a.takeStored('diamond',3)) return '取回仓储钻石用于补镐'
          if (depot.distance>3 && await advanceToRecovery(a,depot.pos,{fullPath:true,guarded:!a.has('shield')}))
            return '接近已记录的钻石补给点'
        }
      }
    }
    if (a.status.dimension === 'overworld' && a.count('bucket') && !a.count('water_bucket') &&
        !(expeditionStep && baseReady && !m.nether?.lavaAdvancement) &&
        !m.nether?.waterPlaced && Date.now() >= (nextWaterRefill.get(a) || 0)) {
      try {
        if (await fillBucket(a, log, { radius: 12, moveLimit: 1, moveRise: 2 })) return '装好随身水桶'
      } finally {
        nextWaterRefill.set(a, Date.now() + 20000)
      }
    }
  }
  const workshopStock = m.unlocked && m.anchor && !baseReady && !m.recoveryPriority && m.ironRecovery!=='pending' &&
    a.status.dimension==='overworld'
  const returningWorkshop = workshopStock && m.workshopFoodReturn
  const foodInPack = a.sum(n=>FOOD.test(n))
  if (returningWorkshop && m.workshopFood) {
    delete m.workshopFood
    save()
  }
  if (workshopStock && !returningWorkshop && !m.workshopFood && foodInPack<2 &&
      (a.status.food<=16 || a.status.health<10 && a.status.food<18)) {
    m.workshopFood = true
    save()
  }
  const stockingWorkshopFood = workshopStock && m.workshopFood
  const returningWithFrame = expeditionStep && m.nether?.table && !m.nether.portal && !m.nether.portalReturned &&
    a.count('obsidian')>=10 && m.anchor && a.status.dimension==='overworld'
  const returningFromMine = m.returnTrail && !m.reachedBuildSurface && dimension==='overworld'
  const canSearchForFood = !returningWorkshop && !m.furnace && !m.nether?.waterPlaced &&
    (!(returningWithFrame || returningFromMine) || a.status.food<=8)
  const foodReturnEligible = !returningFromMine && !returningWithFrame && dimension==='overworld' && m.surface
  const nonUrgentNightFood=foodReturnEligible && !foodInPack && a.status.food>=14 && a.status.food<=16 &&
    a.status.health>=12 && m.ironRecovery==='pending' && hutNight(a.status) &&
    a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire
  const deferNightFoodExit=nonUrgentNightFood &&
    (a.here()[1]<Math.min(60,m.surface[1]-6) || await hasMineRoof(a,m.shelter))
  if (m.foodSupplyReturn && (!foodReturnEligible || foodInPack || a.status.food>16 || deferNightFoodExit)) {
    delete m.foodSupplyReturn
    save()
  }
  if (nonUrgentNightFood && !deferNightFoodExit)
    return waitForNightCover(a,m,save,log,'夜间先避难，天亮后再补给食物')
  if (!stockingWorkshopFood && !deferNightFoodExit && a.status.food <= 16 && (foodInPack || canSearchForFood)) {
    if (!foodInPack && foodReturnEligible) {
      const returning=await followFoodSupplyExit(a,m,save,log)
      if (returning) return returning
    }
    await a.food(returningFromMine && foodInPack ? {onlyEat:true} : undefined)
    return '补给食物'
  }
  const distantFurnacePickup = m.pickup?.item==='furnace' && m.furnace && dist(a.here(),m.furnace)>4
  if (m.pickup && !distantFurnacePickup && !a.tablePickupDeferred?.()) {
    await a.reclaim(m.pickup.item)
    return '继续回收临时工作站'
  }
  if (a.status.dimension === 'the_nether' && expeditionStep) return expeditionStep(a, m, save)
  if (a.status.dimension === 'the_nether') return require('./nmo-official-debris').step(a,log)
  if (!m.openingCoalStocked && a.count('coal') + a.count('charcoal') >= OPENING_COAL_TARGET) {
    m.openingCoalStocked = true
    save()
    log('开局煤储备已达到 ' + OPENING_COAL_TARGET + ' 个')
  }
  const retry = m.shelterRetry
  let stage = plan.stage({skipNightShelter:Boolean(retry && retry.until > Date.now() &&
    (retry.failures>=2 || dist(a.here(), retry.origin)<4))})
  const minePassage = m.minePassage
  const livePassage = minePassage?.until > Date.now() && dimension === 'overworld' &&
    a.status.on_ground && !a.status.in_water && !a.status.in_lava &&
    m.surface[1] - a.here()[1] >= 3 && dist(a.here(),minePassage.pos) <= 2
  if ((stage.name==='first_night' || m.shelter) && (livePassage || await hasMineRoof(a,m.shelter))) {
    if (m.shelter) {
      await removeShelterBarriers(a,m.shelter)
      delete m.shelter
      save()
      log('已核实当前位置在矿道内，拆除本轮避难围挡并继续任务')
    }
    stage=plan.stage({skipNightShelter:true})
  }
  let name = stage.name
  if (name === 'first_night' || m.shelter) {
    await shelter(a, m, save, log)
    return '夜间避难'
  }
  if (recoveryNeedsPick && (['get_stone','find_iron'].includes(name) ||
      name==='find_coal' && a.count('diamond')>=3))
    name = 'find_diamond'
  if (name==='find_coal' && m.ironRecovery==='pending' && !a.has('shield') && plan.gear.hasStoneGradeTool('pickaxe'))
    name = 'find_iron'
  const sitePlank = a.inventory.items.find(item=>item.name.endsWith('_planks'))
  const fuel = a.count('coal') ? 'coal' : a.count('charcoal') ? 'charcoal' : sitePlank?.name
  if (m.rearm && m.anchor && m.furnace && dist(a.here(),m.furnace)>12 &&
      !a.tool('pickaxe') && !a.tool('sword') && a.status.health>=14 && a.status.food>=16 &&
      a.status.on_ground && !a.status.in_water && !a.status.on_fire) {
    return rebuildLateEquipment(a,m,save,log)
  }
  if (m.furnace && m.furnaceFuelNeeded && !fuel) {
    if (a.sum(name=>LOG_NAMES.has(name))) await a.ensurePlanks(Math.ceil(m.furnaceFuelNeeded*2/3))
    else if (baseReady && m.anchor && a.here()[1]>=m.anchor[1]-7 && !a.status.in_water) {
      const start=a.here()
      if (m.furnaceFuelStuck && dist(start,m.furnaceFuelStuck)<=4 && start[1]<m.furnace[1]+3 &&
          await a.stair(start[1]+1,{exploreIfBlocked:false}))
        return '从低洼熔炉站位挖台阶上地面取燃料'
      await a.gather('wood')
      await a.refresh()
      const stuck=dist(a.here(),start)<1.2 && !a.sum(name=>LOG_NAMES.has(name) || name.endsWith('_planks'))
      if (stuck || m.furnaceFuelStuck) {
        m.furnaceFuelStuck=stuck?start:undefined
        save()
      }
    } else await a.gather('coal')
    return '先补足燃料再回熔炉'
  }
  if (m.furnaceFuelNeeded) {
    delete m.furnaceFuelNeeded
    delete m.furnaceFuelStuck
    save()
  }
  if (m.furnace) {
    const target = { pos: m.furnace }
    let view
    try {
      if (dist(a.here(),m.furnace)>4) {
        try {
          await a.move(m.furnace,3)
          await a.refresh()
        } catch (error) {
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
          await a.refresh()
          const route = m.furnaceReturn ??= {}
          const remaining = dist(a.here(),m.furnace)
          route.failedAttempts = remaining < (route.bestDistance ?? Infinity)-.8 ? 1 : (route.failedAttempts ?? 0)+1
          route.bestDistance = Math.min(route.bestDistance ?? Infinity,remaining)
          const hasReserve = a.status.food>=18 && foodInPack>=WORKSHOP_FOOD_RESERVE
          const rebuildingGear=m.ironRecovery==='pending' && !stockingWorkshopFood
          if ((stockingWorkshopFood || rebuildingGear) &&
              route.failedAttempts >= (stockingWorkshopFood && hasReserve ? 3 : 5)) {
            log('记录暂时无法到达的熔炉 '+m.furnace.join(',')+
              (rebuildingGear ? '，改在就近落脚点继续熔炼' :
                hasReserve ? '，带 '+foodInPack+' 份口粮返回基地' : '，改在就近落脚点准备剩余口粮'))
            deferFurnace(m)
            if (rebuildingGear) {
              save()
              return '记下旧熔炉，继续就近补装'
            }
            if (!hasReserve) {
              save()
              return '改用就近熔炉继续准备口粮'
            }
            delete m.workshopFood
            m.workshopFoodReturn = true
            m.workshopFoodReturnAt = Date.now()
            save()
            return '已备足口粮，先返回基地继续施工'
          }
          const journal = process.env.MC_NMO_RETURN_JOURNAL
          if (journal) await followRecordedExit(a,route,m.furnace,save,log,journal,undefined,{requireOpenSurface:false})
          else await a.stair(m.furnace[1])
          save()
          return '沿已走路线或台阶回到熔炉'
        }
      }
      if ((await a.block(m.furnace)).name !== 'furnace') {
        delete m.furnace
        delete m.furnaceLoaded
        delete m.furnaceReturn
        save()
        return '重新定位熔炉'
      }
      view = await a.call('window/view', { target })
      if (m.furnaceReturn) { delete m.furnaceReturn; save() }
    } catch (error) {
      const canChangeStation = recoverable.has(error.code) || error.code === 'no_window'
      if (!canChangeStation || error.code === 'movement_interrupted' || m.furnaceLoaded !== false) throw error
      log('空熔炉无法打开，保留背包原料并改换站位 ' + m.furnace.join(','))
      deferFurnace(m)
      save()
      return '改换空熔炉站位'
    }
    if (!a.tool('pickaxe') && !view.info.burning && Object.values(view.sections).every(section=>!section.length)) {
      log('熔炉已取空，暂存炉位等补镐后再回收 '+m.furnace.join(','))
      deferFurnace(m)
      save()
      return '留存空熔炉，先恢复工具'
    }
    if (view.sections.input.length && !view.info.burning && !view.sections.fuel.length && !fuel) {
      if (a.sum(n=>LOG_NAMES.has(n))) await a.ensurePlanks(Math.ceil(view.sections.input[0].count*2/3))
      else if ((stockingWorkshopFood || returningWorkshop) && a.here()[1]>=m.anchor[1]-6) {
        const raw = view.sections.input[0]
        if (RAW_FOOD.test(raw.name) && (a.inventory.empty_slots || a.count(raw.name))) {
          await a.call('window/act',{target,ops:[{op:'take',from:'input',item:raw.name,count:raw.count}]})
          await a.refresh()
          return '取出待烤肉，先补燃料再烹饪'
        }
        await a.gather('wood')
      }
      else {
        m.furnaceFuelNeeded=view.sections.input.reduce((total,item)=>total+item.count,0)
        save()
      }
      return '补充炉用燃料'
    }
    if (view.info.burning && view.sections.input.length && !view.sections.output.length) {
      if (name === 'find_iron' && a.count('raw_iron') < 8 && Date.now() >= (nextFurnaceWork.get(a) ?? 0)) {
        if (await a.gatherNearby?.('iron',{within:{center:m.furnace,radius:2.5}}))
          return '熔炼期间采集炉边粗铁'
        nextFurnaceWork.set(a,Date.now()+3500)
      }
      return '熔炼、取货和回收临时熔炉'
    }
    await a.smelt(null, fuel)
    return '熔炼、取货和回收临时熔炉'
  }
  const miningPick = /^(?:iron|diamond)_pickaxe$/.test(a.tool('pickaxe') || '') || m.wornGearMaterials
  const rearmingShield = m.ironRecovery==='pending' && a.inventory.offhand?.name!=='shield' && !a.count('shield')
  if ((m.unlocked || miningPick) && a.status.on_ground && a.status.dimension==='overworld' && !a.status.in_water &&
      !a.status.on_fire && !m.nether?.waterPlaced && !m.rearm && !m.recoveryPriority && !rearmingShield) {
    const maintenance=await prepareWornGearMaterials(a,m,save,log)
    if (maintenance) return maintenance
  }
  if (stockingWorkshopFood) {
    if (a.status.in_water && a.leaveWater)
      return await a.leaveWater() ? '上岸后继续备粮' : '正在游向备粮路线的干岸'
    if (a.status.food>=18 && foodInPack>=WORKSHOP_FOOD_TARGET) {
      workshopFoodSurface.delete(a)
      delete m.workshopFood
      m.workshopFoodReturn = true
      m.workshopFoodReturnAt = Date.now()
      save()
    } else {
      const pick = a.tool('pickaxe')
      const sword=a.tool('sword')
      const rearmed = pick && pick!=='wooden_pickaxe' && sword && sword!=='wooden_sword'
      const safeToRearm = a.status.health>=14 && a.status.food>=16 && a.status.on_ground && !a.status.in_water
      if (m.rearm && (rearmed || (pick || sword) && safeToRearm)) {
        return rebuildLateEquipment(a,m,save,log)
      }
      const belowBase = a.here()[1]<m.anchor[1]-3
      const canCookHere = belowBase && a.sum(name=>RAW_FOOD.test(name)) &&
        (fuel || a.sum(name=>LOG_NAMES.has(name)))
      if (belowBase && !foodInPack && a.count('wheat')<3 && !canCookHere &&
          (m.workshopReturn || await hasMineRoof(a))) {
        const surface=await climbBackForSupplies(a,m,save,log,{allowLocalSurface:true})
        const previous=workshopFoodSurface.get(a)
        if (Array.isArray(surface) && (!previous || dist(surface,previous.pos)>16))
          workshopFoodSurface.set(a,{pos:surface,steps:6})
        return '沿原矿道回地面补备食物'
      }
      if (m.rearm && a.status.food>=14 && foodInPack<WORKSHOP_FOOD_TARGET && a.count('wheat')<3 &&
          !a.sum(name=>RAW_FOOD.test(name)) && !a.tool('sword') && !a.tool('axe')) {
        const tablePlanks = a.count('crafting_table') || hasNearbyTable(a,m) ? 0 : 4
        const woodOptions={rearmingWood:true}
        if (await a.ensureSticks(1,woodOptions) && await a.ensurePlanks(2+tablePlanks,woodOptions) &&
            await a.station('crafting_table',woodOptions)) {
          await a.craft('wooden_sword')
          if (!safeToRearm || pick) await a.reclaim('crafting_table')
        }
        return '失装后先补木剑，再狩猎备粮'
      }
      const farFromBase = dist(a.here(),m.anchor)>48
      const readyToCook = foodInPack+a.sum(name=>RAW_FOOD.test(name))>=WORKSHOP_FOOD_TARGET
      const foodOptions = m.rearm ? {stock:WORKSHOP_FOOD_TARGET,searchRadius:24,dryHunt:true}
        : {stock:WORKSHOP_FOOD_TARGET,batch:!canCookHere,dryHunt:true}
      if (farFromBase && !canCookHere) {
        const needsHealingFood=a.status.health<8 && a.status.food<18 && !foodInPack
        foodOptions.searchRadius=needsHealingFood?48:24
        // Once enough ingredients are in hand, keep looking for fuel instead of reversing the trip.
        if (!readyToCook) foodOptions.exploreIfMissing=false
      }
      if (!await a.food(foodOptions) && farFromBase && !canCookHere && !readyToCook) {
        const climbOptions={toward:m.anchor,exploreIfBlocked:false,handSoftOnly:true,avoidBacktrack:true}
        const dryFooting=a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire
        const surface=workshopFoodSurface.get(a)
        if (dryFooting && surface?.steps>0 && dist(a.here(),surface.pos)<=24) {
          surface.steps--
          if (await a.explore(undefined,{localExit:true,toward:m.anchor,minY:surface.pos[1]}))
            return '沿出洞后的地表寻找口粮'
        }
        const climbTarget=workshopReturnClimb.get(a)
        if (climbTarget && a.here()[1]<climbTarget.y && dryFooting && a.status.health>=14 &&
            !(a.status.nearest_hostile?.dist<=10) &&
            await a.stair(a.here()[1]+1,{...climbOptions,avoidBacktrack:!climbTarget.revisit})) {
          return '附近暂无口粮，向基地一侧继续补给'
        }
        workshopReturnClimb.delete(a)
        const from=a.here()
        const advanced=await advanceToRecovery(a,m.anchor,{
          fullPath:true,guarded:!a.has('shield'),avoidBacktrack:true,avoidWaterEntry:true,
        })
        const reached=a.here()
        if (reached[1]<=from[1]-2 && Math.hypot(reached[0]-m.anchor[0],reached[2]-m.anchor[2])>=
            Math.hypot(from[0]-m.anchor[0],from[2]-m.anchor[2])) {
          workshopReturnClimb.set(a,{y:Math.min(from[1]+2,reached[1]+8),revisit:true})
          return '附近暂无口粮，向基地一侧继续补给'
        }
        if (!advanced &&
            !await a.explore(undefined,{localExit:true,toward:m.anchor}) &&
            a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire &&
            (a.status.health>=14 || a.status.health>=4 && a.status.food<18 &&
              !(a.status.nearest_hostile?.dist<=10))) {
          if (await a.stair(a.here()[1]+1,climbOptions))
            workshopReturnClimb.set(a,{y:a.here()[1]+2,revisit:false})
        }
        return '附近暂无口粮，向基地一侧继续补给'
      }
      workshopReturnClimb.delete(a)
      return '准备工坊施工所需的随身食物'
    }
  }
  if (workshopStock && m.workshopFoodReturn) {
    if (dist(a.here(),m.anchor)>8) {
      if (await crossWorkshopChannel(a,m.anchor)) return '经核实的水道返回基地'
      if (a.status.in_water && await a.leaveWater?.()) return '上岸后带熟食继续返程'
      if (a.status.food<=13 && !foodInPack && Date.now()>=(nextWorkshopMeal.get(a) ?? 0)) {
        nextWorkshopMeal.set(a,Date.now()+16000)
        if (await a.food({stock:1,searchRadius:16,exploreIfMissing:false})) return '就近补充返程口粮'
      }
      const journal = process.env.MC_NMO_RETURN_JOURNAL
      if (journal && await retraceWorkshopTrip(a,m,save,log,journal)) return '带熟食回基地附近继续施工'
      if (await leaveWorkshopEdge(a,m.anchor,log)) return '离开水边后继续返程'
      if (await climbWorkshopLedge(a,m,log)) return '搭方块上坡后继续返程'
      if (Date.now()>=(nextWorkshopWalk.get(a) ?? 0)) {
        nextWorkshopWalk.set(a,Date.now()+6500)
        if (await advanceToRecovery(a,m.anchor,{fullPath:true,avoidBacktrack:true})) {
          nextWorkshopWalk.delete(a)
          return '带熟食回基地附近继续施工'
        }
      }
      if (await cutReturnPassage(a,m.anchor,log)) return '挖通返程障碍后继续回基地'
      const s=a.status
      if (s.on_ground && !s.in_water && !s.in_lava && !s.on_fire) {
        const coverFrom=s.nearest_hostile?.dist<=8
          ? (await a.call('get_entities',{types:['hostile'],radius:12})).entities : []
        if ((!coverFrom.length || !await a.nearThreat(s.pos,coverFrom)) &&
            await a.explore?.(undefined,{localExit:true,toward:m.anchor,
              ...(coverFrom.length ? {coverFrom} : {})})) return '短步离开返程卡点'
        if (s.health>=14 && !(s.nearest_hostile?.dist<=8) &&
            await a.stair?.(a.here()[1]+1,{toward:m.anchor,exploreIfBlocked:false,avoidBacktrack:true}))
          return '开一级安全台阶后继续返程'
      }
      return '带熟食回基地附近继续施工'
    }
    delete m.workshopFoodReturn
    delete m.workshopFoodReturnAt
    delete m.workshopFoodTrail
    save()
  }
  if (m.rearm && !m.recoveryPriority) {
    const roofedHut = expeditionStep && !m.hutSkipped && m.hut?.index>=75
    const atRoofedHut = roofedHut && dist(a.here(),m.hut.center)<15 && a.here()[1]>=m.hut.center[1]-4
    if (roofedHut && !m.hut.bedOmitted && !m.nether?.bedVerified && !atRoofedHut &&
        a.here()[1]>=m.hut.center[1]-4) {
      if (await advanceToRecovery(a,add(m.hut.center,[0,0,3]),{
        fullPath:true,guarded:!a.has('shield'),avoidBacktrack:true,avoidWaterEntry:true,
      })) return '先回已经封顶的小屋躲避'
      return rebuildLateEquipment(a,m,save,log)
    }
    if (atRoofedHut && !m.hut.complete) {
      if (!m.hut.planksOnly && m.needed==='bed' && !a.sum(item=>item.endsWith('_bed'))) return rebuildLateEquipment(a,m,save,log)
      return await baseStep(a,m,save,log,expeditionStep,chooseScoringTask) || '先封好小屋'
    }
    if (atRoofedHut && ((!m.hut.bedOmitted && !m.nether?.bedVerified) || !m.nether?.bedDoorClosed)) return expeditionStep(a,m,save)
    return rebuildLateEquipment(a,m,save,log)
  }
  const constructingBase = name === 'supply_base' && m.anchor && !baseReady
  const managesExpedition = expeditionStep && baseReady && a.status.dimension==='overworld'
  const daylightRecovery = m.ironRecovery==='pending' && dimension==='overworld' && !hutNight(a.status)
  if ((!managesExpedition || daylightRecovery) && !deferNightFoodExit && !returningFromMine &&
      (!constructingBase || a.status.food < 17) &&
      Date.now() >= (nextFoodStock.get(a) ?? 0) && /^(stone|iron|diamond|netherite)_/.test(a.tool('sword') || '') &&
      a.sum(n=>FOOD.test(n)) < 8 && (a.here()[1] >= (m.surface?.[1] ?? 60) - 5 || a.count('wheat') >= 3)) {
    nextFoodStock.set(a, Date.now() + 12000)
    if (await a.food({stock:8,exploreIfMissing:false,searchRadius:24})) return '补充随身食物储备'
  }
  if (name==='find_iron' && m.ironRecovery==='pending' && m.diamondArmorReached && !a.has('shield') &&
      dimension==='overworld' && safeForSupplies && a.here()[1]>=m.surface[1]-5) {
    const wood=a.sum(item=>item.endsWith('_planks'))+4*a.sum(item=>LOG_NAMES.has(item))
    if (wood<12) {
      if (hutNight(a.status)) return waitForNightCover(a,m,save,log,'夜间在掩护中等天亮补盾牌木材')
      if (!await a.gatherNearby?.('wood')) await a.gather('wood',{rearmingWood:true,minY:a.here()[1]-2})
      return '下矿前备足盾牌和工作台用木材'
    }
  }
  if (!m.openingWoodStocked && a.status.dimension === 'overworld' &&
      ['get_stone','find_coal','find_iron','find_diamond'].includes(name)) {
    const heightBelowSurface = m.surface[1] - a.here()[1]
    if (a.sum(item => LOG_NAMES.has(item)) >= OPENING_LOG_TARGET) {
      m.openingWoodStocked = true
      save()
      log('开局已备好 ' + OPENING_LOG_TARGET + ' 根原木')
    } else if (name === 'get_stone' && heightBelowSurface <= 8 && !plan.gear.hasStoneGradeTool('pickaxe')) {
      if (!a.tool('axe')) {
        if (await a.ensureSticks(2) && await a.station('crafting_table') && await a.ensurePlanks(3)) {
          await a.craft('wooden_axe')
          await a.reclaim('crafting_table')
        }
        return '制作采集备用木材的木斧'
      }
      await a.gather('wood')
      return '进矿前采集备用原木'
    } else if (a.tool('axe') && heightBelowSurface <= 12 && Date.now() >= (nextOpeningWoodStock.get(a) ?? 0)) {
      // A first descent can miss the opening wood task. Resume from real nearby logs,
      // and keep normal progression available if that part of the slope has no trees.
      if (await a.gatherNearby?.('wood')) return '补齐开局备用原木'
      nextOpeningWoodStock.set(a,Date.now()+12000)
    }
  }
  const waterReady = a.count('water_bucket') > 0
  if (name === 'find_iron' && m.ironRecovery!=='pending' && chooseScoringTask && a.inventory.offhand?.name === 'shield' &&
      /^(iron|diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '') &&
      /^(iron|diamond|netherite)_sword$/.test(a.tool('sword') || '') &&
      Object.values(a.inventory.armor || {}).filter(item=>/^(iron|diamond|netherite)_/.test(item?.name || '')).length >=
        (waterReady ? 2 : 3)) {
    const lightReady = a.count('torch') >= 8 ||
      a.count('coal') + a.count('charcoal') > MIN_SMELTING_FUEL &&
      (a.count('stick') > 0 || a.sum(name=>LOG_NAMES.has(name) || name.endsWith('_planks')) > 0)
    if (!m.prioritizeDiamond && lightReady && safeForSupplies && a.status.health >= 17 && a.status.food >= 16) {
      const decision = await chooseScoringTask({objective:'下一阶段计分路线',position:a.status.pos,
        health:a.status.health,food:a.status.food,armor:a.inventory.armor,options:[
          {label:'继续补齐铁甲和矿道补给',score:0,safety:'进一步降低受伤风险'},
          {label:'下探钻石矿，取得钻石并筹备钻甲',score:a.count('diamond')?0:15,followUpScore:60,
            waterBucket:waterReady,torches:a.count('torch'),
            safety:waterReady?'有水桶和至少两件铁级护甲':'三件铁级护甲，必须绕开岩浆'},
        ]})
      if (decision === 1) {
        m.prioritizeDiamond = true
        save()
        log('AIA 已选择优先下探钻石路线')
      }
    }
    if (m.prioritizeDiamond) name = 'find_diamond'
  }
  const nextUpgrade = name === 'find_iron' ? plan.gear.nextIronUpgrade() : undefined
  const ironReady = nextUpgrade && a.count('iron_ingot') >= nextUpgrade.cost
  const stonePickReady = name === 'get_stone' && !plan.gear.hasStoneGradeTool('pickaxe') &&
    (m.woodReturn || a.sum(item => STONE_DROPS.has(item)) >= 3)
  const tablePlanks = a.count('crafting_table') || hasNearbyTable(a, m) ? 0 : 4
  if (ironReady || stonePickReady) {
    const sticks = stonePickReady ? 2 : nextUpgrade.sticks || 0
    const otherPlanks = stonePickReady ? 0 : nextUpgrade.planks || 0
    const planksForSticks = a.count('stick') < sticks ? 2 : 0
    const wood = a.sum(item => item.endsWith('_planks')) + 4 * a.sum(item => LOG_NAMES.has(item))
    const needsWood = wood < planksForSticks + otherPlanks + tablePlanks
    if (needsWood && a.here()[1] < m.surface[1] - 6) {
      if (m.ironRecovery==='pending' && !m.ironRecoveryWoodRestock) {
        m.ironRecoveryWoodRestock = {}
        save()
      }
      await returnForToolWood(a,m,save,log)
      return '沿原矿道返回补充工具用木材'
    }
    const restock = m.ironRecoveryWoodRestock
    if (m.ironRecovery==='pending' && restock && safeForSupplies &&
        (a.here()[1]>=m.surface[1]-6 || !await hasMineRoof(a))) {
      if (wood<16 && (!restock.until || Date.now()<restock.until)) {
        if (!restock.until) {
          restock.until=Date.now()+35000
          save()
        }
        if (!await a.gatherNearby?.('wood'))
          await a.gather('wood',{rearmingWood:true,minY:a.here()[1]-2})
        return '备足本轮铁装和火把用木料'
      }
      delete m.ironRecoveryWoodRestock
      save()
    }
    if (m.woodReturn) {
      delete m.woodReturn
      save()
    }
  }
  const light = m.portalHutTask==='build' ? null : await lightTravel(a,m)
  if (light) return light
  if (name === 'supply_base') {
    if (!m.unlocked && m.ironRecovery!=='complete' && a.count('lapis_lazuli') < BASE_LAPIS_TARGET) {
      if (!await a.gatherNearby?.('lapis', { recoverDrops: true })) await a.gather('lapis')
      return '回基地前采集青金石 ' + a.count('lapis_lazuli') + '/' + BASE_LAPIS_TARGET
    }
    const result = await baseStep(a, m, save, log, expeditionStep, chooseScoringTask)
    return result || '基地补给与施工'
  }
  const craftable = plan.gear.readyGearUpgrades().filter(upgrade =>
    (m.ironRecovery!=='pending' || (recoveryNeedsPick ? upgrade.item==='diamond_pickaxe' : upgrade.resource==='iron_ingot')) &&
    (name!=='find_diamond' || !m.prioritizeDiamond || upgrade.resource!=='iron_ingot' ||
    ['pickaxe','shield','sword','bucket'].includes(upgrade.type)))
  let ready = craftable[0]
  if (chooseScoringTask && craftable.length > 1 && safeForSupplies && a.status.health >= 15 &&
      !['pickaxe','shield','bucket'].includes(ready.type)) {
    const armor = new Set(ARMOR_SLOTS.map(([,kind])=>kind))
    const pieces = quality => new Set([...a.inventory.items,...Object.values(a.inventory.armor || {})]
      .map(item => item?.name || '').filter(name => quality.test(name)).map(name => name.split('_').at(-1)))
    const proof = await a.call?.('advancements', {status:'completed',include_recipes:false,
      ids:['minecraft:story/obtain_armor','minecraft:story/shiny_gear']}).catch(()=>null)
    const earned = new Set(proof?.advancements?.map(item=>item.id.replace(/^minecraft:/,'')))
    const hasIronArmor = earned.has('story/obtain_armor') || [...pieces(/^iron_/)].some(kind => armor.has(kind))
    const hasDiamondArmor = earned.has('story/shiny_gear') || [...pieces(/^diamond_/)].some(kind => armor.has(kind))
    const options = craftable.map(upgrade => {
      const isArmor = armor.has(upgrade.type)
      const isDiamond = upgrade.resource === 'diamond'
      return { item:upgrade.item,label:'制作'+upgrade.label,material:upgrade.resource,cost:upgrade.cost,
        score:!isArmor ? 0 : isDiamond ? (hasDiamondArmor?0:60) : (hasIronArmor?0:5) }
    })
    const chosen = await chooseScoringTask({objective:'可制作装备与计分成就',health:a.status.health,
      food:a.status.food,armor:a.inventory.armor,options})
    if (Number.isInteger(chosen) && craftable[chosen]) ready = craftable[chosen]
  }
  if (ready) {
    if (!(await a.ensureSticks(ready.sticks || 0))) return name
    if (await a.station('crafting_table') && await a.ensurePlanks(ready.planks || 0)) {
      await a.craft(ready.item)
      await a.reclaim('crafting_table')
    }
    return '制作 ' + ready.item
  }
  if (name === 'gather_wood') {
    const journal=process.env.MC_NMO_RETURN_JOURNAL
    const woodForTools=a.sum(n=>LOG_NAMES.has(n))*4+a.sum(n=>n.endsWith('_planks'))
    if (!returningFromMine && m.ironRecovery==='pending' && dimension==='overworld' && journal &&
        !a.tool('pickaxe') && woodForTools<8 && a.here()[1]<m.surface[1]-3 &&
        a.status.on_ground && !a.status.in_water && !a.status.in_lava && !a.status.on_fire &&
        (a.here()[1]<=60 || m.woodReturn || await hasMineRoof(a))) {
      if (await a.gatherNearby?.('wood')) return '在矿道就近取得补装木材'
      const start=a.here()
      await returnForToolWood(a,m,save,log,{shortClimb:true})
      if (dist(a.here(),start)>.5) return '失装后沿已走矿道出洞补木'
    }
    if (m.rearmingAtSurface && (!returningFromMine || woodForTools>=8 || a.tool('pickaxe'))) {
      delete m.rearmingAtSurface
      save()
    }
    if (returningFromMine && m.surface && journal && !a.tool('pickaxe') && woodForTools<8 &&
        (m.rearmingAtSurface || a.here()[1]<m.surface[1]-3 && await hasMineRoof(a))) {
      if (!m.rearmingAtSurface) {
        m.rearmingAtSurface=true
        save()
      }
      if (await a.gatherNearby?.('wood')) return '在矿道出口就近采木补装备'
      await followRecordedExit(a,m,m.surface,save,log,journal,'已沿原路到地表补木',
        {shortClimb:true,allowLocalSurface:true,allowCanopy:true})
      if (m.reachedBuildSurface) {
        delete m.reachedBuildSurface
        delete m.rearmingAtSurface
        save()
      }
      return '失装缺木，沿原矿道回地面'
    }
    if (!a.tool('axe') && woodForTools >= 12) {
      if (!(await a.ensureSticks(2))) return name
      if (await a.station('crafting_table') && await a.ensurePlanks(3)) {
        await a.craft('wooden_axe')
        await a.reclaim('crafting_table')
      }
    } else await a.gather('wood')
  } else if (name === 'wood_tools') {
    if (!(await a.ensureSticks(2))) return name
    if (await a.station('crafting_table') && await a.ensurePlanks(3)) {
      await a.craft('wooden_pickaxe')
      if (!a.tool('sword') && a.count('stick') && (await a.ensurePlanks(2))) await a.craft('wooden_sword')
      await a.reclaim('crafting_table')
    }
  } else if (name === 'get_stone') {
    const kind = ['pickaxe', 'sword', 'axe'].find((k) => !plan.gear.hasStoneGradeTool(k))
    const cost = kind === 'sword' ? 2 : 3
    if (a.sum((n) => STONE_DROPS.has(n)) < cost) {
      await a.gather('stone')
      return name
    }
    if (!(await a.ensureSticks(kind === 'sword' ? 1 : 2))) return name
    if (await a.station('crafting_table')) {
      await a.craft('stone_' + kind)
      await a.reclaim('crafting_table')
    }
  } else if (name === 'find_coal') await a.gather('coal')
  else if (name === 'find_iron') {
    if (ironReady) {
      if (await a.ensureSticks(nextUpgrade.sticks || 0))
        await a.ensurePlanks((nextUpgrade.planks || 0) + tablePlanks)
    } else {
      const raw = a.count('raw_iron')
      const remaining = nextUpgrade ? nextUpgrade.cost - a.count('iron_ingot') : 4
      const batchingArmor = safeForSupplies && a.inventory.offhand?.name==='shield' &&
        ['chestplate','leggings','helmet','boots'].includes(nextUpgrade?.type) &&
        (fuel==='coal' || fuel==='charcoal')
      const batchSize = Math.min(8, Math.max(batchingArmor ? 4 : 1, remaining))
      const journal=process.env.MC_NMO_RETURN_JOURNAL
      if (m.ironRecovery==='pending' && raw===0 && m.ironDryAttempts>=4 && safeForSupplies &&
          a.status.on_ground && journal && m.surface && a.here()[1]<m.surface[1]-6) {
        const origin=a.here()
        const previous=m.lastIronRelocation
        const repeats=previous?.until>Date.now() && dist(origin,previous.origin)<=14
        const canRelocate = a.inventory.offhand?.name==='shield' ||
          a.tool('pickaxe') && a.tool('sword') && !(a.status.nearest_hostile?.dist<=12)
        if (repeats && canRelocate && a.status.health>=14 &&
            !a.status.in_water && !a.status.in_lava && !a.status.on_fire) {
          const deeper=origin[1]>18 && await a.stair?.(origin[1]-1,
            {exploreIfBlocked:false,avoidBacktrack:true})
          const moved=deeper || await a.explore?.(previous.origin,
            {localExit:true,seekUnvisited:true,minY:origin[1]-1})
          delete m.ironRelocation
          delete m.ironDryAttempts
          save()
          if (moved) return '同一采铁区反复折返，改开未走过的矿道'
        } else {
          const route=m.ironRelocation ??= {origin}
          const moved=await followRecordedExit(a,route,m.surface,save,log,journal,'已离开堵塞的采铁区',
            {shortClimb:true,allowLocalSurface:true,allowCanopy:true,exploreIfBlocked:false})
          if (route.reachedBuildSurface || dist(a.here(),route.origin)>=8) {
            m.lastIronRelocation={origin:route.origin,until:Date.now()+180000}
            delete m.ironRelocation
            delete m.ironDryAttempts
          }
          save()
          if (moved) return '沿已走矿道离开堵塞采铁区'
        }
      }
      if (raw >= batchSize) {
        delete m.ironRelocation
        delete m.ironDryAttempts
        if (fuel) await a.smelt('raw_iron', fuel)
        else await a.gather('coal')
      } else {
        const topUpFuel = a.count('coal') + a.count('charcoal') < COAL_TOP_UP_THRESHOLD
        const start = a.here()
        if (m.ironRecovery==='pending' && safeForSupplies && await a.recoverValuableDrops?.({
          names:['raw_iron'],quick:true,preferStand:true,stepDown:true,
        })) return '先拾取矿道里已挖出的粗铁'
        const nearbyIron = topUpFuel && await a.gatherNearby?.('iron',{recoverDrops:true})
        if (topUpFuel && !nearbyIron && await a.gatherNearby?.('coal'))
          return '顺手补足照明和熔炼用煤'
        const progressed = nearbyIron || await a.gather('iron')
        await a.refresh()
        const advanced=a.count('raw_iron')>raw || dist(start,a.here())>=1
        if (advanced) lastIronAdvance.set(a,Date.now())
        if (advanced || progressed || a.approachingOre) {
          delete m.ironRelocation
          delete m.ironDryAttempts
        } else m.ironDryAttempts = Math.min(4,(m.ironDryAttempts || 0) + 1)
        const settled=!batchingArmor || Date.now()-(lastIronAdvance.get(a) ?? -Infinity)>=8000
        if (a.count('raw_iron') && fuel && m.ironDryAttempts >= 4 && settled) {
          delete m.ironDryAttempts
          if (batchingArmor) log('暂未找到可采铁矿，先熔炼已有粗铁 × '+a.count('raw_iron'))
          await a.smelt('raw_iron', fuel)
        }
      }
      save()
    }
  } else if (name === 'find_diamond') {
    if (recoveryNeedsPick && a.count('diamond')<3 && a.takeStored && safeForSupplies &&
        Date.now()>=(nextRearmStorage.get(a) || 0)) {
      nextRearmStorage.set(a,Date.now()+12000)
      if (await a.takeStored('diamond',3)) return '用已存钻石补做钻石镐'
      const start=a.here()
      const supply=a.findStoredSupply?.('diamond',3-a.count('diamond'),64)
      if (supply && supply.distance>16 && Math.abs(supply.pos[1]-start[1])<=8) {
        try {
          await a.move(supply.pos,12)
        } catch (error) {
          if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
        }
        await a.refresh()
        if (dist(a.here(),supply.pos)<supply.distance-1) return '前往仓储记录中的钻石补给点'
      }
    }
    const needsTorches = a.count('torch') < 8 && a.count('coal') + a.count('charcoal') > MIN_SMELTING_FUEL
    const lacksWood = !a.sum(n => LOG_NAMES.has(n) || n.endsWith('_planks')) && !a.count('stick')
    const needsPickWood = recoveryNeedsPick && a.count('diamond')>=3 &&
      a.sum(n=>n.endsWith('_planks')) + 4*a.sum(n=>LOG_NAMES.has(n)) <
        tablePlanks + (a.count('stick')<2 ? 2 : 0)
    if (needsPickWood || lacksWood && (a.count('diamond') >= 3 || needsTorches)) {
      if (a.here()[1] < m.surface[1] - 6) {
        const journal = process.env.MC_NMO_RETURN_JOURNAL
        if (journal) {
          const route = m.woodReturn ??= {}
          await followRecordedExit(a, route, m.surface, save, log, journal, '已回到可补充木材的地表')
        } else await a.stair(m.surface[1], { exploreIfBlocked: false })
        return '钻石作业缺木材，沿已走矿道返回地表'
      }
      if (m.woodReturn) {
        delete m.woodReturn
        save()
      }
      await a.gather('wood')
      return '补充钻石作业所需木材'
    }
    if (needsTorches && await a.ensureSticks(miningTorchSticks(a,m))) {
      await a.craft('torch')
      return name
    }
    const qualified = plan.equippedDiamond()
    const before = a.count('diamond')
    const immediate = await a.gatherNearby?.('diamond',{recoverDrops:true})
    if (!immediate) {
      if (a.count('coal') < COAL_TOP_UP_THRESHOLD && await a.gatherNearby?.('coal')) return '顺手采集可直接挖的煤'
      if (a.count('raw_iron') + a.count('iron_ingot') < 4 && await a.gatherNearby?.('iron'))
        return '顺手采集可直接挖的铁'
      await a.gather('diamond')
    }
    const carried = a.count('diamond')
    if (qualified && carried !== before) {
      m.diamonds = carried
      save()
    }
  } else if (name === 'eat_food' || name === 'hunt_food') await a.food()
  else throw Error('未知生存阶段 ' + name)
  return name
}
async function runSurvival(env, { log = console.log, sleep = delay, signal, knownDiamondArmor = false } = {}) {
  let stopDefense
  const modelHooks = { log, signal }
  const chooseTarget = createNmoPlanner(env, modelHooks)
  const chooseScoringTask = createNmoPlanner(env, modelHooks)
  const api = new NmoClient(env),
    ownSession = !api.token
  if (ownSession) {
    if (!env.MC_AGENT_USERNAME || !env.MC_AGENT_PASSWORD) throw Error('需要 MC_AGENT_TOKEN 或本机 NMO 登录凭据')
    api.token = (
      await api.request('auth/login', { username: env.MC_AGENT_USERNAME, password: env.MC_AGENT_PASSWORD })
    ).token
  }
  try {
    const first = await waitReady(api, sleep, {signal}),
      { memory, save, file } = checkpoint(env, api, first)
    if (knownDiamondArmor && !memory.diamondArmorReached) {
      memory.diamondArmorReached = true
      if (memory.recoveryPriority) memory.recoveringDiamondGear = true
      else if (memory.death && !memory.wasArmed && !memory.ironRecovery) {
        memory.ironRecovery = 'pending'
        delete memory.rearm
      }
      save()
    }
    const ledger = createStorageLedger(memory.world, { directory: env.MC_STORAGE_LEDGER_DIR, log })
    let storageDimension=first.dimension
    const journal = env.MC_NMO_RETURN_JOURNAL || file + '.trail.jsonl'
    fs.mkdirSync(path.dirname(journal), { recursive: true })
    let lastCell
    const recordedApi = { call: async (action, body) => {
      signal?.throwIfAborted()
      const receipt = await api.call(action, body, {signal})
      let entry
      if (action === 'status' && receipt.ready && receipt.dimension && Array.isArray(receipt.pos)) {
        storageDimension = receipt.dimension
        const cell = [storageDimension,...receipt.pos.map(Math.floor)].join(',')
        if (cell !== lastCell) entry = {kind:'status',dimension:storageDimension,pos:receipt.pos}
        lastCell = cell
      } else if (['move_to','control','dig','place'].includes(action)) {
        entry = {kind:'action',endpoint:action,body,result:receipt}
      }
      if (entry) fs.appendFileSync(journal, JSON.stringify({time:new Date().toISOString(),...entry}) + '\n')
      recordNmoStorage(ledger, storageDimension, action, body, receipt)
      const window=action==='window/view' ? receipt : action==='window/act' ? receipt?.window : null
      const stacks=window?.sections?.container
      const target=body?.target?.pos ?? body?.pos
      if (storageDimension==='overworld' && memory.anchor && target && isStorageBlock(window?.target) &&
          Array.isArray(stacks) && dist(target,add(memory.anchor,depotStorageOffset))===0) {
        const current=stacks.reduce((count,stack)=>count+(stack.name==='diamond' ? stack.count : 0),0)
        if (current!==memory.diamondsBanked) {
          memory.diamondsBanked=current
          save()
        }
      }

      return receipt
    } }
    const loopback = ['127.0.0.1','localhost','[::1]'].includes(new URL(api.base).hostname)
    const a = actions(recordedApi, memory, save, log, chooseTarget, {
      batchTerrain: env.MC_NMO_BATCH_TERRAIN !== '0',
      fastWoodApproach: env.MC_NMO_FAST_WOOD_APPROACH === '1',
    }),
      plan = strategy(a, memory)
    a.surfaceLightSurvey = loopback && env.MC_NMO_LIGHT_PREBUILD === '1'
    stopDefense = a.startDefense()
    a.findStoredSupply = (item, amount, range) => ledger.find(a.status.dimension,item,a.here(),range)
      .find(box=>box.items[item]>=amount)
    a.takeStored = async (item, min, range=16) => {
      if (a.count(item)>=min) return true
      const records = ledger.find(a.status.dimension, item, a.here(), range)
      if (item==='diamond' && a.status.dimension==='overworld' && memory.anchor && memory.diamondsBanked>0) {
        const pos=add(memory.anchor,depotStorageOffset)
        if (dist(a.here(),pos)<=Math.min(9,range) && !records.some(box=>dist(box.pos,pos)===0)) records.push({pos})
      }
      for (const box of records) {
        try {
          if (!isStorageBlock((await a.block(box.pos)).name)) continue
          const target = { pos: box.pos }
          const view = await a.call('window/view', { target })
          if (!isStorageBlock(view.target)) continue
          const available = (view.sections?.container || []).reduce((n, stack) => n + (stack.name === item ? stack.count : 0), 0)
          if (!available) continue
          const count = Math.min(available, min - a.count(item))
          await a.call('window/act', { target, ops: [{ op: 'take', from: 'container', item, count }] })
          await a.refresh()
          if (a.count(item) >= min) return true
        } catch (error) {
          if (!recoverable.has(error.code) && !['inventory_full', 'no_window', 'missing_item'].includes(error.code)) throw error
        }
      }
      return false
    }
    const lateFile = env.MC_NMO_LATE_STAGES === '1' ? path.join(__dirname, 'nmo-full-route.js') : env.MC_NMO_LATE_STAGES
    const moveWithPreview = body => recordedApi.call('move_to',body)
    const expeditionStep = lateFile ? async (a, m, save) => {
      if (!fs.existsSync(lateFile)) return '等待后段模块'
      return require(lateFile).step(a, m, save, { env, signal, log, moveWithPreview,
        advanceOnSurface: target=>advanceToRecovery(a,target,{fullPath:true,guarded:true,avoidBacktrack:true,avoidWaterEntry:true}),
        advance: (target,options) => advanceNetherPath(a,target,moveWithPreview,options),
        bridgeTo: (target,options) => advanceNetherPath(a,target,moveWithPreview,{...options,bridgeOnly:true}),
        journal })
    } : undefined
    let previous,
      nextConnect = 0,
      failures = 0
    while (!signal?.aborted) {
      let pollDelay = 650
      try {
        const at = Date.now()
        const status = await api.call('status',undefined,{signal})
        if (signal?.aborted) break
        const sinceDeath=at-Number(status.last_death?.t)
        if (status.alive===false || sinceDeath>=0 && sinceDeath<5000) pollDelay=150
        if (status.gamemode && status.gamemode !== 'survival') throw Error('角色当前模式为 ' + status.gamemode)
        if (status.ready && status.alive !== false && !status.busy) {
          if (status.server !== first.server ||
              (status.dimension !== first.dimension && !(lateFile && memory.nether?.portal)))
            throw Error('角色已切换世界，需重新启动并核对存档')
          await a.refresh()
          const stage = await runStep(a, memory, save, plan, log, expeditionStep, chooseScoringTask,env.MC_NMO_TRIAL_AFTER_HUT)
          if (stage !== previous) log('当前阶段 ' + stage)
          previous = stage
          failures = 0
        }
      } catch (e) {
        if (signal?.aborted) break
        if (e.code==='dead') pollDelay=150
        if (
          ['invalid_token', 'unauthorized', 'invalid_credentials'].includes(e.code) ||
          /角色当前模式|切换世界/.test(e.message)
        )
          throw e
        if (e.code === 'not_connected' && Date.now() >= nextConnect) {
          nextConnect = Date.now() + 15000
          try {
            await api.call('connect', {})
          } catch (connectError) {
            log('等待重新连接 ' + connectError.message)
          }
        }
        log('动作暂停并重新观测 ' + e.message)
        if (
          !recoverable.has(e.code) &&
          ![
            'not_ready',
            'not_connected',
            'interrupted',
            'busy',
            'inventory_full',
            'missing_ingredients',
            'missing_item',
            'no_such_entity',
          ].includes(e.code) &&
          ++failures >= 5
        )
          throw e
      }
      if (a.retreating && a.status.health<=12 && a.status.nearest_hostile?.dist<=12)
        pollDelay=Math.min(pollDelay,180)
      await sleep(pollDelay)
    }
  } finally {
    await stopDefense?.()
    if (ownSession && api.token) await api.request('auth/logout', {})
  }
}
if (require.main === module) {
  try {
    process.loadEnvFile()
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const stop = new AbortController()
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => stop.abort())
  runSurvival(process.env, { signal: stop.signal }).catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
}
module.exports = { runSurvival, runStep, strategy, checkpoint, waitForNightCover }
