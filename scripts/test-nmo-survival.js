const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { strategy, runStep, checkpoint } = require('../agent/nmo-survival')
const { actions, refugeExitOpen } = require('../agent/nmo-actions')
const { advanceNetherPath, climbNetherReturnRamp } = require('../agent/nmo-nether-path')
const { step: expeditionStep } = require('../agent/nmo-full-route')
const { createDefense, clearSight } = require('../agent/nmo-defense')
const { createWaterClutch, fillBucket } = require('../agent/nmo-water-bucket')
const { createWaterEscape, swimToward } = require('../agent/nmo-swim')
const { createMovement } = require('../agent/nmo-movement')
const { planBlastGuard } = require('../agent/nmo-emergency-cover')
const { retraceWorkshopTrip, cutReturnPassage, buildReturnStep, climbWorkshopLedge, leaveWorkshopEdge,
  followRecordedExit, readObsidianTrail } = require('../agent/nmo-return')
const { lightBase, lightConstruction, lightTravel, torchSupply, crossHutDoor } = require('../agent/nmo-base-lighting')
const { fits, baseStep } = require('../agent/nmo-base')
const { DEPOT, WORKSHOP } = require('../supply-base')

test('掩体可遮住只穿过墙方块窄角的视线', async () => {
  const block=async (_, {pos})=>({name:pos.join(',')==='1,64,0'?'dirt':'air'})
  assert.equal(await clearSight(block,[.5,64.5,.49],[3.5,64.5,3.49]),false)
  assert.equal(await clearSight(block,[.5,64.5,.5],[3.5,64.5,3.5]),true)
})

test('临时掩体的较低出口按实际净空和天光确认', async () => {
  const exit=[24,70,-102]
  assert.equal(await refugeExitOpen(exit,async()=>({name:'air',sky_light:15})),true)
  assert.equal(await refugeExitOpen(exit,async()=>({name:'air',sky_light:0})),false)
  assert.equal(await refugeExitOpen(exit,async([,y])=>({name:y===73?'dirt':'air'})),false)
  const canopy=async([,y])=>({name:y===69?'grass_block':y===72?'spruce_leaves':'air',sky_light:10})
  assert.equal(await refugeExitOpen(exit,canopy),false)
  assert.equal(await refugeExitOpen(exit,canopy,{allowCanopy:true}),true)
  assert.equal(await refugeExitOpen(exit,async pos=>pos[1]===74 ? {name:'stone'} : canopy(pos),
    {allowCanopy:true}),false)
})

test('过河跳上对岸后收起跳跃，等实际落地再结束游泳', async () => {
  let state={pos:[.5,62.4,.5],ready:true,alive:true,dimension:'overworld',health:20,food:20,in_water:true}
  const jumps=[]
  const call=async (name,body)=>{
    if (name==='get_block') return {name:'air'}
    if (name==='status') return state
    assert.equal(name,'control')
    jumps.push(body.jump)
    state={...state,in_water:false,on_ground:jumps.length===2,pos:[.5,63.5,jumps.length===1?2.8:3.6]}
  }
  assert.equal(await swimToward(call,[0,63,4],.5,state),true)
  assert.deepEqual(jumps,[true,false])
})

test('普通寻路经过浆果丛受伤时，立即交还控制且不尝试绕行', async () => {
  const calls=[]
  const move=createMovement(async(name,body)=>{
    calls.push(name)
    if (name==='status') return {pos:[0,64,0],ready:true,alive:true,dimension:'overworld',health:20}
    assert.equal(name,'move_to')
    assert.deepEqual(body.stop_on,['hurt','death'])
    throw Object.assign(Error('hurt'),{code:'interrupted'})
  })
  await assert.rejects(move([10,64,0]),{code:'movement_interrupted'})
  assert.deepEqual(calls,['status','move_to'])
})

function scenario(names, overrides = {}) {
  const operations = []
  const items = Object.entries(names).map(([name, count], i) => ({ slot: 36 + i, name, count }))
  const inventory = { items, armor: {}, offhand: null }
  const a = {
    inventory,
    status: { food: 20, health: 20, time_of_day: 4000, pos: [0, 64, 0] },
    here: () => [0, 64, 0],
    count: (n) => names[n] || 0,
    sum: (fn) => items.reduce((v, i) => v + (fn(i.name) ? i.count : 0), 0),
    tool: (k) => ['netherite','diamond','iron','copper','stone','golden','wooden']
      .map(tier => tier + '_' + k).find(name => names[name]),
    refresh: async () => {},
    guardedDig: async (pos,collect) => a.call('dig',{pos,collect,stop_on:['hurt','death']}),
    safety: async () => false,
    food: async () => false,
    gather: async (k) => operations.push(['gather', k]),
    ensureSticks: async () => true,
    ensurePlanks: async () => true,
    station: async (n) => {
      operations.push(['station', n])
      return [1, 64, 0]
    },
    craft: async (n) => {
      operations.push(['craft', n])
      names[n] = (names[n] || 0) + 1
    },
    reclaim: async (n) => operations.push(['reclaim', n]),
    smelt: async (...args) => operations.push(['smelt', ...args]),
    ...overrides,
  }
  const m = { diamonds: 0, surface: [0, 64, 0] }
  return {
    a,
    m,
    operations,
    next: () =>
      runStep(
        a,
        m,
        () => {},
        strategy(a, m),
        () => {},
      ),
  }
}

test('地表脱战后低血且无普通食物时先吃已有腐肉', async () => {
  const f = scenario({rotten_flesh:3})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,health:3.58,food:17})
  f.a.call = async (action,body) => f.operations.push([action,body])
  assert.equal(await f.next(),'危急时补足饱食以恢复生命')
  assert.deepEqual(f.operations,[['use_item',{item:'rotten_flesh',stop_on:['hurt','death']}]])
})

for (const building of [false,true]) test(`低血且附近无敌怪时先找近处口粮（施工 ${building}）`, async () => {
  const f=scenario(building?{stone_pickaxe:1,stone_sword:1}:{})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,health:4.33,food:17,pos:[-22.5,68,-36.5]})
  const anchor=[70,67,15]
  Object.assign(f.m,{unlocked:true,anchor,
    ...(building ? {hut:{center:anchor,index:49},needed:'planks'} : {rearm:true,workshopFood:true})})
  f.a.has=()=>false
  f.a.food=async options=>{f.operations.push(options);return true}
  f.a.ensureSticks=async()=>assert.fail('先找口粮回血')
  assert.equal(await f.next(),'脱战后先收集近处口粮回血')
  assert.deepEqual(f.operations,[{stock:2,searchRadius:12,exploreIfMissing:false}])
})

test('低血补装矿道没有近处口粮时，先沿旧安全脚位上行', async t => {
  const start=[0,45,0], exit=[0,48,2]
  const f=scenario({stone_sword:1})
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-food-exit-'))
  const journal=path.join(dir,'timeline.jsonl')
  const previous=process.env.MC_NMO_RETURN_JOURNAL
  t.after(()=>{
    if (previous===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=previous
    fs.rmSync(dir,{recursive:true,force:true})
  })
  fs.writeFileSync(journal,[exit,start].map(pos=>JSON.stringify({kind:'status',dimension:'overworld',pos})).join('\n'))
  process.env.MC_NMO_RETURN_JOURNAL=journal
  Object.assign(f.m,{unlocked:true,ironRecovery:'pending',surface:[0,70,3]})
  const creeper={id:1,name:'creeper',dist:9,pos:[0,54,0]}
  Object.assign(f.a.status,{pos:start,dimension:'overworld',on_ground:true,health:7,food:13,
    nearest_hostile:creeper})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.food=async options=>{
    assert.deepEqual(options,{stock:2,searchRadius:12,exploreIfMissing:false})
    return false
  }
  f.a.nearThreat=async (pos,foes,radius)=>{
    assert.deepEqual([pos,foes,radius],[start,[creeper],12])
    return false
  }
  f.a.block=async ([,y])=>({name:y===47?'stone':'air'})
  f.a.call=async (name,body)=>{
    if (name==='get_entities') return {entities:[creeper]}
    assert.equal(name,'move_to')
    assert.deepEqual(body.pos,exit)
    f.a.status.pos=exit
    return {pos:exit}
  }
  assert.equal(await f.next(),'低血缺食，先走已验证的矿道出口')
  assert.deepEqual(f.a.here(),exit)
  assert(f.m.criticalFoodReturn.returnTrail)
})

test('濒死且脱战时直接用背包里的生鸡肉恢复饱食', async () => {
  const f = scenario({chicken:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,health:2.83,food:17})
  f.a.call = async (action,body) => f.operations.push([action,body])
  assert.equal(await f.next(),'危急时补足饱食以恢复生命')
  assert.deepEqual(f.operations,[['use_item',{item:'chicken',stop_on:['hurt','death']}]])
})

test('回收路线短程寻路成功后刷新位置再推进路点', async t => {
  const prior=process.env.MC_NMO_RETURN_JOURNAL
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'recovery-journal-'))
  const file=path.join(dir,'trail.jsonl')
  fs.writeFileSync(file,[[4,84,0],[20,76,0],[36,64,0]].map((pos,i)=>JSON.stringify({kind:'status',dimension:'overworld',pos,time:new Date(Date.now()-400000+i*1000).toISOString()})).join('\n'))
  process.env.MC_NMO_RETURN_JOURNAL=file
  t.after(()=>{if(prior===undefined) delete process.env.MC_NMO_RETURN_JOURNAL;else process.env.MC_NMO_RETURN_JOURNAL=prior; fs.rmSync(dir,{recursive:true})})
  const f=scenario({})
  let actual=[0,84,0]
  Object.assign(f.a.status,{dimension:'overworld',alive:true,on_ground:true,pos:actual})
  Object.assign(f.m,{death:Date.now(),recovery:[36,64,0],recoveryDimension:'overworld',
    recoveryUntil:Date.now()+120000,recoveryPriority:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=()=>false
  f.a.block=async ([x,y])=>({name:x===4 && y===83?'stone':'air'})
  f.a.call=async name=>{assert.equal(name,'get_entities');return {entities:[]}}
  f.a.move=async pos=>{f.operations.push(pos);actual=pos}
  f.a.refresh=async ()=>{f.a.status.pos=actual}
  assert.equal(await f.next(),'沿已走矿道返回掉落点')
  assert.deepEqual(f.a.here(),[4,84,0])
  assert.deepEqual(f.operations,[[4,84,0]])
})

test('回收浮在水面的装备时，干地路线无路后可以沿水面接近', async () => {
  const f = scenario({})
  Object.assign(f.a.status,{dimension:'overworld',ready:true,alive:true,on_ground:true,
    pos:[.5,63,.5],in_water:false,submerged:false})
  Object.assign(f.m,{recovery:[6.5,62.4,.5],recoveryDimension:'overworld',
    recoveryUntil:Date.now()+30000,recoveryPriority:true})
  f.a.here=()=>f.a.status.pos.map(Math.floor)
  f.a.has=()=>false
  f.a.block=async ([x,y])=>({name:y>62?'air':y===62 && x>0?'water':'sand'})
  f.a.move=async ()=>{throw Object.assign(Error('No dry path'),{code:'path_not_found'})}
  f.a.call=async (action,body)=>{
    if (action==='get_entities') return {entities:[]}
    if (action==='get_block') return f.a.block(body.pos)
    if (action==='status') return {...f.a.status,pos:[...f.a.status.pos]}
    assert.equal(action,'control')
    assert.equal(body.forward,true)
    f.a.status.pos=[f.a.status.pos[0]+1,62.4,.5]
    f.a.status.in_water=true
    f.operations.push(action)
    return {}
  }
  assert.equal(await f.next(),'优先返回有装备的死亡点')
  assert(f.operations.includes('control'))
  assert(f.a.status.pos[0]>5)
})

for (const nearest of [null,{dist:8}])
test(`地面回收无可直进的落脚点时，只在近处安全时短步绕行（${nearest?.dist ?? '无怪'}）`, async () => {
  const f=scenario({})
  const recovery=[56.3,68.6,-104.6]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[50.6,72,-78.5],
    health:13.33,nearest_hostile:nearest})
  Object.assign(f.m,{recovery,recoveryDimension:'overworld',recoveryUntil:Date.now()+30000,recoveryPriority:true})
  f.a.here=()=>f.a.status.pos.map(Math.floor)
  f.a.has=()=>false
  f.a.block=async()=>({name:'stone'})
  f.a.call=async name=>{assert.equal(name,'get_entities');return {entities:[]}}
  f.a.explore=async (_,options)=>{f.operations.push(options);return true}
  assert.equal(await f.next(),nearest?'优先返回有装备的死亡点':'短步绕开地形后继续回收装备')
  assert.deepEqual(f.operations,nearest?[]:[{localExit:true,toward:recovery,minY:66}])
})

test('回收途中困在低处且旁边无怪，挖一级安全台阶保留目标', async () => {
  const f=scenario({})
  const recovery=[12.4,80.2,415.8]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[146.5,76,441.6]})
  Object.assign(f.m,{recovery,recoveryDimension:'overworld',recoveryUntil:Date.now()+30000,recoveryPriority:true})
  f.a.here=()=>f.a.status.pos.map(Math.floor)
  f.a.has=()=>false
  f.a.block=async()=>({name:'stone'})
  f.a.call=async name=>{assert.equal(name,'get_entities');return {entities:[]}}
  f.a.explore=async()=>false
  f.a.stair=async (...args)=>{f.operations.push(args);return true}
  assert.equal(await f.next(),'挖出安全台阶后继续回收装备')
  assert.deepEqual(f.operations,[[77,{toward:recovery,exploreIfBlocked:false,handSoftOnly:true,handClearStone:true,
    avoidBacktrack:true}]])
  assert.deepEqual(f.m.recovery,recovery)
})

test('残血回收遇僵尸堵路时先找近处食物，保留原装备点', async () => {
  const f=scenario({})
  const recovery=[-35.7,76.2,-64.3]
  const foe={id:9,name:'zombie',dist:6.7,pos:[-35.3,76,-64.7]}
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[-30.6,78,-69],health:2.83,food:17,
    nearest_hostile:foe})
  Object.assign(f.m,{unlocked:true,recovery,recoveryDimension:'overworld',recoveryUntil:Date.now()+30000,
    recoveryPriority:true})
  f.a.here=()=>f.a.status.pos.map(Math.floor)
  f.a.has=()=>false
  f.a.block=async()=>({name:'stone'})
  f.a.call=async name=>{assert.equal(name,'get_entities');return {entities:[foe]}}
  f.a.food=async options=>{assert.deepEqual(options,{stock:2,searchRadius:10,exploreIfMissing:false});return true}
  assert.equal(await f.next(),'回收路线受阻，先就近补给回血')
  assert.deepEqual(f.m.recovery,recovery)
  assert.equal(f.m.recoveryPriority,true)
})

test('旧回收点只剩泥土时，连续两次看不到有用掉落物才结束回收', async t => {
  let now=400000
  t.mock.method(Date,'now',()=>now)
  const f=scenario({})
  const recovery=[-35.7,76.2,-64.3]
  const foe={id:9,name:'zombie',dist:6.7,pos:[-35.3,76,-64.7]}
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[-30.6,78,-69],nearest_hostile:foe})
  Object.assign(f.m,{unlocked:true,recovery,recoveryDimension:'overworld',recoveryUntil:510000,recoveryPriority:true})
  f.a.here=()=>f.a.status.pos.map(Math.floor)
  f.a.has=()=>false
  f.a.block=async()=>({name:'stone'})
  const dirt={id:11,item:'minecraft:dirtx63',pos:recovery}
  let items=[dirt]
  f.a.call=async (name,body)=>{
    assert.equal(name,'get_entities')
    return {entities:body.types.includes('item')?items:[foe]}
  }
  assert.equal(await f.next(),'优先返回有装备的死亡点')
  now+=1500
  items=[{id:10,item:'diamond_pickaxex1',pos:[-36,75,-65]}]
  assert.equal(await f.next(),'优先返回有装备的死亡点')
  items=[dirt]
  now+=1500
  assert.equal(await f.next(),'优先返回有装备的死亡点')
  now+=1000
  assert.equal(await f.next(),'原掉落物已消失，恢复补给整备')
  assert.equal(f.m.recovery,undefined)
  assert.equal(f.m.recoveryPriority,false)
})

test('装备回收超时后，API 仍确认有装备才给一次有限延时', async t => {
  let now=490000
  t.mock.method(Date,'now',()=>now)
  const f=scenario({})
  const pos=[0,64,0]
  Object.assign(f.a.status,{dimension:'overworld',pos,on_ground:true})
  Object.assign(f.m,{unlocked:true,recovery:pos,recoveryDimension:'overworld',
    recoveryTrailAt:9000,recoveryUntil:489000,recoveryPriority:true})
  f.a.here=()=>pos
  f.a.has=()=>false
  f.a.call=async (name,body)=>{
    if (name==='get_entities') return {entities:[{id:10,item:'stone_pickaxex1',pos,dist:0}]}
    assert.equal(name,'move_to')
    assert.equal(body.entity_id,10)
    return {}
  }
  assert.equal(await f.next(),'拾回掉落物')
  assert.equal(f.m.recoveryGraceUntil,579000)
  assert.equal(f.m.recoveryTrailAt,9000)
  f.m.unlocked=false
  now=579001
  await f.next()
  assert.equal(f.m.recovery,undefined)
  assert.equal(f.m.recoveryGraceUntil,undefined)
})

test('回收计时到期但掉落区块未加载，保留原坐标并给一次核查时间', async t => {
  let now=490000
  t.mock.method(Date,'now',()=>now)
  const f=scenario({})
  const origin=[106,70,420], recovery=[12.4,80.2,415.8]
  Object.assign(f.a.status,{dimension:'overworld',pos:origin,on_ground:true})
  Object.assign(f.m,{recovery,recoveryDimension:'overworld',
    recoveryTrailAt:9000,recoveryUntil:489000,recoveryPriority:true})
  f.a.here=()=>origin
  f.a.has=()=>false
  f.a.call=async name=>{assert.equal(name,'get_entities');return {entities:[]}}
  f.a.block=async point=>{
    if (point.join(',')==='12,80,415') throw Object.assign(Error('not loaded'),{code:'not_loaded'})
    return {name:'stone'}
  }
  assert.equal(await f.next(),'优先返回有装备的死亡点')
  assert.deepEqual(f.m.recovery,recovery)
  assert.equal(f.m.recoveryGraceUntil,579000)
  assert.equal(f.m.recoveryTrailAt,9000)
  now=579001
  await f.next()
  assert.equal(f.m.recovery,undefined)
})

for (const armed of [true,false]) test(`失装后缺床，完成剑镐整备再离开小屋找羊毛（${armed}）`, async () => {
  const f=scenario(armed?{stone_sword:1,stone_pickaxe:1}:{})
  if (armed) f.a.inventory.offhand={name:'shield'}
  const center=[0,64,0]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{unlocked:true,rearm:true,anchor:center,needed:'bed',
    hut:{center,index:83,prepared:true,deferredBed:4}})
  f.a.has=()=>false
  f.a.block=async()=>({name:'air'})
  f.a.call=async name=>{
    assert.equal(name,'get_entities')
    return {entities:[]}
  }
  f.a.explore=async()=>{f.operations.push(['seek wool']);return true}
  const result=await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},
    ()=>assert.fail('小屋床门齐全后才校验重生点'))
  assert.equal(result,armed?'剑镐已补齐，继续施工':'制作失装后的应急工具')
  assert.deepEqual(f.operations,armed?[]:[['station','crafting_table'],['craft','wooden_pickaxe']])
  assert.equal(Boolean(f.m.rearm),!armed)
})

test('基地备用钻石取不到时，在基地范围外继续做应急木镐', async () => {
  const f=scenario({stick:2,oak_planks:3})
  const center=[0,64,0]
  let pos=[0,64,0], stations=0, attempts=0
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos})
  Object.assign(f.m,{unlocked:true,rearm:true,anchor:center,diamondsBanked:10})
  f.a.here=()=>pos
  f.a.has=()=>false
  f.a.takeStored=async item=>{if (item==='diamond') attempts++;return false}
  f.a.station=async ()=>{
    if (++stations>1) return pos
    pos=f.a.status.pos=[10,64,0]
    return null
  }
  f.a.move=async()=>assert.fail('取用失败后不应反复回基地')
  assert.equal(await f.next(),'制作失装后的应急工具')
  assert.equal(await f.next(),'制作失装后的应急工具')
  assert.equal(attempts,1)
  assert.deepEqual(f.operations,[['craft','wooden_pickaxe']])
})

test('失装后封顶小屋当前无路时，先整备而不是重试直连', async () => {
  const f=scenario({})
  const origin=[117,77,394],center=[156,81,439]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:origin})
  Object.assign(f.m,{unlocked:true,rearm:true,anchor:center,needed:'bed',
    hut:{center,index:83,prepared:true,deferredBed:4}})
  f.a.here=()=>origin
  f.a.has=()=>false
  f.a.block=async()=>({name:'air'})
  f.a.move=async ()=>assert.fail('不可反复把整段路径交给官方寻路')
  f.a.call=async name=>{
    assert.equal(name,'get_entities')
    return {entities:[]}
  }
  const result=await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},
    ()=>assert.fail('小屋床门齐全后才校验重生点'))
  assert.equal(result,'制作失装后的应急工具')
  assert.deepEqual(f.operations,[['station','crafting_table'],['craft','wooden_pickaxe']])
})

test('夜间在浅矿道保留采矿，临时避难围挡可以撤掉', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,stone_axe:1,dirt:5,torch:8})
  const pos=[0,58,0], plank=[1,58,0]
  Object.assign(f.a.status,{time_of_day:14500,dimension:'overworld',on_ground:true,pos})
  f.a.here=()=>pos
  f.a.has=name=>f.a.count(name)>0
  f.m.openingWoodStocked=true
  f.m.surface=[0,63,0]
  f.m.shelter={origin:pos,placedBlocks:[{pos:plank,item:'oak_planks'}]}
  f.a.block=async ([x,y,z])=>({name:!f.operations.length && x===1&&y===58&&z===0?'oak_planks':
    y===61||y===62?'stone':'air'})
  f.a.call=async (name,body)=>{f.operations.push([name,body.pos]);return {}}
  assert.equal(await f.next(),'find_coal')
  assert.deepEqual(f.operations,[['dig',plank],['gather','coal']])
  assert.equal(f.m.shelter,undefined)
})

test('夜间离地表近且矿道旁有露天开口，仍允许进入避难', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,stone_axe:1,dirt:5})
  const pos=[0,58,0]
  Object.assign(f.a.status,{time_of_day:14500,dimension:'overworld',on_ground:true,pos})
  f.a.here=()=>pos
  f.a.has=name=>f.a.count(name)>0
  f.m.surface=[0,63,0]
  f.a.find=async ()=>[]
  f.a.block=async ([x,y])=>({name:y<58 || x===0&&(y===60||y===61)?'stone':'air'})
  f.a.placeAt=async (item,where)=>f.operations.push([item,where])
  assert.equal(await f.next(),'夜间避难')
  assert.deepEqual(f.operations,[['dirt',[1,58,0]]])
  assert.equal(f.m.shelter.placedBlocks.length,1)
})

for (const underground of [false,true]) test(`小屋施工夜间先避难（地下 ${underground}）`, async () => {
  const f = scenario({diamond_pickaxe:1,diamond_sword:1,torch:8,dirt:12})
  Object.assign(f.a.status,{time_of_day:12200,dimension:'overworld',on_ground:true})
  Object.assign(f.m,{unlocked:true,anchor:[0,64,0],hut:{index:12,center:[0,64,0]}})
  f.a.has = name => Boolean(f.a.count(name))
  f.a.block = async ([,y]) => ({name:y===63 || underground && (y===66 || y===67) ? 'stone' : 'air'})
  f.a.placeAt = async (item,pos) => f.operations.push([item,pos])
  assert.equal(await f.next(),underground ? '在地下掩护中等天亮' : '暂停施工，在临时掩体等天亮')
  assert.deepEqual(f.operations,underground ? [] : [['dirt',[1,64,0]]])
  assert.equal(f.m.hut.index,12)
})

for (const cover of ['封闭掩体','尚未封口','天然地下掩护','空背包','隔墙是水']) {
  test('主世界夜间掩护内按回血阈值进食 '+cover,async()=>{
    const steak=cover==='空背包'?0:2
    const f=scenario({diamond_pickaxe:1,diamond_sword:1,cobblestone:16,cooked_beef:steak})
    const {a,m}=f, origin=a.here(), missing=[0,1,-1].join(',')
    const walls=[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,1,0],[-1,1,0],[0,1,1],[0,1,-1],[1,2,0],[0,2,0]]
    const pieces=new Map(walls.map(offset=>[offset.join(','),'stone']))
    Object.assign(a.status,{on_ground:true,dimension:'overworld',time_of_day:15000,
      health:cover==='尚未封口' || cover==='空背包'?13:16.96,food:17})
    Object.assign(m,{unlocked:true,anchor:origin,hutSkipped:cover!=='天然地下掩护'})
    if (m.hutSkipped) m.shelter={origin,offsets:walls}
    if (cover==='尚未封口') pieces.delete(missing)
    if (cover==='隔墙是水') pieces.set(missing,'water')
    a.has=name=>Boolean(a.count(name))
    const key=p=>p.map((v,i)=>v-origin[i]).join(',')
    a.block=async p=>({name:p[1]<origin[1] || !m.hutSkipped && p[1]>=origin[1]+2?'stone':pieces.get(key(p)) || 'air'})
    a.placeAt=async(item,p)=>{f.operations.push('封口');pieces.set(key(p),item)}
    const eater=actions({async call(name,body) {
      if (name==='status') return {...a.status}
      if (name==='inventory') return a.inventory
      assert.equal(name,'use_item')
      assert.equal(body.item,'cooked_beef')
      f.operations.push('吃牛排')
      a.status.food=20
      return {}
    }},{},()=>{},()=>{})
    a.food=async opts=>{assert.deepEqual(opts,{onlyEat:true});await eater.refresh();return eater.food(opts)}
    if (cover==='尚未封口') {
      await f.next()
      assert.deepEqual(f.operations,['封口'])
    }
    const before=f.operations.length
    const canEat=steak && cover!=='隔墙是水'
    if (canEat) assert.equal(await f.next(),'在夜间掩体内进食回血')
    else await f.next()
    assert.deepEqual(f.operations.slice(before),canEat?['吃牛排']:[])
    a.status.food=18
    await f.next()
    a.status.food=17
    a.status.health=20
    await f.next()
    assert.equal(f.operations.length,before+Number(Boolean(canEat)))
  })
}

for (const injured of [false,true]) test('天亮拆开掩体再外出（低血缺粮 '+injured+'）', async () => {
  const origin=[-1,68,3], lower=[0,69,3], upper=[0,70,3], roof=[-1,70,3], changed=[-2,68,3]
  const pieces=[lower,upper,roof,changed].map(pos=>({pos,item:'dirt'}))
  const world=new Map(pieces.map(({pos,item})=>[pos.join(','),item]))
  world.set(changed.join(','),'stone')
  world.set(upper.join(','),'grass_block')
  const f=scenario({diamond_pickaxe:1,diamond_sword:1,torch:4,dirt:2})
  Object.assign(f.a.status,{time_of_day:1,dimension:'overworld',on_ground:true,pos:origin})
  f.a.here=()=>origin
  f.a.has=name=>Boolean(f.a.count(name))
  f.a.block=async pos=>({name:world.get(pos.join(',')) || 'air'})
  Object.assign(f.m,{unlocked:true,anchor:[2,71,3],shelter:{origin,placedBlocks:pieces}})
  if (injured) {
    Object.assign(f.m,{hutSkipped:true,ironRecovery:'pending'})
    Object.assign(f.a.status,{health:11,food:15})
    f.a.food=async()=>assert.fail('必须先拆开出口再找食物')
  }
  let delayed=true
  f.a.guardedDig=async (pos,collect)=>{
    assert.equal(collect,false)
    f.operations.push(pos)
    if (pos===upper && delayed) { delayed=false; return }
    world.delete(pos.join(','))
  }
  await assert.rejects(f.next(),{code:'dig_unconfirmed'})
  assert.ok(f.m.shelter)
  assert.equal(await f.next(),'天亮后打开临时掩体')
  assert.deepEqual(f.operations,[roof,upper,upper,lower])
  assert.equal(f.m.shelter,undefined)
  assert.equal(world.get(changed.join(',')),'stone')
})

test('夜间两个坡肩都缺墙脚时不铺半截围挡，短暂探索其他任务', async () => {
  let origin=[0,64,0]
  const f=scenario({dirt:12},{here:()=>origin,
    status:{dimension:'overworld',on_ground:true,health:20,food:20,time_of_day:14000,pos:origin}})
  f.a.find=async()=>[]
  f.a.block=async ([x,y,z])=>({name:y===63 && x===origin[0] && z===origin[2]?'stone':'air'})
  f.a.placeAt=async()=>assert.fail('四面墙的地基未核实，不放方块')
  for (const x of [0,8]) {
    origin=[x,64,0]
    f.a.status.pos=origin
    assert.equal(await f.next(),'夜间避难')
    assert.equal(f.m.shelter,undefined)
  }
  assert.equal(f.m.shelterRetry.failures,2)
  origin=[16,64,0]
  f.a.status.pos=origin
  assert.equal(await f.next(),'gather_wood')
  assert.deepEqual(f.operations,[['gather','wood']])
})

test('已核实正在开挖的浅矿道，即使有顶板缺口也撤除夜间围挡继续采矿', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,stone_axe:1,torch:8})
  const pos=[0,57,0], wall=[0,57,1]
  Object.assign(f.a.status,{time_of_day:14500,dimension:'overworld',on_ground:true,pos})
  f.a.here=()=>pos
  f.a.has=name=>f.a.count(name)>0
  f.m.openingWoodStocked=true
  f.m.surface=[0,63,0]
  f.m.minePassage={pos,until:Date.now()+60000}
  f.m.shelter={origin:pos,placedBlocks:[{pos:wall,item:'cobblestone'}]}
  f.a.block=async (where)=>({name:!f.operations.length && where.join(',')===wall.join(',')?'cobblestone':'air',block_light:5})
  f.a.call=async (name,body)=>{f.operations.push([name,body.pos]);return {}}
  assert.equal(await f.next(),'find_coal')
  assert.deepEqual(f.operations,[['dig',wall],['gather','coal']])
  assert.equal(f.m.shelter,undefined)
})

test('钻石阶段遗失盾牌后先就地合成并装备，再继续返程', async () => {
  const f = scenario({diamond_pickaxe:1,diamond_sword:1,iron_ingot:1,dark_oak_planks:10,bucket:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{unlocked:true,anchor:[80,64,0],workshopFoodReturn:true})
  f.a.has = item => item === 'shield' ? f.a.inventory.offhand?.name === 'shield' : Boolean(f.a.count(item))
  f.a.equip = async (item,slot) => {
    assert.equal(slot,'off-hand')
    f.a.inventory.offhand = {name:item}
  }
  assert.equal(await f.next(),'补做并装备盾牌')
  assert.deepEqual(f.operations,[['station','crafting_table'],['craft','shield']])
  assert.equal(f.a.inventory.offhand.name,'shield')
})

test('施工补盾缺木板时继续采木，不往返到旧工作台', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,iron_ingot:1,birch_planks:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{unlocked:true,anchor:[20,64,0],crafting_table:[20,64,2]})
  f.a.has=name=>f.a.count(name)>0
  f.a.gather=async (kind,options)=>{f.operations.push(['gather',kind,options]);return false}
  f.a.station=async()=>assert.fail('先备齐木板再去工作台')
  assert.equal(await f.next(),'补充盾牌用木板')
  assert.deepEqual(f.operations,[['gather','wood',{rearmingWood:true,minY:62}]])
})

test('盾牌缺木板且位于深矿时，先沿安全台阶回地表', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,iron_ingot:1})
  Object.assign(f.a.status,{dimension:'overworld',pos:[0,48,0],on_ground:true})
  Object.assign(f.m,{unlocked:true,surface:[0,72,0],anchor:[20,72,0]})
  f.a.here=()=>[0,48,0]
  f.a.has=name=>f.a.count(name)>0
  f.a.gather=async()=>assert.fail('地下先离开矿道再采木')
  f.a.stair=async y=>f.operations.push(['stair',y])
  assert.equal(await f.next(),'沿矿道返回补充盾牌用木材')
  assert.deepEqual(f.operations,[['stair',72]])
})

test('铁镐阶段有铁锭缺盾但木板不足，在安全地表先采木', async () => {
  const f = scenario({iron_pickaxe:1,iron_ingot:1,crafting_table:1,birch_planks:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  assert.equal(await f.next(),'先采木材制作失去的盾牌')
  assert.deepEqual(f.operations,[['gather','wood']])
})

test('模型可以在安全的可制作装备中选择，但第一把铁镐仍优先', async () => {
  const supplies={stone_pickaxe:1,stone_sword:1,stone_axe:1,iron_sword:1,iron_ingot:8,
    shield:1,water_bucket:1,torch:8,cooked_beef:8,crafting_table:1,oak_log:3}
  for (const hasIronPick of [false,true]) {
    const f=scenario({...supplies,...(hasIronPick ? {iron_pickaxe:1} : {})})
    Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
    Object.assign(f.m,{openingWoodStocked:true,openingCoalStocked:true})
    f.a.has=item=>Boolean(f.a.count(item))
    f.a.inventory.offhand={name:'shield'}
    f.a.block=async()=>({name:'air',block_light:9})
    let decisions=0
    const choose=async input=>{
      decisions++
      assert.equal(input.objective,'可制作装备与计分成就')
      assert(input.options.every(option=>option.cost<=8 && option.score===5))
      return input.options.findIndex(option=>option.item==='iron_boots')
    }
    const result=await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},undefined,choose)
    assert.equal(result,hasIronPick?'制作 iron_boots':'制作 iron_pickaxe')
    assert.equal(decisions,Number(hasIronPick))
  }
})

test('第一件钻甲显示六十分，官方已确认成就后不再计分', async () => {
  for (const alreadyEarned of [false,true]) {
    const f=scenario({stone_axe:1,diamond_pickaxe:1,iron_sword:1,shield:1,water_bucket:1,
      diamond:4,torch:8,coal:12,stick:2,crafting_table:1})
    Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
    Object.assign(f.m,{openingCoalStocked:true,openingWoodStocked:true})
    f.a.has=item=>Boolean(f.a.count(item))
    f.a.inventory.offhand={name:'shield'}
    f.a.block=async()=>({name:'air',block_light:9})
    f.a.call=async endpoint=>{
      assert.equal(endpoint,'advancements')
      return {advancements:alreadyEarned ? [{id:'minecraft:story/shiny_gear'}] : []}
    }
    const choose=async input=>{
      const boots=input.options.findIndex(option=>option.item==='diamond_boots')
      assert.equal(input.options[boots].score,alreadyEarned?0:60)
      assert.equal(input.options.find(option=>option.item==='diamond_sword').score,0)
      return boots
    }
    assert.equal(await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},undefined,choose),'制作 diamond_boots')
  }
})

test('补给齐全时可由模型选钻石路线，护甲不足时继续准备', async () => {
  for (const {water, armorCount, protectedEnough} of [
    {water:1,armorCount:1,protectedEnough:false},
    {water:1,armorCount:2,protectedEnough:true},
    {water:0,armorCount:2,protectedEnough:false},
    {water:0,armorCount:3,protectedEnough:true},
  ]) {
    const f=scenario({stone_axe:1,iron_pickaxe:1,iron_sword:1,shield:1,water_bucket:water,
      torch:water?8:3,coal:12,stick:2})
    Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
    Object.assign(f.m,{openingCoalStocked:true,openingWoodStocked:true})
    f.a.has=item=>Boolean(f.a.count(item))
    f.a.inventory.offhand={name:'shield'}
    f.a.inventory.armor={head:{name:'iron_helmet'},...(armorCount>=2 ? {legs:{name:'iron_leggings'}} : {}),
      ...(armorCount>=3 ? {chest:{name:'iron_chestplate'}} : {})}
    f.a.block=async()=>({name:'air',block_light:9})
    let decisions=0
    const choose=async input=>{
      decisions++
      assert.equal(input.objective,'下一阶段计分路线')
      assert.equal(input.options[1].score,15)
      assert.equal(input.options[1].followUpScore,60)
      assert.equal(input.options[1].waterBucket,Boolean(water))
      return 1
    }
    const stage=await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},undefined,choose)
    assert.equal(stage,protectedEnough?'find_diamond':'find_iron')
    assert.equal(f.m.prioritizeDiamond,protectedEnough?true:undefined)
    assert.equal(decisions,Number(protectedEnough))
    const expected = protectedEnough && !water ? [['craft','torch']] : [['gather',protectedEnough?'diamond':'iron']]
    assert.deepEqual(f.operations,expected)
    if (protectedEnough) {
      f.a.status.on_ground=false
      const resumed=await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},undefined,choose)
      assert.equal(resumed,'find_diamond')
      assert.equal(decisions,1)
    }
  }
})

test('带着做床的羊毛从远处返程阵亡时，保留掉落点', async () => {
  const f=scenario({white_wool:3},{has:()=>false,safety:async()=>true})
  const center=[144,80,427], ground=[12.4,80.2,415.8]
  Object.assign(f.m,{unlocked:true,anchor:center,needed:'bed',hut:{center,index:83}})
  f.a.here=()=>ground
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:ground})
  await f.next()
  assert.equal(f.m.wasArmed,true)
  f.a.inventory.items=[]
  Object.assign(f.a.status,{pos:center,last_death:{t:Date.now(),pos:ground,dimension:'overworld'}})
  await f.next()
  assert.deepEqual(f.m.recovery,ground)
  assert.equal(f.m.recoveryPriority,true)
})

test('补装中已有盾牌和铁镐时，阵亡后保留掉落点', async()=>{
  const f=scenario({iron_pickaxe:1,iron_sword:1},{safety:async()=>true})
  const pos=[75,72,52], spawn=[4,70,0]
  Object.assign(f.m,{unlocked:true,hutSkipped:true,ironRecovery:'pending'})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.inventory.offhand={name:'shield',count:1}
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos})
  await f.next()
  assert.equal(f.m.wasArmed,true)
  f.a.inventory.items=[]
  f.a.inventory.offhand=null
  Object.assign(f.a.status,{pos:spawn,last_death:{t:Date.now(),pos,dimension:'overworld'}})
  await f.next()
  assert.deepEqual(f.m.recovery,pos)
  assert.equal(f.m.recoveryPriority,true)
})

for (const previousDeaths of [1,7]) test(`空手回收阵亡后重新备木剑并保留原掉落点（之前 ${previousDeaths} 次）`, async () => {
  const f = scenario({oak_planks:8,stick:2},{has:()=>false})
  const now = Date.now()
  const original = [65,64,0]
  Object.assign(f.m,{recovery:original,recoveryDimension:'overworld',recoveryPriority:true,
    recoveryUntil:now+90000,recoveryDeaths:previousDeaths,wasArmed:false,
    recoveryPrepUntil:previousDeaths>1?now-1000:undefined})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,
    last_death:{t:now,pos:[27,64,0],dimension:'overworld'}})
  assert.equal(await f.next(),'连续回收受阻，先在安全处补一把木剑')
  assert.deepEqual(f.operations,[['station','crafting_table'],['craft','wooden_sword']])
  assert.deepEqual(f.m.recovery,original)
  assert.equal(f.m.recoveryDeaths,previousDeaths+1)
})

for (const stored of [true,false]) test(`钻套阵亡后补铁套和钻石镐再继续原路线（有库存=${stored}）`, async () => {
  const names={iron_pickaxe:1,iron_sword:1,stone_axe:1,coal:4,oak_planks:8,stick:2}
  const f=scenario(names)
  const slotItems={head:'iron_helmet',chest:'iron_chestplate',legs:'iron_leggings'}
  for (const [slot,name] of Object.entries(slotItems)) f.a.inventory.armor[slot]={name}
  f.a.inventory.offhand={name:'shield'}
  const death=Date.now()
  const pos=[0,64,0]
  Object.assign(f.m,{surface:pos,diamondArmorReached:true,wasArmed:true,openingWoodStocked:true,
    ironRecoveryPickVerified:true})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos,last_death:{t:death,pos,dimension:'overworld'}})
  const drop={id:42,item:'minecraft:diamondx1',dist:1,pos}
  const actions=[]
  let items=[drop]
  f.a.call=async (endpoint,body)=>{
    if (endpoint==='get_entities') return {entities:items}
    assert.equal(endpoint,'move_to')
    actions.push(body.entity_id)
    items=[]
    return {}
  }
  f.a.equip=async (item,slot)=>{f.a.inventory.armor[slot]={name:item}}
  assert.equal(await f.next(),'拾回掉落物')
  assert.deepEqual(actions,[42])
  assert.equal(f.m.ironRecovery,undefined)
  names.iron_boots=1
  assert.equal(await f.next(),'立即穿回 iron_boots')
  assert.equal(f.m.ironRecovery,undefined)
  f.a.takeStored=async (item,min)=>{
    assert.equal(item,'diamond')
    assert.equal(min,3)
    if (stored) names.diamond=3
    return stored
  }
  f.a.gatherNearby=async item=>{
    assert.equal(stored,false)
    assert.equal(item,'diamond')
    names.diamond=3
    return true
  }
  assert.equal(await f.next(),stored?'用已存钻石补做钻石镐':'find_diamond')
  assert.equal(f.m.ironRecovery,'pending')
  assert.equal(f.m.ironRecoveryPickVerified,undefined)
  assert.equal(await f.next(),'制作 diamond_pickaxe')
  assert(f.operations.some(([action,item])=>action==='craft' && item==='diamond_pickaxe'))
  delete names.diamond
  names.diamond_pickaxe=1
  assert.equal(await f.next(),'铁级装备和钻石镐已补齐，继续原任务')
  assert.equal(f.m.ironRecovery,'complete')
  assert.equal(f.m.ironRecoveryPickVerified,true)
  assert.equal(strategy(f.a,f.m).stage().name,'supply_base')
  assert.equal(f.a.count('diamond'),0)
})

test('尸点有怪时先拾干地遗物，脱战后继续拾取水中的钻石镐', async () => {
  const f = scenario({})
  const site = [0,64,0]
  Object.assign(f.m,{recovery:site,recoveryDimension:'overworld',recoveryPriority:true,
    recoveryUntil:Date.now()+90000})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,nearest_hostile:{dist:11}})
  const pick={id:1,item:'minecraft:diamond_pickaxex1',dist:2,pos:[2,63,0]}
  const boots={id:2,item:'minecraft:iron_bootsx1',dist:3,pos:[3,64,0]}
  let drops=[pick,boots]
  f.a.block=async ([,y])=>({name:y===63?'water':'air'})
  f.a.call=async (endpoint,body)=>{
    if (endpoint==='get_entities') return {entities:drops}
    assert.equal(endpoint,'move_to')
    f.operations.push(body.entity_id)
    drops=drops.filter(drop=>drop.id!==body.entity_id)
  }
  assert.equal(await f.next(),'拾回掉落物')
  assert.equal(await f.next(),'附近有怪，等安全后回收水中装备')
  assert.deepEqual(f.operations,[2])
  assert.deepEqual(f.m.recovery,site)
  delete f.a.status.nearest_hostile
  assert.equal(await f.next(),'拾回掉落物')
  assert.deepEqual(f.operations,[2,1])
})

test('已使用铁甲复战的 Bot 拾回核定套装后直接离开尸点', async () => {
  const f=scenario({iron_sword:1,diamond_pickaxe:1})
  Object.assign(f.m,{ironRecovery:'complete',ironRecoveryPickVerified:true,
    recovery:[2,63,1],recoveryDimension:'overworld',recoveryPriority:true,recoveryUntil:Date.now()+90000})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  f.a.inventory.armor={head:{name:'iron_helmet'},chest:{name:'iron_chestplate'},
    legs:{name:'iron_leggings'},feet:{name:'iron_boots'}}
  f.a.inventory.offhand={name:'shield'}
  assert.equal(await f.next(),'装备已拾回，恢复施工')
  assert.equal(f.m.recovery,undefined)
  assert.equal(f.m.ironRecovery,'complete')
})

test('捡到部分装备后再次阵亡，仍保留原掉落点并继续处理新地点', async () => {
  const f = scenario({})
  const now = Date.now()
  const original = [1,64,0]
  const second = [12,64,0]
  Object.assign(f.m,{wasArmed:true,recovery:original,recoveryDimension:'overworld',
    recoveryPriority:true,recoveryUntil:now+30000})
  Object.assign(f.a.status,{dimension:'overworld',last_death:{t:now,pos:second,dimension:'overworld'}})
  let dropped = [{id:42,item:'diamond_sword',pos:original,dist:1}]
  f.a.call = async (action, body) => {
    if (action==='get_entities') return {entities:dropped}
    assert.equal(action,'move_to')
    assert.equal(body.entity_id,42)
    dropped = []
  }
  assert.equal(await f.next(),'拾回掉落物')
  assert.deepEqual(f.m.recovery,original)
  assert.deepEqual(f.m.recoveryQueue,[{pos:second,dimension:'overworld',until:now+480000}])
  assert.equal(await f.next(),'继续回收其他死亡点的装备')
  assert.deepEqual(f.m.recovery,second)
  assert.equal(f.m.recoveryQueue,undefined)
})

test('到达死亡点后优先拾取带命名空间和数量后缀的裸钻石', async () => {
  const f=scenario({})
  const pos=[1,64,0]
  Object.assign(f.m,{recovery:pos,recoveryDimension:'overworld',recoveryPriority:true,
    recoveryUntil:Date.now()+30000})
  Object.assign(f.a.status,{dimension:'overworld'})
  const moves=[]
  f.a.call=async(name,body)=>{
    if (name==='get_entities') return {entities:[
      {id:41,item:'cobblestonex64',dist:.5,pos},
      {id:42,item:'diamond_swordx1',dist:1,pos},
      {id:43,item:'minecraft:diamondx3',dist:2,pos},
    ]}
    assert.equal(name,'move_to')
    moves.push(body.entity_id)
  }
  assert.equal(await f.next(),'拾回掉落物')
  assert.deepEqual(moves,[43])
})

test('回收地形落差较大时，在外围先拾取可见的近处装备', async () => {
  const f=scenario({})
  const site=[-65.5,101,-114.5], pos=[-57.5,101,-114.5]
  const gear={id:55,item:'minecraft:shieldx1',pos:[-64,101,-113.5],dist:6.6}
  Object.assign(f.m,{recovery:site,recoveryDimension:'overworld',recoveryPriority:true,
    recoveryUntil:Date.now()+30000})
  Object.assign(f.a.status,{dimension:'overworld',pos,on_ground:true})
  f.a.here=()=>pos.map(Math.floor)
  const moves=[]
  f.a.call=async (name,body)=>{
    if (name==='get_entities') {
      assert.equal(body.radius,8)
      return {entities:[gear,{id:56,item:'glassx7',pos:[-64,101,-114],dist:6.6}]}
    }
    assert.equal(name,'move_to')
    moves.push(body.entity_id)
  }
  assert.equal(await f.next(),'拾回掉落物')
  assert.deepEqual(moves,[55])
  assert.deepEqual(f.m.recovery,site)
})

test('小屋施工用的石剑石镐阵亡后也记下坐标回收', async () => {
  const f=scenario({stone_sword:1,stone_pickaxe:1},{has:()=>false,safety:async()=>true})
  const pos=[12,70,8]
  Object.assign(f.m,{unlocked:true,anchor:[8,70,8],hut:{center:[8,70,16],prepared:true}})
  Object.assign(f.a.status,{dimension:'overworld',pos})
  f.a.here=()=>f.a.status.pos
  await f.next()
  assert.equal(f.m.wasArmed,true)
  f.a.tool=()=>undefined
  Object.assign(f.a.status,{pos:[-20,64,0],last_death:{t:Date.now(),pos,dimension:'overworld'}})
  await f.next()
  assert.deepEqual(f.m.recovery,pos)
  assert.equal(f.m.recoveryPriority,true)
})

test('继续追踪散落到死亡点八格外的钻石', async () => {
  const f=scenario({})
  const pos=[0,64,0]
  Object.assign(f.m,{recovery:pos,recoveryDimension:'overworld',recoveryPriority:true,
    recoveryUntil:Date.now()+30000})
  Object.assign(f.a.status,{dimension:'overworld',pos})
  f.a.here=()=>f.a.status.pos
  const moves=[]
  f.a.call=async(name,body)=>{
    if (name==='get_entities') {
      assert.ok(body.radius>=20)
      return {entities:[
        {id:41,item:'cobblestonex64',dist:8,pos:[8,64,0]},
        {id:42,item:'diamondx10',dist:14,pos:[8,55,8]},
      ]}
    }
    assert.equal(name,'move_to')
    moves.push(body.entity_id)
    f.a.status.pos=[5,62,4]
  }
  assert.equal(await f.next(),'拾回掉落物')
  assert.equal(await f.next(),'拾回掉落物')
  assert.deepEqual(moves,[42,42])
})

test('失装且旧熔炉在远处时，保留熔炉状态并先补应急工具', async () => {
  const f=scenario({oak_planks:8,stick:2},{has:()=>false})
  Object.assign(f.m,{unlocked:true,rearm:true,anchor:[0,64,0],furnace:[1,64,0],furnaceLoaded:true})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[30,64,0]})
  f.a.here=()=>f.a.status.pos
  assert.equal(await f.next(),'制作失装后的应急工具')
  assert.deepEqual(f.operations,[['station','crafting_table'],['craft','wooden_pickaxe']])
  assert.deepEqual(f.m.furnace,[1,64,0])
  assert.equal(f.m.furnaceLoaded,true)
})

test('重整装备时只有木镐，先就地采石做石镐，再寻找盾牌用铁', async () => {
  const collect = scenario({wooden_pickaxe:1}, {has:()=>false})
  Object.assign(collect.m,{unlocked:true,rearm:true,anchor:[0,64,0]})
  Object.assign(collect.a.status,{dimension:'overworld',on_ground:true,in_water:true})
  collect.a.leaveWater=async()=>{
    collect.operations.push(['leaveWater'])
    collect.a.status.in_water=false
    return true
  }
  assert.equal(await collect.next(),'先上岸再整备装备')
  assert.equal(await collect.next(),'采集圆石升级应急木镐')
  assert.deepEqual(collect.operations,[['leaveWater'],['gather','stone']])

  const craft = scenario({wooden_pickaxe:1,stone_sword:1,cobblestone:3,stick:2}, {has:()=>false})
  Object.assign(craft.m,{unlocked:true,anchor:[40,64,0]})
  Object.assign(craft.a.status,{dimension:'overworld',on_ground:true})
  assert.equal(await craft.next(),'制作应急石镐')
  assert.deepEqual(craft.operations,[['station','crafting_table'],['craft','stone_pickaxe']])
})

test('重做木镐时在制作工作台后重新核对木板', async () => {
  const names = {birch_planks:4, stick:2}
  const f = scenario(names,{has:()=>false})
  Object.assign(f.m,{unlocked:true,rearm:true,anchor:[40,64,0]})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  f.a.station = async () => { names.birch_planks-=4; return [1,64,0] }
  f.a.ensurePlanks = async count => { names.birch_planks=Math.max(names.birch_planks,count); return true }
  f.a.craft = async item => {
    assert.equal(item,'wooden_pickaxe')
    assert.ok(names.birch_planks>=3)
  }
  assert.equal(await f.next(),'制作失装后的应急工具')
})

test('在下界阵亡后从主世界复活，先向传送门走', async () => {
  const f = scenario({})
  const portal=[0,64,18], drops=[0,64,-11]
  Object.assign(f.a.status,{dimension:'overworld',last_death:{t:Date.now(),pos:drops}})
  Object.assign(f.m,{wasArmed:true,lastActiveDimension:'the_nether',nether:{portal}})
  f.a.block=async ([x,y,z])=>({name:y<64?'stone':'air'})
  f.a.move=async target=>assert.fail('还在远处，应先分段前往传送门：'+target)
  f.a.call=async (action,input)=>{
    if (action==='get_entities') return {entities:[]}
    assert.equal(action,'move_to')
    assert.ok(input.pos[2]>0)
    f.a.here=()=>input.pos
    return {pos:input.pos}
  }
  assert.equal(await f.next(),'先穿过下界门回收装备')
  assert.equal(f.m.recoveryDimension,'the_nether')
  assert.deepEqual(f.m.recovery,drops)
})

test('下界着火时不让进食循环抢占紧急脱困动作', async () => {
  const f=scenario({cooked_porkchop:2})
  Object.assign(f.a.status,{dimension:'the_nether',on_fire:true,health:6,food:15})
  f.a.food=async()=>assert.fail('着火时应先移动到安全处')
  f.a.safety=async()=>assert.fail('下界脱困由跨维度路线处理')
  assert.equal(await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},async()=> '紧急脱困'),'紧急脱困')
})

test('下界装备升级不会把穿着的金靴换回钻石靴', async () => {
  const f=scenario({diamond_boots:1})
  f.a.status.dimension='the_nether'
  f.a.inventory.armor.feet={name:'golden_boots'}
  f.a.equip=async()=>assert.fail('下界必须保留金靴')
  assert.equal(await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},async()=> '继续探索'),'继续探索')
})

test('低洼熔炉缺燃料时先记住卡点，再开台阶去取木柴', async () => {
  const pocket=[-109,67,-12], furnace=[-111,67,-12]
  const f=scenario({diamond_pickaxe:1,diamond_sword:1})
  Object.assign(f.a.status,{dimension:'overworld',pos:pocket,on_ground:true})
  Object.assign(f.m,{unlocked:true,anchor:[-23,68,15],hut:{complete:true},furnace,
    furnaceFuelNeeded:4,furnaceLoaded:true})
  f.a.inventory.offhand={name:'shield'}
  f.a.has=name=>name==='shield' || f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.stair=async (y,options)=>{
    assert.equal(y,68)
    assert.deepEqual(options,{exploreIfBlocked:false})
    f.a.status.pos=[-110,68,-12]
    return true
  }
  assert.equal(await f.next(),'先补足燃料再回熔炉')
  assert.deepEqual(f.m.furnaceFuelStuck,pocket)
  assert.equal(await f.next(),'从低洼熔炉站位挖台阶上地面取燃料')
  assert.deepEqual(f.operations,[['gather','wood']])
  assert.deepEqual(f.m.furnace,furnace)
  assert.equal(f.m.furnaceLoaded,true)
})

test('检测到掉落坐标在下界岩浆里时退出回收并返回基地', async () => {
  const f=scenario({})
  Object.assign(f.a.status,{dimension:'the_nether',on_ground:true})
  Object.assign(f.m,{recovery:[2.2,50.7,1],recoveryDimension:'the_nether',recoveryPriority:true,
    recoveryUntil:Date.now()+30000,nether:{entry:[0,64,0]}})
  f.a.block=async pos=>{assert.deepEqual(pos,[2,50,1]);return {name:'lava'}}
  f.a.move=async()=>assert.fail('不能走进已核实的岩浆格')
  assert.equal(await f.next(),'岩浆中的装备无法安全回收，先返回基地')
  assert.equal(f.m.recovery,undefined)
  assert.equal(f.m.rearm,true)
  assert.equal(f.m.nether.returning,true)
})

test('已经记录岩浆接触位置时，复活后直接整备装备', async () => {
  const f=scenario({})
  const time=Date.now(), lava=[99,27,-39]
  Object.assign(f.a.status,{dimension:'overworld',last_death:{t:time,pos:[99.2,27,-38.2]}})
  Object.assign(f.m,{wasArmed:true,lastActiveDimension:'the_nether',
    nether:{lavaExposure:{pos:lava,at:time-1200}}})
  f.a.safety=async()=>true
  await f.next()
  assert.equal(f.m.recovery,undefined)
  assert.equal(f.m.recoveryPriority,false)
  assert.equal(f.m.rearm,true)
})

for (const restored of [false,true]) test(`钻套落岩浆后保留已记录的干地掉落点（重连=${restored}）`, async t => {
  const names={}
  const f=scenario(names)
  const time=Date.now(), lava=[99,27,-39]
  Object.assign(f.a.status,{dimension:'overworld',last_death:restored ? undefined : {t:time,pos:lava,dimension:'the_nether'}})
  Object.assign(f.m,{death:time,diamondArmorReached:true,nether:{lavaExposure:{pos:lava,at:time-1000}}})
  f.a.safety=async()=>true
  await f.next()
  assert.equal(f.m.ironRecovery,'pending')
  assert.equal(f.m.recovery,undefined)
  assert.equal(f.m.nether.dryLavaRecovery,undefined)
  names.diamond_pickaxe=1
  names.iron_sword=1
  Object.assign(f.a.inventory.armor,{head:{name:'iron_helmet'},chest:{name:'iron_chestplate'},
    legs:{name:'iron_leggings'},feet:{name:'golden_boots'}})
  f.a.inventory.offhand={name:'shield'}
  Object.assign(f.m,{ironRecovery:'complete',ironRecoveryPickVerified:true})
  f.a.status.dimension='the_nether'
  f.a.here=()=>[102,27,-38]
  f.a.call=async ()=>({entities:[{item:'diamond_pickaxe',pos:[105.5,27,-37.5]}]})
  f.a.block=async p=>({name:p[1]<27?'netherrack':'air'})
  await f.next()
  assert.deepEqual(f.m.recovery,[105,27,-38])
  assert.equal(f.m.recoveryDimension,'the_nether')
  assert.equal(f.m.nether.dryLavaRecovery.started,true)
})

test('下界的再阵亡优先回收新掉落，远古残骸入包立即撤回', async () => {
  const items={diamond_pickaxe:1,iron_sword:1}
  const f=scenario(items,{safety:async()=>true})
  f.a.inventory.armor={head:{name:'iron_helmet'},chest:{name:'iron_chestplate'},
    legs:{name:'iron_leggings'},feet:{name:'golden_boots'}}
  f.a.inventory.offhand={name:'shield'}
  const original=[-126,84,-30], latest=[-112,85,-27], death=Date.now()
  Object.assign(f.m,{death,recovery:original,recoveryDimension:'the_nether',
    recoveryUntil:death+120000,recoveryPriority:true,
    recoveryQueue:[{pos:latest,dimension:'the_nether',until:death+480000}],
    nether:{entry:[-2,75,-17],debris:true,objective:{kind:'visit'}}})
  f.a.status.dimension='the_nether'
  await f.next()
  assert.deepEqual(f.m.recovery,latest)
  assert.deepEqual(f.m.recoveryQueue.map(site=>site.pos),[original])
  items.ancient_debris=1
  assert.equal(await f.next(),'带回拾获的远古残骸')
  assert.equal(f.m.recovery,undefined)
  assert.equal(f.m.recoveryQueue,undefined)
  assert.equal(f.m.nether.objective,undefined)
  assert.equal(f.m.nether.returning,true)
})

for (const dimension of ['overworld','the_nether']) test(`下界回收失去装备时先补齐再前往（${dimension}）`, async () => {
  const f=scenario({})
  const pos=[-112,85,-27], death=Date.now()
  Object.assign(f.m,{death,recovery:pos,recoveryDimension:'the_nether',
    recoveryUntil:death+480000,recoveryPriority:true,ironRecovery:'complete',ironRecoveryPickVerified:true,
    nether:{entry:[-2,75,-17],debris:true}})
  f.a.status.dimension=dimension
  assert.equal(await f.next(),'先补齐下界回收装备')
  assert.equal(f.m.recovery,undefined)
  assert.equal(f.m.ironRecovery,'pending')
  assert.equal(f.m.ironRecoveryPickVerified,undefined)
  assert.equal(f.m.nether.returning,dimension==='the_nether')
  assert.deepEqual(f.m.nether.dryLavaRecovery,{pos,death,awaitingGear:true})
})

test('再次无装备阵亡后，补齐装备仍会回收先前保存的下界遗物', async () => {
  const f=scenario({diamond_pickaxe:1,iron_sword:1},{safety:async()=>true})
  const pos=[-112,85,-27], dropAt=Date.now()-30000
  Object.assign(f.m,{death:dropAt+20000,ironRecovery:'complete',ironRecoveryPickVerified:true,
    nether:{entry:[-2,75,-17],debris:true,dryLavaRecovery:{pos,death:dropAt,awaitingGear:true}}})
  f.a.inventory.armor={head:{name:'iron_helmet'},chest:{name:'iron_chestplate'},
    legs:{name:'iron_leggings'},feet:{name:'golden_boots'}}
  f.a.inventory.offhand={name:'shield'}
  f.a.status.dimension='the_nether'
  await f.next()
  assert.deepEqual(f.m.recovery,pos)
  assert.equal(f.m.nether.dryLavaRecovery.started,true)
})

test('随身空桶只在安全岸边装水并验证背包', async () => {
  const source = [1,63,0]
  let filled = false
  const a = {
    here: () => [0,64,0],
    status: {pos:[0.5,64,0.5],health:20},
    count: item => Number(filled && item === 'water_bucket'),
    find: async () => [{pos:source}],
    block: async ([x,y,z]) => x === 1 && y === 63 && z === 0 ? {name:'water',properties:{level:0}} :
      {name:y < 64 ? 'stone' : 'air'},
    move: async () => assert.fail('站位已经合适'),
    refresh: async () => {},
    call: async (action,body) => {
      if (action === 'get_block') return a.block(body.pos)
      assert.equal(action,'interact')
      assert.deepEqual(body,{item:'bucket',pos:source,stop_on:['hurt','death']})
      filled = true
    },
  }
  assert.equal(await fillBucket(a,()=>{},{radius:12,moveLimit:1}),true)
})

for (const variant of ['已知水源','重查水源','隔墙','水下','危险地板','悬空','下落水流','岩浆源','被怪接近','未收到水桶']) {
  test('浅流水原地收桶：'+variant, async () => {
    const source=[-43,-23,33], feet=[-41,-23,33]
    const fluid=variant==='岩浆源'?'lava':'water'
    const wet=(name,level)=>({name,properties:{level}})
    const cells=new Map([
      [source.join(','),wet(fluid,0)],
      ['-42,-23,33',wet('water',1)],
      [feet.join(','),wet('water',variant==='下落水流'?8:2)],
      ['-41,-24,33',{name:variant==='危险地板'?'magma_block':'tuff'}],
      ['-41,-22,33',variant==='水下'?wet('water',0):{name:'air'}],
      ['-42,-22,33',{name:variant==='隔墙'?'tuff':'air'}],
      ['-43,-22,33',{name:'air'}],
    ])
    let uses=0
    const a={here:()=>feet,status:{pos:[-40.3,-23,33.5],health:20,on_ground:variant!=='悬空',in_water:true,
      submerged:variant==='水下',nearest_hostile:{dist:variant==='被怪接近'?6:21}},
      find:async()=>[{pos:source}],block:async pos=>cells.get(pos.join(',')) ?? {name:'tuff'},
      count:name=>name==='water_bucket' && variant!=='未收到水桶'?uses:0,
      refresh:async()=>{},move:async()=>assert.fail('不应移动到水中收桶'),
      call:async (action,body)=>{
        assert.equal(action,'interact')
        assert.deepEqual(body,{item:'bucket',pos:source,stop_on:['hurt','death']})
        uses++
      },
    }
    const success=variant==='已知水源' || variant==='重查水源'
    assert.equal(await fillBucket(a,()=>{},{fluid,source:variant==='重查水源'?undefined:source}),success)
    assert.equal(uses,success || variant==='未收到水桶'?1:0)
  })
}

test('岩浆候选仍须用方块状态确认，跳过墙后和流动岩浆', async () => {
  const blocked=[2,64,0], falling=[0,65,-1], visible=[-1,63,0]
  const inv={lava_bucket:0}
  const attempts=[]
  const a={
    here:()=>[0,64,0],
    status:{pos:[.5,64,.5],health:20,on_ground:true},
    count:name=>inv[name] ?? 0,
    find:async()=>[blocked,falling,visible].map(pos=>({pos})),
    block:async pos=>{
      if ([blocked,falling,visible].some(point=>point.join(',')===pos.join(','))) {
        return {name:'lava',properties:{level:pos.join(',')===falling.join(',')?8:0}}
      }
      return {name:pos[1]<64 || pos[0]===1 && pos[2]===0 ? 'stone' : 'air'}
    },
    call:async (name,body)=>{
      assert.equal(name,'interact')
      attempts.push(body.pos)
      inv.lava_bucket++
    },
    refresh:async()=>{},
  }
  assert.equal(await fillBucket(a,()=>{},{fluid:'lava',moveLimit:0}),true)
  assert.deepEqual(attempts,[visible])
})

test('岸边站位无路时下一轮换站位取岩浆', async () => {
  const source = [3,63,0]
  const moves = []
  let stand = [0,64,0]
  let filled = false
  const a = {
    here: () => stand,
    status: {pos:[.5,64,.5],health:20,on_ground:true},
    count: item => Number(filled && item === 'lava_bucket'),
    find: async () => [{pos:source}],
    block: async ([x,y,z]) => {
      if (x === 3 && y === 63 && z === 0) return {name:'lava',properties:{level:0}}
      return {name:y < 64 || x === 1 && z === 0 && y <= 65 ? 'stone' : 'air'}
    },
    move: async next => {
      moves.push(next)
      if (moves.length === 1) throw Object.assign(new Error('无路'),{code:'path_not_found'})
      stand = next
      a.status.pos = [next[0]+.5,next[1],next[2]+.5]
    },
    refresh: async () => {},
    call: async (action,body) => {
      assert.equal(action,'interact')
      assert.deepEqual(body.pos,source)
      filled = true
    },
  }
  const options = {fluid:'lava',radius:12,moveLimit:1}
  assert.equal(await fillBucket(a,()=>{},options),false)
  assert.equal(await fillBucket(a,()=>{},options),true)
  assert.deepEqual(moves,[[2,64,0],[3,64,1]])
})

test('远处岸边可作为采浆方向，近距离才直接寻路', async () => {
  for (const source of [[25,63,0],[4,48,0]]) {
    const [sx,sy,sz] = source
    const a = {
      here: () => [0,64,0], status: {pos:[.5,64,.5],health:20,on_ground:true},
      count: () => 0, find: async () => [{pos:source}],
      block: async ([x,y,z]) => x===sx && y===sy && z===sz ? {name:'lava',properties:{level:0}} :
        {name:y<=sy?'stone':'air'},
      move: () => assert.fail('站位超出直接寻路范围'),
      call: () => assert.fail('离岩浆源太远不能交互'),
    }
    const shores = []
    assert.equal(await fillBucket(a,()=>{},{fluid:'lava',radius:48,moveRadius:20,moveRise:5,
      onApproach:stand=>shores.push(stand)}),false)
    assert.equal(shores.length,1)
    assert.equal(shores[0][1],sy+1)
    assert.equal(Math.hypot(shores[0][0]-sx,shores[0][2]-sz),1)
  }
})

test('落地水用官方接口放到预测落点，落地后收水，下界不尝试', async () => {
  const landing = [0,64,0]
  const state = {ready:true,alive:true,dimension:'overworld',pos:[.5,67,.5],velocity:[0,-13,0],busy:'move_to'}
  const requests = []
  let water = false
  const clutch = createWaterClutch(async (name,body) => {
    if (name === 'status') return state
    if (name === 'get_block') return body.pos[1] < 64 ? {name:'stone'} :
      water && body.pos[1] === 64 ? {name:'water',properties:{level:0}} : {name:'air'}
    requests.push([name,body])
    if (name === 'stop') { state.busy = null; return {released:true} }
    if (name === 'interact') {
      assert.deepEqual(body.pos,landing)
      water = body.item === 'water_bucket'
      return {gained:water ? {bucket:1} : {water_bucket:1}}
    }
    assert.fail(name)
  },()=>!water,()=>{})
  assert.equal(await clutch.check({...state,dimension:'the_nether'}),false)
  assert.equal(await clutch.check(state),true)
  assert.equal(water,true)
  Object.assign(state,{pos:[.5,64,.5],on_ground:true,in_water:true})
  assert.equal(await clutch.check(state),true)
  assert.equal(water,false)
  assert.deepEqual(requests.map(([name,body])=>[name,body.item]),
    [['stop',undefined],['interact','water_bucket'],['interact','bucket']])
})

test('主世界着火时用水桶原地灭火，确认熄灭后才收水', async () => {
  const state={ready:true,alive:true,dimension:'overworld',pos:[.5,64,.5],on_ground:true,on_fire:true}
  const items=[]
  let water=false
  const clutch=createWaterClutch(async (name,body)=>{
    if (name==='get_block') return body.pos[1]<64 ? {name:'stone'} :
      water ? {name:'water',properties:{level:0}} : {name:'air'}
    assert.equal(name,'interact')
    assert.deepEqual(body.pos,[0,64,0])
    items.push(body.item)
    water=body.item==='water_bucket'
    return {gained:water ? {bucket:1} : {water_bucket:1}}
  },()=>!water,()=>{})
  assert.equal(await clutch.check({...state,dimension:'the_nether'}),false)
  assert.equal(await clutch.check(state),true)
  assert.equal(await clutch.check(state),false)
  assert.deepEqual(items,['water_bucket'])
  state.on_fire=false
  assert.equal(await clutch.check(state),true)
  assert.deepEqual(items,['water_bucket','bucket'])
})

test('补给返程不接受把角色带回旧位置的部分路线', async () => {
  let pos = [12,64,0]
  const m = {anchor:[0,64,0],workshopFoodTrail:{version:2,points:[[7,64,0]],cursor:0,blocked:{},best:{0:3}}}
  const a = {
    here: () => pos,
    block: async cell => ({name:cell[1]<64 ? 'stone' : 'air'}),
    call: async () => {pos = [10,64,0]; return {partial:true}},
    refresh: async () => {},
  }
  assert.equal(await retraceWorkshopTrip(a,m,()=>{},()=>{},''),false)
  assert.ok(m.workshopFoodTrail.blocked[0] > Date.now())
})

test('下界口粮返程允许先走向已踩过的远侧绕路点', async () => {
  let pos=[12,64,0]
  const point=[16,64,0]
  const m={anchor:[0,64,0],workshopFoodTrail:{version:2,points:[point],cursor:0,blocked:{}}}
  const actor={
    here:()=>pos, refresh:async()=>{},
    block:async ([,y])=>({name:y<64?'stone':'air'}),
    call:async (name,body)=>{
      assert.equal(name,'move_to')
      assert.deepEqual(body.pos,point)
      pos=point
      return {pos}
    },
  }
  assert.equal(await retraceWorkshopTrip(actor,m,()=>{},()=>{},'',{allowDetours:true}),true)
})

test('下界口粮返程可验证并跳过首尾相邻的旧矿道绕路', async () => {
  let pos=[20,70,0]
  const shortcut=[12,70,0]
  const points=[[0,70,0],shortcut,...Array.from({length:18},(_,i)=>[20,47+i,0]),pos]
  const route={version:2,points,cursor:points.length-2,blocked:{}}
  const m={anchor:[0,70,0],workshopFoodTrail:route}
  const actor={
    here:()=>pos, refresh:async()=>{},
    block:async ([,y])=>({name:y===69?'stone':'air'}),
    call:async (name,body)=>{
      assert.equal(name,'move_to')
      assert.deepEqual(body.pos,shortcut)
      assert.equal(body.allow_partial,false)
      pos=shortcut
      return {pos}
    },
  }
  assert.equal(await retraceWorkshopTrip(actor,m,()=>{},()=>{},'',{allowDetours:true}),true)
  assert.equal(route.cursor,0)
})

test('返下界门时已保存的地下路点不再拉回刚退出的矿道', async () => {
  let pos=[20,70,0]
  const portalSide=[10,68,0]
  const route={version:2,points:[[0,70,0],portalSide,[20,45,0],[20,58,1],pos],cursor:2,blocked:{}}
  const m={anchor:[0,70,0],workshopFoodTrail:route}
  const actor={
    here:()=>pos, refresh:async()=>{},
    block:async ([,y])=>({name:y===67?'stone':'air'}),
    call:async (name,body)=>{
      assert.equal(name,'move_to')
      assert.deepEqual(body.pos,portalSide)
      pos=portalSide
      return {pos}
    },
  }
  assert.equal(await retraceWorkshopTrip(actor,m,()=>{},()=>{},'',{allowDetours:true,minimumY:60}),true)
  assert.equal(route.cursor,0)
})

test('返程绕行失败可挖开一格天然障碍，拒绝打开会进水的通道', async () => {
  const target = [1,64,0]
  let current = [0,64,0], sealed = true, wet = true
  const dig = []
  const a = {
    status: {on_ground:true}, here: () => current, tool: () => 'diamond_pickaxe',
    block: async ([x,y,z]) => {
      if (x === 2 && y === 64 && z === 0 && wet) return {name:'water'}
      if (y < 64 || x === 1 && z === 0 && y === 64 && sealed) return {name:'stone',diggable:true}
      return {name:'air'}
    },
    call: async (action,{pos,stop_on}) => {
      assert.equal(action,'dig')
      assert.deepEqual(stop_on,['hurt','death'])
      dig.push(pos)
      sealed = false
      return {}
    },
    move: async pos => {current = pos}, refresh: async () => {},
  }
  assert.equal(await cutReturnPassage(a,[10,64,0],()=>{}),false)
  assert.deepEqual(dig,[])
  wet = false
  assert.equal(await cutReturnPassage(a,[10,64,0],()=>{}),true)
  assert.deepEqual(dig,[target])
  assert.deepEqual(current,target)
})

test('挖通道前模拟拆除方块后的视线，保留隔开附近弓手的最后一层墙', async () => {
  for (const secondWall of [false,true]) {
    let current=[0,64,0]
    const dig=[]
    const a={
      status:{on_ground:true,pos:[0.5,64,0.5],nearest_hostile:{dist:4}},
      here:()=>current,tool:()=> 'diamond_pickaxe',
      block:async ([x,y,z])=>({
        name:y<64 || z===0 && y<=65 &&
          (x===1 && !dig.some(cell=>cell[1]===y) || x===2 && secondWall) ? 'stone' : 'air',
        diggable:true,
      }),
      call:async (name,{pos})=>{
        if (name==='get_entities') return {entities:[{name:'skeleton',pos:[4.5,64,0.5]}]}
        assert.equal(name,'dig')
        dig.push(pos)
        return {}
      },
      move:async pos=>{current=pos},refresh:async()=>{},
    }
    assert.equal(await cutReturnPassage(a,[10,64,0],()=>{}),secondWall)
    assert.deepEqual(dig,secondWall?[[1,65,0],[1,64,0]]:[])
  }
})

test('返程遇到两格高台时用官方放置搭一级，再核对实际上升', async () => {
  let current = [0,69,0], ceiling = true
  const placed = []
  const a = {
    status: {on_ground:true}, here: () => current, count: item => Number(item === 'cobblestone'),
    block: async ([x,y,z]) => ({name:y<69 || x===2 && z===0 && y<=70 || ceiling && x===0 && z===0 && y===71 ? 'stone' : 'air'}),
    placeAt: async (item,pos) => {placed.push([item,pos])},
    move: async pos => {current=pos}, refresh: async () => {},
  }
  const m = {anchor:[20,69,0],workshopFoodTrail:{points:[[2,71,0]],cursor:0}}
  assert.equal(await climbWorkshopLedge(a,m,()=>{}),false)
  assert.deepEqual(placed,[])
  ceiling = false
  assert.equal(await climbWorkshopLedge(a,m,()=>{}),true)
  assert.deepEqual(placed,[['cobblestone',[1,69,0]]])
  assert.deepEqual(current,[1,70,0])
})

test('浅层返程只沿下有实心支撑的沉积砂砾开横向通道', async () => {
  for (const support of ['stone','air']) {
    let current=[0,61,0]
    const blocks=new Map([['1,59,0',support],['1,60,0','gravel'],['1,61,0','sandstone'],
      ['1,62,0','sandstone'],['1,63,0','sandstone'],['1,64,0','sand']])
    const digs=[]
    const a={
      status:{on_ground:true,pos:[.5,61,.5]},here:()=>current,tool:()=> 'diamond_pickaxe',
      block:async pos=>({name:blocks.get(pos.join(',')) || 'air',diggable:true}),
      call:async (name,body)=>{
        assert.equal(name,'dig')
        digs.push(body.pos)
        blocks.set(body.pos.join(','),'air')
        return {}
      },
      move:async pos=>{current=pos},refresh:async()=>{},
    }
    assert.equal(await cutReturnPassage(a,[20,61,0],()=>{},undefined,{allowSupportedGravel:true}),support==='stone')
    assert.deepEqual(digs,support==='stone'?[[1,62,0],[1,61,0]]:[])
    assert.equal(blocks.get('1,63,0'),'sandstone')
  }
})

test('浅层返程直路被沙顶封住时，沿稳固地面绕开', async () => {
  let current=[0,61,0]
  const terrain=new Map([['1,60,0','stone'],['1,61,0','sandstone'],['1,62,0','sandstone'],['1,63,0','sand'],
    ['0,60,1','stone'],['0,61,1','sandstone'],['0,62,1','sandstone'],['0,63,1','sandstone'],['0,64,1','sand'],
    ['1,61,1','gravel'],['-1,60,0','stone'],['-1,61,0','sandstone']])
  const digs=[]
  const a={status:{on_ground:true,pos:[.5,61,.5]},here:()=>current,tool:()=> 'diamond_pickaxe',
    block:async pos=>({name:terrain.get(pos.join(',')) || 'air',diggable:true}),
    call:async (name,body)=>{
      assert.equal(name,'dig')
      digs.push(body.pos)
      terrain.set(body.pos.join(','),'air')
      return {}
    },move:async pos=>{current=pos},refresh:async()=>{},
  }
  assert.equal(await cutReturnPassage(a,[20,63,0],()=>{},undefined,
    {allowSupportedGravel:true,visited:[[-1,61,0]]}),true)
  assert.deepEqual(current,[0,61,1])
  assert.deepEqual(digs,[[0,62,1],[0,61,1]])
})

test('浅层返程优先走可安全上升的方向', async () => {
  let current=[0,63,0]
  const terrain=new Map([['1,62,0','stone'],['1,63,0','stone'],['1,64,0','stone'],
    ['1,65,0','sand'],['0,63,1','stone'],['0,64,1','stone']])
  const digs=[]
  const a={status:{on_ground:true,pos:[.5,63,.5]},here:()=>current,tool:()=> 'diamond_pickaxe',
    block:async pos=>({name:terrain.get(pos.join(',')) || 'air',diggable:true}),
    call:async (name,body)=>{
      assert.equal(name,'dig')
      digs.push(body.pos)
      terrain.delete(body.pos.join(','))
      return {}
    },
    move:async pos=>{current=pos},refresh:async()=>{},
  }
  assert.equal(await cutReturnPassage(a,[20,63,0],()=>{},undefined,{allowSupportedGravel:true}),true)
  assert.deepEqual(current,[0,64,1])
  assert.deepEqual(digs,[[0,64,1]])
})

for (const behindRock of [false,true]) test(`低顶矿道可掘开上行净空（隔墙骷髅 ${behindRock}）`, async () => {
  let current = [0,61,0]
  const roof = new Set(['0,63,0','1,63,0'])
  const m = {returnTrail:{points:[],cursor:0}}
  const a = {
    status:{on_ground:true,pos:current,...(behindRock?{nearest_hostile:{dist:6.8}}:{})},
    here:()=>current, count:item=>Number(item==='cobblestone'),
    tool:()=> 'diamond_pickaxe',
    block:async ([x,y,z])=>({name:x===2 && y===63 && z===0 ? 'sand' : y<61 || y===61 && (x<0 || z!==0) ||
      x===2 && y===62 && z===0 ||
      roof.has([x,y,z].join(',')) ? 'stone' : 'air',diggable:true}),
    call:async (name,body) => {
      if (behindRock && name==='get_entities') return {entities:[{name:'skeleton',dist:6.8}]}
      assert.equal(name,'dig')
      roof.delete(body.pos.join(','))
      return {}
    },
    placeAt:async (name,pos)=>assert.deepEqual([name,pos],['cobblestone',[1,61,0]]),
    move:async pos=>{current=pos},refresh:async()=>{},
    stair:async()=>assert.fail('应先打通已识别的低顶台阶'),
  }
  if (behindRock) a.nearThreat=async()=>false
  assert.equal(await followRecordedExit(a,m,[20,63,0],()=>{},()=>{},''),true)
  assert.deepEqual(current,[1,62,0])
  assert.equal(roof.size,0)
})

test('干燥矿道的顶侧有水时，退回最近安全脚位开旁路上升', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-roof-water-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const journal=path.join(dir,'timeline.jsonl')
  const stuck=[6,46,-32], lower=[5,43,-34], bypass=[6,44,-34], water=[6,48,-31]
  const trail=[lower,[5,44,-33],[5,45,-32],stuck]
  fs.writeFileSync(journal,trail.map(pos=>JSON.stringify({kind:'status',dimension:'overworld',pos})).join('\n'))
  const blocks=new Map([['6,48,-31','water'],['6,46,-32','air'],['6,47,-32','air'],
    ['5,42,-34','stone'],['5,43,-34','air'],['5,44,-34','air'],['5,45,-34','air'],
    ['6,43,-34','stone'],['6,44,-34','stone'],['6,45,-34','stone']])
  let current=stuck
  const operations=[]
  const a={
    status:{on_ground:true},here:()=>current,count:()=>0,tool:()=> 'diamond_pickaxe',
    block:async pos=>{
      const name=blocks.get(pos.join(',')) ?? 'bedrock'
      return {name,diggable:name==='stone'}
    },
    call:async (action,body)=>{
      operations.push([action,body.pos])
      assert.notDeepEqual(body.pos,water)
      if (action==='move_to') current=body.pos
      else if (action==='dig') blocks.set(body.pos.join(','),'air')
      else assert.fail(action)
      return {}
    },
    move:async pos=>{operations.push(['move',pos]);current=pos},
    refresh:async()=>{},stair:async()=>false,
    explore:async()=>assert.fail('有最近已验证的干台阶'),
  }
  const m={returnTrail:{points:[],cursor:0}}
  const follow=()=>followRecordedExit(a,m,[25,71,-63],()=>{},()=>{},journal)
  assert.equal(await follow(),true)
  assert.deepEqual(current,lower)
  assert.equal(await follow(),true)
  assert.deepEqual(current,bypass)
  assert.deepEqual(operations,[['move_to',lower],['dig',[6,45,-34]],['dig',bypass],['move',bypass]])
})

test('超过记录地表却仍被罩住时继续上挖，跳过较低的旧路点', async () => {
  let current=[0,64,0]
  const m={returnTrail:{points:[[3,63,0]],cursor:1}}
  const a={status:{on_ground:true},here:()=>current,count:()=>0,
    block:async ([x,y])=>({name:y===62 || x===0 && (y===63 || y===66) ? 'stone' : 'air'}),
    move:async ()=>assert.fail('不应降低返程高度'),refresh:async()=>{},
    stair:async level=>{assert.equal(level,65);current=[1,65,0];return true},
  }
  assert.equal(await followRecordedExit(a,m,[20,63,0],()=>{},()=>{},''),true)
  assert.deepEqual(current,[1,65,0])
})

test('从圆石阶梯爬出露天后，走到相邻天然地面再结束返程', async () => {
  const start=[199,113,-362], landing=[198,111,-362]
  let current=start
  const m={returnTrail:{points:[],cursor:0}}
  const commands=[]
  const a={status:{on_ground:true},here:()=>current,
    block:async ([x,y,z])=>({name:x===199&&z===-362&&y===112?'cobblestone':
      x===198&&z===-362&&y<=110?'stone':'air'}),
    move:async pos=>{commands.push(pos);current=pos},
    refresh:async()=>{},
    stair:async()=>assert.fail('露天时不要继续往上搭'),
  }
  assert.equal(await followRecordedExit(a,m,[197,82,-292],()=>{},()=>{},''),true)
  assert.deepEqual(commands,[landing])
  assert.deepEqual(m.surface,landing)
  assert.equal(m.reachedBuildSurface,true)
})

test('回地表找木材时绕开贴着水的顶板，并识别比原入口低的干地出口', async () => {
  let current=[0,60,0]
  const removed=new Set()
  const m={returnTrail:{points:[],cursor:0}}
  const a={status:{on_ground:true},here:()=>current,count:()=>0,tool:()=> 'iron_pickaxe',
    block:async ([x,y,z])=>{
      const key=[x,y,z].join(',')
      if (removed.has(key) || y>62 || x===0 && z===0 && (y===60 || y===61)) return {name:'air'}
      if (x===1 && z===0 && y===62) return {name:'water'}
      if (x===-1 && z===0 && (y===60 || y===61)) return {name:'dirt',diggable:true}
      return {name:y===62?'grass_block':'bedrock'}
    },
    call:async (name,{pos})=>{assert.equal(name,'dig');removed.add(pos.join(','));return {}},
    move:async pos=>{current=pos},refresh:async()=>{},stair:async()=>false,
  }
  const follow=()=>followRecordedExit(a,m,[0,82,-40],()=>{},()=>{},'',undefined,{allowLocalSurface:true})
  assert.equal(await follow(),true)
  assert.deepEqual(current,[-1,60,0])
  assert.deepEqual([...removed],['-1,61,0','-1,60,0'])
  current=[-1,63,0]
  assert.equal(await follow(),true)
  assert.deepEqual(m.surface,[-1,63,0])
  assert.equal(m.reachedBuildSurface,true)
})

test('浅层绕行碰到完整落沙顶时回已经走通的下一层', async () => {
  const origin=[0,63,0], lower=[0,62,-2]
  let current=origin
  const m={returnTrail:{points:[],cursor:0,shallowVisited:[lower,[0,63,-1]]}}
  const a={status:{on_ground:true,pos:[.5,63,.5]},here:()=>current,count:()=>0,tool:()=> 'diamond_pickaxe',
    block:async ([x,y,z])=>({name:x===0 && z===-2 ? y===61 ? 'stone' : 'air' : 'sand',diggable:true}),
    call:async ()=>assert.fail('不应破坏落沙顶'),move:async pos=>{current=pos},refresh:async()=>{},
    stair:async()=>false,
  }
  assert.equal(await followRecordedExit(a,m,[20,63,0],()=>{},()=>{},''),true)
  assert.deepEqual(current,lower)
  assert.deepEqual(m.returnTrail.shallowVisited.at(-1),origin)
})

test('水边脚踩岸但坐标落在水格时，短步移到有支撑的岸上', async () => {
  const a={
    status:{on_ground:true,pos:[55.03,63,31.59]}, here:()=>a.status.pos.map(Math.floor),
    block:async ([x,y,z])=>({name:y===62&&x===54&&z===31 ? 'grass_block' : y===62 ? 'water' : 'air'}),
    call:async(action,body)=>{
      assert.equal(action,'control')
      assert.equal(body.jump,false)
      assert.ok(body.yaw>0)
      a.status={on_ground:true,pos:[54.54,63,31.5]}
      return {pos:a.status.pos}
    },refresh:async()=>{},
  }
  assert.equal(await leaveWorkshopEdge(a,[-23,68,15],()=>{}),true)
  assert.deepEqual(a.here(),[54,63,31])
})

test('工坊矿道返程核对实际高度，部分爬升后不退回低处旧路点', async () => {
  const lower=[0,20,0], middle=[1,22,0], upper=[2,24,0]
  let pos=lower
  const m={returnTrail:{points:[upper,middle,lower,[1,19,1]],cursor:3}}
  const a={here:()=>pos,status:{},refresh:async()=>{},
    block:async point=>({name:point[1]===23 ? 'stone' : 'air'}),
    call:async(action,body)=>{
      assert.equal(action,'move_to')
      assert.deepEqual(body.pos,upper)
      assert.equal(body.allow_partial,true)
      assert.ok(body.timeout<=3200)
      pos=middle
      throw Object.assign(Error('partial route took a step'),{code:'path_timeout'})
    },stair:async()=>assert.fail('实际上已经爬升')}
  assert.equal(await followRecordedExit(a,m,[0,68,0],()=>{},()=>{},'',undefined,{shortClimb:true}),true)
  assert.deepEqual(pos,middle)
  assert.equal(m.returnTrail.cursor,1)
})

test('深矿道返程反复受阻时可短暂下到已验证的旧脚位', async () => {
  const origin=[0,20,0], lower=[1,19,1], unsafe=[0,19,1]
  let pos=origin
  const m={returnTrail:{points:[origin,unsafe,lower],cursor:1,returnStall:{origin,count:1}}}
  const a={here:()=>pos,status:{on_ground:true},refresh:async()=>{},
    block:async ([x,y,z])=>({name:y===18 && z===1 ? x===0 ? 'lava' : 'stone' : 'air'}),
    call:async(action,body)=>{
      assert.equal(action,'move_to')
      assert.deepEqual(body.pos,lower)
      assert.equal(body.allow_partial,false)
      assert.deepEqual(body.stop_on,['hurt','death'])
      pos=lower
      return {}
    },stair:async()=>assert.fail('应先尝试安全的旧脚位')}
  assert.equal(await followRecordedExit(a,m,[0,68,0],()=>{},()=>{},'',undefined,
    {shortClimb:true,exploreIfBlocked:false}),true)
  assert.deepEqual(pos,lower)
  assert.equal(m.returnTrail.cursor,1)
  assert.deepEqual(m.returnTrail.lowerRejoins,[origin,lower])
})

test('基地缺工作台时只用四块木板合成一个，并放在设计位置', async () => {
  const anchor=[0,64,0]
  const m={anchor,unlocked:true,needed:'crafting_table'}
  const table=DEPOT.find(piece=>piece.names.includes('crafting_table'))
  const goal=table.offset.map((value,index)=>value+anchor[index])
  const blocks=new Map(DEPOT.filter(piece=>piece!==table).map(piece=>[
    piece.offset.map((value,index)=>value+anchor[index]).join(','),
    {name:piece.names[0],properties:piece.properties},
  ]))
  let tables=0, planks=4
  const a={here:()=>anchor,inventory:{items:[],empty_slots:10},
    count:name=>name==='crafting_table'?tables:0,
    ensurePlanks:async quantity=>planks>=quantity,
    station:async()=>assert.fail('工作台配方只使用随身合成格'),
    craft:async name=>{assert.equal(name,'crafting_table');assert.equal(planks,4);planks-=4;tables++},
    block:async pos=>blocks.get(pos.join(',')) ?? {name:pos[1]<64?'stone':'air'},
    placeAt:async (item,pos)=>{
      assert.equal(item,'crafting_table')
      assert.deepEqual(pos,goal)
      assert.equal(tables,1)
      tables--
      blocks.set(pos.join(','),{name:item,properties:table.properties})
    },
  }
  await baseStep(a,m,()=>{},()=>{},()=>{})
  assert.equal(planks,0)
  assert.equal(m.needed,undefined)
  assert.equal(blocks.get(goal.join(',')).name,'crafting_table')
})

test('补给站临时搭台用掉四块木板后，补足木料再合成木半砖和储物桶', async () => {
  const anchor=[0,64,0], m={anchor,unlocked:true,needed:'barrel'}
  const bag={oak_planks:4,oak_log:3}
  const storage=DEPOT.find(piece=>piece.id==='storage')
  const goal=storage.offset.map((value,index)=>value+anchor[index])
  const blocks=new Map(DEPOT.filter(piece=>piece!==storage).map(piece=>[
    piece.offset.map((value,index)=>value+anchor[index]).join(','),{name:piece.names[0],properties:piece.properties}
  ]))
  let tablesMade=0
  function spend(name,quantity) {
    assert.ok(bag[name]>=quantity,'缺少 '+name+' 时不应发送合成请求')
    bag[name]-=quantity
  }
  const a={here:()=>anchor,inventory:{items:[],empty_slots:10},count:name=>bag[name] || 0,
    sum:matches=>Object.entries(bag).reduce((sum,[name,n])=>sum+(matches(name)?n:0),0),
    block:async pos=>blocks.get(pos.join(',')) ?? {name:pos[1]<64?'stone':'air'},
    station:async name=>{
      assert.equal(name,'crafting_table')
      if (!tablesMade) { spend('oak_planks',4); tablesMade++ }
      return [0,64,1]
    },
    ensurePlanks:async quantity=>{
      while (bag.oak_planks<quantity) { spend('oak_log',1); bag.oak_planks+=4 }
      return true
    },
    craft:async name=>{
      if (name==='oak_planks') { spend('oak_log',1); bag.oak_planks+=4 }
      else if (name==='oak_slab') { spend('oak_planks',3); bag.oak_slab=6 }
      else { assert.equal(name,'barrel'); spend('oak_planks',6); spend('oak_slab',2); bag.barrel=1 }
    },
    placeAt:async (name,pos)=>{
      assert.equal(name,'barrel')
      assert.deepEqual(pos,goal)
      spend(name,1)
      blocks.set(pos.join(','),{name,properties:storage.properties})
    },
  }
  for (let step=0;step<4 && m.needed;step++) await baseStep(a,m,()=>{},()=>{})
  assert.equal(tablesMade,1)
  assert.equal(m.needed,undefined)
  assert.equal(blocks.get(goal.join(','))?.name,'barrel')
})

test('补给站储物桶施工格被旧工作台占用时回收工作台再安装储物桶', async () => {
  const anchor=[0,64,0], m={anchor,unlocked:true}
  const storage=DEPOT.find(piece=>piece.id==='storage')
  const goal=storage.offset.map((value,index)=>value+anchor[index])
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((value,index)=>value+anchor[index]).join(','),
    {name:piece===storage?'crafting_table':piece.names[0],properties:piece.properties}]))
  const a={here:()=>anchor,inventory:{items:[],empty_slots:10},count:name=>Number(name==='barrel'),
    block:async pos=>blocks.get(pos.join(',')) ?? {name:pos[1]<64?'stone':'air'},
    call:async (name,body)=>{
      assert.equal(name,'dig')
      assert.deepEqual(body,{pos:goal,collect:true,stop_on:['hurt','death']})
      blocks.delete(goal.join(','))
    },
    placeAt:async (item,pos)=>blocks.set(pos.join(','),{name:item,properties:storage.properties}),
  }
  const step=()=>baseStep(a,m,()=>{},()=>{},()=>{})
  assert.equal(await step(),'回收占据补给站施工格的工作台')
  await step()
  assert.equal(blocks.get(goal.join(',')).name,'barrel')
})

test('补给站就绪后跳过自动熔炉并进入小屋施工，清掉旧漏斗待办和场地植被', async () => {
  const anchor=[0,64,0]
  const m={anchor,unlocked:true,needed:'hopper',hutSearch:110}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((v,i)=>v+anchor[i]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  const cleared=[]
  const a={here:()=>anchor,inventory:{items:[],empty_slots:10},count:()=>0,
    block:async([x,y,z])=>blocks.get([x,y,z].join(',')) ?? {name:y<64 ? 'stone' :
      (x%5+5)%5===1 && (z%5+5)%5===1 && y===64 ? 'wildflowers' :
      (x%5+5)%5===2 && (z%5+5)%5===2 && y===66 ? 'birch_leaves' : 'air'},
    call:async(action,{pos})=>{
      assert.equal(action,'dig')
      cleared.push((await a.block(pos)).name)
      blocks.set(pos.join(','),{name:'air'})
    },
  }
  const place = () => baseStep(a,m,()=>{},()=>{},()=>{})
  assert.equal(await place(),'清理小屋施工范围内的植被')
  assert.equal(await place(),'清理小屋施工范围内的植被')
  assert.deepEqual(cleared,['wildflowers','birch_leaves'])
  assert.equal(m.needed,undefined)
  assert.equal(m.hut.index,0)
  assert.equal(m.hutSearch,undefined)
  m.hut.complete=true
  assert.equal(await baseStep(a,m,()=>{},()=>{},()=> '进入附魔与下界流程'),'进入附魔与下界流程')
})

test('基地候选已有落叶时仍可使用，并换用同一候选的可达入口', async () => {
  const m={unlocked:true,siteSearch:{origin:[0,64,0],index:0,visited:[]}}
  let at=[7,64,0]
  const approaches=[]
  const a={here:()=>at,refresh:async()=>{},recoverValuableDrops:async()=>true,
    block:async ([x,y,z])=>({name:y===63?'grass_block':x===-2 && y===64 && z===-1?'leaf_litter':'air'}),
    move:async stand=>{
      approaches.push(stand)
      if (approaches.length===1) throw Object.assign(Error('入口走不到'),{code:'path_not_found'})
      at=stand
    },
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{}),'追回基地附近掉落的备用钻石')
  assert.deepEqual(approaches,[[2,64,-2],[0,64,2]])
  assert.deepEqual(m.anchor,[0,64,0])
})

for (const scenario of ['supported','gap','lava','hurt']) test('基地选址从云杉树冠下到工地 '+scenario, async () => {
  const under = new Map()
  const key = pos => pos.join(',')
  const set = (pos,name) => under.set(key(pos),name)
  // The only valid site is two blocks off the normal four-block search grid.
  const site=[12,71,-5], logX=10, logZ=-5
  for (const [dx,dz] of [[0,0],[-2,-1],[-2,1],[0,2]]) set([site[0]+dx,70,site[2]+dz],'grass_block')
  set([logX,70,logZ],'podzol')
  for (let y=71; y<=79; y++) set([logX,y,logZ],'spruce_log')
  for (const y of [80,81]) set([logX,y,logZ],'spruce_leaves')
  set([logX+1,80,logZ],'spruce_leaves')
  if (scenario==='gap' || scenario==='lava') set([logX,75,logZ],scenario==='gap'?'air':'lava')
  const status = {pos:[logX+1.5,81,logZ+.5],health:20,ready:true,alive:true,on_ground:true,dimension:'overworld'}
  const m={unlocked:true,siteSearch:{origin:[logX+1,81,logZ],index:121,visited:[]}}
  const cuts=[], steps=[]
  const a={status,here:()=>status.pos.map(Math.floor),refresh:async()=>{},
    block:async pos=>({name:under.get(key(pos)) || 'air',diggable:true}),
    move:async pos=>{
      steps.push(pos)
      status.pos=[pos[0]+.5,pos[1],pos[2]+.5]
      if (scenario==='hurt') status.health-=3
    },
    guardedDig:async pos=>{
      const name=under.get(key(pos))
      assert.ok(name==='spruce_leaves' || name==='spruce_log')
      cuts.push({pos,name})
      if (name==='spruce_log') {
        assert.deepEqual(status.pos,[pos[0]+.5,pos[1]+1,pos[2]+.5])
        assert.ok(['podzol','spruce_log'].includes(under.get(key([pos[0],pos[1]-1,pos[2]]))))
        status.pos[1]--
      }
      set(pos,'air')
    },
    explore:async()=>{},stair:async()=>{},recoverValuableDrops:async()=>true}
  const run=()=>baseStep(a,m,()=>{},()=>{})
  if (scenario==='hurt') {
    await assert.rejects(run(),error=>error.code==='movement_interrupted')
    assert.ok(cuts.every(c=>c.name==='spruce_leaves'))
  } else if (scenario==='supported') {
    for (let i=0; i<15 && !m.anchor; i++) await run()
    assert.deepEqual(m.anchor,site)
    assert.deepEqual(cuts.filter(c=>c.name==='spruce_log').map(c=>c.pos[1]),[79,78,77,76,75,74,73,72,71])
    assert.deepEqual(steps[0],[logX,80,logZ])
  } else {
    await run()
    assert.deepEqual(cuts,[])
    assert.deepEqual(steps,[])
    assert.equal(m.anchor,undefined)
  }
})

test('基地选址走回已查过的原矿口时，保持搜索进度并改试其他方向', async () => {
  const from=[-85,68,-115], old=[-85,66,-117], fresh=[-79,68,-115]
  const m={unlocked:true,siteSearch:{origin:from,index:121,visited:[old,from]}}
  let at=from
  const directions=[]
  const a={here:()=>at,refresh:async()=>{},block:async()=>assert.fail('重复检查了旧地形'),
    explore:async (_,options)=>{
      directions.push(options.toward)
      at=directions.length===1?old:fresh
    },
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{}),'分区核对基地地形')
  assert.equal(m.siteSearch.index,121)
  assert.equal(await baseStep(a,m,()=>{},()=>{}),'分区核对基地地形')
  assert.notDeepEqual(directions[0],directions[1])
  assert.equal(m.siteSearch.index,0)
  assert.deepEqual(m.siteSearch.origin,fresh)
})

test('小屋墙板不足时按一批十二块备料，够一批即施工', async () => {
  const m={anchor:[0,64,0],unlocked:true,needed:'planks',hut:{center:[7,64,0],index:19,prepared:true}}
  const stock={birch_log:1,birch_planks:2}
  const calls=[]
  const a={here:()=>m.anchor,inventory:{items:[],empty_slots:8},count:name=>stock[name]||0,
    sum:filter=>Object.entries(stock).reduce((total,[name,count])=>total+(filter(name)?count:0),0),
    gatherNearby:async kind=>{calls.push(['gather',kind]);stock.birch_log++;return true},
    ensurePlanks:async count=>{calls.push(['ensure',count]);return false},
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{}),'补一批小屋墙板木材')
  assert.deepEqual(calls,[['gather','wood']])
  stock.birch_log=3
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(calls.at(-1),['ensure',12])
})

test('树冠放不下工作台时，重整装备优先回到附近已确认的旧工作台', async () => {
  const table=[191,65,-253]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[188.5,71,-254.5],health:20,food:20}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'crafting_table',count:1}]}
    if (name==='get_block') return {name:body.pos.join(',')===table.join(',')?'crafting_table':'air'}
    if (name==='place') throw Object.assign(Error('无支撑'),{code:'no_support'})
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[190.5,65,-252.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{surface:[188,82,-253],crafting_table:table},()=>{},()=>{})
  await a.refresh()
  assert.deepEqual(await a.station('crafting_table',{rearmingWood:true}),table)
  assert.deepEqual(moves,[table])
})

test('临时工作台占据小屋墙格时，先回收工作台并保留墙格进度', async () => {
  const anchor=[0,64,0], center=[7,64,0], target=[5,64,-2]
  const m={anchor,unlocked:true,hut:{center,index:4,prepared:true}}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((v,i)=>v+anchor[i]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  blocks.set(target.join(','),{name:'crafting_table'})
  const operations=[]
  const a={here:()=>center,inventory:{items:[{name:'cobblestone',count:1}],empty_slots:8},count:()=>0,
    block:async pos=>blocks.get(pos.join(',')) ?? {name:pos[1]<64?'stone':'air'},
    call:async (name,body)=>{operations.push([name,body]);return {}},
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{},()=>{}),'回收占据小屋施工格的工作台')
  assert.deepEqual(operations,[['dig',{pos:target,collect:true,stop_on:['hurt','death']}]])
  assert.equal(m.hut.index,4)
})

test('施工补石后从孤立采石格返回基地无路，先尝试邻近落脚点再开上行台阶', async () => {
  const anchor=[144,80,427], origin=[134,81,441]
  const m={anchor,unlocked:true,hut:{center:[156,81,439],index:18,prepared:true}}
  const steps=[]
  const a={here:()=>origin,status:{on_ground:true},inventory:{items:[],empty_slots:8},count:()=>0,
    move:async(pos,range)=>{steps.push(['move',pos,range]);throw Object.assign(Error('无路'),{code:'path_not_found'})},
    refresh:async()=>{},
    explore:async (...args)=>{steps.push(['explore',...args]);return false},
    stair:async (...args)=>{steps.push(['stair',...args]);return true},
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{},()=>{}),'经邻近落脚点绕回基地施工')
  assert.deepEqual(steps,[['move',anchor,3],['explore',undefined,{localExit:true,toward:anchor}],
    ['stair',82,{toward:anchor,exploreIfBlocked:false,avoidBacktrack:true}]])
  assert.equal(m.hut.index,18)
})

for (const droppedStone of [false,true]) test(`小屋圆石施工优先用可回收的落石 ${droppedStone}`, async () => {
  const anchor=[0,64,0], center=[7,64,0]
  const m={anchor,unlocked:true,needed:'cobblestone',hut:{center,index:4,prepared:true}}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((value,index)=>value+anchor[index]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  let count=droppedStone?3:4
  const a={here:()=>center,inventory:{items:[{name:'cobblestone',count}],empty_slots:8},
    count:name=>name==='cobblestone'?count:0,
    block:async pos=>blocks.get(pos.join(',')) ?? {name:pos[1]<64?'stone':'air'},
    gather:async()=>assert.fail('现有圆石够一批时先施工'),
    recoverValuableDrops:async options=>{
      if (options.names.includes('diamond')) return false
      assert.equal(droppedStone,true)
      assert.deepEqual(options,{target:center,names:['cobblestone'],quick:true,shallow:true,preferStand:true,stepDown:true})
      count++
      return true
    },
    placeAt:async (item,pos)=>blocks.set(pos.join(','),{name:item}),
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{},()=>{}),'逐块搭建 5×5 小屋')
  assert.equal(m.hut.index,5)
})

test('小屋缺圆石时从已核实的干燥站位找附近石料', async t => {
  const origin=[6,61,0]
  const m={anchor:[0,64,0],unlocked:true,needed:'cobblestone',hut:{center:[7,64,0],index:4,prepared:true}}
  const gathered=[]
  let count=0
  const a={here:()=>origin,status:{on_ground:true,health:20},inventory:{items:[],empty_slots:8},
    count:name=>name==='cobblestone'?count:0,
    find:async types=>{assert.deepEqual(types,['stone']);return [{name:'stone',pos:[5,61,0]}]},
    block:async pos=>({name:['6,60,0','5,61,0'].includes(pos.join(','))?'stone':'air'}),
    refresh:async()=>{},
    gather:async (kind,options)=>{gathered.push([kind,options]);count++;return true},
  }
  await baseStep(a,m,()=>{},()=>{},()=>{})
  assert.deepEqual(gathered,[['cobble',{within:{center:origin,radius:5},minY:61}]])
})

test('小屋施工从低处采石返回时，直达无路就沿安全台阶上行', async () => {
  const anchor=[144,80,427], origin=[154,76,443], center=[156,81,439]
  const m={anchor,unlocked:true,hut:{center,index:4,prepared:true}}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((v,i)=>v+anchor[i]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  const moved=[]
  const a={here:()=>origin,status:{on_ground:true},inventory:{items:[],empty_slots:8},count:()=>0,
    block:async pos=>blocks.get(pos.join(',')) ?? {name:'air'},
    move:async (pos,range)=>{moved.push(['move',pos,range]);throw Object.assign(Error('无路'),{code:'path_not_found'})},
    refresh:async()=>{},
    stair:async (y,opts)=>{moved.push(['stair',y,opts]);return true},
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{},()=>{}),'从采石处上台阶回小屋施工')
  const target=[154,81,437]
  assert.deepEqual(moved,[['move',target,3],['stair',77,{toward:target,exploreIfBlocked:false,avoidBacktrack:true}]])
  assert.equal(m.hut.index,4)
})

test('屋顶坐标无法直达时，从有承重和净空的小屋地面接近', async () => {
  const anchor=[144,80,427], origin=[144,80,429], center=[156,81,439]
  const hut={center,index:54,prepared:true,supports:[{x:-2,z:-2},{x:-2,z:-1},{x:-2,z:0},{x:-2,z:1}]}
  const m={anchor,unlocked:true,hut}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((v,i)=>v+anchor[i]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  blocks.set('156,80,439',{name:'grass_block'})
  const moved=[]
  const a={here:()=>origin,status:{on_ground:true},inventory:{items:[],empty_slots:8},count:()=>0,
    block:async pos=>blocks.get(pos.join(',')) ?? {name:'air'},refresh:async()=>{},
    move:async (pos,range)=>{
      moved.push([pos,range])
      if (range) throw Object.assign(Error('无路'),{code:'path_not_found'})
    },
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{},()=>{}),'从小屋地面接近屋顶施工位')
  assert.deepEqual(moved,[[[154,84,437],3],[center,0]])
  assert.equal(hut.index,54)
})

test('小屋下一层有圆石可用时，先返回施工', async () => {
  const anchor=[0,64,0], center=[7,64,0], origin=[7,63,0]
  const m={anchor,unlocked:true,needed:'cobblestone',hut:{center,index:4,prepared:true}}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((v,i)=>v+anchor[i]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  const placed=[]
  const a={here:()=>origin,inventory:{items:[{name:'cobblestone',count:2}],empty_slots:8},
    count:name=>name==='cobblestone'?2:0,
    block:async pos=>blocks.get(pos.join(',')) ?? {name:pos[1]<64?'stone':'air'},
    gather:async()=>assert.fail('先使用已带的圆石'),
    placeAt:async (item,pos)=>{placed.push(pos);blocks.set(pos.join(','),{name:item})},
  }
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(placed,[[5,64,-2]])
  assert.equal(m.hut.index,5)
})

test('小屋屋顶用一份配方先施工，不等待攒齐整屋木料', async () => {
  const center=[156,81,439], anchor=[144,80,427]
  const hut={center,index:54,prepared:true,supports:[{x:-2,z:-2},{x:-2,z:-1},{x:-2,z:0},{x:-2,z:1}]}
  const m={anchor,unlocked:true,hut,needed:'wooden_slab'}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((v,i)=>v+anchor[i]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  const items=[{name:'spruce_planks',count:3}]
  const a={here:()=>center,inventory:{items,empty_slots:8},
    count:name=>items.find(stack=>stack.name===name)?.count ?? 0,
    sum:matches=>items.filter(stack=>matches(stack.name)).reduce((n,stack)=>n+stack.count,0),
    block:async pos=>blocks.get(pos.join(',')) ?? {name:'air'},
    station:async()=>anchor,
    gather:async()=>assert.fail('已有足够做一批台阶的木板'),
    craft:async (item,count)=>{
      assert.deepEqual([item,count],['spruce_slab',6])
      items.splice(0,1,{name:item,count})
    },
    placeAt:async (item,pos)=>blocks.set(pos.join(','),{name:item,properties:{type:'bottom'}}),
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{},()=>{}),'逐块搭建 5×5 小屋')
  assert.equal(hut.index,55)
})

test('靠近小屋墙格但脚位在地下时，先上行再尝试放置', async () => {
  const anchor=[0,64,0], center=[7,64,0], origin=[7,60,0]
  const m={anchor,unlocked:true,hut:{center,index:4,prepared:true}}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((v,i)=>v+anchor[i]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  const stairs=[]
  const a={here:()=>origin,status:{on_ground:true},inventory:{items:[],empty_slots:8},count:()=>0,
    block:async pos=>blocks.get(pos.join(',')) ?? {name:'air'},refresh:async()=>{},
    move:async()=>assert.fail('先复用上行台阶'),placeAt:async()=>assert.fail('地下不可直接施工'),
    stair:async (...args)=>{stairs.push(args);return true},
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{},()=>{}),'从采石处上台阶回小屋施工')
  assert.deepEqual(stairs,[[61,{toward:[5,64,-2],exploreIfBlocked:false,avoidBacktrack:true}]])
  assert.equal(m.hut.index,4)
})

test('补地基时站在目标格且同层无路，先迈上旁边有净空的一级台阶', async () => {
  const target=[154,79,440]
  const stand=[153,80,440]
  const solid=new Set(['154,78,440','153,79,440','155,79,440','155,80,440','154,79,439','154,80,439'])
  const state={ready:true,alive:true,on_ground:true,pos:[154.5,79,440.5],dimension:'overworld',health:10,food:17}
  const steps=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'dirt',count:1}]}
    if (name==='get_block') return {name:solid.has(body.pos.join(','))?'dirt':'air'}
    if (name==='move_to') {
      steps.push(body.pos)
      state.pos=[153.5,80,440.5]
      return {pos:state.pos}
    }
    if (name==='place') {
      assert.deepEqual(body.pos,target)
      if (!steps.length) throw Object.assign(Error('站在施工格中'),{code:'blocked_by_self'})
      return {placed:'dirt'}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal((await a.placeAt('dirt',target)).placed,'dirt')
  assert.deepEqual(steps,[stand])
})

test('已卡在缺床的存档先完成墙体和屋顶，再安装床与门', async () => {
  const anchor=[0,64,0]
  const m={anchor,unlocked:true,needed:'bed',hut:{center:[7,64,0],index:0,prepared:true}}
  const blocks=new Map(DEPOT.map(piece=>[piece.offset.map((value,index)=>value+anchor[index]).join(','),
    {name:piece.names[0],properties:piece.properties}]))
  const placed=[]
  const a={here:()=>[7,64,0],inventory:{items:[],empty_slots:8},count:()=>0,sum:()=>0,
    block:async pos=>blocks.get(pos.join(',')) ?? {name:pos[1]<64?'stone':'air'},
    move:async()=>{},placeAt:async(name,pos)=>{
      placed.push(name)
      blocks.set(pos.join(','),{name,properties:{part:'foot'}})
      blocks.set([pos[0],pos[1],pos[2]-1].join(','),{name,properties:{part:'head'}})
    },
  }
  const step=()=>baseStep(a,m,()=>{},()=>{},()=>{})
  assert.equal(await step(),'先搭建小屋墙体和屋顶，再补床')
  assert.equal(m.needed,undefined)
  assert.equal(m.hut.index,1)
  assert.equal(m.hut.deferredBed,0)
  await step()
  assert.equal(m.needed,'chest')
  delete m.needed
  const {hutBlueprint}=require('../starter-hut')
  const {Vec3}=require('vec3')
  const doorIndex=hutBlueprint({center:new Vec3(...m.hut.center),front:new Vec3(0,0,1),supports:[]})
    .findIndex(cell=>cell.block==='wooden_door')
  m.hut.index=doorIndex
  await step()
  assert.equal(m.needed,'bed')
  assert.equal(m.hut.complete,undefined)
  delete m.needed
  a.inventory.items.push({name:'white_bed',count:1})
  await step()
  assert.deepEqual(placed,['white_bed'])
  assert.equal(m.hut.deferredBed,undefined)
  assert.equal(m.hut.index,doorIndex)
})

test('小屋补羊毛时，第一个目标无路便换羊，且保留施工进度', async () => {
  let here=[155,81,440]
  const m={anchor:[144,80,427],unlocked:true,needed:'bed',hut:{center:[156,81,439],index:4}}
  const reachable={id:6,dist:27,pos:[177,82,454]}
  const blocked={id:5,dist:19,pos:[154,89,422]}
  const targets=[]
  const a={here:()=>here,inventory:{items:[],empty_slots:8},count:()=>0,sum:()=>0,refresh:async()=>{},
    call:async (name,body)=>{
      if (name==='get_entities') return {entities:[blocked,reachable]}
      assert.equal(name,'move_to')
      targets.push(body.entity_id)
      assert.equal(body.allow_partial,true)
      assert.equal(body.timeout,3200)
      assert.deepEqual(body.stop_on,['hurt','death'])
      if (body.entity_id===reachable.id) throw Object.assign(Error('No path'),{code:'path_not_found'})
      here=[155,81,437]
      return {pos:here}
    },
  }
  await baseStep(a,m,()=>{},()=>{})
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(targets,[reachable.id,blocked.id])
  assert.equal(m.needed,'bed')
  assert.equal(m.hut.index,4)
})

test('小屋补羊毛时，通往高处羊群的寻路超时后保留高度', async () => {
  const here=[157,69,475], sheep={id:5,dist:57,pos:[156,106,522]}
  const m={anchor:[144,80,427],unlocked:true,needed:'bed',hut:{center:[156,81,439],index:83}}
  const steps=[]
  const a={here:()=>here,status:{on_ground:true},inventory:{items:[],empty_slots:8},
    count:()=>0,sum:()=>0,refresh:async()=>{},block:async()=>({name:'air'}),
    call:async name=>{
      if (name==='get_entities') return {entities:[sheep]}
      assert.equal(name,'move_to')
      throw Object.assign(Error('超时'),{code:'timeout'})
    },
    explore:async (_,options)=>{steps.push(options);return false},
    stair:async y=>{steps.push(y);return false},
  }
  await baseStep(a,m,()=>{},()=>{})
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(steps,[{toward:sheep.pos,localExit:true,minY:69},70])
})

test('小屋补羊毛时，零命中后跳过该羊，另一只先靠近再攻击', async () => {
  const m={anchor:[144,80,427],unlocked:true,needed:'bed',hut:{center:[156,81,439],index:4}}
  let here=m.hut.center
  const blocked={id:5,dist:3,pos:[159,81,439]}
  const next={id:6,dist:8,pos:[164,81,439]}
  const commands=[]
  const a={here:()=>here,inventory:{items:[],empty_slots:8},count:()=>0,sum:()=>0,refresh:async()=>{},
    tool:()=>undefined,
    call:async (name,body)=>{
      if (name==='get_entities') return {entities:[blocked,next]}
      commands.push([name,body.entity_id])
      if (name==='attack' && body.entity_id===blocked.id) return {killed:false,hits:0}
      if (name==='move_to') {
        assert.equal(body.range,2.5)
        here=[162,81,439]
        next.dist=2
        return {pos:here}
      }
      if (name==='attack' && body.entity_id===next.id) return {killed:true,hits:2}
      assert.fail(name)
    },
  }
  for (let i=0;i<3;i++) await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(commands,[['attack',5],['move_to',6],['attack',6]])
  assert.equal(m.hut.index,4)
})

for (const canClimb of [true,false]) test(canClimb
  ? '在树冠找羊无路时，先核对下落点，再试同层短步和净空台阶'
  : '找羊时卡在林地凸台且上行不通，清理近处下行台阶的低垂枝叶', async () => {
  const m={anchor:[144,80,427],unlocked:true,needed:'bed',hut:{center:[156,81,439],index:4}}
  const calls=[]
  const a={here:()=>[127,72,402],status:{on_ground:true,health:20},inventory:{items:[],empty_slots:8},
    count:()=>0,sum:()=>0,refresh:async()=>{},block:async()=>({name:'spruce_leaves'}),
    call:async (name,body)=>{
      assert.equal(name,'get_entities')
      assert.deepEqual(body.types,['sheep'])
      return {entities:[]}
    },
    explore:async (_,options)=>{calls.push(['explore',options]);return false},
    descendLeafPerch:async options=>{calls.push(['descend',options]);return false},
    stair:async (height,options)=>{calls.push(['stair',height,options]);return height<72 || canClimb},
  }
  await baseStep(a,m,()=>{},()=>{})
  const expected=[['explore',undefined],['descend',{allowShortFall:true}],
    ['explore',{localExit:true}],['stair',73,{toward:undefined,exploreIfBlocked:false,openLanding:true,avoidBacktrack:true}]]
  if (!canClimb) expected.push(['stair',71,{toward:undefined,exploreIfBlocked:false,handSoftOnly:true,avoidBacktrack:true}])
  assert.deepEqual(calls,expected)
  assert.equal(m.hut.index,4)
})

test('床材料够三块但羊毛颜色混杂时，先做染料再染到同色', async () => {
  const m={anchor:[144,80,427],unlocked:true,needed:'bed',hut:{center:[156,81,439],index:4}}
  const stock={black_wool:2,light_gray_wool:1,oxeye_daisy:2}
  const made=[]
  const a={here:()=>m.hut.center,get inventory(){return {items:Object.entries(stock)
    .filter(([,count])=>count).map(([name,count])=>({name,count})),empty_slots:8}},
    count:name=>stock[name]||0,sum:()=>0,
    craft:async (name,count)=>{
      made.push([name,count])
      if (name==='light_gray_dye') {
        stock.oxeye_daisy-=count
        stock.light_gray_dye=count
      } else if (name==='light_gray_wool') {
        stock.light_gray_dye-=count
        stock.black_wool-=count
        stock.light_gray_wool+=count
      } else assert.fail(name)
    },
    call:async endpoint=>assert.fail(endpoint),
  }
  await baseStep(a,m,()=>{},()=>{})
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(made,[['light_gray_dye',2],['light_gray_wool',2]])
  assert.equal(stock.light_gray_wool,3)
  assert.equal(m.hut.index,4)
})

test('缺白羊毛但有足够线时，只合成补齐所需的羊毛', async () => {
  const m={anchor:[144,80,427],unlocked:true,needed:'bed',hut:{center:[156,81,439],index:4}}
  const stock={white_wool:1,string:8}
  const crafted=[]
  const a={here:()=>m.hut.center,inventory:{items:[{name:'white_wool',count:1}],empty_slots:8},
    count:name=>stock[name]||0,sum:()=>0,
    craft:async (...args)=>crafted.push(args),
    call:async endpoint=>assert.fail(endpoint),
  }
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(crafted,[['white_wool',2]])
  assert.equal(m.needed,'bed')
  assert.equal(m.hut.index,4)
})

test('床缺羊毛且实体查询未找到羊时，探索新的位置', async t => {
  const center=[144,80,427]
  const m={anchor:center,unlocked:true,needed:'bed',hut:{center,index:83}}
  const moves=[]
  const a={here:()=>center,inventory:{items:[{name:'white_wool',count:1}],empty_slots:8},
    count:name=>name==='white_wool'?1:0,sum:()=>0,
    call:async (name,body)=>{
      assert.equal(name,'get_entities')
      assert.deepEqual(body.types,['sheep'])
      return {entities:[]}
    },
    explore:async (...args)=>{moves.push(args);return true}}
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(moves,[[]])
  assert.equal(m.needed,'bed')
})

for (const roof of [false,true]) test(`在低处集齐砂后就地烧玻璃（头顶有岩石 ${roof}）`, async () => {
  const m={anchor:[0,68,0],unlocked:true,needed:'glass',hut:{center:[7,68,0],index:32}}
  const stock={sand:2,coal:1}
  const calls=[]
  const a={here:()=>[20,49,0],inventory:{items:[],empty_slots:8},count:name=>stock[name]||0,
    block:async()=>({name:roof?'stone':'air'}),stair:async()=>assert.fail('备齐砂后就地烧制'),
    smelt:async (...args)=>{calls.push(args)},
  }
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(calls,[['sand','coal']])
  assert.equal(m.needed,'glass')
})

for (const perch of [false,true]) test(`近处没有砂时按远距方块查询探索（树冠脱困 ${perch}）`, async t => {
  const m={anchor:[0,68,0],unlocked:true,needed:'glass',hut:{center:[7,68,0],index:32}}
  const calls=[]
  const a={here:()=>[12,68,0],inventory:{items:[],empty_slots:8},count:()=>0,
    find:async(types,radius)=>{assert.deepEqual(types,['sand']);return radius===128?[{name:'sand',pos:[-95,62,-47]}]:[]},explore:async (...args)=>{calls.push(args)},
    descendLeafPerch:async options=>{assert.deepEqual(options,{allowShortFall:true});return perch}}
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(calls,perch?[]:[[undefined,{toward:[-95,62,-47]}]])
  assert.equal(m.needed,'glass')
})

test('两次砂块查询均无结果时不指定目标', async () => {
  const m={anchor:[0,68,0],unlocked:true,needed:'glass',hut:{center:[7,68,0],index:32}}
  const queries=[],moves=[]
  const a={here:()=>m.anchor,inventory:{items:[],empty_slots:8},count:()=>0,
    find:async(types,radius)=>{queries.push([types,radius]);return []},explore:async(_,opts)=>moves.push(opts.toward)}
  await baseStep(a,m,()=>{},()=>{})
  assert.deepEqual(queries,[[['sand'],32],[['sand'],128]])
  assert.deepEqual(moves,[undefined])
})

test('已绑定重生点后，夜里回小屋关门睡觉，天亮出门并关门', async () => {
  const center=[0,64,0], entry=[0,64,2], head=[-1,64,-1], outside=[0,64,3]
  const m={anchor:center,hut:{center,complete:true},nether:{bedVerified:true,bedDoorClosed:true,bed:head}}
  let p=outside, doorOpen=false
  const trace=[]
  const a={status:{dimension:'overworld',time_of_day:14000},here:()=>p,refresh:async()=>{},
    block:async pos=>pos.join(',')===entry.join(',') ? {name:'birch_door',properties:{open:doorOpen}} :
      {name:'white_bed',properties:{part:pos[2]===-1?'head':'foot'}},
    move:async pos=>{trace.push(['move',pos]);p=pos},
    call:async(action,{pos,ids})=>{
      if (action==='advancements') {
        assert.deepEqual(ids,['minecraft:adventure/sleep_in_bed'])
        return {advancements:a.status.is_sleeping ? [] : [{id:'minecraft:adventure/sleep_in_bed'}]}
      }
      assert.equal(action,'interact')
      if(pos.join(',')===entry.join(',')) {doorOpen=!doorOpen;trace.push(['door',doorOpen]);return {}}
      assert.deepEqual(pos,head)
      assert.equal(doorOpen,false)
      a.status.is_sleeping=true
      trace.push(['bed',pos]);return {slept:true}
    },
  }
  const step=()=>expeditionStep(a,m,()=>{},{log:()=>{}})
  assert.equal(await step(),'在小屋床上等天亮')
  assert.equal(m.nether.bedDoorClosed,false)
  assert.equal(m.nether.sleepAdvancement,undefined)
  assert.equal(await step(),'在小屋床上等天亮')
  assert.deepEqual(trace,[['door',true],['move',[0,64,1]],['door',false],['bed',head]])
  Object.assign(a.status,{is_sleeping:false,time_of_day:0})
  assert.equal(await step(),'离开小屋并关门')
  assert.deepEqual(trace.slice(-3),[['door',true],['move',outside],['door',false]])
  assert.equal(m.nether.bedDoorClosed,true)
  assert.equal(m.nether.sleepAdvancement,true)
})

test('完工后黄昏从远处回小屋，不能睡时也留在屋内', async () => {
  const center = [0,64,0], entry = [0,64,2]
  const m = {anchor:center,hut:{center,complete:true},nether:{bedVerified:true,bedDoorClosed:true}}
  const trace = []
  let position = [30,64,0], doorOpen = false
  const a = {
    status:{dimension:'overworld',time_of_day:12200},
    here:()=>position,
    refresh:async()=>{},
    block:async pos=>pos.join()===entry.join() ? {name:'oak_door',properties:{open:doorOpen}} : {name:'air'},
    move:async pos=>{trace.push(['move',pos]);position=pos},
    call:async (action,{pos})=>{
      assert.equal(action,'interact')
      assert.deepEqual(pos,entry)
      doorOpen=!doorOpen
      trace.push(['door',doorOpen])
    },
  }
  assert.equal(await expeditionStep(a,m,()=>{},{log:()=>{}}),'小屋内关门等天亮')
  a.status.time_of_day=15000
  assert.equal(await expeditionStep(a,m,()=>{},{log:()=>{}}),'小屋内关门等天亮')
  assert.deepEqual(trace,[['move',[0,64,3]],['door',true],['move',[0,64,1]],['door',false]])
  assert.equal(m.nether.bedDoorClosed,false)
})

test('小屋插火把前恰好入夜时暂停并保留当前施工位置', async () => {
  const a = {
    status:{dimension:'overworld',time_of_day:11999},
    here:()=>[0,64,0],
    count:item=>item==='torch' ? 8 : 0,
    block:async()=>({name:'air'}),
    refresh:async()=>{a.status.time_of_day=12000},
    placeAt:async()=>assert.fail('入夜后不能放置小屋火把'),
  }
  const m = {anchor:[0,64,0],hut:{center:[0,64,0],complete:true},nether:{}}
  assert.equal(await lightBase(a,m,()=>{},()=>{}),'天亮后继续小屋照明')
  assert.equal(m.nether.lighting.wallIndex,0)
  assert.equal(await lightConstruction(a,m,new Set(),()=>{},()=>{}),'天亮后继续施工照明')
  assert.equal(m.prebuildLighting,undefined)
})

test('开门时先避开左侧门板，再直走跨过门槛', async () => {
  const a={status:{pos:[-30.7,68,14.5],health:20,on_ground:true},here:()=>a.status.pos.map(Math.floor),
    block:async()=>({name:'birch_door',properties:{open:true,facing:'north',hinge:'left'}}),
    move:async()=>assert.fail('对准门板另一侧后直接通过'),refresh:async()=>{},
    call:async(action,body)=>{
      assert.equal(action,'control')
      if(a.status.pos[0]<-30.5) {
        assert.equal(body.yaw,-Math.PI/2)
        a.status.pos=[-30.41,68,14.5]
      } else {
        assert.equal(body.yaw,0)
        a.status.pos=[-30.41,68,12.5]
      }
      return {pos:a.status.pos}
    },
  }
  assert.equal(await crossHutDoor(a,[-31,68,13],[-31,68,12]),true)
})

test('睡着时暂停生存动作，避免再次互动把角色叫醒', async () => {
  const f=scenario({},{status:{is_sleeping:true}})
  assert.equal(await f.next(),'在床上等天亮')
  assert.deepEqual(f.operations,[])
})

for (const existingBase of [false,true])
test(`低血时${existingBase?'在现有实心方块上只补上层':'建双层'}掩体，确认挡箭后留在墙后`, async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const foe = {id:9,name:'skeleton',type:'hostile',pos:[4.5,64,.5],dist:4}
  const status = {ready:true,alive:true,dimension:'overworld',gamemode:'survival',pos:[.5,64,.5],
    on_ground:true,health:4.5,food:20,nearest_hostile:foe}
  const placed = []
  const logs = []
  let shooterNearby = true
  const actor = actions({async call(name,body) {
    if (name==='status') return status
    if (name==='inventory') return {items:[{name:'dirt',count:existingBase?1:2},{name:'diamond_sword',count:1}],armor:{}}
    if (name==='get_entities') return {entities:shooterNearby?[foe]:[]}
    if (name==='events') return {events:[]}
    if (name==='get_block') return {name:body.pos[1]<64 || existingBase && body.pos.join(',')==='1,64,0' ? 'stone' :
      placed.some(pos=>pos.join(',')===body.pos.join(',')) ? 'dirt' : 'air'}
    if (name==='place') {
      placed.push(body.pos)
      return {placed:'dirt',pos:body.pos}
    }
    assert.fail('掩体可在原位安全建造：'+name)
  }},{},()=>{},message=>logs.push(message))
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  const expected=existingBase?[[1,65,0]]:[[1,64,0],[1,65,0]]
  assert.deepEqual(placed,expected)
  assert.ok(logs.some(message=>message.includes('挡住射线')))
  now+=3000
  foe.pos=[3.5,64,.5]
  foe.dist=3
  status.health=10
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  assert.deepEqual(placed,expected)
  status.health=3.5
  delete status.nearest_hostile
  shooterNearby=false
  now+=100
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  now+=2600
  await actor.refresh()
  assert.equal(await actor.safety(),false,'受伤后放弃旧掩体，按实际威胁重新判断')
})

test('无盾撤离时生命降到 14，立即补上能挡箭的上层方块', async () => {
  const foe={id:9,name:'skeleton',type:'hostile',pos:[4.5,64,.5],dist:4}
  const status={ready:true,alive:true,dimension:'overworld',gamemode:'survival',pos:[.5,64,.5],
    on_ground:true,health:18,food:20,nearest_hostile:foe}
  const placed=[]
  const actor=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[{name:'dirt',count:1}],armor:{}}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='events') return {events:[]}
    if (name==='get_block') {
      const key=body.pos.join(',')
      return {name:body.pos[1]<64 || status.health===14 && key==='-3,64,0'?'stone':
        placed.some(pos=>pos.join(',')===key)?'dirt':'air'}
    }
    if (name==='control') {
      assert.equal(status.health,18,'已受伤时应先尝试就地挡箭')
      status.pos=[-3.5,64,.5]
      return {pos:status.pos}
    }
    if (name==='place') {placed.push(body.pos);return {placed:'dirt',pos:body.pos}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  status.health=14
  foe.pos=[.5,64,.5]
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  assert.deepEqual(placed,[[-3,65,0]])
})

for (const scenario of ['两只可见追兵','同一追兵连续两击','单敌一击','第二只隔墙']) {
  test('灭火上岸后的近战决策：'+scenario, async t => {
    let now=10000
    t.mock.method(Date,'now',()=>now)
    const retreat=scenario==='两只可见追兵' || scenario==='同一追兵连续两击'
    const enemies=[{id:1,name:'zombie',pos:[-1.5,62,.5]}]
    if (scenario==='两只可见追兵' || scenario==='第二只隔墙')
      enemies.push({id:2,name:'husk',pos:[-4.5,62,.5]})
    const state={alive:true,ready:true,dimension:'overworld',pos:[.5,62,.5],time_of_day:6000,
      health:19.3,food:20,on_ground:false,in_water:true,held:{name:'diamond_sword'}}
    const commands=[]
    let landing=false, cover=false
    const observed=()=>enemies.map(foe=>({...foe,dist:Math.hypot(...foe.pos.map((v,i)=>v-state.pos[i]))}))
    const actor=actions({async call(name,body) {
      if (name==='status') return {...state,nearest_hostile:observed()[0]}
      if (name==='inventory') return {items:[{name:'diamond_sword',count:1}],
        armor:{head:{name:'iron_helmet'},chest:{name:'iron_chestplate'}}}
      if (name==='get_entities') return {entities:observed()}
      if (name==='events') return {events:[],last_seq:0}
      if (name==='get_block') {
        const [x,y]=body.pos
        const wall=cover && x===0 || scenario==='第二只隔墙' && x===-3
        return {name:y<62 || x>=1 && y===62 || wall && y>=62 && y<=65 ? 'stone' : y===62 ? 'water' : 'air'}
      }
      commands.push([name,body])
      if (name==='control' && body.jump && state.in_water && landing)
        Object.assign(state,{pos:[1.5,63,.5],in_water:false,on_ground:true})
      if (['control','posture','look','move_to'].includes(name)) return {pos:state.pos}
      assert.fail(name)
    }},{},()=>{},()=>{})
    async function tick() {
      await actor.refresh()
      assert.equal(await actor.safety(),true)
      now+=700
    }
    await tick()
    assert.equal(actor.retreating,scenario==='两只可见追兵')
    if (scenario==='同一追兵连续两击' || scenario==='单敌一击') {
      state.health-=2.2
      await tick()
      assert.equal(actor.retreating,false)
    }
    landing=true
    if (scenario==='同一追兵连续两击') state.health-=2.2
    await tick()
    assert.equal(state.in_water,false)
    assert.equal(actor.retreating,retreat)
    const landedAt=commands.length
    if (retreat) {
      cover=true
      await tick()
      assert.equal(actor.retreating,true)
      cover=false
      await tick()
      assert.ok(commands.slice(landedAt).some(([name,b])=>name==='control' && b.forward ||
        name==='move_to' && b.pos && b.pos[0]>1))
    } else {
      await tick()
      enemies[0].pos=[2.5,63,.5]
      await tick()
      assert.ok(commands.slice(landedAt).some(([name,b])=>name==='control' && b.hit))
    }
    assert.ok(!commands.some(([name,b])=>name==='move_to' && b.entity_id))
  })
}

test('岸边举剑后被击回水里，挥击前用最新状态取消反击', async () => {
  const foe={id:7,name:'zombie',pos:[1.5,64,.5],dist:1}
  const state={alive:true,ready:true,health:20,food:20,on_ground:true,in_water:false,dimension:'overworld',
    pos:[.5,64,.5],nearest_hostile:foe,held:{name:'diamond_sword'}}
  let snapshots=0
  const actor=actions({async call(name,body) {
    if (name==='status') return {...state,in_water:++snapshots>1}
    if (name==='inventory') return {items:[{name:'diamond_sword',count:1}],armor:{}}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    assert.fail('已落水仍执行 '+name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  assert.ok(snapshots>=2)
})

test('低氧时优先上浮，即使身旁有两只近战追兵', async () => {
  const foes=[{id:1,name:'zombie',dist:2,pos:[-1.5,62,.5]},{id:2,name:'husk',dist:3,pos:[-2.5,62,.5]}]
  const commands=[]
  const state={ready:true,alive:true,dimension:'overworld',pos:[.5,62,.5],in_water:true,submerged:true,
    health:16,oxygen:8,food:20,time_of_day:6000,nearest_hostile:foes[0]}
  const actor=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[],armor:{}}
    if (name==='get_entities') return {entities:foes}
    if (name==='get_block') return {name:body.pos[1]<=64?'water':'air'}
    assert.equal(name,'control')
    commands.push(body)
    return {}
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  assert.deepEqual(commands,[{jump:true,ms:650,stop_on:['death']}])
})

test('水中遇近处骷髅时放下盾朝安全岸边游，受伤不打断划水', async () => {
  const start = {dimension:'overworld',pos:[.5,62,.5],blocking:true,in_water:true,food:17}
  const finish = {dimension:'overworld',pos:[1.5,63,.5],on_ground:true,jumping:true}
  const commands = []
  const escape = createWaterEscape(async (action,body) => {
    if (action === 'status') return finish
    if (action === 'get_block') {
      const [x,y,z] = body.pos
      return {name:y<62 || x===1 && z===0 && y===62 ? 'stone' : y===62 ? 'seagrass' : 'air'}
    }
    commands.push([action,body])
    return {}
  })
  assert.equal(await escape(start,[{pos:[-3,63,.5]}]),true)
  assert.deepEqual(commands,[['posture',{shield:false,jump:true,sneak:false}],
    ['control',{jump:true,ms:460,stop_on:['death'],forward:true,sprint:false,yaw:-Math.PI/2,pitch:0}],['posture',{jump:false}]])
})

test('水上方一帧报告落地时，先用脚下方块确认干岸', async () => {
  const start={dimension:'overworld',pos:[.5,62,.5],in_water:true,food:17}
  const edge={...start,pos:[1.5,63,.5],in_water:false,on_ground:true}
  let dry=false
  const escape=createWaterEscape(async (name,body)=>{
    if (name==='status') return edge
    if (name==='control') return {}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y<62 || dry && x===1 && z===0 && y===62 ? 'stone' : y===62 ? 'water' : 'air'}
    }
    assert.fail(name)
  })
  assert.equal(await escape(start,[]),false)
  dry=true
  assert.equal(await escape(start,[]),true)
})

test('低氧时先穿过真实低顶水道，再从相邻空气口上浮', async () => {
  const start={dimension:'overworld',pos:[149.3,61.2,484.3],submerged:true,oxygen:9,in_water:true,food:20}
  const moves=[]
  const steps=[[150.4,61.2,484.4],[150.5,61.2,485.4]]
  let status=start
  const escape=createWaterEscape(async (action,body)=>{
    if (action==='status') return status
    if (action==='get_block') {
      const [x,y,z]=body.pos
      const channel=x===149&&(z===484||z===485) || x===150&&(z===484||z===485)
      return {name:channel && y<=62?'water':x===150 && z===485 && y===63?'air':'dirt'}
    }
    assert.equal(action,'control')
    moves.push(body)
    if (steps.length) status={...status,pos:steps.shift(),oxygen:status.oxygen-1}
    return {}
  })
  await escape(status,[])
  await escape(status,[])
  await escape(status,[])
  assert.deepEqual(moves.map(m=>[m.forward,m.jump]),[[true,false],[true,false],[undefined,true]])
  assert.ok(Math.abs(moves[0].yaw+Math.PI/2)<.25)
  assert.ok(Math.abs(Math.abs(moves[1].yaw)-Math.PI)<.25)
})

test('原地上下浮动时暂时屏蔽该岸边方向，改向另一侧', async () => {
  const start={dimension:'overworld',pos:[.5,62,.5],in_water:true,food:20}
  const bob={...start,pos:[.5,63.5,.5],in_water:false,on_ground:false}
  const shore={...start,pos:[-.5,63,.5],in_water:false,on_ground:true}
  const reports=[bob,start,shore]
  const headings=[]
  const escape=createWaterEscape(async (action,body)=>{
    if (action==='status') return reports.shift()
    if (action==='get_block') return {name:body.pos[1]<=62?'stone':'air'}
    assert.equal(action,'control')
    headings.push(body.yaw)
    return {}
  })
  assert.equal(await escape(start,[]),false)
  assert.equal(await escape(bob,[]),false)
  assert.equal(await escape(start,[]),true)
  assert.deepEqual(headings,[-Math.PI/2,-Math.PI/2,Math.PI/2])
})

test('水流让 Bot 在同一岸边横滑时，按离目标的距离判断卡住并换方向', async () => {
  const start={dimension:'overworld',pos:[.5,62,.5],in_water:true,food:20}
  const sideways={...start,pos:[.5,62,.78]}
  const shore={...start,pos:[-.5,63,.5],in_water:false,on_ground:true}
  const reports=[sideways,start,shore], headings=[]
  const escape=createWaterEscape(async (action,body)=>{
    if (action==='status') return reports.shift()
    if (action==='get_block') return {name:body.pos[1]<=62?'stone':'air'}
    assert.equal(action,'control')
    headings.push(body.yaw)
    return {}
  })
  assert.equal(await escape(start,[]),false)
  assert.equal(await escape(sideways,[]),false)
  assert.equal(await escape(start,[]),true)
  assert.ok(headings[0]<0 && headings[1]<0 && headings[2]>0)
})

test('水中按键期间前进但松开后被水推回时，也会换上岸方向', async () => {
  const start={dimension:'overworld',pos:[.5,62,.5],in_water:true,food:20}
  const pushed={...start,pos:[.75,62,.5]}
  const shore={...start,pos:[-.5,63,.5],in_water:false,on_ground:true}
  const reports=[pushed,pushed,pushed,shore], headings=[]
  const escape=createWaterEscape(async (action,body)=>{
    if (action==='status') return reports.shift()
    if (action==='get_block') return {name:body.pos[1]<=62?'stone':'air'}
    assert.equal(action,'control')
    headings.push(body.yaw)
    return {}
  })
  for (let i=0;i<3;i++) assert.equal(await escape(start,[]),false)
  assert.equal(await escape(start,[]),true)
  assert.deepEqual(headings,[-Math.PI/2,-Math.PI/2,-Math.PI/2,Math.PI/2])
})

test('河岸高两格且没有缓坡，连续划水失败后垫一块并核对实机方块', async () => {
  const start={dimension:'overworld',pos:[49.5,62,-28.7],submerged:false,in_water:true,food:20}
  const commands=[]
  let placed=false
  const escape=createWaterEscape(async (action,body)=>{
    if (action==='status') return start
    if (action==='get_block') {
      const [x,y,z]=body.pos
      if (y===62 && x===48 && z===-29 && placed) return {name:'cobblestone'}
      if (y<62 || x===47 && z===-29 && y<=63) return {name:'dirt'}
      return {name:y===62?'water':'air'}
    }
    if (action==='place') {
      placed=true
      commands.push(body)
    }
    return {}
  },{stepMaterial:()=> 'cobblestone'})
  for (let i=0;i<9;i++) await escape(start,[])
  assert.deepEqual(commands,[{pos:[48,62,-29],item:'cobblestone',stop_on:['hurt','death']}])
})

test('离开浅水格后，优先走向另一处岸边而不立即游回去', async () => {
  const start={dimension:'overworld',pos:[.8,63,.5],in_water:true,food:20}
  const next={...start,pos:[1.2,63,.5]}
  const dry={...start,pos:[1.5,64,-.5],in_water:false,on_ground:true}
  const reports=[next,dry], headings=[]
  const escape=createWaterEscape(async (action,body)=>{
    if (action==='status') return reports.shift()
    if (action==='get_block') {
      const [x,y,z]=body.pos
      const bank=z===0 && (x===0 || x===1) || x===1 && z===-1
      return {name:y<63 || y===63 && bank?'stone':y===63?'water':'air'}
    }
    assert.equal(action,'control')
    headings.push(body.yaw)
    return {}
  })
  assert.equal(await escape(start,[]),false)
  assert.equal(await escape(next,[]),true)
  assert.ok(headings[0]<0,'先游到相邻水格')
  assert.ok(Math.abs(headings[1])<.5,'进入相邻格后改向北岸')
})

for (const hasPick of [true,false]) test(`低血无食且掩体挡住骷髅时，从背敌侧开干燥上行出口（有镐=${hasPick}）`, async () => {
  const foe={id:6,name:'skeleton',dist:6,pos:[6.5,64,.5]}
  const status={alive:true,ready:true,dimension:'overworld',gamemode:'survival',on_ground:true,in_water:false,
    health:7.3,food:17,pos:[.5,64,.5],nearest_hostile:foe}
  const wall=new Set(['1,64,0','1,65,0','1,66,0','1,67,0','-1,64,0','-1,66,0'])
  const dug=[]
  const actor=actions({async call(name,body) {
    if (name==='status') return status
    if (name==='inventory') return {items:hasPick?[{name:'stone_pickaxe',count:1}]:[],armor:{}}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const solid=body.pos[1]<64 || wall.has(body.pos.join(','))
      return {name:solid?'stone':'air',diggable:solid}
    }
    if (name==='dig') {
      assert.equal(body.timeout,hasPick?5500:8500)
      dug.push(body.pos)
      wall.delete(body.pos.join(','))
      return {}
    }
    if (name==='move_to') {
      assert.deepEqual(body.pos,[-1,65,0])
      status.pos=[-.5,65,.5]
      return {pos:status.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.safety({recovering:true}),true)
  assert.deepEqual(dug,[[-1,66,0]])
  assert(wall.has('1,65,0'))
})

test('上岸后不会因低五格的僵尸持续打断进食', async () => {
  const enemy={id:5,name:'zombie',dist:5.1,pos:[.95,58,1.5]}
  const status={alive:true,ready:true,dimension:'overworld',gamemode:'survival',on_ground:true,in_water:false,
    health:9,food:17,pos:[.5,63,.5],nearest_hostile:enemy}
  const actor=actions({async call(name){
    if (name==='status') return status
    if (name==='inventory') return {items:[{name:'cooked_beef',count:2},{name:'diamond_sword',count:1}],armor:{}}
    if (name==='get_entities') return {entities:[enemy]}
    if (name==='get_block') return {name:'air'}
    assert.fail('已上岸，无需对沟底僵尸执行战斗动作：'+name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.safety(),false)
})

test('中立末影人低头绕行，确认被击中后撤离而不追击', async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const foe={id:9,name:'enderman',dist:3.6,pos:[4.1,64,.5]}
  const state={ready:true,alive:true,on_ground:true,pos:[.5,64,.5],dimension:'overworld',health:20,food:20,
    nearest_hostile:foe,held:{name:'diamond_sword'},pitch:0}
  const events=[], commands=[], logs=[]
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'diamond_sword',count:1}],armor:{}}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='events') return {events:events.filter(e=>e.seq>body.since),last_seq:events.length}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    commands.push([name,body])
    if (name==='control') return {pos:[-.2,64,.5]}
    if (name==='move_to') return {pos:state.pos}
    assert.fail(name)
  }},{},()=>{},message=>logs.push(message))
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(commands[0][0],'control')
  assert.ok(commands[0][1].pitch<-.6)
  assert.equal(commands[0][1].entity_id,undefined)
  now+=150
  state.health=18
  events.push({seq:1,t:now,type:'hurt',source_entity:{name:'enderman',id:9}})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.ok(logs.includes('持续撤离 enderman'))
  assert.ok(commands.length>1)
  assert.equal(commands.slice(1).some(([name,body])=>name==='move_to' && body.entity_id===9),false)
  foe.dist=19
  foe.pos=[19.5,64,.5]
  now+=1000
  assert.equal(await a.safety(),true)
  now+=3000
  assert.equal(await a.safety(),false)
  assert.ok(logs.includes('已脱离追击，恢复原任务'))
})

for (const health of [6,13.55]) test(`备料寻路时生命为 ${health}，提前避让可见末影人`, async () => {
  const foe={id:9,name:'enderman',dist:9.1,pos:[9.6,64,.5]}
  const state={ready:true,alive:true,on_ground:true,pos:[.5,64,.5],dimension:'overworld',health,food:20}
  let resolveMove
  let stopped=false
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[],offhand:{name:'shield'}}
    if (name==='get_entities') return {entities:body.types.includes('enderman') ? [foe] : []}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='move_to') {
      state.busy='move_to'
      state.nearest_hostile=foe
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('未中断移动')),1300)
        resolveMove=()=>{
          clearTimeout(timer)
          state.busy=null
          resolve({pos:state.pos,interrupted_by:'stop'})
        }
      })
    }
    if (name==='stop') { stopped=true; resolveMove(); return {} }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.explore(undefined,{rearmingWood:true}),{code:'movement_interrupted'})
  assert.equal(stopped,true)
})

test('僵尸猪灵只有在实际伤害 Bot 后才触发战斗', async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const foe={id:17,name:'zombified_piglin',dist:3.6,pos:[4.1,64,.5]}
  const state={ready:true,alive:true,on_ground:true,pos:[.5,64,.5],dimension:'the_nether',health:20,food:20,
    nearest_hostile:foe,held:{name:'diamond_sword'}}
  const events=[], commands=[]
  const actor=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'diamond_sword',count:1}],armor:{},offhand:{name:'shield'}}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='events') return {events:events.filter(event=>event.seq>body.since),last_seq:events.length}
    if (name==='get_block') return {name:'air'}
    commands.push([name,body])
    if (name==='move_to') return {pos:state.pos}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.safety(),false)
  assert.deepEqual(commands,[])
  now+=1100
  events.push({seq:1,t:now,type:'hurt',source_entity:{name:foe.name,id:foe.id}})
  assert.equal(await actor.safety(),true)
  assert.equal(commands[0][0],'move_to')
  assert.equal(commands[0][1].entity_id,foe.id)
})

test('穿金靴时普通猪灵保持中立，猪灵蛮兵和已经攻击的猪灵仍视为威胁', async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const piglin={id:7,name:'piglin'}, brute={id:8,name:'piglin_brute'}, events=[]
  const actor=actions({async call(name) {
    if (name==='status') return {dimension:'the_nether'}
    if (name==='inventory') return {items:[],armor:{feet:{name:'golden_boots'}}}
    assert.equal(name,'events')
    return {events,last_seq:events.length}
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.deepEqual(await actor.activeFoes([piglin,brute]),[brute])
  now+=700
  events.push({seq:1,t:now,type:'hurt',source_entity:piglin})
  assert.deepEqual(await actor.activeFoes([piglin,brute]),[piglin,brute])
})

test('有盾面对单个接近的僵尸时守位，近战格挡确认后才挥击', async t => {
  let now = 10000
  t.mock.method(Date,'now',()=>now)
  const foe = {id:9,name:'zombie',dist:8,pos:[8.5,64,.5]}
  const shield={name:'shield',durability_used:0}
  const status = {ready:true,alive:true,on_ground:true,dimension:'overworld',time_of_day:6000,offhand:shield,
    pos:[.5,64,.5],health:12.43,food:17,nearest_hostile:foe,held:{name:'diamond_sword'}}
  const mutations = []
  const a = actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[{name:'diamond_sword',count:1}],offhand:shield}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    mutations.push([name,body])
    if (name==='posture') status.blocking=body.shield
    return {hits:[]}
  }},{},()=>{},()=>{},async()=>1)
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(mutations.map(([name])=>name),['look','posture'])
  assert.equal(mutations[1][1].shield,true)
  now += 900
  foe.dist=2.4
  foe.pos=[2.9,64,.5]
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(mutations.slice(2).map(([name])=>name),['look'])
  assert.equal(status.blocking,true)
  now+=300
  shield.durability_used++
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(mutations.slice(3).map(([name])=>name),['posture','look','control'])
  assert.equal(mutations[3][1].shield,false)
  assert.equal(mutations[5][1].hit,true)
})

test('短暂格挡后靠近弓手，在同一轮确认距离并反击', async t => {
  let now=10000, approached=false, struck=false
  t.mock.method(Date,'now',()=>now)
  const foe={id:8,name:'skeleton',dist:6,pos:[.5,64,6.5]}
  const shield={name:'shield',durability_used:0}
  const status={ready:true,alive:true,dimension:'overworld',gamemode:'survival',pos:[.5,64,.5],
    on_ground:true,yaw:Math.PI,health:20,food:20,offhand:shield,nearest_hostile:foe,
    held:{name:'diamond_sword'}}
  const a=actions({call:async(name,body)=>{
    if(name==='status') return {...status}
    if(name==='inventory') return {items:[{name:'diamond_sword',count:1}],offhand:shield}
    if(name==='get_block') return {name:'air'}
    if(name==='get_entities') return {entities:[foe]}
    if(name==='look') return {}
    if(name==='posture') {status.blocking=body.shield; return {}}
    if(name==='move_to') {
      assert.equal(body.entity_id,8)
      approached=true
      status.pos=[.5,64,4.1]
      foe.dist=2.4
      return {dist:2.4}
    }
    if(name==='control') {assert.equal(body.hit,true); struck=true; return {hits:[{entity:foe}]}}
    assert.fail(name)
  }},{},()=>{},()=>{},async()=>1)
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(status.blocking,true)
  assert.equal(approached,false)
  now+=1300
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(approached,true)
  assert.equal(struck,true)
  assert.equal(status.blocking,false)
})
test('空背包到木镐和石镐沿用同一个阶段判断', async () => {
  const empty = scenario({})
  assert.equal(await empty.next(), 'gather_wood')
  assert.deepEqual(empty.operations, [['gather', 'wood']])
  const wood = scenario({ oak_log: 12, wooden_axe: 1 })
  assert.equal(await wood.next(), 'wood_tools')
  assert.ok(wood.operations.some((op) => op[1] === 'wooden_pickaxe'))
  const bench = scenario({ crafting_table: 1, spruce_planks: 3, stick: 2, wooden_axe: 1 })
  assert.equal(await bench.next(), 'wood_tools')
  assert.ok(bench.operations.some(op => op[0] === 'craft' && op[1] === 'wooden_pickaxe'))
  const stone = scenario({ wooden_pickaxe: 1, cobblestone: 3 })
  await stone.next()
  assert.ok(stone.operations.some((op) => op[1] === 'stone_pickaxe'))
})
test('补煤、熔铁、装备和钻石后资格来自实际背包', async () => {
  const tools = { stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stick: 6, oak_planks: 10 }
  const coal = scenario({ ...tools, raw_iron: 3 })
  await coal.next()
  assert.deepEqual(coal.operations, [['gather', 'coal']])
  const iron = scenario({ ...tools, coal: 3, raw_iron: 3 })
  await iron.next()
  assert.deepEqual(iron.operations, [['smelt', 'raw_iron', 'coal']])
  const pick = scenario({ ...tools, iron_ingot: 3, coal: 4 })
  await pick.next()
  assert.ok(pick.operations.some((op) => op[1] === 'iron_pickaxe'))
  const diamond = scenario({ ...tools, diamond_pickaxe: 1, diamond_sword: 1, bucket: 1, coal: 4, torch: 12 })
  for (const [k, type] of Object.entries({
    head: 'helmet',
    chest: 'chestplate',
    legs: 'leggings',
    feet: 'boots',
  }))
    diamond.a.inventory.armor[k] = { name: 'diamond_' + type }
  diamond.a.inventory.offhand = { name: 'shield' }
  const count = diamond.a.count
  let diamonds = 0
  diamond.a.count = (n) => (n === 'diamond' ? diamonds : count(n))
  diamond.m.diamonds = 10
  assert.equal(strategy(diamond.a, diamond.m).stage().name, 'find_diamond')
  diamonds = 9
  diamond.a.gather = async (k) => {
    assert.equal(k, 'diamond')
    diamonds++
  }
  diamond.m.diamonds = 9
  await diamond.next()
  assert.equal(diamond.m.diamonds, 10)
  assert.equal(strategy(diamond.a, diamond.m).stage().name, 'supply_base')
  diamond.a.count = (n) => n === 'lapis_lazuli' ? 9 : n === 'diamond' ? diamonds : count(n)
  diamond.a.gather = async (k) => diamond.operations.push(['gather', k])
  assert.equal(await diamond.next(), '回基地前采集青金石 9/10')
  assert.deepEqual(diamond.operations, [['gather', 'lapis']])
  diamond.operations.length = 0
  diamond.a.count = n => n === 'lapis_lazuli' ? 10 : n === 'diamond' ? diamonds : count(n)
  diamond.a.here = () => [0,-35,0]
  diamond.a.move = async (pos,range)=>diamond.operations.push(['move',pos,range])
  assert.equal(await diamond.next(), '基地补给与施工')
  assert.deepEqual(diamond.operations,[['move',[0,64,0],3]])
})

test('云杉林地下遇到灰化土顶时可以挖台阶出地面',async()=>{
  let pos=[.5,74,.5]
  const world=new Map([['1,74,0','dirt'],['1,75,0','podzol'],['0,76,0','podzol']])
  const digs=[]
  const a=actions({async call(name,body){
    if(name==='status') return {ready:true,alive:true,on_ground:true,dimension:'overworld',pos,health:20}
    if(name==='inventory') return {items:[]}
    if(name==='get_entities') return {entities:[]}
    if(name==='get_block') {
      const block=world.get(body.pos.join(','))
      return {name:block||'air',pos:body.pos,diggable:!!block}
    }
    if(name==='dig') {
      digs.push(body.pos)
      world.delete(body.pos.join(','))
      return {dug:'podzol'}
    }
    if(name==='move_to') return {pos:pos=[1.5,75,.5]}
    assert.fail(name)
  }},{},()=>{})
  await a.refresh()
  assert.equal(await a.stair(75,{toward:[1,75,0],handSoftOnly:true,exploreIfBlocked:false}),true)
  assert.deepEqual(digs,[[0,76,0],[1,75,0]])
})

test('脚下是浅水但状态未报入水时，可以垫一格后开出上行台阶', async () => {
  let position=[.5,40,.5]
  const cells=new Map([['0,40,0','water'],['1,40,0','water'],['1,39,0','stone'],
    ['1,41,0','iron_ore'],['0,42,0','air'],['1,42,0','air']])
  const commands=[]
  const a=actions({call:async (endpoint,body)=>{
    if (endpoint==='status') return {ready:true,alive:true,dimension:'overworld',health:20,
      pos:position,on_ground:true,in_water:false,held:{name:'iron_pickaxe'}}
    if (endpoint==='inventory') return {items:[{name:'iron_pickaxe',count:1},{name:'dirt',count:2}]}
    if (endpoint==='get_entities') return {entities:[]}
    const key=body.pos.join(',')
    if (endpoint==='get_block') {
      const name=cells.get(key) ?? 'bedrock'
      return {name,pos:body.pos,diggable:name==='iron_ore'}
    }
    commands.push([endpoint,key])
    if (endpoint==='place') cells.set(key,body.item)
    else if (endpoint==='dig') cells.set(key,'air')
    else if (endpoint==='move_to') position=[1.5,41,.5]
    else assert.fail(endpoint)
    return {}
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.stair(41,{exploreIfBlocked:false}),false)
  assert.equal(await a.stair(41,{exploreIfBlocked:false,allowWaterStep:true}),true)
  assert.deepEqual(commands,[['place','1,40,0'],['dig','1,41,0'],['move_to','1,41,0']])
})

for (const cuts of [1,2,3]) test(`空手回收时清除一级上坡所需的普通石头（${cuts} 块）`, async () => {
  let position=[.5,55,.5]
  const rocks=new Set(['1,57,0','1,56,0','0,57,0'].slice(0,cuts))
  const commands=[]
  const a=actions({call:async (endpoint,body)=>{
    if (endpoint==='status') return {ready:true,alive:true,dimension:'overworld',health:cuts===3?7.3:20,
      pos:position,on_ground:true,in_water:false}
    if (endpoint==='inventory') return {items:[]}
    if (endpoint==='get_entities') return {entities:[]}
    const key=body.pos.join(',')
    if (endpoint==='get_block') {
      const name=rocks.has(key) ? 'stone' :
        ({'1,55,0':'stone','1,56,0':'air','1,57,0':'air','0,57,0':'air'})[key] ?? 'bedrock'
      return {name,pos:body.pos,diggable:name==='stone'}
    }
    commands.push([endpoint,key])
    if (endpoint==='dig') rocks.delete(key)
    else if (endpoint==='move_to') position=[1.5,56,.5]
    else assert.fail(endpoint)
    return {}
  }},{},()=>{},()=>{})
  await a.refresh()
  const options={exploreIfBlocked:false,handSoftOnly:true}
  assert.equal(await a.stair(56,options),false)
  assert.equal(await a.stair(56,{...options,handClearStone:true}),true)
  const expected=[...(cuts===3?[['dig','0,57,0']]:[]),['dig','1,57,0'],
    ...(cuts>=2?[['dig','1,56,0']]:[]),['move_to','1,56,0']]
  assert.deepEqual(commands,expected)
})

test('台阶区分侧壁碎石、正上方落石和尖滴水石', async () => {
  for (const [wall,roof,hazard] of [
    ['stone','stone',false], ['pointed_dripstone','stone',true],
    ['gravel','stone',false], ['stone','gravel',true],
  ]) {
    const origin=[0.5,19,0.5], stand=[1,18,0], cut=[]
    let position=origin
    const cells=new Map([
      ['1,20,0','andesite'],['1,19,0','andesite'],['1,18,0','dripstone_block'],
      ['1,17,0','stone'],['2,18,0',wall],['1,21,0',roof],
    ])
    const a=actions({call:async (action,body)=>{
      switch (action) {
        case 'status': return {ready:true,alive:true,dimension:'overworld',health:20,pos:position,held:{name:'diamond_pickaxe'}}
        case 'inventory': return {items:[{name:'diamond_pickaxe',count:1}]}
        case 'get_entities': return {entities:[]}
        case 'get_block': {
          const name=cells.get(body.pos.join(',')) || 'bedrock'
          return {name,pos:body.pos,diggable:name!=='bedrock'}
        }
        case 'dig':
          assert.deepEqual(body.stop_on,['hurt','death'])
          cut.push(body.pos)
          return {}
        case 'move_to':
          assert.deepEqual(body.pos,stand)
          position=[1.5,18,0.5]
          return {}
        default: assert.fail(action)
      }
    }},{},()=>{},()=>{})
    await a.refresh()
    assert.equal(await a.stair(11),!hazard)
    assert.deepEqual(cut,hazard?[]:[[1,20,0],[1,19,0],[1,18,0]])
    assert.deepEqual(position,hazard?origin:[1.5,18,0.5])
  }
})

for (const layer of ['snow','powder_snow']) test(`临时掩体上行检查 ${layer}，只允许清理可挖的积雪层`, async () => {
  const origin=[-54.5,65,-28.6], goal=[-56,66,-29], digs=[]
  let pos=origin
  const cells=new Map([['-55,67,-29','grass_block'],['-56,65,-29','dirt'],
    ['-56,66,-29','grass_block'],['-56,67,-29',layer]])
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,health:15,food:17,ready:true,alive:true,dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') {
      const block=cells.get(body.pos.join(',')) || 'air'
      return {name:block,pos:body.pos,diggable:block!=='air'}
    }
    if (name==='dig') {digs.push(body.pos); cells.delete(body.pos.join(',')); return {}}
    if (name==='move_to') {
      assert.deepEqual(body.pos,goal)
      pos=[-55.5,66,-28.5]
      return {pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.stair(66,{exploreIfBlocked:false,handSoftOnly:true}),layer==='snow')
  assert.deepEqual(digs,layer==='snow'?[[-55,67,-29],[-56,67,-29],[-56,66,-29]]:[])
})

for (const pick of [null,'wooden_pickaxe','stone_pickaxe'])
test(`台阶凿铜矿前核对镐的等级（${pick ?? '空手'}）`, async () => {
  const ore=[83,32,-80], goal=[83,31,-81], floor=[83,30,-81], digs=[]
  let pos=[83.5,30,-79.5]
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,health:16,food:16,ready:true,alive:true,dimension:'overworld',on_ground:true,
      held:pick?{name:pick}:null}
    if (name==='inventory') return {items:pick?[{name:pick,count:1}]:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') {
      const key=body.pos.join(',')
      const block=key===ore.join(',')?'copper_ore':key===floor.join(',')?'stone':'air'
      return {name:block,pos:body.pos,diggable:block!=='air',harvest_tool_ok:true}
    }
    if (name==='dig') {digs.push(body.pos);return {}}
    if (name==='move_to') {assert.deepEqual(body.pos,goal);pos=[83.5,31,-80.5];return {pos}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  const eligible=pick==='stone_pickaxe'
  assert.equal(await a.stair(76,{exploreIfBlocked:false}),eligible)
  assert.deepEqual(digs,eligible?[ore]:[])
})

for (const [y,headOpen] of [[30,false],[60,false],[60,true],[82,true]])
test(`地下缺粮时，Y${y} ${headOpen?'凿开一格后仍有岩顶':'头顶铜矿凿不动'}便走两格外的干燥落脚点`, async () => {
  const start=[83.5,y,-79.5], goal=[83,y,-82], moves=[]
  let pos=start
  const air=new Set(['83,30,-80','83,31,-80','83,29,-81','83,30,-81','83,31,-81',
    '83,30,-82','83,31,-82','83,32,-82'])
  if (headOpen) for (const key of ['83,32,-80','82,30,-80','84,30,-80','83,30,-79']) air.add(key)
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,health:16,food:16,ready:true,alive:true,dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_block') {
      const [x,blockY,z]=body.pos
      const key=[x,blockY-y+30,z].join(',')
      const name=air.has(key)?'air':key==='83,32,-80'?'copper_ore':'stone'
      return {name,pos:body.pos,diggable:name!=='air',harvest_tool_ok:true}
    }
    if (name==='move_to') {moves.push(body.pos);pos=[83.5,y,-81.5];return {pos}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food(),true)
  assert.deepEqual(moves,[goal])
})

test('床还缺羊毛时，备粮优先选距离相近的羊并捡回羊肉和羊毛', async () => {
  const pos=[150.5,69,477.5]
  const pig={id:7,name:'pig',dist:3,pos:[153.5,69,477.5]}
  const sheep={id:8,name:'sheep',dist:5,pos:[155.5,69,477.5]}
  const steps=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,health:20,food:20,ready:true,alive:true,dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[{name:'stone_sword',count:1},{name:'white_wool',count:1}]}
    if (name==='get_entities') return {entities:body.types.includes('item')?[
      {id:9,item:'minecraft:muttonx1',pos:sheep.pos,dist:3},
      {id:10,item:'minecraft:white_woolx1',pos:sheep.pos,dist:4}]:[pig,sheep]}
    if (name==='attack'||name==='move_to') {steps.push([name,body.entity_id]);return {}}
    assert.fail(name)
  }},{needed:'bed'},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({stock:8}),true)
  assert.deepEqual(steps,[['attack',8],['move_to',9],['move_to',10]])
})

test('低血找食物分段走，寻路超时但确实接近时保留目标', async () => {
  const target=[34.8,96,-45.4]
  const state={pos:[-7.9,99,-42.6],health:4.73,food:11,ready:true,alive:true,
    dimension:'overworld',on_ground:true}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'stone_sword',count:1}]}
    if (name==='get_entities') return {entities:body.types.includes('sheep')?
      [{id:15,name:'sheep',pos:target,dist:target[0]-state.pos[0]}]:[]}
    if (name==='move_to') {
      moves.push(body)
      state.pos=[state.pos[0]+7,99,-42.6]
      throw Object.assign(Error('有实际位移但超时'),{code:'timeout'})
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({stock:8,searchRadius:48}),true)
  assert.equal(await a.food({stock:8,searchRadius:48}),true)
  assert.deepEqual(moves,Array(2).fill({pos:target,range:5,timeout:3200,allow_partial:true,stop_on:['hurt','death']}))
})

test('补食攻击零命中且无掉落时换猎物，短时间不反复追原目标', async () => {
  const state={pos:[.5,72,.5],health:20,food:20,ready:true,alive:true,dimension:'overworld',on_ground:true}
  const targets=[{id:1,name:'pig',pos:[2,78,2],dist:6.5},{id:2,name:'pig',pos:[7,74,2],dist:7}]
  const attacks=[]
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'iron_sword',count:1}]}
    if (name==='get_entities') return {entities:body.types.includes('item')?[]:targets}
    if (name==='attack') {
      attacks.push(body.entity_id)
      return {hits:body.entity_id===1?0:1,killed:false}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({stock:8,batch:true}),true)
  assert.equal(await a.food({stock:8,batch:true}),true)
  assert.deepEqual(attacks,[1,2,2])
})

function leatherHuntFixture() {
  const bot={pos:[.5,64,.5],ready:true,alive:true,dimension:'overworld',on_ground:true,health:20,food:20}
  const world={cows:[],drops:[],actions:[],empty:2,leather:0}
  const a=actions({async call(name,body) {
    if (name==='status') return {...bot}
    if (name==='inventory') return {empty_slots:world.empty,items:[{name:'iron_sword',count:1},
      ...(world.leather ? [{name:'leather',count:world.leather}] : [])]}
    if (name==='get_entities') {
      if (body.types.includes('item')) return {entities:world.drops}
      if (body.types.includes('hostile')) return {entities:[]}
      return {entities:world.cows.map(cow=>({...cow,dist:Math.hypot(...cow.pos.map((v,i)=>v-bot.pos[i]))}))
        .filter(cow=>cow.dist<=body.radius).sort((left,right)=>left.dist-right.dist)}
    }
    if (name==='get_block') return {name:body.pos[1]<64?'grass_block':'air'}
    if (name==='move_to' || name==='attack') {
      world.actions.push([name,body])
      return world.act(name,body)
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  return {bot,world,a}
}

test('书本猎牛在 64 格外跟随当前实体，短步受阻换目标',async () => {
  const {bot,world,a}=leatherHuntFixture()
  world.cows=[{id:1,name:'cow',pos:[80.5,64,.5]},{id:2,name:'cow',pos:[92.5,64,.5]}]
  world.act=(name,body)=>{
    assert.equal(name,'move_to')
    assert.equal(body.allow_partial,true)
    assert.ok(body.timeout<=4000)
    if (body.entity_id===1) throw Object.assign(Error('unreachable'),{code:'path_not_found'})
    assert.equal(body.entity_id,2)
    bot.pos=[bot.pos[0]+7,64,.5]
    return {}
  }
  await a.refresh()
  for (let i=0;i<2;i++) {
    assert.equal(await a.food({leather:true,searchRadius:128,exploreIfMissing:false}),true)
    world.cows[1].pos=[95.5,64,1.5]
  }
  assert.deepEqual(world.actions.map(entry=>entry[1].entity_id),[1,2,2])
})

test('书本猎牛跳过墙后目标，只认捡进背包的皮革',async () => {
  const {world,a}=leatherHuntFixture()
  const pen=[2.5,64,.5]
  world.cows=[{id:1,name:'cow',pos:[1.5,64,.5]},{id:2,name:'cow',pos:pen}]
  world.act=(name,body)=>{
    if (name==='attack') {
      assert.equal(body.chase,false)
      if (body.entity_id===1) return {stop_reason:'blocked_by_wall',hits:0,killed:false}
      world.cows=[]
      world.drops=[{id:3,item:'minecraft:beefx1',pos:pen,dist:2},
        {id:4,item:'minecraft:leatherx1',pos:pen,dist:2}]
      return {hits:1,killed:true}
    }
    assert.equal(body.entity_id,4)
    world.leather=1
    return {}
  }
  await a.refresh()
  assert.equal(await a.food({leather:true,searchRadius:64,exploreIfMissing:false}),true)
  assert.equal(a.count('leather'),1)
  assert.deepEqual(world.actions.map(entry=>entry[1].entity_id),[1,2,4])
})

test('牛仅掉牛肉时不计实收，背包满时不浪费目标',async () => {
  const {world,a}=leatherHuntFixture()
  const pos=[1.5,64,.5]
  world.cows=[{id:1,name:'cow',pos}]
  world.act=(name)=>{
    assert.equal(name,'attack')
    world.drops=[{id:2,item:'minecraft:beefx1',pos,dist:1}]
    return {hits:1,killed:true}
  }
  world.empty=0
  await a.refresh()
  assert.equal(await a.food({leather:true,exploreIfMissing:false}),false)
  assert.equal(world.actions.length,0)
  world.empty=1
  await a.refresh()
  assert.equal(await a.food({leather:true,exploreIfMissing:false}),false)
  assert.equal(world.actions.length,1)
  assert.equal(a.count('leather'),0)
})

test('猎牛后延迟出现的皮革优先，掉落实体消失也核验背包',async () => {
  const {world,a}=leatherHuntFixture()
  world.drops=[{id:4,item:'minecraft:leatherx1',pos:[1.5,64,.5],dist:1}]
  world.act=(name,body)=>{
    assert.equal(name,'move_to')
    assert.equal(body.entity_id,4)
    world.drops=[]
    throw Object.assign(Error('entity gone'),{code:'no_such_entity'})
  }
  await a.refresh()
  assert.equal(await a.food({leather:true,exploreIfMissing:false}),false)
  assert.equal(a.count('leather'),0)
  assert.equal(world.actions.length,1)
})

test('施工备粮绕开低处猎物，原地击杀且不追下水槽的掉落', async () => {
  const pos=[59.5,69,94.5], attacks=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,health:20,food:20,ready:true,alive:true,dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[{name:'diamond_sword',count:1}]}
    if (name==='get_entities') return {entities:body.types.includes('item')?
      [{id:8,item:'minecraft:porkchopx1',pos:[58,65,94.5],dist:4.3}]:[
        {id:1,name:'pig',pos:[59.5,65,94.5],dist:4},
        {id:2,name:'pig',pos:[57,69,94.5],dist:2.5},
      ]}
    if (name==='attack') {attacks.push(body);return {}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({stock:8,searchRadius:24,dryHunt:true}),true)
  assert.deepEqual(attacks,[{entity_id:2,timeout:1600,chase:false,stop_on:['hurt','death']}])
})

test('出矿后缺粮，附近有兔子但没有武器时先用可用材料做木剑', async () => {
  const pos=[88.5,105,-66.5], table=[89,105,-67], rabbit={name:'rabbit',dist:16,pos:[104.5,105,-66.5]}
  const items=[{name:'oak_planks',count:2},{name:'stick',count:1}], recipes=[]
  let tablePlaced=true
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,health:15.65,food:15,ready:true,alive:true,dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items}
    if (name==='get_entities') return {entities:body.types.includes('rabbit')?[rabbit]:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_block') return {name:tablePlaced && body.pos.join(',')===table.join(',')?'crafting_table':'air'}
    if (name==='craft') {recipes.push(body.item);items.push({name:body.item,count:1});return {}}
    if (name==='dig') {tablePlaced=false;items.push({name:'crafting_table',count:1});return {}}
    assert.fail(name)
  }},{crafting_table:table},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food(),true)
  assert.deepEqual(recipes,['wooden_sword'])
})

for (const hasFurnace of [false,true]) test(hasFurnace ?
  '饱食 12 且熔炉就在手边，仍优先烹饪兔肉' :
  '饱食 12 且做不了熔炉时，先吃手边兔肉避免为一份食物远行', async () => {
  const furnace=[1,64,0]
  const memory=hasFurnace?{furnace}:{crafting_table:[60,64,0]}
  const commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {pos:[.5,64,.5],health:20,food:12,ready:true,alive:true,
      dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[{name:'rabbit',count:1},{name:'spruce_planks',count:1},
      {name:'cobblestone',count:47}]}
    if (name==='get_block') return {name:'furnace'}
    if (name==='window/view') return {sections:{input:[],fuel:[],output:[]},info:{burning:false}}
    commands.push([name,body])
    if (name==='use_item' || name==='window/act') return {}
    assert.fail(name)
  }},memory,()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({stock:6}),true)
  assert.deepEqual(commands,hasFurnace?[['window/act',{target:{pos:furnace},ops:[
    {op:'put',item:'rabbit',count:1,to:'input'},{op:'put',item:'spruce_planks',count:1,to:'fuel'},
  ]}]]:[['use_item',{item:'rabbit',stop_on:['hurt','death']}]])
})

test('没有镐时也能挖开最后一层草方块离开矿道', async () => {
  let pos=[79.5,101,-66.5]
  const blocks=new Map([['79,100,-67','stone'],['79,103,-67','grass_block'],
    ['79,101,-66','stone'],['79,102,-66','dirt'],['79,103,-66','grass_block']])
  const digs=[], moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,health:15.65,food:15,ready:true,alive:true,dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_block') {
      const name=blocks.get(body.pos.join(',')) || 'air'
      return {name,pos:body.pos,diggable:name!=='air'}
    }
    if (name==='dig') {digs.push(body.pos);blocks.delete(body.pos.join(','));return {}}
    if (name==='move_to') {moves.push(body.pos);pos=[79.5,102,-65.5];return {pos}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food(),true)
  assert.deepEqual(moves,[[79,102,-66]])
  assert.deepEqual(digs,[[79,103,-67],[79,103,-66],[79,102,-66]])
})

test('无镐从山体内上行时，用附近开阔高度优先选择较低的坡侧', async () => {
  let pos=[75.5,84,-79.5]
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,health:15.65,food:16,ready:true,alive:true,dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const name=x===75 && (z===-80 && (y===84 || y===85) || z===-92 && y>=96)?'air':'stone'
      return {name,pos:body.pos,diggable:name!=='air',sky_light:name==='air'?15:0}
    }
    if (name==='dig') return {}
    if (name==='move_to') {moves.push(body.pos);pos=[75.5,85,-80.5];return {pos}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food(),true)
  assert.deepEqual(moves,[[75,85,-81]])
})

test('黑曜石阶段跳过深处直线目标，在同层安全站位放水并确认收回', async () => {
  const lava=[2,63,0], water=[3,64,0], stand=[4,64,0], deep=[1,4,0]
  const start=[0,64,0], locations=[]
  let position=start, poured=false, converted=false
  const m={anchor:start,nether:{bedVerified:true,bedDoorClosed:true}}
  const a={
    status:{dimension:'overworld',pos:[.5,64,.5]},
    here:()=>position,
    count:name=>Number(name==='water_bucket' && !poured),
    tool:kind=>kind==='pickaxe'?'diamond_pickaxe':undefined,
    find:async ([name])=>name==='obsidian' ? [{pos:deep}] : [{pos:lava}],
    block:async pos=>{
      if (pos.join(',')===lava.join(',')) return converted ? {name:'obsidian'} : {name:'lava',properties:{level:0}}
      if (pos[1]===63) return {name:'stone'}
      if (pos.join(',')===water.join(',') && poured) return {name:'water',properties:{level:0}}
      return {name:'air'}
    },
    move:async pos=>{ locations.push(pos); position=pos; a.status.pos=[pos[0]+.5,pos[1],pos[2]+.5] },
    call:async (name,body)=>{
      assert.equal(name,'interact')
      assert.deepEqual(body,{item:poured?'bucket':'water_bucket',pos:water,stop_on:['hurt','death']})
      poured=!poured
      if (poured) converted=true
      return {target:water}
    },
    refresh:async ()=>{},
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(await step(),'一次采齐附魔台和门框黑曜石 0/14')
  assert.deepEqual(locations,[stand])
  assert.deepEqual(m.nether.waterPlaced.pos,water)
  assert.equal(poured,true)
  await step()
  assert.equal(poured,false)
  assert.equal(m.nether.waterPlaced,undefined)
})

test('Y11 深坑可沿干燥台阶追踪不同层的暴露岩浆源，首个源被水隔开时换岸', async () => {
  const start=[0,11,0], sources=[[14,22,0],[-14,23,0]]
  let position=start, flooded=true, placedWater
  const air=new Set([start.join(','),'0,12,0','0,13,0'])
  const digs=[],moves=[]
  const a={here:()=>position,status:{dimension:'overworld',on_ground:true,health:20},
    count:name=>Number(name==='water_bucket'),tool:()=> 'diamond_pickaxe',
    find:async ([name])=>name==='lava' ? sources.map(pos=>({pos})) : [],
    block:async pos=>{
      if (placedWater?.join(',')===pos.join(',')) return {name:'water',properties:{level:0}}
      if (sources.some(p=>p.join(',')===pos.join(','))) return {name:'lava',properties:{level:0}}
      if (flooded && pos[0]===1) return {name:'water'}
      return air.has(pos.join(',')) ? {name:'air'} : {name:'stone',diggable:true}
    },
    call:async (name,body)=>{
      if (name==='interact') {
        assert.equal(body.item,'water_bucket')
        assert.deepEqual(body.pos,[-13,24,0])
        assert.ok(air.has('-14,24,0'))
        placedWater=body.pos
        return {target:placedWater}
      }
      assert.equal(name,'dig');digs.push(body.pos);air.add(body.pos.join(','));return {}
    },
    move:async pos=>{moves.push(pos);position=pos},refresh:async()=>{},explore:async()=>{},stair:async()=>false,
  }
  const m={anchor:start,nether:{bedVerified:true,bedDoorClosed:true,lavaAdvancement:true}}
  const next=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  for(let i=0;i<7 && !moves.length;i++) await next()
  assert.ok(moves.length)
  assert.ok(moves.every(p=>p[0]<=0))
  flooded=false
  for(let i=0;i<4;i++) await next()
  assert.ok(position[0]<0)
  assert.ok(position[1]>11)
  for (let i=0;i<32 && !placedWater;i++) await next()
  assert.deepEqual(m.nether.waterPlaced?.lava,sources[1])
  assert.ok(digs.every(p=>p[0]<=0))
  let previous=start
  for (const p of moves) {
    assert.equal(Math.abs(p[0]-previous[0])+Math.abs(p[2]-previous[2]),1)
    assert.ok(Math.abs(p[1]-previous[1])<=1)
    previous=p
  }
})

for (const current of ['lava','stone']) test('黑曜石同层探路重复失败后，只向复核过的深层岩浆源下探 '+current, async () => {
  const origin=[0,11,0], source=[12,-56,0], steps=[]
  const m={anchor:[0,74,0],hutSkipped:true,nether:{lavaAdvancement:true}}
  const a={here:()=>origin,status:{dimension:'overworld',on_ground:true,health:20,pos:origin},
    count:n=>n==='obsidian'?3:Number(n==='water_bucket'),tool:()=> 'diamond_pickaxe',find:async types=>types.includes('lava')?[{pos:source}]:[],
    block:async pos=>({name:pos.every((value,index)=>value===source[index])?current:'stone',properties:{level:0}}),
    stair:async (height,options)=>{steps.push([height,options]);return true},explore:async()=>false,
  }
  for (let attempt=0;attempt<6;attempt++) await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(steps,current==='lava' ? [[-50,{toward:[6,-50,0],exploreIfBlocked:false,avoidBacktrack:true}]] : [])
})

test('新黑曜石矿道重复无进展时，从当前已走脚位出洞再复用采集路线', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-quarry-recovery-'))
  const journal=path.join(dir,'return.jsonl'), previous=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL=journal
  t.after(()=>{
    if (previous===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=previous
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const stepOut=[1,12,0], origin=[0,11,0], collected=[80,-49,0]
  const status=pos=>({kind:'status',dimension:'overworld',pos})
  fs.writeFileSync(journal,[
    {kind:'action',endpoint:'dig',body:{pos:collected},result:{dug:'obsidian'}},
    status([80,-48,0]),status([80,74,0]),status(stepOut),status(origin),
  ].map(entry=>JSON.stringify(entry)).join('\n'))
  let position=origin
  const received=[]
  const m={anchor:[0,74,0],hutSkipped:true,nether:{lavaAdvancement:true}}
  const a={here:()=>position,status:{dimension:'overworld',on_ground:true,health:20,pos:origin},
    count:n=>n==='obsidian'?3:Number(n==='water_bucket'),tool:()=> 'diamond_pickaxe',find:async()=>[],
    block:async ([x,y,z])=>({name:x===1 && z===0 && (y===12 || y===13)?'air':'stone'}),
    stair:async()=>false,explore:async()=>false,refresh:async()=>{},
    call:async(endpoint,body)=>{assert.equal(endpoint,'move_to');received.push(body.pos);position=body.pos;return {}},
  }
  let stage
  for (let attempt=0;attempt<12;attempt++) stage=await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(stage,'先沿实测脚位离开陷入循环的矿道')
  assert.deepEqual(received,[stepOut])
})

for (const blockedLip of [false,true]) test('岩浆岸直线有落差时从干地侧移，近岸有水则换同一源的岸面 '+blockedLip, async () => {
  const origin=[0,11,0],lava=[4,10,0],m={anchor:origin,nether:{lavaAdvancement:true}}
  const terrain=new Map(),moves=[],banks=[]
  let position=origin,pour
  const set=(pos,name)=>terrain.set(pos.join(','),name)
  for (const pos of [origin,[0,12,0],[0,13,0],[1,10,0],[0,10,-1],[0,11,-1],[0,12,-1]]) set(pos,'air')
  set([1,9,0],'lava');set(lava,'lava')
  if (blockedLip) set([3,12,1],'water')
  const a={here:()=>position,status:{dimension:'overworld',on_ground:true,health:20},count:n=>Number(n==='water_bucket'),
    tool:()=> 'diamond_pickaxe', find:async ([type])=>type==='lava'?[{pos:lava}]:[],
    block:async pos=>{const name=terrain.get(pos.join(',')) || 'stone';return {name,diggable:name==='stone',properties:{level:0}}},
    move:async pos=>{if (pos.join(',')!==position.join(',')) moves.push(pos);position=pos},
    refresh:async()=>{},explore:async()=>{},stair:async()=>false,
    call:async (endpoint,body)=>{
      if (endpoint==='interact') {set(body.pos,'water');pour=body.pos;return {target:pour}}
      assert.equal(endpoint,'dig')
      assert.notDeepEqual(body.pos,[1,9,0]);assert.notDeepEqual(body.pos,lava)
      set(body.pos,'air');return {}
    }}
  for(let i=0;i<45 && !pour;i++) await expeditionStep(a,m,()=>{},{env:{},log(line){
    if (line.startsWith('沿安全台阶勘探')) banks.push(line)
  }})
  assert.deepEqual(m.nether.waterPlaced?.lava,lava)
  assert.ok(moves.length)
  assert.ok(moves.every(p=>p.join(',')!=='1,11,0'))
  if (blockedLip) {assert.ok(new Set(banks).size>=2);assert.notDeepEqual(pour,[3,11,0])}
})

for (const wet of [false,true]) test('矿道能开挖干燥黏土，后方蓄水时保留黏土 '+wet,async()=>{
  const origin=[0,0,0],step=[-1,0,0],digs=[]
  let pos=origin
  const a={here:()=>pos,status:{on_ground:true},tool:()=> 'diamond_pickaxe',refresh:async()=>{},
    move:async p=>{pos=p},
    block:async p=>({name:p.join(',')===step.join(',') && !digs.length ? 'clay' :
      wet && p.join(',')==='-2,0,0' ? 'water' : p[1]<0 ? 'stone' : 'air',diggable:true}),
    call:async (name,body)=>{assert.equal(name,'dig');digs.push(body.pos);return {}}}
  assert.equal(await cutReturnPassage(a,step,()=>{},'test',{exactStep:step}),!wet)
  assert.deepEqual(digs,wet ? [] : [step])
})

test('岩浆岸还很远且直路受阻时先走已核实的上台阶，死路不会反复走回',async()=>{
  const origin=[0,0,0],lava=[0,-21,16],ledge=[0,1,1],moves=[],starts=[]
  let pos=origin
  const clear=new Set(['0,0,0','0,1,0','0,2,0','0,1,1','0,2,1'])
  const a={here:()=>pos,status:{dimension:'overworld',on_ground:true,health:20},
    count:name=>Number(name==='water_bucket'),tool:()=> 'diamond_pickaxe',
    find:async ([name])=>name==='lava'?[{pos:lava}]:[],refresh:async()=>{},stair:async()=>false,explore:async()=>{},
    block:async p=>{
      const name=p.join(',')===lava.join(',')?'lava':clear.has(p.join(','))?'air':p[1]<-17?'stone':'bedrock'
      return {name,diggable:name==='stone',properties:{level:0}}
    },
    call:async()=>assert.fail('唯一可用的侧向台阶无需挖掘'),move:async p=>{moves.push(p);pos=p}}
  const m={anchor:origin,nether:{lavaAdvancement:true}}
  for(let i=0;i<12;i++) await expeditionStep(a,m,()=>{},{env:{},log(line){
    if (line.startsWith('沿安全台阶勘探')) starts.push(line)
  }})
  assert.deepEqual(moves,[ledge])
  assert.equal(starts.length,1)
})

for (const [safeOre,hazard] of [[true],[false],...['water','lava','gravel','waterlogged','blocked_pour','wet_cap','fixed_cap'].map(kind=>[false,kind])])
test('同池黑曜石贴着岩浆时优先采安全矿，否则先冷却相邻源 '+(hazard || safeOre),async()=>{
  const origin=[2,13,0],rim=[1,12,0],lava=[0,12,0],safe=[4,12,0],water=[1,13,0]
  const air=new Set(),actions=[]
  let pos=origin,converted=false,waterOut=false,harvested=false
  const same=(u,v)=>u.join(',')===v.join(',')
  const m={anchor:origin,nether:{lavaAdvancement:true}}
  const a={here:()=>pos,status:{dimension:'overworld',on_ground:true,health:20},
    tool:()=> 'diamond_pickaxe',count:name=>Number(name==='water_bucket' && !waterOut),
    inventory:{empty_slots:4},refresh:async()=>{},equip:async()=>{},
    find:async ([name])=>name==='obsidian' ? (safeOre ? [rim,safe] : [rim]).map(pos=>({pos})) : [{pos:lava}],
    move:async p=>{pos=p},
    block:async p=>{
      if (same(p,lava)) return converted ? {name:'obsidian'} : {name:'lava',properties:{level:0}}
      if (same(p,rim) || safeOre && same(p,safe)) return {name:'obsidian'}
      if (same(p,water) && waterOut) return {name:'water',properties:{level:0}}
      if (same(p,water) && hazard==='blocked_pour') return {name:'torch'}
      if (same(p,[0,13,1])) return {name:'clay'}
      if (same(p,[0,13,-1])) return {name:'torch'}
      if (same(p,[0,13,0]) && !air.has(p.join(','))) return {name:'clay',
        diggable:hazard!=='fixed_cap',properties:{waterlogged:hazard==='wet_cap'}}
      if (!hazard && same(p,[1,14,0]) && !air.has(p.join(','))) return {name:'tuff',diggable:true}
      if (same(p,[0,14,0]) && ['water','lava','gravel','waterlogged'].includes(hazard))
        return hazard==='waterlogged' ? {name:'nether_brick_fence',properties:{waterlogged:'true'}} : {name:hazard}
      if (p[1]>=13 && (!same(p,[0,13,0]) || air.has(p.join(',')))) return {name:'air'}
      return {name:'stone',diggable:true}
    },
    call:async(name,body)=>{
      if(name==='interact'){assert.equal(body.item,'water_bucket');assert.deepEqual(body.pos,water)
        waterOut=converted=true;actions.push('pour');return {target:water}}
      assert.equal(name,'dig')
      if (same(body.pos,rim)) assert.ok(converted,'临岩浆前不能挖开边界矿')
      if (same(body.pos,safe)) harvested=true
      air.add(body.pos.join(','));actions.push(body.pos.join(','));return {}
    },
    explore:async()=>assert.ok(hazard,'已存在可处理的本地候选'),recoverValuableDrops:async()=>false}
  const next=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  await next()
  if(safeOre){
    assert.equal(harvested,true);assert.deepEqual(actions,[safe.join(',')])
  }else if(hazard){
    assert.deepEqual(actions,[])
    assert.equal(m.nether.waterPlaced,undefined)
  }else{
    await next()
    await next()
    assert.deepEqual(actions,['1,14,0','0,13,0','pour'])
    assert.deepEqual(m.nether.waterPlaced.lava,lava)
  }
})

for (const scenario of ['clay','wet_clay','unreachable','other_bank','hurt'])
test('黑曜石调度优先可实采的矿，受阻后使用可操作的岩浆岸 '+scenario,async()=>{
  const lava=[0,12,0],cap=[0,13,0],water=[1,13,0],rim=[1,12,0],ore=[7,12,0],origin=[2,13,0]
  let pos=origin,opened=false,poured=false,mined=false
  const moves=[],same=(p,q)=>p.join(',')===q.join(',')
  const a={here:()=>pos,status:{dimension:'overworld',health:20,on_ground:true},count:n=>Number(n==='water_bucket'),
    inventory:{empty_slots:4},tool:()=> 'diamond_pickaxe',refresh:async()=>{},equip:async()=>{},
    explore:async()=>{},stair:async()=>false,recoverValuableDrops:async()=>false,
    find:async([name])=>name==='lava'?[{pos:lava}]:(scenario==='other_bank'?[ore]:[ore,rim]).map(pos=>({pos})),
    block:async p=>{
      if (same(p,lava)) return {name:'lava',properties:{level:0}}
      if (same(p,rim) || same(p,ore)) return {name:'obsidian'}
      if (same(p,cap) && !opened) return {name:'clay',diggable:true}
      if (same(p,water) && poured) return {name:'water',properties:{level:0}}
      if (same(p,[2,12,0])) return {name:'stone'}
      if ([6,8].includes(p[0]) && p[2]===0) {
        if (p[1]===11) return {name:'clay',properties:{waterlogged:scenario==='wet_clay'||scenario==='other_bank'}}
        if (p[1]===12) return {name:'air'}
      }
      return {name:p[1]>=13?'air':'bedrock'}
    },
    move:async p=>{moves.push(p);if (scenario==='unreachable') throw Object.assign(Error('无路'),{code:'path_not_found'});pos=p},
    call:async(endpoint,{pos})=>{
      if (endpoint==='interact') {assert.deepEqual(pos,water);poured=true;return {target:water}}
      assert.equal(endpoint,'dig')
      if (same(pos,ore)){if(scenario==='hurt') return {interrupted_by:'hurt'};mined=true}
      else {assert.deepEqual(pos,cap);opened=true}
      return {}
    }}
  const m={anchor:origin,nether:{lavaAdvancement:true}}
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  if (scenario==='hurt') {await assert.rejects(step,{code:'movement_interrupted'});assert.equal(opened,false);return}
  for (let i=0;i<6 && !mined && !poured;i++) await step()
  assert.equal(mined,scenario==='clay')
  assert.equal(poured,scenario!=='clay')
  if (scenario==='unreachable') assert.equal(moves.length,2)
})

for (const scenario of ['further','diagonal','blocked','no_floor','sight_changed'])
test('近岸采空直线地板后从有实底和视线的侧方工位浇筑 '+scenario,async()=>{
  const lava=[0,12,0],water=[1,13,0],lip=[1,14,0],cap=[0,13,0],ore=[1,12,0]
  const stand=scenario==='diagonal' ? [2,13,1] : [3,13,0]
  const floor=stand.map((v,i)=>v-Number(i===1)),digs=[],same=(a,b)=>a.join(',')===b.join(',')
  let poured=false
  const a={here:()=>stand,status:{dimension:'overworld',health:20,on_ground:true,
    pos:[stand[0]+.5,stand[1],stand[2]+.5]},tool:()=> 'diamond_pickaxe',
    count:n=>Number(n==='water_bucket'),find:async ([n])=>[{pos:n==='obsidian'?ore:lava}],
    refresh:async()=>{},explore:async()=>{},stair:async()=>false,
    block:async p=>{
      if (same(p,lava)) return {name:'lava',properties:{level:0}}
      if (same(p,ore)) return {name:'obsidian'}
      if (same(p,water) && poured) return {name:'water',properties:{level:0}}
      if (same(p,lip) || same(p,cap)) return digs.some(d=>same(d,p)) ? {name:'air'}
        : {name:same(p,lip)?'tuff':'clay',diggable:true}
      if (same(p,floor) && scenario!=='no_floor') return {name:'tuff'}
      if (same(p,[2,14,0]) && (scenario==='blocked' || scenario==='sight_changed' && digs.length)) return {name:'bedrock'}
      return {name:p[1]<13 && !same(p,[2,12,0]) ? 'bedrock' : 'air'}
    },
    move:async p=>assert.deepEqual(p,stand),
    call:async (endpoint,{pos})=>{
      if (endpoint==='interact') {assert.deepEqual(pos,water);poured=true;return {target:water}}
      assert.equal(endpoint,'dig');digs.push(pos);return {}
    }}
  const m={anchor:stand,nether:{lavaAdvancement:true}}
  const next=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  await next()
  if (['further','diagonal'].includes(scenario)) {
    await next();await next()
    assert.deepEqual(digs,[lip,cap]);assert.equal(poured,true)
  } else {
    if (scenario==='sight_changed') await next()
    assert.deepEqual(digs,scenario==='sight_changed'?[lip]:[]);assert.equal(poured,false)
  }
})

test('狭窄岩浆口从上层干台阶放水，携带备用水桶也核实收回', async () => {
  const lava=[0,10,0], water=[2,12,0], stand=[2,12,1]
  const air=new Set(['0,11,0','0,12,0','1,11,0','1,12,0','2,12,0','2,13,0','2,12,1','2,13,1'])
  const operations=[]
  let position=water, poured=false, converted=false
  const m={anchor:water,nether:{bedVerified:true,bedDoorClosed:true}}
  const a={
    status:{dimension:'overworld',pos:[2.5,12,.5]}, here:()=>position,
    tool:kind=>kind==='pickaxe'?'diamond_pickaxe':undefined,
    count:name=>name==='water_bucket'?(poured?1:2):0,
    find:async ([name])=>name==='lava'?[{pos:lava}]:[],
    block:async pos=>{
      const key=pos.join(',')
      if (key===lava.join(',')) return converted?{name:'obsidian'}:{name:'lava',properties:{level:0}}
      if (key===water.join(',') && poured) return {name:'water',properties:{level:0}}
      return {name:air.has(key)?'air':'stone'}
    },
    move:async pos=>{operations.push(['move',pos]);position=pos;a.status.pos=[pos[0]+.5,pos[1],pos[2]+.5]},
    call:async (name,body)=>{
      assert.equal(name,'interact')
      operations.push([body.item,body.pos])
      poured=!poured
      if (poured) converted=true
      return {target:water}
    },
    refresh:async()=>{}, explore:async()=>assert.fail('已找到合适的上层放水位置'),
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  await step()
  assert.deepEqual(m.nether.waterPlaced.pos,water)
  await step()
  assert.equal(m.nether.waterPlaced,undefined)
  assert.deepEqual(operations,[['move',stand],['water_bucket',water],['bucket',water]])
})

for (const canRecover of [true,false]) test(`黑曜石放水后换到可视脚位收回水源并限制重试（能回收=${canRecover}）`, async () => {
  const water=[-1,-54,-28], origin=[0,-54,-28], side=[2,-54,-30], anchor=[5,70,-52]
  const operations=[]
  let pos=origin,filled=false
  const key=p=>p.join(',')
  const floors=new Set([key([0,-55,-28]),key([2,-55,-30])])
  const m={anchor,nether:{lavaAdvancement:true,bedVerified:true,bedDoorClosed:true,waterPlaced:{pos:water}}}
  const a={
    status:{dimension:'overworld',health:20,pos:[.5,-54,-27.5]},
    here:()=>pos,tool:()=> 'diamond_pickaxe',count:item=>item==='water_bucket'?Number(filled):0,
    block:async p=>({name:key(p)===key(water)&&!filled?'water':floors.has(key(p))?'deepslate':'air',
      properties:{level:0}}),
    move:async p=>{
      operations.push(['move',p])
      pos=p
      a.status.pos=[p[0]+.5,p[1],p[2]+.5]
    },
    call:async (endpoint,body)=>{
      assert.equal(endpoint,'interact')
      assert.deepEqual(body.pos,water)
      operations.push(['bucket',pos])
      filled=canRecover&&key(pos)===key(side)
      return {changed:filled}
    },
    refresh:async()=>{},
  }
  for (let i=0;i<(canRecover?1:4);i++)
    await expeditionStep(a,m,()=>{},{env:{},log(){}})
  if (!canRecover) {
    assert.deepEqual(m.nether.waterPlaced.pos,water)
    m.nether.waterPlaced.firstAttempt-=12001
    await expeditionStep(a,m,()=>{},{env:{},log(){}})
    assert.deepEqual(m.nether.quarryWaterRetry.pos,water)
  }
  assert.equal(m.nether.waterPlaced,undefined)
  assert.deepEqual(operations,[['bucket',origin],['move',side],['bucket',side]])
  assert.equal(filled,canRecover)
})

for (const intermediate of ['water:1','water:0','lava:1','water:8','deepslate']) {
  test('浅水漂移经过侧面取水视线：'+intermediate, async () => {
    const source=[-48,-24,39], feet=[-45,-24,39], uses=[]
    let filled=false
    const fluid=(name,level)=>({name,properties:{level}})
    const [name,level]=intermediate.split(':')
    const cells=new Map([['-48,-24,39',fluid('water',0)],['-47,-24,39',fluid(name,Number(level))],
      ['-45,-24,39',fluid('water',3)],['-45,-25,39',{name:'deepslate'}],['-48,-23,39',{name:'deepslate'}]])
    const a={status:{pos:[-44.9,-24,39.3],health:20,in_water:true,on_ground:true,submerged:false},
      here:()=>feet,count:n=>Number(n==='water_bucket' && filled),refresh:async()=>{},
      block:async p=>cells.get(p.join(',')) || {name:'air'},
      call:async(endpoint,p)=>{uses.push([endpoint,p.pos]);filled=true}}
    assert.equal(await fillBucket(a,()=>{},{source,moveLimit:0}),intermediate==='water:1')
    assert.deepEqual(uses,intermediate==='water:1'?[['interact',source]]:[])
  })
}

for (const condition of ['流水','岩浆','无法前进']) test('无旧记录时沿有底浅水取回被石盖挡住的矿场水源：'+condition, async () => {
  const source=[-48,-24,39],cap=[-48,-23,39],calls=[]
  const hazard=condition==='岩浆', stalled=condition==='无法前进'
  let pos=[-47,-24,36],filled=false,opened=false
  const corridor=[[-47,36],[-46,36],[-45,36],[-45,37],[-45,38],[-45,39],[-46,39],[-47,39]]
  const a={status:{dimension:'overworld',health:20,on_ground:true,submerged:false},here:()=>pos,
    tool:()=> 'diamond_pickaxe',count:n=>n==='obsidian'?13:Number(n==='bucket'?!filled:n==='water_bucket'&&filled),
    find:async types=>types.includes('water')?[{pos:source}]:[],explore:async()=>calls.push('explore'),
    block:async ([x,y,z])=>{
      if (x===source[0]&&z===source[2]) {
        if (y===-24) return {name:filled?'air':'water',properties:{level:0}}
        if (y===-23 && opened) return {name:'air'}
        if (y===-22 && hazard) return {name:'lava',properties:{level:0}}
      }
      if (corridor.some(([cx,cz])=>x===cx&&z===cz)) {
        if (y===-23) return {name:'air'}
        if (y===-24) return z>=38 ? {name:'water',properties:{level:Math.max(1,x+48)}} : {name:'air'}
      }
      return {name:'deepslate',diggable:x===cap[0]&&y===cap[1]&&z===cap[2]}
    },
    refresh:async()=>{a.status.pos=[pos[0]+.5,pos[1],pos[2]+.5];a.status.in_water=pos[2]>=38},
    move:async next=>{
      assert.equal(Math.hypot(...next.map((v,i)=>v-pos[i])),1)
      assert.equal((await a.block(next)).name,'air')
      calls.push('move');pos=next;await a.refresh()
    },
    call:async(endpoint,body)=>{
      calls.push(endpoint)
      if (endpoint==='control') {
        assert.equal(body.jump,false);assert.equal(body.forward,true)
        assert.deepEqual(body.stop_on,['hurt','death'])
        if (!stalled) pos=[pos[0]-Math.round(Math.sin(body.yaw)),pos[1],pos[2]-Math.round(Math.cos(body.yaw))]
        return {}
      }
      if (endpoint==='dig') {assert.deepEqual(body.pos,cap);assert.equal(hazard,false);opened=true;return {}}
      assert.equal(endpoint,'interact');assert.deepEqual(body.pos,source);assert.equal(opened,true);filled=true
      return {gained:{water_bucket:1}}
    }}
  await a.refresh()
  const m={anchor:[5,70,-52],nether:{lavaAdvancement:true,bedVerified:true,bedDoorClosed:true}}
  for (let i=0;i<12 && !filled;i++) await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(filled,!hazard && !stalled)
  assert.equal(calls.filter(v=>v==='dig').length,filled?1:0)
  if (filled) {
    assert.equal(calls.includes('explore'),false)
    assert.ok(calls.includes('control'))
  }
  if (stalled) assert.equal(calls.filter(v=>v==='control').length,4)
})

for (const hazard of [false,true]) test('从干岸上升到水面上方开口取水，保留踩踏地板：'+hazard, async () => {
  const source=[0,0,0], start=[1,0,-3], cuts=[], stands=[], air=new Set(['1,0,-3','1,1,-3'])
  let position=start,filled=false
  const a={status:{dimension:'overworld',health:20,on_ground:true,in_water:false,submerged:false},here:()=>position,
    tool:()=> 'diamond_pickaxe',count:n=>n==='obsidian'?13:Number(n==='bucket'?!filled:n==='water_bucket'&&filled),
    find:async types=>types.includes('water')?[{pos:source}]:[],explore:async()=>{},
    block:async p=>{
      if (air.has(p.join(','))) return {name:'air'}
      if (hazard && p.join(',')==='0,2,0') return {name:'gravel',diggable:true}
      if (p.join(',')==='0,0,0') return {name:'water',properties:{level:0}}
      if (['0,0,1','1,0,0','-1,0,0'].includes(p.join(','))) return {name:'water',properties:{level:1}}
      return {name:'tuff',diggable:true}
    },
    refresh:async()=>{a.status.pos=[position[0]+.5,position[1],position[2]+.5]},
    move:async p=>{assert.equal((await a.block(p)).name,'air');stands.push(p);position=p;await a.refresh()},
    call:async(ep,body)=>{
      if (ep==='dig') {
        assert.ok(body.pos[1]>=1)
        cuts.push(body.pos);air.add(body.pos.join(','));return {}
      }
      assert.equal(ep,'interact');assert.deepEqual(body.pos,source)
      assert.deepEqual(position,[0,1,-1]);filled=true;air.add(source.join(','));return {gained:{water_bucket:1}}
    }}
  const m={anchor:[8,70,8],nether:{lavaAdvancement:true,bedVerified:true,bedDoorClosed:true}}
  await a.refresh()
  for (let i=0;i<9&&!filled;i++) await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(filled,!hazard)
  if (hazard) assert.equal(cuts.length,0)
  else {
    assert.deepEqual(cuts.slice(-2),[[0,2,0],[0,1,0]])
    assert.ok(stands.every(p=>p[1]===1))
  }
})

for (const unsafe of [false,true]) test(`最后一块黑曜石旁的顶板只在四周干燥时清理（有液体=${unsafe}）`, async t => {
  const ore=[2,-55,-26], ceiling=[2,-53,-27], access=[2,-54,-28], anchor=[5,70,-52]
  const air=new Set(['2,-53,-28','2,-54,-27'])
  const edits=[]
  const m={anchor,nether:{lavaAdvancement:true,bedVerified:true,bedDoorClosed:true}}
  const a={
    status:{dimension:'overworld',health:20,on_ground:true,pos:[2.5,-54,-27.5]},here:()=>access,
    count:item=>item==='obsidian'?13:Number(item==='water_bucket'),tool:()=> 'diamond_pickaxe',
    find:async types=>types.includes('obsidian')?[{name:'obsidian',pos:ore}]:[],
    block:async p=>({name:p.join(',')===ore.join(',')?'obsidian':p.join(',')===access.join(',')?'torch':
      unsafe&&p.join(',')==='2,-52,-27'?'lava':air.has(p.join(','))?'air':'deepslate'}),
    call:async (endpoint,body)=>{
      assert.equal(endpoint,'dig')
      assert.deepEqual(body.pos,ceiling)
      edits.push(body.pos)
      air.add(ceiling.join(','))
      return {dug:'deepslate'}
    },
    refresh:async()=>{},explore:async()=>{},
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'一次采齐附魔台和门框黑曜石 13/14')
  assert.deepEqual(edits,unsafe?[]:[ceiling])
})

test('返程上了露天临时台阶后，沿已记录的支撑逐格下降', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-scaffold-exit-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const file=path.join(dir,'timeline.jsonl')
  const top=[27,130,-70], lower=[26,129,-70]
  fs.writeFileSync(file,[lower,top].map(pos=>JSON.stringify({kind:'status',dimension:'overworld',pos})).join('\n'))
  let position=top
  const floor=new Set(['27,129,-70','26,128,-70'])
  const route={returnTrail:{points:[lower,top],cursor:1}}
  const a={
    status:{dimension:'overworld',on_ground:true},here:()=>position,
    block:async p=>({name:floor.has(p.join(','))?'cobblestone':'air'}),
    call:async (endpoint,body)=>{
      assert.equal(endpoint,'move_to')
      assert.deepEqual(body,{pos:lower,range:0,timeout:2300,allow_partial:false,stop_on:['hurt','death']})
      position=lower
      return {}
    },
    refresh:async()=>{},placeAt:async()=>assert.fail('露天不继续搭高'),
  }
  assert.equal(await followRecordedExit(a,route,[-24,85,-22],()=>{},()=>{},file),true)
  assert.deepEqual(position,lower)
  assert.equal(route.returnTrail.scaffoldDescent,true)
})

test('露天临时台阶断开时只在实测侧向出口补干燥支撑', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-scaffold-connector-'))
  t.after(()=>{
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const file=path.join(dir,'timeline.jsonl')
  fs.writeFileSync(file,JSON.stringify({time:new Date().toISOString(),kind:'status',dimension:'overworld',pos:[-23,79,-71]}))
  let position=[-23,80,-70]
  const route={returnTrail:{points:[],cursor:0,scaffoldDescent:true}}
  const floor=new Set(['-23,79,-70','-23,78,-70'])
  const actions=[]
  const a={
    status:{on_ground:true},here:()=>position,refresh:async()=>{},
    count:name=>Number(name==='cobblestone'),
    block:async p=>({name:floor.has(p.join(','))?'cobblestone':'air'}),
    call:async (endpoint,body)=>{
      actions.push([endpoint,body.pos])
      if (endpoint==='place') floor.add(body.pos.join(','))
      if (endpoint==='move_to') position=body.pos
      return {}
    },
  }
  assert.equal(await followRecordedExit(a,route,[-24,85,-22],()=>{},()=>{},file),true)
  assert.deepEqual(actions,[['place',[-23,78,-71]],['move_to',[-23,79,-71]]])
})

test('黑曜石返程的断头支路横向接回旧矿道并补齐一格干燥地板', async () => {
  const start=[6,-27,-30], trail=[3,-27,-31], surface=[5,70,-52]
  const air=new Set(['6,-27,-30','6,-26,-30','3,-27,-31','3,-26,-31','3,-28,-30','3,-27,-30','3,-26,-30',
    '3,-26,-32','3,-25,-32'])
  const steps=[]
  let pos=start
  const route={returnTrail:{points:[[3,-26,-32],trail,[3,-31,-31]],cursor:3,
    returnStall:{origin:start,count:1}}}
  const a={
    status:{dimension:'overworld',health:20,on_ground:true,nearest_hostile:{name:'skeleton',dist:6}},
    here:()=>pos,tool:()=> 'diamond_pickaxe',
    count:item=>Number(pos[0]===4&&item==='cobbled_deepslate'),
    block:async p=>({name:air.has(p.join(','))?'air':'deepslate',diggable:true}),
    call:async (endpoint,body)=>{
      if (endpoint==='move_to') throw Object.assign(Error('天然支路断开'),{code:'path_not_found'})
      if (endpoint==='get_entities') return {entities:[{name:'skeleton',pos:[8.3,-32,-28.5]}]}
      assert.equal(endpoint,'dig')
      air.add(body.pos.join(','))
      steps.push(['dig',body.pos])
      return {}
    },
    placeAt:async (item,p)=>{
      assert.equal(item,'cobbled_deepslate')
      a.block=async q=>({name:q.join(',')===p.join(',')?'cobbled_deepslate':
        air.has(q.join(','))?'air':'deepslate',diggable:true})
      steps.push(['place',p])
    },
    move:async p=>{pos=p;steps.push(['move',p])},refresh:async()=>{},stair:async()=>false,
  }
  for (let i=0;i<3;i++) assert.equal(await followRecordedExit(a,route,surface,()=>{},()=>{},'unused',undefined,
    {shortClimb:true}),true)
  assert.deepEqual(steps.filter(([kind])=>kind!=='dig'),[
    ['move',[5,-27,-30]],['move',[4,-27,-30]],['place',[3,-28,-30]],['move',[3,-27,-30]],
  ])
})

test('深层只有临岩浆矿块时走已验证的矿道回上层采集区', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-upper-quarry-'))
  const journal=path.join(dir,'timeline.jsonl')
  const previous=process.env.MC_NMO_RETURN_JOURNAL
  t.after(()=>{
    if (previous===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=previous
    fs.rmSync(dir,{recursive:true,force:true})
  })
  process.env.MC_NMO_RETURN_JOURNAL=journal
  const next=[0,-20,0], start=[0,-24,0], ore=[0,-24,3], anchor=[0,68,0]
  const entries=[{kind:'action',endpoint:'dig',body:{pos:[0,4,0]},result:{dug:'obsidian'}},
    ...[[1,5,0],anchor,next,start].map(pos=>({kind:'status',pos,dimension:'overworld'}))]
  fs.writeFileSync(journal,entries.map(entry=>JSON.stringify(entry)).join('\n'))
  let pos=start
  const moves=[]
  const m={anchor,nether:{bedVerified:true,bedDoorClosed:true,lavaAdvancement:true}}
  const a={
    status:{dimension:'overworld',on_ground:true}, here:()=>pos,
    count:name=>Number(name==='water_bucket'), find:async ([name])=>name==='obsidian'?[{pos:ore}]:[],
    tool:kind=>kind==='pickaxe'?'diamond_pickaxe':undefined,
    block:async ([x,y,z])=>({name:x===0 && y===-25 && z===3?'lava':y===-21?'stone':'air'}),
    call:async (name,body)=>{assert.equal(name,'move_to');moves.push(body.pos);pos=body.pos;return {pos}},
    refresh:async()=>{}, explore:async()=>{},
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  await step()
  await step()
  assert.equal(await step(),'沿已走矿道前往上层黑曜石采集区')
  assert.deepEqual(moves,[next])
})

test('建下界门缺黑曜石时优先复用从实际采集点走到地表的矿道', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-obsidian-trail-'))
  const journal=path.join(dir,'timeline.jsonl')
  const previous=process.env.MC_NMO_RETURN_JOURNAL
  t.after(()=>{
    if (previous===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=previous
    fs.rmSync(dir,{recursive:true,force:true})
  })
  process.env.MC_NMO_RETURN_JOURNAL=journal
  const entrance=[20,63,0], lower=[18,57,1], bank=[4,40,0]
  const ore=[4,39,0]
  const ascent=[
    {kind:'status',dimension:'overworld',pos:[4.5,40,0.5]},
    {kind:'api_error',endpoint:'move_to',pos:[18.5,57,1.5]},
    {kind:'action',endpoint:'move_to',result:{pos:[20.5,63,0.5]}},
  ]
  fs.writeFileSync(journal,[{kind:'bot',message:'已从干燥岸边装好岩浆桶 4,39,0'},...ascent]
    .map(entry=>JSON.stringify(entry)).join('\n'))
  assert.deepEqual(readObsidianTrail(journal,68),[entrance,lower,bank])
  fs.writeFileSync(journal,[
    {kind:'status',dimension:'overworld',pos:[0,68,0]},
    {kind:'action',endpoint:'dig',body:{pos:ore},result:{dug:'obsidian'}},
    ...ascent,
  ].map(entry=>JSON.stringify(entry)).join('\n'))
  assert.deepEqual(readObsidianTrail(journal,68),[entrance,lower,bank])
  let position=[0,68,0]
  const moves=[]
  const m={anchor:position,nether:{table:[0,68,1],lavaAdvancement:true}}
  const a={
    status:{dimension:'overworld'}, here:()=>position,
    count:name=>name==='obsidian'?5:Number(name==='water_bucket'),
    tool:kind=>kind==='pickaxe'?'diamond_pickaxe':undefined,
    find:async ()=>[],
    block:async ([,y])=>({name:y===56?'stone':'air'}),
    move:async (point,range)=>{moves.push([point,range]);position=point},
    stair:async (y,options)=>{moves.push(['stair',y,options]);position=[17,56,1];return true},
    refresh:async ()=>{},
    explore:async ()=>assert.fail('已有实际去路时无需盲目探索'),
  }
  for (let i=0;i<2;i++) assert.match(await expeditionStep(a,m,()=>{},{env:{},log(){}}),/已走矿道/)
  assert.deepEqual(moves,[[entrance,3],[lower,1]])
  assert.match(await expeditionStep(a,m,()=>{},{env:{},log(){}}),/已走矿道/)
  assert.deepEqual(moves.at(-1),['stair',40,{toward:bank,exploreIfBlocked:false}])

  position=[23,61,0]
  a.status.on_ground=true
  const dug=new Set()
  a.block=async point=>({name:dug.has(point.join(','))?'air':'stone',diggable:true})
  a.call=async (endpoint,body)=>{
    assert.equal(endpoint,'dig')
    dug.add(body.pos.join(','))
    return {}
  }
  a.stair=async()=>assert.fail('靠近旧矿道但尚未接通时，先朝旧矿道开路')
  assert.match(await expeditionStep(a,m,()=>{},{env:{},log(){}}),/已走矿道/)
  assert.deepEqual(position,[22,62,0])
})

test('已有附魔台黑曜石时，从低于基地的露天河岸直接回家再找制书材料', async () => {
  const anchor=[0,68,0], operations=[]
  let position=[40,63,0]
  const m={anchor,hut:{center:anchor,complete:true},nether:{bedVerified:true,bedDoorClosed:true,lavaAdvancement:true,lighting:{done:true}}}
  const a={
    status:{dimension:'overworld'},
    here:()=>position,
    count:item=>({obsidian:14,diamond:4,leather:6}[item] ?? 0),
    block:async ([,y])=>({name:y>63?'air':'stone'}),
    move:async (pos,range)=>{operations.push(['move',pos,range]);position=anchor},
    find:async (names,radius)=>{assert.equal(radius,128);operations.push(['find',names]);return []},
    explore:async ()=>operations.push(['explore']),
    stair:async ()=>assert.fail('露天河岸无需再挖上行台阶'),
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(await step(),'从地表带黑曜石回基地')
  assert.deepEqual(operations,[['move',anchor,5]])
  assert.equal(await step(),'收集甘蔗制纸')
  assert.equal(m.nether.tableReturned,'verified')
  assert.deepEqual(operations.slice(1),[['find',['sugar_cane']],['explore']])
})

test('附近缺甘蔗时朝实测岸边返程，接近后再核对并采集', async t => {
  const cane=[-3,63,-38], anchor=[5,70,-52], operations=[]
  let pos=[90,63,34]
  const m={anchor,hutSkipped:true,nether:{bedVerified:true,bedDoorClosed:true,lavaAdvancement:true,
    lighting:{done:true},tableReturned:'verified'}}
  const a={
    status:{dimension:'overworld'},here:()=>pos,
    count:item=>({obsidian:14,diamond:2,leather:2}[item] || 0),
    find:async types=>{assert.deepEqual(types,['sugar_cane']);return [{name:'sugar_cane',pos:cane,dist:Math.hypot(pos[0]-cane[0],pos[2]-cane[2])}]},explore:async (_,options)=>operations.push(['explore',options.toward]),
    block:async p=>{assert.deepEqual(p,cane);return {name:'sugar_cane'}},
    harvestCane:async point=>{if (Math.abs(point[0]-pos[0])>4) return false;operations.push(['dig',point]);return true},
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(await step(),'收集甘蔗制纸')
  pos=[-3,64,-39]
  assert.equal(await step(),'收集甘蔗制纸')
  assert.deepEqual(operations,[['explore',cane],['dig',cane]])
})

test('远处和隔墙的甘蔗先走分段，干岸露出可达方块面再挖',async () => {
  const cane=[91,64,0], actionsTaken=[]
  const status={ready:true,alive:true,pos:[.5,64,.5],dimension:'overworld',on_ground:true,health:20,food:20}
  let wall=false
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const obstacle=wall && x===90 && z===0 && y>=64 && y<=66
      return {name:body.pos.join(',')===cane.join(',')?'sugar_cane':y<64||obstacle?'stone':'air'}
    }
    if (name==='move_to') {
      actionsTaken.push([name,body.allow_partial])
      status.pos=body.allow_partial?[16.5,64,.5]:body.pos.map((v,i)=>i===1?v:v+.5)
      if (body.allow_partial) throw Object.assign(Error('partial progress'),{code:'timeout'})
      return {pos:status.pos}
    }
    if (name==='dig') {actionsTaken.push([name,body.pos]);return {gained:{sugar_cane:1}}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.harvestCane(cane),true)
  wall=true
  status.pos=[89.5,64,.5];await a.refresh()
  assert.equal(await a.harvestCane(cane),true)
  assert.deepEqual(actionsTaken,[['move_to',true],['move_to',false]])
  assert.equal(await a.harvestCane(cane),true)
  assert.deepEqual(actionsTaken.at(-1),['dig',cane])
})

for (const incident of ['land','seagrass','tall_seagrass','kelp','kelp_plant','autojump','hurt','enemy','oxygen','night','magma','high_bank','fence','bubble'])
test('采甘蔗时检查目标侧干岸和渡水条件 '+incident,async () => {
  const cane=[9,63,0], calls=[]
  let s={ready:true,alive:true,pos:[.5,63,.5],dimension:'overworld',on_ground:true,
    health:20,food:20,oxygen:20,time_of_day:3200}
  let pulses=0,stopped,finishMove
  const a=actions({async call(name,body) {
    if (name==='status') return {...s,pos:[...s.pos]}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos, river=x>=1 && x<=5
      if (body.pos.join()===cane.join()) return {name:'sugar_cane'}
      if (river && y===62) {
        if (['seagrass','tall_seagrass','kelp','kelp_plant'].includes(incident)) return {name:incident}
        if (incident==='fence') return {name:'oak_fence',properties:{waterlogged:true}}
        if (incident==='bubble') return {name:'bubble_column'}
      }
      if (incident==='high_bank' && x>=6 && y===63) return {name:'stone'}
      if (incident==='magma' && river && x===4 && y===61) return {name:'magma_block'}
      if (river && y>=60 && y<=62) return {name:'water',properties:{level:0}}
      return {name:y<=62?'sand':'air'}
    }
    if (name==='move_to') {
      s={...s,pos:[1.3,62.7,.5],in_water:true,on_ground:false,busy:'move_to'}
      return new Promise(resolve=>{finishMove=resolve})
    }
    if (name==='stop') {
      stopped=true; s={...s,busy:null}; finishMove({interrupted_by:'stop'}); return {}
    }
    if (name==='control') {
      calls.push(name); pulses++
      const x=s.pos[0]+.7, wet=x<6
      s={...s,pos:[x,wet?62.7:63,.5],in_water:wet,on_ground:!wet}
      if (!wet && incident==='autojump') s={...s,pos:[x,64.1,.5],jumping:true,blocking:true,sneaking:true,on_ground:false}
      if (pulses===2) {
        if (incident==='hurt') s.health=19
        if (incident==='enemy') s.nearest_hostile={dist:10,name:'drowned'}
        if (incident==='oxygen') s.oxygen=10
        if (incident==='night') s.time_of_day=12000
      }
      return {}
    }
    if (name==='posture') {
      assert.deepEqual(body,{jump:false,shield:true,sneak:true});calls.push(name)
      s={...s,pos:[s.pos[0],63,.5],jumping:false,on_ground:true};return {}
    }
    if (name==='dig') {assert.equal(s.in_water,false);assert.ok(s.on_ground);calls.push(name);return {}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  if (['land','seagrass','tall_seagrass','kelp','kelp_plant','autojump'].includes(incident)) {
    assert.equal(await a.harvestCane(cane),true)
    assert.equal(calls.includes('posture'),incident==='autojump')
    assert.ok(stopped && pulses>2 && !calls.includes('dig'))
    assert.equal(await a.harvestCane(cane),true)
    assert.equal(calls.at(-1),'dig')
  } else {
    await assert.rejects(()=>a.harvestCane(cane),{code:'movement_interrupted'})
    assert.ok(stopped && !calls.includes('dig'))
    assert.equal(pulses,['magma','high_bank','fence','bubble'].includes(incident)?0:2)
  }
})

for (const task of ['leather','sugar_cane','storage','craft','bed','underground'])
test('跳过小屋后的夜间制书材料与安全掩护 '+task,async()=>{
  const stock={diamond_sword:1,diamond_pickaxe:1,diamond:2,obsidian:14,dirt:16}
  if (task==='sugar_cane' || task==='craft') stock.leather=1
  if (task==='craft') stock.paper=3
  const f=scenario(stock),anchor=[0,69,0],pos=task==='sugar_cane'?[32,67,0]:anchor
  const seen=[],blocks=new Map(),bed=[0,69,1]
  const {a,m}=f
  Object.assign(m,{unlocked:true,hutSkipped:true,anchor,nether:{
    lavaAdvancement:true,tableReturned:'verified',sleepAdvancement:true,bedVerified:true}})
  if (task==='bed') m.nether.bed=bed
  a.here=()=>pos
  Object.assign(a.status,{pos,time_of_day:15500,dimension:'overworld',on_ground:true})
  a.block=async p=>{
    if (task==='bed' && p.join(',')===bed.join(',')) return {name:'white_bed',properties:{part:'head'}}
    if (task==='underground' && p[1]>=pos[1]+2) return {name:'stone'}
    return {name:blocks.get(p.join(',')) || (p[1]<pos[1]?'stone':'air')}
  }
  a.placeAt=async(item,p)=>{seen.push('wall');blocks.set(p.join(','),item)}
  a.guardedDig=async p=>blocks.delete(p.join(','))
  a.takeStored=async (item,count,range)=>{assert.equal(range,3);if(task!=='storage'||item!=='book') return false
    stock[item]=count;seen.push('chest');return true}
  a.call=async(endpoint,body)=>{assert.equal(endpoint,'interact');assert.deepEqual(body.pos,bed);seen.push('sleep');return {slept:true}}
  a.food=async()=>{assert.ok(a.status.time_of_day<12000);seen.push('hunt')}
  a.find=async()=>{assert.ok(a.status.time_of_day<12000);return []}
  a.explore=async()=>{assert.ok(a.status.time_of_day<12000);seen.push('forage')}
  const next=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  await next()
  if (task==='storage') {assert.deepEqual(seen,['chest']);return}
  if (task==='craft') {assert.ok(stock.book);return}
  if (task==='bed') {assert.deepEqual(seen,['sleep']);return}
  if (task==='underground') {assert.deepEqual(seen,[]);assert.equal(m.shelter,undefined);return}
  assert.deepEqual(seen,['wall']);assert.deepEqual(m.shelter.origin,pos)
  a.has=n=>Boolean(a.count(n))
  const tick=()=>runStep(a,m,()=>{},strategy(a,m),()=>{},next)
  a.safety=async()=>true
  assert.equal(await tick(),'应对附近危险')
  assert.deepEqual(seen,['wall'])
  a.safety=async()=>false
  await tick()
  a.status.time_of_day=0
  assert.equal(await tick(),'天亮后打开临时掩体')
  assert.equal(m.shelter,undefined);assert.equal(blocks.size,0)
  await next()
  assert.equal(seen.at(-1),task==='leather'?'hunt':'forage')
})

test('找书本皮革时由狩猎动作查询附近实体', async t => {
  const anchor=[5,70,-52], options=[]
  const m={anchor,hutSkipped:true,nether:{bedVerified:true,bedDoorClosed:true,lavaAdvancement:true,
    lighting:{done:true},tableReturned:'verified'}}
  const a={
    status:{dimension:'overworld'},here:()=>anchor,
    count:item=>({obsidian:14,diamond:2}[item] || 0),food:async opts=>options.push(opts),
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'为书本获取皮革')
  assert.deepEqual(options,[{leather:true,searchRadius:128}])
})

test('距离已到基地但位置在矿层时纠正旧返程标记并继续上挖', async t => {
  const prior=process.env.MC_NMO_RETURN_JOURNAL
  delete process.env.MC_NMO_RETURN_JOURNAL
  t.after(()=>{if (prior!==undefined) process.env.MC_NMO_RETURN_JOURNAL=prior})
  const anchor=[5,70,-52], pos=[0,64,-49], steps=[]
  const m={anchor,hutSkipped:true,nether:{bedVerified:true,bedDoorClosed:true,lavaAdvancement:true,
    lighting:{done:true},tableReturned:true}}
  const a={
    status:{dimension:'overworld',on_ground:true},here:()=>pos,
    count:item=>item==='obsidian'?14:0,block:async()=>({name:'stone'}),
    stair:async y=>steps.push(y),move:()=>assert.fail('矿层不要反复直接寻路到地表'),
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'带黑曜石沿矿道返回基地制作附魔台')
  assert.equal(m.nether.tableReturned,undefined)
  assert.deepEqual(steps,[70])
})

test('返程高度已齐平基地但仍有岩顶时继续上挖', async () => {
  const anchor=[0,68,0], position=[40,68,0], operations=[]
  const m={anchor,hut:{center:anchor,complete:true},nether:{bedVerified:true,bedDoorClosed:true,
    lavaAdvancement:true,lighting:{done:true},table:[1,68,0],enchanted:true,tableSurfaceReturn:{anchor}}}
  const a={
    status:{dimension:'overworld'}, here:()=>position,
    count:item=>item==='obsidian'?10:0,
    block:async ([,y])=>({name:y===70?'dirt':'air'}),
    stair:async y=>operations.push(y), move:()=>assert.fail('有岩顶时不要按地表寻路'),
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'带门框黑曜石沿矿道返回基地')
  assert.deepEqual(operations,[69])
  assert.equal(m.nether.tableSurfaceReturn,undefined)
})

test('黑曜石返程从露天窄坑挖台阶，避免重新走进矿道', async () => {
  const anchor=[0,68,0], origin=[40,66,0], operations=[]
  const m={anchor,hut:{center:anchor,complete:true},nether:{bedVerified:true,bedDoorClosed:true,
    lavaAdvancement:true,lighting:{done:true},table:[1,68,0],enchanted:true}}
  const a={
    status:{dimension:'overworld',on_ground:true}, here:()=>origin,
    count:item=>item==='obsidian'?10:0,
    block:async ([x,y,z])=>({name:z===0 && x===40 ? (y>=66?'air':'dirt') :
      z===0 && x===39 ? (y===66 || y===67?'air':'dirt') : (y>=68?'air':'dirt')}),
    stair:async (y,options)=>{operations.push([y,options]);return true},
    move:()=>assert.fail('先出低坑再找基地路线'),
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'带黑曜石挖出台阶离开低坑')
  assert.deepEqual(operations,[[67,{exploreIfBlocked:false}]])
})

test('一次远行要收齐十四块黑曜石，附魔台实际摆放的同一轮立刻附魔', async () => {
  const anchor=[0,64,0], site=[3,64,-2], actions=[]
  const stash={obsidian:13,diamond:2,book:1,diamond_sword:1,lapis_lazuli:10}
  const sword={name:'diamond_sword',count:1}
  let tablePlaced=false
  const m={anchor,hut:{center:anchor,complete:true},nether:{
    bedVerified:true,bedDoorClosed:true,lavaAdvancement:true,lighting:{done:true}}}
  const a={
    status:{dimension:'overworld',xp_level:9},
    inventory:{items:[sword]},
    here:()=>anchor,
    tool:kind=>kind==='pickaxe'?'diamond_pickaxe':undefined,
    count:name=>stash[name] ?? 0,
    recoverValuableDrops:async()=>false,
    find:async()=>[],
    explore:async()=>actions.push('seek'),
    station:async()=>anchor,
    craft:async name=>{
      actions.push(name)
      stash.enchanting_table=1
      stash.obsidian-=4
    },
    block:async pos=>({name:tablePlaced && pos.join(',')===site.join(',') ? 'enchanting_table' : pos[1]<64?'stone':'air'}),
    placeAt:async (name,pos)=>{
      actions.push('place '+name)
      assert.deepEqual(pos,site)
      tablePlaced=true
    },
    call:async (name,body)=>{
      actions.push(name)
      assert.equal(name,'window/act')
      assert.deepEqual(body.target,{pos:site})
      assert.equal(body.ops[0].item,'diamond_sword')
      assert.equal(body.ops[1].count,1)
      sword.enchantments=[{name:'smite',level:1}]
    },
    refresh:async()=>{},
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  stash.water_bucket=1
  assert.match(await step(),/13\/14/)
  assert.deepEqual(actions,['seek'])
  stash.obsidian=14
  assert.equal(await step(),'制作附魔台')
  assert.equal(stash.obsidian,10)
  assert.equal(await step(),'首次附魔并核对背包')
  assert.deepEqual(actions,['seek','enchanting_table','place enchanting_table','window/act'])
  assert.equal(m.nether.enchanted,true)
})

for (const variant of ['正常','倒浆后丢响应','放水后丢响应','远离铸坑超过45秒','挖完未捡到','岩浆库存未消耗',
  '只差两块','缺少成就','没有满水桶','木头坑壁','坑底通洞','已有可采黑曜石']) {
  test('最后一块黑曜石只用天然单格石坑：'+variant, async () => {
    const pit=[0,10,0], stand=[1,11,0], water=[0,11,1], mine=[2,10,0]
    const same=(p,q)=>p.join(',')===q.join(',')
    const holes=[stand,[1,12,0],pit,[0,11,0],[0,12,0],water,[0,12,1],[1,11,1],[1,12,1]].map(p=>p.join(','))
    let current=stand, pitBlock='air', waterBlock='air', delayedDrop=false
    const count={obsidian:variant==='只差两块'?12:13,lava_bucket:1,water_bucket:variant==='没有满水桶'?0:1,
      bucket:variant==='没有满水桶'?1:0}
    let m={anchor:stand,nether:{lavaAdvancement:variant!=='缺少成就',bedVerified:true,bedDoorClosed:true}}
    const operations=[]
    const a={status:{pos:[1.5,11,.5],dimension:'overworld',on_ground:true,health:20,food:20},
      here:()=>current,tool:()=> 'diamond_pickaxe',count:name=>count[name]||0,
      block:async pos=>{
        if (same(pos,pit)) return {name:pitBlock,properties:{level:0}}
        if (same(pos,water)) return {name:waterBlock,properties:{level:0}}
        if (same(pos,mine) && variant==='已有可采黑曜石') return {name:'obsidian'}
        if (same(pos,[-1,10,0]) && variant==='木头坑壁') return {name:'oak_planks'}
        if (same(pos,[0,9,0]) && variant==='坑底通洞') return {name:'air'}
        return {name:holes.includes(pos.join(','))?'air':'stone'}
      },
      find:async ([name])=>name==='obsidian' && variant==='已有可采黑曜石'?[{pos:mine}]:[],
      explore:async()=>{},refresh:async()=>{},equip:async()=>{},
      move:async pos=>{current=pos;a.status.pos=pos.map((v,i)=>v+(i===1?0:.5))},
      recoverValuableDrops:async()=>{
        if (!delayedDrop) return false
        count.obsidian++;delayedDrop=false;operations.push('pickup');return true
      },
      call:async (action,body)=>{
        assert.deepEqual(body.stop_on,['hurt','death'])
        if (action==='dig') {
          if (variant==='已有可采黑曜石') { assert.deepEqual(body.pos,mine);count.obsidian++;return {} }
          assert.deepEqual(body.pos,pit)
          assert.equal(pitBlock,'obsidian');assert.equal(waterBlock,'air')
          pitBlock='air';operations.push('dig')
          if (variant==='挖完未捡到') delayedDrop=true
          else count.obsidian++
          return {}
        }
        assert.equal(action,'interact')
        operations.push(body.item)
        if (body.item==='lava_bucket') {
          assert.deepEqual(body.pos,pit);assert.equal(pitBlock,'air')
          pitBlock='lava'
          if (variant!=='岩浆库存未消耗') {count.lava_bucket--;count.bucket=1}
          if (variant==='倒浆后丢响应') throw Error('lost receipt')
        } else if (body.item==='water_bucket') {
          assert.deepEqual(body.pos,water);assert.equal(pitBlock,'lava')
          count.water_bucket--;count.bucket++;waterBlock='water';pitBlock='obsidian'
          if (variant==='放水后丢响应') throw Error('lost receipt')
        } else {
          assert.equal(body.item,'bucket');assert.deepEqual(body.pos,water)
          waterBlock='air';count.water_bucket++;count.bucket--
        }
        return {target:body.pos}
      },
    }
    const negative=['只差两块','缺少成就','没有满水桶','木头坑壁','坑底通洞','已有可采黑曜石'].includes(variant)
    for (let i=0;i<(negative?1:7) && count.obsidian<14;i++) {
      if (variant==='远离铸坑超过45秒' && i===1) {
        m.nether.lastObsidianCast.until=0
        await a.move([20,11,0])
        await expeditionStep(a,m,()=>{},{env:{},log(){}})
        assert.deepEqual(m.nether.lastObsidianCast.pit,pit)
        await a.move(stand)
      }
      try { await expeditionStep(a,m,()=>{},{env:{},log(){}}) }
      catch(error){assert.equal(error.message,'lost receipt')}
      m=structuredClone(m)
    }
    if (negative) {
      assert.deepEqual(operations,[])
      assert.equal(count.obsidian,variant==='已有可采黑曜石'?14:variant==='只差两块'?12:13)
    } else if (variant==='岩浆库存未消耗') {
      assert.deepEqual(operations,['lava_bucket']);assert.equal(count.obsidian,13)
    } else {
      assert.deepEqual(operations,['lava_bucket','water_bucket','bucket','dig',...(variant==='挖完未捡到'?['pickup']:[])])
      assert.equal(count.obsidian,14);assert.equal(count.water_bucket,1);assert.equal(m.nether.lastObsidianCast,undefined)
    }
  })
}

test('热腾腾的分别覆盖有水桶、没有水桶和只有水桶要另做空桶，均核验服务端进度', async () => {
  for (const [water,empty] of [[1,1],[0,1],[1,0],[0,0]]) {
    const anchor=[0,64,0], source=[1,63,0], events=[]
    const inventory={water_bucket:water,bucket:empty,iron_ingot:3}
    const m={anchor,hut:{center:anchor,complete:true},nether:{bedVerified:true,bedDoorClosed:true,lighting:{done:true}}}
    const block=async pos=>({
      name:pos.join(',')===source.join(',')?'lava':pos[1]<64?'stone':'air',
      properties:{level:0},
    })
    const a={
      status:{dimension:'overworld',on_ground:true,health:20,pos:[.5,64,.5]},
      here:()=>anchor,
      count:name=>inventory[name] ?? 0,
      station:async ()=>anchor,
      craft:async name=>{ events.push(name); inventory.bucket=1 },
      find:async ([name])=>name==='lava'?[{pos:source}]:[],
      block,
      refresh:async ()=>{},
      call:async (name,body)=>{
        if(name==='get_block') return block(body.pos)
        if(name==='advancements') {
          assert.deepEqual(body.ids,['minecraft:story/lava_bucket'])
          return {advancements:inventory.lava_bucket?[{id:'minecraft:story/lava_bucket'}]:[]}
        }
        assert.equal(name,'interact')
        assert.deepEqual(body,{item:'bucket',pos:source,stop_on:['hurt','death']})
        events.push('lava')
        inventory.bucket--
        inventory.lava_bucket=1
        return {}
      },
    }
    const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
    if (!empty) assert.match(await step(),/空桶/)
    assert.equal(await step(),'从干燥岸边装一桶岩浆')
    assert.equal(inventory.water_bucket,water)
    assert.equal(inventory.lava_bucket,1)
    assert.equal(m.nether.lavaAdvancement,undefined)
    assert.equal(await step(),'已获得热腾腾的')
    assert.equal(m.nether.lavaAdvancement,true)
    assert.deepEqual(events,empty?['lava']:['bucket','lava'])
  }
})

test('取浆站位无路时朝已验证的干燥岸边开矿道', async () => {
  const origin = [0,5,0], source = [5,4,0], shore = [4,5,0], next = [1,5,0]
  const air = new Set(['0,5,0','0,6,0','4,5,0','4,6,0','5,5,0'])
  const operations = []
  const anchor = [0,64,0]
  const m = {anchor,hut:{center:anchor,complete:true},nether:{bedVerified:true,bedDoorClosed:true,lighting:{done:true}}}
  let position = origin
  let scans = 0
  const a = {
    status:{dimension:'overworld',on_ground:true,health:20,pos:[.5,5,.5]},
    here:()=>position, count:name=>Number(name==='bucket'), tool:()=> 'diamond_pickaxe',
    find:async()=>{scans++;return [{pos:source}]},
    block:async pos=>pos.join(',')===source.join(',') ? {name:'lava',properties:{level:0}} :
      air.has(pos.join(',')) ? {name:'air'} : {name:'deepslate',diggable:true},
    call:async (action,body)=>{
      if (action==='advancements') return {advancements:[]}
      assert.equal(action,'dig')
      operations.push(['dig',body.pos])
      air.add(body.pos.join(','))
      return {dug:'deepslate'}
    },
    move:async pos=>{
      operations.push(['move',pos])
      if (pos.join(',')===shore.join(',')) throw Object.assign(Error('no route'),{code:'path_not_found'})
      position = pos
      a.status.pos = [pos[0]+.5,pos[1],pos[2]+.5]
    },
    refresh:async()=>{},
    explore:async()=>assert.fail('已找到可安全开挖的方向'),
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'从干燥岸边装一桶岩浆')
  assert.deepEqual(operations,[['move',shore],['dig',[1,6,0]],['dig',next],['move',next]])
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'沿已确认的干岸路线前进')
  assert.deepEqual(position,[2,5,0])
  assert.equal(scans,1)
})

for (const height of [27,35]) test(`已知岩浆干岸时朝真实高度开台阶（当前Y=${height}）`, async t => {
  const shore=[-90,30,-38], origin=[13,height,-51], anchor=[5,70,-52], steps=[]
  const m={anchor,hutSkipped:true,nether:{bedVerified:true,bedDoorClosed:true,lighting:{done:true}}}
  const a={
    status:{dimension:'overworld',on_ground:true,health:20,pos:origin},here:()=>origin,
    count:item=>Number(item==='bucket'),tool:()=> 'diamond_pickaxe',
    call:async endpoint=>{ assert.equal(endpoint,'advancements'); return {advancements:[]} },
    find:async(types,radius)=>radius===128 && types.includes('lava')?[{name:'lava',pos:[-91,29,-38]}]:[],
    block:async pos=>({name:pos.join(',')==='-90,29,-38'?'stone':'air'}),refresh:async()=>{},
    stair:async (y,options)=>{steps.push([y,options]);return true},
    explore:async()=>assert.fail('已有干岸坐标时不随机探索'),
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'从干燥岸边装一桶岩浆')
  assert.deepEqual(steps,[[30,{toward:shore,exploreIfBlocked:false}]])
})

test('深处岩浆源尚无可见干岸时，在源外围上方定向下探', async () => {
  let origin=[0,20,0]
  const source=[30,-5,0], alternate=[16,-12,0], steps=[], cleared=new Set()
  const m={anchor:[0,64,0],hutSkipped:true,nether:{bedVerified:true,bedDoorClosed:true,lighting:{done:true}}}
  const a={
    status:{dimension:'overworld',on_ground:true,health:20,pos:origin},here:()=>origin,
    count:item=>Number(item==='bucket'),tool:()=> 'diamond_pickaxe',
    call:async (endpoint,body)=>{
      if (endpoint==='advancements') return {advancements:[]}
      assert.equal(endpoint,'dig')
      cleared.add(body.pos.join(','))
      return {}
    },
    find:async types=>types.includes('lava')?[{pos:source}]:[],
    block:async pos=>[source,alternate].some(point=>pos.every((value,axis)=>value===point[axis]))
      ? {name:'lava',properties:{level:0}}
      : cleared.has(pos.join(',')) ? {name:'air'} : {name:'stone',diggable:true},
    stair:async (y,options)=>{steps.push([y,options]);return true},
    move:async pos=>{a.status.pos=origin=pos},
    refresh:async()=>{},
    explore:async()=>assert.fail('已有岩浆外围目标时不随机探索'),
  }
  await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(steps,[[0,{toward:[24,0,0],exploreIfBlocked:false}]])
  a.status.pos=origin=[10,0,0]
  await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(origin,[11,0,0])
  assert.deepEqual([...cleared],['11,1,0','11,0,0'])
  a.status.pos=origin=[24,0,0]
  await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(steps.at(-1),[-3,{toward:[26,-3,0],exploreIfBlocked:false}])
  a.status.pos=origin=[26,-3,0]
  a.find=async types=>types.includes('lava')?[{pos:source},{pos:alternate}]:[]
  await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(steps.at(-1),[-7,{toward:[22,-7,0],exploreIfBlocked:false}])
})

test('矿底没有可装桶的岩浆时，向未走过的相邻位置安全开路', async () => {
  let origin=[0,-54,0]
  const dug=new Set()
  const m={anchor:[0,64,30],hutSkipped:true,nether:{bedVerified:true,bedDoorClosed:true,lighting:{done:true}}}
  const a={
    status:{dimension:'overworld',on_ground:true,health:20,pos:origin},here:()=>origin,
    count:item=>Number(item==='bucket'),tool:()=> 'diamond_pickaxe',
    find:async()=>[],refresh:async()=>{},
    block:async pos=>dug.has(pos.join(',')) ? {name:'air'} : {name:'deepslate',diggable:true},
    move:async pos=>{a.status.pos=origin=pos},
    explore:async()=>assert.fail('有安全矿道时不折返'),
    call:async (endpoint,body)=>{
      if(endpoint==='advancements') return {advancements:[]}
      assert.equal(endpoint,'dig')
      dug.add(body.pos.join(','))
      return {}
    },
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  await step()
  assert.deepEqual(origin,[0,-54,-1])
  await step()
  assert.deepEqual(origin,[0,-54,-2])
})

test('岩浆搜索在到达矿底前反复停在同一处，改挖受支撑的干侧路', async () => {
  const start=[0,-46,0], exit=[0,-46,-1]
  let origin=start, failedExplorations=0
  const cleared=new Set()
  const m={anchor:[0,64,30],hutSkipped:true,nether:{bedVerified:true,bedDoorClosed:true,lighting:{done:true}}}
  const a={status:{dimension:'overworld',on_ground:true,health:20,pos:origin},here:()=>origin,
    count:item=>Number(item==='bucket'),tool:()=> 'diamond_pickaxe',find:async()=>[],refresh:async()=>{},
    block:async pos=>({ name:cleared.has(pos.join(',')) ? 'air' :
      pos.join(',')===exit.join(',') ? 'gravel' : 'deepslate',diggable:true }),
    move:async pos=>{a.status.pos=origin=pos},stair:async()=>false,
    explore:async()=>{failedExplorations++;return false},
    call:async(endpoint,body)=>{
      if (endpoint==='advancements') return {advancements:[]}
      assert.equal(endpoint,'dig')
      cleared.add(body.pos.join(','))
      return {}
    },
  }
  for (let attempt=0;attempt<3;attempt++) await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(failedExplorations,2)
  assert.deepEqual(origin,exit)
  assert.deepEqual([...cleared],['0,-45,-1','0,-46,-1'])
})

test('自然砂砾从干岸接近才挖，跳过正下方深洞和失败目标', async () => {
  const state={ready:true,alive:true,dimension:'overworld',on_ground:true,pos:[.5,64,.5],health:20,food:20}
  const deep=[0,40,0], blocked=[8,63,-5], shore=[14,63,3], moves=[], digs=[]
  let gravel=0
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:gravel?[{name:'gravel',count:gravel}]:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[deep,blocked,shore].map(pos=>({pos,dist:Math.hypot(...pos.map((v,i)=>v-state.pos[i]))}))}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if ([deep,blocked,shore].some(p=>p.join(',')===body.pos.join(','))) return {name:'gravel'}
      if (x===14 && z===4 && y===64) return {name:'water'}
      return {name:y<64?'stone':'air'}
    }
    if (name==='move_to') {
      assert.ok(body.allow_partial && body.timeout<=3200)
      moves.push(body.pos)
      if (body.pos[2]<0) throw Object.assign(Error('unreachable'),{code:'path_not_found'})
      state.pos=body.pos.map((v,i)=>i===1?v:v+.5)
      throw Object.assign(Error('partial progress'),{code:'timeout'})
    }
    if (name==='dig') {
      assert.deepEqual(body.pos,shore)
      assert.equal(body.collect,false)
      assert.ok(Math.hypot(...body.pos.map((v,i)=>v-state.pos[i]))<4.4)
      digs.push(body.pos);gravel++;return {dug:'gravel'}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await a.harvestNaturalGravel()
  assert.equal(moves.length,2)
  assert.deepEqual(digs,[])
  await a.harvestNaturalGravel()
  assert.deepEqual(digs,[shore])
  assert.equal(moves.length,2)
  assert.equal(a.count('gravel'),1)
})

test('下界门点火用已有砂砾在岸上反复试燧石', async () => {
  const portal=[0,64,0], shore=[8,64,0], gravel=[9,64,0], events=[]
  let placed=false
  const m={anchor:portal,nether:{portal,table:[5,64,0],enchanted:true,bedVerified:true,bedDoorClosed:true}}
  const a={
    status:{dimension:'overworld',on_ground:true}, here:()=>shore,
    count:name=>Number(name==='gravel'&&!placed),
    block:async pos=>({name:pos.join(',')===portal.join(',')?'air':pos[0]<7?'obsidian':pos[1]<64?'stone':
      pos.join(',')===gravel.join(',') && placed?'gravel':'air'}),
    find:()=>assert.fail('优先使用背包里的砂砾'),
    placeAt:async (item,pos)=>{events.push([item,pos]);placed=true},
    call:async (action,body)=>{events.push([action,body.pos]);placed=false;return {}},
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(await step(),'在干燥位置获取燧石')
  assert.deepEqual(m.nether.flintGravel,gravel)
  assert.equal(await step(),'在干燥位置获取燧石')
  assert.equal(m.nether.flintGravel,undefined)
  assert.deepEqual(events,[['gravel',gravel],['dig',gravel]])
})

test('下界门框完工后优先熔炼已有粗铁制作打火石', async () => {
  const portal=[0,64,0], stock={flint:1,raw_iron:1,coal:1}, operations=[]
  const m={anchor:portal,nether:{portal,table:[5,64,0],enchanted:true,bedVerified:true,bedDoorClosed:true}}
  const a={
    status:{dimension:'overworld'}, here:()=>portal,
    count:name=>stock[name] || 0,
    block:async pos=>({name:pos.join(',')===portal.join(',')?'air':'obsidian'}),
    takeStored:async()=>false,
    gather:()=>assert.fail('已有粗铁时不继续寻找铁矿'),
    smelt:async (...args)=>{operations.push(args);stock.iron_ingot=1},
    station:async()=>true, craft:async item=>operations.push(item),
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(await step(),'补充打火石所需铁锭')
  assert.equal(await step(),'制作打火石')
  assert.deepEqual(operations,[['raw_iron','coal',1],'flint_and_steel'])
})

test('先用已有粗金做金靴，核实已穿着后才走进下界门', async () => {
  const portal=[0,64,0], stock={raw_gold:4}, operations=[]
  const m={anchor:portal,nether:{portal,entry:[8,58,15],table:[5,64,0],enchanted:true,
    bedVerified:true,bedDoorClosed:true,ruinedPortal:{obtained:true}}}
  const a={
    status:{dimension:'overworld',health:20}, here:()=>portal,
    inventory:{armor:{feet:{name:'diamond_boots'}},items:[{name:'birch_planks',count:1}]},
    count:name=>stock[name] || 0, tool:()=> 'diamond_pickaxe', sum:()=>8, has:()=>true,
    block:async pos=>({name:pos.join(',')===portal.join(',')?'nether_portal':'obsidian'}),
    takeStored:async()=>false,
    gather:async (kind,options)=>{
      assert.equal(kind,'coal')
      assert.deepEqual(options,{nearby:true})
      operations.push(['gather',kind])
      stock.coal=1
      return true
    },
    smelt:async (...args)=>{operations.push(args);stock.gold_ingot=4},
    station:async()=>true,
    craft:async item=>{operations.push(item);stock[item]=1},
    equip:async (item,slot)=>{operations.push([item,slot]);a.inventory.armor[slot]={name:item}},
    refresh:async()=>{},
    move:async pos=>{assert.deepEqual(pos,portal);throw Error('已尝试走进门')},
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(await step(),'为整批粗金备足燃料')
  assert.equal(await step(),'熔炼制作金靴所需的金锭')
  assert.equal(await step(),'制作下界用金靴')
  assert.equal(await step(),'穿上并核实下界用金靴')
  assert.equal(m.nether.goldBootsForNether,true)
  await assert.rejects(step,/已尝试走进门/)
  assert.deepEqual(operations,[['gather','coal'],['raw_gold','coal',4],'golden_boots',['golden_boots','feet']])
})

test('熔炼空桶所需三块粗铁时先备足两块木板', async () => {
  const anchor=[0,64,0], events=[]
  const m={anchor,hut:{center:anchor,complete:true},nether:{bedVerified:true,bedDoorClosed:true,lighting:{done:true}}}
  const a={
    status:{dimension:'overworld'},here:()=>anchor,
    count:name=>({raw_iron:3,water_bucket:1,birch_planks:1}[name] ?? 0),
    call:async ()=>({advancements:[]}),
    ensurePlanks:async count=>{events.push(count);return false},
    smelt:async ()=>assert.fail('木板不足时不应把原料放进炉里'),
  }
  assert.match(await expeditionStep(a,m,()=>{},{env:{},log(){}}),/保留水桶/)
  assert.deepEqual(events,[2])
})

test('只有石镐时先补铁镐和钻镐，跳过无掉落的黑曜石挖掘', async () => {
  const stock={stone_pickaxe:1,iron_ingot:3}
  const f=scenario(stock,{find:async()=>assert.fail('钻镐就绪前不搜索黑曜石')})
  f.a.status.dimension='overworld'
  const m={anchor:f.a.here(),nether:{}}
  const next=()=>expeditionStep(f.a,m,()=>{},{env:{},log(){}})
  assert.equal(await next(),'先补铁镐以采集备用钻石')
  assert.equal(f.a.tool('pickaxe'),'iron_pickaxe')
  assert.equal(await next(),'为黑曜石采集镐补充钻石')
  stock.diamond=3
  assert.equal(await next(),'用三颗钻石补做黑曜石采集镐')
  assert.equal(f.a.tool('pickaxe'),'diamond_pickaxe')
})

test('黑曜石先等背包腾出空位，再追回掉落，确认前不挖下一块', async () => {
  const origin=[0,11,0], checks=[]
  const m={anchor:origin,nether:{bedVerified:true,bedDoorClosed:true}}
  const a={
    status:{dimension:'overworld'},here:()=>origin,count:()=>0,
    inventory:{empty_slots:0},
    find:()=>assert.fail('已有掉落物时不应搜索下一块黑曜石'),
    recoverValuableDrops:async options=>{checks.push(options);return true},
  }
  const step=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.equal(await step(),'先清出黑曜石拾取空位')
  assert.deepEqual(checks,[])
  a.inventory.empty_slots=1
  assert.equal(await step(),'追回就近掉落的黑曜石')
  assert.deepEqual(checks,[{target:origin,names:['obsidian'],quick:true}])
})

for (const reachesLowerStand of [true,false]) test(`黑曜石优先同层挖掘并复查掉落（到达同层 ${reachesLowerStand}）`, async () => {
  const ore=[0,5,0], lower=[-1,5,0], upper=[1,6,0], actions=[]
  let position=[2,6,0]
  let obsidian=0
  const air=new Set(['-1,5,0','-1,6,0','1,6,0','1,7,0'])
  const a={
    status:{dimension:'overworld',on_ground:true},here:()=>position,refresh:async()=>{},
    count:name=>name==='obsidian'?obsidian:Number(name==='water_bucket'),
    find:async ([name])=>name==='obsidian'?[{pos:ore}]:[],
    tool:()=> 'diamond_pickaxe',
    block:async pos=>({name:air.has(pos.join(','))?'air':'stone'}),
    move:async pos=>{
      actions.push(['move',pos])
      if (reachesLowerStand || pos[1]===upper[1]) position=pos
    },
    equip:async ()=>{},
    call:async (name,body)=>{actions.push([name,body.pos]);return {}},
    recoverValuableDrops:async options=>{
      if (options.quick) return false
      assert.deepEqual(options,{target:ore,names:['obsidian'],preferStand:true})
      obsidian++
      return true
    },
  }
  const m={anchor:position,nether:{bedVerified:true,bedDoorClosed:true}}
  await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(actions,reachesLowerStand?
    [['move',lower],['dig',ore]]:[['move',lower],['move',upper],['dig',ore]])
  assert.equal(obsidian,1)
})

test('黑曜石安全站位暂时无路时，向该洞穴开台阶以免原地重试', async () => {
  const origin=[0,11,0], ore=[8,5,0], stand=[7,5,0], locations=[]
  let position=origin
  const m={anchor:origin,nether:{bedVerified:true,bedDoorClosed:true}}
  const a={
    status:{dimension:'overworld'},here:()=>position,count:name=>Number(name==='water_bucket'),
    find:async ([name])=>name==='obsidian' ? [{pos:ore}] : [],
    tool:kind=>kind==='pickaxe'?'diamond_pickaxe':undefined,
    block:async pos=>{
      const cell=pos.join(',')
      return {name:cell===stand.join(',') || cell==='7,6,0' ? 'air' : 'stone'}
    },
    move:async pos=>{
      locations.push(['move',pos])
      throw Object.assign(Error('no route'),{code:'path_not_found'})
    },
    explore:async ()=>locations.push(['explore']),
    stair:async (y,options)=>{locations.push(['stair',y,options]); return true},
  }
  for(let i=0;i<3;i++) await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(locations,[
    ['move',stand],['explore'],['explore'],['stair',5,{toward:stand,exploreIfBlocked:false}],
  ])
  position=[6,5,0]
  await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(locations.slice(-2),[['move',stand],['explore']])
})

test('下界薄岩层遇到实测干燥绕路时先跨高一级，再水平开路', async t => {
  const start=[-10,52,-21], up=[-11,53,-21], next=[-11,53,-20]
  const saved=process.env.MC_NMO_DEBRIS_ROUTE
  process.env.MC_NMO_DEBRIS_ROUTE=[start,up,next].map(point=>point.join(',')).join(';')
  t.after(()=>{
    if (saved===undefined) delete process.env.MC_NMO_DEBRIS_ROUTE
    else process.env.MC_NMO_DEBRIS_ROUTE=saved
  })
  let position=start
  const clear=new Set(['-10,52,-21','-10,53,-21','-10,54,-21','-11,53,-21','-11,54,-21'])
  const actions=[]
  const a={
    status:{dimension:'the_nether',on_ground:true,health:20},here:()=>position,refresh:async()=>{},
    count:()=>0,tool:()=> 'diamond_pickaxe',
    block:async pos=>({name:clear.has(pos.join(','))?'air':'netherrack',diggable:true}),
    move:async pos=>{actions.push(['move',pos]);position=pos},
    call:async (name,body)=>{assert.equal(name,'dig');actions.push(['dig',body.pos]);clear.add(body.pos.join(','));return {}},
    stair:async()=>assert.fail('应沿实测干燥路径绕开薄岩层'),
  }
  const m={nether:{entry:start,breadcrumbs:[start]}}
  await expeditionStep(a,m,()=>{},{env:{},log(){}})
  await expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.deepEqual(actions,[['move',up],['dig',[-11,54,-20]],['dig',next],['move',next]])
})

test('下界薄岩层不能继续下挖时，先横向靠近有支撑的矿道', async () => {
  const start=[0,37,0], west=[-1,37,0], operations=[]
  let position=start, stairs=0
  const open=new Set(['0,37,0','0,38,0'])
  const m={nether:{entry:start,breadcrumbs:[start]}}
  const a={
    status:{dimension:'the_nether',on_ground:true,health:20}, here:()=>position,
    count:()=>0, tool:()=> 'diamond_pickaxe',
    gather:async()=>false, stair:async()=>{stairs++;return false}, refresh:async()=>{},
    block:async ([x,y,z])=>({name:open.has([x,y,z].join(','))?'air':
      (x===-4 && z===0 || x>=-4 && x<=1 && z===0 && y>=36)?'netherrack':'air',diggable:true}),
    move:async pos=>{operations.push(['move',pos]);position=pos},
    call:async (action,body)=>{assert.equal(action,'dig');operations.push(['dig',body.pos]);open.add(body.pos.join(','));return {}},
    explore:()=>assert.fail('应先挖向已核实有支撑的方向'),
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'先采一块远古残骸')
  assert.deepEqual(operations,[['dig',[-1,38,0]],['dig',west],['move',west]])
  operations.length=0
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'先采一块远古残骸')
  assert.deepEqual(operations,[['dig',[-2,38,0]],['dig',[-2,37,0]],['move',[-2,37,0]]])
  assert.equal(stairs,1)
})

for (const torch of [false,true]) test(torch
  ? '薄洞顶的安全横移通道有火把时保留火把并继续下挖'
  : '下挖遇到薄洞顶时保留脚下石层，横移后继续安全下降', async () => {
  const state={ready:true,alive:true,dimension:'overworld',health:20,pos:[.5,29,.5],held:{name:'iron_pickaxe'}}
  const dug=new Set(), moves=[]
  const a=actions({async call(name,body){
    if(name==='status')return state
    if(name==='inventory')return {items:[{name:'iron_pickaxe',count:1}]}
    if(name==='get_entities')return {entities:[]}
    if(name==='get_block'){
      const [x,y,z]=body.pos, key=body.pos.join(',')
      if (torch && key==='1,29,0') return {pos:body.pos,name:'torch',diggable:true}
      const open=dug.has(key) || x===0&&z===0&&y>=29 || y<=27&&!(x===2&&z===0&&y===27)
      return {pos:body.pos,name:open?'air':'stone',diggable:!open}
    }
    if(name==='dig'){dug.add(body.pos.join(','));return {}}
    assert.equal(name,'move_to')
    const [x,y,z]=body.pos
    state.pos=[x+.5,y,z+.5]
    moves.push(body.pos)
    return {pos:state.pos}
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.stair(-53,{exploreIfBlocked:false}),true)
  assert.deepEqual(moves,[[1,29,0]])
  assert.equal(dug.has('1,28,0'),false)
  await a.refresh()
  assert.equal(await a.stair(-53,{exploreIfBlocked:false}),true)
  assert.deepEqual(moves,[[1,29,0],[2,28,0]])
  assert.equal(dug.has('1,29,0'),!torch)
})

test('小屋缺石料时，自动开台阶绕开已备场的小屋地基', async () => {
  const state={ready:true,alive:true,dimension:'overworld',health:20,on_ground:true,
    pos:[.5,79,.5],held:{name:'stone_pickaxe'}}
  const dug=[],moved=[]
  const memory={hut:{center:[3,81,0],prepared:true}}
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1}]}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const open=x===0 && z===0 && y>=79
      return {pos:body.pos,name:open?'air':'stone',diggable:!open}
    }
    if (name==='dig') { dug.push(body.pos); return {} }
    if (name==='move_to') {
      moved.push(body.pos)
      state.pos=body.pos.map((value,index)=>value+(index===1?0:.5))
      return {pos:state.pos}
    }
    assert.fail(name)
  }},memory,()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.stair(78,{exploreIfBlocked:false}),true)
  assert.deepEqual(moved,[[0,78,1]])
  assert.deepEqual(dug,[[0,80,1],[0,79,1],[0,78,1]])
})

test('向近处钻石开矿道时允许挖除有安全支撑的黏土', async () => {
  const target=[178,-6,374], entered=[173,-7,379]
  const state={ready:true,alive:true,dimension:'overworld',health:20,on_ground:true,
    pos:[172.5,-7,379.5],held:{name:'iron_pickaxe'}}
  const open=new Set(['172,-7,379','172,-6,379']), digs=[]
  const a=actions({async call(name,body) {
    if(name==='status') return state
    if(name==='inventory') return {items:[{name:'iron_pickaxe',count:1}]}
    if(name==='get_entities') return {entities:[]}
    if(name==='find_blocks') return {blocks:body.radius>7?[{name:'deepslate_diamond_ore',pos:target}]:[]}
    if(name==='get_block') {
      const pos=body.pos,key=pos.join(',')
      return {pos,name:open.has(key)?'air':key===target.join(',')?'deepslate_diamond_ore':
        pos[1]===-7||pos[1]===-6?'clay':'deepslate',diggable:true,harvest_tool_ok:true}
    }
    if(name==='dig') {digs.push(body.pos);open.add(body.pos.join(','));return {}}
    assert.equal(name,'move_to')
    assert.deepEqual(body.pos,entered)
    state.pos=[173.5,-7,379.5]
    return {pos:state.pos}
  }},{},()=>{},()=>{})
  await a.refresh()
  await a.gather('diamond')
  assert.deepEqual(digs,[[173,-6,379],entered])
  assert.deepEqual(state.pos,[173.5,-7,379.5])
})

test('下界结构在视野外时按已验证的短程站位前进', async () => {
  const start=[0,64,0], currentGoal=[-50,42,-100]
  const m={nether:{entry:start,breadcrumbs:[start],debris:true,loot:'0:0',
    objective:{kind:'visit',blockLocated:true,label:'下界要塞',key:'fortress:-50,42,-100',pos:currentGoal}}}
  const a={status:{dimension:'the_nether',health:20,food:20},here:()=>start,sum:()=>8,count:()=>0,
    inventory:{armor:{head:{name:'diamond_helmet'},chest:{name:'diamond_chestplate'},legs:{name:'diamond_leggings'}}},
    move:async()=>assert.fail('远距离结构不能直接调用 move'),
  }
  const result=await expeditionStep(a,m,()=>{},{env:{},log(){},advance:async (target,options)=>{
    assert.deepEqual(target,currentGoal)
    assert.equal(options.openBlockedRoute,true)
    return true
  }})
  assert.equal(result,'分段接近下界要塞')
})

test('要塞在低处且同层寻路受阻时，跳过岩浆边并走相邻干燥下行台阶', async () => {
  const start=[0,64,0], unsafe=[1,63,0], safe=[0,63,1], next=[1,62,1], target=[50,55,0]
  const m={nether:{entry:start,breadcrumbs:[start],debris:true,loot:'0:0',
    objective:{kind:'visit',blockLocated:true,label:'下界要塞',key:'fortress:50,42,0',pos:target}}}
  const blocks=new Map([
    ['1,62,0','netherrack'],['1,62,-1','lava'],['0,62,1','netherrack'],['1,61,1','netherrack'],
  ])
  for (let x=2;x<=8;x++) blocks.set([x,62-x,1].join(','),'netherrack')
  for (let x=9;x<=23;x++) blocks.set([x,54,1].join(','),'netherrack')
  blocks.set('24,53,1','netherrack')
  let position=start
  const a={
    status:{dimension:'the_nether',health:20,food:20,on_ground:true},here:()=>position,
    sum:()=>8,count:()=>0,tool:()=> 'diamond_pickaxe',refresh:async()=>{},
    inventory:{armor:{head:{name:'diamond_helmet'},chest:{name:'diamond_chestplate'},legs:{name:'diamond_leggings'}}},
    block:async point=>({name:blocks.get(point.join(','))??'air'}),
    move:async point=>{assert.notDeepEqual(point,unsafe);position=point},
  }
  const result=await expeditionStep(a,m,()=>{},{env:{},log(){},advance:async()=>false})
  assert.equal(result,'分段接近下界要塞')
  assert.deepEqual(position,safe)
  const continued=await expeditionStep(a,m,()=>{},{env:{},log(){},
    advance:async()=>assert.fail('成功下行后先走通这一段，避免回到高处')})
  assert.equal(continued,'分段接近下界要塞')
  assert.deepEqual(position,next)
  for (let x=2;x<=8;x++) {
    assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){},
      advance:async()=>assert.fail('连续安全下行时保持脱困路线')}),'分段接近下界要塞')
    assert.deepEqual(position,[x,63-x,1])
  }
  for (let x=9;x<=23;x++) {
    assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){},
      advance:async()=>assert.fail('同层持续进展时保持开路，避免回到斜坡')}),'分段接近下界要塞')
    assert.deepEqual(position,[x,55,1])
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){},
    advance:async()=>assert.fail('同层无实底时先试低一级干燥脚位')}),'分段接近下界要塞')
  assert.deepEqual(position,[24,54,1])
})

test('短距离要塞入口在高处且无法直达时，连续开挖上行台阶', async () => {
  const start=[0,55,0], entrance=[2,64,0], steps=[], cleared=new Set(['2,64,0','2,65,0'])
  let feet=start
  const m={nether:{entry:start,breadcrumbs:[start],debris:true,loot:'0:0',
    objective:{kind:'visit',blockLocated:true,label:'下界要塞',key:'fortress:2,64,0',pos:entrance,entrance}}}
  const a={
    status:{dimension:'the_nether',health:20,food:20,on_ground:true},here:()=>feet,
    sum:()=>8,count:()=>0,tool:()=> 'diamond_pickaxe',refresh:async()=>{},
    inventory:{armor:{head:{name:'diamond_helmet'},chest:{name:'diamond_chestplate'},legs:{name:'diamond_leggings'}}},
    block:async point=>({name:cleared.has(point.join(','))?'air':'netherrack',diggable:true}),
    call:async (name,body)=>{assert.equal(name,'dig');cleared.add(body.pos.join(','));return {}},
    move:async point=>{
      if (point.join(',')===entrance.join(',')) throw Object.assign(Error('no path'),{code:'path_not_found'})
      steps.push(point)
      feet=point
    },
  }
  for (let i=0;i<2;i++)
    assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'分段接近下界要塞')
  assert.deepEqual(steps,[[1,56,0],[2,57,0]])
})

test('已核实的要塞入口被砖栅栏隔开时，只清理挡路栅栏', async () => {
  const start=[-2,67,0], fence=[-1,68,0], entrance=[0,68,0], digs=[]
  let feet=start
  const blocks=new Map([['-1,67,0','nether_bricks'],['0,67,0','nether_bricks'],
    [fence.join(','),'nether_brick_fence']])
  const m={nether:{entry:start,breadcrumbs:[start],debris:true,loot:'0:0',
    objective:{kind:'visit',blockLocated:true,label:'下界要塞',key:'fortress:0,68,0',pos:entrance,entrance}}}
  const a={
    status:{dimension:'the_nether',health:20,food:20,on_ground:true},here:()=>feet,
    sum:()=>8,count:()=>0,tool:()=> 'diamond_pickaxe',refresh:async()=>{},
    inventory:{armor:{head:{name:'diamond_helmet'},chest:{name:'diamond_chestplate'},legs:{name:'diamond_leggings'}}},
    block:async point=>({name:blocks.get(point.join(','))??'air',diggable:true}),
    call:async (name,body)=>{assert.equal(name,'dig');digs.push(body.pos);blocks.delete(body.pos.join(','));return {}},
    move:async point=>{
      if (point.join(',')===entrance.join(',') && blocks.has(fence.join(',')))
        throw Object.assign(Error('no path'),{code:'path_not_found'})
      feet=point
    },
  }
  const context={env:{},log(){}}
  assert.equal(await expeditionStep(a,m,()=>{},context),'分段接近下界要塞')
  assert.deepEqual(digs,[fence])
  assert.equal(await expeditionStep(a,m,()=>{},context),'从核实的走廊进入下界要塞')
  assert.deepEqual(feet,fence)
})

test('从另一处踏上已记录的要塞走廊后，原地复核可采地狱疣', async () => {
  const feet=[0,68,0], entrance=[14,68,0], crop=[2,68,0], digs=[]
  const m={nether:{entry:feet,breadcrumbs:[feet],debris:true,loot:'0:0',
    objective:{kind:'visit',blockLocated:true,label:'下界要塞',key:'fortress:14,68,0',pos:entrance,entrance}}}
  let wart=0
  const a={
    status:{dimension:'the_nether',health:20,food:20,on_ground:true},here:()=>feet,
    sum:()=>8,count:item=>item==='nether_wart'?wart:0,refresh:async()=>{},
    inventory:{armor:{head:{name:'diamond_helmet'},chest:{name:'diamond_chestplate'},legs:{name:'diamond_leggings'}}},
    block:async ([x,y,z])=>({name:y===67 && z===0 ? (x===2?'soul_sand':'nether_bricks') : 'air'}),
    find:async ([name])=>name==='nether_wart'?[{pos:crop}]:[],
    call:async (name,body)=>{assert.equal(name,'dig');digs.push(body.pos);wart++},
  }
  const context={env:{},log(){},advance:async()=>assert.fail('已经在真实走廊上，应先收集身边可安全取得的材料')}
  assert.equal(await expeditionStep(a,m,()=>{},context),'从核实的走廊进入下界要塞')
  const result=await expeditionStep(a,m,()=>{},context)
  assert.equal(result,'沿实际站位采集地狱疣')
  assert.deepEqual(digs,[crop])
  assert.equal(m.nether.objective.entered,true)
})

test('要塞入口受阻时，尝试附近实际可走的下界砖站位', async () => {
  const start=[0,68,0], entrance=[4,68,0], foothold=[0,67,2], stand=[0,68,2]
  const m={nether:{entry:start,breadcrumbs:[start],debris:true,loot:'0:0',
    objective:{kind:'visit',blockLocated:true,label:'下界要塞',key:'fortress:4,68,0',pos:entrance,entrance}}}
  let feet=start
  const a={
    status:{dimension:'the_nether',health:20,food:20,on_ground:true},
    here:()=>feet,sum:()=>8,count:()=>0,refresh:async()=>{},
    inventory:{armor:{head:{name:'diamond_helmet'},chest:{name:'diamond_chestplate'},legs:{name:'diamond_leggings'}}},
    block:async ([x,y,z])=>({name:x===0 && y===67 && z===2?'nether_bricks':'air'}),
    find:async names=>{assert.ok(names.includes('nether_bricks'));return [{pos:foothold}]},
    move:async (point,range,options)=>{assert.deepEqual(options,{localStep:true});feet=point},
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'接近附近已核实的要塞走廊')
  assert.deepEqual(feet,stand)
})

test('绕行五段仍未接近要塞时，交回可开挖的进路', async () => {
  const target=[-40,64,0]
  const state={on_ground:true,dimension:'the_nether',pos:[.5,64,.5],health:20}
  const moves=[]
  const a={status:state,here:()=>state.pos.map(Math.floor),count:()=>64,has:()=>true,refresh:async()=>{},
    activeFoes:async foes=>foes,nearThreat:async()=>false,
    call:async name=>{assert.equal(name,'get_entities');return {entities:[]}},
    block:async ([x,y])=>({name:x===0 && (y===64 || y===65)?'air':'netherrack'})}
  const move=async ({pos})=>{moves.push(pos);state.pos=[pos[0]+.5,pos[1],pos[2]+.5]}
  for(let i=0;i<5;i++) assert.equal(await advanceNetherPath(a,target,move,{openBlockedRoute:true}),true)
  const moved=moves.length
  assert.equal(await advanceNetherPath(a,target,move,{openBlockedRoute:true}),false)
  assert.equal(moves.length,moved)
})

test('探索要塞时绕开一格干地外的岩浆，留出击退缓冲', async () => {
  const state={on_ground:true,dimension:'the_nether',pos:[.5,64,.5],health:20}
  const a={status:state,here:()=>state.pos.map(Math.floor),refresh:async()=>{},
    activeFoes:async foes=>foes,call:async name=>{assert.equal(name,'get_entities');return {entities:[]}},
    block:async ([x,y,z])=>({name:y<64?'netherrack':y===64 && z===2 && x>=1 && x<=8?'lava':'air'})}
  const moves=[]
  assert.equal(await advanceNetherPath(a,[20,64,0],async ({pos})=>{
    moves.push(pos)
    state.pos=[pos[0]+.5,pos[1],pos[2]+.5]
  },{openBlockedRoute:true}),true)
  assert.ok(moves[0][2]<0)
})

test('服务器已定位的远处要塞仍进入模型候选并分段接近', async t => {
  const start=[0,64,0], target=[-80,64,-12]
  t.mock.method(require('../agent/nmo-nether-tunnel'),'toward',async(a,pos)=>{assert.deepEqual(pos,target);return true})
  t.mock.method(globalThis,'fetch',async (_,request)=>{
    const {options}=JSON.parse(JSON.parse(request.body).messages[1].content)
    const choice=options.findIndex(option=>option.kind==='visit')
    assert.ok(choice>=0)
    assert.deepEqual(options[choice].pos,target)
    return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({choice,steps:['分段接近下界要塞']})}}]})}
  })
  const m={nether:{entry:start,breadcrumbs:[start],debris:true,loot:'0:0'}}
  const a={status:{dimension:'the_nether',health:20,food:20,pos:start},here:()=>start,sum:()=>8,count:()=>0,
    inventory:{items:[],armor:{head:{name:'diamond_helmet'},chest:{name:'diamond_chestplate'},legs:{name:'diamond_leggings'}}}}
  a.find=async types=>types.includes('nether_bricks')?[{name:'nether_bricks',pos:target}]:[]
  const result=await expeditionStep(a,m,()=>{},{env:{LLM_API_KEY:'fixture'},log(){}})
  assert.equal(result,'沿封闭下界隧道接近下界要塞')
})

test('下界绕开火源时按核实的前方路点规划，分段只走同一直线', async () => {
  const state={on_ground:true,dimension:'the_nether',pos:[.5,64,.5]}
  const floor=()=>state.pos.map(Math.floor)
  const actor={status:state,here:floor,refresh:async()=>{},activeFoes:async()=>[],
    block:async ([x,y,z])=>({name:y<64?'netherrack':y===64&&x===2&&z===0?'fire':'air'}),
    call:async action=>{assert.equal(action,'get_entities');return {entities:[]}},
  }
  const moved=await advanceNetherPath(actor,[15,64,0],async (body,trail)=>{
    assert.ok(trail.length>4)
    assert.ok(trail.every(([x,,z])=>Math.abs(x-2.5)+Math.abs(z-.5)>1))
    assert.ok(body.pos[0]===0 || body.pos[2]===0)
    assert.ok(Math.hypot(body.pos[0],body.pos[2])<=4)
    assert.deepEqual(body.stop_on,['hurt','death'])
    state.pos=[body.pos[0]+.5,64,body.pos[2]+.5]
  })
  assert.equal(moved,true)
})

test('下界爬回高处时不会让寻路走回刚离开的下一级', async () => {
  const state={on_ground:true,dimension:'the_nether',pos:[.5,64,.5]}
  const actor={status:state,here:()=>[0,64,0],activeFoes:async()=>[],
    block:async ([x,y,z])=>({name:z===0 && (x===0&&y===63 || x>0&&y===62)?'netherrack':'air'}),
    call:async action=>{assert.equal(action,'get_entities');return {entities:[]}},
  }
  assert.equal(await advanceNetherPath(actor,[6,64,0],async()=>assert.fail('只能通过低一格的地面'),
    {allowBridge:false,minY:64}),false)
})

test('下界高处的返程接点可用预先核实的转角斜坡接回', async () => {
  const start=[2,55,3], landing=[-1,59,-2]
  const state={on_ground:true,health:20,dimension:'the_nether',pos:[2.5,55,3.5]}
  const floors=new Set(['2,54,3','-1,58,-2'])
  const path=[]
  let stock=12
  const actor={status:state,here:()=>state.pos.map(Math.floor),refresh:async()=>{},
    has:name=>name==='shield',count:name=>name==='netherrack'?stock:0,nearThreat:async()=>false,
    block:async pos=>({name:floors.has(pos.join(','))?'netherrack':'air'}),
    call:async (action,{pos}={})=>{
      if (action==='get_entities') return {entities:[]}
      assert.equal(action,'place')
      assert.ok(stock>0)
      stock--
      floors.add(pos.join(','))
    },
  }
  const move=async ({pos})=>{
    const [x,y,z]=pos, before=actor.here()
    assert.ok(floors.has([x,y-1,z].join(',')))
    assert.equal(Math.abs(x-before[0])+Math.abs(z-before[2]),1)
    assert.ok(y>=before[1] && y<=before[1]+1)
    state.pos=[x+.5,y,z+.5]
    path.push(pos)
  }
  for (let i=0;i<8;i++) assert.equal(await climbNetherReturnRamp(actor,i===0?landing:null,move),true)
  assert.deepEqual(actor.here(),landing)
  assert.deepEqual(path[0],[start[0]-1,start[1],start[2]])
})

test('断崖对岸有连续落脚点时，每次先搭好并核对承重块再迈步', async () => {
  const status={on_ground:true,health:20,dimension:'the_nether',pos:[.5,64,.5]}
  const placed=new Set(), movement=[]
  const actor={status,here:()=>status.pos.map(Math.floor),refresh:async()=>{},activeFoes:async()=>[],
    nearThreat:async()=>false,count:()=>64,has:name=>name==='shield',
    block:async ([x,y,z])=>({name:placed.has([x,y,z].join(','))?'cobblestone':
      y===63 && (x===0 && z===0 || x>=5 && Math.abs(z)<=1)?'netherrack':'air'}),
    call:async (action,body)=>{
      if (action==='get_entities') return {entities:[]}
      assert.equal(action,'place')
      assert.equal(body.item,'cobblestone')
      placed.add(body.pos.join(','))
    },
  }
  for (let i=1;i<=5;i++) {
    assert.equal(await advanceNetherPath(actor,[20,64,0],async (body,preview)=>{
      assert.deepEqual(body.pos,[i,64,0])
      assert.deepEqual(preview,[[i+.5,64,.5]])
      assert.notEqual((await actor.block([i,63,0])).name,'air')
      status.pos=[i+.5,64,.5]
      movement.push(i)
    }),true)
  }
  assert.equal(placed.size,4)
  assert.deepEqual(movement,[1,2,3,4,5])
})

test('下界断崖能向较低的实底岸边搭桥并逐格验证桥面', async () => {
  let feet=[0,64,0]
  const target=[20,62,0], blocks=new Map(), moves=[], placed=[]
  const state={dimension:'the_nether',health:20,on_ground:true,pos:[.5,64,.5]}
  const a={
    here:()=>feet,status:state,count:()=>64,has:()=>true,refresh:async()=>{},nearThreat:async()=>false,
    block:async ([x,y,z])=>({name:blocks.get([x,y,z].join(',')) ??
      (x<=0 && y<=63 || x>=5 && y<=61 ? 'netherrack' : 'air')}),
    call:async (name,body)=>{
      if (name==='get_entities') return {entities:[]}
      assert.equal(name,'place')
      blocks.set(body.pos.join(','),body.item)
      placed.push(body.pos)
      return {}
    },
  }
  const move=async ({pos})=>{
    feet=pos
    state.pos=[pos[0]+.5,pos[1],pos[2]+.5]
    moves.push(pos)
  }
  for (let i=0;i<5;i++)
    assert.equal(await advanceNetherPath(a,target,move,{openBlockedRoute:true,bridgeOnly:true}),true)
  assert.deepEqual(moves,[[1,64,0],[2,64,0],[3,63,0],[4,63,0],[5,62,0]])
  assert.ok(placed.some(pos=>pos.join(',')==='2,62,0'))
  assert.ok(placed.some(pos=>pos.join(',')==='3,62,0'))
})

test('下界近处无对岸时能规划较长的可落脚桥线', async () => {
  let feet=[0,64,0]
  const target=[65,66,0], template=new Map()
  const state={dimension:'the_nether',health:20,on_ground:true,pos:[.5,64,.5]}
  const a={
    status:state,here:()=>feet,count:()=>64,has:()=>true,refresh:async()=>{},nearThreat:async()=>false,
    block:async ([x,y,z])=>({name:template.get([x,y,z].join(',')) ??
      (x<=0 && y<=63 || x>=34 && y<=65 ? 'netherrack' : 'air')}),
    call:async (name,body)=>{
      if (name==='get_entities') return {entities:[]}
      assert.equal(name,'place')
      template.set(body.pos.join(','),body.item)
      return {}
    },
  }
  const move=async ({pos})=>{
    feet=pos
    state.pos=[pos[0]+.5,pos[1],pos[2]+.5]
  }
  for (let i=0;i<34;i++)
    assert.equal(await advanceNetherPath(a,target,move,{openBlockedRoute:true,bridgeOnly:true}),true)
  assert.deepEqual(feet,[34,66,0])
})

test('下界正面无桥线时可搭向侧后方较高的干燥实底', async () => {
  let feet=[0,64,0]
  const target=[25,66,10], blocks=new Map(), messages=[]
  const state={dimension:'the_nether',health:20,on_ground:true,pos:[.5,64,.5]}
  const a={
    status:state,here:()=>feet,count:()=>64,has:()=>true,refresh:async()=>{},nearThreat:async()=>false,
    block:async ([x,y,z])=>({name:blocks.get([x,y,z].join(',')) ??
      (x<=0 && z>=0 && y<=63 || Math.abs(x)<=1 && z<=-5 && y<=66 ? 'netherrack' : 'air')}),
    call:async (name,body)=>{
      if (name==='get_entities') return {entities:[]}
      assert.equal(name,'place')
      blocks.set(body.pos.join(','),body.item)
      return {}
    },
  }
  const move=async ({pos})=>{
    feet=pos
    state.pos=[pos[0]+.5,pos[1],pos[2]+.5]
  }
  for (let i=0;i<5;i++)
    assert.equal(await advanceNetherPath(a,target,move,{openBlockedRoute:true,bridgeOnly:true,
      bridgeLog:message=>messages.push(message)}),true)
  assert.deepEqual(feet,[0,67,-5])
  assert.deepEqual(messages,['已核实桥线 0,64,0 → 0,67,-5'])
})

test('下界桥线的直坡被凸岩挡住时，能调整台阶高度绕过', async () => {
  let feet=[0,64,0]
  const target=[25,67,0], placed=new Map(), traversed=[]
  const state={dimension:'the_nether',health:20,on_ground:true,pos:[.5,64,.5]}
  const a={
    status:state,here:()=>feet,count:()=>64,has:()=>true,refresh:async()=>{},nearThreat:async()=>false,
    block:async ([x,y,z])=>({name:placed.get([x,y,z].join(',')) ??
      (x<=0 && y<=63 || x===1 && y===64 && z===0 || x>=6 && y<=66 ? 'netherrack' : 'air')}),
    call:async (name,body)=>{
      if (name==='get_entities') return {entities:[]}
      assert.equal(name,'place')
      placed.set(body.pos.join(','),body.item)
      return {}
    },
  }
  const move=async ({pos})=>{
    feet=pos
    state.pos=[pos[0]+.5,pos[1],pos[2]+.5]
    traversed.push(pos)
  }
  for (let i=0;i<6;i++)
    assert.equal(await advanceNetherPath(a,target,move,{openBlockedRoute:true,bridgeOnly:true}),true)
  assert.deepEqual(traversed[0],[1,65,0])
  assert.deepEqual(feet,[6,67,0])
})

test('下界可沿逐格转向的桥线越过岩浆并落到斜对岸', async () => {
  let feet=[0,64,0]
  const target=[22,64,22], placed=new Map()
  const state={dimension:'the_nether',health:20,on_ground:true,pos:[.5,64,.5]}
  const a={
    status:state,here:()=>feet,count:()=>64,has:()=>true,refresh:async()=>{},nearThreat:async()=>false,
    block:async ([x,y,z])=>({name:placed.get([x,y,z].join(',')) ??
      (y===63 && (x<=0 && z<=0 || x>=3 && z>=3) ? 'netherrack' : y===61 ? 'lava' : 'air')}),
    call:async (name,body)=>{
      if (name==='get_entities') return {entities:[]}
      assert.equal(name,'place')
      placed.set(body.pos.join(','),body.item)
      return {}
    },
  }
  const move=async ({pos})=>{
    assert.equal(Math.abs(feet[0]-pos[0])+Math.abs(feet[2]-pos[2]),1)
    feet=pos
    state.pos=[pos[0]+.5,pos[1],pos[2]+.5]
  }
  for (let i=0;i<6;i++)
    assert.equal(await advanceNetherPath(a,target,move,{openBlockedRoute:true,bridgeOnly:true}),true)
  assert.deepEqual(feet,[3,64,3])
  assert.equal(placed.size,5)
})

test('远处恶魂能攻击到崖边时，停用暴露路段和搭桥', async () => {
  const ghast={name:'ghast',id:17,pos:[16,70,4]}
  const actor={status:{on_ground:true,health:20,dimension:'the_nether',pos:[.5,64,.5]},
    here:()=>[0,64,0],activeFoes:async entities=>entities,
    count:()=>64,has:name=>name==='shield',
    nearThreat:async (pos,foes,radius)=>radius===42 && foes.includes(ghast),
    block:async ([x,y,z])=>({name:y===63 && x>=0 && z===0?'netherrack':'air'}),
    call:async (action,body)=>{assert.equal(action,'get_entities');assert.ok(body.types.includes('ghast'));return {entities:[ghast]}},
  }
  assert.equal(await advanceNetherPath(actor,[20,64,0],async()=>assert.fail('恶魂射线覆盖崖边')),false)
})

test('近处的火挡住下界窄道时从现有站位扑灭，并核对火焰消失', async () => {
  const status={on_ground:true,health:20,dimension:'the_nether',pos:[.5,64,.5]}
  const fire=[1,64,0]
  let burning=true
  const actor={status,here:()=>[0,64,0],activeFoes:async entities=>entities,nearThreat:async()=>false,
    find:async types=>{assert.deepEqual(types,['fire','soul_fire']);return [{pos:fire}]},
    block:async ([x,y,z])=>({name:y===63 && x>=0 && z===0?'netherrack':
      burning && x===1 && y===64 && z===0?'fire':'air'}),
    call:async (action,body)=>{
      if (action==='get_entities') return {entities:[]}
      if (action==='get_block') return actor.block(body.pos)
      assert.equal(action,'dig')
      assert.deepEqual(body.pos,fire)
      assert.equal(body.collect,false)
      burning=false
    },
  }
  assert.equal(await advanceNetherPath(actor,[20,64,0],async()=>assert.fail('先在原地清火')),true)
  assert.equal(burning,false)
})

test('搭桥材料不足时从齐脚岩壁补采，保留脚下的承重块', async () => {
  const status={on_ground:true,health:20,dimension:'the_nether',pos:[.5,64,.5]}
  const wall=[1,64,0]
  const dug=[]
  const actor={status,here:()=>[0,64,0],tool:()=> 'diamond_pickaxe',count:name=>name==='netherrack'?6:0,
    nearThreat:async()=>false,refresh:async()=>{},
    find:async()=>[{name:'netherrack',pos:[0,63,0]},{name:'netherrack',pos:wall}],
    block:async ([x,y,z])=>({name:y===63 || x===1 && y===64 && z===0?'netherrack':'air'}),
    call:async (action,body)=>{
      if (action==='get_entities') return {entities:[]}
      if (action==='get_block') return actor.block(body.pos)
      assert.equal(action,'dig')
      assert.equal(body.collect,true)
      dug.push(body.pos)
    },
  }
  assert.equal(await advanceNetherPath(actor,[20,64,0],async()=>assert.fail('先补充搭桥材料')),true)
  assert.deepEqual(dug,[wall])
})

test('平顶地形补采双层岩石的侧边，保留去程路点下方', async () => {
  const status={on_ground:true,health:20,dimension:'the_nether',pos:[.5,64,.5]}
  const from=[0,64,0], preserved=[-2,64,0], allowed=[0,63,2]
  const dug=[]
  const actor={status,here:()=>from,tool:()=> 'diamond_pickaxe',count:()=>0,
    nearThreat:async()=>false,refresh:async()=>{},
    find:async()=>[[0,63,0],[-2,63,0],allowed].map(pos=>({name:'netherrack',pos})),
    block:async ([,y])=>({name:y<=63?'netherrack':'air'}),
    call:async (action,body)=>{
      if (action==='get_entities') return {entities:[]}
      if (action==='get_block') return actor.block(body.pos)
      assert.equal(action,'dig')
      dug.push(body.pos)
    },
  }
  assert.equal(await advanceNetherPath(actor,[20,64,0],async()=>assert.fail('先补足材料'),{protectedPath:[preserved]}),true)
  assert.deepEqual(dug,[allowed])
})

test('返程门旁高一格的平台可以走进底层，旧返程路点不会把 Bot 引走', async () => {
  const bottom=[9,58,15], middle=[9,59,15], from=[9,59,16]
  const m={nether:{entry:[8,58,15],returning:true,breadcrumbs:[[8,58,15],[-5,61,36]],debris:true}}
  const calls=[]
  const a={status:{dimension:'the_nether',alive:true,health:18,on_fire:true,pos:[9.5,59,16.6]},here:()=>from,
    find:async()=>[{pos:middle},{pos:bottom}],
    block:async pos=>({name: ({'9,57,15':'obsidian','9,58,15':'nether_portal','9,59,15':'nether_portal',
      '9,58,16':'netherrack'})[pos.join(',')] || 'air'}),
    move:async target=>assert.fail('应直接从门边平台走进底层：'+target),
    call:async (action,request)=>{calls.push([action,request]);a.status.dimension='overworld'},refresh:async()=>{},
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'穿过下界门回基地')
  assert.equal(calls.length,1)
  assert.equal(calls[0][0],'control')
  assert.equal(calls[0][1].forward,true)
  assert.deepEqual(calls[0][1].stop_on,['death'])
  assert.ok(Math.abs(calls[0][1].yaw)<.01)
  assert.ok(m.nether.restUntil>Date.now())
})

test('下界跌落途中不写返程路标，回程剔除坏路标并尝试爬回原路', async () => {
  const entry=[0,58,0], upland=[26,70,-16], falling=[28,42,-16], lava=[28,26,-16]
  const m={nether:{entry,breadcrumbs:[entry,upland],debris:true}}
  const status={dimension:'the_nether',health:20,on_ground:false,pos:[28.5,42.5,-15.5]}
  let p=falling
  const a={status,here:()=>p}
  const context={env:{},log(){},advance:async()=>assert.fail('先用镐检查上行台阶')}
  assert.equal(await expeditionStep(a,m,()=>{},context),'等到落脚后继续下界行动')
  assert.deepEqual(m.nether.breadcrumbs,[entry,upland])
  m.nether.breadcrumbs.push(falling,lava)
  m.nether.returning=true
  status.on_ground=true
  p=[28,33,-14]
  status.pos=[28.5,33,-13.5]
  a.tool=()=> 'diamond_pickaxe'
  a.block=async ([x,y,z])=>({name:y===69?'netherrack':y<28?'lava':'air'})
  a.stair=async (y,options)=>{
    assert.equal(y,upland[1])
    assert.deepEqual(options,{toward:upland,exploreIfBlocked:false})
    return true
  }
  assert.equal(await expeditionStep(a,m,()=>{},context),'挖安全台阶接回返程路线')
  assert.deepEqual(m.nether.breadcrumbs,[entry,upland])
})

test('下界回程从已承重的平台搭向更高的落脚处', async () => {
  const start=[0,37,0], blocks=new Map([['0,36,0','netherrack']]), actions=[]
  let p=start
  const actor={here:()=>p,count:name=>name==='cobblestone'?1:4,refresh:async()=>{},
    block:async point=>({name:blocks.get(point.join(',')) || 'air'}),
    placeAt:async (name,point)=>{
      assert.equal(name,'netherrack')
      blocks.set(point.join(','),name)
      actions.push(['place',point])
    },
    move:async point=>{assert.equal(blocks.get('1,37,0'),'netherrack');actions.push(['move',point]);p=point},
  }
  assert.equal(await buildReturnStep(actor,start,[5,43,0],{scaffold:true,materials:['cobblestone','netherrack']}),true)
  assert.deepEqual(actions,[['place',[1,36,0]],['place',[1,37,0]],['move',[1,38,0]]])
})

test('上行返程先垫回相邻旧台阶的支撑，避免不断尝试远处路点', async () => {
  const origin=[0,46,0], landing=[0,47,1], support=[0,46,1], surface=[0,70,20]
  const cells=new Map([['0,45,0','stone'],['1,46,1','granite'],['-1,46,1','gravel']])
  const calls=[]
  let pos=origin
  const a={
    status:{on_ground:true},here:()=>pos,count:name=>name==='cobblestone'?1:0,refresh:async()=>{},
    block:async point=>({name:cells.get(point.join(','))||'air'}),
    placeAt:async (item,point)=>{assert.equal(item,'cobblestone');calls.push(point);cells.set(point.join(','),item)},
    move:async point=>{assert.equal(cells.get(support.join(',')),'cobblestone');calls.push(point);pos=point},
    call:async()=>assert.fail('应先修复眼前的缺口'),
  }
  const m={returnTrail:{points:[surface,landing,origin],cursor:2}}
  assert.equal(await followRecordedExit(a,m,surface,()=>{},()=>{},'',undefined,{shortClimb:true}),true)
  assert.deepEqual(calls,[support,landing])
  assert.equal(m.returnTrail.cursor,1)
})

test('连续返程开台阶时先核对下一格，不重试较远的记录点', async () => {
  const origin=[0,46,0], landing=[1,47,0], surface=[0,70,20]
  const cells=new Map([['0,45,0','stone'],['1,45,0','stone'],['1,48,0','stone']])
  const commands=[]
  let pos=origin
  const a={
    status:{on_ground:true},here:()=>pos,count:()=>3,refresh:async()=>{},tool:()=> 'diamond_pickaxe',
    block:async point=>({name:cells.get(point.join(','))||'air',diggable:true}),
    call:async (action,{pos})=>{assert.equal(action,'dig');commands.push(action);cells.delete(pos.join(','));return {}},
    placeAt:async (item,point)=>{commands.push('place');cells.set(point.join(','),item)},
    move:async point=>{commands.push('move');pos=point},
  }
  const m={returnTrail:{points:[surface,[4,47,0],origin],cursor:2,verifiedClimb:{pos:origin,remaining:2}}}
  assert.equal(await followRecordedExit(a,m,surface,()=>{},()=>{},'',undefined,
    {shortClimb:true,preferVerifiedStairs:true}),true)
  assert.deepEqual(pos,landing)
  assert.deepEqual(commands,['dig','place','move'])
  assert.deepEqual(m.returnTrail.verifiedClimb,{pos:landing,remaining:1})
})

test('下界返程可挖开诡异疣块上台阶，并保留脚下承重块', async () => {
  const start=[100,46,-15], stand=[101,47,-15], blockAbove=[101,48,-15]
  const blocks=new Set([[101,46,-15],stand,blockAbove].map(point=>point.join(',')))
  const digs=[]
  let position=start
  const actor={status:{on_ground:true},here:()=>position,tool:()=> 'diamond_pickaxe',
    block:async point=>blocks.has(point.join(','))?{name:'warped_wart_block',diggable:true}:{name:'air'},
    call:async (action,{pos})=>{assert.equal(action,'dig');digs.push(pos);blocks.delete(pos.join(','));return {}},
    move:async point=>{position=point},refresh:async()=>{},
  }
  assert.equal(await cutReturnPassage(actor,[95,73,-39],()=>{},undefined,{netherClimb:true}),true)
  assert.deepEqual(position,stand)
  assert.deepEqual(digs,[blockAbove,stand])
  assert.ok(blocks.has('101,46,-15'))
})

test('下界岩浆里朝已核实的近岸上浮，掉血不打断这段动作', async () => {
  const origin=[0,31,0], requests=[]
  const m={nether:{entry:[8,58,15],breadcrumbs:[[8,58,15]],debris:true}}
  const a={status:{dimension:'the_nether',in_lava:true,health:9},here:()=>origin,
    block:async ([x,y,z])=>({name:y>31?'air':x===2 && z===0?'netherrack':'lava'}),
    call:async (action,request)=>requests.push([action,request]),
  }
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'靠向已核实的岩浆边缘')
  assert.deepEqual(requests,[['posture',{jump:true,stop_on:['death']}],
    ['control',{yaw:-Math.PI/2,pitch:0,forward:true,jump:true,ms:850,stop_on:['death']}]])
  assert.equal(m.nether.returning,true)
})

test('负伤返回基地且饱食度不足时，先吃饭再等自然回血', async () => {
  const anchor=[0,68,0]
  const m={anchor,nether:{entry:[8,58,15],returning:true,storedDebris:true,
    table:[1,68,0],enchanted:true,bedVerified:true,bedDoorClosed:true}}
  const a={status:{dimension:'overworld',health:15.5,food:17},here:()=>anchor,sum:()=>8,count:()=>0,
    food:async options=>assert.deepEqual(options,{onlyEat:true})}
  assert.equal(await expeditionStep(a,m,()=>{},{env:{},log(){}}),'在基地进食并回血')
  assert.equal(m.nether.returning,true)
})

test('带回天然酿药材料后补采沙子，采集途中保留返程任务', async () => {
  const home=[0,68,0], sand=[13,66,0]
  const items=[{name:'nether_wart',count:1},{name:'blaze_rod',count:2},{name:'cobblestone',count:4}]
  const status={dimension:'overworld',alive:true,health:20,food:20,pos:home}
  const m={anchor:home,nether:{entry:[8,58,15],returning:true,storedDebris:true,
    table:[1,68,0],enchanted:true,bedVerified:true,bedDoorClosed:true}}
  const a={status,here:()=>status.pos,sum:()=>8,count:name=>items.find(item=>item.name===name)?.count??0,
    block:async()=>({name:'air'}),
    call:async (action,body)=>{
      if (action==='status') return status
      if (action==='inventory') return {items}
      if (action==='get_block') return {name:'air'}
      assert.equal(action,'dig')
      assert.deepEqual(body.pos,sand)
    },
    move:async()=>assert.fail('补采沙子期间继续采集'),
    find:async types=>{assert.deepEqual(types,['sand']);return [{pos:sand,dist:2}]},
  }
  const context={env:{},log(){}}
  assert.equal(await expeditionStep(a,m,()=>{},context),'为酿药准备玻璃瓶')
  assert.equal(m.nether.brewSand,true)
  status.pos=[12,67,0]
  assert.equal(await expeditionStep(a,m,()=>{},context),'采集酿药瓶所需的沙子')
  assert.equal(m.nether.returning,true)
})

test('后期试炼密室以服务器实际成就为准，随后从已记录站位返回基地', async () => {
  const armor = Object.fromEntries(['helmet','chestplate','leggings','boots'].map(part => [part,{name:'diamond_' + part}]))
  const operations = []
  const a = {
    status: { dimension:'overworld', health:20, food:20 }, inventory: { armor, offhand:{name:'shield'} },
    here: () => [20,-18,16], sum: () => 10,
    call: async (action, input) => {
      operations.push([action,input.ids])
      return { advancements:[{id:'minecraft:adventure/minecraft_trials_edition'}] }
    },
    move: async (pos, range) => operations.push(['move',pos,range]),
  }
  const m = { anchor:[0,64,0], nether:{completed:true,trialChamber:{pos:[22,-19,16]}} }
  const context = { env:{LLM_API_KEY:'test'}, log() {} }
  assert.equal(await expeditionStep(a,m,() => {},context), '已获得试炼密室成就，返回基地')
  assert.equal(m.nether.trialAchievement, true)
  assert.equal(m.nether.trialChamber, undefined)
  assert.equal(await expeditionStep(a,m,() => {},context), '试炼密室侦察后返回基地')
  assert.deepEqual(operations, [['advancements',['minecraft:adventure/minecraft_trials_edition']],['move',[0,64,0],4]])
})

test('补给站完成后由 AIA 决定是否跳过小屋，重启后继续后续路线', async () => {
  const f=scenario({diamond_pickaxe:1,diamond_sword:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{unlocked:true,anchor:f.a.here()})
  f.a.has=item=>item==='shield'
  f.a.inventory.offhand={name:'shield'}
  const depot = new Map(DEPOT.map(part=>[
    part.offset.map((v,i)=>v+f.m.anchor[i]).join(','),part.names[0],
  ]))
  f.a.block=async pos=>({name:depot.get(pos.join(',')) || 'air'})
  const expedition=async()=> '继续附魔与下界路线'
  const model=async ({options,hutBlocksPlaced})=>{
    assert.equal(hutBlocksPlaced,0)
    assert.match(options[0].label,/继续建造小屋/)
    assert.match(options[1].label,/跳过小屋/)
    return 1
  }
  let saved
  const save=()=>{saved=JSON.stringify(f.m)}
  assert.equal(await runStep(f.a,f.m,save,strategy(f.a,f.m),()=>{},expedition,model),'已跳过小屋施工')
  const resumed=JSON.parse(saved)
  assert.equal(resumed.hutSkipped,true)
  assert.equal(resumed.hut,undefined)
  assert.equal(await runStep(f.a,resumed,()=>{},strategy(f.a,resumed),()=>{},expedition,
    async()=>assert.fail('跳过小屋的决定应保存')),'继续附魔与下界路线')
})

test('旧存档可保留施工选择，也可放弃材料卡住的小屋', async () => {
  const anchor=[0,64,0], hut={center:[7,64,0],index:56,prepared:true}
  const expedition=async()=>assert.fail('本步只处理施工选择')
  for(const choice of [0,1,undefined]) {
    const m={anchor,unlocked:true,hut:{...hut},needed:'wooden_slab'}
    const f=scenario({}, {ensurePlanks:async()=>false})
    Object.assign(f.a.status,{on_ground:true})
    const result=await baseStep(f.a,m,()=>{},()=>{},expedition,async ({blocked,hutBlocksPlaced})=>{
      assert.equal(blocked,'wooden_slab')
      assert.equal(hutBlocksPlaced,56)
      return choice
    })
    assert.equal(m.hut.index,56)
    assert.equal(m.hutSkipped,choice===1 ? true : undefined)
    assert.equal(m.needed,choice===1 ? undefined : 'wooden_slab')
    assert.equal(result,choice===1 ? '已跳过小屋施工' : undefined)
  }
})

test('下界门点亮后夜间只就地备粮，天亮后恢复狩猎，装备齐全可立即过门',async()=>{
  const f=scenario({diamond_pickaxe:1,diamond_sword:1,dirt:12}),{a,m}=f
  const portal=[8,64,0],blocks=new Map(),requests=[]
  Object.assign(m,{anchor:a.here(),hutSkipped:true,nether:{table:[3,64,0],enchanted:true,portal,
    portalVerified:true,lavaAdvancement:true,bedVerified:true,sleepAdvancement:true}})
  Object.assign(a.status,{dimension:'overworld',on_ground:true,time_of_day:16000})
  a.inventory.armor.feet={name:'golden_boots'}
  a.has=()=>true
  a.block=async p=>({name:p.join()===portal.join()?'nether_portal':p[0]>=6?'obsidian':
    blocks.get(p.join()) || (p[1]<64?'stone':'air')})
  a.food=async opts=>{requests.push(opts);return false}
  a.placeAt=async(i,p)=>blocks.set(p.join(),i)
  a.guardedDig=async p=>blocks.delete(p.join())
  const run=()=>expeditionStep(a,m,()=>{},{env:{},log(){}})
  assert.match(await run(),/暂停外出狩猎/)
  assert.deepEqual(requests,[{stock:8,withinReach:true}])
  assert.ok(m.shelter)
  a.status.time_of_day=600
  assert.match(await run(),/天亮/)
  assert.equal(m.shelter,undefined)
  assert.match(await run(),/补充食物/)
  assert.deepEqual(requests.at(-1),{stock:8,batch:true})
  a.status.time_of_day=17000
  await run()
  a.inventory.items.push({name:'cooked_porkchop',count:8})
  assert.match(await run(),/打开临时掩体/)
  assert.equal(m.shelter,undefined)
  const reached=Error('checked portal')
  a.move=async(p,r)=>{assert.deepEqual(p,portal);assert.equal(r,0);throw reached}
  await assert.rejects(run,error=>error===reached)
})

for (const inFurnace of [false,true])
test('夜间只剩最后一块生肉与原木时，就地制燃料并烤熟 '+inFurnace,async()=>{
  const pos=[1,64,0],bag=new Map([['oak_log',1],['porkchop',inFurnace?0:1]])
  const furnace={input:inFurnace?[{name:'porkchop',count:1}]:[],output:[],fuel:[]}
  let crafts=0
  const a=actions({async call(ep,body){
    if (ep==='status') return {pos:[.5,64,.5],food:20,health:20,dimension:'overworld',on_ground:true}
    if (ep==='inventory') return {items:[...bag].filter(([,count])=>count>0).map(([name,count])=>({name,count}))}
    if (ep==='find_blocks') return {blocks:[{name:'furnace',pos}]}
    if (ep==='get_block') return {name:body.pos.join()===pos.join()?'furnace':body.pos[1]<64?'stone':'air'}
    if (ep==='window/view') return {sections:furnace,info:{burning:false}}
    if (ep==='craft') {
      assert.deepEqual(body,{item:'oak_planks',count:4})
      crafts++;bag.set('oak_log',0);bag.set('oak_planks',4);return {}
    }
    if (ep==='window/act') {
      for (const op of body.ops) {
        if (op.op==='put') {
          assert.ok(bag.get(op.item)>=op.count)
          bag.set(op.item,bag.get(op.item)-op.count)
          furnace[op.to].push({name:op.item,count:op.count})
        } else {
          assert.equal(op.from,'output');bag.set('cooked_porkchop',1);furnace.output=[]
        }
      }
      return {}
    }
    assert.fail(ep)
  }},{},()=>{},()=>{})
  await a.refresh()
  const next=()=>a.food({stock:8,withinReach:true})
  assert.equal(await next(),true)
  assert.equal(crafts,1)
  assert.equal(furnace.input.length,inFurnace?1:0)
  assert.equal(await next(),true)
  assert.deepEqual(furnace.input,[{name:'porkchop',count:1}])
  assert.deepEqual(furnace.fuel,[{name:'oak_planks',count:1}])
  furnace.input=[];furnace.output=[{name:'cooked_porkchop',count:1}]
  await a.refresh()
  assert.equal(await next(),true)
  assert.equal(a.count('cooked_porkchop'),1)
})

for (const supply of ['loaded','cook','chest','eat','portable','none'])
test('下界夜间口粮只使用伸手可及的资源 '+supply,async()=>{
  const at=[1,64,0],site=['cook','loaded'].includes(supply)?'furnace':supply==='chest'?'barrel':null
  const items=['cook','portable','none'].includes(supply)?[{name:'porkchop',count:4},{name:'coal',count:1}]:[]
  if (supply==='portable') items.push({name:'furnace',count:1})
  if (supply==='eat') items.push({name:'cooked_beef',count:1})
  const ops=[]
  const a=actions({async call(ep,body) {
    if (ep==='status') return {ready:true,alive:true,dimension:'overworld',pos:[.5,64,.5],on_ground:true,
      health:18,food:supply==='eat'?15:20,time_of_day:16000}
    if (ep==='inventory') return {items}
    if (ep==='find_blocks') {assert.equal(body.radius,3);return {blocks:site?[{name:site,pos:at}]:[]}}
    if (ep==='get_block') return {name:site && body.pos.join()===at.join()?site:body.pos[1]<64?'stone':'air'}
    if (ep==='window/view') {
      assert.deepEqual(body.target.pos,at)
      return {info:{burning:false},sections:{input:[],fuel:[],output:supply==='loaded'?[{name:'cooked_beef',count:3}]:[],
        container:supply==='chest'?[{name:'cooked_chicken',count:12}]:[]}}
    }
    if (ep==='window/act') {ops.push(...body.ops);return {}}
    if (ep==='place' || ep==='use_item') {ops.push({op:ep,item:body.item});return {}}
    assert.fail('夜间就地备粮不应调用 '+ep)
  }},{furnace:[100,64,0]},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({stock:8,withinReach:true}),supply!=='none')
  if (supply==='cook') assert.deepEqual(ops,[{op:'put',item:'porkchop',count:4,to:'input'},{op:'put',item:'coal',count:1,to:'fuel'}])
  if (supply==='loaded') assert.equal(ops[0].from,'output')
  if (supply==='chest') assert.deepEqual(ops,[{op:'take',from:'container',item:'cooked_chicken',count:8}])
  if (supply==='eat') assert.deepEqual(ops,[{op:'use_item',item:'cooked_beef'}])
  if (supply==='portable') assert.deepEqual(ops,[{op:'place',item:'furnace'}])
  if (supply==='none') assert.deepEqual(ops,[])
})

test('远离已点亮的下界门时先在当前位置备粮，不读取未加载门框', async () => {
  const f=scenario({diamond_pickaxe:1})
  const portal=[-5,71,-57]
  const m={anchor:portal,hutSkipped:true,nether:{table:[3,64,0],enchanted:true,portal,
    portalVerified:true,lavaAdvancement:true}}
  f.a.here=()=>[128,67,25]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  f.a.block=async pos=>assert.fail('远处门框未加载，应留到回门时核验 '+pos)
  let stocks=0
  f.a.food=async options=>{assert.deepEqual(options,{stock:8,batch:true});stocks++}
  assert.equal(await expeditionStep(f.a,m,()=>{},{env:{},log(){}}),'进下界前补充食物')
  assert.equal(stocks,1)
})

test('已跳过的小屋即使缺床和睡眠成就也能走到下界门', async () => {
  const f=scenario({diamond_pickaxe:1,cooked_beef:8})
  const portal=[8,65,0]
  const m={anchor:f.a.here(),hutSkipped:true,nether:{
    table:[3,64,0],enchanted:true,portal,lavaAdvancement:true,
  }}
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  f.a.inventory.armor.feet={name:'golden_boots'}
  f.a.block=async pos=>({name:pos.join(',')===portal.join(',') ? 'nether_portal' : 'obsidian'})
  f.a.call=async (...args)=>assert.fail('无床时不应尝试睡觉 ' + args[0])
  const steppingIntoPortal=Error('测试在走入门框时结束')
  f.a.move=async (pos,radius)=>{
    assert.deepEqual(pos,portal)
    assert.equal(radius,0)
    throw steppingIntoPortal
  }
  await assert.rejects(expeditionStep(f.a,m,()=>{},{env:{},log(){}}),error=>error===steppingIntoPortal)
  assert.equal(m.nether.portalVerified,true)
  assert.equal(m.nether.goldBootsForNether,true)
})

test('跳过小屋仍可使用半成品里的床确认重生点', async () => {
  const f=scenario({})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  const m={anchor:f.a.here(),hutSkipped:true,hut:{center:[7,64,0]},nether:{}}
  const foot=[6,64,0],head=[6,64,-1]
  f.a.block=async pos=>({name:'white_bed',properties:{
    part:pos.join(',')===foot.join(',')?'foot':'head',facing:'north',
  }})
  f.a.call=async (name,body)=>{
    if(name==='events') return body.since===0 ? {last_seq:10} :
      {events:[{type:'chat',text:'Respawn point set'}]}
    assert.equal(name,'interact')
    assert.deepEqual(body.pos,head)
    return {slept:false}
  }
  assert.equal(await expeditionStep(f.a,m,()=>{},{env:{},log(){}}),'已设置基地重生点')
  assert.equal(m.nether.bedVerified,true)
  assert.deepEqual(m.nether.bed,head)
})

test('跳过小屋后可在补给站旁放床并继续放置附魔台', async () => {
  const f=scenario({white_bed:1,enchanting_table:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  const m={anchor:f.a.here(),hutSkipped:true,nether:{lavaAdvancement:true}}
  const world = new Map()
  f.a.block=async pos=>world.get(pos.join(',')) || {name:pos[1]===63?'dirt':'air'}
  f.a.move=async pos=>f.operations.push(['move',pos])
  f.a.placeAt=async (name,pos)=>{
    world.set(pos.join(','),{name,properties:{facing:'north',part:'foot'}})
    if(name==='white_bed') world.set('0,64,0',{name,properties:{facing:'north',part:'head'}})
    f.operations.push(['place',name,pos])
  }
  f.a.call=async (name,body)=>{
    if(name==='events') return body.since===0 ? {last_seq:1} :
      {events:[{type:'chat',text:'Respawn point set'}]}
    assert.equal(name,'interact')
    return {slept:false}
  }
  const next=()=>expeditionStep(f.a,m,()=>{},{env:{},log(){}})
  assert.equal(await next(),'在补给站旁放置独立床位')
  assert.equal(await next(),'已设置基地重生点')
  assert.equal(await next(),'摆放并核验附魔台')
  assert.deepEqual(m.nether.bed,[0,64,0])
  assert.deepEqual(m.nether.table,[3,64,-2])
})

test('工坊合成前背包已满时回储物桶存一组石料', async () => {
  const storage = DEPOT.find(piece => piece.id === 'storage').offset
  const calls = []
  const m = {anchor:[0,0,0], unlocked:true, needed:'hopper'}
  const a = {
    inventory:{empty_slots:0}, count:name => name === 'cobblestone' ? 236 : 0,
    here:() => [20,0,20], block:async () => ({name:'barrel'}),
    move:async (...args) => calls.push(args),
    call:async (...args) => calls.push(args), refresh:async () => {},
  }
  assert.equal(await baseStep(a,m,() => {},() => {}), '先回储物桶腾出合成空间')
  a.here = () => storage
  assert.equal(await baseStep(a,m,() => {},() => {}), '存放富余石料，继续施工')
  assert.deepEqual(calls, [[storage,2], ['window/act',{target:{pos:storage},ops:[{
    op:'put',to:'container',item:'cobblestone',count:64,
  }]}]])
  assert.equal(m.needed,'hopper')
})

test('工坊采矿背包满了，沿矿道先上地面，再存入多组富余石料', async () => {
  const m = {anchor:[0,64,0],unlocked:true,needed:'redstone_torch'}
  const moves = []
  let here=[0,54,0]
  const a = {inventory:{empty_slots:1},here:()=>here,count:item=>item==='cobblestone'?448:0,
    block:async()=>({name:'barrel'}),move:async()=>assert.fail('地下不可直接走去地面储物桶'),
    stair:async y=>{moves.push(['stair',y]);here=[0,y,0]},
    call:async (name,body)=>moves.push([name,body.ops?.[0]?.count]),refresh:async()=>{},
  }
  assert.equal(await baseStep(a,m,()=>{},()=>{}),'沿矿道回储物桶腾出背包空间')
  assert.equal(await baseStep(a,m,()=>{},()=>{}),'存放富余石料，继续施工')
  assert.deepEqual(moves,[['stair',64],['window/act',320]])
  assert.equal(m.needed,'redstone_torch')
})

test('夜间浅层矿道低血缺食，在原地避难且不尝试地表找食', async () => {
  const f=scenario({stone_sword:1})
  const pos=[-5,64,3]
  Object.assign(f.m,{unlocked:true,ironRecovery:'pending',surface:[0,70,3]})
  Object.assign(f.a.status,{pos,dimension:'overworld',on_ground:true,time_of_day:21000,health:6.67,food:16})
  f.a.here=()=>pos
  f.a.block=async ([,y])=>({name:y>=66?'stone':'air'})
  f.a.has=name=>f.a.count(name)>0
  f.a.food=async()=>assert.fail('夜间不应发起地表搜食')
  f.a.move=async()=>assert.fail('已有地下掩护无需移动')
  assert.equal(await f.next(),'在地下掩护中等天亮')
})

test('工坊地下缺食优先沿原路上地面，备足口粮再恢复采矿', async () => {
  const f=scenario({diamond_pickaxe:1,diamond_sword:1})
  Object.assign(f.a.status,{food:16,dimension:'overworld',on_ground:true,pos:[0,48,0]})
  Object.assign(f.m,{unlocked:true,anchor:[0,64,0],needed:'redstone_torch'})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.block=async()=>({name:'stone'})
  f.a.stair=async y=>{f.operations.push(['stair',y]);f.a.status.pos=[0,y,0]}
  f.a.food=async options=>{f.operations.push(['food',options]);return true}
  assert.equal(await f.next(),'沿原矿道回地面补备食物')
  assert.equal(await f.next(),'准备工坊施工所需的随身食物')
  assert.deepEqual(f.operations,[['stair',64],['food',{stock:8,batch:true,dryHunt:true}]])
  assert.equal(f.m.workshopFood,true)
  assert.equal(f.m.needed,'redstone_torch')
  f.a.status.pos=[8,59,0]
  f.a.block=async()=>({name:'air'})
  assert.equal(await f.next(),'准备工坊施工所需的随身食物')
  assert.deepEqual(f.operations.at(-1),['food',{stock:8,batch:true,dryHunt:true}])
})

test('工坊地下已有生肉与燃料，先就地熔炼而不消耗圆石爬回地面', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,porkchop:9,oak_planks:3,cobblestone:7})
  Object.assign(f.a.status,{food:17,dimension:'overworld',pos:[25,63,381]})
  Object.assign(f.m,{unlocked:true,anchor:[144,80,427],workshopFood:true})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.stair=async()=>assert.fail('已有可烹饪的食材和燃料')
  f.a.food=async options=>f.operations.push(['food',options])
  assert.equal(await f.next(),'准备工坊施工所需的随身食物')
  assert.deepEqual(f.operations,[['food',{stock:8,batch:false,dryHunt:true}]])
})

test('工坊缺粮返程登上低于基地的露天地表时，先收尾返程再就地找粮', async t => {
  const f=scenario({stone_pickaxe:1,stone_sword:1})
  const ground=[196,72,-310]
  Object.assign(f.a.status,{food:14,dimension:'overworld',on_ground:true,pos:ground})
  Object.assign(f.m,{unlocked:true,anchor:[176,86,-370],workshopFood:true,
    workshopReturn:{returnTrail:{points:[[195,72,-310],ground],cursor:1}}})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.block=async ([,y])=>({name:y<ground[1]?'grass_block':'air'})
  f.a.food=async options=>{f.operations.push(['food',options]);return true}
  const previous=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='recorded-route-already-loaded'
  t.after(()=>{
    if (previous===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=previous
  })
  assert.equal(await f.next(),'沿原矿道回地面补备食物')
  assert.equal(f.m.workshopReturn,undefined)
  assert.deepEqual(f.operations,[])
  assert.equal(await f.next(),'准备工坊施工所需的随身食物')
  assert.deepEqual(f.operations,[['food',{stock:8,batch:true,dryHunt:true,searchRadius:24,exploreIfMissing:false}]])
  f.a.food=async()=>false
  f.a.explore=async (...args)=>{f.operations.push(['explore',...args]);return true}
  assert.equal(await f.next(),'沿出洞后的地表寻找口粮')
  assert.deepEqual(f.operations.at(-1),['explore',undefined,{localExit:true,toward:f.m.anchor,minY:72}])
})

test('工坊备粮时已有石镐石剑，立即结束已完成的装备重整', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,cooked_porkchop:2})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[16,72,402]})
  Object.assign(f.m,{unlocked:true,anchor:[144,80,427],workshopFood:true,rearm:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.food=async()=>assert.fail('先清理已完成的重整状态')
  assert.equal(await f.next(),'剑镐已补齐，继续施工')
  assert.equal(f.m.rearm,undefined)
  assert.equal(f.m.workshopFood,true)
})

for (const urgent of [false,true]) test(`远离基地先按血量搜索口粮，再向基地移动（缺粮低血 ${urgent}）`, async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,...(urgent?{}:{cooked_porkchop:2})})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[0,64,0],
    ...(urgent?{health:4.73,food:11}:{})})
  Object.assign(f.m,{unlocked:true,anchor:[90,64,0],workshopFood:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async ([,y])=>({name:y<64?'stone':'air'})
  f.a.food=async opts=>{f.operations.push(opts);return false}
  f.a.call=async(method,body)=>{
    if (method==='get_entities') return {entities:[]}
    assert.equal(method,'move_to')
    f.a.status.pos=body.pos
    f.operations.push(body.pos)
    return {}
  }
  assert.equal(await f.next(),'附近暂无口粮，向基地一侧继续补给')
  assert.deepEqual(f.operations,[{stock:8,batch:true,dryHunt:true,searchRadius:urgent?48:24,exploreIfMissing:false},[7,64,0]])
})

test('备齐生肉后在原处优先找燃料，避免来回跨越基地搜寻半径', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,porkchop:8,mutton:2})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[0,64,0]})
  Object.assign(f.m,{unlocked:true,anchor:[90,64,0],workshopFood:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async ([,y])=>({name:y<64?'stone':'air'})
  f.a.food=async opts=>{f.operations.push(opts);return false}
  f.a.call=async()=>assert.fail('原料已足够时不另开返程路线')
  assert.equal(await f.next(),'准备工坊施工所需的随身食物')
  assert.deepEqual(f.operations,[{stock:8,batch:true,dryHunt:true,searchRadius:24}])
})

test('补粮返程被寻路带进水后，回到岸上时换掉这条路线', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,cooked_porkchop:1})
  const shore=[0,64,0], moves=[]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:shore})
  Object.assign(f.m,{unlocked:true,anchor:[90,64,0],workshopFood:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.food=async()=>false
  f.a.block=async ([,y])=>({name:y<64?'stone':'air'})
  f.a.call=async (name,body)=>{
    if (name==='get_entities') return {entities:[]}
    assert.equal(name,'move_to')
    moves.push(body.pos)
    f.a.status.pos=body.pos
    f.a.status.in_water=moves.length===1
    return {}
  }
  await f.next()
  Object.assign(f.a.status,{pos:shore,in_water:false})
  await f.next()
  assert.equal(moves.length,2)
  assert.deepEqual(moves[0],[7,64,0])
  assert.notDeepEqual(moves[0],moves[1])
})

test('施工补粮返程的寻路跳过刚被短步脱困离开的旧落脚点', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,cooked_porkchop:1})
  const anchor=[176,86,-370], old=[186,68,-318]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[186,69,-316]})
  Object.assign(f.m,{unlocked:true,anchor,workshopFood:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.food=async()=>false
  f.a.recentlyLeftStand=pos=>pos.every((value,index)=>value===old[index])
  f.a.block=async ([x,y,z])=>({name:x===old[0] && z===old[2] && y>=68?'air':'stone'})
  f.a.call=async method=>{
    assert.equal(method,'get_entities','不应再次寻路到旧落脚点')
    return {entities:[]}
  }
  f.a.explore=async (_,options)=>{f.operations.push(options);return true}
  assert.equal(await f.next(),'附近暂无口粮，向基地一侧继续补给')
  assert.deepEqual(f.operations,[{localExit:true,toward:anchor}])
})

test('补粮返程卡在坡脚时，连续开完三段台阶再尝试普通寻路', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,cooked_porkchop:1})
  const anchor=[176,86,-370]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[193,83,-313]})
  Object.assign(f.m,{unlocked:true,anchor,workshopFood:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async()=>({name:'stone'})
  f.a.call=async method=>{assert.equal(method,'get_entities');return {entities:[]}}
  f.a.food=async()=>false
  f.a.explore=async (_,options)=>{f.operations.push(options);return false}
  f.a.stair=async (y,options)=>{
    f.operations.push([y,options])
    f.a.status.pos=[193,y,-313]
    return true
  }
  assert.equal(await f.next(),'附近暂无口粮，向基地一侧继续补给')
  assert.equal(await f.next(),'附近暂无口粮，向基地一侧继续补给')
  assert.equal(await f.next(),'附近暂无口粮，向基地一侧继续补给')
  assert.deepEqual(f.operations,[{localExit:true,toward:anchor},
    ...[84,85,86].map(y=>[y,{toward:anchor,exploreIfBlocked:false,handSoftOnly:true,avoidBacktrack:true}])])
})

test('补粮返程的寻路把 Bot 带回低处时，下一轮直接尝试安全上坡', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,cooked_porkchop:1})
  const anchor=[0,84,80]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[0,84,0]})
  Object.assign(f.m,{unlocked:true,anchor,workshopFood:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.food=async()=>false
  f.a.block=async ([x,y,z])=>({name:x===0 && z===7 && y>=84?'air':'stone'})
  f.a.call=async (name,body)=>{
    if (name==='get_entities') return {entities:[]}
    assert.equal(name,'move_to')
    f.operations.push(body.pos)
    f.a.status.pos=[0,80,-3]
    throw Object.assign(Error('寻路超时并掉回坡脚'),{code:'timeout'})
  }
  f.a.stair=async (y,options)=>{
    assert.equal(options.avoidBacktrack,false)
    f.operations.push(y)
    f.a.status.pos=[0,y,-3]
    return true
  }
  assert.equal(await f.next(),'附近暂无口粮，向基地一侧继续补给')
  for (let y=81;y<=86;y++) assert.equal(await f.next(),'附近暂无口粮，向基地一侧继续补给')
  assert.deepEqual(f.operations,[[0,84,7],81,82,83,84,85,86])
})

for (const [hostileDistance,shouldClimb] of [[12.1,true],[8,false]])
test(`缺食低血且没有平路时，按附近危险距离决定是否安全开坡（${hostileDistance}）`, async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1})
  const anchor=[176,86,-370]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[200,89,-319],
    health:4.9,food:17,nearest_hostile:{name:'creeper',dist:hostileDistance}})
  Object.assign(f.m,{unlocked:true,anchor,workshopFood:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async()=>({name:'stone'})
  f.a.call=async method=>{assert.equal(method,'get_entities');return {entities:[]}}
  f.a.food=async()=>false
  f.a.explore=async()=>false
  f.a.stair=async y=>f.operations.push(y)
  assert.equal(await f.next(),'附近暂无口粮，向基地一侧继续补给')
  assert.deepEqual(f.operations,shouldClimb?[90]:[])
})

test('备粮时坡檐旁有一格高的露天出口，继续走地表补给流程', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1})
  const origin=[197,82,-314]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:origin})
  Object.assign(f.m,{unlocked:true,anchor:[176,86,-370],workshopFood:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async ([x,y,z])=>{
    if (x===197 && z===-313) return {name:y<=82?'cobblestone':'air'}
    return {name:y<=81 || y>=85?'stone':'air'}
  }
  f.a.stair=async()=>assert.fail('坡檐不应被判成需沿矿道返回的洞穴')
  f.a.food=async options=>{f.operations.push(options);return true}
  assert.equal(await f.next(),'准备工坊施工所需的随身食物')
  assert.deepEqual(f.operations,[{stock:8,batch:true,dryHunt:true,searchRadius:24,exploreIfMissing:false}])
})

for (const climb of [false,true]) test(climb
  ? '满血补木爬台阶途中发现苦力怕，及时取消寻路'
  : '满血追动物时遇可见苦力怕，取消远距离寻路并交回避险', async () => {
  const creeper={id:44,name:'creeper',pos:[.5,64,4.5],dist:4}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:20,food:20}
  let finishMove
  const commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'stone_sword',count:1}]}
    if (name==='get_entities') return {entities:body.types.includes('cow')
      ? [{id:22,name:'cow',pos:[.5,64,15.5],dist:15}] : [creeper]}
    if (name==='get_block') return {name:climb && body.pos.join(',')==='1,64,0'?'stone':'air'}
    if (name==='move_to') {
      commands.push(name)
      state.busy='move_to'
      state.nearest_hostile=creeper
      return new Promise(resolve=>{finishMove=resolve})
    }
    if (name==='stop') {
      commands.push(name)
      finishMove({pos:state.pos,interrupted_by:'stopped'})
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  const move=climb ? a.stair(65,{exploreIfBlocked:false,rearmingWood:true}) : a.food({stock:4})
  await assert.rejects(move,{code:'movement_interrupted'})
  assert.deepEqual(commands,['move_to','stop'])
})

for (const onGround of [false,true]) test(`工坊失装先做木剑，再按现场条件决定是否回收工作台 ${onGround}`, async () => {
  const f=scenario({})
  Object.assign(f.a.status,{dimension:'overworld',pos:[30,64,0],on_ground:onGround})
  Object.assign(f.m,{unlocked:true,anchor:[0,64,0],workshopFood:true,rearm:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.ensurePlanks=async count=>{f.operations.push(['planks',count]);return true}
  f.a.food=async options=>{f.operations.push(['food',options]);return true}
  assert.equal(await f.next(),'失装后先补木剑，再狩猎备粮')
  assert.deepEqual(f.operations,[['planks',6],['station','crafting_table'],['craft','wooden_sword'],
    ...(onGround?[]:[['reclaim','crafting_table']])])
  assert.equal(await f.next(),onGround?'制作失装后的应急工具':'准备工坊施工所需的随身食物')
  assert.deepEqual(f.operations.at(-1),onGround?['craft','wooden_pickaxe']:['food',{stock:8,searchRadius:24,dryHunt:true}])
  assert.equal(f.m.rearm,true)
})

test('失装缺木板时，留在采木路线补材料而不先回基地工作台', async () => {
  const f=scenario({wooden_sword:1,stick:2})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[6,64,0]})
  Object.assign(f.m,{unlocked:true,anchor:[0,64,0],rearm:true,diamondsBanked:10})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.takeStored=async()=>false
  f.a.ensurePlanks=async (count,options)=>{
    assert.equal(count,3)
    assert.equal(options.rearmingWood,true)
    f.operations.push(['gather','wood'])
    return false
  }
  f.a.station=async()=>assert.fail('木板不足时不能先去工作台')
  assert.equal(await f.next(),'制作失装后的应急工具')
  assert.deepEqual(f.operations,[['gather','wood']])
})

test('工坊备粮只有木剑时，在比基地低的露天地面先补镐', async () => {
  const f=scenario({wooden_sword:1,birch_planks:8,stick:2})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,food:17,pos:[30,64,0]})
  Object.assign(f.m,{unlocked:true,anchor:[0,90,0],workshopFood:true,rearm:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async()=>({name:'air'})
  f.a.food=async()=>assert.fail('需要先补齐应急工具')
  assert.equal(await f.next(),'制作失装后的应急工具')
  assert.deepEqual(f.operations,[['station','crafting_table'],['craft','wooden_pickaxe']])
})

test('工坊备粮的失装 Bot 已有木镐和圆石时，先升级石镐', async () => {
  const f=scenario({wooden_pickaxe:1,cobblestone:5})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:[30,64,0]})
  Object.assign(f.m,{unlocked:true,anchor:[0,64,0],workshopFood:true,rearm:true})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.food=async()=>assert.fail('先升级应急工具')
  assert.equal(await f.next(),'制作应急石镐')
  assert.deepEqual(f.operations,[['station','crafting_table'],['craft','stone_pickaxe']])
  assert.equal(f.m.workshopFood,true)
})

test('补备食物时会搜到原先 40 格外的猎物，靠近后才攻击', async () => {
  const pig={id:13,name:'pig',pos:[61.5,64,.5],dist:61}
  const state={pos:[.5,64,.5],dimension:'overworld',food:16,health:20,ready:true,alive:true,on_ground:true}
  const actor=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'stone_sword',count:1}]}
    if (name==='get_entities') {
      assert.ok(body.types.includes('pig'))
      assert.equal(body.radius,80)
      return {entities:[pig]}
    }
    if (name==='move_to') {
      assert.deepEqual(body.pos,pig.pos)
      assert.equal(body.range,5)
      state.pos=[57,64,.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.food({stock:8}),true)
  assert.deepEqual(state.pos,[57,64,.5])
})

test('安全时先收集下界口粮的一批生肉，再使用熔炉', async () => {
  const state={pos:[.5,64,.5],dimension:'overworld',food:20,health:20,ready:true,alive:true,on_ground:true}
  const pig={id:9,name:'pig',pos:[2.5,64,.5],dist:2}
  const steps=[]
  const actor=actions({async call(name,body){
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'beef',count:2},{name:'coal',count:1},{name:'diamond_sword',count:1}]}
    if (name==='get_entities') return {entities:body.types.includes('pig')?[pig]:[]}
    if (name==='attack') {steps.push(body.entity_id);return {killed:true}}
    assert.fail('有附近食物时暂缓熔炼：'+name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.food({stock:8,batch:true}),true)
  assert.deepEqual(steps,[9])
})

test('工坊补足熟食后先返回基地，再恢复采矿', async () => {
  const f=scenario({diamond_pickaxe:1,diamond_sword:1,cooked_beef:8})
  Object.assign(f.a.status,{dimension:'overworld',pos:[12,64,0]})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true,workshopFood:true,needed:'redstone_torch'})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.move=async (pos,range)=>f.operations.push(['move',pos,range])
  assert.equal(await f.next(),'带熟食回基地附近继续施工')
  assert.equal(f.m.workshopFood,undefined)
  assert.equal(f.m.workshopFoodReturn,true)
  assert.equal(f.m.needed,'redstone_torch')
  assert.deepEqual(f.operations,[['move',[0,64,0],2]])
})

test('带熟食返程卡进岸边水草时先上岸再继续走', async () => {
  const f=scenario({cooked_beef:8,shield:1})
  f.a.has=name=>f.a.count(name)>0
  Object.assign(f.a.status,{dimension:'overworld',pos:[12.5,62,0.5],in_water:true,on_ground:true,oxygen:20})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true,workshopFoodReturn:true})
  f.a.here=()=>f.a.status.pos.map(Math.floor)
  f.a.leaveWater=async()=>{f.operations.push(['leaveWater']);return true}
  f.a.move=async()=>assert.fail('先离开水面再寻路')
  assert.equal(await f.next(),'上岸后带熟食继续返程')
  assert.equal(f.m.workshopFoodReturn,true)
  assert.deepEqual(f.operations,[['leaveWater']])
})

for (const hazard of [false,true]) test(`返程水道通过地形核验后检查沿线敌怪 ${hazard}`, async t => {
  const f=scenario({cooked_beef:8,shield:1})
  Object.assign(f.a.status,{dimension:'overworld',pos:[.5,64,-1.5],on_ground:true,health:20,food:20})
  f.a.inventory.offhand={name:'shield'}
  Object.assign(f.m,{anchor:[0,64,28],unlocked:true,workshopFoodReturn:true})
  f.a.here=()=>f.a.status.pos.map(Math.floor)
  f.a.has=name=>f.a.count(name)>0
  f.a.find=async types=>{assert.deepEqual(types,['water']);return Array.from({length:19},(_,i)=>({name:'water',pos:[0,63,i+1]}))}
  f.a.block=async ([x,y,z])=>({name:x===0&&y===63&&z>=0&&z<=20 ? z===0||z===20?'sand':'water':'air'})
  f.a.call=async(name,body)=>{
    if (name==='get_entities') return {entities:hazard?[{name:'drowned',id:1,pos:[1,62,10]}]:[]}
    assert.equal(name,'move_to')
    assert.equal(hazard,false)
    const pos=body.pos
    f.operations.push(pos)
    f.a.status.pos=pos.map((v,i)=>i===1?v:v+.5)
    return {pos:f.a.status.pos}
  }
  f.a.move=async()=>assert.fail('水道入口使用有界移动')
  assert.equal(await f.next(),hazard?'带熟食回基地附近继续施工':'经核实的水道返回基地')
  assert.deepEqual(f.operations,hazard?[]:[[0,64,0]])
})

test('背着门框黑曜石的 Bot 优先沿原矿道返程，严重饥饿时先补给', async () => {
  const f=scenario({diamond_pickaxe:1,diamond_sword:1,obsidian:10})
  Object.assign(f.a.status,{dimension:'overworld',pos:[0,20,0],food:16})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true,hut:{complete:true},nether:{table:[1,64,1],enchanted:true}})
  f.a.inventory.offhand={name:'shield'}
  f.a.has=name=>name==='shield'
  f.a.here=()=>f.a.status.pos
  f.a.food=async()=>f.operations.push(['food'])
  const step=()=>runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},async()=>{
    f.operations.push(['return'])
    return '带门框黑曜石沿矿道返回基地'
  })
  assert.equal(await step(),'带门框黑曜石沿矿道返回基地')
  f.a.status.pos=[20,65,0]
  assert.equal(await step(),'带门框黑曜石沿矿道返回基地')
  f.a.status.food=8
  assert.equal(await step(),'补给食物')
  assert.deepEqual(f.operations,[['return'],['return'],['food']])
})

test('返程途中口粮变少时保留原有返程，只有饥饿时在近处补给', async () => {
  const f=scenario({diamond_pickaxe:1,diamond_sword:1})
  Object.assign(f.a.status,{dimension:'overworld',pos:[12,64,0],food:18})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true,workshopFood:true,workshopFoodReturn:true,needed:'redstone_torch'})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.move=async(pos,range)=>f.operations.push(['move',pos,range])
  f.a.food=async options=>{f.operations.push(['food',options]);return false}
  assert.equal(await f.next(),'带熟食回基地附近继续施工')
  assert.equal(f.m.workshopFood,undefined)
  assert.equal(f.m.workshopFoodReturn,true)
  assert.deepEqual(f.operations,[['move',[0,64,0],2]])
  f.a.status.food=13
  await f.next()
  assert.deepEqual(f.operations.slice(1),[['food',{stock:1,searchRadius:16,exploreIfMissing:false}],['move',[0,64,0],2]])
})

for (const threat of ['none','hidden','visible','ledge']) test(`带熟食返程核对安全短步与台阶（${threat}）`, async t => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,cooked_beef:6})
  const origin=[-132,64,-153], anchor=[-91,68,-118]
  Object.assign(f.a.status,{dimension:'overworld',pos:origin,food:20,on_ground:true})
  Object.assign(f.m,{anchor,unlocked:true,workshopFoodReturn:true,
    workshopFoodTrail:{version:2,points:[],cursor:null,blocked:{}}})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.block=async pos=>({name:pos.join(',')==='-132,63,-153'?'cobblestone':'air'})
  const foe={id:5,name:'drowned',pos:[-126,61,-157],dist:7.8}
  const hasThreat=threat==='hidden'||threat==='visible'
  if (hasThreat) f.a.status.nearest_hostile=foe
  f.a.call=async name=>{assert.equal(name,'get_entities');return {entities:hasThreat?[foe]:[]}}
  f.a.nearThreat=async ()=>threat==='visible'
  f.a.explore=async (...args)=>{f.operations.push(['explore',...args]);return threat!=='ledge'}
  f.a.stair=async(...args)=>{f.operations.push(['stair',...args]);return true}
  const previous=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='recorded-route-already-loaded'
  t.after(()=>{
    if (previous===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=previous
  })
  const stage={visible:'带熟食回基地附近继续施工',ledge:'开一级安全台阶后继续返程'}[threat]||'短步离开返程卡点'
  assert.equal(await f.next(),stage)
  const actions=threat==='visible'?[]:[['explore',undefined,{localExit:true,toward:anchor,
    ...(threat==='hidden'?{coverFrom:[foe]}:{})}]]
  if (threat==='ledge') actions.push(['stair',65,{toward:anchor,exploreIfBlocked:false,avoidBacktrack:true}])
  assert.deepEqual(f.operations,actions)
  assert.equal(f.m.workshopFoodReturn,true)
})

test('返程短移拒绝会暴露在近敌视线中的候选脚位', async () => {
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],health:20,food:20}
  const foe={id:5,name:'drowned',pos:[4.5,64,.5],dist:4}
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y<64 && z===0 && (x===0 || x===1)?'stone':'air'}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.explore(undefined,{localExit:true,toward:[8,64,0],coverFrom:[foe]}),false)
})

for (const y of [40,106]) test(`带钻石返程还未核实地表时，中度饥饿继续原路（Y${y}）`, async t => {
  const origin=[114,y,20], exitStep=[114,y+1,19], surface=[7,71,-2]
  const f=scenario({diamond:10,lapis_lazuli:28,diamond_pickaxe:1,diamond_sword:1,torch:8,water_bucket:1},{
    status:{dimension:'overworld',pos:origin,health:18,food:15,time_of_day:4000,on_ground:true},
    here:()=>f.a.status.pos,
  })
  Object.assign(f.m,{surface,diamonds:10,openingWoodStocked:true,openingCoalStocked:true,
    returnTrail:{points:[surface,exitStep,origin],cursor:2}})
  f.a.inventory.offhand={name:'shield'}
  for (const [slot,item] of Object.entries({head:'helmet',chest:'chestplate',legs:'leggings',feet:'boots'}))
    f.a.inventory.armor[slot]={name:'diamond_'+item}
  f.a.block=async pos=>({name:pos.join(',')===`114,${y},19`?'stone':'air',block_light:15})
  f.a.move=async point=>{
    f.operations.push(['move',point])
    f.a.status.pos=point
  }
  f.a.call=async (endpoint, body)=>{
    assert.equal(endpoint,'move_to')
    assert.deepEqual(body.stop_on,['hurt','death'])
    await f.a.move(body.pos)
    return {}
  }
  f.a.food=async options=>f.operations.push(['food',options])
  const previous=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='recorded-route-already-loaded'
  t.after(()=>{
    if (previous===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=previous
  })
  assert.equal(await f.next(),'沿实际矿道返程')
  assert.deepEqual(f.operations,[['move',exitStep]])
  f.a.inventory.items.push({name:'cooked_beef',count:1})
  assert.equal(await f.next(),'补给食物')
  assert.deepEqual(f.operations.at(-1),['food',{onlyEat:true}])
  f.a.inventory.items.pop()
  f.a.status.food=8
  assert.equal(await f.next(),'补给食物')
  assert.deepEqual(f.operations.at(-1),['food',undefined])
})

test('深层矿点持续接近时，累计用时超过旧上限也不丢目标', async t => {
  let now=10000, moves=0
  t.mock.method(Date,'now',()=>now)
  const ore=[-3,0,0]
  const state={ready:true,alive:true,on_ground:true,pos:[0.5,40,.5],dimension:'overworld',health:20,food:20,
    held:{name:'diamond_pickaxe'}}
  const api={call:async(name,body)=>{
    if(name==='status') return {...state}
    if(name==='inventory') return {items:[{name:'diamond_pickaxe',count:1}]}
    if(name==='find_blocks') return {blocks:[{pos:ore,name:'redstone_ore'}]}
    if(name==='get_entities') return {entities:[]}
    if(name==='get_block') {
      if(body.pos.every((value,index)=>value===ore[index])) return {name:'redstone_ore',pos:ore,diggable:true}
      return {name:body.pos[1]<state.pos[1]-1 ? 'stone' : 'air',pos:body.pos}
    }
    if(name==='move_to') {
      moves++
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }}
  const a=actions(api,{},()=>{},()=>{},undefined)
  await a.refresh()
  await a.gather('redstone')
  for(let i=0;i<8;i++) {
    now+=14000
    await a.refresh()
    await a.gather('redstone')
  }
  assert.equal(moves,9)
  assert.equal(state.pos[1],31)
})

test('远处补给返程从实际走过的去程接回，跳过返程后产生的绕路记录', async t => {
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'workshop-trail-'))
  const journal=path.join(folder,'timeline.jsonl')
  t.after(()=>{fs.unlinkSync(journal);fs.rmdirSync(folder)})
  const history=[0,20,30,40,50,60].map(x=>({kind:'status',dimension:'overworld',pos:[x,64,0]}))
  history.push({kind:'bot',message:'当前阶段 已备足口粮，先返回基地继续施工'})
  history.push({kind:'status',dimension:'overworld',pos:[52,64,6]})
  fs.writeFileSync(journal,history.map(row=>JSON.stringify(row)).join('\n'))
  const memory={anchor:[0,64,0]}
  let position=[52,64,0]
  const actor={here:()=>position,refresh:async()=>{},
    block:async ([,y])=>({name:y<64?'stone':y===64?'leaf_litter':'air'}),
    call:async (name,body)=>{
      assert.equal(name,'move_to')
      assert.deepEqual(body.pos,[40,64,0])
      position=body.pos
      return {pos:position}
    },
  }
  assert.equal(await retraceWorkshopTrip(actor,memory,()=>{},()=>{},journal),true)
  assert.equal(memory.workshopFoodTrail.cursor,2)
  assert.deepEqual(memory.workshopFoodTrail.points.at(-1),[60,64,0])
})

test('缺燃料时先连续找够燃料，有燃料才重回熔炉', async () => {
  const stock={stone_pickaxe:1,stone_axe:1}
  const f=scenario(stock)
  const furnace=[0,64,0], input=[{name:'raw_iron',count:2}]
  let stand=furnace
  Object.assign(f.m,{anchor:furnace,hut:{complete:true},furnace,furnaceLoaded:true})
  Object.assign(f.a.status,{dimension:'overworld'})
  f.a.here=()=>stand
  f.a.block=async()=>({name:'furnace'})
  f.a.call=async name=>{
    assert.equal(name,'window/view')
    f.operations.push(['view'])
    return {sections:{input,output:[],fuel:[]},info:{burning:false}}
  }
  f.a.move=async goal=>{f.operations.push(['return',goal]);stand=furnace}
  f.a.gather=async kind=>{
    f.operations.push(['gather',kind])
    stand=[5,64,0]
  }
  assert.equal(await f.next(),'补充炉用燃料')
  assert.equal(await f.next(),'先补足燃料再回熔炉')
  assert.equal(await f.next(),'先补足燃料再回熔炉')
  assert.deepEqual(f.operations,[['view'],['gather','wood'],['gather','wood']])
  f.a.inventory.items.push({name:'birch_planks',count:2})
  stock.birch_planks=2
  await f.next()
  assert.deepEqual(f.operations.slice(3),[['return',furnace],['view'],['smelt',null,'birch_planks']])
  assert.equal(f.m.furnaceFuelNeeded,undefined)
})

test('钻镐与钻石胸甲都接近用尽时预留合计十一颗钻石和两根木棍', async () => {
  const stock={diamond_pickaxe:1,diamond_sword:1}
  const f=scenario(stock)
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true})
  f.a.has=item=>item==='shield'
  f.a.inventory.offhand={name:'shield'}
  f.a.inventory.items[0].durability_used=1530
  f.a.inventory.armor.chest={name:'diamond_chestplate',durability_used:505}
  f.a.takeStored=async (item,quantity)=>{
    f.operations.push(['take',item,quantity])
    stock[item]=quantity
    return true
  }
  f.a.ensureSticks=async quantity=>{f.operations.push(['sticks',quantity]);stock.stick=quantity;return true}
  assert.match(await f.next(),/diamond 11\/11/)
  assert.match(await f.next(),/stick 2\/2/)
  assert.deepEqual(f.operations,[['take','diamond',11],['sticks',2]])
})

test('钻石镐余 149 点时先挖缺的一颗钻石，再做备用镐', async () => {
  const stock = {diamond_pickaxe:1,diamond_sword:1,diamond:2,stick:3}
  const f = scenario(stock)
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true,hut:{complete:true}})
  f.a.has = item => item==='shield'
  f.a.inventory.offhand = {name:'shield'}
  f.a.inventory.items[0].durability_used = 1412
  f.a.gather = async kind => {
    f.operations.push(['gather',kind])
    stock.diamond++
  }
  assert.equal(await f.next(),'为低耐久装备预备材料 diamond 3/3')
  assert.equal(await f.next(),'已补做一把钻石镐')
  assert.deepEqual(f.operations,[['gather','diamond'],['station','crafting_table'],['craft','diamond_pickaxe']])
  assert.equal(stock.diamond_pickaxe,2)
})

test('钻石镐低耐久且已核验基地有钻，先返回木桶取料再合成', async () => {
  const stock={diamond_pickaxe:1,diamond_sword:1,stick:3}
  const f=scenario(stock)
  let feet=[-29,70,3]
  f.a.here=()=>feet
  f.a.block=async ()=>({name:'air'})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:feet})
  Object.assign(f.m,{anchor:[2,71,3],unlocked:true,hutSkipped:true,diamondsBanked:10})
  f.a.has=item=>item==='shield'
  f.a.inventory.offhand={name:'shield'}
  f.a.inventory.items[0].durability_used=1445
  f.a.takeStored=async (item,min)=>{
    if (feet[0]<0) return false
    assert.equal(item,'diamond')
    stock.diamond=min
    f.m.diamondsBanked-=min
    return true
  }
  f.a.move=async (pos,range)=>{
    assert.deepEqual(pos,[0,71,4])
    assert.equal(range,2)
    feet=f.a.status.pos=[1,71,4]
  }
  f.a.gather=async ()=>assert.fail('桶内有十颗已核验的备用钻石')
  assert.equal(await f.next(),'沿原路回基地取备用钻石补镐')
  assert.equal(await f.next(),'为低耐久装备预备材料 diamond 3/3')
  assert.equal(await f.next(),'已补做一把钻石镐')
  assert.equal(f.m.diamondsBanked,7)
})

test('钻石镐补料返程向上绕行时继续回库，寻路冷却时不重新下矿', async () => {
  const f=scenario({diamond_pickaxe:1,iron_pickaxe:1,diamond_sword:1,stick:2})
  let feet=[-20,40,4]
  f.a.here=()=>feet
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:feet})
  Object.assign(f.m,{anchor:[2,71,3],unlocked:true,hutSkipped:true,diamondsBanked:10})
  f.a.has=item=>item==='shield'
  f.a.inventory.offhand={name:'shield'}
  f.a.inventory.items[0].durability_used=1445
  f.a.takeStored=async ()=>false
  f.a.gather=async ()=>assert.fail('确认仓储有钻时，短暂冷却不能重新下矿')
  let steps=0
  // Stub the old stair fallback. Each successful step climbs while moving away from the depot.
  f.a.stair=async ()=>{
    if (++steps<=4) feet=f.a.status.pos=[feet[0]-6,feet[1]+1,feet[2]]
  }
  for (let round=0;round<7;round++)
    assert.equal(await f.next(),'沿原路回基地取备用钻石补镐')
  assert.equal(feet[1],44)
  assert.equal(await f.next(),'暂缓回库寻路，等待重新规划补镐返程')
  assert.equal(steps,7)
})

test('铁套盾牌齐全且铁镐断掉，优先用仓储的钻石补镐',async()=>{
  const stock={iron_sword:1,stick:2,wooden_pickaxe:1,crafting_table:1}
  const f=scenario(stock)
  let feet=[-32,70,10]
  f.a.here=()=>feet
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:feet})
  Object.assign(f.m,{unlocked:true,hutSkipped:true,ironRecovery:'pending',wornGearMaterials:'iron_pickaxe',
    anchor:[2,71,3],surface:[0,70,4]})
  f.a.inventory.offhand={name:'shield'}
  f.a.inventory.armor={head:{name:'iron_helmet'},chest:{name:'iron_chestplate'},
    legs:{name:'iron_leggings'},feet:{name:'iron_boots'}}
  f.a.has=item=>item==='shield' || f.a.count(item)>0
  const depot=[0,71,4]
  f.a.findStoredSupply=(name,amount)=>{
    assert.deepEqual([name,amount],['diamond',3])
    return {pos:depot}
  }
  f.a.takeStored=async (name,amount)=>{
    assert.deepEqual([name,amount],['diamond',3])
    if (feet[0]<0) return false
    stock.diamond=3
    return true
  }
  f.a.move=async (pos,range)=>{
    assert.deepEqual([pos,range],[depot,2])
    feet=f.a.status.pos=[1,71,4]
  }
  f.a.gather=async()=>assert.fail('已有木桶储备时无需再采镐料')
  assert.equal(await f.next(),'沿原路回基地取备用钻石补镐')
  assert.equal(await f.next(),'为低耐久装备预备材料 diamond 3/3')
  assert.equal(await f.next(),'已补做一把钻石镐')
})

test('后期采集前先用现有圆石补做低耐久石镐', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,cobblestone:3,stick:2})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{unlocked:true,anchor:f.a.here(),hutSkipped:true})
  f.a.has=item=>item==='shield'
  f.a.inventory.items[0].durability_used=128
  f.a.inventory.offhand={name:'shield'}
  assert.equal(await f.next(),'已补做一把石镐')
  assert.deepEqual(f.operations,[['station','crafting_table'],['craft','stone_pickaxe']])
})

test('失装补钻石镐时，矿道照明给换镐预留两根木棍', async () => {
  let sticks=2
  const a={
    here:()=>[0,5,0],tool:()=> 'iron_pickaxe',status:{dimension:'overworld',on_ground:true},
    inventory:{empty_slots:2},count:name=>({coal:8,stick:sticks})[name]??0,
    block:async()=>({name:'air',block_light:0,sky_light:0}),find:async()=>[],
    ensureSticks:async count=>sticks>=count,
    craft:async item=>{assert.equal(item,'torch');sticks--},
  }
  const m={ironRecovery:'pending',surface:[0,65,0]}
  assert.equal(await lightTravel(a,m),undefined)
  assert.equal(sticks,2)
  sticks=3
  assert.equal(await lightTravel(a,m),'为矿道制作火把')
  assert.equal(sticks,2)
})

test('官方方块没有光照字段时，露天谷地和树下省下火把，岩洞仍能补光', async () => {
  const m={surface:[0,82,0],anchor:[0,71,0]}
  let roof='oak_leaves', height=4, floor='grass_block'
  const p=[100,64,0], placed=[]
  const a={here:()=>p,tool:()=> 'diamond_pickaxe',status:{dimension:'overworld',on_ground:true},
    inventory:{empty_slots:1},count:name=>name==='torch'?1:0,find:async()=>[],
    block:async pos=>({name:placed.some(q=>q.every((v,i)=>v===pos[i]))?'torch':
      pos[1]===63?floor:pos[0]===p[0] && pos[1]===64+height?roof:'air'}),
    placeAt:async (_,pos)=>placed.push(pos)}
  assert.equal(await lightTravel(a,m),undefined)
  roof='air';floor='stone'
  assert.equal(await lightTravel(a,m),undefined)
  assert.equal(placed.length,0)
  roof='stone';height=13
  assert.equal(await lightTravel(a,m),'在昏暗矿道插火把')
  assert.equal(placed.length,1)
})

test('首次找钻石时铁镐低于 25 点，优先补做铁镐', async () => {
  const stock = {iron_pickaxe:1,iron_sword:1,stick:3,raw_iron:4,coal:16}
  const f = scenario(stock)
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  f.a.has = name => name === 'shield' || f.a.count(name) > 0
  f.a.inventory.offhand = {name:'shield'}
  f.a.inventory.items[0].durability_used = 226
  f.m.openingCoalStocked = true
  assert.equal(await f.next(),'为低耐久装备预备材料 iron_ingot 0/3')
  assert.equal(f.m.wornGearMaterials,'iron_pickaxe')
  assert.deepEqual(f.operations,[['smelt','raw_iron','coal',3]])
  stock.iron_pickaxe=0
  stock.iron_ingot=3
  assert.equal(await f.next(),'已补做一把铁镐')
  assert.deepEqual(f.operations.slice(-2),[['station','crafting_table'],['craft','iron_pickaxe']])
})

for (const lostGear of [false,true]) test(lostGear ?
  '失装后仍有旧的铁镐备料任务时，先沿已记录矿道回地表重建工具' :
  '矿下铁镐耗尽且木板不足，优先走已记录的上行路线补木', async t => {
  const f=scenario(lostGear?{}:{wooden_pickaxe:1,iron_ingot:3,oak_planks:1,diamond:7})
  const step=[93,12,-110], origin=[93,8,-106]
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-low-pick-'))
  const journal=path.join(dir,'timeline.jsonl')
  const oldJournal=process.env.MC_NMO_RETURN_JOURNAL
  t.after(()=>{
    if (oldJournal===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=oldJournal
    fs.rmSync(dir,{recursive:true,force:true})
  })
  fs.writeFileSync(journal,[step,origin].map(pos=>JSON.stringify({kind:'status',dimension:'overworld',pos})).join('\n'))
  process.env.MC_NMO_RETURN_JOURNAL=journal
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:origin})
  Object.assign(f.m,{surface:[0,70,0],wornGearMaterials:'iron_pickaxe'})
  f.a.here=()=>f.a.status.pos
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async ([,y])=>({name:y<12?'stone':'air'})
  f.a.call=async (method,body)=>{
    assert.equal(method,'move_to')
    f.operations.push(body)
    f.a.status.pos=step
    return {pos:step}
  }
  f.a.stair=async()=>assert.fail('应优先复用已走路线')
  f.a.ensureSticks=async()=>assert.fail('缺料时不直接进入采木循环')
  assert.equal(await f.next(),lostGear?'没有可采铁的镐，沿原矿道回地表补工具':'沿原矿道回地表补备用镐所需木材')
  assert.deepEqual(f.operations,[{pos:step,range:.45,timeout:2754,allow_partial:true,stop_on:['hurt','death']}])
})

test('没有镐且上方近水时，只在经过核实的干燥侧面徒手开一格通道', async () => {
  let pos=[101,55,-135]
  const water=new Set(['102,56,-136','101,57,-136'])
  const cleared=new Set(['101,55,-135','101,56,-135'])
  const digs=[]
  const a={
    status:{dimension:'overworld',on_ground:true,health:20,nearest_hostile:{id:1,name:'pillager',dist:8}},
    here:()=>pos,tool:()=>undefined,refresh:async()=>{},
    block:async cell=>{
      const key=cell.join(',')
      return {name:water.has(key)?'water':cleared.has(key)?'air':'stone',diggable:!water.has(key)}
    },
    call:async (name,body)=>{
      if (name==='get_entities') {
        assert.equal(body.radius,14)
        return {entities:[{id:1,name:'pillager',dist:8,pos:[101.5,63,-133.5]}]}
      }
      assert.equal(name,'dig')
      assert.deepEqual(body.stop_on,['hurt','death'])
      digs.push(body.pos)
      cleared.add(body.pos.join(','))
      return {}
    },
    move:async cell=>{pos=cell},
  }
  const dest=[120,70,-135]
  assert.equal(await cutReturnPassage(a,dest,()=>{},undefined,{lateralOnly:true}),false)
  assert.equal(await cutReturnPassage(a,dest,()=>{},undefined,{lateralOnly:true,handDig:true}),true)
  assert.deepEqual(digs,[[101,56,-134],[101,55,-134]])
  assert.deepEqual(pos,[101,55,-134])
})

test('两份生肉一次装足木板燃料，已有两份待烤时也一次补足', async () => {
  const furnace=[0,64,2]
  const operations=[]
  const state={pos:[.5,64,.5],ready:true,alive:true,food:20,health:20}
  const input=[]
  const actor=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'beef',count:2},{name:'birch_planks',count:3}]}
    if (name==='get_block') return {name:'furnace'}
    if (name==='window/view') return {sections:{input,output:[],fuel:[]},info:{burning:false}}
    if (name==='window/act') {operations.push(body.ops);return {}}
    assert.fail(name)
  }},{furnace},()=>{},()=>{})
  await actor.refresh()
  await actor.smelt('beef','birch_planks',2)
  input.push({name:'beef',count:2})
  await actor.smelt(null,'birch_planks')
  const fuel={op:'put',item:'birch_planks',count:2,to:'fuel'}
  assert.deepEqual(operations,[[{op:'put',item:'beef',count:2,to:'input'},fuel],[fuel]])
})

test('装了肉的熔炉在高处时先爬回去，缺燃料时取回生肉再找燃料', async () => {
  const f=scenario({diamond_pickaxe:1,diamond_sword:1,cooked_beef:6})
  Object.assign(f.a.status,{dimension:'overworld',pos:[6,69,0]})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true,workshopFood:true,furnace:[0,70,0],furnaceLoaded:true})
  f.a.has=name=>f.a.count(name)>0
  f.a.inventory.empty_slots=1
  f.a.here=()=>f.a.status.pos
  f.a.move=async()=>{throw Object.assign(Error('no path'),{code:'path_not_found'})}
  f.a.stair=async y=>{f.operations.push(['stair',y]);f.a.status.pos=[0,68,0]}
  f.a.block=async()=>({name:'furnace'})
  f.a.call=async (name,body)=>{
    if (name==='window/view') return {sections:{input:[{name:'mutton',count:1}],fuel:[],output:[]},info:{burning:false}}
    assert.equal(name,'window/act')
    f.operations.push(['take',body.ops[0]])
  }
  assert.equal(await f.next(),'沿已走路线或台阶回到熔炉')
  assert.equal(await f.next(),'取出待烤肉，先补燃料再烹饪')
  assert.deepEqual(f.operations,[['stair',70],['take',{op:'take',from:'input',item:'mutton',count:1}]])
  assert.equal(f.m.furnaceLoaded,true)
})

test('附近高一格的熔炉可以绕路接近，使用正常寻路时间', async () => {
  const state={pos:[.5,64,.5],ready:true,alive:true,on_ground:true,health:20,dimension:'overworld'}
  const target=[6,65,0]
  const actor=actions({async call(name,body) {
    if (name==='status') return state
    assert.equal(name,'move_to')
    assert.equal(body.timeout,9000)
    state.pos=[5.5,65,.5]
    return {pos:state.pos}
  }},{},()=>{},()=>{})
  await actor.move(target,3)
})

test('口粮足够时连着三次接近熔炉无进展，记下炉子并结束补给绕路', async () => {
  const f=scenario({diamond_pickaxe:1,diamond_sword:1,cooked_beef:6})
  Object.assign(f.a.status,{dimension:'overworld',pos:[6,69,0]})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true,workshopFood:true,furnace:[0,70,0],furnaceLoaded:true,
    furnaceReturn:{failedAttempts:2,bestDistance:6}})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.move=async()=>{throw Object.assign(Error('no path'),{code:'path_not_found'})}
  assert.equal(await f.next(),'已备足口粮，先返回基地继续施工')
  assert.deepEqual(f.m.workshopFurnacesToRecover,[[0,70,0]])
  assert.equal(f.m.furnace,undefined)
  assert.equal(f.m.workshopFoodReturn,true)
})

test('新空熔炉返回 no_window 时，保留原料并记下炉位', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,raw_porkchop:2,coal:3})
  const furnace=[1,64,0]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{unlocked:true,furnace,furnaceLoaded:false})
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async()=>({name:'furnace'})
  f.a.call=async name=>{
    assert.equal(name,'window/view')
    throw Object.assign(Error('no window'),{code:'no_window'})
  }
  assert.equal(await f.next(),'改换空熔炉站位')
  assert.deepEqual(f.m.workshopFurnacesToRecover,[furnace])
  assert.equal(f.m.furnace,undefined)
  assert.equal(f.operations.length,0)
})

test('熔炉产物已经取完但没有镐时，记录炉位并恢复补装任务', async () => {
  const f=scenario({stone_sword:1,cooked_porkchop:1})
  const furnace=[1,64,0]
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  Object.assign(f.m,{unlocked:true,ironRecovery:'pending',furnace,furnaceLoaded:true})
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async()=>({name:'furnace'})
  f.a.call=async name=>{
    assert.equal(name,'window/view')
    return {sections:{input:[],fuel:[],output:[]},info:{burning:false}}
  }
  assert.equal(await f.next(),'留存空熔炉，先恢复工具')
  assert.deepEqual(f.m.workshopFurnacesToRecover,[furnace])
  assert.equal(f.m.furnace,undefined)
  assert.equal(f.operations.length,0)
})

test('失装恢复时反复走不到旧熔炉则记下坐标并继续就近补装', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,raw_iron:2,coal:3})
  Object.assign(f.a.status,{dimension:'overworld',pos:[12,40,1]})
  Object.assign(f.m,{ironRecovery:'pending',anchor:[0,65,0],unlocked:true,
    furnace:[0,39,0],furnaceLoaded:true,furnaceReturn:{failedAttempts:4,bestDistance:12}})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.move=async()=>{throw Object.assign(Error('no path'),{code:'path_not_found'})}
  f.a.reclaim=async()=>assert.fail('旧炉原料应保留')
  assert.equal(await f.next(),'记下旧熔炉，继续就近补装')
  assert.deepEqual(f.m.workshopFurnacesToRecover,[[0,39,0]])
  assert.equal(f.m.furnace,undefined)
  assert.equal(f.m.ironRecovery,'pending')
})

test('临时熔炉回收被撤离中断后，反复无路时记下旧炉并在近处备粮', async () => {
  const f=scenario({stone_pickaxe:1,stone_sword:1,cooked_beef:2})
  Object.assign(f.a.status,{dimension:'overworld',pos:[6,69,0]})
  Object.assign(f.m,{anchor:[0,64,0],unlocked:true,workshopFood:true,furnace:[0,70,0],furnaceLoaded:true,
    furnaceReturn:{failedAttempts:4,bestDistance:6},pickup:{item:'furnace',before:0,attempts:0}})
  f.a.has=name=>f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.move=async()=>{throw Object.assign(Error('no path'),{code:'path_not_found'})}
  f.a.reclaim=async()=>assert.fail('应先通过熔炉返程处理距离和无路')
  assert.equal(await f.next(),'改用就近熔炉继续准备口粮')
  assert.deepEqual(f.m.workshopFurnacesToRecover,[[0,70,0]])
  assert.equal(f.m.furnace,undefined)
  assert.equal(f.m.pickup,undefined)
  assert.equal(f.m.workshopFood,true)
  assert.equal(f.m.workshopFoodReturn,undefined)
})

test('施工火把没煤先挖煤，有库存时批量合成', async () => {
  const items = {birch_log:5,birch_planks:6,charcoal:8,stick:4}
  const steps = []
  const a = {
    count:name => items[name] || 0,
    takeStored:async () => false,
    gatherNearby:async kind => { steps.push(['nearby',kind]); return false },
    gather:async kind => steps.push(['gather',kind]),
    ensureSticks:async count => { steps.push(['sticks',count]); return true },
    craft:async (name,count) => { steps.push(['craft',name,count]); items[name] = count },
    smelt:async () => assert.fail('不得烧原木补施工火把'),
  }
  assert.equal(await torchSupply(a),false)
  assert.deepEqual(steps,[['nearby','coal'],['gather','coal']])
  items.coal = 3
  assert.equal(await torchSupply(a),true)
  assert.deepEqual(steps.at(-1),['craft','torch',12])
  items.torch = 0
  assert.equal(await torchSupply(a,6),false)
  assert.deepEqual(steps.at(-1),['gather','coal'])
  items.coal = 6
  assert.equal(await torchSupply(a,6),true)
  assert.deepEqual(steps.slice(-2),[['sticks',6],['craft','torch',24]])
})

test('施工照明下一片就近巡检，完成全区复核才放行', async () => {
  const lighting={method:2,radius:48,tiles:[[0,0],[-3,0],[1,0]],verified:0,checked:0,placed:[],attempts:{}}
  const m={anchor:[0,64,0],prebuildLighting:lighting}
  const scanned=[]
  const actions={
    here:()=>[22,64,6],
    count:()=>0,
    call:async (name,{tile,radius})=>{
      assert.equal(name,'surface_light')
      assert.equal(radius,48)
      scanned.push(tile)
      return {dark:[],unloaded:0,missing_light:0,checked:100}
    },
    move:async ()=>{},refresh:async ()=>{},
  }
  const step=()=>lightConstruction(actions,m,new Set(),()=>{},()=>{})
  await step()
  assert.deepEqual(lighting.tiles,[[1,0],[-3,0]])
  await step()
  assert.match(await step(),/开工前复核/)
  assert.deepEqual(scanned,[[0,0],[1,0],[-3,0]])
  assert.equal(lighting.done,undefined)
  assert.equal(lighting.tiles.length,38)
  await step()
  lighting.tiles=[[0,0]]
  assert.equal(await step(),'施工前照明通过，恢复基地施工')
  assert.equal(lighting.done,true)
})

test('外墙缺支撑时尝试同侧备用位置，随后按真实光照复核基地 48 格', async () => {
  const anchor=[0,64,0], previousTorch=[5,64,0]
  const prebuildLighting={done:true,placed:[previousTorch]}
  const m={anchor,hut:{center:anchor},prebuildLighting,nether:{lighting:{wallIndex:3}}}
  const placed=[], scanned=[]
  const a={
    surfaceLightSurvey:true, here:()=>anchor, count:name=>name==='torch'?8:0,
    block:async ()=>({name:'air'}),
    placeAt:async (name,pos)=>{
      assert.equal(name,'torch')
      placed.push(pos)
      throw Object.assign(Error('no support'),{code:'no_support'})
    },
    call:async (name,{tile,radius,sources})=>{
      assert.equal(name,'surface_light')
      assert.equal(radius,48)
      assert.deepEqual(sources,[previousTorch])
      scanned.push(tile.join(','))
      return {dark:[],unloaded:0,missing_light:0,checked:42}
    },
    move:async ()=>assert.fail('复核已加载区域不需要移动'),
  }
  const step=()=>lightBase(a,m,()=>{},()=>{})
  await step()
  assert.deepEqual(placed,[[1,65,3],[2,65,3]])
  assert.equal(m.nether.lighting.wallIndex,4)
  assert.equal(await step(),'开始小屋完工后的表层光照复核')
  for (let i=0; i<7; i++) {
    await step()
    assert.equal(m.nether.torchesPlaced,undefined)
  }
  assert.equal(await step(),'小屋和基地地表照明已核验')
  assert.equal(new Set(scanned).size,38)
  assert.equal(m.nether.lighting.surface.checked,38*42)
  assert.equal(m.nether.torchesPlaced,true)
  assert.deepEqual(m.prebuildLighting,{done:true,placed:[previousTorch]})
})

test('开工前可原地复核多个分区，遇暗点或区块缺失即保留待办', async () => {
  for (const incomplete of [{dark:[[32,64,0]],unloaded:0},{dark:[],unloaded:1}]) {
    const lighting={method:2,radius:48,tiles:[[0,0],[1,0],[2,0],[3,0]],verified:0,checked:0,placed:[],attempts:{},
      finalCheck:true,finalStarted:true}
    const scanned=[]
    const a={here:()=>[0,64,0], count:()=>4,
      call:async (name,{tile})=>{
        assert.equal(name,'surface_light')
        scanned.push(tile)
        return {dark:[],unloaded:0,missing_light:0,checked:64,...(tile[0]===2 ? incomplete : {})}
      },move:async()=>assert.fail('复核已加载分区时应留在原地'),
    }
    await lightConstruction(a,{anchor:[0,64,0],prebuildLighting:lighting},new Set(),()=>{},()=>{})
    assert.deepEqual(scanned,[[0,0],[1,0],[2,0]])
    assert.deepEqual(lighting.tiles,[[2,0],[3,0]])
    assert.equal(lighting.verified,2)
    assert.equal(lighting.checked,128)
    assert.equal(lighting.done,undefined)
  }
})

test('旧 64 格照明存档改为 48 格，沿用已放火把并重测范围内分区', async () => {
  const previous={method:2,tiles:[[4,0]],verified:61,checked:9000,placed:[[43,64,0]],attempts:{},coalTrip:true}
  const m={anchor:[0,64,0],prebuildLighting:previous}
  const a={here:()=>[0,64,0],count:()=>0,call:async (name,args)=>{
    assert.equal(name,'surface_light')
    assert.equal(args.radius,48)
    assert.deepEqual(args.sources,previous.placed)
    return {dark:[],unloaded:0,missing_light:0,checked:64}
  }}
  assert.equal(await lightConstruction(a,m,new Set(),()=>{},()=>{}),'开始开工前表层光照复核')
  assert.equal(m.prebuildLighting.radius,48)
  assert.equal(m.prebuildLighting.tiles.length,38)
  assert.ok(m.prebuildLighting.tiles.every(([x,z])=>Math.abs(x)<=3 && Math.abs(z)<=3))
  assert.equal(m.prebuildLighting.verified,0)
  assert.equal(m.prebuildLighting.coalTrip,true)
  await lightConstruction(a,m,new Set(),()=>{},()=>{})
  assert.equal(m.prebuildLighting.verified,5)
})

test('平时装水不放弃当前高处路线去低八格的水源', async () => {
  const origin=[0,70,0], water=[4,62,0]
  const f=scenario({diamond_pickaxe:1,diamond_sword:1,bucket:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:origin})
  Object.assign(f.m,{anchor:origin,unlocked:true,hutSkipped:true,nether:{lavaAdvancement:true}})
  f.a.here=()=>origin
  f.a.inventory.offhand={name:'shield'}
  f.a.has=item=>item==='shield' || f.a.count(item)>0
  f.a.find=async names=>{
    assert.deepEqual(names,['water'])
    return [{pos:water}]
  }
  f.a.block=async pos=>pos.join()===water.join() ?
    {name:'water',properties:{level:0}} : {name:pos[1]<62?'stone':'air'}
  f.a.move=async()=>assert.fail('不应走去低处水源')
  assert.equal(await runStep(f.a,f.m,()=>{},strategy(f.a,f.m),()=>{},async()=> '继续任务'),'继续任务')
})

for (const landed of [true,false]) test(`施工照明中落水先上岸，暂不尝试陆路返程（已上岸=${landed}）`, async () => {
  const m={anchor:[0,70,0],prebuildLighting:{method:2,radius:48,done:false}}
  let left=0
  const a={
    status:{in_water:true},
    leaveWater:async()=>{left++;return landed},
    here:()=>assert.fail('上岸前不应进入陆路返程'),
  }
  assert.equal(await lightConstruction(a,m,new Set(),()=>{},()=>{}),
    landed ? '先上岸再继续施工照明' : '正在游向施工区干岸')
  assert.equal(left,1)
})

test('施工备食物时困在浅水，游上岸前不寻陆地台阶', async () => {
  const f=scenario({diamond_pickaxe:1,diamond_sword:1})
  Object.assign(f.a.status,{dimension:'overworld',pos:[0,62,0],in_water:true,on_ground:false,food:16})
  Object.assign(f.m,{anchor:[0,70,0],unlocked:true,workshopFood:true})
  f.a.here=()=>[0,62,0]
  f.a.inventory.offhand={name:'shield'}
  f.a.has=name=>name==='shield'
  f.a.leaveWater=async()=>false
  f.a.stair=async()=>assert.fail('水里不应尝试陆地台阶')
  assert.equal(await f.next(),'正在游向备粮路线的干岸')
})

test('补施工火把时深层煤点重复受阻，先回地表再找煤', async () => {
  const p=[49,1,-30],anchor=[62,72,0]
  const m={anchor,prebuildLighting:{method:2,radius:48,tiles:[[0,0]],verified:26,placed:[],
    attempts:{},coalTrip:true,coalStall:{pos:p,count:2,coal:0}}}
  const climbs=[]
  const a={here:()=>p,count:()=>0,block:async()=>({name:'deepslate'}),
    call:async()=>assert.fail('先回地面再检查施工区'),stair:async y=>climbs.push(y)}
  assert.equal(await lightConstruction(a,m,new Set(),()=>{},()=>{}),'深层煤矿接近受阻，沿原矿道返回地表找煤')
  assert.deepEqual(climbs,[72])
})

test('深矿找煤返程优先核验短上坡，跳过旧低层轨迹', async t => {
  const old=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='recorded-local-route.jsonl'
  t.after(()=>{
    if (old===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=old
  })
  const start=[0,14,0],upper=[1,15,0],lower=[1,13,0]
  let pos=start
  const m={anchor:[0,68,0],prebuildLighting:{method:2,radius:48,tiles:[[0,0]],verified:26,placed:[],
    attempts:{},coalTrip:true,coalReturn:{returnTrail:{points:[lower,upper,start],cursor:2}}}}
  const a={here:()=>pos,status:{on_ground:true},count:()=>0,refresh:async()=>{},
    block:async ([x,y])=>({name:x===0 && y===16 || x===1 && y===14?'stone':'air'}),
    call:async (endpoint,body)=>{
      assert.equal(endpoint,'move_to')
      assert.deepEqual(body.pos,upper)
      assert.equal(body.allow_partial,false)
      assert.ok(body.timeout<=3200)
      pos=upper
      return {}
    },
    move:async()=>assert.fail('不执行普通长程返程'),
  }
  assert.equal(await lightConstruction(a,m,new Set(),()=>{},()=>{}),'深层煤矿接近受阻，沿原矿道返回地表找煤')
  assert.deepEqual(pos,upper)
})

test('挖煤后优先回到地面再访问照明分区', async () => {
  const m={anchor:[0,68,0],prebuildLighting:{method:2,radius:48,tiles:[[0,0]],verified:0,placed:[],attempts:{}}}
  const actions={
    here:()=>[2,54,1],count:name=>name==='torch'?24:0,block:async()=>({name:'stone'}),
    call:async()=>assert.fail('地下不尝试直接前往地表照明点'),
    stair:async y=>assert.equal(y,68),
  }
  assert.equal(await lightConstruction(actions,m,new Set(),()=>{},()=>{}),'带火把沿原矿道返回地表')
  m.prebuildLighting.coalTrip = true
  actions.here = () => [2,61,1]
  actions.block = async () => ({name:'air'})
  assert.equal(await lightConstruction(actions,m,new Set(),()=>{},()=>{}),'带火把沿原矿道返回地表')
})

for (const [openedStair,nearThreat] of [[false,false],[true,false],[false,true]])
test(`照明连续无路时重新选站位（${openedStair?'开台阶':nearThreat?'附近有怪':'短步'}）`, async () => {
  const origin=[186,82,434], target=[177,81,461]
  const lighting={method:2,radius:48,tiles:[[2,2]],verified:26,placed:[],attempts:{},
    placementFailures:{cell:origin.join(','),count:2},localExitAttempts:openedStair||nearThreat?3:0}
  let here=origin
  const a={
    status:{on_ground:true,nearest_hostile:nearThreat?{dist:6}:null},here:()=>here,count:name=>name==='torch'?8:0,
    call:async endpoint=>{assert.equal(endpoint,'surface_light');return {dark:[target]}},
    block:async ([,y])=>({name:y<81?'grass_block':'air'}),
    moveForLighting:async (pos,range)=>{
      if (range===2) assert.deepEqual(pos,target)
      else assert.equal(range,0)
      throw Object.assign(Error('No path'),{code:'path_not_found'})
    },
    stair:async (y,options)=>{
      assert.equal(openedStair,true)
      assert.equal(y,83)
      assert.deepEqual(options,{toward:target,exploreIfBlocked:false,handSoftOnly:true,avoidBacktrack:true})
      here=[185,83,434]
      return true
    },
    explore:async (_,options)=>{
      assert.equal(openedStair,false)
      assert.deepEqual(options,{localExit:true,toward:target,minY:81,lighting:true})
      here=[185,81,434]
      return true
    },
    refresh:async()=>{},
  }
  assert.equal(await lightConstruction(a,{anchor:[144,80,427],prebuildLighting:lighting},new Set(),()=>{},()=>{}),
    openedStair?'挖出安全台阶，继续施工照明':'短步离开受阻站位，继续施工照明')
  assert.deepEqual(lighting.tiles,[[2,2]])
  assert.equal(lighting.verified,26)
  assert.equal(lighting.placementFailures,undefined)
})

test('暗区采样点在甘蔗里时，从相邻有支撑的位置补光并保留甘蔗', async () => {
  const cane=[-3,63,-38], stand=[-3,64,-39], floor=[-3,63,-39]
  const lighting={method:2,radius:48,tiles:[[-1,0]],verified:37,placed:[],attempts:{}}
  const key=point=>point.join(',')
  let placed=false
  const a={
    here:()=>stand,count:name=>name==='torch'?8:0,
    call:async endpoint=>{assert.equal(endpoint,'surface_light');return {dark:[cane]}},
    block:async point=>({name:key(point)===key(stand)&&placed?'torch':
      key(point)===key(floor)?'grass_block':point[0]===cane[0]&&point[2]===cane[2]?'sugar_cane':'air'}),
    placeAt:async (name,point)=>{
      assert.equal(name,'torch')
      assert.deepEqual(point,stand)
      placed=true
    },
  }
  assert.equal(await lightConstruction(a,{anchor:[5,70,-52],prebuildLighting:lighting},new Set(),()=>{},()=>{}),
    '施工前照亮表层暗点 37/38')
  assert.deepEqual(lighting.placed,[stand])
})

test('走到施工暗点后发现露出的怪物，立即让出施工回合', async () => {
  const pos = [6,64,0], alternative = [11,64,0]
  const lighting = {method:2,radius:48,tiles:[[0,0]],verified:0,placed:[],attempts:{}}
  const m = {anchor:[0,64,0],prebuildLighting:lighting}
  const zombie = {name:'zombie',pos:[7,64,0]}
  const visits = []
  let here = m.anchor
  const a = {
    status:{pos:m.anchor},
    here:()=>here,
    count:name=>name==='torch' ? 8 : 0,
    call:async endpoint=>{
      if (endpoint==='surface_light') return {dark:[pos,alternative]}
      if (endpoint==='status') return {pos:here}
      assert.equal(endpoint,'get_entities')
      assert.deepEqual(here,pos)
      return {entities:[zombie]}
    },
    nearThreat:async (origin,entities,radius)=>{
      assert.deepEqual(origin,pos)
      assert.deepEqual(entities,[zombie])
      assert.equal(radius,8)
      return true
    },
    block:async point=>({name:point[1]<64 ? 'grass_block' : 'air'}),
    move:async point=>{ visits.push(point); here=point },
    placeAt:async()=>assert.fail('附近怪物已经接近，先交还控制权'),
  }
  await assert.rejects(lightConstruction(a,m,new Set(),()=>{},()=>{}),{code:'movement_interrupted'})
  assert.deepEqual(visits,[pos])
  assert.deepEqual(lighting.placed,[])
  assert.deepEqual(lighting.attempts,{'0,0':{}})
})

test('跨区移动超时且寻路回退报告无路，但有进展时继续核验同一分区', async () => {
  const target = [43,65,-24]
  const tiles = [[-2,-3],[2,-2]]
  const lighting = {method:2,radius:48,tiles,verified:36,placed:[],attempts:{},retryTiles:{},
    finalCheck:true,finalStarted:true}
  const m = {anchor:[70,67,15],prebuildLighting:lighting}
  let here = [93,68,-6]
  const a = {
    here:()=>here,
    count:name=>name==='torch' ? 8 : 0,
    call:async endpoint=>{ assert.equal(endpoint,'surface_light'); return {dark:[target]} },
    block:async point=>({name:point[1]<65 ? 'grass_block' : 'air'}),
    moveForLighting:async (pos,range)=>{
      assert.deepEqual([pos,range],[target,2])
      throw Object.assign(Error('fallback found no path'),{code:'path_not_found'})
    },
    refresh:async()=>{ here=[59,68,-19] },
    placeAt:async()=>assert.fail('还未走到火把放置范围'),
  }
  assert.equal(await lightConstruction(a,m,new Set(),()=>{},()=>{}),'继续接近当前施工区暗点')
  assert.deepEqual(lighting.tiles,[[-2,-3],[2,-2]])
  assert.deepEqual(lighting.retryTiles,{})
  assert.deepEqual(lighting.attempts,{'-2,-3':{}})
})

test('树冠暗点本身无路时，从较低的干燥站位放火把', async () => {
  const dark=[134,93,432], stand=[133,91,432], placed=[], moves=[]
  let here=[131,90,428]
  const a={
    here:()=>here,count:name=>name==='torch'?8:0,refresh:async()=>{},
    call:async ()=>({dark:[dark],unloaded:0,missing_light:0,checked:1}),
    block:async pos=>({name:placed.some(p=>p.join(',')===pos.join(','))?'torch':
      pos.join(',')==='133,90,432'?'spruce_leaves':pos.join(',')==='134,92,432'?'dirt':'air'}),
    moveForLighting:async (pos,range)=>{
      moves.push([pos,range])
      if (range===2) throw Object.assign(Error('No path'),{code:'path_not_found'})
      here=pos
    },
    placeAt:async (item,pos)=>{assert.equal(item,'torch');placed.push(pos)},
  }
  const m={anchor:[144,80,427],prebuildLighting:{method:2,radius:48,tiles:[[-1,0]],verified:37,
    placed:[],attempts:{},finalCheck:true,finalStarted:true}}
  assert.match(await lightConstruction(a,m,new Set(),()=>{},()=>{}),/照亮/)
  assert.deepEqual(moves,[[dark,2],[stand,0]])
  assert.deepEqual(placed,[dark])
  assert.equal(m.prebuildLighting.verified,37)
})

test('施工火把略过水格和含水方块，岸边只放在接近后仍干燥的位置', async () => {
  const m = { anchor:[0,64,0], prebuildLighting:{method:2,radius:48,tiles:[[0,0]],verified:0,checked:0,placed:[],attempts:{}} }
  const water = [1,64,0], shore = [6,64,0], flooded = [11,64,0]
  const placed = [], visits = []
  let here = [0,64,0], moved = false
  const same = (a,b) => a.join(',') === b.join(',')
  const a = {
    here:()=>here,
    count:name=>name==='torch' ? 8 : 0,
    call:async endpoint=>{
      assert.equal(endpoint,'surface_light')
      return {dark:[water,shore,flooded],unloaded:0,missing_light:0,checked:3}
    },
    block:async pos=>{
      if (placed.some(p=>same(p,pos))) return {name:'torch'}
      if (same(pos,water)) return {name:'seagrass'}
      if (same(pos,[11,65,0]) && moved) return {name:'oak_slab',properties:{waterlogged:true}}
      return {name:pos[1]<64 ? 'grass_block' : 'air'}
    },
    move:async pos=>{ visits.push(pos); here=pos; moved=true },
    placeAt:async (name,pos)=>{ assert.equal(name,'torch'); placed.push(pos) },
  }
  await lightConstruction(a,m,new Set([shore.join(',')]),()=>{},()=>{})
  assert.deepEqual(visits,[flooded])
  assert.deepEqual(placed,[])
  m.prebuildLighting.retryTiles={}
  await lightConstruction(a,m,new Set(),()=>{},()=>{})
  assert.deepEqual(placed,[shore])
  assert.deepEqual(m.prebuildLighting.placed,[shore])
})

test('同站位两轮采煤没有进展时，转移到新入口再找煤', async () => {
  const m = {anchor:[0,64,0],prebuildLighting:{method:2,radius:48,tiles:[[0,0]],verified:0,checked:0,placed:[],attempts:{}}}
  const moves = []
  let here = [0,64,0]
  const a = {
    here:()=>here,count:()=>0,refresh:async()=>{},
    call:async ()=>({dark:[[1,64,0]],unloaded:0,missing_light:0,checked:1}),
    gather:async kind=>moves.push(kind),
    explore:async ()=>{ moves.push('explore'); here=[0,64,8] },
  }
  const step = ()=>lightConstruction(a,m,new Set(),()=>{},()=>{})
  await step()
  await step()
  assert.match(await step(),/换一个干地入口/)
  assert.deepEqual(moves,['coal','coal','explore'])
  assert.equal(m.prebuildLighting.coalStall,undefined)
})

test('已采五块煤却一直够不到下一块时，缺木棍先退出矿道再用现有煤', async () => {
  const m = {anchor:[0,66,0],prebuildLighting:{method:2,radius:48,tiles:[[0,0]],verified:0,checked:0,placed:[],attempts:{},coalTrip:true}}
  let here = [0,56,0], torches = 0
  const tasks = []
  const a = {
    here:()=>here, count:name=>({coal:5,stick:1,torch:torches})[name] || 0, refresh:async()=>{},
    call:async ()=>({dark:[[1,66,0]],unloaded:0,missing_light:0,checked:1}),
    gather:async kind=>tasks.push(kind),
    explore:async ()=>assert.fail('优先消耗已经采好的煤'),
    block:async ()=>({name:here[1]<66?'stone':'air'}),
    stair:async y=>{ tasks.push('exit');here=[0,y,0] },
    ensureSticks:async required=>{ assert.deepEqual(here,[0,66,0]);assert.equal(required,5);tasks.push('sticks');return true },
    craft:async (name,count)=>{ assert.equal(name,'torch');torches=count },
  }
  const step=()=>lightConstruction(a,m,new Set(),()=>{},()=>{})
  await step()
  await step()
  assert.equal(await step(),'先用已采到的煤制作火把')
  assert.equal(await step(),'带已采煤块回地面补木棍')
  await step()
  assert.deepEqual(tasks,['coal','coal','exit','sticks'])
  assert.equal(torches,20)
})

test('苦力怕在盾牌同侧才停步，附近有一群怪时按爆炸范围判断', () => {
  const status={pos:[0.5,64,0.5],health:20,on_ground:true,offhand:{name:'shield'}}
  const foe=(name,x,z)=>({name,pos:[x,64,z],dist:Math.hypot(x-.5,z-.5)})
  const front=foe('creeper',-2.1,.5), side=foe('creeper',-2.1,1.3), back=foe('creeper',3.1,.5)
  const zombies=[foe('zombie',-3,.3),foe('zombie',-3,1)]
  assert.equal(planBlastGuard(status,[front]).mixed,false)
  assert.equal(planBlastGuard(status,[front,side]).mixed,false)
  assert.equal(planBlastGuard(status,[front,back]),undefined)
  assert.equal(planBlastGuard(status,[front,...zombies]).mixed,true)
  assert.equal(planBlastGuard({...status,health:8},[front,...zombies]),undefined)
  assert.equal(planBlastGuard(status,[front,...zombies,foe('husk',3,.5)]),undefined)
})

test('去远处找铁前，先采可直接挖的铁；附近无铁时就地补煤', async () => {
  const inventory = {stone_pickaxe:1, stone_axe:1, stone_sword:1, coal:5, torch:8, raw_iron:1}
  for (const nearby of ['iron','coal']) {
    const f = scenario(inventory)
    f.a.refresh = async () => {}
    f.a.gatherNearby = async kind => {
      f.operations.push(['nearby',kind])
      return kind === nearby
    }
    await f.next()
    assert.deepEqual(f.operations, nearby === 'iron' ? [['nearby','iron']] : [['nearby','iron'],['nearby','coal']])
  }
  const stocked = scenario({...inventory,coal:8})
  stocked.a.gatherNearby = async () => assert.fail('燃料充足时直接用采铁模块的近矿优先逻辑')
  assert.equal(await stocked.next(),'find_iron')
  assert.deepEqual(stocked.operations,[['gather','iron']])
})

test('新档开局煤储备补到 32，达标后消耗燃料不会重新卡在开局阶段', async () => {
  const tools = {stone_pickaxe:1,stone_axe:1,stone_sword:1,torch:12}
  const low = scenario({...tools,coal:31})
  assert.equal(await low.next(), 'find_coal')
  assert.deepEqual(low.operations, [['gather','coal']])
  const stocked = scenario({...tools,coal:31,charcoal:1})
  assert.equal(await stocked.next(), 'find_iron')
  assert.equal(stocked.m.openingCoalStocked, true)
  const later = scenario({...tools,coal:6})
  later.m.openingCoalStocked = true
  assert.equal(await later.next(), 'find_iron')
})

test('一次找水超过冷却时长，也会先恢复采矿再重试', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',() => now)
  const f = scenario({bucket:1,stone_pickaxe:1,stone_axe:1,stone_sword:1,coal:8,torch:8})
  f.m.openingCoalStocked = true
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  f.a.has = name => f.a.count(name) > 0
  let scans = 0
  f.a.find = async names => {
    assert.deepEqual(names,['water'])
    scans++
    now += 25000
    return []
  }
  assert.equal(await f.next(),'find_iron')
  assert.equal(await f.next(),'find_iron')
  assert.equal(scans,1)
  now += 20000
  assert.equal(await f.next(),'find_iron')
  assert.equal(scans,2)
})

test('做完木镐后先用木斧备齐 12 根原木再进矿', async () => {
  const base = {wooden_pickaxe:1,wooden_axe:1,cobblestone:3}
  const status = {dimension:'overworld',food:20,health:20,time_of_day:4000,pos:[0,64,0]}
  const low = scenario({...base,oak_log:11},{status})
  assert.equal(await low.next(), '进矿前采集备用原木')
  assert.deepEqual(low.operations, [['gather','wood']])
  const stocked = scenario({...base,oak_log:12},{status})
  assert.equal(await stocked.next(), 'get_stone')
  assert.equal(stocked.m.openingWoodStocked, true)
  assert.ok(stocked.operations.some(op => op[0] === 'craft' && op[1] === 'stone_pickaxe'))
})

for (const lateRecovery of [false,true]) test(`在高地矿道失装缺木时，先沿旧轨迹爬出矿口（后期补装 ${lateRecovery}）`, async t => {
  const previous=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='recorded-route-already-loaded'
  t.after(()=>{
    if (previous===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=previous
  })
  const opening=[1,62,0]
  let pos=[0,61,0]
  const f=scenario({}, {here:()=>pos,
    status:{pos,health:20,food:20,time_of_day:4000,dimension:'overworld',on_ground:true}})
  const returnTrail={points:[[-6,95,-2],opening,pos],cursor:2}
  Object.assign(f.m,{surface:[-6,95,-2]},lateRecovery?
    {ironRecovery:'pending',woodReturn:{returnTrail}}:{returnTrail})
  f.a.block=async ([x,y,z])=>({name:y<=60 || y>=64 || x===1 && y===61 && z===0 ? 'stone' : 'air'})
  f.a.call=async (name,body)=>{
    assert.equal(name,'move_to')
    assert.deepEqual(body.pos,opening)
    pos=opening
    return {}
  }
  assert.equal(await f.next(),lateRecovery?'失装后沿已走矿道出洞补木':'失装缺木，沿原矿道回地面')
  assert.deepEqual(pos,opening)
  assert.deepEqual(f.operations,[])
})

test('铁装重整因缺木返回地表后，备四个原木当量再下矿', async () => {
  const names={stone_pickaxe:1,stone_axe:1,stone_sword:1,iron_ingot:3,coal:4,stick:2}
  let pos=[0,54,0]
  const f=scenario(names,{here:()=>pos,
    status:{pos,health:20,food:20,time_of_day:4000,dimension:'overworld',on_ground:true}})
  Object.assign(f.m,{ironRecovery:'pending',openingCoalStocked:true,openingWoodStocked:true})
  f.a.stair=async height=>{assert.equal(height,64);pos=[0,64,0]}
  assert.equal(await f.next(),'沿原矿道返回补充工具用木材')
  assert.ok(f.m.ironRecoveryWoodRestock)
  f.a.gatherNearby=async kind=>{
    assert.equal(kind,'wood')
    names.oak_log=4
    f.a.inventory.items.push({name:'oak_log',count:4})
    return true
  }
  assert.equal(await f.next(),'备足本轮铁装和火把用木料')
  assert.equal(await f.next(),'制作 iron_pickaxe')
  assert.equal(f.m.ironRecoveryWoodRestock,undefined)
})

test('铁锭已够但缺木棍时，从矿层返程补木', async () => {
  const f = scenario({stone_pickaxe:1,stone_axe:1,stone_sword:1,iron_ingot:3,coal:1,stick:1,oak_planks:1}, {
    here: () => [0,56,0],
  })
  f.a.stair = async height => f.operations.push(['stair',height])
  assert.equal(await f.next(), '沿原矿道返回补充工具用木材')
  assert.deepEqual(f.operations, [['stair',64]])
})

test('钻石作业缺木材时，先穿过可核实的旧矿道再在地表补木', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'nmo-diamond-wood-'))
  const journal = path.join(dir,'timeline.jsonl')
  const previous = process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL = journal
  t.after(() => {
    if (previous === undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL = previous
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const surface = [197,82,-292], lower = [211,46,-191], current = [210,48,-192]
  fs.writeFileSync(journal,[surface,lower,current].map(pos=>JSON.stringify({
    kind:'status',dimension:'overworld',pos,
  })).join('\n'))
  let pos = current
  const f = scenario({ diamond:8, diamond_pickaxe:1, diamond_sword:1, stone_axe:1,
    coal:4, torch:11, cooked_beef:8, water_bucket:1 }, {
    here:()=>pos,
    status:{pos,health:20,food:20,time_of_day:4000,dimension:'overworld',on_ground:true},
  })
  Object.assign(f.m,{surface,diamonds:8,openingCoalStocked:true,openingWoodStocked:true})
  f.a.inventory.offhand = {name:'shield'}
  for (const [slot,item] of Object.entries({head:'helmet',chest:'chestplate',legs:'leggings',feet:'boots'}))
    f.a.inventory.armor[slot] = {name:'diamond_'+item}
  f.a.block = async ([x,y,z])=>({
    name:x===lower[0] && y===lower[1]-1 && z===lower[2] ? 'stone' : 'air', block_light:15,
  })
  f.a.move = async target => {
    f.operations.push(['move',target])
    pos = f.a.status.pos = target
  }
  f.a.stair = async ()=>assert.fail('应优先沿已确认的落脚点走')
  assert.equal(await f.next(),'钻石作业缺木材，沿已走矿道返回地表')
  assert.deepEqual(f.operations,[['move',lower]])
  assert.ok(f.m.woodReturn.returnTrail)
  pos = f.a.status.pos = surface
  assert.equal(await f.next(),'补充钻石作业所需木材')
  assert.deepEqual(f.operations,[['move',lower],['gather','wood']])
  assert.equal(f.m.woodReturn,undefined)
})

for (const raw_iron of [2,4])
test(`铁镐、铁剑和盾齐后安全补护甲时按至少四块粗铁用煤（背包 ${raw_iron}）`, async () => {
  const f=scenario({iron_pickaxe:1,iron_sword:1,stone_axe:1,water_bucket:1,iron_ingot:6,coal:32,raw_iron,torch:12})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  f.a.inventory.offhand={name:'shield'}
  f.a.has=name=>name==='shield' || f.a.count(name)>0
  assert.equal(await f.next(),'find_iron')
  assert.deepEqual(f.operations,raw_iron<4 ? [['gather','iron']] : [['smelt','raw_iron','coal']])
})

test('补铁套时连续四次采铁无进展，换到已走过的矿道继续',async t=>{
  const start=[-37,11,39], first=[-38,12,39], newFace=[-45,14,39]
  const f=scenario({iron_pickaxe:1,iron_sword:1,stone_axe:1,water_bucket:1,iron_ingot:4,coal:20,torch:8})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:start})
  Object.assign(f.m,{unlocked:true,ironRecovery:'pending',surface:[-1,70,7],ironDryAttempts:4,
    ironRelocation:{origin:start,returnTrail:{points:[newFace,first,start],cursor:2}}})
  f.a.inventory.offhand={name:'shield'}
  f.a.has=name=>name==='shield'||f.a.count(name)>0
  f.a.here=()=>f.a.status.pos
  f.a.block=async ([x,y,z])=>({name:
    [newFace,first].some(p=>p[0]===x&&p[1]-1===y&&p[2]===z)?'stone':'air',block_light:15})
  f.a.gather=async()=>assert.fail('换工作面前不应重复采铁')
  f.a.call=async(name,body)=>{
    assert.equal(name,'move_to')
    assert.deepEqual(body.pos,newFace)
    f.a.status.pos=newFace
    return {pos:newFace}
  }
  const old=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='recorded-route-already-loaded'
  t.after(()=>old===undefined?delete process.env.MC_NMO_RETURN_JOURNAL:process.env.MC_NMO_RETURN_JOURNAL=old)
  assert.equal(await f.next(),'沿已走矿道离开堵塞采铁区')
  assert.deepEqual(f.a.here(),newFace)
  assert.equal(f.m.ironRelocation,undefined)
  assert.equal(f.m.ironDryAttempts,undefined)
})

test('补装时同一采铁区再次卡住，优先开向未走过的低层矿道',async t=>{
  const start=[35,40,31]
  const f=scenario({stone_pickaxe:1,stone_sword:1,stone_axe:1,coal:12,torch:8,oak_planks:12})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,pos:start})
  Object.assign(f.m,{unlocked:true,hutSkipped:true,ironRecovery:'pending',surface:[0,70,0],ironDryAttempts:4,
    openingCoalStocked:true,
    lastIronRelocation:{origin:[36,42,32],until:Date.now()+15000}})
  f.a.inventory.offhand={name:'shield'}
  f.a.has=name=>name==='shield'||f.a.count(name)>0
  f.a.here=()=>start
  f.a.block=async()=>({name:'stone',block_light:15})
  f.a.stair=async (y,options)=>{
    assert.equal(y,39)
    assert.deepEqual(options,{exploreIfBlocked:false,avoidBacktrack:true})
    return true
  }
  f.a.gather=async()=>assert.fail('换工作面之前不再重复采铁')
  const old=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='already-followed-route'
  t.after(()=>old===undefined?delete process.env.MC_NMO_RETURN_JOURNAL:process.env.MC_NMO_RETURN_JOURNAL=old)
  assert.equal(await f.next(),'同一采铁区反复折返，改开未走过的矿道')
  assert.equal(f.m.ironDryAttempts,undefined)
})

test('已配盾补甲时，接近铁矿不触发提前熔炼，矿点失去后仍有兜底', async t => {
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const f=scenario({iron_pickaxe:1,iron_sword:1,stone_axe:1,water_bucket:1,iron_ingot:6,coal:32,raw_iron:2,torch:12})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
  f.a.inventory.offhand={name:'shield'}
  f.a.has=name=>name==='shield' || f.a.count(name)>0
  f.a.gather=async()=>false
  f.m.ironDryAttempts=3
  f.a.approachingOre=true
  assert.equal(await f.next(),'find_iron')
  assert.equal(f.m.ironDryAttempts,undefined)
  assert.deepEqual(f.operations,[])
  f.a.approachingOre=false
  for (let tries=1; tries<=3; tries++) {
    assert.equal(await f.next(),'find_iron')
    assert.equal(f.m.ironDryAttempts,tries)
    assert.deepEqual(f.operations,[])
  }
  const start=f.a.here
  f.a.gather=async()=>{f.a.here=()=>[1,64,0];return false}
  assert.equal(await f.next(),'find_iron')
  assert.equal(f.m.ironDryAttempts,undefined)
  f.a.here=start
  f.a.gather=async()=>false
  for (let tries=0;tries<4;tries++) assert.equal(await f.next(),'find_iron')
  assert.deepEqual(f.operations,[])
  now+=8000
  assert.equal(await f.next(),'find_iron')
  assert.deepEqual(f.operations,[['smelt','raw_iron','coal']])
})

test('熔炉正在烧炼时就近采铁，出锭后先取货', async () => {
  const f = scenario({iron_pickaxe:1,stone_axe:1,stone_sword:1,coal:28,raw_iron:2,torch:8})
  f.m.furnace = [1,64,0]
  f.a.block = async () => ({name:'furnace'})
  let output = []
  f.a.call = async method => {
    assert.equal(method,'window/view')
    return {info:{burning:true},sections:{input:[{name:'raw_iron'}],fuel:[],output}}
  }
  f.a.gatherNearby = async (kind,options) => f.operations.push(['nearby',kind,options.within])
  assert.equal(await f.next(),'熔炼期间采集炉边粗铁')
  assert.deepEqual(f.operations,[['nearby','iron',{center:f.m.furnace,radius:2.5}]])
  output = [{name:'iron_ingot'}]
  assert.equal(await f.next(),'熔炼、取货和回收临时熔炉')
  assert.deepEqual(f.operations.at(-1),['smelt',null,'coal'])
})

test('身边没有工作台时，先为铁镐补足新工作台的木板', async () => {
  const f = scenario({stone_pickaxe:1,stone_axe:1,stone_sword:1,iron_ingot:3,coal:1,stick:5,oak_planks:3})
  f.m.crafting_table = [12,56,0]
  f.a.ensurePlanks = async amount => f.operations.push(['planks',amount])
  assert.equal(await f.next(), 'find_iron')
  assert.deepEqual(f.operations, [['planks',4]])
})

for (const [ground, adjacent, expectedX] of [
  ['podzol','air',2], ['coarse_dirt','air',2], ['rooted_dirt','air',2], ['mycelium','air',2],
  ['magma_block','podzol',3], ['magma_block','lava',null],
]) test(`林地原木拾取只走安全实底（${ground} / ${adjacent}）`, async () => {
  const moves=[]
  let inventory=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {ready:true,alive:true,health:20,dimension:'overworld',pos:[.5,64,.5]}
    if (name==='inventory') return {items:inventory}
    if (name==='get_entities') return {entities:body.types.includes('item')
      ? [{id:17,item:'spruce_logx2',pos:[2.9,64,.5]}] : []}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const floor=z===0 && y===63
      return {name:floor && x===2 ? ground : floor && x===3 ? adjacent : 'air'}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      inventory=[{name:'spruce_log',count:2}]
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.recoverValuableDrops({names:['spruce_log'],quick:true,preferStand:true}),expectedX!==null)
  assert.deepEqual(moves,expectedX===null ? [] : [[expectedX,64,0]])
})

test('同一落脚点来回超时后，新掉落物不会立刻触发相同寻路', async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const stand=[26,62,381]
  const status={ready:true,alive:true,dimension:'overworld',health:20,pos:[25.6,63,381.5]}
  let item=101
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:body.types[0]==='item'
      ? [{id:item,item:'cobblestonex1',pos:[26.5,62,381.5]}] : []}
    if (name==='get_block') return {name:body.pos[1]<62?'stone':'air'}
    if (name==='move_to') {
      moves.push(body.pos)
      throw Object.assign(Error('站位超时'),{code:'timeout'})
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  const pickup=()=>a.recoverValuableDrops({names:['cobblestone'],quick:true,preferStand:true})
  assert.equal(await pickup(),false)
  assert.deepEqual(moves,[stand])
  item++
  now+=2000
  assert.equal(await pickup(),false)
  assert.deepEqual(moves,[stand])
  item++
  now+=12000
  assert.equal(await pickup(),false)
  assert.deepEqual(moves,[stand,stand])
})

test('回收工作台前发现暴露的苦力怕，保留回收任务并交回战斗流程', async () => {
  const pos = [2,64,0]
  const memory = {crafting_table:pos}
  const foe = {id:5,name:'creeper',pos:[4.5,64,.5],dist:4}
  const a = actions({async call(name,body) {
    if (name==='status') return {ready:true,alive:true,pos:[.5,64,.5],dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') return {name:body.pos.join(',')===pos.join(',') ? 'crafting_table' : 'air'}
    if (name==='get_entities') return {entities:[foe]}
    assert.fail(name)
  }},memory,()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.reclaim('crafting_table'),{code:'movement_interrupted'})
  assert.deepEqual(memory.crafting_table,pos)
  assert.equal(memory.pickup.item,'crafting_table')
  assert.ok(memory.pickup.retryAt>Date.now())
  assert.ok(a.tablePickupDeferred())
  assert.equal(await a.reclaim('crafting_table'),false)
})

test('撤离后不会原路返回仍被蜘蛛挡住的临时工作台', async () => {
  const pos=[11,64,0]
  const memory={crafting_table:pos,pickup:{item:'crafting_table',before:0,attempts:0}}
  const foe={id:5,name:'spider',pos:[19,64,.5],dist:18.5}
  const a=actions({async call(name,body) {
    if (name==='status') return {ready:true,alive:true,pos:[.5,64,.5],dimension:'overworld',on_ground:true}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:'air'}
    assert.fail(name)
  }},memory,()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.reclaim('crafting_table'),false)
  assert.ok(a.tablePickupDeferred())
  assert.deepEqual(memory.crafting_table,pos)
})

test('熔炉内仍有成品时不拆，取货后验证清空和拾取', async () => {
  const inventory = { items: [{ name: 'iron_pickaxe', count: 1 }], armor: {} }
  const pos = [2, 64, 0],
    memory = { furnace: pos },
    ops = []
  let pending = true,
    block = 'furnace'
  const api = {
    async call(name, body) {
      ops.push(name)
      if (name === 'status') return { pos: [0, 64, 0], ready:true, alive:true, dimension:'overworld' }
      if (name === 'inventory') return inventory
      if (name === 'get_entities') return { entities:[] }
      if (name === 'get_block') return { name: block }
      if (name === 'window/view')
        return {
          sections: { fuel: [], input: [], output: pending ? [{ name: 'iron_ingot', count: 1 }] : [] },
          info: {},
        }
      if (name === 'window/act') {
        assert.equal(body.ops[0].from, 'output')
        inventory.items.push({ name: 'iron_ingot', count: 1 })
        pending = false
        return {}
      }
      if (name === 'equip') return {}
      if (name === 'dig') {
        block = 'air'
        inventory.items.push({ name: 'furnace', count: 1 })
        return {}
      }
      assert.fail(name)
    },
  }
  const a = actions(
    api,
    memory,
    () => {},
    () => {},
  )
  await a.refresh()
  assert.equal(await a.reclaim('furnace'), false)
  assert.equal(ops.includes('dig'), false)
  await a.smelt(null, null)
  await a.smelt(null, null)
  assert.equal(memory.furnace, undefined)
  assert.equal(a.count('furnace'), 1)
  assert.equal(a.count('iron_ingot'), 1)
})
test('工坊必须验证漏斗朝向和红石壁灯', () => {
  const feed = WORKSHOP.find((p) => p.id === 'fuel-feed'),
    indicator = WORKSHOP.find((p) => p.id === 'indicator')
  assert.equal(fits(feed, { name: 'hopper', properties: { facing: 'down' } }), false)
  assert.equal(fits(feed, { name: 'hopper', properties: { facing: 'west' } }), true)
  assert.equal(fits(indicator, { name: 'redstone_wall_torch', properties: { facing: 'south' } }), true)
})
test('重启保留进度且禁止误用其他存档', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmo-state-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { MC_NMO_STATE_PATH: path.join(dir, 'state.json') },
    api = { base: 'http://localhost:1234/api/v1' },
    s = { username: 'A', dimension: 'overworld' }
  const prior = checkpoint(env, api, s)
  prior.memory.diamonds = 8
  prior.save()
  assert.equal(checkpoint(env, api, s).memory.diamonds, 8)
  assert.throws(() => checkpoint(env, api, { ...s, username: 'B' }), /存档归属/)
})

test('角色占用施工格时，先通过 HTTP 走到安全的相邻格再重试', async () => {
  let pos = [0, 64, 0],
    attempts = 0
  const api = {
    async call(name, body) {
      if (name === 'status') return { pos, ready:true, alive:true, health:20, dimension:'overworld', on_ground:true }
      if (name === 'inventory') return { items: [] }
      if (name === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' }
      if (name === 'move_to') {
        pos = body.pos.map((v,i)=>i!==1 && Number.isInteger(v)?v+0.5:v)
        return { pos }
      }
      if (name === 'place') {
        if (!attempts++) throw Object.assign(Error('self'), { code: 'blocked_by_self' })
        assert.notDeepEqual(pos, body.pos)
        return { placed: body.item, pos: body.pos }
      }
      assert.fail(name)
    },
  }
  const a = actions(
    api,
    {},
    () => {},
    () => {},
  )
  await a.refresh()
  assert.equal((await a.placeAt('hopper', [0, 64, 0])).placed, 'hopper')
  assert.equal(attempts, 2)
})

test('有生肉却没有熔炉和镐时，先做木镐，不空手挖石', async () => {
  const items = [{name:'wooden_sword',count:1},{name:'stick',count:2},
    {name:'oak_planks',count:4},{name:'porkchop',count:3}]
  const table = [1,64,0]
  const crafted = []
  const a = actions({async call(name, body) {
    if (name==='status') return {pos:[.5,64,.5],food:20,health:20}
    if (name==='inventory') return {items}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') {
      assert.deepEqual(body.pos,table)
      return {name:'crafting_table'}
    }
    if (name==='craft') {
      crafted.push(body.item)
      items.push({name:body.item,count:1})
      return {}
    }
    assert.fail(name)
  }},{crafting_table:table},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('stone'),false)
  assert.equal(await a.food({stock:8}),true)
  assert.deepEqual(crafted,['wooden_pickaxe'])
})

test('熔炉缺圆石时，先走到低两格的安全落脚点回收已有掉落', async () => {
  const drop = {id:9,item:'cobblestonex7',pos:[1.5,62,.5]}
  const items = [{name:'cobblestone',count:1},{name:'wooden_pickaxe',count:1}]
  const a = actions({async call(name, body) {
    if (name==='status') return {pos:[.5,64,.5],food:20,health:20}
    if (name==='inventory') return {items}
    if (name==='get_entities') return {entities:body.types.includes('item')?[drop]:[]}
    if (name==='get_block') return {name:body.pos[1]<62?'stone':'air'}
    if (name==='move_to') {
      assert.deepEqual(body.pos,[1,62,0])
      items[0].count += 7
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.station('furnace'),null)
  assert.equal(a.count('cobblestone'),8)
})

for (const floor of ['stone','clay']) test('狭窄矿道里在 '+floor+' 上放熔炉并避开含水侧壁', async () => {
  const wet = [1, 64, 0]
  const dry = [0, 64, 1]
  const cells = new Map([['0,64,0', 'air'], ['0,65,0', 'air'], ['2,64,0', 'water'], ['0,63,1', floor]])
  const work = []
  const api = {
    async call(name, body) {
      if (name === 'status') return { ready:true, alive:true, health:20, pos:[0.5,64,0.5], dimension:'overworld', on_ground:true }
      if (name === 'inventory') return { items:[{name:'furnace',count:1},{name:'stone_pickaxe',count:1}] }
      if (name === 'get_entities') return { entities: [] }
      if (name === 'get_block') return { name:cells.get(body.pos.join(',')) || 'stone', diggable:true, pos:body.pos }
      if (name === 'equip') return {}
      if (name === 'dig') {
        work.push(body.pos)
        cells.set(body.pos.join(','), 'air')
        return { dug:'stone' }
      }
      if (name === 'place') {
        assert.equal(cells.get(body.pos.join(',')), 'air')
        assert.deepEqual(body.pos, dry)
        return { placed:body.item, pos:body.pos }
      }
      assert.fail(name)
    },
  }
  const memory = { surface:[0,86,0] }
  const a = actions(api, memory, () => {}, () => {})
  await a.refresh()
  assert.deepEqual(await a.station('furnace'), dry)
  assert.deepEqual(memory.furnace, dry)
  assert.deepEqual(work, [dry])
  assert.equal(cells.has(wet.join(',')), false)
})

test('背包已有工作台时就地放置，跳过远处的旧工作台', async () => {
  const local = [1,64,0]
  const memory = {crafting_table:[12,56,0]}
  const api = {
    async call(name, body) {
      if (name === 'status') return {pos:[0.5,64,0.5]}
      if (name === 'inventory') return {items:[{name:'crafting_table',count:1}]}
      if (name === 'place') return {placed:body.item,pos:local}
      assert.fail(name)
    },
  }
  const a = actions(api,memory,() => {},() => {})
  await a.refresh()
  assert.deepEqual(await a.station('crafting_table'),local)
  assert.deepEqual(memory.crafting_table,local)
})

test('远处旧工作台无路可达且木材不足时，改采附近的原木', async () => {
  const old=[28,66,119], tree=[1,64,0]
  const state={ready:true,alive:true,pos:[.5,64,.5],dimension:'overworld',health:20,food:20}
  const m={crafting_table:old}, requests=[]
  let harvested=false
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:harvested?[{name:'oak_log',count:1}]:[{name:'oak_planks',count:1}]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[{name:'oak_log',pos:tree}]}
    if (name==='get_block') return {name:body.pos.join(',')===tree.join(',')?'oak_log':'air'}
    if (name==='move_to') {
      requests.push(body.pos)
      throw Object.assign(Error('no route'),{code:'path_not_found'})
    }
    if (name==='dig') {
      requests.push(body.pos)
      harvested=true
      return {}
    }
    assert.fail(name)
  }},m,()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.station('crafting_table'),null)
  assert.equal(m.crafting_table,undefined)
  assert.deepEqual(requests,[old,tree])
  assert.equal(a.count('oak_log'),1)
})

test('基地工作台隔着矿道走不到时，先走上行台阶再制作熔炉', async () => {
  const anchor=[144,80,427], depot=[142,80,426], step=[150,75,427]
  const state={ready:true,alive:true,on_ground:true,pos:[151.5,74,427.5],dimension:'overworld',health:20,food:16}
  const requests=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'cobblestone',count:21},
      {name:'spruce_planks',count:1}]}
    if (name==='get_block') {
      const key=body.pos.join(',')
      return {name:key===depot.join(',')?'crafting_table':key==='150,74,427'?'stone':'air',pos:body.pos}
    }
    if (name==='move_to') {
      requests.push(body.pos)
      if (body.pos.join(',')===depot.join(','))
        throw Object.assign(Error('地下无路'),{code:'path_not_found'})
      assert.deepEqual(body.pos,step)
      state.pos=[150.5,75,427.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{anchor},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.station('furnace'),null)
  assert.deepEqual(requests,[depot,step])
})

for (const code of ['place_failed','path_not_found']) test(`工作台自动选址失败后选择空格放置 ${code}`, async () => {
  const torch = [1,64,0]
  const empty = [0,64,1]
  const api = {
    async call(name, body) {
      if (name === 'status') return {pos:[0.5,64,0.5]}
      if (name === 'inventory') return {items:[{name:'crafting_table',count:1}]}
      if (name === 'get_block') {
        const name = body.pos.join(',') === torch.join(',') ? 'torch' : body.pos[1] < 64 ? 'stone' : 'air'
        return {name}
      }
      if (name === 'place') {
        if (!body.pos) throw Object.assign(Error('automatic placement unavailable'),{code})
        assert.deepEqual(body.pos,empty)
        return {placed:body.item,pos:body.pos}
      }
      assert.fail(name)
    },
  }
  const a = actions(api,{},() => {},() => {})
  await a.refresh()
  assert.deepEqual(await a.station('crafting_table'),empty)
})

test('矿道内优先从可回收的同层空位选择工作台落点', async () => {
  const ground = [2,64,0]
  const ledge = [0,65,1]
  const open = [ground,addHead(ground),ledge,addHead(ledge),[1,65,0]].map(pos => pos.join(','))
  function addHead(pos) {return [pos[0],pos[1]+1,pos[2]]}
  const api = {
    async call(name,body) {
      if (name === 'status') return {pos:[0.5,64,0.5]}
      if (name === 'inventory') return {items:[{name:'crafting_table',count:1}]}
      if (name === 'get_block') return {name:open.includes(body.pos.join(',')) ? 'air' : 'stone'}
      if (name === 'place') {
        assert.deepEqual(body.pos,ground)
        return {placed:body.item,pos:body.pos}
      }
      assert.fail(name)
    },
  }
  const a = actions(api,{surface:[0,71,0]},() => {},() => {})
  await a.refresh()
  assert.deepEqual(await a.station('crafting_table'),ground)
})

test('浅矿道不让自动放置选择隔墙工作台位置', async () => {
  const open=new Set(['0,64,0','0,65,0','2,64,0','2,65,0','0,64,2','0,65,2','0,65,1'])
  const a=actions({async call(name,body) {
    if (name==='status') return {pos:[.5,64,.5]}
    if (name==='inventory') return {items:[{name:'crafting_table',count:1}]}
    if (name==='get_block') return {name:open.has(body.pos.join(','))?'air':'stone'}
    if (name==='place') {
      assert.deepEqual(body.pos,[0,64,2])
      return {placed:body.item,pos:body.pos}
    }
    assert.fail(name)
  }},{surface:[0,69,0]},()=>{},()=>{})
  await a.refresh()
  assert.deepEqual(await a.station('crafting_table'),[0,64,2])
})

for (const attempts of [0,1]) test('续跑时原台已拆，只核实掉落，走不到旧位置也能结束回收 '+attempts,async()=>{
  const pos=[-1,64,4], replacement=[-6,64,3]
  const m={crafting_table:pos,pickup:{item:'crafting_table',before:0,attempts}}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {ready:true,alive:true,dimension:'overworld',on_ground:true,health:20,pos:[-5.6,64,3.5]}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:body.types[0]==='item'?
      [{id:17323,item:'minecraft:crafting_table',pos:[-.7,64,4.3]}]:[]}
    if (name==='get_block') return {name:body.pos[1]===63?'stone':'air'}
    if (name==='move_to') {
      assert.notEqual(body.range,2)
      moves.push(body)
      throw Object.assign(Error('隔墙'),{code:'path_not_found'})
    }
    assert.fail(name)
  }},m,()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.reclaim('crafting_table'),false)
  assert.deepEqual(m.pickup.dropPos,pos)
  assert.equal(m.crafting_table,undefined)
  m.crafting_table=replacement
  for (let i=0;m.pickup && i<3;i++) await a.reclaim('crafting_table')
  assert.equal(m.pickup,undefined)
  assert.deepEqual(m.crafting_table,replacement)
  assert.equal(moves.length,2)
  assert.equal(new Set(moves.map(move=>move.pos.join(','))).size,2)
  assert.ok(moves.every(move=>move.range===.25 && move.timeout===1600))
})

test('起步采石时会把深洞候选排除在 AIA 和挖掘动作之外', async () => {
  const near = [[1, 64, 0], [0, 64, 1]]
  const deep = [0, 44, 2]
  const digs = []
  let collected = 0
  const state = {
    pos:[0.5,64,0.5], health:20, food:20, ready:true, alive:true,
    dimension:'overworld', gamemode:'survival', held:{name:'wooden_pickaxe'},
  }
  const candidates = [deep, ...near].map(pos => ({name:'stone', pos}))
  const api = {
    async call(name, body) {
      if (name === 'status') return state
      if (name === 'inventory') return {items:[{name:'wooden_pickaxe',count:1},{name:'cobblestone',count:collected}]}
      if (name === 'find_blocks') {
        assert.equal(body.radius, 12)
        return {blocks:candidates}
      }
      if (name === 'get_block') return {name:near.some(pos => pos.join(',') === body.pos.join(',')) ? 'stone' : 'air'}
      if (name === 'get_entities') return {entities:[]}
      if (name === 'dig') {
        digs.push(body.pos)
        collected++
        return {gained:{cobblestone:1}}
      }
      assert.fail(name)
    },
  }
  const a = actions(api, {}, () => {}, () => {}, async ({options}) => {
    assert.deepEqual(options.map(option => option.pos), near)
    return 1
  })
  await a.refresh()
  assert.equal(await a.gather('stone'), true)
  assert.deepEqual(digs, [near[1]])
})

for (const [kind, block, drop] of [['stone','stone','cobblestone'],['coal','coal_ore','coal']]) {
  test(`同一站位挖 ${block} 没捡到掉落时，下一块用官方拾取并以背包为准`, async () => {
    const positions = [[1,64,0],[0,64,1]]
    const state = {pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,dimension:'overworld',
      gamemode:'survival',held:{name:'wooden_pickaxe'}}
    const collect = []
    let count = 0
    const a = actions({async call(name,body) {
      if (name==='status') return state
      if (name==='inventory') return {items:[{name:'wooden_pickaxe',count:1},{name:drop,count}]}
      if (name==='find_blocks') return {blocks:positions.map(pos=>({name:block,pos}))}
      if (name==='get_block') return {name:positions.some(pos=>pos.join(',')===body.pos.join(','))?block:'air',harvest_tool_ok:true}
      if (name==='get_entities') return {entities:[]}
      if (name==='dig') {
        collect.push(body.collect)
        if (body.collect) count++
        return {gained:{}}
      }
      assert.fail(name)
    }},{},()=>{},()=>{})
    await a.refresh()
    assert.equal(await a.gatherNearby(kind,{recoverDrops:true,quickPickup:true}),false)
    assert.equal(await a.gatherNearby(kind,{recoverDrops:true,quickPickup:true}),true)
    assert.deepEqual(collect,[false,true])
    assert.equal(a.count(drop),1)
  })
}

test('圆石掉落在安全脚位时，走到脚位拾取以免追逐掉落实体超时', async () => {
  const stonePos = [1,64,0]
  const dropped = {id:476,item:'cobblestonex1',pos:[1.5,64.25,.5]}
  const state = {pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,dimension:'overworld',
    gamemode:'survival',held:{name:'wooden_pickaxe'}}
  let dug = false, count = 0
  const moves = []
  const a = actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'wooden_pickaxe',count:1},{name:'cobblestone',count}]}
    if (name==='find_blocks') return {blocks:[{name:'stone',pos:stonePos}]}
    if (name==='get_block') return {
      name:body.pos[1]<64 || !dug && body.pos.join(',')===stonePos.join(',') ? 'stone' : 'air',
    }
    if (name==='get_entities') return {entities:body.types.includes('item') && dug && !count ? [dropped] : []}
    if (name==='dig') { dug=true; return {gained:{}} }
    if (name==='move_to') {
      moves.push(body)
      if (body.entity_id) throw Object.assign(Error('Move to dropped entity timed out'),{code:'timeout'})
      state.pos=[1.5,64,.5]
      count++
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('stone'),true)
  assert.deepEqual(moves,[{pos:stonePos,range:0.25,timeout:1600,stop_on:['hurt','death']}])
  assert.equal(a.count('cobblestone'),1)
})

test('小屋圆石掉在相邻低一格时，验证干燥落脚点再下台阶拾取', async () => {
  const stand=[1,64,0], origin=[0,65,0]
  const state={pos:[.5,65,.5],health:20,food:20,ready:true,alive:true,on_ground:true,dimension:'overworld'}
  const moves=[]
  let picked=0
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'cobblestone',count:picked}]}
    if (name==='get_entities') return {entities:body.types.includes('item') && !picked ?
      [{id:77,item:'cobblestonex1',pos:[1.5,64,.5]}] : []}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='move_to') {
      moves.push(body)
      if (moves.length===1) throw Object.assign(Error('站位寻路超时'),{code:'timeout'})
      state.pos=[1.5,64,.5]
      picked=1
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.recoverValuableDrops({target:origin,names:['cobblestone'],quick:true,
    shallow:true,preferStand:true,stepDown:true}),true)
  assert.deepEqual(moves.map(move=>move.pos),[stand,stand])
  assert.equal(a.count('cobblestone'),1)
})

test('近处低一格的官方铁矿被单格石头挡住时，先就地清掉挡块', async () => {
  const ore=[1,63,0], cover=[1,64,0]
  const state={pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    dimension:'overworld',held:{name:'stone_pickaxe'}}
  const digs=[]
  const a=actions({async call(name,body){
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1}]}
    if (name==='find_blocks') return {blocks:[{name:'iron_ore',pos:ore}]}
    if (name==='get_block') {
      const pos=body.pos
      return {name:pos.join()===ore.join()?'iron_ore':
        pos.join()===cover.join() || pos[1]<64?'stone':'air',pos,harvest_tool_ok:true,diggable:true}
    }
    if (name==='get_entities') return {entities:[]}
    if (name==='dig') {digs.push(body.pos);return {gained:{}}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('iron'),false)
  assert.deepEqual(digs,[cover])
})

for (const diagonal of [true,false]) test(`矿物落点直达失败时逐格开路（拐角=${diagonal}）`, async () => {
  const ore=diagonal?[1,64,1]:[2,65,0], corner=[1,64,0], stand=[ore[0],64,ore[2]]
  const state={pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    dimension:'overworld',held:{name:'stone_pickaxe'}}
  const digs=[], moves=[]
  const cleared=new Set()
  let iron=0
  const a=actions({async call(name,body){
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'raw_iron',count:iron}]}
    if (name==='find_blocks') return {blocks:[{name:'iron_ore',pos:ore}]}
    if (name==='get_block') {
      const pos=body.pos, key=pos.join()
      return {name:cleared.has(key)?'air':key===ore.join()?'iron_ore':
        key===corner.join() || key==='1,65,1' || !diagonal && key===stand.join() || pos[1]<64?'stone':'air',pos,
        harvest_tool_ok:true,diggable:true}
    }
    if (name==='get_entities') return {entities:body.types.includes('item') && cleared.has(ore.join()) && !iron
      ? [{id:9,item:'raw_ironx1',pos:[ore[0]+.5,ore[1]+.1,ore[2]+.5]}] : []}
    if (name==='dig') {digs.push(body.pos);cleared.add(body.pos.join());return {gained:{}}}
    if (name==='move_to') {
      if (!body.pos) throw Object.assign(Error('拐角实体不可直达'),{code:'path_not_found'})
      moves.push(body.pos)
      if (body.pos[0]===stand[0] && body.pos[2]===stand[2] && state.pos[0]<1)
        throw Object.assign(Error('拐角不可斜穿'),{code:'path_not_found'})
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      if (body.pos.join()===stand.join()) iron=1
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  const got=await a.gather('iron')
  assert.equal(got,true,JSON.stringify({digs,moves}))
  assert.ok(digs.some(pos=>pos.join()===corner.join()))
  assert.deepEqual(moves.at(-1),stand)
  assert.equal(a.count('raw_iron'),1)
})

test('低于脚位的邻近煤矿使用官方挖掘拾取，核对煤入包', async () => {
  const ore=[1,63,0]
  const state={pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    dimension:'overworld',held:{name:'stone_pickaxe'}}
  let coal=0
  const a=actions({async call(name,body){
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'coal',count:coal}]}
    if (name==='find_blocks') return {blocks:[{name:'coal_ore',pos:ore}]}
    if (name==='get_block') return {name:body.pos.join()===ore.join()?'coal_ore':
      body.pos[1]<63?'stone':'air',harvest_tool_ok:true,diggable:true}
    if (name==='get_entities') return {entities:[]}
    if (name==='dig') {
      assert.deepEqual(body.pos,ore)
      assert.equal(body.collect,true)
      coal++
      return {gained:{coal:1}}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('coal'),true)
  assert.equal(a.count('coal'),1)
})

for (const outcome of ['picked', 'unreachable', 'hurt']) {
  test(`煤掉落第一次站位无路时，限制重试并核对拾取结果：${outcome}`, async () => {
    const ore = [1,64,0], alternate = [2,64,0]
    const dropped = {id:685,item:'coalx1',pos:[1.9,64.25,.5]}
    const state = {pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
      dimension:'overworld',held:{name:'stone_pickaxe'}}
    let dug = false, count = 0
    const moves = []
    const a = actions({async call(name,body) {
      if (name==='status') return state
      if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'coal',count}]}
      if (name==='find_blocks') return {blocks:[{name:'coal_ore',pos:ore}]}
      if (name==='get_block') {
        const target = body.pos.join(',')===ore.join(',')
        return {name:!dug && target ? 'coal_ore' : body.pos[1]<64 ? 'stone' : 'air',
          harvest_tool_ok:true,diggable:true}
      }
      if (name==='get_entities') return {entities:body.types.includes('item') && dug && !count ? [dropped] : []}
      if (name==='dig') {
        assert.equal(dug,false)
        dug = true
        return {gained:{}}
      }
      if (name==='move_to') {
        moves.push(body)
        if (outcome==='hurt') return {interrupted_by:'hurt'}
        if (moves.length===1 || outcome==='unreachable')
          throw Object.assign(Error('No path to pickup stand'),{code:'path_not_found'})
        state.pos = [2.5,64,.5]
        count++
        return {pos:state.pos}
      }
      assert.fail(name)
    }},{},()=>{},()=>{})
    await a.refresh()
    if (outcome==='hurt') await assert.rejects(a.gather('coal'),{code:'movement_interrupted'})
    else assert.equal(await a.gather('coal'),outcome==='picked')
    const expected = outcome==='hurt' ? [ore] : [ore,alternate]
    assert.deepEqual(moves,expected.map(pos=>({pos,range:0.25,timeout:1600,stop_on:['hurt','death']})))
    assert.equal(a.count('coal'),outcome==='picked' ? 1 : 0)
  })
}

test('钻石直达和实体寻路失败后，沿保留火把的干通道走向掉落物', async () => {
  const stand=[1,64,0], drop=[2.1,64,.5]
  const state={pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    dimension:'overworld',held:{name:'diamond_pickaxe'}}
  const moves=[], digs=[]
  let picked=0
  const actor=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'diamond_pickaxe',count:1},{name:'diamond',count:picked}]}
    if (name==='get_entities') return {entities:!picked && body.types.includes('item') ?
      [{id:99,item:'diamondx1',pos:drop}] : []}
    if (name==='get_block') {
      const key=body.pos.join()
      const block=body.pos[1]<64 || key===stand.join() && !digs.length ? 'stone' :
        key==='1,65,0' ? 'torch' : 'air'
      return {name:block,pos:body.pos,diggable:true}
    }
    if (name==='dig') { digs.push(body.pos);return {} }
    if (name==='move_to') {
      moves.push(body.entity_id ?? body.pos)
      if (body.pos?.join()!==stand.join())
        throw Object.assign(Error('No direct path'),{code:'path_not_found'})
      state.pos=[1.5,64,.5]
      picked=1
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.recoverValuableDrops(),true)
  assert.deepEqual(moves.slice(0,2),[99,[2,64,0]])
  assert.deepEqual(moves.at(-1),stand)
  assert.deepEqual(digs,[stand])
})

test('就近挖钻后钻石落在有砖地基的低一格矿坑时，先挖开顶板再拾取', async () => {
  const ore=[1,63,0], overhead=[[1,64,0],[1,65,0]]
  const state={pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    dimension:'overworld',held:{name:'diamond_pickaxe'}}
  const dug=[]
  let picked=0
  const actor=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'diamond_pickaxe',count:1},{name:'diamond',count:picked}]}
    if (name==='find_blocks') return {blocks:[{name:'deepslate_diamond_ore',pos:ore}]}
    if (name==='get_entities') return {entities:dug.length && !picked && body.types.includes('item') ?
      [{id:99,item:'diamondx1',pos:[1.5,63,.5]}] : []}
    if (name==='get_block') {
      const key=body.pos.join()
      const block=!dug.length && key===ore.join() ? 'deepslate_diamond_ore' :
        body.pos[1]<63 || key==='0,63,0' ? 'tuff_bricks' :
        dug.length && overhead.some(pos=>pos.join()===key) && !dug.some(pos=>pos.join()===key) ? 'deepslate' : 'air'
      return {name:block,pos:body.pos,harvest_tool_ok:true,diggable:true}
    }
    if (name==='dig') { dug.push(body.pos);return {} }
    if (name==='move_to') {
      assert.deepEqual(body.pos,ore)
      assert.ok(overhead.every(pos=>dug.some(cell=>cell.join()===pos.join())))
      state.pos=[1.5,63,.5]
      picked=1
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.gatherNearby('diamond',{recoverDrops:true}),true)
  assert.equal(actor.count('diamond'),1)
})

test('煤掉到下方平台时先走核实的低一级台阶，再接近实际掉落物', async () => {
  const ore=[2,64,0], landing=[1,63,0], dst=[2,63,0]
  const state={pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    dimension:'overworld',held:{name:'stone_pickaxe'}}
  const moves=[]
  let dug=false, count=0
  const actor=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'coal',count}]}
    if (name==='find_blocks') return {blocks:[{name:'coal_ore',pos:ore}]}
    if (name==='get_entities') return {entities:body.types.includes('item') && dug && !count ?
      [{id:21,item:'coalx1',pos:[2.5,63,.5]}] : []}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const block=!dug && body.pos.join()===ore.join() ? 'coal_ore' :
        y<63 || x===0 && y===63 && z===0 ? 'stone' : 'air'
      return {name:block,harvest_tool_ok:true,diggable:true}
    }
    if (name==='dig') {
      assert.deepEqual(body.pos,ore)
      dug=true
      return {}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      if (moves.length===1) throw Object.assign(Error('No direct path to drop'),{code:'path_not_found'})
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      if (body.pos.join()===dst.join()) count++
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.gather('coal'),true)
  assert.deepEqual(moves,[dst,landing,dst])
  assert.equal(actor.count('coal'),1)
})

test('煤掉到低两格的矿坑时，沿相邻低一级台阶下去并核对入包', async () => {
  const ore = [2,63,0], landing = [1,63,0], destination = [2,62,0]
  const state = {pos:[.5,64,.5], health:20, food:20, ready:true, alive:true,
    on_ground:true, dimension:'overworld', held:{name:'stone_pickaxe'}}
  const moves = []
  let dug = false, count = 0
  const actor = actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'coal',count}]}
    if (name==='find_blocks') return {blocks:[{name:'coal_ore',pos:ore}]}
    if (name==='get_entities') return {entities:dug && !count && body.types.includes('item') ?
      [{id:21,item:'coalx1',pos:[2.5,62,.5]}] : []}
    if (name==='get_block') {
      const [x,y,z] = body.pos
      const block = !dug && body.pos.join()===ore.join() ? 'coal_ore' :
        y<62 || z===0 && (x===0 && y===63 || x===1 && y===62) ? 'stone' : 'air'
      return {name:block,harvest_tool_ok:true,diggable:true}
    }
    if (name==='dig') {
      assert.deepEqual(body.pos,ore)
      dug = true
      return {}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      assert.deepEqual(body.pos,moves.length===1 ? landing : destination)
      state.pos = [body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      if (moves.length===2) count++
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.gather('coal'),true)
  assert.deepEqual(moves,[landing,destination])
  assert.equal(actor.count('coal'),1)
})

function officialOreScenario({ore='coal_ore', pick='stone_pickaxe', targets, hazard, denied}) {
  const state={pos:[.5,64,.5],health:20,ready:true,alive:true,on_ground:true,dimension:'overworld',
    held:{name:pick}}
  const dug=[], moves=[], reads=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:pick,count:1},{name:'coal',count:dug.length}]}
    if (name==='find_blocks') return {blocks:targets.filter(pos=>
      Math.hypot(pos[0]+.5-state.pos[0],pos[1]-state.pos[1],pos[2]+.5-state.pos[2])<=body.radius)
      .map(pos=>({name:ore,pos}))}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') {
      const pos=body.pos
      const target=targets.some(point=>point.join()===pos.join())
      const block=target ? ore : hazard?.join()===pos.join() ? 'water' : pos[1]<64 ? 'stone' : 'air'
      const reach=Math.hypot(pos[0]+.5-state.pos[0],pos[1]+.5-state.pos[1]-1.65,pos[2]+.5-state.pos[2])<=5.1
      if (target) reads.push(reach && !denied)
      return {name:block,pos,diggable:block!=='air',harvest_tool_ok:reach && !denied}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      return {pos:state.pos}
    }
    if (name==='dig') {dug.push(body.pos);return {dug:ore}}
    assert.fail(name)
  }},{},()=>{},()=>{},undefined)
  return {a,dug,moves,reads}
}

test('官方远煤起初够不到时逐步接近，进入挖掘距离后实收煤', async () => {
  const target=[8,64,0]
  const {a,dug,moves,reads}=officialOreScenario({targets:[target]})
  for (let i=0;i<8 && !dug.length;i++) {
    await a.refresh()
    await a.gather('coal')
  }
  assert.ok(reads.includes(false))
  assert.equal(reads.at(-1),true)
  assert.ok(moves.length>0 && moves.every((p,i)=>p.join()===[i+1,64,0].join()))
  assert.deepEqual(dug,[target])
  assert.equal(a.count('coal'),1)
})

test('官方矿点尊重近处拒采、工具等级和临水风险', async () => {
  const near=[2,64,0], safe=[0,64,3]
  for (const options of [{denied:true},{ore:'diamond_ore',pick:'stone_pickaxe'}]) {
    const {a,dug,moves}=officialOreScenario({targets:[near],...options})
    await a.refresh()
    assert.equal(await a.gather(options.ore ? 'diamond' : 'coal',{nearby:true}),false)
    assert.deepEqual(dug,[])
    assert.deepEqual(moves,[])
  }
  const {a,dug}=officialOreScenario({targets:[near,safe],hazard:[3,64,0]})
  await a.refresh()
  assert.equal(await a.gather('coal',{nearby:true}),true)
  assert.deepEqual(dug,[safe])
})

test('下方矿点没有安全下坡时，从同一高度接近，换矿后避免原地折返', async () => {
  let ore = [5,63,0]
  const state = {pos:[0.5,64,0.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    dimension:'overworld',gamemode:'survival',held:{name:'stone_pickaxe'}}
  const moves = []
  const a = actions({async call(name, body) {
    if (name === 'status') return state
    if (name === 'inventory') return {items:[{name:'stone_pickaxe',count:1}]}
    if (name === 'find_blocks') return {blocks:[{pos:ore,name:'coal_ore'}]}
    if (name === 'get_entities') return {entities:[]}
    if (name === 'get_block') {
      const block = body.pos.join(',') === ore.join(',') ? 'coal_ore' : body.pos[1] === 63 ? 'stone' : 'air'
      return {name:block,diggable:block !== 'air',harvest_tool_ok:true}
    }
    if (name === 'move_to') {
      moves.push(body.pos)
      state.pos = [body.pos[0]+0.5,body.pos[1],body.pos[2]+0.5]
      return {}
    }
    assert.fail(name)
  }}, {}, () => {}, () => {})
  await a.refresh()
  await a.gather('coal')
  assert.deepEqual(moves, [[1,64,0]])
  ore = [-5,63,0]
  await a.refresh()
  await a.gather('coal')
  assert.deepEqual(moves, [[1,64,0],[3,64,0]])
})

for (const [floor, below, confirmed] of [['water','air',true],['air','water',true],
  ['lava','air',false],['water','air',false]]) {
  test(`矿道 ${floor}/${below} 仅在垫块获服务器确认后通过 ${confirmed}`, async () => {
    const ore = [5,64,0]
    const state = {pos:[0.5,64,0.5],health:20,food:20,ready:true,alive:true,on_ground:true,
      dimension:'overworld',gamemode:'survival',held:{name:'stone_pickaxe'}}
    const world = new Map([['0,63,0','stone'],['1,63,0',floor],['1,62,0',below],['5,64,0','coal_ore']])
    const moves = [], placements = []
    const a = actions({async call(name, body) {
      if (name === 'status') return state
      if (name === 'inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'cobblestone',count:2}]}
      if (name === 'find_blocks') return {blocks:[{pos:ore,name:'coal_ore'}]}
      if (name === 'get_entities') return {entities:[]}
      if (name === 'get_block') return {name:world.get(body.pos.join(',')) || 'air'}
      if (name === 'place') {
        placements.push(body)
        if (confirmed) world.set(body.pos.join(','), body.item)
        return {placed:body.item}
      }
      if (name === 'move_to') {
        moves.push(body.pos)
        state.pos = [1.5,64,0.5]
        return {}
      }
      assert.fail(name)
    }}, {}, () => {}, () => {})
    await a.refresh()
    await a.gather('coal')
    assert.deepEqual(placements, floor === 'lava' ? [] : [{item:'cobblestone',pos:[1,63,0]}])
    assert.deepEqual(moves, confirmed ? [[1,64,0]] : [])
  })
}

test('同批矿点视线共用方块读取，下一轮重新读取', async () => {
  const state = {pos:[0.5,64,0.5],health:20,food:20,ready:true,alive:true,
    dimension:'overworld',gamemode:'survival',held:{name:'stone_pickaxe'}}
  const reads = new Map()
  const a = actions({async call(name, body) {
    if (name === 'status') return state
    if (name === 'inventory') return {items:[{name:'stone_pickaxe',count:1}]}
    if (name === 'find_blocks') return {blocks:[[2,64,0],[3,64,0]].map(pos=>({pos,name:'iron_ore'}))}
    if (name === 'get_entities') return {entities:[]}
    if (name === 'get_block') {
      const key = body.pos.join(',')
      reads.set(key, (reads.get(key) || 0) + 1)
      return {name:'stone'}
    }
    assert.fail(name)
  }}, {}, () => {}, () => {})
  await a.refresh()
  assert.equal(await a.gatherNearby('iron'),false)
  assert.ok(reads.size > 1)
  assert.ok([...reads.values()].every(count => count === 1))
  assert.equal(await a.gatherNearby('iron'),false)
  assert.ok([...reads.values()].every(count => count === 2))
})

test('采铁先处理近处安全矿点，距离较远的矿点排在后面', async () => {
  const wet = [1,64,0]
  const dry = [0,64,2]
  const remote = [9,64,0]
  const blocks = new Map([[wet.join(','),'iron_ore'],[dry.join(','),'iron_ore'],['2,64,0','water']])
  const state = {
    pos:[0.5,64,0.5], health:20, food:20, ready:true, alive:true,
    dimension:'overworld', gamemode:'survival', held:{name:'stone_pickaxe'},
  }
  const digs = []
  let rawIron = 0
  const api = {
    async call(name, body) {
      if (name === 'status') return state
      if (name === 'inventory') return {items:[
        {name:'stone_pickaxe',count:1},{name:'raw_iron',count:rawIron},
      ]}
      if (name === 'find_blocks') return {blocks:[wet,dry,remote].filter(pos=>Math.hypot(...pos.map((v,i)=>v-state.pos[i]))<=body.radius).map(pos=>({name:'iron_ore',pos}))}
      if (name === 'get_block') return {name:blocks.get(body.pos.join(',')) || 'air',harvest_tool_ok:true}
      if (name === 'get_entities') return {entities:[]}
      if (name === 'dig') {
        digs.push(body.pos)
        rawIron++
        return {gained:{raw_iron:1}}
      }
      assert.fail(name)
    },
  }
  const a = actions(api, {}, () => {}, () => {}, () => assert.fail('近矿无需比较远点'))
  await a.refresh()
  assert.equal(await a.gatherNearby('iron'), true)
  assert.deepEqual(digs, [dry])
})

test('主任务就近挖铁后会补捡安全位置上的粗铁', async () => {
  const ore = [1,64,0]
  const item = {id:7,name:'item',item:'raw_ironx1',pos:[1.5,64,0.5]}
  const state = {
    pos:[0.5,64,0.5],health:20,food:20,ready:true,alive:true,dimension:'overworld',
    gamemode:'survival',held:{name:'stone_pickaxe'},
  }
  let dug = false
  let collected = false
  const api = {
    async call(name, body) {
      if (name === 'status') return state
      if (name === 'inventory') return {items:[
        {name:'stone_pickaxe',count:1}, {name:'raw_iron',count:Number(collected)},
      ]}
      if (name === 'find_blocks') return {blocks:[{name:'iron_ore',pos:ore}]}
      if (name === 'get_block') {
        const oreHere = !dug && ore.join(',') === body.pos.join(',')
        return {name:oreHere ? 'iron_ore' : body.pos[1]<64 ? 'stone' : 'air', harvest_tool_ok:true}
      }
      if (name === 'get_entities') return {entities:body.types.includes('item') && dug && !collected ? [item] : []}
      if (name === 'dig') {
        assert.equal(body.collect,false)
        dug = true
        return {gained:{}}
      }
      if (name === 'move_to') {
        assert.deepEqual(body.pos,ore)
        assert.equal(body.timeout,1600)
        collected = true
        state.pos = item.pos
        return {pos:state.pos}
      }
      assert.fail(name)
    },
  }
  const a = actions(api,{},() => {},() => {})
  await a.refresh()
  assert.equal(await a.gather('iron'),true)
  assert.equal(a.count('raw_iron'),1)
})

test('粗铁落在采掘拐角，直达超时后打通相邻格再捡回', async () => {
  const ore=[2,66,1], corner=[1,64,0], drop=[2,64,1]
  const item={id:7,item:'raw_ironx1',pos:[2.5,64,1.5]}
  const state={pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    dimension:'overworld',held:{name:'iron_pickaxe'}}
  const blocks=new Map([[ore.join(','),'iron_ore'],[corner.join(','),'stone']])
  const trace=[]
  let collected=false
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'iron_pickaxe',count:1},{name:'raw_iron',count:Number(collected)}]}
    if (name==='find_blocks') return {blocks:[{name:'iron_ore',pos:ore}]}
    if (name==='get_block') return {name:blocks.get(body.pos.join(',')) ?? (body.pos[1]<64?'stone':'air'),
      harvest_tool_ok:true,diggable:true}
    if (name==='get_entities') return {entities:body.types.includes('item') && !blocks.has(ore.join(',')) &&
      !collected ? [item] : []}
    trace.push([name,body.pos])
    if (name==='dig') {blocks.delete(body.pos.join(','));return {}}
    if (name==='move_to') {
      const destination=body.pos.join(',')
      if (destination===drop.join(',') && state.pos[0]===.5)
        throw Object.assign(Error('拐角挡住'),{code:'timeout'})
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      collected=destination===drop.join(',')
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('iron'),true)
  assert.deepEqual(trace,[['dig',ore],['move_to',drop],['dig',corner],['move_to',corner],['move_to',drop]])
})

test('快速补煤绕过掉落会困在低处的矿，把够得着的同层煤挖进背包', async () => {
  const lower=[1,63,0], covered=[1,64,0], open=[0,64,3]
  const blocks=new Map([[lower.join(','),'coal_ore'],[covered.join(','),'stone'],[open.join(','),'coal_ore']])
  const state={pos:[0.5,64,0.5],health:20,ready:true,alive:true,dimension:'overworld',held:{name:'stone_pickaxe'}}
  let coal=0
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'stone_pickaxe',count:1},{name:'coal',count:coal}]}
    if (name==='find_blocks') return {blocks:[lower,open].map(pos=>({name:'coal_ore',pos}))}
    if (name==='get_block') return {name:blocks.get(body.pos.join(',')) || (body.pos[1]<64 ? 'stone' : 'air')}
    if (name==='get_entities') return {entities:[]}
    if (name==='dig') { assert.deepEqual(body.pos,open);coal++;return {gained:{coal:1}} }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gatherNearby('coal',{quickPickup:true}),true)
  assert.equal(a.count('coal'),1)
})

test('已返程到基地时兼容旧足迹，仍可去旁边清理旧工具并返回', async () => {
  const items = [
    {name:'wooden_pickaxe',count:1},
    {name:'stone_pickaxe',count:1},
    {name:'wooden_sword',count:1,custom_name:'纪念品'},
    {name:'stone_sword',count:1},
  ]
  const state = {
    pos:[0.5,64,0.5], health:20, ready:true, alive:true, on_ground:true, dimension:'overworld',
    held:{name:'stone_pickaxe'},
  }
  const calls = []
  const api = {
    async call(name, body) {
      if (name === 'status') return state
      if (name === 'inventory') return {items,empty_slots:36-items.length}
      if (name === 'get_block') return {name:body.pos[1] < 64 ? 'stone' : 'air'}
      calls.push([name,body])
      if (name === 'look') return {}
      if (name === 'drop') {
        assert.equal(body.item, 'wooden_pickaxe')
        items.splice(0,1)
        return {}
      }
      if (name === 'move_to') {
        state.pos = [body.pos[0]+0.5,body.pos[1],body.pos[2]+0.5]
        return {pos:state.pos}
      }
      assert.fail(name)
    },
  }
  const a = actions(api, {unlocked:true,returnTrail:{points:[[0,60,0]],cursor:1}}, () => {}, () => {})
  await a.refresh()
  assert.equal(await a.clearBackpack(), true)
  assert.deepEqual(calls.map(call => call[0]), ['move_to','look','drop','move_to'])
  assert.deepEqual(calls[0][1].pos, [4,64,0])
  assert.equal(calls[1][1].pos[0], 6.5)
  assert.deepEqual(state.pos, [0.5,64,0.5])
  assert.equal(a.count('wooden_sword'), 1)
})

test('满包沿矿道回地表时把多余圆石留在返程方向的另一侧', async () => {
  const state={pos:[0.5,64,0.5],health:20,ready:true,alive:true,on_ground:true,dimension:'overworld'}
  let items=Array.from({length:6},()=>({name:'cobblestone',count:64}))
  const moves=[]
  const route={points:[[4,64,0],[3,64,0],[2,64,0],[1,64,0],[0,64,0]],cursor:3}
  const a=actions({async call(name,body){
    if (name==='status') return state
    if (name==='inventory') return {items,empty_slots:6-items.length}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:z===0 && Math.abs(x)<=4 && (y===64 || y===65) ? 'air' : 'stone'}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=body.pos.map((part,i)=>i===1?part:part+.5)
      return {pos:state.pos}
    }
    if (name==='look') return {}
    if (name==='drop') {
      assert.deepEqual(body,{item:'cobblestone',count:192})
      items=items.slice(3)
      return {}
    }
    assert.fail(name)
  }},{woodReturn:{returnTrail:route}},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.clearBackpack(),true)
  assert.deepEqual(moves,[[-4,64,0],[0,64,0]])
  assert.equal(a.inventory.empty_slots,3)
})

test('满包丢弃途中被危险打断时，在同一段地形暂缓清包', async () => {
  const state={pos:[.5,64,.5],health:20,ready:true,alive:true,on_ground:true,dimension:'overworld'}
  const items=Array.from({length:6},()=>({name:'cobblestone',count:64}))
  let moves=0
  const a=actions({async call(name,body){
    if (name==='status') return state
    if (name==='inventory') return {items,empty_slots:0}
    if (name==='get_block') return {name:[64,65].includes(body.pos[1])?'air':'stone'}
    if (name==='move_to') {
      moves++
      assert.equal(body.timeout,1100)
      return {interrupted_by:'stop'}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.clearBackpack(),{code:'movement_interrupted'})
  state.pos=[2.5,64,.5]
  await a.refresh()
  assert.equal(await a.clearBackpack(),false)
  assert.equal(moves,1)
})

test('满包困在拐弯矿道时沿干路腾出背包格子', async () => {
  const corridor = new Set(['0,0','1,0','2,0','2,1','2,2','3,2'])
  const state = {pos:[0.5,64,0.5],health:20,ready:true,alive:true,on_ground:true,dimension:'overworld'}
  let stacks = [64,64,64,64].map(count=>({name:'cobbled_deepslate',count}))
  const moves = []
  const a = actions({async call(name, body) {
    if (name === 'status') return state
    if (name === 'inventory') return {items:stacks,empty_slots:4-stacks.length}
    if (name === 'get_block') {
      const [x,y,z] = body.pos
      return {name:y>=64 && y<=65 && corridor.has([x,z].join(',')) ? 'air' : 'deepslate'}
    }
    if (name === 'move_to') {
      moves.push(body.pos)
      state.pos = [body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      return {pos:state.pos}
    }
    if (name === 'look') return {}
    if (name === 'drop') {
      assert.deepEqual(body,{item:'cobbled_deepslate',count:128})
      stacks=stacks.slice(2)
      return {}
    }
    assert.fail(name)
  }}, {}, () => {}, () => {})
  await a.refresh()
  assert.equal(await a.clearBackpack(),true)
  assert.deepEqual(moves,[[3,64,2],[0,64,0]])
  assert.equal(a.inventory.empty_slots,2)
})

for (const extend of [false,true]) test(extend
  ? '矿道短出口旁有安全岩壁时，先延长丢弃点以免折回拾取'
  : '满包且矿道只有一个短台阶出口，走开丢弃后核实背包空位', async () => {
  const origin=[-32,-8,100], exit=[-31,-6,101]
  const stands=[origin,[-31,-7,100],exit]
  const extension=[[-31,-6,102],[-31,-6,103]]
  const open=new Set(stands.flatMap(([x,y,z])=>[[x,y,z],[x,y+1,z]]).map(p=>p.join(',')))
  const state={pos:[-31.6238,-8,100.5058],health:20,ready:true,alive:true,on_ground:true,dimension:'overworld',
    held:extend ? {name:'diamond_pickaxe'} : undefined}
  let stacks=Array.from({length:4},()=>({name:'cobblestone',count:64}))
  const moves=[], cuts=[]
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:extend?[...stacks,{name:'diamond_pickaxe',count:1}]:stacks,empty_slots:4-stacks.length}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') return {pos:body.pos,name:open.has(body.pos.join(','))?'air':'deepslate',diggable:true}
    if (name==='dig') {cuts.push(body.pos);open.add(body.pos.join(','));return {}}
    if (name==='move_to') {
      assert.ok([...stands,...extension].some(pos=>pos.join(',')===body.pos.join(',')))
      moves.push(body.pos)
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      return {pos:state.pos}
    }
    if (name==='look') return {}
    if (name==='drop') {stacks=stacks.slice(2);return {}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.clearBackpack(),true)
  assert.deepEqual(moves,extend?[exit,extension[1],origin]:[exit,origin])
  assert.deepEqual(cuts,extend?extension.flatMap(([x,y,z])=>[[x,y,z],[x,y+1,z]]):[])
  assert.equal(a.inventory.empty_slots,2)
})

test('满包且直线丢弃点无路时，改走拐弯矿道腾空', async () => {
  const corridor=new Set(['0,0','-1,0','-2,0','-3,0','-4,0','1,0','2,0','2,1','2,2','3,2'])
  const state={pos:[.5,64,.5],health:20,ready:true,alive:true,on_ground:true,dimension:'overworld'}
  let stacks=Array.from({length:4},()=>({name:'cobbled_deepslate',count:64}))
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:stacks,empty_slots:4-stacks.length}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y>=64 && y<=65 && corridor.has([x,z].join(','))?'air':'deepslate'}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      if (body.pos[0]<0) throw Object.assign(Error('No route'),{code:'path_not_found'})
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      return {pos:state.pos}
    }
    if (name==='look') return {}
    if (name==='drop') {stacks=stacks.slice(2);return {}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.clearBackpack(),true)
  assert.deepEqual(moves[0],[-4,64,0])
  assert.deepEqual(moves.slice(-2),[[3,64,2],[0,64,0]])
  assert.equal(a.inventory.empty_slots,2)
})

test('满血遭幻翼与地面怪夹击时先绕开苦力怕，再挖入地下封口', async () => {
  const phantom={name:'phantom',id:5,pos:[.5,72,.5],dist:8}
  const zombie={name:'zombie',id:6,pos:[3.5,64,.5],dist:3}
  const creeper={name:'creeper',id:7,pos:[2.5,64,.5],dist:2}
  let foes=[zombie,creeper]
  const state = {pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    time_of_day:14500,dimension:'overworld',nearest_hostile:zombie}
  const actionsTaken=[], dug=new Set(), sealed=new Set()
  const a=actions({async call(name,body){
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'dirt',count:5},{name:'diamond_shovel',count:1}]}
    if (name==='get_entities') return {entities:body.types.includes('phantom') ? [phantom] : foes}
    if (name==='get_block') return {name:sealed.has(body.pos.join(','))?'dirt':
      dug.has(body.pos.join(',')) || body.pos[1]>=64 ? 'air' : 'dirt',diggable:true}
    if (name==='control') {
      assert.equal(body.sprint,true)
      actionsTaken.push('sprint')
      state.pos=[-6.5,64,.5]
      foes=[]
      return {pos:state.pos}
    }
    if (name==='equip') return {}
    if (name==='dig') {
      assert.ok(body.pos[1]<64)
      dug.add(body.pos.join(','))
      actionsTaken.push('dig')
      return {}
    }
    if (name==='move_to') {
      assert.equal(body.pos[1],61)
      state.pos=[body.pos[0]+.5,61,body.pos[2]+.5]
      return {pos:state.pos}
    }
    if (name==='place') {
      assert.equal(body.pos[1],63)
      sealed.add(body.pos.join(','))
      actionsTaken.push('seal')
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(await a.safety(),true)
  assert.deepEqual(actionsTaken,['sprint','dig','dig','dig','seal'])
})

for (const health of [10,20]) test(`矿洞遭骷髅和僵尸夹击时，避开落差从有支撑的侧面举盾移动（${health}血）`,async()=>{
  const s={pos:[.5,-30,.5],health,food:19,ready:true,alive:true,on_ground:true,dimension:'overworld',
    gamemode:'survival',offhand:{name:'shield',count:1},time_of_day:18000}
  const mobs=[
    {id:1,name:'zombie',type:'hostile',pos:[.5,-30,4.5],dist:4},
    {id:2,name:'skeleton',type:'hostile',pos:[.5,-30,8.5],dist:8},
  ]
  s.nearest_hostile=mobs[0]
  const movement=[]
  const a=actions({async call(name,body){
    if (name==='status') return s
    if (name==='inventory') return {items:[{name:'iron_sword',count:1}],offhand:s.offhand}
    if (name==='get_entities') return {entities:mobs.filter(mob=>body.types.includes('hostile') || body.types.includes(mob.name))}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const floor=y===-31 && x>=0 && (z===0 || x===0 && z>0)
      return {name:floor?'deepslate':'air',pos:body.pos}
    }
    if (name==='look') return {}
    if (name==='posture') {
      assert.equal(body.shield,true)
      s.blocking=true
      return {blocking:true}
    }
    if (name==='control') {
      assert.ok(body.left || body.right)
      assert.equal(s.blocking,true)
      movement.push(body)
      s.pos=[1.5,-30,.5]
      return {pos:s.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(movement.length,1)
  assert.deepEqual(s.pos,[1.5,-30,.5])
})

test('低血无食物且骷髅被墙挡住时只向背离射手的矿道开挖', async () => {
  const shooter={id:17,name:'skeleton',type:'hostile',pos:[3.8,-39,.5],dist:3.3}
  const status={pos:[.5,-39,.5],health:.04,food:17,ready:true,alive:true,on_ground:true,
    dimension:'overworld',nearest_hostile:shooter,time_of_day:4000}
  const open=new Set(['0,-39,0','0,-38,0'])
  const capped=new Set()
  const actionsTaken=[]
  const a=actions({async call(endpoint,body) {
    if (endpoint==='status') return status
    if (endpoint==='inventory') return {items:[{name:'diamond_pickaxe',count:1},{name:'cobbled_deepslate',count:2}]}
    if (endpoint==='get_entities') return {entities:[shooter]}
    if (endpoint==='get_block') return {name:capped.has(body.pos.join(','))?'cobbled_deepslate':
      open.has(body.pos.join(','))?'air':'deepslate',diggable:true}
    if (endpoint==='dig') {
      assert.equal(body.pos[0],-1)
      assert.deepEqual(body.stop_on,['hurt','death'])
      open.add(body.pos.join(','))
      actionsTaken.push(endpoint)
      return {}
    }
    if (endpoint==='move_to') {
      status.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      actionsTaken.push(endpoint)
      return {}
    }
    if (endpoint==='place') {
      assert.equal(body.pos[0],0)
      capped.add(body.pos.join(','))
      actionsTaken.push(endpoint)
      return {}
    }
    assert.fail(endpoint)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(actionsTaken,['dig','dig','move_to','place','place'])
  assert.deepEqual(status.pos,[-.5,-39,.5])
})

test('幻翼撤离时被苦力怕逼在孤立脚位，找不到安全出口才转向举盾', async () => {
  const phantom={name:'phantom',id:5,pos:[0,73,0],dist:9}
  const creeper={name:'creeper',id:6,pos:[2.5,64,.5],dist:2}
  const shield={name:'shield'}
  const state={pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,on_ground:true,
    time_of_day:14500,dimension:'overworld',offhand:shield,nearest_hostile:creeper}
  const actionsTaken=[]
  const a=actions({async call(name,body){
    if (name==='status') return state
    if (name==='inventory') return {items:[{name:'cobblestone',count:12}],offhand:shield}
    if (name==='get_entities') return {entities:body.types.includes('phantom') ? [phantom] : [creeper]}
    if (name==='get_block') return {name:body.pos.join(',')==='0,63,0' ? 'stone' : 'air'}
    if (name==='look') {actionsTaken.push(name);assert.deepEqual(body.pos,[2.5,65.1,.5]);return {}}
    if (name==='posture') {actionsTaken.push(name);return {blocking:body.shield===true}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
  assert.deepEqual(actionsTaken,['look','posture'])
})

test('池边低一格且背包已满时，上岸丢多余泥土并验证实际空位', async () => {
  const state={pos:[0.5,63,0.5],health:20,ready:true,alive:true,on_ground:true,dimension:'overworld'}
  const items=[{name:'dirt',count:64},{name:'dirt',count:64},{name:'diamond_pickaxe',count:1}]
  const drops=[]
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items,empty_slots:3-items.length}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:(x===0 && z===3 && y>=64 || x===0 && z===0 && y>=63) ? 'air' : 'stone'}
    }
    if (name==='move_to') {state.pos=body.pos.map((part,i)=>i===1?part:part+.5);return {}}
    if (name==='look') return {}
    if (name==='drop') {drops.push(body);items.shift();return {}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.clearBackpack(),true)
  assert.deepEqual(drops,[{item:'dirt',count:64}])
  assert.equal(a.inventory.empty_slots,1)
  assert.deepEqual(state.pos,[0.5,63,0.5])
})

for (const runout of ['stone','lava']) test(`残血同时被僵尸逼近和骷髅直射时，面朝骷髅举盾后退（后方第二格 ${runout}）`, async () => {
  const shooter={id:7,name:'skeleton',pos:[.5,64,6.5],dist:6}
  const zombie={id:8,name:'zombie',pos:[3,64,.5],dist:2.5}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:9,food:18,nearest_hostile:zombie,offhand:{name:'shield'}}
  const calls=[]
  const a=actions({async call(name,body){
    if(name==='status') return {...state}
    if(name==='inventory') return {items:[{name:'iron_sword',count:1}],armor:{},offhand:state.offhand}
    if(name==='get_entities') return {entities:[zombie,shooter]}
    if(name==='get_block') return {name:body.pos[1]>=64?'air':body.pos[2]===-2?runout:'stone',pos:body.pos}
    calls.push([name,body])
    if(name==='look') return {}
    if(name==='posture') return {blocking:body.shield}
    if(name==='control') return {pos:[.5,64,-.1]}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(calls.map(([name])=>name),['look','posture','control'])
  assert.equal(calls[1][1].shield,true)
  assert.equal(calls[2][1].back,true)
  assert.equal(calls[2][1].ms,runout==='lava'?190:480)
  assert.ok(Math.abs(Math.abs(calls[2][1].yaw)-Math.PI)<.01)
  assert.equal(calls[2][1].hit,undefined)
})

test('举盾撤离时同一回合保持朝向，不为后退重新放下盾牌', async () => {
  const operations=[]
  const defense=createDefense(async (name,body)=>{
    operations.push([name,body])
    if (name==='status') return {ready:true,alive:true,blocking:false,offhand:{name:'shield'}}
    if (name==='posture') return {blocking:true}
    if (name==='control') return {pos:[0,64,1]}
    assert.equal(name,'look')
  })
  const step={back:true,yaw:0,pitch:0,ms:480,stop_on:['hurt','death']}
  assert.deepEqual(await defense.holdFacing([0,65,-8],step),{pos:[0,64,1]})
  assert.deepEqual(operations,[
    ['status',undefined],
    ['look',{yaw:0,pitch:0}],
    ['posture',{shield:true,jump:false,sneak:false}],
    ['control',step],
  ])
})

test('挡箭后的反击时窗跨过生存轮询，下一支来箭仍优先格挡', async t => {
  let time = 10000
  t.mock.method(Date, 'now', () => time)
  const shooter = {id:3,name:'skeleton',dist:5,pos:[0.5,64,5.5]}
  let entities = [shooter]
  const status = {ready:true,alive:true,gamemode:'survival',pos:[0.5,64,0.5],yaw:0,offhand:{name:'shield',durability_used:0}}
  const defense = createDefense(async (action,body) => {
    if (action === 'status') return status
    if (action === 'get_entities') return {entities}
    if (action === 'get_block') return {name:'air'}
    if (action === 'posture') status.blocking = body.shield
  })
  await defense.tick()
  assert.equal(status.blocking,true)
  status.offhand.durability_used = 5
  time += 100
  await defense.tick()
  assert.equal(status.blocking,false)
  time += 1000
  await defense.tick()
  assert.equal(defense.counterReady(),true)
  assert.equal(defense.guarding(),false)
  entities = [shooter,{id:4,name:'arrow',pos:[0.5,65.5,4]}]
  await defense.tick()
  assert.equal(status.blocking,true)
  assert.equal(defense.guarding(),true)
})

test('矿洞夹击撤离中，盾牌挡箭后保持朝向和格挡',async t=>{
  let time=10000
  t.mock.method(Date,'now',()=>time)
  const shooter={id:3,name:'skeleton',dist:5,pos:[.5,38,5.5]}
  const s={ready:true,alive:true,gamemode:'survival',pos:[.5,38,.5],yaw:0,
    offhand:{name:'shield',durability_used:0}}
  const postures=[]
  const defense=createDefense(async (name,body)=>{
    if (name==='status') return s
    if (name==='get_entities') return {entities:[shooter]}
    if (name==='get_block') return {name:'air'}
    if (name==='posture') {
      postures.push(body.shield)
      s.blocking=body.shield
    }
  },undefined,{retreating:()=>true,keepShield:()=>true})
  await defense.tick()
  s.offhand.durability_used=5
  time+=300
  await defense.tick()
  assert.deepEqual(postures,[true])
  assert.equal(s.blocking,true)
  assert.equal(defense.counterReady(),false)
})

test('盾牌朝飞来的三叉戟转向，静止三叉戟不会触发格挡', async () => {
  const drowned={id:3,name:'drowned',dist:18,pos:[.5,64,18.5]}
  const trident={id:4,name:'trident',pos:[.5,64,2.5]}
  const status={ready:true,alive:true,gamemode:'survival',pos:[.5,64,.5],yaw:0,offhand:{name:'shield'}}
  let rows=[drowned,trident]
  const commands=[]
  const defense=createDefense(async (action,body)=>{
    if (action==='status') return status
    if (action==='get_entities') {
      assert.ok(body.types.includes('trident') && body.types.includes('drowned'))
      return {entities:rows}
    }
    if (action==='get_block') return {name:'air'}
    commands.push([action,body])
    if (action==='posture') status.blocking=body.shield
  })
  await defense.tick()
  await defense.tick()
  assert.deepEqual(commands,[])
  rows=[drowned,{id:5,name:'trident',pos:[.5,65.4,10]}]
  await defense.tick()
  assert.deepEqual(commands,[])
  rows=[drowned,{id:5,name:'trident',pos:[.5,65.3,8]}]
  await defense.tick()
  assert.equal(status.blocking,true)
  assert.deepEqual(commands[0],['look',{x:.5,y:65.3,z:8}])
})

test('隔墙来箭不打断进食，多方向保留可达投射物，共享十格掩体查询', async () => {
  const pos=[.5,64,.5], wall=new Map([['0,63,0','stone'],['0,66,0','dirt']])
  for (const y of [64,65]) for (const [x,z] of [[1,0],[-1,0],[0,1],[0,-1]]) wall.set([x,y,z].join(','),'dirt')
  const east=[12,65.2,.5],north=[.5,65.2,-21], overhead=[.5,78,.5]
  const run=async (grid,arrows,expected)=>{
    const s={ready:true,alive:true,gamemode:'survival',pos,busy:'use_item',yaw:0,offhand:{name:'shield'}}
    const calls=[],reads=[]
    const entities=arrows.flatMap((p,i)=>[
      {id:i*2,name:'skeleton',pos:[p[0],p[1]-1.3,p[2]],dist:Math.hypot(p[0]-.5,p[2]-.5,p[1]-65.3)},
      {id:i*2+1,name:i%2?'spectral_arrow':'arrow',pos:p}])
    const defense=createDefense(async (name,body)=>{
      if (name==='status') return s
      if (name==='get_entities') return {entities}
      if (name==='get_block') {reads.push(body.pos.join(','));return {name:grid.get(body.pos.join(','))||'air',properties:{type:'bottom'}}}
      if (name==='look') calls.push([body.x,body.y,body.z])
      if (name==='posture') calls.push(body.shield)
    })
    await defense.tick()
    assert.deepEqual(calls,expected?[expected,true]:[])
    assert.equal(reads.length,10)
    assert.equal(new Set(reads).size,10)
  }
  await run(wall,[north],null)
  await run(wall,[overhead],null)
  await run(wall,[[.5,65,.6]],[.5,65,.6])
  const openEast=new Map(wall);openEast.delete('1,65,0');openEast.delete('1,64,0')
  await run(openEast,[...Array(12).fill(north),east],east)
  await run(new Map(),[north],north)
  const openTop=new Map(wall);openTop.delete('0,66,0')
  await run(openTop,[overhead],overhead)
  const slab=new Map(wall);slab.set('1,65,0','stone_slab')
  for (const x of [7.4,7.6]) await run(slab,[[x,65.6,.5]],[x,65.6,.5])
  // A high diagonal can enter through the open top even with two full side blocks.
  await run(openTop,[[8,83,8]],[8,83,8])
})

test('初次看见近处溺尸先举盾，未投掷时结束预防性格挡', async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const status={ready:true,alive:true,gamemode:'survival',pos:[.5,64,.5],yaw:0,offhand:{name:'shield'}}
  const drowned={id:3,name:'drowned',dist:14,pos:[.5,64,14.5]}
  const defense=createDefense(async (name,body)=>{
    if (name==='status') return status
    if (name==='get_entities') return {entities:[drowned]}
    if (name==='get_block') return {name:'air'}
    if (name==='posture') status.blocking=body.shield
  })
  await defense.tick()
  assert.equal(status.blocking,true)
  now+=3400
  await defense.tick()
  assert.equal(status.blocking,false)
})

test('撤退会在跨出初始警戒距离后继续，脱战确认前不恢复挖矿', async t => {
  let time = 10000
  t.mock.method(Date, 'now', () => time)
  const state = {
    ready:true, alive:true, on_ground:true, dimension:'overworld', gamemode:'survival',
    pos:[0.5,64,0.5], health:18, food:18, nearest_hostile:{id:5,name:'creeper',dist:3},
  }
  let foes = [{id:5,name:'creeper',dist:3,pos:[0.5,64,3.5]}]
  const movement = []
  const api = {
    async call(name, body) {
      if (name === 'status') return {...state}
      if (name === 'inventory') return {items:[]}
      if (name === 'get_entities') return {entities:foes}
      if (name === 'get_block') return {name:body.pos[1] < 64 ? 'stone' : 'air'}
      if (name === 'control') {
        assert.equal(body.sprint,true)
        movement.push(['sprint',body.ms,body.stop_on])
        state.pos = [0.5,64,state.pos[2]-(body.ms>1000 ? 8 : 4)]
        return {pos:state.pos}
      }
      if (name === 'move_to') {
        movement.push(['move',body.pos])
        state.pos = [body.pos[0]+0.5,body.pos[1],body.pos[2]+0.5]
        return {pos:state.pos}
      }
      assert.fail(name)
    },
  }
  const a = actions(api, {}, () => {}, () => {})
  await a.refresh()
  assert.equal(await a.safety(), true)
  assert.equal(a.retreating, true)
  assert.ok(movement[0][1]>550)
  foes = [{id:5,name:'creeper',dist:13,pos:[0.5,64,9.5]}]
  state.nearest_hostile = {id:5,name:'creeper',dist:13}
  await a.refresh()
  assert.equal(await a.safety(), true)
  assert.equal(movement[1][0], 'sprint')
  assert.ok(movement[1][1]>1000, '有已核验的直道时仍需继续疾跑')
  assert.deepEqual(movement[1][2],['hurt','death'])
  assert.ok(state.pos[2]<=-11.5, '退离最初警戒半径后继续拉开距离')
  foes = []
  delete state.nearest_hostile
  await a.refresh()
  assert.equal(await a.safety(), true)
  time += 2400
  assert.equal(await a.safety(), true)
  time += 200
  assert.equal(await a.safety(), false)
  assert.equal(a.retreating, false)
})

test('低血从蜘蛛旁撤离时，放弃途中会靠近第二只怪的直道', async () => {
  const spider={id:5,name:'spider',dist:3,pos:[-2.5,64,.5]}
  const zombie={id:6,name:'zombie',dist:8,pos:[8.5,64,.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:8,food:19,nearest_hostile:spider}
  const controls=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[spider,zombie]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y<64 && (z===0 || Math.abs(x)<=1 && z<0)?'stone':'air'}
    }
    if (name==='control') {
      controls.push(body)
      state.pos=[.5,64,-4.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(controls.length,1)
  assert.equal(Math.abs(controls[0].yaw),0)
})

test('矿洞撤离受阻时挖侧壁封口，入口仍有怪就从岩壁内绕行', async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const origin=[0,-20,0], room=[0,-20,-1], nextRoom=[0,-20,-2]
  const foe={id:7,name:'zombie',pos:[.5,-20,7.5],dist:7}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,-20,.5],health:10,food:19,nearest_hostile:foe}
  const memory={}, writes=[], changed=new Map()
  const a=actions({async call(name,body){
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'iron_pickaxe',count:1},{name:'cobblestone',count:8}]}
    if (name==='get_entities') return {entities:body.types.includes('hostile')?[foe]:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const open=x===0 && z>=0 && (y===-20 || y===-19)
      const breakInFloor=x===0 && z>0 && y<=-21 && y>=-24
      const block=changed.get(body.pos.join(',')) ?? (open?'air':breakInFloor?'lava':'deepslate')
      return {name:block,pos:body.pos,diggable:block==='deepslate'}
    }
    if (name==='dig' || name==='place') {
      writes.push([name,body.pos])
      changed.set(body.pos.join(','),name==='dig'?'air':body.item)
      return {}
    }
    if (name==='move_to') {
      assert.deepEqual(body.pos,now===10000?room:nextRoom)
      state.pos=[.5,-20,body.pos[2]+.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},memory,()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(writes,[
    ['dig',[0,-19,-1]],['dig',room],['place',origin],['place',[0,-19,0]],
  ])
  assert.deepEqual(memory.combatRefuge.room,room)
  assert.deepEqual(memory.combatRefuge.sideEntrance,origin)
  now+=4500
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(writes.slice(4),[
    ['dig',[0,-19,-2]],['dig',nextRoom],['place',[0,-19,-1]],['place',room],
  ])
  assert.deepEqual(memory.combatRefuge.room,nextRoom)
  assert.equal(memory.combatRefuge.sideEntrance,undefined)
})

test('持铁剑和盾时被两只僵尸压到 13.5 血，提前撤离', async () => {
  const foes=[{id:5,name:'zombie',dist:3,pos:[-2.5,64,.5]},
    {id:6,name:'zombie',dist:5,pos:[5.5,64,.5]}]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:13.5,food:17,nearest_hostile:foes[0],held:{name:'iron_sword'}}
  const controls=[]
  const a=actions({async call(name,body){
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'iron_sword',count:1}],offhand:{name:'shield'}}
    if (name==='get_entities') return {entities:foes}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='control' || name==='move_to') {
      assert.ok(!body.hit)
      controls.push(name)
      state.pos=body.pos ? [body.pos[0]+.5,body.pos[1],body.pos[2]+.5] : [.5,64,-4.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
  assert.ok(controls.length)
})

test('核对撤离路线期间被撞离高台时，不从旧坐标下发疾跑', async () => {
  const spider={id:5,name:'spider',dist:2,pos:[.5,86,2.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,86,.5],
    health:17,food:20,nearest_hostile:spider}
  let fell=false
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[spider]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if (z===-3 && y===85 && !fell) {
        fell=true
        Object.assign(state,{pos:[.5,75,.5],on_ground:false,health:9})
      }
      return {name:x===0 && y===85?'stone':'air'}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(fell,true)
})

for (const [lowCeiling,recentHit] of [[false,false],[true,false],[false,true]]) test(recentHit
  ? '低血躲蜘蛛时原地受击，重新确认脚位后仍执行已核实的冲刺'
  : lowCeiling
  ? '孤立蜘蛛近身时有低顶的逃生直道只疾跑'
  : '孤立蜘蛛近身时沿核实有净空的直道疾跑跳跃拉开', async () => {
  const spider={id:5,name:'spider',dist:3.2,pos:[.5,64,3.7]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:8,food:19,nearest_hostile:spider}
  const controls=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[spider]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if (recentHit && y===66 && z===-2) state.health=6
      return {name:x===0 && (y===63 || lowCeiling && y===66 && z===-2)?'stone':'air'}
    }
    if (name==='control') {
      controls.push(body)
      state.pos=[.5,64,-4.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(controls.length,1)
  assert.equal(Math.abs(controls[0].yaw),0)
  assert.equal(Boolean(controls[0].jump),!lowCeiling)
  assert.equal(controls[0].ms,lowCeiling?1550:1150)
})

test('岸边短步拒绝有支撑但被水草占据的落脚点', async () => {
  const moves=[]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],health:20,food:20}
  const terrain={'2,63,0':'sand','2,64,0':'seagrass','-2,63,0':'sand'}
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') return {name:terrain[body.pos.join(',')]||'air'}
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.explore(undefined,{localExit:true,toward:[2,64,0]}),true)
  assert.deepEqual(moves,[[-2,64,0]])
})

for (const covering of ['leaf_litter','snow']) test(`探索和下台阶可以踏过无碰撞的地表覆盖物 ${covering}`, async () => {
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:20,food:20}
  const route=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'iron_pickaxe',count:1}]}
    if (name==='get_block') {
      const key=body.pos.join(',')
      const blocks={'2,63,0':'grass_block','2,64,0':covering,
        '3,62,0':'grass_block','3,63,0':covering}
      const name=blocks[key] || 'air'
      return {name,pos:body.pos,properties:name==='snow'?{layers:'1'}:undefined}
    }
    if (name==='move_to') {
      route.push(body.pos)
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.explore(),true)
  await a.refresh()
  assert.equal(await a.stair(63,{toward:[3,63,0],exploreIfBlocked:false}),true)
  assert.deepEqual(route,[[2,64,0],[3,63,0]])
})

for (const [resupply,withZombie,title] of [
  [false,true,'长时间撤离无路且僵尸在两格下方时，只开一格踏出石崖'],
  [true,true,'失装补木同样能在僵尸隔着高差时开一格踏出石崖'],
  [true,false,'僵尸离开后仍能在补木时开一格踏出石崖'],
]) test(title, async t => {
  const origin=[258,75,-315], step=[259,76,-315]
  const zombie={id:44,name:'zombie',pos:[256.7,73,-313.3],dist:3}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[258.7,75,-314.3],health:15.67,food:17,nearest_hostile:withZombie?zombie:undefined}
  const blocked=new Set(['258,74,-315','259,75,-315','259,76,-315'])
  const commands=[]
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_entities') return {entities:withZombie?[zombie]:[]}
    if (name==='get_block') {
      const stone=blocked.has(body.pos.join(','))
      return {name:stone?'stone':'air',diggable:stone,pos:body.pos}
    }
    if (name==='dig') {
      commands.push([name,body.pos,body.stop_on])
      blocked.delete(body.pos.join(','))
      return {}
    }
    if (name==='move_to') {
      commands.push([name,body.pos,body.stop_on])
      state.pos=[259.5,76,-314.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.deepEqual(a.here(),origin)
  const tryEscape=()=>resupply?a.gather('wood',{rearmingWood:true}):a.safety()
  assert.equal(await tryEscape(),!resupply)
  assert.deepEqual(commands,[])
  now+=5000
  await a.refresh()
  assert.equal(await tryEscape(),true)
  assert.deepEqual(commands,[['dig',step,['hurt','death']],['move_to',step,['hurt','death']]])
  assert.equal(a.recentlyLeftStand(origin),true)
})

test('回收装备的短步绕行不再往目标下方的矿道继续下降', async () => {
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,65,.5],health:20,food:20}
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.explore(undefined,{localExit:true,toward:[8,65,0],minY:65}),false)
})

for (const [suffix,enemy,health,unloaded,ms] of [
  ['连续可走','zombie',5,false,580],
  ['前方区块未就绪','zombie',5,true,220],
  ['蜘蛛贴身时提前拉开','spider',18.5,false,580],
  ['无盾被僵尸贴身时提前拉开','zombie',20,false,580],
])
test(`近战追击时按已核实的下坡距离撤离（${suffix}）`, async () => {
  const foe={id:5,name:enemy,dist:3,pos:[-2.5,64,.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health,food:19,nearest_hostile:foe}
  const commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if (unloaded && x===3 && z===0) throw Object.assign(Error('区块未加载'),{code:'not_loaded'})
      return {name:z===0 && x>=0 && x<=4 && y<64-x?'stone':'air'}
    }
    if (name==='control') {
      commands.push(body)
      state.pos=unloaded?[1.5,63,.5]:[3.5,61,.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(commands,[{forward:true,sprint:!unloaded,yaw:-Math.PI/2,pitch:0,ms,stop_on:['death']}])
})

test('被骷髅压制且脚踩悬边时，优先退到低一格的实地', async () => {
  const foe={id:55949,name:'skeleton',dist:17.1,pos:[209.3,62,-266.7]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[210.25,71,-278.96],health:20,food:20,nearest_hostile:foe}
  const steps=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe].filter(target=>target.dist<=body.radius)}
    if (name==='get_block') return {name:body.pos.join(',')==='210,69,-280'?'stone':'air'}
    if (name==='move_to') {
      steps.push(body)
      state.pos=[210.5,70,-279.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(steps.map(step=>step.pos),[[210,70,-280]])
  assert.deepEqual(steps[0].stop_on,['hurt','death'])
})

test('脚踩水边斜角且正下方是水，沿实际接触的干燥方块撤离', async () => {
  const foe={id:8,name:'zombie',dist:4,pos:[1.3,62,3.4]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.13,64,.04],
    health:8.83,food:17,nearest_hostile:foe}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y===63 && x===-1 && z===-1?'grass_block':y===63?'water':'air'}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[-.5,64,-.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(moves,[[-1,64,-1]])
})

for (const clear of [true,false]) test(`水中孤立落脚点只在净空时向干地短跳（${clear}）`, async () => {
  const foe={id:8,name:'zombie',dist:4.6,pos:[2.3,62,4.4]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],
    health:8.83,food:17,nearest_hostile:foe}
  const calls=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y===63 ? x===0 && z===0 || x===-1 && z===-1?'grass_block':'water' :
        !clear && y===66 && x===-1 && z===0?'stone':'air'}
    }
    calls.push([name,body])
    if (name==='move_to') throw Object.assign(Error('no path'),{code:'path_not_found'})
    if (name==='control') { state.pos=[-.5,64,-.5];return {pos:state.pos} }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(calls.map(([name])=>name),clear?['move_to','control']:[])
  if (clear) {
    assert.deepEqual(calls[0][1].pos,[-1,64,-1])
    assert.equal(calls[1][1].jump,true)
  }
})

for (const raised of [false,true]) test(`追兵还在六格外时沿唯一安全方块撤离（高一级 ${raised}）`, async () => {
  const foe={id:8,name:'zombie',dist:6,pos:[3,62,5.6]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],
    health:8.83,food:17,nearest_hostile:foe}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if (raised && x===0 && z===-1 && y===64) return {name:'grass_block'}
      return {name:y===63 && x===0 && (z===0 || !raised && z===-1)?'grass_block':y===63?'water':'air'}
    }
    if (name==='control') {moves.push(body);state.pos=[.5,64,-.5];return {pos:state.pos}}
    if (name==='move_to') {moves.push(body);state.pos=[.5,65,-.5];return {pos:state.pos}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(moves.length,1)
  if (raised) assert.deepEqual(moves[0].pos,[0,65,-1])
  else assert.equal(moves[0].yaw,0)
  assert.deepEqual(state.pos,[.5,raised?65:64,-.5])
})

test('短距撤离后敌人换到正面时，优先走侧路避免原地往返', async () => {
  const foe={id:5,name:'zombie',dist:3,pos:[-2.5,64,.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,64,.5],health:8,food:19,nearest_hostile:foe}
  const commands=[]
  const floor=new Set(['0,63,0','1,63,0','1,63,-1'])
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:floor.has(body.pos.join(','))?'stone':'air'}
    if (name==='control') {
      commands.push(body.yaw)
      state.pos=commands.length===1 ? [1.5,64,.5] : [1.5,64,-.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  foe.pos=[3.5,64,.5]
  foe.dist=2
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(commands.map(Math.abs),[Math.PI/2,0])
})

test('短步撤离瞄准落脚格中心，撞停后避开刚失败的格子', async () => {
  const foe={id:5,name:'zombie',dist:3.1,pos:[-2.7,64,1.3]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.25,64,.2],health:8,food:19,nearest_hostile:foe}
  const floor=new Set(['0,63,0','1,63,0','0,63,-1'])
  const headings=[]
  const checked=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      checked.push(body.pos)
      return {name:floor.has(body.pos.join(','))?'stone':'air'}
    }
    if (name==='control') {
      headings.push(body.yaw)
      if (headings.length===2) state.pos=[.5,64,-.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(headings,[Math.atan2(.25-1.5,.2-.5),Math.atan2(.25-.5,.2+.5)])
  assert.deepEqual(state.pos,[.5,64,-.5])
  assert.ok(checked.every(([x,,z])=>Math.max(Math.abs(x),Math.abs(z))<=4))
})

test('无护甲撤离时，后备寻路受伤就交还控制', async () => {
  const foe={id:5,name:'zombie',dist:6,pos:[-5.85,64,.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.15,64,.5],health:20,food:20,nearest_hostile:foe}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y===63 && z===0 && x>=0 && x<=6?'stone':'air'}
    }
    if (name==='move_to') {moves.push(body);return {interrupted_by:'hurt'}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(moves.length,1)
  assert.deepEqual(moves[0].pos,[6,64,0])
  assert.deepEqual(moves[0].stop_on,['hurt','death'])
})

test('无路撤离时，继续反击仍在触及范围内的那只溺尸', async t => {
  let now=30000
  t.mock.method(Date,'now',()=>now)
  const left={id:5,name:'drowned',dist:1.2,pos:[-.7,65,.5]}
  const right={id:6,name:'drowned',dist:1.6,pos:[2.1,65,.5]}
  const status={pos:[.5,65,.5],health:7,food:20,ready:true,alive:true,dimension:'overworld',
    on_ground:true,nearest_hostile:left,held:{name:'stone_sword'}}
  const targets=[]
  let foes=[left,right]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[{name:'stone_sword',count:1}]}
    if (name==='get_entities') return {entities:foes}
    if (name==='get_block') return {name:body.pos.join(',')==='0,64,0'?'stone':'air'}
    if (name==='look') {targets.push(body.entity_id);return {}}
    if (name==='control' && body.hit) return {hits:[{entity:{id:targets.at(-1)}}]}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  now+=900
  right.pos=[1.4,65,.5]
  right.dist=.9
  status.nearest_hostile=right
  await a.refresh()
  assert.equal(await a.safety(),true)
  now+=900
  foes=[right]
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(targets,[left.id,left.id,right.id])
})

test('无盾低血在狭窄坡沿被弓箭手压制时，先补击退方向的落脚块', async () => {
  const zombie={id:5,name:'zombie',dist:2.6,pos:[231.9,83,-347.5]}
  const skeleton={id:6,name:'skeleton',dist:4,pos:[230.5,83,-347.5]}
  const status={pos:[234.5,83,-347.5],health:5.53,food:20,ready:true,alive:true,
    dimension:'overworld',on_ground:true,nearest_hostile:zombie}
  const placed=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[{name:'dirt',count:1},{name:'stone_sword',count:1}]}
    if (name==='get_entities') return {entities:[zombie,skeleton]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:x===234&&y===82&&z===-348?'stone':placed.some(p=>p.join(',')===body.pos.join(','))?'dirt':'air'}
    }
    if (name==='place') {placed.push(body.pos);return {pos:body.pos}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(placed,[[235,82,-348]])
})

for (const buffered of [true,false]) test(buffered ?
  '撤离时碰墙只跳高没有前进，下一轮换去另一处落脚点' :
  '撤离时高台后方有深坑，放弃冲跳并改走另一处落脚点', async () => {
  const foe={id:5,name:'zombie',dist:1.4,pos:[188.35,63,-283.7]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[189.7,63,-283.9],health:11,food:18,nearest_hostile:foe}
  const moves=[]
  const floor=new Set(['189,62,-284','190,62,-284','190,63,-284','189,62,-285'])
  if (buffered) for (const x of [191,192]) floor.add(`${x},63,-284`)
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:floor.has(body.pos.join(','))?'stone':'air'}
    if (name==='control') {
      moves.push(body)
      if (body.jump) return {pos:[189.7,64,-283.9]}
      state.pos=[189.7,63,-284.8]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  if (buffered) {
    assert.equal(moves[0].jump,true)
    await a.refresh()
    assert.equal(await a.safety(),true)
  }
  assert.equal(moves.length,buffered?2:1)
  assert.equal(moves.at(-1).jump,undefined)
  assert.equal(moves.at(-1).yaw,Math.atan2(189.7-189.5,-283.9-(-284.5)))
})

for (const detour of [false,true]) test(detour
  ? '撤离路径折回苦力怕旁时取消移动，并从真实坐标短步脱离'
  : '被苦力怕逼到孤立落脚点时，可退回已走过且更远离敌怪的格子', async () => {
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:20,food:20}
  let foe={id:5,name:'creeper',dist:3,pos:[.5,64,3.5]}
  let ledge=false
  let resolveMove, stopped=false, stepped=false
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state,nearest_hostile:foe}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y<64 && (!ledge || z===0 && (x===0 || x===4) || stopped && x===4 && z===1)?'stone':'air'}
    }
    if (name==='control' && !ledge) {
      ledge=true
      state.pos=[4.5,64,.5]
      foe={...foe,dist:4,pos:[4.5,64,4.5]}
      return {pos:state.pos}
    }
    if (name==='control' && stopped) {
      assert.equal(Math.abs(body.yaw),0)
      stepped=true
      state.pos=[4.5,64,1.5]
      return {pos:state.pos}
    }
    if (name==='move_to' && ledge) {
      moves.push(body)
      if (detour) {
        state.pos=[4.5,64,2.3]
        state.busy='move_to'
        return new Promise(resolve=>{resolveMove=resolve})
      }
      state.pos=[.5,64,.5]
      return {pos:state.pos}
    }
    if (name==='stop' && detour) {
      stopped=true
      state.busy=null
      resolveMove({pos:state.pos,interrupted_by:'stopped'})
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(moves.length,1)
  assert.deepEqual(moves[0].pos,[0,64,0])
  assert.equal(moves[0].allow_partial,false)
  assert.deepEqual(moves[0].stop_on,['hurt','death'])
  assert.equal(stopped,detour)
  assert.equal(stepped,detour)
})

test('失装避战时如果官方寻路折返僵尸附近，及时停止该路线', async () => {
  const foe={id:5,name:'zombie',dist:5.8,pos:[.5,64,6.3]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,64,.5],health:8,food:6,nearest_hostile:foe}
  const trace=[]
  let resolveMove
  const actor=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:body.types.some(type=>type==='zombie' || type==='hostile')?[foe]:[]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='move_to') {
      assert.ok(body.pos[2]<=0)
      trace.push(name)
      state.pos=[.5,64,2.8]
      state.busy='move_to'
      return new Promise(resolve=>{resolveMove=resolve})
    }
    if (name==='stop') {
      trace.push(name)
      state.busy=null
      resolveMove({pos:state.pos,interrupted_by:'stopped'})
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  assert.deepEqual(trace,['move_to','stop'])
})

test('两条苦力怕撤离路线均无路时，仍会踏向近处更远离怪物的落点', async () => {
  const foe={id:9,name:'creeper',dist:5.8,pos:[6.3,64,.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:1.5,food:6,nearest_hostile:foe}
  const commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y===63 && (z===0 && x<=0 || x===0 && z>=0) ? 'stone':'air'}
    }
    if (name==='move_to') {
      commands.push(name)
      throw Object.assign(Error('没有路线'),{code:'path_not_found'})
    }
    if (name==='control') {
      commands.push(name)
      assert.equal(body.yaw,Math.PI/2)
      return {pos:[-.4,64,.5]}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(commands,['move_to','move_to','control'])
})

for (const [weapon,health] of [['wooden_sword',20],['stone_sword',14.3]])
test(`只有 ${weapon}、生命 ${health} 且缺乏防护时优先远离僵尸`, async () => {
  const foe={id:5,name:'zombie',dist:3,pos:[.5,64,3.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health,food:20,nearest_hostile:foe}
  const commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:weapon,count:1}]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='control') {
      commands.push(body)
      state.pos=[.5,64,-5.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
  assert.equal(commands.length,1)
  assert.equal(commands[0].sprint,true)
  assert.equal(commands[0].hit,undefined)
})

test('主世界着火时前往附近水面，持续掉血不会重置这次灭火移动', async () => {
  const water = [146,101,-357]
  const status = {ready:true,alive:true,on_ground:true,dimension:'overworld',time_of_day:6000,
    pos:[153,95,-363.9],health:8,on_fire:true}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[]}
    if (name==='find_blocks') return {blocks:[{pos:water}]}
    if (name==='move_to') {
      moves.push(body)
      if (body.stop_on.includes('hurt')) throw Object.assign(Error('燃烧取消移动'),{code:'interrupted'})
      Object.assign(status,{pos:[146.5,101,-356.5],health:7,on_fire:false,in_water:true})
      return {pos:status.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(moves,[{pos:water,range:0,timeout:2300,allow_partial:false,stop_on:['death']}])
  assert.equal(a.status.in_water,true)
  assert.equal(a.status.on_fire,false)
})

test('满血只有石剑且无防护时，看到骷髅也优先撤离', async () => {
  const foe = {id:7,name:'skeleton',dist:8,pos:[.5,64,8.5]}
  const status = {ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:20,food:20,nearest_hostile:foe}
  const a = actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[{name:'stone_sword',count:1}],armor:{}}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='control' || name==='move_to') return {pos:[.5,64,-6.5]}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
})

test('同一敌人反复挡路且接敌没有进展时，停止原地对峙并撤离', async t => {
  let now = 100000
  t.mock.method(Date,'now',()=>now)
  const foe = {id:17,name:'zombie',pos:[.5,64,4.5],dist:4}
  const state = {ready:true,alive:true,dimension:'overworld',time_of_day:6000,
    on_ground:true,pos:[.5,64,.5],health:20,food:16,nearest_hostile:foe}
  const log = []
  const a = actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'diamond_sword',count:1}]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='move_to') throw Object.assign(Error('没有安全进路'),{code:'path_not_found'})
    if (name==='control' || name==='posture' || name==='look') return {pos:state.pos}
    assert.fail(name)
  }},{},()=>{},message=>log.push(message))
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,false)
  now+=8100
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
  assert(log.some(message=>message.includes('接敌没有进展')))
})

for (const hurtDuringCheck of [false,true]) test(
  `低血无盾且地势开阔时，面对十格外弓手沿安全地面侧冲（途中受伤=${hurtDuringCheck}）`, async () => {
  const foe={id:5,name:'skeleton',pos:[.5,70,10.5],dist:10}
  const state={ready:true,alive:true,dimension:'overworld',on_ground:true,pos:[.5,70,.5],
    health:5.3,food:20,nearest_hostile:foe}
  const dashes=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      if (hurtDuringCheck && Math.abs(body.pos[0])>=5) state.health=3.3
      return {name:body.pos[1]<70?'stone':'air'}
    }
    if (name==='control') {
      dashes.push(body)
      return {pos:[.5-5*Math.sin(body.yaw),70,.5-5*Math.cos(body.yaw)]}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(dashes.length,1)
  assert.equal(dashes[0].sprint,true)
  assert.ok(dashes[0].ms>=900)
  assert.ok(Math.abs(Math.sin(dashes[0].yaw))>=.7)
  assert.deepEqual(dashes[0].stop_on,['death'])
  if (hurtDuringCheck) assert.equal(state.health,3.3)
})

test('无盾撤离时，近处僵尸不会让十八格外的流浪者退出威胁列表', async () => {
  const zombie={id:3,name:'zombie',dist:3.2,pos:[.5,64,3.7]}
  const stray={id:4,name:'stray',dist:18,pos:[18.5,64,.5]}
  const status={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],
    health:11,food:20,nearest_hostile:zombie}
  const radius=[], rays=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') {
      radius.push(body.radius)
      return {entities:[zombie,stray].filter(foe=>foe.dist<=body.radius)}
    }
    if (name==='get_block') {
      if (body.pos[0]>=14 && body.pos[2]===0) rays.push(body.pos)
      return {name:body.pos[1]<64?'stone':'air'}
    }
    if (name==='control' || name==='move_to') return {pos:[-4,64,.5]}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
  assert.ok(radius.includes(24))
  assert.ok(rays.length>0)
})

test('无盾回收装备时，岸上遇到可见溺尸先进入实心掩体', async () => {
  const foe={id:7,name:'drowned',dist:14.4,pos:[.5,64,14.9]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,64,.5],health:11,food:20,nearest_hostile:foe}
  const moves=[], messages=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe].filter(enemy=>enemy.dist<=body.radius)}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y<64 || x>=1 && z===1 && y<=65?'stone':'air'}
    }
    if (name==='move_to') {
      moves.push(body)
      state.pos=body.pos.map((value,i)=>value+(i===1?0:.5))
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},message=>messages.push(message))
  await a.refresh()
  assert.equal(await a.safety({recovering:true}),true)
  assert.deepEqual(moves.map(move=>move.pos),[[2,64,0]])
  assert.ok(messages.some(message=>message.includes('已绕到能挡箭')))
})

test('无盾躲箭时，掩体方向新出现苦力怕就跳过该脚位', async () => {
  const shooter={id:7,name:'drowned',dist:14.4,pos:[.5,64,14.9]}
  const creeper={id:8,name:'creeper',dist:6.5,pos:[7,64,.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,64,.5],health:11,food:20,nearest_hostile:shooter}
  const moves=[]
  let coverScan=false
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') {
      if (body.radius===14) { coverScan=true; return {entities:[creeper]} }
      return {entities:[shooter].filter(enemy=>enemy.dist<=body.radius)}
    }
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y<64 || x>=1 && z===1 && y<=65?'stone':'air'}
    }
    if (name==='move_to') {
      moves.push(body)
      state.pos=body.pos.map((value,i)=>value+(i===1?0:.5))
      return {pos:state.pos}
    }
    if (name==='control') return {pos:state.pos}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety({recovering:true}),true)
  assert.equal(coverScan,true)
  assert.equal(moves.some(move=>move.range===0.5 && move.pos.join(',')==='2,64,0'),false)
})

test('无盾回收时溺尸贴身，优先拉开距离而不是搭挡箭墙', async () => {
  const foe={id:7,name:'drowned',dist:1.5,pos:[.5,64,2]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],
    health:9,food:20,nearest_hostile:foe}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'dirt',count:8}]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='control' || name==='move_to') {
      moves.push(name)
      state.pos=[.5,64,-2.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety({recovering:true}),true)
  assert.deepEqual(moves,['control'])
  assert.ok(state.pos[2]<0)
})

test('未继续接近的远处骷髅不会让撤离一直卡住', async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const foe={id:7,name:'skeleton',dist:17,pos:[.5,83,17.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,83,.5],health:13.5,food:17,nearest_hostile:foe}
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe].filter(enemy=>enemy.dist<=body.radius)}
    if (name==='get_block') return {name:body.pos[1]<83?'stone':'air'}
    if (name==='control' || name==='move_to') return {pos:state.pos}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
  foe.dist=23.5
  foe.pos=[.5,83,24]
  now+=650
  await a.refresh()
  assert.equal(await a.safety(),true)
  now+=2600
  assert.equal(await a.safety(),false)
  assert.equal(await a.safety(),false)
  foe.dist=18
  foe.pos=[.5,83,18.5]
  assert.equal(await a.safety(),true)
})

test('挡住低射线的一格墙仍要检查流浪者眼高处的射线', async () => {
  const foe={id:5,name:'stray',dist:4,pos:[4.5,64.5,.5]}
  const status={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,64.4,.5],health:9,food:20,nearest_hostile:foe}
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y]=body.pos
      return {name:y<64 || x===2 && y===65?'stone':'air'}
    }
    if (name==='control' || name==='move_to') return {pos:status.pos}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
})

for (const enemy of ['skeleton','drowned']) test(`低血钻到掩体后仍追踪近处 ${enemy}，不因短暂无视线而恢复任务`, async t => {
  let now = 10000
  t.mock.method(Date,'now',()=>now)
  const foe = {id:7,name:enemy,dist:3.6,pos:[.5,64,4.1]}
  let foes = [foe], covered = false
  const status = {ready:true,alive:true,on_ground:true,dimension:'overworld',gamemode:'survival',
    pos:[.5,64,.5],health:enemy==='skeleton'?11.65:2.47,food:20,nearest_hostile:foe}
  const a = actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[],armor:{}}
    if (name==='get_entities') return {entities:foes}
    if (name==='get_block') {
      const [,y,z] = body.pos
      return {name:y<64 || covered && z===2 && y<=65 ? 'stone' : 'air'}
    }
    if (name==='control' || name==='move_to') return {pos:status.pos}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  covered = true
  if (enemy==='drowned') {
    foe.pos=[.5,61.18,4.1]
    foe.dist=Math.hypot(2.82,3.6)
  }
  for (const elapsed of [1000,3000,3000]) {
    now += elapsed
    await a.refresh()
    assert.equal(await a.safety(),true)
    assert.equal(a.retreating,true)
  }
  foes = []
  delete status.nearest_hostile
  await a.refresh()
  assert.equal(await a.safety(),true)
  now += 2600
  assert.equal(await a.safety(),false)
})

for (const gap of [false,true]) test(gap
  ? '到达后发现挡箭处是有缝隙的栅栏，不能当成实心掩体'
  : '骷髅绕过掩体时，Bot 到达后复查射线并继续撤离', async () => {
  const foe = {id:7,name:'skeleton',dist:8,pos:[.5,64,8.5]}
  const status = {ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,64,.5],health:7,food:20,nearest_hostile:foe}
  const moves = [], messages = []
  const a = actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[],armor:{}}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z] = body.pos
      return {name:y<64 ? 'stone' : x>=1 && z===1 && y<=65 ?
        gap && moves.length ? 'oak_fence' : 'stone' : 'air'}
    }
    if (name==='move_to') {
      moves.push(body)
      status.pos = body.pos.map((value,index)=>value+(index===1?0:.5))
      if (!gap) {
        foe.pos = [2.5,64,-4.5]
        foe.dist = 5
      }
      return {pos:status.pos}
    }
    assert.fail(name)
  }},{},()=>{},message=>messages.push(message))
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(moves.map(move=>move.pos),[[2,64,0]])
  assert.deepEqual(moves[0].stop_on,['hurt','death'])
  assert.equal(messages.some(message=>message.includes('已绕到能挡箭')),false)
  assert.equal(a.retreating,true)
})

for (const wetEdge of [false,true]) test(wetEdge
  ? '残血无盾时跳过贴着流水的挡箭站位'
  : '掩体寻路报告到达但没有实际移动时，继续寻找下一个挡箭位置', async () => {
  const foe = {id:7,name:'skeleton',dist:8,pos:[.5,64,8.5]}
  const state = {ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,64,.5],health:7,food:17,nearest_hostile:foe}
  const moves=[], messages=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if (wetEdge && x===2 && y===64 && z===-1) return {name:'water'}
      return {name:y<64 || x>=1 && z===1 && y<=65?'stone':'air'}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      assert.equal(messages.some(message=>message.includes('已绕到能挡箭')),false)
      if (wetEdge || moves.length>1) state.pos=body.pos.map((value,index)=>value+(index===1?0:.5))
      return {pos:state.pos,dist:0}
    }
    assert.fail(name)
  }},{},()=>{},message=>messages.push(message))
  await a.refresh()
  assert.equal(await a.safety(),true)
  if (wetEdge) assert.deepEqual(moves,[[4,64,0]])
  else {
    assert.equal(moves.length,2)
    assert.notDeepEqual(moves[0],moves[1])
  }
  assert.ok(messages.some(message=>message.includes('已绕到能挡箭')))
})

for (const ownWall of [false,true]) test(ownWall ?
  '找挡箭掩体时跳过中途被自建墙堵住的落脚点' :
  '无盾找挡箭掩体时，跳过需要迎着僵尸走的落脚点', async () => {
  const skeleton={id:7,name:'skeleton',dist:8,pos:[.5,64,8.5]}
  const zombie={id:8,name:'zombie',dist:6.4,pos:[6.9,64,.5]}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],
    health:9,food:20,nearest_hostile:zombie}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:ownWall?[skeleton]:[skeleton,zombie]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if (ownWall && x===1 && z===0 && y<=65 && y>=64) return {name:'dirt'}
      return {name:y<64 || x!==0 && z===1 && y<=65?'stone':'air'}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      zombie.dist=8.4
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(moves,[[-2,64,0]])
})

test('残血时即使墙暂时挡住近处骷髅，也不原地进食', async () => {
  const foe={id:7,name:'skeleton',dist:2.8,pos:[.5,64,3.3]}
  const status={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[.5,64,.5],health:3,food:17,nearest_hostile:foe}
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[{name:'bread',count:1}]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [,y,z]=body.pos
      return {name:y<64 || z===1?'stone':'air',diggable:false}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(a.retreating,true)
})

test('低血被高处弓弩手堵在坡底，无路时挖入能挡箭的土壁并封口', async () => {
  const foe={id:9,name:'pillager',pos:[130.4747,67,401.8519],dist:2.7}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[130.7,65,403.6],
    health:2.8,food:17,nearest_hostile:foe}
  const columns=[
    ['ddgaa','ddgaa','ddgaa','aaaaa','aaaaa'],
    ['ddgaa','ddgaa','ddgaa','aaaaa','aaaaa'],
    ['ddgaa','gaaaa','ddgaa','ddgaa','gaaaa'],
    ['dddga','dddga','ddgaa','ddgaa','dgaaa'],
    ['dddga','dddga','dddga','dddga','dddga'],
  ]
  const blocks={d:'dirt',g:'grass_block',a:'air'}
  const edits=new Map(), commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'dirt',count:2}]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const name=edits.get(body.pos.join(',')) ?? blocks[columns[z-401]?.[x-129]?.[y-64]] ?? 'stone'
      return {name,diggable:name!=='air',pos:body.pos}
    }
    if (name==='dig' || name==='place') {
      commands.push([name,body.pos])
      edits.set(body.pos.join(','),name==='dig'?'air':'dirt')
      return {}
    }
    if (name==='move_to') {
      commands.push([name,body.pos])
      state.pos=body.pos.map((value,index)=>value+(index===1?0:.5))
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(commands,[['dig',[131,66,403]],['dig',[131,65,403]],['dig',[131,64,403]],
    ['move_to',[131,64,403]],['place',[131,66,403]],['place',[130,65,403]]])
})

test('骷髅仍能直射时，血量 9.5 的 Bot 不停下来徒手挖竖井', async () => {
  const foe={id:7,name:'skeleton',pos:[.5,64,13.3],dist:12.8}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],
    health:9.5,food:20,nearest_hostile:foe}
  const commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {pos:body.pos,diggable:true,name:body.pos[1]<64?'dirt':'air'}
    if (name==='move_to' || name==='control') {
      commands.push(name)
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.ok(commands.includes('control'))
})

for (const mode of ['steady','approaching','critical','spider']) test({
  steady:'被近战怪持续追上时，即使每段有位移也会挖掩体',
  approaching:'徒手挖掩体时敌怪逼近，停止挖第二格并继续撤离',
  critical:'残血与近战怪相距不到九格时，继续撤离而非停下徒手挖掘',
  spider:'被六格外的蜘蛛追击时不停车徒手挖掩体',
}[mode], async t => {
  const approaching=mode==='approaching'
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const foe={id:7,name:mode==='spider'?'spider':'zombie',pos:[.5,64,6.5],dist:6}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],
    health:10,food:20,nearest_hostile:foe}
  const edits=new Map(), commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'dirt',count:2}]}
    if (name==='events') return {events:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {pos:body.pos,diggable:true,
      name:edits.get(body.pos.join(',')) ?? (body.pos[1]<64?'dirt':'air')}
    if (name==='control') {
      state.pos=[.5,64,-5.5]
      foe.pos=[.5,64,.5]
      commands.push(name)
      return {pos:state.pos}
    }
    if (name==='move_to') {
      assert.equal(body.pos[1],mode==='steady' ? 61 : 64)
      state.pos=body.pos.map((value,index)=>value+(index===1?0:.5))
      commands.push(name)
      return {pos:state.pos}
    }
    if (name==='dig' || name==='place') {
      edits.set(body.pos.join(','),name==='dig'?'air':body.item)
      commands.push(name)
      if (approaching && name==='dig') foe.pos=[.5,64,-2]
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(commands,['control'])
  now+=4600
  if (mode==='critical') state.health=1.17
  await a.refresh()
  assert.equal(await a.safety(),true)
  if (mode==='critical' || mode==='spider') assert.deepEqual(commands,['control','control','move_to'])
  else if (approaching) assert.deepEqual(commands,['control','dig','move_to'])
  else assert.deepEqual(commands,['control','dig','dig','dig','move_to','place'])
})

for (const mode of ['sealed','opening','hurt']) test({
  sealed:'无盾低血被远程追击，挖入地下后横挖一格并封住来路',
  opening:'敌人守在附近时，横挖会打通已有洞口就留在掩体',
  hurt:'横挖被攻击中断时停止当前回合的挖掘',
}[mode], async t => {
  let now=10000
  t.mock.method(Date,'now',()=>now)
  const foe={id:7,name:'pillager',pos:[.5,64,8.5],dist:8}
  const status={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],
    health:12,food:20,nearest_hostile:foe,held:{name:'iron_shovel'}}
  const edits=new Map(), work=[]
  let refuge
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[{name:'dirt',count:8},{name:'iron_shovel',count:1}]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const opening=mode==='opening' && refuge && (y===61 || y===62) &&
        Math.abs(x-refuge[0])+Math.abs(z-refuge[2])>=2
      return {pos:body.pos,diggable:true,name:edits.get(body.pos.join(',')) ?? (y<64 && !opening?'dirt':'air')}
    }
    if (name==='control') {
      status.pos=[.5,64,-5.5]
      foe.pos=[.5,64,.5]
      foe.dist=6
      work.push(['sprint',status.pos])
      return {pos:status.pos}
    }
    if (name==='move_to') {
      assert.equal(body.pos[1],61)
      status.pos=body.pos.map((value,i)=>value+(i===1?0:.5))
      work.push(['enter',body.pos])
      return {pos:status.pos}
    }
    if (name==='dig' || name==='place') {
      if (mode==='hurt' && refuge && name==='dig') {
        work.push(['受伤打断',body.pos])
        throw Object.assign(Error('hurt'),{code:'interrupted'})
      }
      edits.set(body.pos.join(','),name==='dig'?'air':body.item)
      work.push([name,body.pos])
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.deepEqual(work.map(([action])=>action),['sprint','dig','dig','dig','enter','place'])
  assert.equal(work.at(-1)[1][1],63)
  assert.equal(a.here()[1],61)
  await a.refresh()
  assert.equal(await a.safety(),true)
  assert.equal(work.length,6)
  now+=4200
  refuge=a.here()
  await a.refresh()
  assert.equal(await a.safety(),true)
  if (mode==='opening') {
    assert.equal(work.length,6)
    return
  }
  if (mode==='hurt') {
    assert.deepEqual(work.slice(6).map(([action])=>action),['受伤打断'])
    return
  }
  assert.deepEqual(work.slice(6).map(([action])=>action),['dig','dig','enter','place','place'])
  assert.deepEqual(work.slice(-2).map(([,pos])=>pos),[
    [refuge[0],refuge[1]+1,refuge[2]],refuge,
  ])
  await a.refresh()
  assert.equal(a.here()[1],refuge[1])
  assert.notDeepEqual(a.here(),refuge)
})

for (const [backtrack,foeAbove] of [[false,false],[true,false],[false,true]])
test(`水边掩体保留封闭绕行（封住来路=${backtrack}，僵尸在上方=${foeAbove}）`, async () => {
  const room=[0,60,0]
  const death=Date.now()-30000
  const memory={death,combatRefuge:{dimension:'overworld',death,room,surfaceY:63,sealedAt:Date.now()-10000,
    previousRoom:backtrack?[1,60,0]:undefined}}
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,60,.5],health:20,food:20}
  const edits=new Map([['0,60,0','air'],['0,61,0','air'],['-1,62,0','water'],['0,62,1','water']])
  if (foeAbove) edits.set('0,62,0','air')
  const foes=foeAbove ? [{id:4,name:'zombie',pos:[.5,62,.5],dist:2}] : []
  const trace=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'dirt',count:3}]}
    if (name==='get_entities') return {entities:foes}
    if (name==='get_block') {
      const key=body.pos.join(',')
      const value=edits.get(key) ?? (body.pos[1]<63?'dirt':'air')
      return {name:value,pos:body.pos,diggable:value==='dirt'}
    }
    trace.push([name,body.pos])
    if (name==='dig' || name==='place') {
      edits.set(body.pos.join(','),name==='dig'?'air':body.item)
      return {}
    }
    if (name==='move_to') {
      state.pos=body.pos.map((value,index)=>value+(index===1?0:.5))
      return {pos:state.pos}
    }
    assert.fail(name)
  }},memory,()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.safety(),true)
  if (foeAbove) {
    assert.deepEqual(memory.combatRefuge.room,room)
    assert.deepEqual(trace,[])
    return
  }
  const next=backtrack?[0,60,-1]:[1,60,0]
  assert.deepEqual(trace,[['dig',[next[0],61,next[2]]],['dig',next],['move_to',next],
    ['place',[0,61,0]],['place',[0,60,0]]])
  assert.deepEqual(memory.combatRefuge.room,next)
  assert.deepEqual(memory.combatRefuge.previousRoom,room)
})

test('下界返程不追走远的猪灵，低血只沿已经核实的落脚点撤离', async () => {
  const foe={id:7,name:'piglin',dist:3.3,pos:[.5,64,3.8]}
  const state={ready:true,alive:true,on_ground:true,pos:[.5,64,.5],dimension:'the_nether',
    health:20,food:20,nearest_hostile:foe,held:{name:'diamond_sword'}}
  const moves=[]
  const actor=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'diamond_sword',count:1}],armor:{},offhand:{name:'shield'}}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='events') return {events:[],last_seq:0}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y<64 ? x===0 && z>=-4 && z<=0 ? 'netherrack' : 'lava' : 'air'}
    }
    assert.equal(name,'move_to')
    moves.push(body)
    state.pos=[.5,64,body.pos[2]+.5]
    return {pos:state.pos}
  }},{nether:{returning:true}},()=>{},()=>{})
  await actor.refresh()
  assert.equal(await actor.safety(),false)
  assert.deepEqual(moves,[])
  state.health=8
  await actor.refresh()
  assert.equal(await actor.safety(),true)
  assert.deepEqual(moves,[{pos:[0,64,-4],range:0,timeout:1440,allow_partial:false,stop_on:['hurt','death']}])
})

test('从已有工作台续跑时，新入口只通过 HTTP 完成木镐并拾回工作台', async (t) => {
  const { runSurvival } = require('../agent/nmo-survival')
  const http = require('node:http')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmo-http-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const stop = new AbortController(),
    trace = []
  const bag = new Map([
    ['oak_log', 12],
    ['crafting_table', 1],
    ['wooden_axe', 1],
  ])
  const delta = (name, n) => bag.set(name, (bag.get(name) || 0) + n)
  let table = false
  const server = http.createServer(async (req, res) => {
    const path = req.url.replace('/api/v1/', ''),
      chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}
    trace.push(path)
    let result
    assert.equal(req.headers.authorization, 'Bearer local-test-token')
    if (path === 'status')
      result = {
        ready: true,
        alive: true,
        username: 'Sim',
        dimension: 'overworld',
        gamemode: 'survival',
        pos: [0, 64, 0],
        food: 20,
        health: 20,
        time_of_day: 3000,
      }
    else if (path === 'inventory')
      result = {
        items: [...bag]
          .filter(([, count]) => count > 0)
          .map(([name, count], slot) => ({ name, count, slot: 36 + slot })),
        armor: {},
      }
    else if (path === 'craft') {
      if (body.item === 'oak_planks') {
        delta('oak_log', -1)
        delta('oak_planks', 4)
      } else if (body.item === 'stick') {
        delta('oak_planks', -2)
        delta('stick', 4)
      } else if (body.item === 'wooden_pickaxe') {
        assert.ok(table)
        delta('oak_planks', -3)
        delta('stick', -2)
        delta(body.item, 1)
      } else if (body.item === 'wooden_sword') {
        assert.ok(table)
        delta('oak_planks', -2)
        delta('stick', -1)
        delta(body.item, 1)
      } else assert.fail(body.item)
      result = {}
    } else if (path === 'place') {
      table = true
      delta('crafting_table', -1)
      result = { placed: 'crafting_table', pos: [2, 64, 0] }
    } else if (path === 'get_block') result = { name: table ? 'crafting_table' : 'air', pos: body.pos }
    else if (path === 'equip') {
      assert.equal(body.item,'wooden_axe')
      result = {}
    } else if (path === 'get_entities') result = {entities:[]}
    else if (path === 'dig') {
      assert.ok(table)
      assert.deepEqual(body.stop_on,['hurt','death'])
      table = false
      delta('crafting_table', 1)
      stop.abort()
      result = {}
    } else assert.fail(path)
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ ok: true, result }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  await runSurvival(
    {
      MC_AGENT_API_URL: 'http://127.0.0.1:' + server.address().port + '/api/v1',
      MC_AGENT_TOKEN: 'local-test-token',
      MC_NMO_STATE_PATH: path.join(dir, 'state.json'),
    },
    { signal: stop.signal, log: () => {}, sleep: async () => {} },
  )
  assert.equal(bag.get('wooden_pickaxe'), 1)
  assert.equal(bag.get('crafting_table'), 1)
  assert.ok(trace.includes('craft'))
  assert.ok(!trace.includes('auth/logout'))
})

test('AIA 选择会改变实际 NMO 挖掘目标，单次预算不会产生第二次推理', async () => {
  const { createNmoPlanner } = require('../agent/nmo-planner')
  const state = { ready: true, alive: true, gamemode: 'survival', health: 20, food: 20, pos: [0, 68, 0] }
  const blocks = [
    [2, 68, 0],
    [3, 68, 0],
    [4, 68, 0],
  ].map((pos) => ({ name: 'oak_log', pos }))
  const digs = [],
    notes = []
  let requests = 0,
    elapsed = 0
  const choose = createNmoPlanner(
    { LLM_API_KEY: 'mock-credential', LLM_MODEL: 'mock-model', LLM_MAX_CALLS: '1' },
    {
      now: () => elapsed,
      log: (line) => notes.push(line),
      request: async (url, opts) => {
        requests++
        assert.equal(url, 'https://api.nju-aia.com/v1/chat/completions')
        assert.equal(opts.redirect, 'error')
        assert.equal(opts.headers.Authorization, 'Bearer mock-credential')
        const observation = JSON.parse(JSON.parse(opts.body).messages[1].content)
        assert.equal(observation.objective, 'wood')
        assert.deepEqual(observation.options[1].pos, blocks[1].pos)
        return Response.json({
          choices: [{ message: { content: '{"choice":1}' } }],
          usage: { total_tokens: 47 },
        })
      },
    },
  )
  const api = {
    async call(name, body) {
      if (name === 'status') return state
      if (name === 'inventory') return { items: [{name:'oak_log',count:digs.length}], armor: {} }
      if (name === 'get_entities') return { entities:[] }
      if (name === 'find_blocks') return { blocks }
      if (name === 'get_block') return {name:blocks.some(b=>b.pos.join(',')===body.pos.join(','))?'oak_log':'air'}
      if (name === 'dig') {
        digs.push(body.pos)
        return { gained: { oak_log: 1 } }
      }
      assert.fail(name)
    },
  }
  const a = actions(
    api,
    {},
    () => {},
    (line) => notes.push(line),
    choose,
  )
  await a.refresh()
  await a.gather('wood')
  elapsed += 60000
  await a.gather('wood')
  assert.deepEqual(digs, [blocks[1].pos, blocks[0].pos])
  assert.equal(requests, 1)
  assert.ok(notes.some((line) => line.includes('47')))
  assert.ok(notes.every((line) => !line.includes('mock-credential')))
})

test('失装且附近无木时，优先向已记录的林地移动', async t => {
  const before=process.env.MC_NMO_REARM_WOOD
  process.env.MC_NMO_REARM_WOOD='65,64,0'
  t.after(()=>{
    if (before===undefined) delete process.env.MC_NMO_REARM_WOOD
    else process.env.MC_NMO_REARM_WOOD=before
  })
  const state={ready:true,alive:true,on_ground:true,pos:[.5,64,.5],dimension:'overworld',food:20,health:20}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[]}
    if (name==='find_blocks' || name==='get_entities') return {blocks:[],entities:[]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[body.pos[0]+.5,64,body.pos[2]+.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true}),true)
  assert.deepEqual(moves,[[6,64,0]])
})

for (const goal of ['wood','leather','sugar_cane'])
test('连续缺少 '+goal+' 时，模型在较少探索的方向里选择', async () => {
  const state={ready:true,alive:true,pos:[.5,64,.5],dimension:'overworld',gamemode:'survival',food:20,health:20}
  const choices=[],moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=body.pos.map((value,i)=>value+(i===1?0:.5))
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{},async ({options})=>{
    choices.push(options.map(option=>option.direction))
    return 0
  })
  for (const x of [18,19,20,21,0]) {
    state.pos=[x+.5,64,.5]
    await a.refresh()
    if (goal==='leather') assert.equal(await a.food({leather:true}),true)
    else assert.equal(await a.explore(undefined,goal==='wood'?{seekWood:true}:{seekUnvisited:true}),true)
  }
  assert.equal(choices.at(-1).some(([x])=>x===1),false)
  assert.equal(Math.hypot(moves.at(-1)[0],moves.at(-1)[2]),18)
})

for (const surface of ['air','short_grass']) test(`在 ${surface} 的安全站位短程拾取原木，以背包入账为准`, async () => {
  const logPos = [1,64,0]
  const start = {pos:[0.5,64,0.5],health:20,food:20,ready:true,alive:true,dimension:'overworld'}
  const dropped = {id:19,item:'spruce_logx1',pos:[1.5,64,0.5]}
  let dug = false
  let logs = 0
  const calls = []
  const api = {
    async call(name,body) {
      if (name === 'status') return start
      if (name === 'inventory') return {items:[{name:'spruce_log',count:logs}]}
      if (name === 'find_blocks') return {blocks:[{name:'spruce_log',pos:logPos}]}
      if (name === 'get_block') return {
        name:body.pos.join(',') === logPos.join(',') ? (dug ? surface : 'spruce_log') :
          body.pos[1]<64 ? 'stone' : 'air',
      }
      if (name === 'get_entities') return {entities:body.types.includes('item') && dug && logs===0 ? [dropped] : []}
      calls.push([name,body])
      if (name === 'dig') {
        dug = true
        return {gained:{}}
      }
      if (name === 'move_to') {
        logs++
        start.pos = dropped.pos
        return {pos:start.pos}
      }
      assert.fail(name)
    }
  }
  const a = actions(api,{},() => {},() => {})
  await a.refresh()
  assert.equal(await a.gather('wood'),true)
  assert.equal(calls[0][1].collect,false)
  assert.deepEqual(calls[1][1].pos,logPos)
  assert.equal(calls[1][1].timeout,1600)
  assert.equal(a.count('spruce_log'),1)
})

for (const timedOut of [false,true]) test(timedOut
  ? '接近原木收到超时回执但实际前进时，保留进展并继续观察'
  : '远处原木先限时接近，位置仍在挖掘距离外时不触发长时间自动寻路', async () => {
  const pos=[160,95,-360]
  const status={ready:true,alive:true,dimension:'overworld',pos:[189.8,96,-364],health:20,food:20}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[{name:'oak_log',pos}]}
    if (name==='get_block') return {name:'oak_log'}
    if (name==='move_to') {
      moves.push(body)
      status.pos=[180,95,-361]
      if (timedOut) throw Object.assign(Error('限时接近'),{code:'timeout'})
      return {pos:status.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood'),false)
  assert.deepEqual(moves,[{pos,range:3.5,timeout:2400,allow_partial:true,stop_on:['hurt','death']}])
})

test('几何距离近但被石壁挡住的原木，不会直接发起挖掘', async () => {
  const pos=[2,64,0]
  const status={ready:true,alive:true,dimension:'overworld',pos:[.5,64,.5],health:20,food:20}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[{name:'oak_log',pos}]}
    if (name==='get_block') {
      const [x,,z]=body.pos
      return {name:body.pos.join(',')===pos.join(',')?'oak_log':x===1&&z===0?'stone':'air'}
    }
    if (name==='move_to') {
      moves.push(body)
      return {interrupted_by:'hurt'}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.gather('wood'),{code:'movement_interrupted'})
  assert.deepEqual(moves.map(move=>move.pos),[pos])
})

for (const fastWoodApproach of [false,true]) test(`原木坐标寻路超时后，走到核实可站立且够得到原木的侧边（分批 ${fastWoodApproach}）`, async () => {
  const pos=[4,67,0], stand=[3,65,0]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],health:20,food:20}
  const actionsTaken=[]
  let harvested=false
  let readsInFlight=0, peakReads=0
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:harvested?[{name:'oak_log',count:1}]:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[{name:'oak_log',pos}]}
    if (name==='get_block') {
      readsInFlight++
      peakReads=Math.max(peakReads,readsInFlight)
      await new Promise(resolve=>setImmediate(resolve))
      readsInFlight--
      const [x,y,z]=body.pos
      return {name:body.pos.join(',')===pos.join(',')?'oak_log':x===3 && y===64 && z===0?'stone':'air'}
    }
    if (name==='move_to') {
      actionsTaken.push(body.pos)
      if (body.pos===pos) throw Object.assign(Error('限时接近'),{code:'timeout'})
      state.pos=[3.5,65,.5]
      return {pos:state.pos}
    }
    if (name==='dig') {
      actionsTaken.push(body.pos)
      harvested=true
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{},undefined,{fastWoodApproach})
  await a.refresh()
  assert.equal(await a.gather('wood'),true)
  assert.deepEqual(actionsTaken,[pos,stand,pos])
  assert.equal(peakReads>3,fastWoodApproach)
})

test('树叶挡住原木时只清理有干燥落脚点的相邻枝叶', async () => {
  const pos=[4,64,0], leaf=[1,65,0]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],health:20,food:20}
  const commands=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[{name:'oak_log',pos}]}
    if (name==='get_block') {
      const key=body.pos.join(',')
      const block=key===pos.join(',')?'oak_log':key===leaf.join(',')?'oak_leaves':
        key==='1,63,0'?'dirt':body.pos[1]===63?'water':'air'
      return {name:block,diggable:block==='oak_leaves'}
    }
    if (name==='move_to' || name==='dig') {
      commands.push([name,body.pos])
      if (name==='move_to') throw Object.assign(Error('被树叶挡住'),{code:'timeout'})
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true}),false)
  assert.deepEqual(commands,[['move_to',pos],['dig',leaf]])
})

test('悬空树干被叶子围住时，从有净空和承重的正下方采木', async () => {
  const target=[-121,71,-100], stand=[-121,68,-100]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',
    pos:[-119.5,68,-98.5],health:20,food:20,held:{name:'stone_axe'}}
  const moves=[]
  let logs=0
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[{name:'stone_axe',count:1},{name:'oak_log',count:logs}]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[{name:'oak_log',pos:target}]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const trunk=x===target[0] && z===target[2]
      return {pos:body.pos,diggable:true,name:y<68?'grass_block':
        trunk && y===71 && !logs?'oak_log':!trunk && y>=70&&y<=72?'oak_leaves':'air'}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      if (body.pos.join()===stand.join()) state.pos=[-120.5,68,-99.5]
      return {pos:state.pos}
    }
    if (name==='dig') {
      assert.deepEqual(body.pos,target)
      assert.equal(Math.floor(state.pos[0]),stand[0])
      logs++
      return {dug:'oak_log'}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood'),true)
  assert.deepEqual(moves,[target,stand])
  assert.equal(a.count('oak_log'),1)
})

test('应急补木遇到悬空树干时换树，避免重复挖同一列更高的原木', async () => {
  const low=[0,68,1], high=[0,69,1], other=[1,64,2]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],health:20,food:20}
  const dug=[]
  let count=0
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:count ? [{name:'oak_log',count}] : []}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[low,high,...(dug.length ? [other] : [])].map(pos=>({name:'oak_log',pos}))}
    if (name==='get_block') return {name:[low,high,other].some(pos=>pos.join()===body.pos.join())?'oak_log':'air'}
    if (name==='dig') {
      dug.push(body.pos)
      if (body.pos.join()===low.join()) throw Object.assign(Error('悬空树干'),{code:'path_not_found'})
      count++
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true,nearby:true}),false)
  assert.equal(await a.gather('wood',{rearmingWood:true,nearby:true}),true)
  assert.deepEqual(dug,[low,other])
})

for (const blockedLog of [false,true]) test(blockedLog
  ? '应急补木连续找到无效近处候选时也能扩大范围'
  : '应急补木的近处搜索连续为空后只在无近敌时扩大范围', async () => {
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,70,.5],health:3,food:17}
  const radii=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') {
      radii.push(body.radius)
      return {blocks:blockedLog?[{name:'oak_log',pos:[3,78,0]}]:[]}
    }
    if (name==='get_block') return {name:'stone',pos:body.pos,diggable:false}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  for (let i=0;i<3;i++) assert.equal(await a.gather('wood',{rearmingWood:true}),false)
  state.nearest_hostile={dist:12,name:'zombie'}
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true}),false)
  delete state.nearest_hostile
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true}),false)
  assert.deepEqual(radii,[16,16,16,16,32])
})

for (const rearmingWood of [true,false]) test(`近处同列原木受阻后换一个位置（应急 ${rearmingWood}）`, async () => {
  const tree=[5,70,0], above=[5,71,0], exit=[6,70,0]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,70,.5],health:20,food:20}
  const moved=[]
  let canLeave=false
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:(canLeave && !rearmingWood ? [tree,above,exit] : [tree,above])
      .map(pos=>({name:'oak_log',pos}))}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const blockName=x===5 && z===0 && (y===70 || y===71) ? 'oak_log' :
        canLeave && x===6 && z===0 && y>=70 ? (rearmingWood ? 'air' : 'oak_log') : 'stone'
      return {name:blockName,pos:body.pos,diggable:false}
    }
    if (name==='move_to') {
      moved.push(body.pos)
      if (!canLeave) throw Object.assign(Error('blocked wood approach'),{code:'path_not_found'})
      state.pos=[rearmingWood ? 6.5 : 2.5,70,.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood}),false)
  canLeave=true
  assert.equal(await a.gather('wood',{rearmingWood}),rearmingWood)
  assert.deepEqual(moved,[tree,exit])
})

test('无可用站位时只清理遮住可达原木的干燥头顶树叶', async () => {
  const tree=[0,73,0], leaf=[0,72,0]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,70,.5],health:20,food:20}
  const dug=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[{name:'spruce_log',pos:tree}]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const name=x!==0 || z!==0 || y<70 ? 'stone' : y===73 ? 'spruce_log' :
        y===72 && !dug.length ? 'spruce_leaves' : 'air'
      return {name,pos:body.pos,diggable:true}
    }
    if (name==='move_to') return {pos:state.pos}
    if (name==='dig') { dug.push(body.pos);return {} }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true}),false)
  assert.deepEqual(dug,[leaf])
})

test('扩大范围找到原木后，下一轮近处扫描为空仍继续接近已核实的原木', async () => {
  const tree=[22,70,0]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,70,.5],health:3,food:17}
  const moves=[],radii=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') {
      radii.push(body.radius)
      return {blocks:body.radius===32?[{name:'spruce_log',pos:tree}]:[]}
    }
    if (name==='get_block') return {name:body.pos.join()===tree.join()?'spruce_log':'stone',pos:body.pos,diggable:false}
    if (name==='move_to') {
      assert.deepEqual(body.pos,tree)
      moves.push(body.pos)
      state.pos=[state.pos[0]+3,70,.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  for (let i=0;i<5;i++) assert.equal(await a.gather('wood',{rearmingWood:true}),false)
  assert.deepEqual(radii,[16,16,16,32,16])
  assert.deepEqual(moves,[tree,tree])
})

test('应急补木反复走到同一个高树脚位后，不再把折返当成新进展', async () => {
  const tree=[5,73,0]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,68,.5],health:20,food:17}
  let attempts=0
  const actor=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[{name:'oak_log',pos:tree}]}
    if (name==='get_block') return {name:body.pos.join()===tree.join()?'oak_log':'stone'}
    if (name==='move_to') {
      assert.deepEqual(body.pos,tree)
      attempts++
      state.pos=[3.5,68,.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  for (let round=0; round<3; round++) {
    state.pos=[.5,68,.5]
    await actor.refresh()
    assert.equal(await actor.gather('wood',{rearmingWood:true}),false)
  }
  assert.equal(attempts,2)
})

test('石崖上补木无路时先走一格同层窄台，避免退回下坡', async () => {
  const origin=[259,76,-315], side=[259,76,-316]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[259.5,76,-314.5],health:15.67,food:17}
  const moves=[]
  const floors=new Set(['259,75,-315','259,75,-316','258,74,-315',
    '260,76,-315','260,77,-315','259,76,-314','259,77,-314'])
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_block') return {name:floors.has(body.pos.join(','))?'stone':'air',pos:body.pos,diggable:true}
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[259.5,76,-315.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true}),true)
  assert.deepEqual(moves,[side])
  assert.equal(a.recentlyLeftStand(origin),true)
})

test('低洼处补木失败且无法上台阶时，尝试低一格的干燥落脚点', async () => {
  const exit=[-1,63,0]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,64,.5],health:20,food:20}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if (x===0 && z===0 && y===63 || x===-1 && z===0 && y===62)
        return {name:'stone',pos:body.pos}
      return {name:'air',pos:body.pos}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[-.5,63,.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true}),true)
  assert.deepEqual(moves,[exit])
})

for (const health of [20,16]) test(`应急补木被困在悬空石上时按落差和血量决定是否下落（${health} 血）`, async () => {
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[.5,97,.5],health,food:20}
  const steps=[]
  const noPath=()=>Object.assign(Error('no path'),{code:'path_not_found'})
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      const floor=z===0 && (x===0 && y===96 || x>=1 && x<=3 && y===81)
      return {name:floor?'stone':'air'}
    }
    if (name==='move_to') throw noPath()
    if (name==='control') {
      steps.push(body)
      return {pos:[1.35,96.4,.5]}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.gather('wood',{rearmingWood:true}),health===20)
  assert.equal(steps.length,health===20?1:0)
  if (steps.length) assert.equal(steps[0].yaw,-Math.PI/2)
})

test('补木上台阶时，虚假的移动成功直接转为已核对的短跳', async () => {
  const initial=[.5,69,.5], landing=[1.5,70,.5]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:initial,health:20,food:20}
  const calls=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:x===1 && y===69 && z===0?'stone':'air'}
    }
    if (name==='move_to') {
      calls.push([name,body.timeout])
      return {pos:initial,dist:1}
    }
    if (name==='control') {
      calls.push([name,body.jump])
      state.pos=landing
      return {pos:landing}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.stair(70,{exploreIfBlocked:false,rearmingWood:true}),true)
  assert.deepEqual(calls,[['move_to',1100],['control',true]])
})

test('官方挖掘仍忙且超过本地时限时主动停止，避免占住下一轮任务', async t => {
  let now=10000, pending=false, cancel
  t.mock.method(Date,'now',()=>now)
  const commands=[]
  const a=actions({async call(name) {
    if (name==='status') return {ready:true,alive:true,dimension:'overworld',pos:[0,64,0],busy:pending?'dig':null}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='dig') {
      pending=true
      now+=9000
      commands.push(name)
      return new Promise((_,reject)=>{cancel=()=>reject(Object.assign(Error('stopped'),{code:'interrupted'}))})
    }
    if (name==='stop') {
      commands.push(name)
      pending=false
      cancel()
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.guardedDig([1,64,0],false),{code:'timeout'})
  assert.deepEqual(commands,['dig','stop'])
})

test('普通探索在低顶凹处失败后，局部脱困仍会走两格到干燥开口', async () => {
  const state={ready:true,alive:true,dimension:'overworld',pos:[193.3,77,-312.5],health:20}
  const exit=[193,77,-311], moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:x===193 && z===-311 && y>=77?'air':'dirt'}
    }
    if (name==='move_to') {
      moves.push([body.pos,body.range])
      if (body.range>0) throw Object.assign(Error('普通寻路失败'),{code:'path_not_found'})
      state.pos=[193.5,77,-310.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.explore(),false)
  assert.equal(await a.explore(undefined,{localExit:true}),true)
  assert.deepEqual(moves,[[exit,1],[exit,0]])
})

test('备粮上坡后短步寻路暂时跳过旧落脚点，过期后可重新使用', async t => {
  const origin=[200,87,-316], step=[200,88,-317], onward=[201,88,-317]
  let now=1000, pos=[200.5,87,-315.5]
  t.mock.method(Date,'now',()=>now)
  const floors=new Set(['200,86,-316','200,87,-317','201,87,-317'])
  const moved=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {pos,ready:true,alive:true,health:20,on_ground:true,dimension:'overworld'}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') return {name:floors.has(body.pos.join(','))?'stone':'air',pos:body.pos}
    if (name==='move_to') {
      moved.push(body.pos)
      pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
      return {pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.stair(88,{toward:[200,88,-370],exploreIfBlocked:false,avoidBacktrack:true}),true)
  await a.refresh()
  assert.equal(await a.explore(undefined,{localExit:true,toward:[200,87,-280]}),true)
  assert.deepEqual(moved,[step,onward])
  now+=91000
  pos=[200.5,88,-316.5]
  await a.refresh()
  assert.equal(await a.explore(undefined,{localExit:true,toward:[200,87,-280]}),true)
  assert.deepEqual(moved,[step,onward,origin])
})

test('朝基地按近处落脚点脱困时，接受有支撑的一格台阶', async () => {
  const state={ready:true,alive:true,dimension:'overworld',pos:[196.5,80,-312.5],health:20}
  const exit=[195,79,-313], moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:x===195 && z===-313 && y>=79?'air':'dirt'}
    }
    if (name==='move_to') {
      moves.push(body.pos)
      state.pos=[195.5,79,-312.5]
      return {pos:state.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.explore(undefined,{localExit:true,toward:[176,86,-370]}),true)
  assert.deepEqual(moves,[exit])
})

for (const [enemy,rearmingWood,distance] of [['creeper',false,5],['zombie',true,7]])
test(`可见 ${enemy} 接近时立即停止正在执行的移动（应急采木=${rearmingWood}）`, async () => {
  const state={pos:[.5,64,.5],ready:true,alive:true,on_ground:true,health:20,dimension:'overworld'}
  const foe={id:4,name:enemy,pos:[.5,64,distance+.5],dist:distance}
  let rejectMove
  const calls=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:body.types.includes(enemy)?[foe]:[]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='move_to') {
      calls.push(name)
      state.busy='move_to'
      state.nearest_hostile=foe
      return new Promise((_,reject)=>{rejectMove=reject})
    }
    if (name==='stop') {
      calls.push(name)
      rejectMove(Object.assign(Error('已交回避险'),{code:'interrupted'}))
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.explore(undefined,{rearmingWood}),{code:'movement_interrupted'})
  assert.deepEqual(calls,['move_to','stop'])
})

for (const [water,enemy] of [[true,'drowned'],[true,null],[false,'skeleton']])
test(water ? `照明途中落水立即停止寻路交给上岸（附近有溺尸=${Boolean(enemy)}）`
  : '无盾低血上坡遇到有视线的远端骷髅，提前停止寻路', async () => {
  const state={pos:[.5,64,.5],ready:true,alive:true,on_ground:true,health:water?20:4.9,dimension:'overworld'}
  const foe={id:6,name:enemy,pos:[.5,64,15.5],dist:15}
  const calls=[]
  let rejectMove
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_block') return {name:!water&&body.pos.join(',')==='1,64,0'?'stone':'air',pos:body.pos}
    if (name==='get_entities') {
      assert.ok(body.types.includes(enemy))
      return {entities:[foe]}
    }
    if (name==='move_to') {
      calls.push(name)
      Object.assign(state,{busy:'move_to',in_water:water,nearest_hostile:enemy ? foe : null})
      return new Promise((_,reject)=>{rejectMove=reject})
    }
    if (name==='stop') {
      calls.push(name)
      rejectMove(Object.assign(Error('交给上岸流程'),{code:'interrupted'}))
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  const move=water?a.moveForLighting([0,64,24],2):a.stair(65,{exploreIfBlocked:false})
  await assert.rejects(move,water ? {code:'movement_interrupted',enteredWater:true} : {code:'movement_interrupted'})
  assert.deepEqual(calls,['move_to','stop'])
})

test('复活后找应急木料只扫描附近，寻路入水立即停止并在上岸后改选', async () => {
  const state={pos:[.5,63,.5],ready:true,alive:true,on_ground:true,health:20,dimension:'overworld'}
  const tree={name:'oak_log',pos:[10,63,0],dist:10}
  const alternate={name:'oak_log',pos:[0,63,12],dist:12}
  const commands=[]
  let rejectMove
  const a=actions({async call(name,body) {
    if (name==='status') return {...state}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') {
      assert.equal(body.radius,16)
      return {blocks:[tree,alternate]}
    }
    if (name==='get_block') return {name:'oak_log',pos:body.pos}
    if (name==='move_to') {
      commands.push([name,body.pos])
      Object.assign(state,{busy:'move_to',in_water:true})
      return new Promise((_,reject)=>{rejectMove=reject})
    }
    if (name==='stop') {
      commands.push([name])
      rejectMove(Object.assign(Error('停止进入水道'),{code:'interrupted'}))
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.ensureSticks(2,{rearmingWood:true}),{code:'movement_interrupted'})
  Object.assign(state,{busy:null,in_water:false,on_ground:false})
  await a.refresh()
  assert.equal(await a.ensureSticks(2,{rearmingWood:true}),false)
  assert.deepEqual(commands,[['move_to',tree.pos],['stop']])
  state.on_ground=true
  await a.refresh()
  await assert.rejects(a.ensureSticks(2,{rearmingWood:true}),{code:'movement_interrupted'})
  assert.deepEqual(commands,[['move_to',tree.pos],['stop'],['move_to',alternate.pos],['stop']])
})

test('探路超时后若发现已接近的苦力怕，不立刻尝试另一条路线', async () => {
  const status={pos:[.5,64,.5],ready:true,alive:true,on_ground:true,health:16,dimension:'overworld'}
  const foe={id:3,name:'creeper',pos:[.5,64,5.3],dist:4.8}
  const moves=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[foe]}
    if (name==='get_block') return {name:body.pos[1]<64?'stone':'air'}
    if (name==='move_to') {
      moves.push(body.pos)
      status.nearest_hostile=foe
      throw Object.assign(Error('探索超时'),{code:'timeout'})
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.explore(),{code:'movement_interrupted'})
  assert.deepEqual(moves,[[8,64,0]])
})

test('刚结束探路就有苦力怕接近，不在原地挖逃生台阶', async () => {
  const from={pos:[.5,64,.5],ready:true,alive:true,on_ground:true,health:16,dimension:'overworld'}
  const creeper={id:3,name:'creeper',pos:[.5,64,5.3]}
  const a=actions({async call(name,body) {
    if (name==='status') return from
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[creeper]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {pos:body.pos,diggable:true,name:y<64 || x===1 && y===64 && z===0?'stone':
        x===1 && y===65 && z===0?'dirt':'air'}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.stair(65,{exploreIfBlocked:false,handSoftOnly:true}),{code:'movement_interrupted'})
})

test('无盾砍树途中苦力怕靠近，用官方 stop 中断挖掘', async () => {
  const pos = [1,64,0]
  const start = {pos:[.5,64,.5],health:20,food:20,ready:true,alive:true,dimension:'overworld'}
  const creeper = {id:3,name:'creeper',pos:[.5,64,7.5]}
  const commands = []
  let mining = false, cancel
  const a = actions({async call(name, body) {
    if (name==='status') return {...start,busy:mining?'dig':null}
    if (name==='inventory') return {items:[]}
    if (name==='find_blocks') return {blocks:[{name:'oak_log',pos}]}
    if (name==='get_block') return {name:body.pos.join(',')===pos.join(',')?'oak_log':'air'}
    if (name==='get_entities') return {entities:mining?[creeper]:[]}
    if (name==='dig') {
      commands.push(name)
      assert.deepEqual(body.stop_on,['hurt','death'])
      mining = true
      return new Promise((_,reject)=>{ cancel=()=>reject(Object.assign(Error('stopped'),{code:'interrupted'})) })
    }
    if (name==='stop') {
      commands.push(name)
      mining=false
      cancel()
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await assert.rejects(a.gather('wood'),{code:'movement_interrupted'})
  assert.deepEqual(commands,['dig','stop'])
})

test('采食物时给不可到达的成熟浆果丛降优先级，改采可够到的作物', async () => {
  const far=[141,65,418], near=[139,59,395]
  const state={ready:true,alive:true,on_ground:true,dimension:'overworld',pos:[138.5,59,394.5],food:20,health:20}
  let scans=0
  const moved=[], harvested=[]
  const a=actions({async call(name,body) {
    if (name==='status') return state
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:(scans++?[far]:[far,near]).map(pos=>({pos,name:'sweet_berry_bush'}))}
    if (name==='get_block') return body.pos.join(',')===near.join(',')?
      {name:'sweet_berry_bush',mature:true}:{name:'air'}
    if (name==='move_to') {
      moved.push(body)
      throw Object.assign(Error('洞里没有通往地表浆果的路'),{code:'path_not_found'})
    }
    if (name==='dig') {harvested.push(body.pos); return {}}
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({stock:8,exploreIfMissing:false}),true)
  assert.equal(await a.food({stock:8,exploreIfMissing:false}),false)
  assert.deepEqual(moved,[{pos:far,range:3,timeout:2400,allow_partial:false,stop_on:['hurt','death']}])
  assert.deepEqual(harvested,[near])
})

for (const wornIron of [false,true]) test(wornIron ?
  '铁镐低耐久时，用还有余量的石镐挖返程台阶' :
  '补给找不到步行路径时，在干燥低槽挖一格上行台阶', async () => {
  const start = {ready: true, alive: true, dimension: 'overworld', health: 20, food: 16,
    on_ground: true, pos: [0.5, 64, 0.5], held: {name: wornIron?'iron_pickaxe':'stone_pickaxe'}}
  const dug = [], moved = [], equipped=[]
  const items=[{name:'stone_pickaxe',count:1,durability_used:70}]
  if (wornIron) items.push({name:'iron_pickaxe',count:1,durability_used:235})
  const a = actions({async call(name, body) {
    if (name === 'status') return start
    if (name === 'inventory') return {items}
    if (name === 'get_entities') return {entities: []}
    if (name === 'find_blocks') return {blocks: []}
    if (name === 'equip') {
      equipped.push(body.item)
      start.held={name:body.item}
      return {held:start.held}
    }
    if (name === 'get_block') {
      const [x, y, z] = body.pos
      const air = z === 0 && (x === 0 && y >= 64 || x === 1 && y >= 66)
      return {pos: body.pos, name: air ? 'air' : 'stone', diggable: !air}
    }
    if (name === 'dig') {
      dug.push(body.pos)
      return {}
    }
    assert.equal(name, 'move_to')
    moved.push(body.pos)
    start.pos = [1.5, 65, 0.5]
    return {pos: start.pos}
  }}, {}, () => {}, () => {})
  await a.refresh()
  assert.equal(await a.food(), true)
  assert.deepEqual(dug, [[1, 65, 0]])
  assert.deepEqual(moved, [[1, 65, 0]])
  assert.deepEqual(equipped,wornIron?['stone_pickaxe']:[])
})

for (const [name,rawFood,deep] of [
  ['备粮时离开一格站位，先核实浅水路线和干岸',false,false],
  ['缺燃料采木时也能沿已核实的浅水离开',true,false],
  ['即使找到干岸，水路会淹没头部时也不主动进入',true,true],
]) test(name, async () => {
  const status={ready:true,alive:true,on_ground:true,dimension:'overworld',health:20,food:20,
    pos:[.5,64,.5],in_water:false}
  const input=[]
  const a=actions({async call(name,body) {
    if (name==='status') return {...status}
    if (name==='inventory') return {items:rawFood ? [{name:'beef',count:1}] : []}
    if (name==='get_entities') return {entities:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      if (x===0 && z===0) return {name:y<64?'grass_block':'air'}
      if (x===6 && z===0) return {name:y<64?'stone':'air'}
      if (x>=1 && x<=5 && z===0 || x===-1 && z===0 || x===0 && z===1) {
        if (y<64) return {name:'stone'}
        return {name:y<=(deep ? 66 : 64)?'water':'air'}
      }
      return {name:'air'}
    }
    if (name==='control') {
      input.push(body)
      if (input.length===1) Object.assign(status,{pos:[1.5,64.2,.5],in_water:true,on_ground:false})
      else Object.assign(status,{pos:[6.5,64,.5],in_water:false,on_ground:true})
      return {pos:status.pos}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({stock:8}),true)
  assert.deepEqual(a.here(),deep?[0,64,0]:[6,64,0])
  assert.equal(input.length,deep?0:2)
})

test('备粮时困在桦树冠，确认下方有落脚点后才移除脚下树叶', async () => {
  const origin = [.5,79,.5]
  const status = {pos:origin,ready:true,alive:true,on_ground:true,dimension:'overworld',health:20,food:20}
  let lower = 'lava'
  let floorY = 77
  let threats = []
  const digs = []
  const a = actions({async call(name,body) {
    if (name==='status') return status
    if (name==='inventory') return {items:[]}
    if (name==='get_entities') return {entities:body.types.includes('hostile')?threats:[]}
    if (name==='find_blocks') return {blocks:[]}
    if (name==='get_block') {
      const [x,y,z] = body.pos
      return {name:x===0 && z===0 ? (y===78?'birch_leaves':y===floorY?lower:'air') : 'air',diggable:true}
    }
    if (name==='dig') {
      digs.push(body.pos)
      status.pos = [.5,floorY+1,.5]
      return {}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  await a.food({stock:8})
  assert.deepEqual(digs,[])
  lower = 'birch_leaves'
  await a.food({stock:8})
  assert.deepEqual(digs,[[0,78,0]])
  assert.deepEqual(a.here(),[0,78,0])

  floorY = 73
  lower = 'grass_block'
  status.pos = origin
  status.health = 10
  await a.refresh()
  await a.food({stock:8})
  assert.equal(digs.length,1)
  status.health = 20
  threats = [{id:2,name:'zombie',pos:[.5,74,6.5]}]
  await a.refresh()
  await a.food({stock:8})
  assert.equal(digs.length,1)
  threats = []
  await a.food({stock:8})
  assert.deepEqual(a.here(),[0,74,0])
})

test('AIA 拒绝越界选择，HTTP 鉴权失败时不把响应正文写入日志', async () => {
  const { createNmoPlanner } = require('../agent/nmo-planner')
  const obs = { options: [{}, {}] },
    model = { LLM_API_KEY: 'mock-credential', LLM_MODEL: 'mock-model' }
  assert.equal(createNmoPlanner({}), null)
  assert.throws(() => createNmoPlanner({ ...model, LLM_BASE_URL: 'https://invalid.example/v1' }), /官方/)
  for (const reply of [
    Response.json({ choices: [{ message: { content: '{"choice":99}' } }] }),
    new Response('private-provider-details', { status: 403 }),
  ]) {
    const lines = []
    const choose = createNmoPlanner(model, { log: (s) => lines.push(s), request: async () => reply })
    assert.equal(await choose(obs), null)
    assert.ok(lines[0].includes('继续本地流程'))
    assert.ok(!lines[0].includes('private-provider-details'))
  }
})

test('照明寻路失败时，移动兜底跳过刚刚离开的落脚点',async()=>{
  const {createMovement}=require('../agent/nmo-movement')
  const target=[144,75,420], old=[183,79,434], other=[182,79,435]
  let pos=[182.6,79,434.5], first=true
  const attempts=[]
  const move=createMovement(async(name,body)=>{
    if (name==='status') return {ready:true,alive:true,health:20,dimension:'overworld',on_ground:true,pos}
    if (name==='get_block') {
      const [x,y,z]=body.pos
      return {name:y===78 && (x===183&&z===434 || x===182&&z===435)?'stone':'air'}
    }
    assert.equal(name,'move_to')
    attempts.push(body.pos)
    if (first) {first=false;throw Object.assign(Error('No path'),{code:'path_not_found'})}
    pos=[body.pos[0]+.5,body.pos[1],body.pos[2]+.5]
    return {pos}
  })
  await move(target,2,{skipDetour:stand=>stand.join(',')===old.join(',')})
  assert.deepEqual(attempts,[target,other,target])
})

test('赛事移动回执与服务器实际坐标不符时不宣告到达',async()=>{
  const {createMovement}=require('../agent/nmo-movement')
  const move=createMovement(async(name)=>{
    if(name==='status')return {pos:[0.5,64,0.5],ready:true,alive:true,health:20,dimension:'overworld',on_ground:false}
    if(name==='move_to')return {pos:[8.5,64,.5]}
    assert.fail(name)
  })
  await assert.rejects(move([8,64,0],0),{code:'path_not_found'})
})


test('日常补给在深矿找不到本地食物时沿已走脚位返程',async t=>{
  const start=[0,35,0], previous=[0,36,1]
  const fixture=scenario({stone_sword:1})
  const {a,m}=fixture
  Object.assign(a.status,{dimension:'overworld',on_ground:true,food:14,pos:start})
  a.here=()=>a.status.pos
  a.food=async options=>{
    assert.deepEqual(options,{exploreIfMissing:false})
    return false
  }
  a.block=async ([,y])=>({name:y<previous[1]?'stone':'air'})
  a.call=async (name,body)=>{
    assert.equal(name,'move_to')
    assert.deepEqual(body.pos,previous)
    a.status.pos=previous
    return {pos:previous}
  }
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nmo-deep-food-'))
  const journal=path.join(dir,'timeline.jsonl')
  const existing=process.env.MC_NMO_RETURN_JOURNAL
  t.after(()=>{
    if(existing===undefined) delete process.env.MC_NMO_RETURN_JOURNAL
    else process.env.MC_NMO_RETURN_JOURNAL=existing
    fs.rmSync(dir,{recursive:true,force:true})
  })
  fs.writeFileSync(journal,[previous,start].map(pos=>JSON.stringify({kind:'status',pos})).join(String.fromCharCode(10)))
  process.env.MC_NMO_RETURN_JOURNAL=journal
  assert.equal(await fixture.next(),'缺少口粮，沿已走矿道出洞')
  assert.deepEqual(a.here(),previous)
  assert.ok(m.foodSupplyReturn.returnTrail)
})

for (const shield of [false,true]) test(`夜间补装备时，饱食 16 的 Bot 留在矿道采铁（盾牌 ${shield}）`,async()=>{
  const start=[0,35,0]
  const f=scenario({stone_pickaxe:2,stone_sword:1,stone_axe:1,spruce_planks:12,stick:6,coal:4,torch:12})
  Object.assign(f.m,{unlocked:true,hutSkipped:true,ironRecovery:'pending',surface:[0,70,0],foodSupplyReturn:{}})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,food:16,health:17,pos:start,time_of_day:16000})
  f.a.here=()=>start
  if (shield) f.a.inventory.offhand={name:'shield',count:1}
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async ([,y])=>({name:y<35?'stone':'air',block_light:15})
  f.a.food=async()=>assert.fail('夜间应留在矿道，等白天再去地面找食物')
  assert.equal(await f.next(),'find_iron')
  assert.deepEqual(f.operations,[['gather','iron']])
  assert.equal(f.m.foodSupplyReturn,undefined)
})

test('后期失装时用首个铁锭补盾，开局仍给铁镐留铁',async()=>{
  for (const rebuilding of [false,true]) {
    const f=scenario({stone_pickaxe:1,stone_sword:1,stone_axe:1,iron_ingot:1,spruce_planks:16,stick:6,coal:32,torch:12})
    if (rebuilding) Object.assign(f.m,{ironRecovery:'pending',diamondArmorReached:true})
    Object.assign(f.a.status,{dimension:'overworld',on_ground:true})
    f.a.has=name=>f.a.count(name)>0
    assert.equal(strategy(f.a,f.m).gear.nextIronUpgrade().item,rebuilding?'shield':'iron_pickaxe')
    const next=await f.next()
    assert.equal(next,rebuilding?'制作 shield':'find_iron')
    assert.ok(f.operations.some(([operation,item])=>rebuilding ? operation==='craft' && item==='shield' :
      operation==='gather' && item==='iron'))
  }
})

for (const night of [false,true]) test(`后期失装回到地面时，先预留做盾的木材再下矿（夜间 ${night}）`,async()=>{
  const f=scenario({stone_pickaxe:1,stone_sword:1,stone_axe:1,stick:4,oak_planks:2,coal:4,torch:12})
  Object.assign(f.m,{unlocked:true,hutSkipped:true,ironRecovery:'pending',diamondArmorReached:true,openingWoodStocked:true})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,time_of_day:night?16000:4000})
  f.a.has=name=>f.a.count(name)>0
  f.a.block=async ([,y])=>({name:y>=66?'stone':'air'})
  assert.equal(await f.next(),night?'在地下掩护中等天亮':'下矿前备足盾牌和工作台用木材')
  assert.deepEqual(f.operations,night?[]:[['gather','wood']])
})

test('补给返程跨过 Y60 后仍只走矿道，核实地表之后才找食物',async t=>{
  const start=[-55,61,37], exit=[-54,62,38]
  const f=scenario({stone_sword:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,food:14,pos:start})
  Object.assign(f.m,{surface:[-1,70,7],foodSupplyReturn:{returnTrail:{points:[exit,start],cursor:1}}})
  f.a.here=()=>f.a.status.pos
  f.a.block=async ([x,y,z])=>{
    if (x===start[0] && z===start[2]) return {name:y===60 || y>=63?'stone':'air'}
    return {name:y===61?'grass_block':'air'}
  }
  f.a.call=async (name,body)=>{
    assert.equal(name,'move_to')
    assert.deepEqual(body.pos,exit)
    f.a.status.pos=exit
    return {pos:exit}
  }
  f.a.explore=async()=>assert.fail('不可在未核实出洞时随机探索')
  f.a.food=async()=>{assert.deepEqual(f.a.here(),exit); f.operations.push('搜食')}
  const prior=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='recorded-route-already-loaded'
  t.after(()=>prior===undefined ? delete process.env.MC_NMO_RETURN_JOURNAL : process.env.MC_NMO_RETURN_JOURNAL=prior)
  assert.equal(await f.next(),'缺少口粮，沿已走矿道出洞')
  assert.ok(f.m.foodSupplyReturn)
  assert.deepEqual(f.operations,[])
  assert.equal(await f.next(),'补给食物')
  assert.equal(f.m.foodSupplyReturn,undefined)
  assert.deepEqual(f.operations,['搜食'])
})

test('浅层露天坑旁只有有顶的矿道时，仍保留返程且不开启搜食',async t=>{
  const origin=[0,62,0]
  const f=scenario({stone_sword:1})
  Object.assign(f.a.status,{dimension:'overworld',on_ground:true,food:14,pos:origin})
  Object.assign(f.m,{surface:[0,70,0],foodSupplyReturn:{returnTrail:{points:[origin],cursor:0}}})
  f.a.here=()=>origin
  f.a.block=async ([x,y,z])=>({
    name: (x===0 && z===0) || (x===-1 && z===0) ? (y<=61 || x===-1 && y>=64?'stone':'air') : 'stone',
  })
  f.a.stair=async()=>false
  f.a.food=async()=>assert.fail('露天坑尚无通向地表的落脚点')
  f.a.explore=async()=>assert.fail('返程无路时保持出口任务')
  t.mock.method(fs,'readFileSync',()=>assert.fail('当前返程已读取脚位'))
  const before=process.env.MC_NMO_RETURN_JOURNAL
  process.env.MC_NMO_RETURN_JOURNAL='recorded-route-already-loaded'
  t.after(()=>before===undefined ? delete process.env.MC_NMO_RETURN_JOURNAL : process.env.MC_NMO_RETURN_JOURNAL=before)
  assert.equal(await f.next(),'缺少口粮，沿已走矿道出洞')
  assert.ok(f.m.foodSupplyReturn)
})

test('地下补给略过相差多个岩层的地面动物和作物，保留同层食物',async()=>{
  const status={ready:true,alive:true,on_ground:true,dimension:'overworld',health:16,food:14,pos:[-52.5,35,35.5]}
  const operations=[]
  let localChicken=true
  const a=actions({async call(name,body){
    if(name==='status') return status
    if(name==='inventory') return {items:[{name:'stone_sword',count:1}]}
    if(name==='get_entities') return {entities:body.types.includes('item') ? [] : [
      {id:1,name:'cow',pos:[-60.5,65,57.2],dist:38},
      {id:2,name:'chicken',pos:[-52.5,34,36.5],dist:2}
    ].filter(animal=>localChicken || animal.id!==2)}
    if(name==='find_blocks') return {blocks:[{name:'sweet_berry_bush',pos:[-53,65,35]}]}
    if(name==='attack') {
      operations.push(body.entity_id)
      return {hits:1,killed:true}
    }
    assert.fail('不应朝地表寻路：'+name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.food({exploreIfMissing:false}),true)
  localChicken=false
  assert.equal(await a.food({exploreIfMissing:false}),false)
  assert.deepEqual(operations,[2])
})

for (const surface of ['air','moss_carpet']) test(`矿物掉在苔藓洞穴时可以确认拾取（${surface}）`,async()=>{
  const status={ready:true,alive:true,on_ground:true,dimension:'overworld',health:16,food:17,pos:[0.5,20,0.5]}
  const target=[1,20,0]
  const items=[{name:'stone_pickaxe',count:1}]
  const a=actions({async call(name,body){
    if (name==='status') return status
    if (name==='inventory') return {items}
    if (name==='get_entities') return {entities:body.types.includes('item') ?
      [{id:1,name:'item',item:'raw_ironx4',pos:[1.5,20.1,.5]}] : []}
    if (name==='get_block') return {name:body.pos[1]===19?'moss_block':
      body.pos.every((value,i)=>value===target[i])?surface:'air'}
    if (name==='move_to') {
      assert.deepEqual(body.pos,target)
      items.push({name:'raw_iron',count:4})
      return {pos:[1.5,20,.5]}
    }
    assert.fail(name)
  }},{},()=>{},()=>{})
  await a.refresh()
  assert.equal(await a.recoverValuableDrops({names:['raw_iron'],quick:true,preferStand:true}),true)
  assert.equal(a.count('raw_iron'),4)
})

test('矿道批量读取正确解码负坐标，遮盖格回退逐格检查',async()=>{
  const requests=[]
  const origin=[-16,64,0]
  const hiddenIndex=(5*16+8)*16+8
  const api={call:async (name,body)=>{
    requests.push([name,body])
    if (name==='get_section') {
      assert.deepEqual(body,{cx:-1,cy:4,cz:0,encoding:'flat'})
      const data=Array(4096).fill(0)
      data[hiddenIndex]=1
      return {encoding:'flat',order:'yzx',origin,data,palette:['stone','occluded']}
    }
    assert.equal(name,'get_block')
    assert.deepEqual(body.pos,[-8,69,8])
    return {name:'lava'}
  }}
  const a=actions(api,{},()=>{},()=>{},undefined,{batchTerrain:true})
  assert.equal(await a.unsafePassage([[-8,68,8]]),true)
  assert.deepEqual(requests.map(([name])=>name),['get_section','get_block'])
})
