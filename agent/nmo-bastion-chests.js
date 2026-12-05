'use strict'

const tunnel=require('./nmo-nether-tunnel')
const template='netherite_upgrade_smithing_template'
const air=b=>['air','cave_air','void_air'].includes(b.name)
const distance=(p,q)=>Math.hypot(...p.map((v,i)=>v-q[i]))
const same=(p,q)=>p.every((v,i)=>v===q[i])

async function step(a,state,center,save,log) {
  if(a.status.dimension!=='the_nether' || !a.status.on_ground || a.status.in_lava || a.status.on_fire)
    return '等待安全落脚后从底部接近箱子'
  if(!state.boxes) {
    const hits=await a.call('find_blocks',{types:['chest'],radius:64,limit:256})
    const boxes=hits.blocks.filter(b=>b.name==='chest' && Math.hypot(b.pos[0]-center[0],b.pos[2]-center[2])<=48 &&
      Math.abs(b.pos[1]-center[1])<=56).sort((u,v)=>u.pos[1]-v.pos[1] || distance(u.pos,center)-distance(v.pos,center))
    if(boxes.length<2) {
      const approach=[center[0],center[1]-4,center[2]]
      const moved=distance(a.here(),approach)>2 && await tunnel.toward(a,approach)
      state.misses=moved?0:(state.misses || 0)+1
      if (state.misses>=3) {
        state.unavailable=true
        save()
        return '当前堡垒区域未定位到两个箱子，重新选择搜索位置'
      }
      return '靠近堡垒底层，等待官方接口确认两个箱子'
    }
    state.boxes=boxes.slice(0,2).map(b=>({pos:b.pos,deposited:[]}))
    save()
    log('官方确认底层箱子 '+JSON.stringify(state.boxes.map(b=>b.pos)))
  }
  const box=state.boxes.find(b=>!b.done)
  if(!box) return '已完成底层两个箱子的取物'
  const [x,y,z]=box.pos, stand=[x,y-3,z], hatch=[x,y-1,z]
  if(!same(a.here(),stand)) {
    await tunnel.toward(a,stand)
    return '沿封闭隧道前往箱底 '+box.pos.join(',')
  }
  const target={pos:box.pos}
  if((await a.block(box.pos)).name!=='chest') return '箱子状态已改变，等待复核'
  const cap=await a.block(hatch)
  if(!air(cap)) {
    for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const side=[x+dx,y-1,z+dz],block=await a.block(side)
      if(tunnel.lining(block)) continue
      if(!air(block) && block.name!=='lava') return '箱底侧壁不牢，暂缓打开'
      const item=tunnel.materials.find(id=>a.count(id))
      if(!item) return '等待箱底封堵材料'
      await a.call('place',{item,pos:side,stop_on:['hurt','death']})
      if(!tunnel.lining(await a.block(side))) return '等待确认箱底封堵'
    }
    const foundation=['gold_block','gilded_blackstone','chiseled_polished_blackstone',
      'polished_blackstone_brick_slab','polished_blackstone_slab','blackstone_slab','magma_block']
    if(!tunnel.excavate(cap) && !foundation.includes(cap.name)) return '暂缓开采箱底支撑 '+cap.name
    log('从下方安全打开箱底支撑 '+cap.name+' '+hatch.join(','))
    await a.call('dig',{pos:hatch,tool:a.tool('pickaxe'),collect:false,stop_on:['hurt','death']})
    if(!air(await a.block(hatch))) return '等待确认箱底开口'
  }
  const view=await a.call('window/view',{target})
  const contents=view.sections?.container
  if(!Array.isArray(contents)) return '等待服务器确认箱子界面'
  if(!box.contents) {
    box.contents=contents.map(({name,count})=>({name,count}))
    save()
    log('已从下方读取箱子 '+box.pos.join(',')+' '+JSON.stringify(box.contents))
  }
  const available=contents.filter(i=>!box.deposited.includes(i.name))
  const item=available.find(i=>i.name===template)||available.find(i=>i.name==='netherite_ingot')||
    available.find(i=>i.name==='netherite_scrap')||available[0]
  if(!item) {box.done=true;save();return '已核实箱内战利品取完'}
  const before=a.count(item.name)
  try {
    await a.call('window/act',{target,ops:[{op:'take',from:'container',item:item.name,count:item.count}]})
  } catch(error) {
    if(error.code!=='inventory_full') throw error
    const junk=['leaf_litter','egg','birch_sapling','gravel','dirt','tuff','feather','tuff_bricks',
      'cracked_polished_blackstone_bricks','polished_blackstone_bricks','nether_bricks','netherrack'].find(id=>
      a.count(id)>(id==='netherrack'?192:0) && !box.contents.some(i=>i.name===id))
    if(!junk) return '保留箱内战利品，等待背包腾出空间'
    if(!box.deposited.includes(junk)) {box.deposited.push(junk);save()}
    await a.call('window/act',{target,ops:[{op:'put',item:junk,to:'container',count:Math.min(a.count(junk),64)}]})
    await a.refresh()
    return '已将杂物存入箱子腾出背包空间'
  }
  await a.refresh()
  if(a.count(item.name)>before)
    log('核实箱子取物 '+box.pos.join(',')+' '+item.name+' +'+(a.count(item.name)-before))
  return '核对箱子取物和背包数量'
}
module.exports={step}
