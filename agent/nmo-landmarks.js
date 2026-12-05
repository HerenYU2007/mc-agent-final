'use strict'

const markers = {
  trial: ['copper_block', 'waxed_copper_block', 'oxidized_copper', 'waxed_oxidized_copper',
    'copper_grate', 'waxed_oxidized_copper_grate', 'trial_spawner', 'vault'],
  fortress: ['nether_bricks', 'nether_brick_stairs', 'nether_brick_fence'],
  bastion: ['polished_blackstone_bricks', 'cracked_polished_blackstone_bricks', 'gilded_blackstone'],
}
const recent = new WeakMap()
const distance = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2])

async function landmarks(a, state, kind) {
  const dimension = kind === 'trial' ? 'overworld' : 'the_nether'
  if (a.status.dimension !== dimension) return []
  const origin = a.here()
  const cache = recent.get(state) || new Map()
  const previous = cache.get(kind)
  if (previous && Date.now() < previous.until && distance(previous.origin,origin) < 8)
    return previous.hits
  const types = markers[kind]
  const hits = (await a.find(types,128,24)).filter(b => types.includes(b.name) &&
    Array.isArray(b.pos) && b.pos.length === 3 && b.pos.every(Number.isInteger))
    .sort((x,y) => distance(origin,x.pos)-distance(origin,y.pos))
  cache.set(kind,{origin:[...origin],hits,until:Date.now()+12000})
  recent.set(state,cache)
  return hits
}

module.exports = { landmarks }
