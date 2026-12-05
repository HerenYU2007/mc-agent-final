const { AIR, add, dist } = require('./nmo-actions')
const { clearBucketSight, fillBucket } = require('./nmo-water-bucket')

const sides = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]
const stone = /^(?:obsidian|stone|cobblestone|deepslate|cobbled_deepslate|andesite|diorite|granite|tuff|calcite|sandstone|basalt|blackstone|bedrock)$/
const solid = b => stone.test(b.name) && String(b.properties?.waterlogged) !== 'true'
const source = (b, fluid) => b.name === fluid && Number(b.properties?.level) === 0
const safe = s => s.dimension === 'overworld' && s.health >= 16 && s.on_ground && !s.in_lava && !s.on_fire &&
  !s.submerged && !(s.nearest_hostile?.dist <= 8)
const canMine = a => /^(?:diamond|netherite)_pickaxe$/.test(a.tool('pickaxe') || '')
const retryAt = new WeakMap()

async function contained(read,pit) {
  return (await Promise.all([...sides,[0,-1,0]].map(dir=>read(add(pit,dir))))).every(solid)
}

async function standingSpace(read,stand) {
  const [floor,feet,head]=await Promise.all([[0,-1,0],[0,0,0],[0,1,0]].map(dir=>read(add(stand,dir))))
  return solid(floor) && AIR.has(feet.name) && AIR.has(head.name)
}

async function visible(a,read,feet,target,aimHeight) {
  const eye=add(feet,[0,1.62,0]), aim=add(target,[.5,aimHeight,.5])
  return dist(feet,target)<=3.4 && dist(eye,aim)<=4.5 && clearBucketSight(a,eye,aim,read)
}

async function findPit(a) {
  const cache=new Map()
  const read=p=>{
    const key=p.join(',')
    if (!cache.has(key)) cache.set(key,a.block(p))
    return cache.get(key)
  }
  const origin=a.here(), queue=[{stand:origin,path:[]}], seen=new Set([origin.join(',')])
  for (const {stand,path} of queue) {
    if (!await standingSpace(read,stand)) continue
    const feet=path.length ? add(stand,[.5,0,.5]) : a.status.pos
    for (const dir of sides) {
      const mouth=add(stand,dir), pit=add(mouth,[0,-1,0])
      if (!AIR.has((await read(pit)).name) || !AIR.has((await read(mouth)).name) ||
          !await contained(read,pit) || !await visible(a,read,feet,pit,-.01)) continue
      for (const offset of sides) {
        const water=add(mouth,offset)
        if (dist(water,stand)===0 || !AIR.has((await read(water)).name) ||
            !await visible(a,read,feet,water,-.01) || !await visible(a,read,feet,water,.85)) continue
        return {pit,water,stand,path}
      }
    }
    if (path.length>=4) continue
    for (const dir of sides) {
      const next=add(stand,dir), key=next.join(',')
      if (seen.has(key)) continue
      seen.add(key)
      queue.push({stand:next,path:[...path,next]})
    }
  }
}

async function castLastObsidian(a,n,save,log) {
  let job=n.lastObsidianCast
  const close=()=>{
    delete n.lastObsidianCast
    retryAt.set(a,Date.now()+15000)
    save()
  }
  if (a.count('obsidian')!==13 || !n.lavaAdvancement || n.table || n.portal || !canMine(a)) {
    if (job?.stage==='mine' && a.count('obsidian')>=14) close()
    return
  }
  if (!safe(a.status)) return
  const read=p=>a.block(p)
  if (!job) {
    if (a.status.in_water || !a.count('lava_bucket') || !a.count('water_bucket') ||
        Date.now()<(retryAt.get(a)||0)) return
    const site=await findPit(a)
    if (!site) { retryAt.set(a,Date.now()+10000); return }
    if (site.path.length) {
      await a.move(site.path[0],0)
      return '从干地接近最后一块黑曜石的铸坑'
    }
    job=n.lastObsidianCast={pit:site.pit,water:site.water,stand:site.stand,stage:'lava',
      lavaBefore:a.count('lava_bucket'),waterBefore:a.count('water_bucket'),until:Date.now()+45000}
    save()
  }
  const {pit,water,stand}=job
  if (job.unexpectedTarget || dist(a.here(),stand)>3 || !await contained(read,pit)) return
  const [cell,waterCell]=await Promise.all([read(pit),read(water)])
  if (source(waterCell,'water') && cell.name==='obsidian') {
    if (!await fillBucket(a,log,{source:water,radius:4,moveLimit:1})) return '核对铸坑取水站位'
    return '收回冷却最后一块黑曜石的水'
  }
  if (job.stage==='mine' && AIR.has(cell.name)) {
    await a.recoverValuableDrops?.({target:pit,names:['obsidian']})
    if (a.count('obsidian')>=14 || Date.now()>job.until) close()
    return '拾取铸坑里最后一块黑曜石'
  }
  if (a.status.in_water) return '等待铸坑流水退去'
  if (!await standingSpace(read,stand)) return
  if (dist(a.here(),stand)!==0) {
    await a.move(stand,0)
    return '回到已核实的铸坑站位'
  }
  if (cell.name==='obsidian' && a.count('water_bucket')>=job.waterBefore) {
    if (!await visible(a,read,a.status.pos,pit,.5)) return
    job.stage='mine'
    save()
    await a.equip(a.tool('pickaxe'))
    await a.call('dig',{pos:pit,collect:true,timeout:20000,stop_on:['hurt','death']})
    await a.refresh()
    if (a.count('obsidian')>=14) close()
    return '采收铸坑里最后一块黑曜石'
  }
  const pouringLava=job.stage==='lava' && AIR.has(cell.name) && a.count('lava_bucket')===job.lavaBefore
  const pouringWater=source(cell,'lava') && a.count('lava_bucket')===job.lavaBefore-1 &&
    a.count('water_bucket')===job.waterBefore && AIR.has(waterCell.name)
  if (!pouringLava && !pouringWater) {
    if (Date.now()>job.until) {
      if (AIR.has(cell.name) && AIR.has(waterCell.name) && a.count('lava_bucket')===job.lavaBefore) close()
      return
    }
    return '等待铸坑转化并核对桶'
  }
  const target=pouringLava?pit:water, item=pouringLava?'lava_bucket':'water_bucket'
  if (!AIR.has((await read(add(pit,[0,1,0]))).name) || !AIR.has(waterCell.name) ||
      !await visible(a,read,a.status.pos,target,-.01)) return
  job.stage=pouringLava?'lava_sent':'water'
  save()
  const receipt=await a.call('interact',{item,pos:target,stop_on:['hurt','death']})
  await a.refresh()
  if (receipt.target && dist(receipt.target,target)!==0) {
    job.unexpectedTarget=receipt.target
    save()
    log('官方桶交互目标与铸坑不符，保留现场坐标 '+receipt.target.join(','))
    return
  }
  return pouringLava?'在封闭石坑倒入最后一桶岩浆':'从石坑侧面放水冷却岩浆'
}

module.exports={castLastObsidian}
