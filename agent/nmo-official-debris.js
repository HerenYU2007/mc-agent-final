'use strict'

const tunnel=require('./nmo-nether-tunnel')
const distance=(p,q)=>Math.hypot(...p.map((v,i)=>v-q[i]))
const same=(p,q)=>p.every((v,i)=>v===q[i])
const pickup=new WeakMap()
const lastReport=new WeakMap()
async function listed(a,radius) {
  const result=await a.call('find_blocks',{types:['ancient_debris'],radius,limit:48})
  return result.blocks.filter(b=>b.name==='ancient_debris' && Array.isArray(b.pos) &&
    b.pos.length===3 && b.pos.every(Number.isInteger)).map(b=>b.pos)
}

async function step(a,log) {
  const pick=a.tool('pickaxe')
  if (!['diamond_pickaxe','netherite_pickaxe'].includes(pick)) return '等待能采集远古残骸的镐'
  const pos=a.here(),drop=pickup.get(a)
  if(drop) {
    if(a.count('ancient_debris')<=drop.before && Date.now()-drop.time<6000) {
      if(!same(pos,drop.pos)) await tunnel.toward(a,drop.pos)
      await a.refresh()
      return '在已封好的矿道内等待残骸入包'
    }
    pickup.delete(a)
  }
  const sites=(await listed(a,128)).sort((x,y)=>distance(x,pos)-distance(y,pos))
  const target=sites[0]
  if (!target) {
    const direction=pos[1]>16 ? [pos[0]+1,pos[1]-1,pos[2]] : [pos[0]+1,pos[1],pos[2]]
    await tunnel.toward(a,direction)
    return '在封闭隧道内换位置，等待官方残骸搜索结果'
  }
  const before=a.count('ancient_debris')
  const confirm=async q=>(await listed(a,6)).some(hit=>same(q,hit))
  const reasons=[]
  const moved=await tunnel.toward(a,target,{ore:target,confirm,report:r=>reasons.push(r),onMined:q=>pickup.set(a,{pos:q,before,time:Date.now()})})
  if(!moved && Date.now()-(lastReport.get(a)||0)>30000) {
    log('矿道选路 '+JSON.stringify({pos,target,onGround:a.status.on_ground,reasons}))
    lastReport.set(a,Date.now())
  }
  await a.refresh()
  if(a.count('ancient_debris')>before) {
    log('官方 find_blocks 确认的远古残骸已入包 '+target.join(','))
    return '已从封闭隧道拾取远古残骸'
  }
  return moved?'沿封闭隧道接近官方残骸矿点':'核实隧道支撑、材料和残骸矿点'
}
module.exports={step}
