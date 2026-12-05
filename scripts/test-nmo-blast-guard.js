const test = require('node:test')
const assert = require('node:assert/strict')
const { planBlastGuard } = require('../agent/nmo-emergency-cover')

const status = {pos:[81.42,21,-1.96],health:20,on_ground:true,offhand:{name:'shield'}}
const foe = (name,pos) => ({
  name, pos, dist:Math.hypot(...pos.map((coordinate,index)=>coordinate-status.pos[index])),
})

test('留在引爆范围外的苦力怕不触发原地举盾策略', () => {
  const acrossLedge = foe('creeper',[88.11,20,-4.50])
  assert.equal(planBlastGuard(status,[acrossLedge]),undefined)
})

test('贴近的苦力怕仍可举盾，同侧两只也能防御', () => {
  const close = foe('creeper',[83.7,21,-2.05])
  const sameSide = foe('creeper',[84,21,-2.6])
  assert.equal(planBlastGuard(status,[close]).mixed,false)
  assert.equal(planBlastGuard(status,[close,sameSide]).mixed,false)
})
