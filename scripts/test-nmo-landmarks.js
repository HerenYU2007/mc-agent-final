'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { landmarks } = require('../agent/nmo-landmarks')
const { step } = require('../agent/nmo-full-route')
const tunnel = require('../agent/nmo-nether-tunnel')

const origin = [0,64,0]
const context = {env:{},log() {}}

for (const [kind, type, dimension] of [
  ['trial','copper_block','overworld'],
  ['fortress','nether_bricks','the_nether'],
  ['bastion','polished_blackstone_bricks','the_nether'],
]) test(kind+' selects the nearest matching block in the current dimension', async () => {
  let calls = 0, pos = origin
  const a = {status:{dimension},here:()=>pos,find:async(types,radius)=>{
    assert.ok(types.includes(type))
    assert.equal(radius,128)
    calls++
    return [{name:type,pos:[60,64,0]}, {name:'stone',pos:[2,64,0]}, {name:type,pos:[9,64,0]}]
  }}
  const state = {}
  assert.deepEqual((await landmarks(a,state,kind)).map(b=>b.pos), [[9,64,0],[60,64,0]])
  await landmarks(a,state,kind)
  assert.equal(calls,1)
  pos = [60,64,0]
  assert.deepEqual((await landmarks(a,state,kind))[0].pos,pos)
  a.status.dimension = 'the_end'
  assert.deepEqual(await landmarks(a,state,kind),[])
  assert.equal(calls,2)
})

for (const type of ['nether_bricks','polished_blackstone_bricks',null])
  test('Nether route selects an API hit or explores on a miss: '+type, async t => {
    const calls = [], walks = [], hit = [30,64,6]
    t.mock.method(tunnel,'toward',async(a,p)=>{walks.push(p);return true})
    const a = {status:{dimension:'the_nether',on_ground:true,food:20,health:20},
      here:()=>origin,count:()=>0,sum:()=>8,
      inventory:{armor:{head:{name:'diamond_helmet'},chest:{name:'diamond_chestplate'},legs:{name:'diamond_leggings'}}},
      find:async(types)=>{calls.push(types);return types.includes(type)?[{name:type,pos:hit}]:[]}}
    const n = {debris:true,entry:origin,breadcrumbs:[origin],loot:'0:0',
      objective:{kind:'visit',pos:[100,1,100],key:'fortress:100,1,100'}}
    await step(a,{nether:n},()=>{},context)
    assert.ok(calls.some(types=>types.includes('nether_bricks')))
    assert.ok(calls.some(types=>types.includes('polished_blackstone_bricks')))
    assert.equal(walks.length,1)
    if (type) {
      assert.deepEqual(walks[0],hit)
      assert.equal(n.objective.blockLocated,true)
    } else {
      assert.notDeepEqual(walks[0],[100,1,100])
      assert.equal(n.objective.kind,'scout')
    }
  })

for (const found of [false,true]) test('Trial route requires a current block hit: '+found,async()=>{
  const hit=[24,30,-8], moves=[]
  const a={status:{dimension:'overworld',time_of_day:1000},here:()=>origin,
    call:async(action)=>{assert.equal(action,'advancements');return {advancements:[]}},
    find:async(types)=>{assert.ok(types.includes('copper_block'));return found?[{name:'copper_block',pos:hit}]:[]},
    explore:async(_,opts)=>moves.push(opts)}
  const m={hut:{complete:true,planksOnly:true},nether:{hutTrial:{pos:[900,30,0]}}}
  await step(a,m,()=>{},{env:{MC_NMO_TRIAL_AFTER_HUT:'1'},log(){},advanceOnSurface:async p=>{moves.push(p);return true}})
  assert.deepEqual(moves,found?[[24,64,-8]]:[{seekUnvisited:true}])
  assert.equal(Boolean(m.nether.trialAchievement),false)
  if(found) assert.deepEqual(m.nether.hutTrial.pos,hit)
})
