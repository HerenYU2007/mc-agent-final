const { dist, recoverable } = require('./nmo-actions')
const { readTrail, isSafeTravelFloor, isDryWalkSpace } = require('./nmo-return')

const activeRoutes = new WeakMap()
const joined = (origin, point) => dist(origin, point) <= 2 && Math.abs(origin[1] - point[1]) <= 1

function removeLoops(points) {
  const route = [], visited = new Map()
  for (const point of points) {
    const key = point.join(',')
    const previous = visited.get(key)
    if (previous !== undefined) {
      for (const redundant of route.splice(previous + 1)) visited.delete(redundant.join(','))
    } else {
      visited.set(key,route.length)
      route.push(point)
    }
  }
  return route
}

function routeToCorpse(journal, death, target, origin, minimumY) {
  let recorded
  try { recorded = readTrail(journal, {before:death - 1,includeDryControl:true}) }
  catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
  const closeEnd = recorded.findLastIndex(point => dist(point, target) <= 6)
  const end = closeEnd >= 1 ? closeEnd : recorded.findLastIndex(point =>
    dist(point,target) <= 12 && Math.abs(point[1]-target[1]) <= 4)
  if (end < 1 || recorded[end][1] < minimumY) return undefined
  let start = end
  // Rejoin only the final continuous surface section when both ends are near the same elevation.
  while (start > 0 && recorded[start-1][1] >= minimumY &&
      dist(recorded[start], recorded[start - 1]) <= 24) start--
  const points = removeLoops(recorded.slice(start, end + 1))
  const entry = points.map((point,index) => ({point,index,distance:dist(point,origin)}))
    .filter(({point,distance}) => point[1] >= origin[1] - 6 && point[1] <= origin[1] + 10 && distance <= 80)
    .sort((a,b) => a.distance-b.distance || b.index-a.index)
  if (!entry.length) return undefined
  const entryRadius=entry[0].distance+24
  const newestNearby=Math.max(...entry.filter(candidate=>candidate.distance<=entryRadius).map(candidate=>candidate.index))
  const recent=candidate=>candidate.distance<=entryRadius && candidate.index>=newestNearby-24
  entry.sort((a,b)=>Number(recent(b))-Number(recent(a)))
  const exposedDownhill=points.map((point,index)=>({point,index,distance:dist(point,origin)}))
    .filter(({point,index,distance})=>index>newestNearby+12 &&
      point[1]<origin[1]-6 && point[1]>=origin[1]-18 && distance<=52)
    .slice(-64).reverse()
  return {points, entry, exposedDownhill, next:undefined, failed:new Map(), bestDistance:new Map()}
}

async function dryStandingCell(a, point) {
  const [x,y,z] = point
  try {
    const [floor, feet, head] = await Promise.all([
      a.block([x,y - 1,z]), a.block(point), a.block([x,y + 1,z]),
    ])
    return isSafeTravelFloor(floor) && isDryWalkSpace(feet) && isDryWalkSpace(head)
  } catch (error) {
    if (error.code === 'not_loaded') return dist(a.here(), point) > 22
    throw error
  }
}

async function openAbove(a, [x,y,z]) {
  try {
    const overhead = await Promise.all([2,4,6].map(offset=>a.block([x,y + offset,z])))
    return overhead.every(isDryWalkSpace)
  } catch (error) {
    if (error.code === 'not_loaded') return false
    throw error
  }
}

async function preferExposedEntry(a, origin, target, route) {
  if (!route.entry || !await openAbove(a,origin)) return
  // Later downhill entries help with cave recovery, but can lead off an uphill surface route.
  const preferDownhill=target[1]<=origin[1]+4
  const downhill=[]
  for (const candidate of preferDownhill ? route.exposedDownhill : []) {
    if (await openAbove(a,candidate.point) && await dryStandingCell(a,candidate.point))
      downhill.push(candidate)
    if (downhill.length===3) break
  }
  const candidates = route.entry.filter(({point})=>point[1] >= origin[1] - 2).slice(0,16)
  const exposed = (await Promise.all(candidates.map(async entry=>await openAbove(a,entry.point) ? entry : null)))
    .filter(Boolean)
  const exposedIndices = new Set(exposed.map(entry=>entry.index))
  route.entry = [...downhill,...exposed,...route.entry.filter(entry=>!exposedIndices.has(entry.index))]
}

async function recoverAlongRecordedPath(a, m, {journal, advance, log = () => {}}) {
  if (!journal || !m.death || !m.recovery || a.status.dimension !== 'overworld' ||
      m.recoveryDimension && m.recoveryDimension !== a.status.dimension) return false
  const origin = a.here()
  const farOnGround = Math.hypot(origin[0]-m.recovery[0],origin[2]-m.recovery[2]) > 30
  const trailEnd = m.recoveryTrailAt ?? (m.recoveryUntil ? m.recoveryUntil-480000 : m.death)
  const key = m.death + ':' + m.recovery.join(',')
  let route = activeRoutes.get(a)
  if (route?.key !== key) {
    if (origin[1] - m.recovery[1] < 12 && !farOnGround) return false
    let minimumY = -Infinity
    if (Math.abs(origin[1]-m.recovery[1])<=6 &&
        await openAbove(a,origin) && await openAbove(a,m.recovery.map(Math.floor)))
      minimumY = Math.min(origin[1],m.recovery[1])-6
    route = {key, ...routeToCorpse(journal, trailEnd, m.recovery, origin, minimumY)}
    await preferExposedEntry(a,origin,m.recovery,route)
    activeRoutes.set(a,route)
  }
  if (!route.points || origin[1] - m.recovery[1] <= 5 && !farOnGround) return false
  const {points} = route
  const now = Date.now()
  if (farOnGround && m.recovery[1]>=origin[1]-6) {
    const remaining=dist(origin,m.recovery)
    if (!route.surfaceProgress || remaining<=route.surfaceProgress.distance-2)
      route.surfaceProgress={distance:remaining,at:now}
    else if (now-route.surfaceProgress.at>=12000) return false
  }
  for (const [index,until] of route.failed) if (until <= now) route.failed.delete(index)
  if (route.next !== undefined) {
    while (route.next < points.length && joined(origin, points[route.next])) route.next++
  }
  const candidates = route.next === undefined
    ? route.entry.filter(({index}) => !route.failed.has(index)).slice(0, 3).map(entry=>entry.index)
    : points.slice(route.next, route.next + 5).map((_, offset)=>route.next + offset)
      .filter(i=>dist(origin, points[i]) <= 8 || i === route.next).reverse()
  if (route.next !== undefined) {
    const later=points.slice(route.next+1,route.next+22).map((point,offset)=>({
      index:route.next+1+offset, distance:dist(origin,point), height:Math.abs(origin[1]-point[1]),
    })).filter(({index,distance,height})=>distance<=22 && height<=10 &&
      !candidates.includes(index) && !route.failed.has(index))
      .sort((a,b)=>a.distance-b.distance || b.index-a.index)
    candidates.push(...later.slice(0,2).map(({index})=>index))
  }
  for (const index of candidates) {
    if (Date.now() < (route.failed.get(index) ?? 0)) continue
    const point = points[index]
    if (joined(origin, point)) {
      route.next = index + 1
      return true
    }
    if (!await dryStandingCell(a, point)) {
      route.failed.set(index,Date.now() + 8000)
      continue
    }
    try { await advance(point) }
    catch (error) {
      if (!recoverable.has(error.code) || error.code === 'movement_interrupted') throw error
    }
    const result = a.here()
    if (joined(result, point)) {
      if (route.next === undefined) log('回收装备时已接入死亡前经过的路线')
      route.next = index + 1
      return true
    }
    const before = Math.min(dist(origin, point), route.bestDistance.get(index) ?? Infinity)
    const after = dist(result, point)
    if (before - after >= 0.75) {
      route.bestDistance.set(index,after)
      return true
    }
    const displaced = dist(origin,result) > 1.5
    route.failed.set(index,Date.now() + (displaced ? 60000 : 8000))
    route.bestDistance.delete(index)
    // An unsuccessful move may have changed our footing. Reselect from the new position.
    if (displaced) return true
  }
  return false
}

module.exports = { recoverAlongRecordedPath }
