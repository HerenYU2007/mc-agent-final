const { blocksByName } = require('minecraft-data')('1.21.11')

const sides = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]
const air = new Set(['air','cave_air','void_air'])
const support = name => blocksByName[name]?.boundingBox === 'block' && blocksByName[name].filterLight===15 &&
  !/lava|magma|cactus|gravel|sand$/.test(name)
const add = (a,b) => a.map((value,i)=>value+b[i])
const distance = (a,b) => Math.hypot(...a.map((value,i)=>value-b[i]))
const center = p => add(p,[.5,0,.5])

function planBlastGuard(status, foes) {
  if (status.offhand?.name !== 'shield' || !status.on_ground || status.in_water || status.in_lava) return
  const creepers = foes.filter(foe=>foe.name==='creeper' && Math.abs(foe.pos[1]-status.pos[1])<=1.5)
    .sort((a,b)=>a.dist-b.dist)
  if (!creepers.length || creepers[0].dist>3.5 || 336-(status.offhand.durability_used||0)<48) return
  const singleThreat = foes.length===creepers.length && creepers.length<=2
  const primary = creepers[0]
  if (!singleThreat && (status.health<12 ||
      foes.filter(foe=>foe.name!=='creeper' && distance(foe.pos,primary.pos)<3).length<2)) return
  const unit = ({pos})=>{
    const x=pos[0]-status.pos[0], z=pos[2]-status.pos[2]
    const length=Math.max(.01,Math.hypot(x,z))
    return [x/length,z/length]
  }
  const vectors=(singleThreat ? creepers : [primary]).map(unit)
  const direction=vectors.reduce(([x,z],[dx,dz])=>[x+dx,z+dz],[0,0])
  const length=Math.hypot(...direction)
  if (!length) return
  const facing=direction.map(n=>n/length)
  const front = foe => unit(foe).reduce((sum,v,i)=>sum+v*facing[i],0) >= 0.56
  if (!creepers.every(front) || (!singleThreat && foes.some(foe=>foe.dist<=5 && !front(foe)))) return
  return {pos:add(status.pos,[facing[0]*4,1.4,facing[1]*4]), mixed:!singleThreat}
}

function createEmergencyCover({ call, block, count, tool, food, recoverable, log }) {
  let cover, retryAt=0
  async function step(status,foes) {
    const now=Date.now(), origin=status.pos.map(Math.floor)
    if (cover && (cover.dimension!==status.dimension || distance(origin,cover.origin)>1 || !status.alive)) cover=undefined
    if (!status.on_ground || status.in_water || status.in_lava || foes.some(foe=>foe.name==='creeper' && foe.dist<=9)) {
      cover=undefined
      return false
    }
    if (!cover) {
      if (now<retryAt || foes.length<3 || foes.some(foe=>foe.dist<5.5) ||
          Math.abs(status.pos[0]-origin[0]-.5)>.22 || Math.abs(status.pos[2]-origin[2]-.5)>.22) return false
      const roof=foes.some(foe=>foe.name.includes('spider'))
      const materials=tool('pickaxe') ? ['dirt','cobblestone','cobbled_deepslate','stone'] : ['dirt']
      const item=materials.find(name=>count(name)>=(roof?10:8))
      if (!item) return false
      const wallSides=sides.map(dir=>add(origin,dir)).sort((a,b)=>
        Math.min(...foes.map(foe=>distance(center(a),foe.pos)))-Math.min(...foes.map(foe=>distance(center(b),foe.pos))))
      const bases=await Promise.all(wallSides.map(pos=>block(add(pos,[0,-1,0]))))
      if (!bases.every(base=>support(base.name))) return false
      const walls=wallSides.flatMap(base=>[base,add(base,[0,1,0])])
      if (roof) walls.push(add(wallSides[0],[0,2,0]),add(origin,[0,2,0]))
      cover={origin,dimension:status.dimension,item,wallSides,walls,placed:[],until:now+10000}
      log('多怪追击，搭建双层临时围挡')
    }
    try {
      if (!cover.closedAt) {
        if (now>=cover.until) {cover=undefined; retryAt=now+12000; return false}
        for (const pos of cover.walls) {
          const current=await block(pos)
          if (support(current.name)) continue
          if (!air.has(current.name) || !count(cover.item)) {cover=undefined; retryAt=now+12000; return false}
          await call('place',{item:cover.item,pos,stop_on:['hurt','death']})
          if ((await block(pos)).name!==cover.item) return true
          cover.placed.push(pos)
          return true
        }
        cover.closedAt=now
        log('双层围挡的四面均已核验')
      }
      if (status.health<16 && status.food<19 && await food({exploreIfMissing:false,onlyEat:true})) return true
      if (now-cover.closedAt<2500) return true
      if (!cover.exit) {
        const exits=cover.wallSides.filter(base=>[base,add(base,[0,1,0])].every(pos=>
          cover.placed.some(placed=>distance(pos,placed)===0))).map(base=>{
          const outside=add(base,base.map((value,i)=>value-origin[i]))
          return {base,outside,clearance:Math.min(Infinity,...foes.map(foe=>distance(center(outside),foe.pos)))}
        }).sort((a,b)=>b.clearance-a.clearance)
        for (const exit of exits) {
          if (exit.clearance<3) break
          const [floor,body,head]=await Promise.all([-1,0,1].map(y=>block(add(exit.outside,[0,y,0]))))
          if (support(floor.name) && air.has(body.name) && air.has(head.name)) {cover.exit=exit; break}
        }
        if (!cover.exit) return true
      }
      const {base,outside}=cover.exit
      if (foes.some(foe=>distance(center(outside),foe.pos)<3)) {
        delete cover.exit
        return true
      }
      for (const pos of [add(base,[0,1,0]),base]) {
        if ((await block(pos)).name!==cover.item) continue
        await call('dig',{pos,collect:false,stop_on:['hurt','death']})
        return true
      }
      await call('move_to',{pos:outside,range:0,timeout:1800,stop_on:['hurt','death']})
      const actual=await call('status')
      if (!actual.on_ground || actual.dimension!==status.dimension || distance(actual.pos,center(outside))>.65) return true
      cover=undefined
      retryAt=now+10000
      log('从离怪较远的一侧离开临时围挡')
      return true
    } catch (error) {
      if (!recoverable.has(error.code) && !['interrupted','blocked_by_self','occupied','busy'].includes(error.code)) throw error
      if (cover?.closedAt && cover.exit) delete cover.exit
      else {cover=undefined; retryAt=now+12000}
      return true
    }
  }
  return { step, active:()=>Boolean(cover) }
}

module.exports={planBlastGuard,createEmergencyCover}
