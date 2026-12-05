const PLANT_SEED = 'minecraft:husbandry/plant_seed'
const OL_BETSY = 'minecraft:adventure/ol_betsy'
const AIR = new Set(['air', 'cave_air', 'void_air'])
const TILLABLE = new Set(['dirt', 'grass_block', 'dirt_path'])
const SOLID_GROUND = /^(?:stone|cobblestone|deepslate|cobbled_deepslate|andesite|diorite|granite|tuff|dirt|grass_block|podzol|sandstone|blackstone|netherrack|(?:[a-z_]+_)?planks)$/
const DIRECTIONS = [[1,0,0], [-1,0,0], [0,0,1], [0,0,-1]]
const RETRYABLE = new Set(['not_ready', 'not_loaded', 'busy', 'interrupted', 'movement_interrupted',
  'path_not_found', 'timeout', 'out_of_reach', 'out_of_range', 'cannot_interact', 'blocked_by_wall',
  'missing_ammo', 'missing_item'])
const add = (p, d) => p.map((value, index) => value + d[index])
const center = p => add(p, [.5, .5, .5])
const distance = (p, q) => Math.hypot(...p.map((value, index) => value - q[index]))

function seedStock(a) {
  const seeds = []
  if (a.count('nether_wart')) seeds.push({ item: 'nether_wart', soil: 'soul_sand', crop: 'nether_wart' })
  if (a.count('wheat_seeds')) seeds.push({ item: 'wheat_seeds', soil: 'farmland', crop: 'wheat', hoe: a.tool?.('hoe') })
  return seeds
}

async function plant(a, stock, beforeSowing) {
  const eye = add(a.status.pos, [0, 1.62, 0])
  const types = [...new Set(stock.flatMap(seed => seed.hoe ? [seed.soil, ...TILLABLE] : [seed.soil]))]
  const plots = (await a.find(types, 5, 32)).filter(({ pos }) =>
    pos.slice(0, 3).every(Number.isInteger) && distance(eye, center(pos)) <= 3.9 &&
    (pos[0] !== a.here()[0] || pos[2] !== a.here()[2]))
    .sort((first, second) => distance(eye, center(first.pos)) - distance(eye, center(second.pos)))
  for (const plot of plots) {
    const [soil, above] = await Promise.all([a.block(plot.pos), a.block(add(plot.pos, [0, 1, 0]))])
    if (!AIR.has(above.name)) continue
    const seed = stock.find(candidate => candidate.soil === soil.name ||
      candidate.hoe && TILLABLE.has(soil.name))
    if (!seed) continue
    if (seed.soil !== soil.name) {
      await a.call('interact', { pos: plot.pos, item: seed.hoe, stop_on: ['hurt', 'death'] })
      if ((await a.block(plot.pos)).name !== seed.soil) return '核实耕地是否备好'
    }
    beforeSowing?.(add(plot.pos,[0,1,0]))
    await a.call('interact', { pos: plot.pos, item: seed.item, stop_on: ['hurt', 'death'] })
    const crop = await a.block(add(plot.pos, [0, 1, 0]))
    return crop.name === seed.crop ? '已种下作物，核实种植成就' : '已尝试种植，核实回执'
  }
  return null
}

async function shootCrossbow(a) {
  const { entities } = await a.call('get_entities', { radius: 5 })
  if (entities.some(entity => !['item', 'experience_orb', 'arrow', 'spectral_arrow'].includes(entity.name))) return null
  const origin = a.here()
  for (const direction of DIRECTIONS) {
    const next = add(origin, direction)
    const landing = add(next, direction)
    const ground = add(landing, [0, -1, 0])
    const [floor, ...space] = await Promise.all([ground, next, add(next, [0, 1, 0]),
      landing, add(landing, [0, 1, 0])].map(pos => a.block(pos)))
    if (!SOLID_GROUND.test(floor.name) || !space.every(block => AIR.has(block.name))) continue
    const pos = add(landing, [.5, -.08, .5])
    const receipt = await a.call('shoot', { pos, weapon: 'crossbow', stop_on: ['hurt', 'death'] })
    return receipt.fired ? '弩箭已射向近处实心地面，核实成就' : '已尝试射弩，核实回执'
  }
  return null
}

function safeAtBase(a, m) {
  if (!m.nether?.completed || !m.anchor || a.status.dimension !== 'overworld' ||
      a.status.on_ground !== true || a.status.in_water || a.status.in_lava || a.status.on_fire ||
      a.status.health < 17 || a.status.food < 14 || (a.status.nearest_hostile?.dist ?? Infinity) <= 10 ||
      distance(a.here(), m.anchor) > 12) return false
  return true
}

function tasksAtBase(a) {
  const seeds = seedStock(a)
  return [
    { id: PLANT_SEED, label:'在基地种下作物', score:5, available: seeds.length > 0, perform: () => plant(a, seeds) },
    { id: OL_BETSY, label:'在空旷方向使用弩', score:15, available: !!a.count('crossbow') &&
      ['arrow', 'spectral_arrow', 'tipped_arrow'].some(name => a.count(name)), perform: () => shootCrossbow(a) },
  ]
}

const canStart = (task, state, now) => task.available && !state?.complete?.[task.id] &&
  !state?.pending?.[task.id] && now >= (state?.retryAfter?.[task.id] ?? 0)
const taskOption = ({ id, label, score }) => ({ id, label, score })

function postBrewCandidates(a, m, now = Date.now()) {
  if (!safeAtBase(a, m)) return []
  const state = m.nether.postBrewAchievements
  if (now < (state?.nextCheckAt ?? 0)) return []
  return tasksAtBase(a).filter(task => canStart(task, state, now)).map(taskOption)
}

async function postBrewAchievementStep(a, m, save, context, choose, { selectedId } = {}) {
  if (!safeAtBase(a, m)) return null
  const state = m.nether.postBrewAchievements ??= { complete: {}, pending: {}, retryAfter: {} }
  const now = Date.now()
  const due = tasksAtBase(a).filter(task => !state.complete[task.id] &&
    (state.pending[task.id] || (selectedId === undefined || task.id === selectedId) && canStart(task, state, now)))
  if (!due.length || now < (state.nextCheckAt ?? 0)) return null
  state.nextCheckAt = now + 3000
  try {
    const proof = await a.call('advancements', { ids: due.map(task => task.id), status: 'completed', include_recipes: false })
    const completed = new Set(proof.advancements.map(({ id }) => id.startsWith('minecraft:') ? id : 'minecraft:' + id))
    const available=due.filter(({id})=>!completed.has(id) && !state.pending[id])
    if (selectedId === undefined && choose && available.length>1) {
      const selected=await choose(available.map(taskOption))
      if (selected) due.sort((x,y)=>Number(y.id===selected.id)-Number(x.id===selected.id))
    }
    for (const task of due) {
      const { id } = task
      if (completed.has(id)) {
        state.complete[id] = true
        delete state.pending[id]
        delete state.retryAfter[id]
        save()
        context?.log?.('核实新增成就 ' + id)
        continue
      }
      if (state.pending[id]) {
        if (now < state.pending[id]) continue
        delete state.pending[id]
        state.retryAfter[id] = now + 180_000
        save()
        continue
      }
      state.retryAfter[id] = now + 90_000
      const stage = await task.perform()
      if (!stage) {
        save()
        continue
      }
      state.pending[id] = Date.now() + 15_000
      save()
      return stage
    }
    return null
  } catch (error) {
    if (!RETRYABLE.has(error.code)) throw error
    save()
    return null
  }
}

module.exports = { postBrewAchievementStep, postBrewCandidates, plant, PLANT_SEED }
