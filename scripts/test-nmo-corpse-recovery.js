const test = require('node:test')
const assert = require('node:assert/strict')
const {runStep,strategy} = require('../agent/nmo-survival')

function setup() {
  const now=Date.now()
  const status={pos:[36.5,69,-32.5],on_ground:true,alive:true,dimension:'overworld',health:3.94,food:17}
  const skeleton={id:1,name:'skeleton',pos:[36.5,72,-16.5],dist:16.3}
  const pork={id:2,item:'minecraft:porkchopx4',pos:[31.6,72,-16.9]}
  const pick={id:3,item:'minecraft:diamond_pickaxex1',pos:[36.2,71,-16.3]}
  const dirt=new Map()
  const heights=new Map([['36,-32',69],['36,-31',72],['37,-33',71],['35,-33',71],['36,-34',71]])
  const terrain=([x,y,z])=>{
    if (dirt.has([x,y,z].join(','))) return dirt.get([x,y,z].join(','))
    if (y<=68) return 'stone'
    const top=heights.get([x,z].join(',')) ?? 72
    if (x===36 && z===-33) return 'air'
    return y>top?'air':y===top?'grass_block':'dirt'
  }
  const inv={items:[],armor:{},offhand:null}
  const moves=[], digs=[], itemQueries=[]
  const world={foes:[skeleton],drops:[pick,pork],terrain}
  const m={unlocked:true,diamondArmorReached:true,hutSkipped:true,death:now,
    surface:[0,82,3],recovery:[40.8,72,-11.4],recoveryPriority:true,
    recoveryDimension:'overworld',recoveryUntil:now+480000,recoveryTrailAt:now,recoveringDiamondGear:true}
  const a={status,inventory:inv,here:()=>status.pos.map(Math.floor),tool:()=>undefined,
    has:n=>inv.items.some(i=>i.name===n) || inv.offhand?.name===n,
    count:n=>inv.items.find(i=>i.name===n)?.count || 0,sum:f=>inv.items.reduce((v,i)=>v+(f(i.name)?i.count:0),0),
    safety:async()=>false,refresh:async()=>{},food:async()=>false,
    block:async p=>({name:world.terrain(p),diggable:true}),
    move:async (p,range,options)=>{
      assert.equal(range,0)
      assert.equal(options?.localStep,true)
      moves.push(p)
      status.pos=[p[0]+.5,p[1],p[2]+.5]
    },
    call:async (name,body)=>{
      if (name==='get_entities') {
        if (body.types[0]==='item') {itemQueries.push(body.radius);return {entities:world.drops}}
        return {entities:world.foes}
      }
      if (name==='dig') {
        assert.deepEqual(body.stop_on,['hurt','death'])
        digs.push(body.pos)
        dirt.set(body.pos.join(','),'air')
        return {}
      }
      throw Error('未预期动作 '+name)
    },
  }
  status.nearest_hostile=skeleton
  const step=()=>runStep(a,m,()=>{},strategy(a,m),()=>{})
  return {a,m,world,moves,digs,itemQueries,step}
}

test('实测土坑中，远处看到猪肉与钻镐时只在掩护下掘进一格',async()=>{
  const f=setup()
  assert.equal(await f.step(),'从有掩护的邻格靠近回收补给')
  assert.equal(f.moves.length,1)
  assert.ok(f.digs.length>=1)
  assert.deepEqual(f.moves[0],[36,69,-32])
})

test('挖开泥墙会使16格外骷髅射通全程，拒绝出洞',async()=>{
  const f=setup()
  f.world.terrain=([x,y,z])=>y<=68?'stone':x===36 && z===-32 && y===70?'dirt':'air'
  assert.equal(await f.step(),'检查掉落补给周围有掩护的落脚点')
  assert.deepEqual(f.moves,[])
  assert.deepEqual(f.digs,[])
})

test('下刀后贴身僵尸到来，不再执行预定移动',async()=>{
  const f=setup()
  f.a.refresh=async()=>{f.world.foes=[{id:2,name:'zombie',pos:[36.5,69,-30.5]}]}
  assert.equal(await f.step(),'检查掉落补给周围有掩护的落脚点')
  assert.ok(f.digs.length>=1)
  assert.deepEqual(f.moves,[])
})

test('单件钻甲随回收者再次掉落时保留主点并累计再死亡次数',async()=>{
  const f=setup()
  f.a.inventory.armor.chest={name:'diamond_chestplate'}
  f.a.safety=async()=>true
  await f.step()
  assert.equal(f.m.wasArmed,true)
  f.a.inventory.armor={}
  const t=Date.now()+1000, pos=[39.6,73,-2.5]
  f.a.status.last_death={t,pos}
  await f.step()
  assert.deepEqual(f.m.recovery,[40.8,72,-11.4])
  assert.deepEqual(f.m.recoveryQueue,[{pos,dimension:'overworld',until:t+480000}])
  assert.equal(f.m.recoveryDeaths,1)
})

test('在20多格外隔着地形，用覆盖整个散落区的两次观察确认超龄掉落已消失',async t=>{
  const f=setup()
  let now=f.m.death+300100
  t.mock.method(Date,'now',()=>now)
  const ambient={id:9,item:'minecraft:breadx1',pos:[16,69,-32]}
  f.world.drops=[ambient]
  await f.step()
  assert.equal(f.m.recoveryPriority,true)
  now+=1200
  assert.equal(await f.step(),'原掉落物已消失，恢复补给整备')
  assert.equal(f.m.ironRecovery,'pending')
  assert.equal(f.itemQueries.filter(n=>n>=41).length,2)
})
