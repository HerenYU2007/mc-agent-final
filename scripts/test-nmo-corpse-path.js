const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const {recoverAlongRecordedPath} = require('../agent/nmo-corpse-path')

function fixture(t, {
  blocked = new Map(), start = [2,84,0], later = [], finalControls = [],
  trail = [[31,84,0],[32,83,0],[35,79,0],[36,73,0],[34,66,0],[32,56,0],
    [24,46,0],[18,38,0],[13,33,0],[9,27,0],[4,21,0]],
} = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'nmo-corpse-route-'))
  t.after(()=>fs.rmSync(temp,{recursive:true}))
  const journal = path.join(temp,'timeline.jsonl')
  const death = Date.now()
  const record = (pos, time) => JSON.stringify({kind:'status',dimension:'overworld',pos,time:new Date(time).toISOString()})
  const spacing=Math.min(4000,Math.floor(115000/trail.length))
  const controls=finalControls.map((result,index)=>JSON.stringify({kind:'action', endpoint:'control',
    result,time:new Date(death-1000+index*100).toISOString()}))
  fs.writeFileSync(journal,[...trail.map((point,i)=>record(point,death - 120000 + i * spacing)),...controls,
    record(start,death + 25000), ...later.map((point,i)=>record(point,death + 30000 + i*4000))].join('\n'))
  const landings = new Set([...trail,...later].map(([x,y,z])=>[x,y-1,z].join(',')))
  let origin = start
  const moved = []
  const messages = []
  const a = {
    status:{dimension:'overworld'},
    here:()=>origin,
    block:async point=>({name:blocked.get(point.join(',')) || (landings.has(point.join(','))?'stone':'air')}),
  }
  const m = {death,recovery:trail.at(-1),recoveryDimension:'overworld'}
  const options = {journal, advance:async point=>{ moved.push(point); origin=point; return true },
    log:message=>messages.push(message)}
  return {a,m,options,moved,messages}
}

for (const matching of [true,false]) test(`外部坐标即使与掉落点一致也使用自身轨迹（${matching}）`, async t => {
  const reported=[[6,87,0],[16,84,0],[24,70,0],[21,54,0],[13,38,0],[4,21,0]]
  const {a,m,options,moved}=fixture(t,{later:reported})
  options.routeReport=(matching ? reported : [...reported.slice(0,-1),[1,25,0]]).map(point=>point.join(',')).join(';')
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[31,84,0]])
})

test('经过外部路线附近时仍沿死亡前的行进记录返回', async t=>{
  const reported=[[30,85,4],[21,74,5],[17,60,2],[12,44,0],[7,33,0],[4,21,0]]
  const {a,m,options,moved}=fixture(t,{later:reported})
  options.routeReport=reported.map(point=>point.join(',')).join(';')
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[31,84,0]])
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.equal(moved.length,2)
  assert.ok([[32,83,0],[35,79,0],[36,73,0]].some(p=>p.join(',')===moved[1].join(',')))
})

test('地表在死亡点正上方时先回到有效的矿道入口，再沿死亡前轨迹下行', async t=>{
  const {a,m,options,moved,messages} = fixture(t)
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[31,84,0]])
  assert.equal(messages.length,1)
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[31,84,0],[35,79,0]])
})

test('矿道入口已经变成岩浆时，跳过该格并选择其余已知脚位', async t=>{
  const {a,m,options,moved} = fixture(t,{blocked:new Map([['31,84,0','lava']])})
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[32,83,0]])
})

for (const onGround of [true,false]) test(`死亡前短控制与低层轨迹断点仍能接回旧矿道（落地=${onGround}）`, async t=>{
  const trail=[[31,84,0],[32,83,0],[35,79,0],[36,67,0],[37,52,0],[38,34,0],[39,25,0]]
  const finalControls=[
    {pos:[39.4,24,3],on_ground:onGround,in_water:false},
    {pos:[39.4,23,6],on_ground:true,in_water:true},
  ]
  const {a,m,options,moved}=fixture(t,{trail,finalControls})
  m.recovery=[39,24,8]
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[31,84,0]])
})

test('保留原装备掉落点时，后续死亡前绕走的路线不会进入回收路径', async t=>{
  const later = [[4,84,0],[15,80,0],[20,65,0],[21,50,0],[19,35,0],[10,28,0],[5,22,0]]
  const {a,m,options,moved} = fixture(t,{later})
  m.recoveryTrailAt = m.death
  m.death += 70000
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[31,84,0]])
})

test('复活点旁有旧探索轨迹时，优先接入合理距离内较晚经过的矿道入口', async t=>{
  const start=[0,84,0]
  const old=Array.from({length:12},(_,index)=>[1+index%3,84,Math.floor(index/3)])
  const recent=Array.from({length:36},(_,index)=>[19+index%3,84,Math.floor(index/3)-4])
  const trail=[...old,...recent,[22,78,8],[25,65,10],[31,53,13],[38,42,18]]
  const {a,m,options,moved}=fixture(t,{start,trail})
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.ok(moved[0][0]>=19)
})

test('跳过屋顶封闭的低处脚位，选择较晚经过的露天下坡入口', async t=>{
  const start=[0,84,0]
  const old=[[1,84,0],[5,84,0],[10,84,0],[15,80,0]]
  const lower=Array.from({length:20},(_,index)=>[20+index%4,70,Math.floor(index/4)])
  const trail=[...old,...lower,[24,61,6],[26,47,9],[29,31,10]]
  const {a,m,options,moved}=fixture(t,{start,trail,blocked:new Map([['23,74,4','stone']])})
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[22,70,4]])
})

test('高处地表装备回收优先从同层接入，避免先下到河谷', async t=>{
  const start=[0,84,0]
  const old=[[3,84,0],[5,84,0],[10,84,0],[15,80,0]]
  const valley=Array.from({length:20},(_,index)=>[22+index%4,70,Math.floor(index/4)])
  const trail=[...old,...valley,[26,77,6],[31,87,8],[38,98,9],[45,107,10]]
  const {a,m,options,moved}=fixture(t,{start,trail})
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[3,84,0]])
})

for (const y of [62,106]) test(`远处掉落点没有拉近时，暂时让出旧轨迹给直接寻路（Y${y}）`, async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const start=[0,67,0]
  const trail=y===106 ?
    [[1,67,0],[10,67,0],[15,76,0],[20,85,0],[30,96,0],[46,y,0]] :
    [[1,67,0],[10,67,0],[17,66,0],[26,66,0],[36,65,0],[46,y,0]]
  const {a,m,options,moved}=fixture(t,{start,trail})
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  const prior=moved.length
  now+=12500
  assert.equal(await recoverAlongRecordedPath(a,m,options),false)
  assert.equal(moved.length,prior)
})

test('地表续跑优先走 E 档开放入口，不尝试穿到封顶矿道深处', async t=>{
  const {a,m,options,moved} = fixture(t,{
    blocked:new Map([['46,82,10','stone'],['46,84,10','stone'],['21,87,19','stone']]),
    start:[79,84,-2],
    trail:[[20,87,15],[21,85,19],[30,79,22],[46,78,10],[53,70,11],[63,55,11],
      [70,40,8],[78,29,2],[81,21,-2]],
  })
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[20,87,15]])
})

test('远处河岸掉落点与当前高度接近时，也能接回已走的地表路线', async t=>{
  const {a,m,options,moved} = fixture(t,{
    start:[123,73,411],
    trail:[[123,74,420],[120,72,430],[118,68,441],[112,64,454],[114,62,460]],
  })
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[123,74,420]])
})

test('回收同层露天死亡点时跳过先前采矿的低处路段', async t=>{
  const {a,m,options,moved}=fixture(t,{
    start:[0,68,0],
    trail:[[2,68,0],[8,59,0],[13,51,0],[23,54,0],[30,59,0],
      [34,66,0],[38,67,0],[46,67,0]],
  })
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(moved,[[34,66,0]])
})

test('原路线的近处几段都无路时，从可达的更后方记录继续回收', async t=>{
  const start=[0,64,0]
  const trail=[[0,64,0],[3,64,0],[6,64,0],[8,64,0],[18,56,0],[21,56,0],[26,54,0],[34,52,0],[43,52,0]]
  const {a,m,options,moved}=fixture(t,{start,trail})
  const advance=options.advance
  const tried=[]
  options.advance=async point=>{
    tried.push(point)
    if (point[0]<18) throw Object.assign(Error('旧段受阻'),{code:'path_not_found'})
    return advance(point)
  }
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(tried,[[8,64,0],[6,64,0],[3,64,0],[18,56,0]])
  assert.deepEqual(moved,[[18,56,0]])
})

test('寻路超时并把 Bot 带离目标时，按新脚位重选并暂时跳过失败点', async t=>{
  const start=[0,64,0]
  const trail=[[0,64,0],[3,64,0],[6,64,0],[8,64,0],[18,56,0],[27,55,0],[43,52,0]]
  const {a,m,options}=fixture(t,{start,trail})
  const tried=[]
  let position=start
  a.here=()=>position
  options.advance=async point=>{
    tried.push(point)
    if (point[0]===8) {
      position=[-4,64,0]
      throw Object.assign(Error('寻路超时'),{code:'timeout'})
    }
    position=point
  }
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(tried,[[8,64,0]])
  assert.equal(await recoverAlongRecordedPath(a,m,options),true)
  assert.deepEqual(tried,[[8,64,0],[3,64,0]])
})
