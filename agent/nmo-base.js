const { DEPOT } = require('../supply-base')
const { AIR, FOOD, add, dist, recoverable } = require('./nmo-actions')
const { torchSupply, lightConstruction, hutNight, BASE_LIGHT_RADIUS } = require('./nmo-base-lighting')
const { Vec3 } = require('vec3')
const { farmPlots } = require('./base-farm')
const { LOG_NAMES } = require('./config')
const parts = DEPOT
const valuable = /^(diamond|emerald|gold_ingot|lapis_lazuli)$/
const cooked = {
  beef: 'cooked_beef',
  porkchop: 'cooked_porkchop',
  mutton: 'cooked_mutton',
  chicken: 'cooked_chicken',
  potato: 'baked_potato',
}
const fits = (p, b) =>
  (p.names.includes(b.name) || (p.id === 'indicator' && b.name === 'redstone_wall_torch')) &&
  Object.entries(p.properties).every(([key, value]) => b.properties?.[key] === value)
const location = (anchor, id) => add(anchor, parts.find((p) => p.id === id).offset)
const woodTypes = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak']
const { hutBlueprint, hutItem, hutBlockMatches } = require('../starter-hut')
const { expeditionReadiness, retreatReason } = require('./expedition')
const catalog = require('minecraft-data')('1.21.11')
const woolNames = Object.keys(catalog.itemsByName).filter(name=>name.endsWith('_wool'))
const woolDyeSources = {
  white: ['bone_meal','lily_of_the_valley'],
  light_gray: ['azure_bluet','oxeye_daisy','white_tulip'],
  black: ['ink_sac'],
  red: ['poppy','red_tulip','beetroot'],
  yellow: ['dandelion'],
  blue: ['cornflower'],
  pink: ['pink_tulip','pink_petals'],
  orange: ['orange_tulip'],
  magenta: ['allium'],
  light_blue: ['blue_orchid'],
}
const safeDyeFlowers = /^(?:lily_of_the_valley|azure_bluet|oxeye_daisy|.*_tulip|poppy|dandelion|cornflower|pink_petals|allium|blue_orchid)$/
const durability = (i) =>
  i?.durability?.[0] ?? (catalog.itemsByName[i?.name]?.maxDurability || 0) - (i?.durability_used || 0)
const recipes = {
  chest: { planks: 8 },
  crafting_table: { planks: 4 },
  furnace: { stone: 8 },
  barrel: { wooden_slab: 2, planks: 6 },
  iron_pickaxe: { iron_ingot: 3, stick: 2 },
  iron_sword: { iron_ingot: 2, stick: 1 },
  shield: { iron_ingot: 1, planks: 6 },
  wooden_hoe: { planks: 2, stick: 2 },
  bucket: { iron_ingot: 3 },
  torch: { fuel: 1, stick: 1 },
}
const bedSheepRetry = new WeakMap()
const hutDecisionRetry = new WeakMap()
async function material(a, item, min = 1, options) {
  if (a.count(item) >= min) return true
  if (await a.takeStored?.(item, min)) return true
  if (item === 'torch' || item === 'wall_torch') return torchSupply(a)
  if (item === 'planks') return a.ensurePlanks(min)
  if (item === 'stick') return a.ensureSticks(min)
  if (item === 'stone' || item === 'cobblestone') {
    if (item === 'stone' && a.count('cobblestone') + a.count('cobbled_deepslate') >= min) return true
    if (item==='cobblestone' && options &&
        await a.recoverValuableDrops?.({target:a.here(),names:['cobblestone'],quick:true,shallow:true,
          preferStand:true,stepDown:true}))
      return a.count(item)>=min
    if (item==='cobblestone' && options && a.find && a.status?.on_ground && a.status.health>=14 &&
        !a.status.in_water && !a.status.in_lava && !a.status.on_fire && !(a.status.nearest_hostile?.dist<=10)) {
      const pos=a.here()
      const face=(await a.find(['stone'],2,8)).find(b=>b.pos[1]===pos[1] && dist(pos,b.pos)===1)
      if (face && isSafeTravelFloor(await a.block(add(pos,[0,-1,0]))) &&
          await a.gather('cobble',{within:{center:pos,radius:5},minY:pos[1]})) return a.count(item)>=min
    }
    await a.gather(item === 'stone' ? 'stone' : 'cobble',options)
    return false
  }
  if (item === 'fuel') {
    if (a.count('coal') + a.count('charcoal') >= min) return true
    await a.gather('coal')
    return false
  }
  if (item === 'iron_ingot' || item === 'glass') {
    const raw = item === 'glass' ? 'sand' : 'raw_iron'
    if (a.count(raw) < min - a.count(item)) {
      if (item === 'glass') {
        const sand = (await a.find(['sand'], 32, 4))[0]
        if (sand) await a.call('dig', { pos: sand.pos, collect: true, stop_on: ['hurt','death'] })
        else {
          const distant=(await a.find(['sand'],128,1))[0]
          if (distant && a.here()[1]-distant.pos[1]>4 && await a.descendLeafPerch?.({allowShortFall:true})) return false
          await a.explore(undefined,{toward:distant?.pos})
        }
      } else await a.gather('iron')
    } else {
      const fuel = a.count('coal') ? 'coal' : a.count('charcoal') ? 'charcoal' : null
      if (fuel) await a.smelt(raw,fuel)
      else if (item === 'glass') {
        const glassNeeded=min-a.count(item)
        if (await a.ensurePlanks(Math.ceil(glassNeeded*2/3))) {
          const wood = a.inventory.items.find(stack=>stack.name.endsWith('_planks'))
          if (wood) await a.smelt(raw,wood.name,glassNeeded)
        }
      } else await material(a,'fuel')
    }
    return false
  }
  if (item === 'wooden_slab' || item === 'wooden_door') {
    const missing = min-a.sum(n=>hutItem(n,item))
    if (missing<=0) return true
    const unit = item === 'wooden_slab' ? 3*Math.ceil(missing/6) : 6
    let wood = woodTypes.find((w) => a.count(w + '_planks') >= unit)
    if (!wood) {
      wood = woodTypes.filter(w=>a.count(w+'_log')).sort((x,y)=>a.count(y+'_planks')-a.count(x+'_planks'))[0]
      if (wood) await a.craft(wood + '_planks', Math.min(unit-a.count(wood+'_planks'),4*a.count(wood+'_log')))
      else await a.gather('wood')
      return false
    }
    if (!await a.station('crafting_table') || a.count(wood + '_planks') < unit) return false
    await a.craft(wood + (item === 'wooden_slab' ? '_slab' : '_door'), missing)
    return a.sum((n) => hutItem(n, item)) >= min
  }
  if (item === 'bed') {
    if (a.sum((n) => n.endsWith('_bed'))) return true
    const wool = a.inventory.items.find((i) => i.name.endsWith('_wool') && i.count >= 3)
    if (!wool) {
      const whiteMissing=3-a.count('white_wool')
      if (a.count('string')>=4*whiteMissing) {
        await a.craft('white_wool',whiteMissing)
        return false
      }
      if (await matchBedWool(a)) return false
      if (await a.recoverValuableDrops?.({names:woolNames,quick:true,preferStand:true})) return false
      const now=Date.now()
      const retry=bedSheepRetry.get(a) ?? new Map()
      bedSheepRetry.set(a,retry)
      for (const [id,until] of retry) if (until<=now) retry.delete(id)
      const y=a.here()[1]
      const cost=entity=>entity.dist+2*Math.abs(entity.pos[1]-y)
      const sheepNearby=(await a.call('get_entities',{types:['sheep'],radius:80})).entities
        .sort((left,right)=>cost(left)-cost(right))
      const sheep=sheepNearby.find(entity=>!retry.has(entity.id))
      if (sheep) {
        if (sheep.dist > 4) {
          const before=a.here()
          try {
            const result=await a.call('move_to',{entity_id:sheep.id,range:sheep.dist>14?6:2.5,timeout:3200,
              allow_partial:true,stop_on:['hurt','death']})
            if (result.interrupted_by || result.dimension_changed)
              throw Object.assign(Error('寻找羊毛的移动被中断'),{code:'movement_interrupted'})
            await a.refresh()
            if (dist(before,sheep.pos)-dist(a.here(),sheep.pos)>=1) return false
          } catch (error) {
            if (error.code==='interrupted')
              throw Object.assign(Error('寻找羊毛的移动被中断'),{code:'movement_interrupted'})
            if ((!recoverable.has(error.code) || error.code==='movement_interrupted') && error.code!=='no_such_entity')
              throw error
          }
          retry.set(sheep.id,Date.now()+20000)
          return false
        }
        if (a.tool('sword')) await a.equip(a.tool('sword'))
        const result=await a.call('attack', { entity_id: sheep.id, timeout: 4500, stop_on: ['hurt','death'] })
        if (result?.interrupted_by || result?.dimension_changed) return false
        if (result?.killed===false && result.hits===0) {
          retry.set(sheep.id,Date.now()+20000)
          return false
        }
        await a.refresh()
        await a.recoverValuableDrops?.({target:sheep.pos,names:woolNames,quick:true,preferStand:true})
      }
      else {
        await seekBedWool(a,sheepNearby[0]?.pos)
      }
      return false
    }
    if (!await a.ensurePlanks(3)) return false
    const table = await a.station('crafting_table')
    if (!table) return false
    const planks = a.inventory.items.filter(stack=>stack.name.endsWith('_planks'))
      .flatMap(stack=>Array(Math.min(3,stack.count)).fill(stack.name)).slice(0,3)
    if (planks.length < 3) return false
    const bed = wool.name.replace('_wool','_bed')
    const grid = [wool.name,wool.name,wool.name,...planks]
    await a.call('window/act',{target:{pos:table},ops:[
      ...grid.map((item,slot)=>({op:'put',to:'grid',item,slot,count:1})),
      {op:'take',from:'output',item:bed,count:1},
    ]})
    await a.refresh()
    return a.sum((n) => n.endsWith('_bed')) > 0
  }
  const needs = recipes[item]
  if (!needs) throw Error('缺少材料方案 ' + item)
  for (const [ingredient, qty] of Object.entries(needs)) if (!(await material(a, ingredient, qty))) return false
  if (item !== 'crafting_table') {
    if (!await a.station('crafting_table')) return false
    // Setting up a temporary table can take four planks from the recipe.
    if (needs.planks && !await a.ensurePlanks(needs.planks)) return false
  }
  await a.craft(item)
  return a.count(item) >= min
}
async function seekBedWool(a,toward) {
  const uphill = toward && toward[1] - a.here()[1] > 4
  if (toward) {
    const approach={toward,localExit:true}
    if (uphill) approach.minY=a.here()[1]
    if (await a.explore(undefined,approach)) return
  } else if (await a.explore()) return
  await a.refresh()
  const status=a.status
  if (!status?.on_ground || status.in_water || status.in_lava || status.on_fire ||
      status.nearest_hostile?.dist<=8) return
  if (await a.descendLeafPerch?.({allowShortFall:true})) return
  if (!toward && await a.explore(undefined,{localExit:true})) return
  const level=a.here()[1]
  if (await a.stair?.(level+1,{toward,exploreIfBlocked:false,openLanding:true,avoidBacktrack:true})) return
  if (uphill) return
  await a.refresh()
  if (!a.status.on_ground || a.status.in_water || a.status.in_lava || a.status.on_fire ||
      a.status.nearest_hostile?.dist<=8 || a.here()[1]!==level) return
  await a.stair?.(level-1,{toward,exploreIfBlocked:false,handSoftOnly:true,avoidBacktrack:true})
}

async function matchBedWool(a) {
  const carried=woolNames.map(name=>({name,count:a.count(name)}))
  if (carried.reduce((total,item)=>total+item.count,0)<3) return false
  const targets=carried.sort((left,right)=>right.count-left.count).map(({name,count})=>{
    const color=name.slice(0,-5)
    return {name,dye:color+'_dye',missing:3-count,sources:woolDyeSources[color] || []}
  })
  for (const {name,dye,missing} of targets) {
    if (a.count(dye)<missing) continue
    await a.craft(name,missing)
    return true
  }
  for (const {dye,missing,sources} of targets) {
    const shortage=missing-a.count(dye)
    if (sources.reduce((total,name)=>total+a.count(name),0)<shortage) continue
    await a.craft(dye,shortage)
    return true
  }
  if (!a.find || !a.guardedDig) return false
  const flowers=[...new Set(targets.filter(target=>target.missing<3)
    .flatMap(target=>target.sources.filter(name=>safeDyeFlowers.test(name))))]
  if (!flowers.length) return false
  const flower=(await a.find(flowers,3,8)).find(block=>flowers.includes(block.name) && dist(a.here(),block.pos)<=3)
  if (!flower) return false
  try {
    await a.guardedDig(flower.pos,true)
    return true
  } catch (error) {
    if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    return false
  }
}
const baseGround = /^(stone|dirt|grass_block|dirt_path|podzol|coarse_dirt|sandstone|granite|andesite|diorite|cobblestone|cobbled_deepslate|calcite|tuff|deepslate)$/
const clearable = /^(short_grass|tall_grass|fern|large_fern|dandelion|poppy|cornflower|oxeye_daisy|azure_bluet|lily_of_the_valley|allium|blue_orchid|(?:white|pink|orange|red)_tulip|leaf_litter|dead_bush|snow)$/
const hutVegetation = /^(?:.*_leaves|leaf_litter|wildflowers|pink_petals|moss_carpet|pale_moss_carpet|brown_mushroom|red_mushroom)$/
const siteOffsets = [[0, 0, 0]]
for (const radius of [4, 8, 12, 16, 20]) {
  for (let x = -radius; x <= radius; x += 4) {
    for (let z = -radius; z <= radius; z += 4) {
      if (Math.max(Math.abs(x), Math.abs(z)) === radius) siteOffsets.push([x, 0, z])
    }
  }
}
const foundations = parts.filter(p => p.offset[1] === 0)
const approaches = [[-3, 0, 0], [0, 0, 2], [2, 0, -2], [0, 0, -3]]
const treeLandingOffsets = []
for (let x = -3; x <= 3; x++) {
  for (let z = -3; z <= 3; z++) treeLandingOffsets.push([x, 0, z])
}
treeLandingOffsets.sort((a,b)=>Math.hypot(...a)-Math.hypot(...b))
const forestSites = [...treeLandingOffsets, ...siteOffsets.slice(1)]

async function descendForSite(a) {
  const dry = s => s?.ready && s.alive && s.dimension === 'overworld' && !hutNight(s) &&
    !s.in_water && !s.in_lava && !s.on_fire && s.health >= 12 && !(s.nearest_hostile?.dist <= 8)
  if (!dry(a.status) || !a.status.on_ground) return false
  const origin = a.here()
  const support = await a.block(add(origin,[0,-1,0]))
  const leaf = b => b.name.endsWith('_leaves') && b.diggable && String(b.properties?.waterlogged) !== 'true'
  const trunk = b => LOG_NAMES.has(b.name) && b.diggable && (!b.properties?.axis || b.properties.axis === 'y')
  if (!leaf(support) && !trunk(support)) return false
  const centered = (pos,feet) => Math.abs(pos[0]-feet[0]-.5) <= .22 && Math.abs(pos[2]-feet[2]-.5) <= .22 &&
    Math.abs(pos[1]-feet[1]) <= .1
  const hp = a.status.health
  const check = async () => {
    await a.refresh()
    if (!dry(a.status) || a.status.health < hp) {
      throw Object.assign(Error('树冠下降遇险，重新判断'),{code:'movement_interrupted'})
    }
  }
  if (leaf(support) && centered(a.status.pos,origin) && await a.descendLeafPerch?.()) return true
  // A nearby trunk can be completely enclosed in leaves. Probe its top locally.
  for (const [dx,,dz] of treeLandingOffsets) {
    if (Math.hypot(dx,dz)>2.3) break
    if (!dx && !dz && leaf(support)) continue
    let top = add(origin,[dx,1,dz])
    let b = await a.block(top)
    while (top[1]>origin[1]-3 && (AIR.has(b.name) || leaf(b))) {
      top = add(top,[0,-1,0])
      b = await a.block(top)
    }
    if (!trunk(b)) continue
    let lower = add(top,[0,-1,0])
    let ground = await a.block(lower)
    while (trunk(ground) && top[1]-lower[1]<32) {
      lower = add(lower,[0,-1,0])
      ground = await a.block(lower)
    }
    if (!baseGround.test(ground.name)) continue
    const feet = add(top,[0,1,0]), head = add(top,[0,2,0])
    const space = await Promise.all([head,feet].map(p=>a.block(p)))
    if (!space.every(b=>AIR.has(b.name) || leaf(b))) continue
    const eye = add(a.status.pos,[0,1.62,0])
    if ([head,feet].some((p,i)=>leaf(space[i]) && dist(eye,add(p,[.5,.5,.5]))>4.5)) continue
    try {
      for (const [i,p] of [head,feet].entries()) {
        if (!leaf(space[i])) continue
        await check()
        if (!a.status.on_ground || dist(a.here(),origin)>0) return false
        if (leaf(await a.block(p))) await a.guardedDig(p,false)
      }
      await check()
      if (!centered(a.status.pos,feet)) {
        await a.move(feet,0,{localStep:true})
        await check()
      }
      if (!a.status.on_ground || !centered(a.status.pos,feet)) continue
      // Recheck support after moving. Cut just one block before returning to the main loop.
      const [beneath,standing,...sides] = await Promise.all([[0,-1,0],[0,0,0],[1,0,0],[-1,0,0],
        [0,0,1],[0,0,-1]].map(off=>a.block(add(top,off))))
      if (!trunk(standing) || !trunk(beneath) && !baseGround.test(beneath.name) ||
          sides.some(b=>/water|lava|magma|campfire|cactus|fire|powder_snow/.test(b.name) ||
            String(b.properties?.waterlogged)==='true')) continue
      await a.guardedDig(top,false)
      for (let poll=0; poll<12; poll++) {
        await check()
        if (a.status.on_ground && centered(a.status.pos,top)) return true
        await new Promise(resolve=>setTimeout(resolve,100))
      }
      throw Object.assign(Error('等待从树干落稳'),{code:'movement_interrupted'})
    } catch (error) {
      if (!recoverable.has(error.code) || error.code==='movement_interrupted') throw error
    }
  }
  return false
}

async function inspectSite(a, anchor) {
  const floor = await a.block(add(anchor, [0, -1, 0]))
  if (!baseGround.test(floor.name)) return null
  const terrain = await Promise.all(foundations.map(p => a.block(add(add(anchor, p.offset), [0, -1, 0]))))
  if (terrain.some(block => !baseGround.test(block.name))) return null
  const blocks = await Promise.all(parts.map(piece => a.block(add(anchor, piece.offset))))
  if (blocks.some(block => !AIR.has(block.name) && !clearable.test(block.name))) return null
  const stands = []
  for (const offset of approaches) {
    const stand = add(anchor, offset)
    const [support, feet, head] = await Promise.all([
      a.block(add(stand, [0, -1, 0])), a.block(stand), a.block(add(stand, [0, 1, 0])),
    ])
    if (baseGround.test(support.name) && [feet, head].every(block => AIR.has(block.name) || clearable.test(block.name))) stands.push(stand)
  }
  return stands
}

async function chooseSite(a, memory, save, log) {
  const origin = a.here()
  const search = memory.siteSearch ??= { origin, index: 0, visited: [] }
  const offsets = search.treeLanding ? forestSites : siteOffsets
  if ((search.index===0 || search.index>=offsets.length) && await descendForSite(a)) {
    memory.siteSearch = {origin:a.here(),index:0,visited:[],treeLanding:true}
    log('选址时从树冠下降至 '+a.here().join(','))
    save()
    return null
  }
  const end = Math.min(search.index + 12, offsets.length)
  for (; search.index < end; search.index++) {
    for (const y of [0, -1, 1, -2, 2]) {
      const anchor = add(add(search.origin, offsets[search.index]), [0, y, 0])
      const stands = await inspectSite(a, anchor)
      for (const stand of (stands || []).sort((x,y)=>dist(origin,x)-dist(origin,y))) {
        try {
          if (dist(a.here(), stand) > 2) await a.move(stand, 1)
          await a.refresh()
          if (dist(a.here(), stand) > 2) continue
          delete memory.siteSearch
          log('确认可到达的基地工地 ' + anchor.join(','))
          return anchor
        } catch (error) {
          if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
        }
      }
    }
  }
  if (search.index === offsets.length) {
    const searched = pos => search.visited.some(checked=>Math.abs(pos[1]-checked[1])<=2 &&
      Math.hypot(pos[0]-checked[0],pos[2]-checked[2])<4)
    if (!searched(search.origin)) search.visited.push(search.origin)
    const directions = [[1, 0, 0], [0, 0, 1], [-1, 0, 0], [0, 0, -1]]
      .sort((x, y) => {
        const nearest = direction => Math.min(...search.visited.map(pos => dist(pos, add(origin, direction.map(v => v * 22)))))
        return nearest(y) - nearest(x)
      })
    const heading=directions[(search.relocationAttempts ?? 0) % directions.length]
    const toward=add(origin,heading.map(value=>value*24))
    search.relocationAttempts=(search.relocationAttempts ?? 0)+1
    save()
    await a.explore(undefined,{toward})
    await a.refresh()
    if (searched(a.here()) && a.status?.on_ground && !a.status.in_water && !a.status.in_lava &&
        !a.status.on_fire && !(a.status.nearest_hostile?.dist<=8)) {
      await a.stair(a.here()[1]+1,{toward,exploreIfBlocked:false,avoidBacktrack:true})
      await a.refresh()
    }
    if (!searched(a.here())) {
      search.origin = a.here()
      search.index = 0
      delete search.treeLanding
      delete search.relocationAttempts
    }
    if (search.visited.length > 12) search.visited.shift()
  }
  save()
  return null
}
async function farm(a, m, save) {
  const center = add(m.anchor, [-6, -1, 3])
  const ground = await a.block(center)
  if (ground.name !== 'water') {
    if (!/^(dirt|grass_block|farmland|air)$/.test(ground.name)) return false
    if (!a.count('water_bucket')) {
      if (!a.count('bucket')) {
        await material(a, 'bucket')
        return true
      }
      const water = (await a.find(['water'], 32, 16)).find((b) => Number(b.properties.level) === 0)
      if (!water) return false
      await a.call('interact', { pos: water.pos, item: 'bucket' })
      return true
    }
    if (!AIR.has(ground.name)) await a.call('dig', { pos: center, collect: false })
    await a.call('interact', { pos: center, item: 'water_bucket' })
    return true
  }
  for (const p of farmPlots(new Vec3(...center))) {
    const pos = p.toArray(),
      above = add(pos, [0, 1, 0]),
      crop = await a.block(above),
      soil = await a.block(pos)
    if (crop.name === 'wheat' && Number(crop.properties.age) === 7) {
      await a.call('dig', { pos: above, collect: true })
      return true
    }
    if (!AIR.has(crop.name) || !['farmland', 'grass_block', 'dirt'].includes(soil.name)) continue
    if (!a.count('wheat_seeds')) {
      const grass = (await a.find(['short_grass', 'tall_grass'], 20, 8))[0]
      if (!grass) return false
      await a.call('dig', { pos: grass.pos, collect: true })
      return true
    }
    if (soil.name !== 'farmland') {
      if (!a.tool('hoe')) {
        await material(a, 'wooden_hoe')
        return true
      }
      await a.call('interact', { pos, item: a.tool('hoe') })
      return true
    }
    await a.call('interact', { pos, item: 'wheat_seeds' })
    return true
  }
  return false
}
function hutCells(hut) {
  const cells=hutBlueprint({center:new Vec3(...hut.center),front:new Vec3(0,0,1),supports:hut.supports || []})
  return hut.planksOnly ? cells.filter(cell=>cell.block==='planks') : cells
}

function deferHutBed(m,save) {
  m.hut.deferredBed = m.hut.index++
  delete m.needed
  save()
  return '先搭建小屋墙体和屋顶，再补床'
}

function usePlankWalls(m,save) {
  if ((!m.plankWallsOnly && m.portalHutTask!=='build') || !m.hut || m.hut.complete || m.hut.planksOnly) return
  const done=hutCells(m.hut).slice(0,m.hut.index).filter(cell=>cell.block==='planks').length
  Object.assign(m.hut,{index:done,planksOnly:true,bedOmitted:true})
  delete m.hut.deferredBed
  if (m.needed!=='planks') delete m.needed
  save()
}

async function hutStep(a, m, save, log, deferLight=false) {
  if (m.hut?.complete) return false
  const constructionTorches = new Set((m.prebuildLighting?.placed || []).map(pos => pos.join(',')))
  const temporaryTorch = (block,pos) => block.name === 'torch' && constructionTorches.has(pos.join(','))
  const canClear = (block,pos) => clearable.test(block.name) || hutVegetation.test(block.name) || temporaryTorch(block,pos)
  if (!m.hut) {
    const preferred = [
      [7, 0, 0],
      [0, 0, 7],
      [-8, 0, -5],
      [0, 0, -8],
    ]
    const offsets = [...preferred, ...siteOffsets.filter(([x, , z]) => Math.hypot(x, z) >= 7)]
      .sort((a,b)=>Math.hypot(a[0],a[2])-Math.hypot(b[0],b[2]))
    const start = m.hutSearch?.index ?? 0
    const end = Math.min(start + 12, offsets.length)
    const squares = Array.from({ length: 25 }, (_, i) => [(i % 5) - 2, 0, Math.floor(i / 5) - 2])
    const cached = new Map()
    const read = pos => {
      const key=pos.join(',')
      if (!cached.has(key)) cached.set(key,a.block(pos))
      return cached.get(key)
    }
    let best
    for (let i = start; i < end; i++) {
      const horizontal = Math.hypot(offsets[i][0],offsets[i][2])
      if (best && horizontal >= best.cost) break
      for (const y of [0, 1, -1, 2, -2, 3, -3]) {
        const center = add(add(m.anchor, offsets[i]), [0, y, 0])
        const foundation = await read(add(center, [0, -1, 0]))
        if (!baseGround.test(foundation.name)) continue
        const feet = [...squares.map(p => add(center, p)), add(center, [0, 0, 3])]
        const floors = await Promise.all(feet.map(p => read(add(p, [0, -1, 0]))))
        const supports = []
        for (let j = 0; j < floors.length; j++) {
          if (baseGround.test(floors[j].name)) continue
          if (AIR.has(floors[j].name) && baseGround.test((await read(add(feet[j], [0, -2, 0]))).name))
            supports.push({ x: feet[j][0] - center[0], z: feet[j][2] - center[2] })
          else supports.push(null)
          if (supports.includes(null) || supports.length > 7) break
        }
        if (supports.includes(null) || supports.length > 7) continue
        let free = true
        const clearance = []
        for (let h = 0; h <= 3 && free; h++) {
          const cells = feet.map(p => add(p, [0,h,0]))
          const blocks = await Promise.all(cells.map(read))
          for (const [index,block] of blocks.entries()) {
            if (AIR.has(block.name)) continue
            if (!canClear(block,cells[index])) { free=false; break }
            clearance.push(cells[index])
          }
        }
        if (!free) continue
        const cost=horizontal+Math.abs(y)+supports.length*2+clearance.length*.8
        if (!best || cost<best.cost) best={center,supports,clearance,cost}
      }
    }
    if (!best) {
      m.hutSearch = {index:end === offsets.length ? 0 : end}
      save()
      return '分区检查小屋地形'
    }
    m.hut = {center:best.center,index:0,supports:best.supports,clearance:best.clearance,planksOnly:true,bedOmitted:true}
    delete m.hutSearch
    save()
  }
  if (!m.hut.prepared) {
    const center = m.hut.center
    const floor = Array.from({length:25}, (_, i) => [(i % 5) - 2,0,Math.floor(i / 5) - 2])
    const clearance=m.hut.clearance ?? [...floor,[0,0,3]].map(offset=>add(center,offset))
    for (const pos of clearance) {
      const block = await a.block(pos)
      if (canClear(block,pos)) {
        await a.call('dig',{pos,collect:temporaryTorch(block,pos),stop_on:['hurt','death']})
        return '清理小屋施工范围内的植被'
      }
    }
    m.hut.prepared = true
    delete m.hut.clearance
    save()
  }
  const cells = hutCells(m.hut)
  if (deferLight) while (cells[m.hut.index]?.block==='wall_torch') m.hut.index++
  const next = cells[m.hut.index]
  const placingDeferredBed = m.hut.deferredBed !== undefined && (!next || next.block==='wooden_door')
  const cell = placingDeferredBed ? cells[m.hut.deferredBed] : next
  if (!cell) {
    if (m.hut.planksOnly) {
      for (let i=0;i<cells.length;i++) {
        const block=await a.block(cells[i].position.toArray())
        if (hutItem(block.name,'planks')) continue
        m.hut.index=i
        save()
        return '补齐尚未核验的木板墙'
      }
      log('实地核验小屋木板墙完工，共 '+cells.length+' 格')
    }
    m.hut.complete = true
    save()
    return false
  }
  const pos = cell.position.toArray()
  const start = a.here()
  async function climbToHut(from) {
    await a.refresh()
    const s=a.status
    if (s.on_ground && !s.in_water && !s.in_lava && !s.on_fire && !(s.nearest_hostile?.dist<=8) &&
        dist(from,a.here())<1) {
      const options={toward:pos,exploreIfBlocked:false,avoidBacktrack:true}
      if (!await a.stair(from[1]+1,options) &&
          !await a.explore?.(undefined,{localExit:true,toward:pos,minY:from[1]}))
        await climbBackForSupplies(a,m,save,log,{minSurfaceY:m.hut.center[1]-2})
    }
    return '从采石处上台阶回小屋施工'
  }
  if (dist(start, pos) > 5) {
    try { await a.move(pos,3) }
    catch (error) {
      if (!['path_not_found','timeout','stalled'].includes(error.code)) throw error
      if (start[1]<m.hut.center[1]-1) return climbToHut(start)
      if (cell.phase!=='屋顶') throw error
      const stand=m.hut.center
      await a.refresh()
      const s=a.status
      if (!s.on_ground || s.in_water || s.in_lava || s.on_fire || s.nearest_hostile?.dist<=8) throw error
      const [floor,feet,head]=await Promise.all([a.block(add(stand,[0,-1,0])),a.block(stand),a.block(add(stand,[0,1,0]))])
      if (!isSafeTravelFloor(floor) || !isDryWalkSpace(feet) || !isDryWalkSpace(head)) throw error
      await a.move(stand,0)
      return '从小屋地面接近屋顶施工位'
    }
  }
  const footing=a.here()
  if (footing[1]<m.hut.center[1]-2) return climbToHut(footing)
  if (pos[1] === m.hut.center[1]) {
    const supports = [pos]
    if (cell.pair?.y === pos[1]) supports.push(cell.pair.toArray())
    for (const foot of supports)
      if (await repairFoundation(a,foot)) return '修补小屋地基'
  }
  async function matches() {
    const observed = new Map()
    for (const point of [cell.position, cell.pair].filter(Boolean)) {
      const b = await a.block(point.toArray())
      observed.set(point.toString(), { ...b, getProperties: () => b.properties })
    }
    return hutBlockMatches({ blockAt: (p) => observed.get(p.toString()) }, cell)
  }
  if (!(await matches())) {
    const item = a.inventory.items.find((i) => hutItem(i.name, cell.block))
    if (!item) {
      if (cell.block==='bed' && !placingDeferredBed) return deferHutBed(m,save)
      m.needed = cell.block
      save()
      return true
    }
    const current = await a.block(pos)
    if (current.name==='crafting_table' || canClear(current,pos)) {
      const temporaryTable=current.name==='crafting_table'
      await a.call('dig', { pos, collect: temporaryTable, stop_on: ['hurt', 'death'] })
      return temporaryTable ? '回收占据小屋施工格的工作台' : '清理小屋施工植被'
    }
    if (!AIR.has(current.name)) throw Error('小屋施工位置被占用 ' + pos.join(',') + ' ' + current.name)
    if (m.hut.planksOnly && cell.block==='planks') {
      const sides=[[0,-1,0],[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0]]
      const neighbors=await Promise.all(sides.map(offset=>a.block(add(pos,offset))))
      if (neighbors.every(block=>AIR.has(block.name))) {
        const support=add(pos,[0,-1,0])
        if (await repairFoundation(a,support)) return '补木板墙脚的支撑'
        await a.placeAt(item.name,support)
        return '垫一块木板支撑墙体'
      }
    }
    if (cell.look) {
      const stand = add(pos,cell.look.scaled(-2).toArray())
      if (cell.block === 'wooden_door' && (!baseGround.test((await a.block(add(stand,[0,-1,0]))).name) ||
          !AIR.has((await a.block(stand)).name))) {
        await a.move(add(pos,cell.look.scaled(-1).toArray()),0)
      } else await a.move(stand,0)
    }
    if (cell.block==='wall_torch') {
      await a.refresh?.()
      if (hutNight(a.status)) return '天亮后继续小屋照明'
    }
    try { await a.placeAt(item.name,pos) }
    catch (error) {
      if (!['path_not_found','timeout','stalled'].includes(error.code) || footing[1]>=m.hut.center[1]-1) throw error
      return climbToHut(footing)
    }
    if (!(await matches())) throw Error('小屋方块未通过朝向或配对检查 ' + cell.block + ' ' + pos)
  }
  if (cell.block==='bed') delete m.hut.bedOmitted
  if (placingDeferredBed) delete m.hut.deferredBed
  else m.hut.index++
  save()
  return true
}
function readiness(a) {
  const armor = a.inventory.armor || {},
    gear = {
      head: armor.head,
      torso: armor.chest,
      legs: armor.legs,
      feet: armor.feet,
      'off-hand': a.inventory.offhand,
    }
  const bot = {
    health: a.status.health,
    food: a.status.food,
    inventory: { items: () => a.inventory.items, slots: gear },
    getEquipmentDestSlot: (slot) => slot,
  }
  return expeditionReadiness(bot, { durability, foodReserve: () => a.sum((n) => FOOD.test(n)) })
}
async function expedition(a, m, save) {
  const condition = retreatReason(readiness(a)) || (!a.status.is_day ? 'nightfall' : null)
  if (!m.trip) {
    if (condition) return
    m.trip = { route: [m.anchor], returning: false, visits: 0 }
    save()
  }
  const trip = m.trip
  if (condition) trip.returning = true
  if (trip.returning) {
    const waypoint = trip.route.at(-1) || m.anchor
    if (dist(a.here(), waypoint) > 4) await a.move(waypoint, 2)
    else trip.route.pop()
    if (!trip.route.length) {
      delete m.trip
      m.nextTrip = Date.now() + 60000
    }
  } else if (trip.village) {
    if (dist(a.here(), trip.village) > 5) await a.move(trip.village, 3)
    else if (trip.visits++ >= 5) trip.returning = true
    else if (a.count('wheat') >= 3) {
      if (await a.station('crafting_table')) {
        await a.craft('bread', Math.floor(a.count('wheat') / 3))
        await a.reclaim('crafting_table')
      }
    } else if (a.count('hay_block')) await a.craft('wheat', 9)
    else {
      const crops = await a.find(['wheat'], 18, 6, { mature: true }),
        hay = await a.find(['hay_block'], 18, 4)
      const crop = crops[0] || hay[0]
      if (crop) {
        await a.call('dig', { pos: crop.pos, collect: true })
        await a.refresh()
        if (crop.name === 'wheat' && a.count('wheat_seeds'))
          await a.call('interact', { pos: add(crop.pos, [0, -1, 0]), item: 'wheat_seeds' })
      } else {
        const bed = (await a.find(['white_bed', 'red_bed', 'yellow_bed', 'blue_bed', 'brown_bed'], 16, 4))[0]
        if (bed && !a.sum((n) => n.endsWith('_bed'))) await a.call('dig', { pos: bed.pos, collect: true })
        else trip.returning = true
      }
    }
  } else {
    const markers = (
      await a.find(['bell', 'hay_block', 'composter', 'farmland', 'white_bed', 'yellow_bed'], 40, 24)
    ).filter((b) => dist(b.pos, m.anchor) > 18)
    const marker = markers.find((b) =>
      markers.some((other) => other.name !== b.name && dist(other.pos, b.pos) < 16),
    )
    if (marker) {
      trip.village = marker.pos
      m.village = marker.pos
      trip.route.push(a.here())
    } else if (trip.route.length >= 16) trip.returning = true
    else {
      await a.explore()
      await a.refresh()
      if (dist(trip.route.at(-1), a.here()) >= 3) trip.route.push(a.here())
      else trip.returning = true
    }
  }
  save()
}
const { followRecordedExit, buildReturnStep, isSafeTravelFloor, isDryWalkSpace } = require('./nmo-return')

async function climbBackForSupplies(a, m, save, log, {allowLocalSurface=false,minSurfaceY}={}) {
  const journal = process.env.MC_NMO_RETURN_JOURNAL
  if (!journal) return a.stair(m.anchor[1])
  const route = m.workshopReturn ??= {}
  await followRecordedExit(a, route, m.anchor, save, log, journal,
    allowLocalSurface ? '已沿原路到达可补粮的地表' : '已沿原路回到施工地面',
    {shortClimb:true,allowLocalSurface,minSurfaceY})
  if (route.reachedBuildSurface) {
    delete m.workshopReturn
    save()
    return route.surface
  }
}

async function repairFoundation(a, pos) {
  const gap = []
  for (const depth of [1,2,3,4]) {
    const p = add(pos,[0,-depth,0])
    const floor = await a.block(p)
    if (baseGround.test(floor.name)) break
    if (!AIR.has(floor.name)) return false
    gap.push(p)
    if (depth===4) return false
  }
  if (!gap.length) return false
  const stone = ['cobblestone','cobbled_deepslate','dirt'].find(item=>a.count(item))
  if (!stone) await a.gather('cobble')
  else await a.placeAt(stone,gap.at(-1))
  return true
}

async function offerHutChoice(a, m, save, log, chooseScoringTask) {
  if (!chooseScoringTask || m.hut?.complete || m.hutSkipped || m.portalHutTask==='build') return false
  const {health, food, on_ground, in_water, in_lava, on_fire, nearest_hostile} = a.status
  if (health < 15 || food < 16 || !on_ground || in_water || in_lava || on_fire ||
      nearest_hostile?.dist <= 8) return false
  const blocked = m.needed || (!m.hut && m.hutSearch ? '需要寻找合适工地' : undefined)
  const last = hutDecisionRetry.get(m)
  if (last && Date.now() < last.retryAt && (last.blocked === blocked || !blocked)) return false
  if (last?.keptBuilding && !blocked) return false
  const choice = await chooseScoringTask({
    objective:'基地施工与后续计分路线',
    position:a.here(), health, food,
    hutBlocksPlaced:m.hut?.index ?? 0,
    ...(blocked ? {blocked} : {}),
    options:[
      {label:'继续建造小屋',score:0,safety:'完工后有封闭掩体与安全床位'},
      {label:'跳过小屋，继续准备附魔台和下界门',score:0,followUpScore:30,
        safety:'保留补给站与地表照明，有床时独立设置重生点'},
    ],
  })
  hutDecisionRetry.set(m,{blocked,keptBuilding:choice===0,retryAt:Date.now()+(choice===0 ? 120000 : 30000)})
  if (choice !== 1) return false
  m.hutSkipped = true
  delete m.hutSearch
  delete m.needed
  save()
  log('AIA 已选择跳过小屋施工，继续附魔与下界路线')
  return true
}

async function baseStep(a, m, save, log, expeditionStep, chooseScoringTask) {
  if (!m.unlocked) {
    const surface = m.surface
    if (!m.reachedBuildSurface && surface && dist(a.here(), surface) > 8) {
      const trail = process.env.MC_NMO_RETURN_JOURNAL
      if (trail) {
        const underground = a.here()[1] < surface[1] - 8
        await followRecordedExit(a,m,surface,save,log,trail,undefined,{
          allowCanopy:true, shortClimb:underground, exploreIfBlocked:!underground,
          preferVerifiedStairs:process.env.MC_NMO_FAST_RETURN==='1',
        })
        return '沿实际矿道返程'
      }
      await a.move(surface, 3)
      return
    }
    m.unlocked = true
    delete m.returnTrail
    save()
  }
  if (!m.hutSkipped && !m.hut?.complete && hutNight(a.status)) return '天亮后继续基地施工'
  if (m.trip) {
    await expedition(a, m, save)
    return
  }
  if (m.workshopReturn && m.anchor && a.here()[1] >= m.anchor[1] - 3) {
    delete m.workshopReturn
    save()
  }
  if (expeditionStep && (m.hut?.complete || m.hutSkipped)) return expeditionStep(a, m, save)
  if (!m.anchor) {
    const anchor = await chooseSite(a, m, save, log)
    if (!anchor) return '分区核对基地地形'
    m.anchor = anchor
    save()
  }
  if (dist(a.here(),m.anchor)<16 && await a.recoverValuableDrops?.({names:['diamond']}))
    return '追回基地附近掉落的备用钻石'
  if (a.count('diamond') > 0) {
    const storage = location(m.anchor, 'storage')
    if ((await a.block(storage)).name === 'barrel') {
      if (dist(a.here(), storage) > 5) {
        await a.move(storage, 2)
        return '将备用钻石带到基地储物桶'
      }
      const target = { pos: storage }
      await a.call('window/act', { target, ops: [{ op: 'put', to: 'container', item: 'diamond', count: a.count('diamond') }] })
      const { sections } = await a.call('window/view', { target })
      m.diamondsBanked = sections.container.reduce((count, stack) => count + (stack.name === 'diamond' ? stack.count : 0), 0)
      save()
      log('核验基地储物桶内备用钻石 × ' + m.diamondsBanked)
      return '优先存放备用钻石'
    }
  }
  if (a.inventory.empty_slots < 2) {
    const excess = ['cobblestone','cobbled_deepslate'].find(item => a.count(item) >= 128)
    const storage = location(m.anchor, 'storage')
    if (excess && (await a.block(storage)).name === 'barrel') {
      if (a.here()[1] < m.anchor[1]-3) {
        await climbBackForSupplies(a,m,save,log)
        return '沿矿道回储物桶腾出背包空间'
      }
      if (dist(a.here(),storage) > 5) {
        await a.move(storage,2)
        return '先回储物桶腾出合成空间'
      }
      const target = { pos: storage }
      try {
        const count = 64*Math.max(1,Math.floor((a.count(excess)-128)/64))
        await a.call('window/act', { target, ops: [{ op:'put', to:'container', item:excess, count }] })
        await a.refresh()
        return '存放富余石料，继续施工'
      } catch (error) {
        if (error.code !== 'inventory_full' && error.code !== 'no_room') throw error
      }
    }
  }
  const lightingComplete = m.prebuildLighting?.method === 2 && m.prebuildLighting.radius === BASE_LIGHT_RADIUS && m.prebuildLighting.done
  if (m.portalHutTask!=='build' && a.surfaceLightSurvey && !m.hut?.complete && !lightingComplete) {
    const reserved = new Set(parts.map(piece => add(m.anchor,piece.offset).join(',')))
    return lightConstruction(a,m,reserved,save,log)
  }
  if (expeditionStep && m.hut &&
      await offerHutChoice(a,m,save,log,chooseScoringTask)) return '已跳过小屋施工'
  if (m.needed && (/^(?:hopper|lever|redstone_torch)$/.test(m.needed) ||
      !m.hut && !DEPOT.some(piece=>piece.names.includes(m.needed)))) {
    delete m.needed
    save()
  }
  if (m.hut?.planksOnly && m.needed==='bed') {
    delete m.needed
    save()
  }
  if (m.needed) {
    if (m.needed==='bed' && m.hut?.prepared && m.hut.deferredBed===undefined &&
        hutCells(m.hut)[m.hut.index]?.block==='bed' && !a.sum(name=>hutItem(name,'bed'))) return deferHutBed(m,save)
    if (expeditionStep && m.hut && m.needed==='wall_torch') {
      delete m.needed
      save()
      return '先装好小屋门，再完成照明'
    }
    const hutBatch = m.hut && ['cobblestone','planks','wooden_slab','glass'].includes(m.needed)
      ? hutCells(m.hut).slice(m.hut.index).filter(cell=>cell.block===m.needed).length
      : 1
    const underground = a.here()[1] < m.anchor[1] - 3
    const surfaceMaterial = ['planks','wooden_door','wooden_slab','crafting_table','chest','barrel','bed','glass','torch','wall_torch']
      .includes(m.needed)
    const glassReadyToSmelt = m.needed==='glass' && a.count('sand') >= Math.max(1,hutBatch-a.count('glass'))
    if (underground && surfaceMaterial && !glassReadyToSmelt) {
      const feet=a.here()
      const roof = m.needed!=='glass' && m.anchor[1]-feet[1]>12 || (await Promise.all([2,3,4,5,6,7,8,9,10]
        .map(y=>a.block(add(feet,[0,y,0]))))).some(block=>baseGround.test(block.name) || /^(?:gravel|sand|red_sand|.*terracotta)$/.test(block.name))
      if (roof) {
        await climbBackForSupplies(a, m, save, log)
        return '回地面采集施工材料'
      }
    }
    const beforeSupply = a.here()
    const readyAtHut = m.needed==='cobblestone' && m.hut?.prepared &&
      dist(beforeSupply,m.hut.center)<=10 && beforeSupply[1]>=m.hut.center[1]-2
    // Carry a small load back up instead of mining more from just below the build.
    const stoneBatch = readyAtHut && beforeSupply[1]<m.hut.center[1] ? 1 : readyAtHut ? 4 : 8
    const batchLimit = m.needed==='cobblestone' ? stoneBatch :
      m.needed==='wooden_slab' ? 6 : m.needed==='planks' && m.hut?.prepared ? 12 : hutBatch
    const required = Math.max(1,Math.min(batchLimit,hutBatch))
    if (m.needed==='planks' && required>1) {
      const woodSupply = a.sum(name=>hutItem(name,'planks')) + 4*a.sum(name=>LOG_NAMES.has(name))
      if (woodSupply < required) {
        if (!await a.gatherNearby?.('wood')) await a.gather('wood')
        return '补一批小屋墙板木材'
      }
    }
    const hutStoneNearby = m.needed==='cobblestone' && m.hut?.prepared && dist(beforeSupply,m.hut.center)<=8
    const minY = hutStoneNearby ? m.hut.center[1]-2 : undefined
    const stoneBefore = hutStoneNearby ? a.count('cobblestone') : null
    const options = hutStoneNearby ? {minY:beforeSupply[1]>=minY ? minY : undefined} : undefined
    if (!(await material(a, m.needed,required,options))) {
      if (hutStoneNearby && beforeSupply[1]<m.hut.center[1]) {
        await a.refresh()
        const s=a.status
        if (a.count('cobblestone')<=stoneBefore && dist(beforeSupply,a.here())===0 && s.on_ground &&
            !s.in_water && !s.in_lava && !s.on_fire && !(s.nearest_hostile?.dist<=8)) {
          if (beforeSupply[1]<minY) {
            await climbBackForSupplies(a,m,save,log,{minSurfaceY:minY})
            return '先离开采石坑再补小屋石料'
          }
          if (await buildReturnStep(a,beforeSupply)) return '搭临时台阶离开小屋旁采石坑'
        }
      }
      return
    }
    delete m.needed
    save()
  }
  const atHut = m.hut && dist(a.here(),m.hut.center) <= 8
  if (dist(a.here(), m.anchor) > 7 && !atHut) {
    if (a.here()[1] < m.anchor[1] - 3) {
      await climbBackForSupplies(a, m, save, log)
      return '携带材料沿矿道回基地'
    }
    const origin=a.here()
    try { await a.move(m.anchor,3) }
    catch (error) {
      if (!['path_not_found','timeout','stalled'].includes(error.code)) throw error
      await a.refresh()
      const s=a.status
      if (dist(origin,a.here())<1 && s.on_ground && !s.in_water && !s.in_lava && !s.on_fire &&
          !(s.nearest_hostile?.dist<=8)) {
        const options={toward:m.anchor,exploreIfBlocked:false,avoidBacktrack:true}
        if (await a.explore?.(undefined,{localExit:true,toward:m.anchor}) ||
            await a.stair(origin[1]+1,options)) return '经邻近落脚点绕回基地施工'
      }
      return '重新核对基地返程'
    }
    return
  }
  if (m.hut?.planksOnly && !m.hut.complete) {
    const action=await hutStep(a,m,save,log)
    return action===true ? '搭建小屋木板墙' : action || '木板墙施工完毕'
  }
  for (const piece of parts) {
    const pos = add(m.anchor, piece.offset),
      current = await a.block(pos)
    if (fits(piece, current)) continue
    if (current.name==='crafting_table' && !piece.names.includes('crafting_table')) {
      if (m.crafting_table && dist(m.crafting_table,pos)===0) await a.reclaim('crafting_table')
      else await a.call('dig',{pos,collect:true,stop_on:['hurt','death']})
      return '回收占据补给站施工格的工作台'
    }
    if (clearable.test(current.name)) {
      await a.call('dig', { pos, collect: false, stop_on: ['hurt', 'death'] })
      return '清理基地工地植被'
    }
    if (!AIR.has(current.name))
      throw Error('基地施工受阻 ' + piece.id + ' ' + pos.join(',') + ' 当前方块 ' + current.name)
    if (piece.offset[1]===0 && await repairFoundation(a,pos)) return '修补补给站地基'
    const item = piece.names.find((name) => a.count(name)) || piece.names[0]
    if (!a.count(item)) {
      m.needed = item
      save()
      return
    }
    await a.placeAt(item, pos)
    if (!fits(piece, await a.block(pos))) throw Error('补给站方块未确认 ' + piece.id)
    log('基地施工 ' + piece.id)
    return
  }
  const pos = (id) => location(m.anchor, id)
  const view = async (id) => (await a.call('window/view', { target: { pos: pos(id) } })).sections.container
  const transfer = (id, op) => a.call('window/act', { target: { pos: pos(id) }, ops: [op] })
  const take = (item, count) => ({ op: 'take', from: 'container', item, count })
  const put = (item, count) => ({ op: 'put', to: 'container', item, count })
  if (expeditionStep && !m.hut &&
      await offerHutChoice(a,m,save,log,chooseScoringTask)) return '已跳过小屋施工'
  const building = await hutStep(a,m,save,log,Boolean(expeditionStep))
  if (building) return typeof building==='string' ? building : '逐块搭建 5×5 小屋'
  if (expeditionStep && m.hut?.complete) return expeditionStep(a,m,save)
  const stock = await view('storage')
  const deposit = a.inventory.items.find((i) => valuable.test(i.name))
  if (deposit) {
    await transfer('storage', put(deposit.name, deposit.count))
    return
  }
  const food = a.sum((n) => FOOD.test(n))
  if (food < 8) {
    const stored = stock.find((i) => FOOD.test(i.name))
    if (stored) {
      await transfer('storage', take(stored.name, Math.min(stored.count, 8 - food)))
      return
    }
    await a.food()
    return
  }
  if (a.count('torch') < 16) {
    const stored = stock.find((i) => i.name === 'torch')
    if (stored) await transfer('storage', take('torch', Math.min(stored.count, 16 - a.count('torch'))))
    else if (await a.ensureSticks(1)) {
      if (a.count('coal') || a.count('charcoal')) await a.craft('torch', 4)
      else await a.gather('coal')
    }
    return
  }
  if (food > 10) {
    const surplus = a.inventory.items.find((i) => FOOD.test(i.name))
    await transfer('storage', put(surplus.name, Math.min(surplus.count, food - 10)))
    return
  }
  if (a.count('torch') > 20) {
    await transfer('storage', put('torch', a.count('torch') - 20))
    return
  }
  const fuel = a.inventory.items.find((i) => /^(?:coal|charcoal|.*_planks)$/.test(i.name))
  const raw = a.inventory.items.find((i) => i.name === 'raw_iron' || cooked[i.name])
  if (raw && fuel) {
    await a.smelt(raw.name,fuel.name,fuel.name.endsWith('_planks')?2:8)
    return
  }
  for (const item of ['iron_pickaxe', 'iron_sword', 'shield']) {
    const accepts = (n) =>
      n === item ||
      (item !== 'shield' && n.endsWith('_' + item.split('_')[1]) && /^(diamond|netherite)_/.test(n))
    const equipped =
      item === 'shield' && a.inventory.offhand?.name === 'shield' && durability(a.inventory.offhand) > 24
    const carried = a.inventory.items.filter((i) => accepts(i.name) && durability(i) > 24)
    const stored = stock.find((i) => i.name === item)
    if (!equipped && !carried.length && stored) {
      await transfer('storage', take(item, 1))
      return
    }
    if (stored) continue
    if (!equipped && item === 'shield' && carried.length) {
      await a.equip(item, 'off-hand')
      return
    }
    const min = equipped || carried.some((i) => i.name !== item) ? 1 : 2
    if (a.count(item) < min) {
      await material(a, item, min)
      return
    }
    await transfer('storage', put(item, 1))
    return
  }
  if (await farm(a, m, save)) return
  if (Date.now() >= (m.nextTrip || 0)) await expedition(a, m, save)
}
module.exports = { baseStep, fits, climbBackForSupplies, material, usePlankWalls }
