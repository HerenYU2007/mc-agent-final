'use strict'
const {dist,add}=require('./nmo-actions')
const {climbBackForSupplies}=require('./nmo-base')
const prizes=['netherite_scrap','netherite_ingot','ancient_debris']
const template='netherite_upgrade_smithing_template'
const parts=[['feet','boots'],['legs','leggings'],['head','helmet'],['chest','chestplate']]
const countIn=(rows,item)=>rows.reduce((n,row)=>n+(row.name===item?row.count:0),0)
const spares=/^(cobblestone|cobbled_deepslate|blackstone|granite|diorite|andesite|gravel|dirt|feather|egg|raw_copper|mossy_cobblestone|nether_bricks)$/
const contents=async(a,pos)=>(await a.call('window/view',{target:{pos}})).sections.container
const transfer=(a,pos,ops)=>a.call('window/act',{target:{pos},ops})
const put=(item,count,to='container')=>({op:'put',item,count,to})
const take=(item,count,from='container')=>({op:'take',item,count,from})

async function approach(a,pos,context){
  if(dist(a.here(),pos)<=3) return true
  await context.advanceOnSurface(pos)
  await a.refresh()
  return dist(a.here(),pos)<=3
}
async function home(a,m,save,context){
  if(a.here()[1]<m.anchor[1]-5){
    await climbBackForSupplies(a,m,save,context.log,{allowLocalSurface:true,minSurfaceY:m.anchor[1]-5})
    return false
  }
  return dist(a.here(),m.anchor)<=8 || approach(a,m.anchor,context)
}
async function utility(a,m,s,item,save,context,siteForTable){
  if(!s[item]){
    const nearby=(await a.find([item],12,12)).filter(b=>dist(b.pos,m.anchor)<=8)
    if(nearby.length){s[item]=nearby[0].pos;save()}
    else {
      if(!a.count(item)){
        if(!(await a.ensurePlanks(item==='chest'?8:4)) || !(await a.station('crafting_table'))) return
        await a.craft(item)
      }
      const site=await siteForTable(a,m.anchor)
      if(!site || !(await approach(a,site.p,context))) return
      if(site.clear) await a.guardedDig(site.p)
      await a.placeAt(item,site.p)
      if((await a.block(site.p)).name===item){s[item]=site.p;save()}
    }
  }
  if(s[item] && await approach(a,s[item],context)) return s[item]
}
async function step(a,m,save,context,siteForTable){
  const s=m.nether.armorUpgrade??={stage:'bank'}
  const next=stage=>{s.stage=stage;save();context.log('合金护甲阶段 '+stage)}
  if(s.stage==='done') return '已确认残骸裹身进度'
  if(s.stage==='diamonds'){
    if(a.count('netherrack')<2 && (!s.lastRackCheck || Date.now()-s.lastRackCheck>60000)){
      s.lastRackCheck=Date.now();save()
      if(a.inventory.empty_slots===0) await a.clearBackpack()
      if(await a.recoverValuableDrops({names:['netherrack'],preferStand:true})){
        await a.refresh();context.log('已回收模板复制材料，下界岩 '+a.count('netherrack'))
        return '保留模板所需的下界岩'
      }
    }
    if(a.count('diamond')>=s.diamondGoal){s.minedTotal=a.count('diamond')-s.startDiamonds;next('home');return '钻石已足，沿矿道返回基地'}
    if(a.inventory.empty_slots===0 && !a.count('diamond')) await a.clearBackpack()
    await a.gather('diamond',{officialGold:true})
    return '下矿采钻 '+(a.count('diamond')-s.startDiamonds)+'/14'
  }
  if(s.stage==='home'){
    if(await home(a,m,save,context)) next('smith')
    return '带回复制模板所需的钻石'
  }
  if(s.stage==='bank'){
    if(!await home(a,m,save,context)) return '携带战利品返回主世界基地'
    if(!s.chest && a.inventory.empty_slots<4){
      const barrel=add(m.anchor,[-2,0,1])
      if(!await approach(a,barrel,context))return '靠近基地库存桶，腾出制作箱子的空间'
      if((await a.block(barrel)).name==='barrel'){
        const stacks=a.inventory.items.filter(i=>spares.test(i.name) || ['cracked_polished_blackstone_bricks','polished_blackstone_bricks','white_wool','brown_wool','magma_cream'].includes(i.name))
        if(stacks.length){
          await transfer(a,barrel,[put(stacks[0].name,stacks[0].count)])
          return '将普通材料存入基地木桶，为制作箱子腾出空间'
        }
      }
    }
    const pos=await utility(a,m,s,'chest',save,context,siteForTable)
    if(!pos) return '准备基地储物箱'
    const rows=await contents(a,pos)
    if(!s.deposit){s.deposit=Object.fromEntries(prizes.map(i=>[i,countIn(rows,i)+a.count(i)]));save()}
    const ops=prizes.filter(i=>a.count(i)).map(i=>put(i,a.count(i)))
    if(ops.length){await transfer(a,pos,ops);await a.refresh()}
    const after=ops.length?await contents(a,pos):rows
    if(prizes.every(i=>!a.count(i) && countIn(after,i)>=s.deposit[i])){
      context.log('已核实基地箱 '+pos+' '+JSON.stringify(s.deposit));next('pick')
    }
    return '将碎片、合金锭和远古残骸全部存箱'
  }
  if(s.stage==='pick'){
    if(s.pickBefore!==undefined && a.count('diamond_pickaxe')>s.pickBefore){
      s.startDiamonds=a.count('diamond');s.diamondGoal=s.startDiamonds+14;next('diamonds');return '新钻石镐已入包，开始采钻'
    }
    if(a.inventory.empty_slots<5){
      const row=a.inventory.items.find(i=>spares.test(i.name))
      if(row && await approach(a,s.chest,context)){
        await transfer(a,s.chest,[put(row.name,row.count)]);return '将多余物资存箱，为采钻腾出空间'
      }
    }
    if(a.count('diamond')<3){
      const barrel=add(m.anchor,[-2,0,1])
      if(!await approach(a,barrel,context)) return '走向基地钻石储备'
      if(!await a.takeStored('diamond',3,20)){await a.gather('diamond',{officialGold:true});return '补齐制作新镐的三颗钻石'}
    }
    if(!await a.ensureSticks(2) || !await a.station('crafting_table')) return '准备工作台和镐柄'
    s.pickBefore=a.count('diamond_pickaxe');save()
    await a.craft('diamond_pickaxe')
    return '已合成新的钻石镐'
  }
  const remaining=parts.filter(([slot,type])=>a.inventory.armor?.[slot]?.name!=='netherite_'+type)
  if(!remaining.length){
    const result=await a.call('advancements',{ids:['minecraft:nether/netherite_armor'],status:'completed',include_recipes:false})
    if(result.advancements?.some(x=>x.id.split(':').pop()==='nether/netherite_armor')){
      s.advancement='minecraft:nether/netherite_armor';s.completed=new Date().toISOString();next('done')
    }
    return '核对官方残骸裹身进度'
  }
  const [slot,type]=remaining[0],equipSlot=slot==='chest'?'torso':slot
  const product='netherite_'+type,base='diamond_'+type
  if(a.count(product)){await a.equip(product,equipSlot);return '穿上 '+product}
  if(a.count(template)<remaining.length){
    if(!a.count('netherrack') && !await a.takeStored('netherrack',1))
      return '等待基地可用的下界岩复制材料'
    if(await a.station('crafting_table')) await a.craft(template)
    return '用七颗钻石和下界岩复制升级模板'
  }
  if(a.count('netherite_ingot')<remaining.length){
    if(!await approach(a,s.chest,context)) return '到战利品箱领取锻造材料'
    const rows=await contents(a,s.chest)
    const withdrawals=prizes.filter(i=>countIn(rows,i)>0).map(i=>take(i,countIn(rows,i)))
    if(withdrawals.length){await transfer(a,s.chest,withdrawals);return '取出本次合金升级的库存材料'}
    if(a.count('netherite_scrap')<4){
      if(!a.count('coal')){if(!await a.takeStored('coal',1)){await a.gather('coal',{officialGold:true});return '为熔炼残骸取煤'}}
      await a.smelt('ancient_debris','coal',2);return '熔炼远古残骸并收取碎片'
    }
    if(!await a.station('crafting_table')) return '准备工作台'
    if(a.count('gold_ingot')<4) await a.craft('gold_ingot')
    else await a.craft('netherite_ingot')
    return '合成第四块下界合金锭'
  }
  if(!s.smithing_table && !a.count('smithing_table') && a.count('iron_ingot')<2){
    if(!await a.takeStored('iron_ingot',2)){
      if(!a.count('raw_iron') && !m.furnaceLoaded) await a.gather('iron',{officialGold:true})
      else await a.smelt('raw_iron','coal',2)
    }
    return '准备锻造台的两块铁锭'
  }
  const table=await utility(a,m,s,'smithing_table',save,context,siteForTable)
  if(!table) return '在基地合成并放置锻造台'
  if(!a.count(base)){
    if(a.inventory.armor?.[slot]?.name!==base) return '核对钻石护甲库存 '+base
    const spare=a.inventory.items.find(i=>i.name.endsWith('_'+type) && i.name!==base)
    if(!spare){
      if(!await a.station('crafting_table')) return '准备替换护甲的工作台'
      if(a.count('gold_ingot')<({helmet:5,chestplate:8,leggings:7,boots:4})[type]) await a.craft('gold_ingot')
      else await a.craft('golden_'+type)
      return '备好换装时使用的护甲'
    }
    await a.equip(spare.name,equipSlot)
    await a.refresh()
  }
  await transfer(a,table,[put(template,1,'template'),put(base,1,'base'),put('netherite_ingot',1,'addition'),{op:'take',from:'output'}])
  await a.refresh()
  if(a.count(product)) await a.equip(product,equipSlot)
  return '锻造并穿戴 '+product
}
module.exports={step}
