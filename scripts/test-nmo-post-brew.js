const test = require('node:test')
const assert = require('node:assert/strict')
const { postBrewAchievementStep, postBrewCandidates } = require('../agent/nmo-post-brew')
const seed = 'minecraft:husbandry/plant_seed'
const crossbow = 'minecraft:adventure/ol_betsy'

function fixture(stock, soil = []) {
  const calls = [], logs = [], complete = [], blocks = new Map(soil)
  const anchor = [0, 64, 0]
  const memory = { anchor, nether: { completed: true } }
  const actor = {
    status: { dimension: 'overworld', pos: [.5, 64, .5], on_ground: true, health: 20, food: 20 },
    count: name => stock[name] ?? 0,
    here: () => anchor,
    tool: type => type === 'hoe' ? 'stone_hoe' : null,
    block: async pos => ({ name: blocks.get(pos.join(',')) ?? 'air' }),
    find: async names => [...blocks].filter(([, name]) => names.includes(name))
      .map(([key, name]) => ({ name, pos: key.split(',').map(Number) })),
    entities: [],
    async call(endpoint, body) {
      calls.push([endpoint, body])
      if (endpoint === 'advancements')
        return { advancements: complete.filter(id => body.ids.includes(id)).map(id => ({ id })) }
      if (endpoint === 'interact') {
        if (body.item === 'stone_hoe') {
          blocks.set(body.pos.join(','), 'farmland')
          return { changed: true }
        }
        const pos = body.pos.slice()
        pos[1]++
        blocks.set(pos.join(','), body.item === 'nether_wart' ? 'nether_wart' : 'wheat')
        stock[body.item]--
        return { changed: true }
      }
      if (endpoint === 'get_entities') return { entities: actor.entities }
      if (endpoint === 'shoot') return { fired: true }
      assert.fail('unexpected action ' + endpoint)
    },
  }
  return { actor, memory, calls, logs, blocks, complete,
    step: options => postBrewAchievementStep(actor, memory, () => {},
      { log: message => logs.push(message) }, undefined, options) }
}

test('uses the last wart on an existing soil plot and verifies the real advancement afterwards', async t => {
  let now = 50000
  t.mock.method(Date, 'now', () => now)
  const f = fixture({ nether_wart: 1 }, [['1,63,0', 'soul_sand']])
  assert.equal(await f.step(), '已种下作物，核实种植成就')
  assert.deepEqual(f.calls.map(([endpoint]) => endpoint), ['advancements', 'interact'])
  assert.equal(f.calls[0][1].ids[0], 'minecraft:husbandry/plant_seed')
  assert.equal(f.blocks.get('1,64,0'), 'nether_wart')
  assert.equal(f.memory.nether.postBrewAchievements.complete['minecraft:husbandry/plant_seed'], undefined)
  now += 3250
  f.complete.push('minecraft:husbandry/plant_seed')
  assert.equal(await f.step(), null)
  assert.equal(f.memory.nether.postBrewAchievements.complete['minecraft:husbandry/plant_seed'], true)
  assert.deepEqual(f.logs, ['核实新增成就 minecraft:husbandry/plant_seed'])
})

test('tills only nearby verified soil and does not plant another seed once scored', async () => {
  const f = fixture({ wheat_seeds: 2 }, [['1,63,0', 'dirt']])
  assert.equal(await f.step(), '已种下作物，核实种植成就')
  assert.deepEqual(f.calls.slice(1).map(([, body]) => body.item), ['stone_hoe', 'wheat_seeds'])
  assert.equal(f.blocks.get('1,64,0'), 'wheat')
  const previous = fixture({ wheat_seeds: 2 }, [['1,63,0', 'dirt']])
  previous.complete.push('minecraft:husbandry/plant_seed')
  assert.equal(await previous.step(), null)
  assert.deepEqual(previous.calls.map(([endpoint]) => endpoint), ['advancements'])
})

test('crossbow requires ammo and an empty area with an observed solid backstop', async t => {
  let now = 50000
  t.mock.method(Date, 'now', () => now)
  const f = fixture({ crossbow: 1, arrow: 1 }, [['2,63,0', 'grass_block']])
  f.actor.entities = [{ name: 'villager' }]
  assert.equal(await f.step(), null)
  assert.deepEqual(f.calls.map(([endpoint]) => endpoint), ['advancements', 'get_entities'])
  now += 89_000
  f.actor.entities = []
  assert.equal(await f.step(), null)
  now += 1000
  assert.equal(await f.step(), '弩箭已射向近处实心地面，核实成就')
  assert.deepEqual(f.calls.at(-1), ['shoot', {
    pos: [2.5, 63.92, .5], weapon: 'crossbow', stop_on: ['hurt', 'death'],
  }])
  const missing = fixture({ crossbow: 1 }, [['2,63,0', 'grass_block']])
  assert.equal(await missing.step(), null)
  assert.deepEqual(missing.calls, [])
})

test('reports currently eligible preset scores synchronously without changing state or making API calls', () => {
  const { actor, memory, calls } = fixture({ wheat_seeds: 1, crossbow: 1, arrow: 1 })
  assert.deepEqual(postBrewCandidates(actor, memory, 100), [
    { id: seed, label: '在基地种下作物', score: 5 },
    { id: crossbow, label: '在空旷方向使用弩', score: 15 },
  ])
  assert.equal(memory.nether.postBrewAchievements, undefined)
  assert.deepEqual(calls, [])
  memory.nether.postBrewAchievements = {
    complete: {}, pending: { [crossbow]: 200 }, retryAfter: { [seed]: 130 }, nextCheckAt: 120,
  }
  assert.deepEqual(postBrewCandidates(actor, memory, 115), [])
  assert.deepEqual(postBrewCandidates(actor, memory, 130).map(task => task.id), [seed])
  actor.status.nearest_hostile = { dist: 8 }
  assert.deepEqual(postBrewCandidates(actor, memory, 130), [])
  delete actor.status.nearest_hostile
  memory.nether.completed = false
  assert.deepEqual(postBrewCandidates(actor, memory, 130), [])
})

test('executes only the model-selected preset and allows proof-only follow-up', async t => {
  let now = 50000
  t.mock.method(Date, 'now', () => now)
  const f = fixture({ wheat_seeds: 1, crossbow: 1, arrow: 1 },
    [['1,63,0', 'farmland'], ['2,63,0', 'grass_block']])
  assert.equal(await f.step({ selectedId: 'unknown' }), null)
  assert.deepEqual(f.calls, [])
  assert.equal(await f.step({ selectedId: crossbow }), '弩箭已射向近处实心地面，核实成就')
  assert.deepEqual(f.calls.map(([endpoint]) => endpoint), ['advancements', 'get_entities', 'shoot'])
  assert.deepEqual(f.calls[0][1].ids, [crossbow])
  f.complete.push(crossbow)
  now += 3500
  assert.equal(await f.step({ selectedId: null }), null)
  assert.equal(f.memory.nether.postBrewAchievements.complete[crossbow], true)
  assert.deepEqual(postBrewCandidates(f.actor, f.memory, now + 3000).map(task => task.id), [seed])
  assert.equal(f.blocks.get('1,64,0'), undefined)
  now += 3000
  assert.equal(await f.step({ selectedId: seed }), '已种下作物，核实种植成就')
  assert.equal(f.blocks.get('1,64,0'), 'wheat')
})
