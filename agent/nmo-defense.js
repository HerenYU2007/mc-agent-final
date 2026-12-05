const shooters = new Set(['skeleton', 'stray', 'bogged', 'pillager'])
const missiles = new Set(['arrow', 'spectral_arrow', 'trident'])
const { blockCollisionShapes } = require('minecraft-data')('1.21.11')
const transparent = /^(air|cave_air|void_air|water|torch|wall_torch|short_grass|tall_grass)$/
const COUNTER_WINDOW_MS = 1850

async function clearSight(call, from, to) {
  const delta = to.map((value,index)=>value-from[index])
  const step = delta.map(Math.sign)
  const cell = from.map(Math.floor)
  const destination = to.map(Math.floor).join(',')
  const increment = delta.map(value=>1/Math.abs(value))
  const next = delta.map((value,index)=>value===0 ? Infinity :
    (cell[index]+Number(step[index]>0)-from[index])/value)
  const checks=[]
  for (let boundary=Math.min(...next); boundary<1; boundary=Math.min(...next)) {
    // Tied boundaries only touch the intervening cells at an edge or corner.
    for (let axis=0;axis<3;axis++) {
      if (Math.abs(next[axis]-boundary)>1e-10) continue
      cell[axis]+=step[axis]
      next[axis]+=increment[axis]
    }
    if (cell.join(',')===destination) break
    checks.push(call('get_block',{pos:[...cell]}))
  }
  const blocks = await Promise.all(checks)
  return blocks.every(b => transparent.test(b.name) ||
    (b.properties?.open === true && /(?:door|gate)$/.test(b.name)))
}

function closingProjectile(projectile, last, feet) {
  if (!last) return false
  const delta = projectile.pos.map((v, i) => v - last[i])
  const norm = delta.reduce((sum, v) => sum + v * v, 0)
  if (norm < 0.02) return false
  const eye = [feet[0], feet[1] + 1.1, feet[2]]
  const offset = eye.map((v, i) => v - projectile.pos[i])
  const time = offset.reduce((sum, v, i) => sum + v * delta[i], 0) / norm
  if (time < 0) return false
  return Math.hypot(...offset.map((v, i) => v - time * delta[i])) <= 1.8
}

// Check the six faces around the player's two-block space once for all missiles.
// A partial shape or a ray grazing an open edge cannot prove the player is covered.
async function reachableProjectile(call, feet, candidates) {
  if (!candidates.length) return
  const cell=feet.map(Math.floor)
  const low=[feet[0]-.3, feet[1], feet[2]-.3], high=[feet[0]+.3, feet[1]+1.8, feet[2]+.3]
  const limit=cell.map((v,i)=>v+(i===1?2:1))
  if (low.some((v,i)=>v<cell[i]) || high.some((v,i)=>v>limit[i])) return candidates[0]
  const corners=Array.from({length:8},(_,bits)=>low.map((v,i)=>bits&(1<<i)?high[i]:v))
  const faces=await Promise.all([0,1,2].flatMap(axis=>[-1,1].map(async dir=>{
    const pos=cell.slice()
    pos[axis]=dir<0 ? cell[axis]-1 : limit[axis]
    const blocks=await Promise.all((axis===1?[pos]:[pos,[pos[0],pos[1]+1,pos[2]]]).map(pos=>
      call('get_block',{pos}).catch(()=>null)))
    const full=blocks.every(b=>{
      const shape=blockCollisionShapes.blocks[b?.name]
      return shape===1 || Array.isArray(shape) && shape.length>0 && shape.every(id=>id===1)
    })
    return {axis,dir,plane:dir<0?cell[axis]:limit[axis],full}
  })))
  const closed=faces.every(face=>face.full)
  return candidates.find(({pos})=>{
    if (pos.every((v,i)=>v>=cell[i] && v<limit[i])) return true
    if (closed) return false
    return !faces.some(({axis,dir,plane,full})=>full && dir*(pos[axis]-plane)>0 && corners.every(corner=>{
      const t=(plane-corner[axis])/(pos[axis]-corner[axis])
      return corner.every((v,i)=>{
        const cross=v+t*(pos[i]-v)
        return i===axis || (cross>cell[i]+1e-6 && cross<limit[i]-1e-6)
      })
    }))
  })
}

function createDefense(call, waterClutch, {retreating=()=>false,keepShield=()=>false,sheltering=()=>false}={}) {
  let lastLook,
    old = new Map(),
    shieldOwned = false,
    holdUntil = 0,
    facingUntil = 0,
    counterUntil = 0,
    shieldWear,
    rangedSeenUntil = 0,
    drownedWatch,
    sight,
    wake
  async function release(s) {
    if (!shieldOwned) return
    if (s.blocking) await call('posture', { shield: false, jump: s.jumping, sneak: s.sneaking })
    shieldOwned = false
  }
  let pending, retreatMoving = false
  function tick() {
    if (retreatMoving && !waterClutch?.watching()) return Promise.resolve(45)
    return (pending ||= observe().finally(() => {
      pending = null
    }))
  }
  async function duringRetreatMovement(move) {
    retreatMoving = true
    try {
      await pending?.catch(() => {})
      return await move()
    } finally {
      retreatMoving = false
      wake?.()
    }
  }
  async function holdFacing(pos, step) {
    return duringRetreatMovement(async () => {
      const s=await call('status')
      if (!s.ready || !s.alive || s.offhand?.name!=='shield') return false
      if (step) await call('look',{yaw:step.yaw,pitch:step.pitch})
      else await call('look',{pos})
      if (!s.blocking) {
        const shield=await call('posture',{shield:true,jump:false,sneak:false})
        if (!shield?.blocking && !(await call('status')).blocking) return false
      }
      shieldOwned=true
      holdUntil=Date.now()+1200
      facingUntil=step ? Date.now()+step.ms : holdUntil
      return step ? call('control',step) : true
    })
  }
  async function observe() {
    const s = await call('status')
    if (await waterClutch?.check(s) || retreatMoving) return 45
    if (sheltering()) { await release(s); return 150 }
    if (!s.ready || !s.alive || s.gamemode !== 'survival' || s.offhand?.name !== 'shield') {
      old.clear()
      shieldOwned = false
      holdUntil = facingUntil = 0
      counterUntil = 0
      shieldWear = undefined
      drownedWatch = undefined
      sight = null
      return 350
    }
    const now = Date.now()
    if (s.blocking && now < facingUntil) return 45
    const rows = (await call('get_entities', { types: [...shooters, ...missiles, 'creeper', 'drowned'], radius: 24 }))
      .entities
    const projectiles = rows.filter((e) => missiles.has(e.name))
    const wear = s.offhand.durability_used ?? 0
    if (keepShield()) counterUntil = 0
    else if (shieldWear !== undefined && wear > shieldWear) {
      counterUntil = now + COUNTER_WINDOW_MS
      holdUntil = 0
    }
    shieldWear = wear
    const closing=projectiles.filter((e) => closingProjectile(e, old.get(e.id), s.pos))
    const launched=projectiles.filter(
        (e) =>
          !old.has(e.id) &&
          rows.some((r) => {
            const canLaunch = e.name==='trident'
              ? r.name==='drowned' && e.pos[1]>r.pos[1]+.6
              : shooters.has(r.name)
            return canLaunch && Math.hypot(...r.pos.map((v, i) => v - e.pos[i])) < 3.5
          }),
      )
    const incoming=await reachableProjectile(call,s.pos,[...closing,...launched])
    old = new Map(projectiles.map((e) => [e.id, e.pos]))
    const shooter = rows.find((e) => shooters.has(e.name) && e.dist <= 9)
    const drowned = rows.find((e) => e.name==='drowned' && e.dist<=16)
    if (!drowned) drownedWatch=undefined
    else if (drownedWatch?.id!==drowned.id) drownedWatch={id:drowned.id,until:now+3200}
    let target = incoming
    if (!target && shooter && now >= counterUntil) {
      const key = [shooter.id, ...shooter.pos.map(Math.floor), ...s.pos.map(Math.floor)].join(',')
      if (!sight || key !== sight.key || now > sight.until) {
        const visible = await clearSight(
          call,
          [s.pos[0], s.pos[1] + 1.55, s.pos[2]],
          [shooter.pos[0], shooter.pos[1] + 1.5, shooter.pos[2]],
        )
        sight = { key, visible, until: now + 240 }
      }
      if (sight.visible) target = shooter
    }
    if (!target && drowned && now<drownedWatch.until && now>=counterUntil) {
      const key=['drowned',drowned.id,...drowned.pos.map(Math.floor),...s.pos.map(Math.floor)].join(',')
      if (!sight || key!==sight.key || now>sight.until) {
        const visible=await clearSight(call,s.pos.map((v,i)=>i===1?v+1.55:v),
          drowned.pos.map((v,i)=>i===1?v+1.5:v))
        sight={key,visible,until:now+240}
      }
      if (sight.visible) target=drowned
    }
    const creeper = rows.find((e) => e.name === 'creeper' && e.dist <= 3.5)
    if (!target && creeper && !retreating()) {
      const visible = await Promise.all([0.85, 1.45].map((height, index) => clearSight(
        call,
        [s.pos[0], s.pos[1] + (index ? 1.55 : 1.1), s.pos[2]],
        [creeper.pos[0], creeper.pos[1] + height, creeper.pos[2]],
      )))
      if (visible.some(Boolean)) target = creeper
    }
    if (target) {
      // Mining can run for several seconds. Interrupt immediately when an exposed threat is imminent.
      if (s.busy === 'dig') await call('stop', {})
      const [x, y, z] = target.pos
      const desiredY = y + (missiles.has(target.name) ? 0 : 1.4)
      const desiredYaw = Math.atan2(-(x - s.pos[0]), -(z - s.pos[2]))
      const error = Math.abs(Math.atan2(Math.sin(desiredYaw - s.yaw), Math.cos(desiredYaw - s.yaw)))
      if (!lastLook || lastLook.id !== target.id || error > 0.07 || now - lastLook.at > 450) {
        await call('look', { x, y: desiredY, z })
        lastLook = { id: target.id, at: now }
      }
      if (!s.blocking) {
        await call('posture', { shield: true, jump: s.jumping, sneak: s.sneaking })
        shieldOwned = true
      }
      holdUntil = now + (incoming ? 650 : 220)
      return 45
    }
    const distantShooter = rows.find((e) => shooters.has(e.name) && e.dist > 9 && e.dist <= 20)
    if (distantShooter && !s.busy && now >= counterUntil) {
      const key = [distantShooter.id, ...distantShooter.pos.map(Math.floor), ...s.pos.map(Math.floor)].join(',')
      if (!sight || sight.key !== key || now > sight.until) {
        sight = {
          key,
          until: now + 360,
          visible: await clearSight(
            call,
            [s.pos[0], s.pos[1] + 1.55, s.pos[2]],
            [distantShooter.pos[0], distantShooter.pos[1] + 1.5, distantShooter.pos[2]],
          ),
        }
      }
      if (sight.visible) rangedSeenUntil = now + 1000
      if (sight.visible || now < rangedSeenUntil) {
        if (!s.blocking) {
          await call('posture', { shield: true, jump: s.jumping, sneak: s.sneaking })
          shieldOwned = true
        }
        holdUntil = now + 180
        return 45
      }
    }
    if (now >= holdUntil) await release(s)
    return rows.length ? 55 : 280
  }
  // Single poll in flight; the disposal waits for it before session logout.
  function start() {
    let stopped = false
    const running = (async () => {
      while (!stopped) {
        let interval = 500
        try {
          interval = await tick()
          if (waterClutch?.watching()) interval = Math.min(interval, waterClutch.pollInterval())
        } catch {
          old.clear()
        }
        if (!stopped)
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, interval)
            wake = () => {
              clearTimeout(timer)
              resolve()
            }
          })
      }
      try {
        await release(await call('status'))
      } catch {}
    })()
    return async () => {
      stopped = true
      wake?.()
      await running
    }
  }
  return {
    start,
    tick,
    duringRetreatMovement,
    holdFacing,
    guarding: () => Date.now() < holdUntil,
    counterReady: () => Date.now() < counterUntil,
  }
}
module.exports = { createDefense, clearSight }
