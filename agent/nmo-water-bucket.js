const blocks = require('minecraft-data')('1.21.11').blocksByName

const air = new Set(['air', 'cave_air', 'void_air'])
const dryFloor = /^(?:obsidian|dirt|grass_block|dirt_path|stone|cobblestone|cobbled_deepslate|deepslate|andesite|diorite|granite|calcite|tuff|sandstone|bedrock|.*_planks)$/
const unsafe = /water|lava|bubble_column|magma|campfire|cactus|powder_snow|fire$|cobweb/
const unsafeBlock = block => unsafe.test(block.name) || String(block.properties?.waterlogged) === 'true'
const offsets = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
const above = ([x, y, z], dy = 1) => [x, y + dy, z]
const distance = (a, b) => Math.hypot(...a.map((value, index) => value - b[index]))
const isSource = (block,fluid) => block.name === fluid && Number(block.properties?.level) === 0
const waterSource = block => isSource(block,'water')
const retryable = new Set(['not_ready', 'not_loaded', 'missing_item', 'busy', 'out_of_reach', 'path_not_found',
  'path_timeout', 'stalled', 'move_unconfirmed', 'cannot_interact', 'timeout', 'interrupted', 'dead'])
const nearTarget = 3.48
const scoopRetry = new WeakMap()
const standRetry = new WeakMap()
const unreachableStand = new Set(['path_not_found', 'path_timeout', 'stalled', 'move_unconfirmed'])

const flowingWater = block => block.name==='water' && Number(block.properties?.level)>0 && Number(block.properties.level)<8
const waterScoopSight = block => air.has(block.name) || flowingWater(block)

async function clearBucketSight(a,from,to,readBlock=pos=>a.block(pos),transparent=block=>air.has(block.name)) {
  const cell=from.map(Math.floor)
  const target=to.map(Math.floor)
  const delta=to.map((value,axis)=>value-from[axis])
  const step=delta.map(Math.sign)
  const boundary=step.map((dir,axis)=>dir ? (cell[axis]+Number(dir>0)-from[axis])/delta[axis] : Infinity)
  const crossings=[]
  while (cell.some((value,axis)=>value!==target[axis])) {
    const time=Math.min(...boundary)
    if (time>1) return false
    const axes=boundary.flatMap((value,axis)=>Math.abs(value-time)<1e-9?[axis]:[])
    for (let n=1;n<(1<<axes.length);n++) {
      const crossed=cell.slice()
      axes.forEach((axis,index)=>{if(n&(1<<index)) crossed[axis]+=step[axis]})
      if (crossed.some((value,axis)=>value!==target[axis])) crossings.push(crossed)
    }
    for (const axis of axes) {
      cell[axis]+=step[axis]
      boundary[axis]+=Math.abs(1/delta[axis])
    }
  }
  const states=await Promise.all(crossings.map(pos=>readBlock(pos)))
  return states.every(transparent)
}

async function findLavaSources(a, radius, limit) {
  const origin = a.here()
  const official = await a.find(['lava'], radius, limit, { properties: { level: 0 } })
  return [...new Map(official.map(point=>[point.pos.join(','),point])).values()]
    .sort((left,right)=>distance(left.pos,origin)-distance(right.pos,origin)).slice(0,limit)
}

async function fillBucket(a, log, { radius = 48, moveLimit = 2, moveRadius = radius, moveRise = radius,
  fluid = 'water', onApproach, onSource, source } = {}) {
  const origin = a.here()
  const health = a.status.health
  const bucket = fluid + '_bucket'
  const before = a.count(bucket)
  const retry=scoopRetry.get(a) ?? new Map()
  scoopRetry.set(a,retry)
  const failedStands=standRetry.get(a) ?? new Map()
  standRetry.set(a,failedStands)
  const now=Date.now()
  for (const [key,until] of retry) if (until<=now) retry.delete(key)
  for (const [key,until] of failedStands) if (until<=now) failedStands.delete(key)
  let moves = 0
  let reportedApproach = false
  const terrain = new Map()
  const readTerrain = pos => {
    const key = pos.join(',')
    if (!terrain.has(key)) terrain.set(key, a.block(pos))
    return terrain.get(key)
  }
  const sources = (source ? [{pos:source}] : fluid==='lava' ? await findLavaSources(a,radius,12) :
    await a.find([fluid], radius, 12, { properties: { level: 0 } }))
    .sort((left, right) => distance(left.pos, origin) - distance(right.pos, origin))
  const directions = source ? Array.from({length:81},(_,index)=>[index%9-4,0,Math.floor(index/9)-4])
    .filter(([x,,z])=>Math.hypot(x,z)<=4) : offsets
  const scoopRange = source ? 4.5 : 3.4
  const transparent = fluid==='water' ? waterScoopSight : undefined
  for (const { pos } of sources) {
    try {
      if (!isSource(await readTerrain(pos),fluid)) continue
      onSource?.(pos)
      const aim = [pos[0] + 0.5, pos[1] + 0.85, pos[2] + 0.5]
      const stands = [a.here(), ...directions.flatMap(([dx, , dz]) =>
        [1, 0, 2].map(dy => [pos[0] + dx, pos[1] + dy, pos[2] + dz]))]
        .sort((left,right) => distance(left,origin)-distance(right,origin))
      for (const stand of stands) {
        if (retry.has([fluid,...stand,...pos].join(','))) continue
        const current = distance(a.here(), stand) <= 0.5
        if (current && (distance(a.status.pos,pos)>scoopRange || distance(above(a.status.pos,1.62),aim)>4.5)) continue
        const range = distance(origin, stand)
        if (!current && range > radius) continue
        const stanceKey = `${fluid}/${a.here().join(',')}/${stand.join(',')}`
        const canMove = moves < moveLimit && range <= moveRadius && Math.abs(stand[1]-origin[1])<=moveRise &&
          !failedStands.has(stanceKey)
        if (!current && !canMove && (!onApproach || reportedApproach)) continue
        const [floor, feet, head] = await Promise.all(
          [above(stand, -1), stand, above(stand)].map(current ? p => a.block(p) : readTerrain))
        const waterLevel = Number(feet.properties?.level)
        // Scoop from the present footing only when interact can run without pathfinding.
        const shallowFlow = current && fluid === 'water' && feet.name === 'water' && waterLevel > 0 && waterLevel < 8 &&
          air.has(head.name) && a.status.on_ground && a.status.in_water && a.status.submerged === false &&
          !a.status.in_lava && !a.status.on_fire && distance(a.status.pos,pos) <= 3.4
        if (blocks[floor.name]?.boundingBox !== 'block' || unsafeBlock(floor) || unsafeBlock(head) ||
          (unsafeBlock(feet) && !shallowFlow) ||
          [feet, head].some(block => blocks[block.name]?.boundingBox !== 'empty')) continue
        if (!current) {
          const plannedEye = [stand[0] + 0.5, stand[1] + 1.62, stand[2] + 0.5]
          if (distance(plannedEye, aim) > 4.5 || !await clearBucketSight(a,plannedEye,aim,readTerrain,transparent)) continue
          if (onApproach && !reportedApproach) {
            onApproach(stand)
            reportedApproach = true
          }
          if (!canMove) continue
          moves++
          terrain.clear()
          try {
            await a.move(stand, 0)
          } catch (error) {
            if (!unreachableStand.has(error.code)) throw error
            failedStands.set(stanceKey,Date.now()+30000)
            await a.refresh()
            if (a.status.health < health) return false
            continue
          }
          await a.refresh()
        }
        if (a.status.health < health || a.status.nearest_hostile?.dist <= 8 ||
            fluid==='lava' && (!a.status.on_ground || a.status.in_water || a.status.in_lava || a.status.on_fire)) return false
        const eye = above(a.status.pos, 1.62)
        const key=[fluid,...a.here(),...pos].join(',')
        if (retry.has(key) || distance(a.status.pos,pos)>scoopRange || distance(eye,aim)>4.5 ||
            !isSource(await a.block(pos),fluid) || !await clearBucketSight(a,eye,aim,undefined,transparent)) continue
        await a.call('interact',{item:'bucket',pos,stop_on:['hurt','death']})
        await a.refresh()
        if (a.count(bucket)<=before) {
          retry.set(key,Date.now()+15000)
          continue
        }
        log((fluid==='lava'?'已从干燥岸边装好岩浆桶 ':shallowFlow?'已从浅水站位装好随身水桶 ':'已从岸边装好随身水桶 ') + pos.join(','))
        return true
      }
    } catch (error) {
      if (!retryable.has(error.code)) throw error
      if (['interrupted', 'dead', 'not_ready'].includes(error.code)) return false
    }
  }
  return false
}

async function landingCell(call, { pos, velocity }) {
  const [x, y, z] = pos
  const [vx, vy, vz] = velocity
  const columns = new Map()
  for (const seconds of [0.15, 0.08, 0]) {
    const column = [Math.floor(x + vx * seconds), Math.floor(z + vz * seconds)]
    columns.set(column.join(','), column)
  }
  for (const [px, pz] of columns.values()) {
    const probes = Array.from({ length: 6 }, (_, depth) => [px, Math.floor(y) + 1 - depth, pz])
    const states = await Promise.all(probes.map(pos => call('get_block', { pos })))
    const floor = states.findIndex((block, i) => i > 0 && !air.has(block.name))
    if (floor === -1 || !dryFloor.test(states[floor].name) ||
        String(states[floor].properties?.waterlogged) === 'true' || !air.has(states[floor - 1].name)) continue
    const target = probes[floor - 1]
    const remaining = y - target[1]
    const t = remaining / -vy
    if (remaining < 0.5 || distance(pos, target) > nearTarget ||
        Math.hypot(x + vx * t - px - 0.5, z + vz * t - pz - 0.5) > 0.72) continue
    return target
  }
  return null
}

function createWaterClutch(call, hasWater, log) {
  let pending, placed, falling = false, lastAttempt = 0
  async function act(s) {
    falling = hasWater() && s.ready && s.dimension === 'overworld' && !s.on_ground && !s.in_water &&
      !s.in_lava && !s.in_vehicle && s.velocity?.[1] < -4
    if (!s.ready || s.alive === false || s.dimension !== 'overworld') {
      placed = undefined
      return false
    }
    if (placed) {
      if (Date.now() > placed.expires || distance(s.pos, placed.pos) > 3.4) placed = undefined
      else if (s.on_ground && !s.on_fire && !s.busy && !(s.nearest_hostile?.dist <= 8)) {
        if (waterSource(await call('get_block', { pos: placed.pos }))) {
          const receipt = await call('interact', { item: 'bucket', pos: placed.pos })
          if (receipt.gained?.water_bucket) log('落地后已收回水桶')
        }
        placed = undefined
        return true
      }
    }
    const extinguishing=hasWater() && s.on_fire && s.on_ground && !s.in_water && !s.in_lava && !s.in_vehicle
    if ((!extinguishing && (!falling || !(s.velocity[1] < -10))) || Date.now() - lastAttempt < 800) return false
    let target
    if (extinguishing) {
      const feet=s.pos.map(Math.floor)
      const [floor,body]=await Promise.all([above(feet,-1),feet].map(pos=>call('get_block',{pos})))
      if (dryFloor.test(floor.name) && air.has(body.name)) target=feet
    } else target=await landingCell(call,s)
    if (!target) return false
    lastAttempt = Date.now()
    let current = s
    if (s.busy) {
      const stopped = await call('stop', {})
      if (stopped.released === false) return false
      current = await call('status')
    }
    if ((extinguishing ? !current.on_ground || !current.on_fire || current.in_lava ||
        current.pos.some((value,i)=>Math.floor(value)!==target[i]) : current.on_ground) ||
        current.in_water || current.in_vehicle || current.busy || current.alive === false ||
        current.dimension !== s.dimension || distance(current.pos, target) > nearTarget) return false
    if (current.blocking) await call('posture', { shield: false, jump: current.jumping, sneak: current.sneaking })
    const receipt = await call('interact', { item: 'water_bucket', pos: target, stop_on: ['death'] })
    if (receipt.gained?.bucket && waterSource(await call('get_block', { pos: target }))) {
      placed = { pos: target, expires: Date.now() + 6000 }
      log((extinguishing ? '确认已在脚下放水灭火 ' : '确认落地水已放出 ') + target.join(','))
    }
    return true
  }

  return {
    watching: () => hasWater() || Boolean(placed) || Boolean(pending),
    pollInterval: () => falling ? 26 : 105,
    check: status => {
      if (!pending && !placed && !hasWater()) return false
      return (pending ||= act(status).catch(error => {
        if (!retryable.has(error.code)) throw error
        return false
      }).finally(() => { pending = undefined }))
    },
  }
}

module.exports = { clearBucketSight, fillBucket, findLavaSources, createWaterClutch, flowingWater, waterScoopSight }
