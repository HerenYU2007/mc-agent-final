const test = require('node:test')
const assert = require('node:assert/strict')
const { actions } = require('../agent/nmo-actions')

for (const outcome of ['throw-hurt','receipt-hurt','throw-cancel','receipt-cancel']) {
  test('撤离出口受伤或主动中断后的路线选择 '+outcome, async () => {
    const origin=[53.5,72,-8.5], exit=[53,73,-6]
    const shooter={id:17,name:'skeleton',pos:[53.5,72,-15.5],dist:7}
    const state={ready:true,alive:true,dimension:'overworld',health:7,food:17,
      pos:origin,on_ground:true,nearest_hostile:shooter}
    const exits=[]
    const a=actions({async call(action,body) {
      if (action==='status') return {...state}
      if (action==='inventory') return {items:[],offhand:{name:'shield'}}
      if (action==='events') return {last_seq:1,events:[{type:'hurt',source:'arrow',t:Date.now()}]}
      if (action==='get_entities') return {entities:body.types.includes('hostile')?[shooter]:[]}
      if (action==='get_block') {
        const [x,y,z]=body.pos
        const corridor=x===53 && z>=-9 && z<=-6
        const sideExit=z===-9 && x>=46 && x<=53
        return {name:(corridor || sideExit) && y===(z===-6 ? 72 : 71)?'stone':'air'}
      }
      if (action==='move_to') {
        exits.push(body.pos)
        if (exits.length!==1) return {pos:state.pos}
        assert.deepEqual(body.pos,exit)
        assert.equal(body.timeout,1305)
        if (outcome.endsWith('hurt')) state.health=5.5
        if (outcome.startsWith('receipt')) return {interrupted_by:outcome.endsWith('hurt')?'hurt':'stop',pos:state.pos}
        throw Object.assign(Error('interrupted'),{code:'interrupted'})
      }
      if (['posture','look','control'].includes(action)) return {pos:state.pos}
      assert.fail(action)
    }},{},()=>{},()=>{})
    await a.refresh()
    assert.equal(await a.safety(),true)
    await a.refresh()
    assert.equal(await a.safety(),true)
    assert.ok(exits.length>=2,'second attempt must choose a walkable exit')
    assert.deepEqual(exits[1],outcome.endsWith('hurt')?[46,72,-9]:exit)
  })
}
