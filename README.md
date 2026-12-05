<h1 align="center">Minecraft 生存 Agent</h1>

<p align="center"><strong>NMO Harness 赛道 · 最终提交</strong></p>

<p align="center">
  <img alt="Minecraft Java 1.21.11" src="https://img.shields.io/badge/Minecraft_Java-1.21.11-4C8C4A?style=flat-square">
  <img alt="Node.js 22.9+" src="https://img.shields.io/badge/Node.js-22.9%2B-417E38?style=flat-square">
  <img alt="赛事官方 HTTP API" src="https://img.shields.io/badge/NMO-HTTP_API-1F6FEB?style=flat-square">
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#工程设计">工程设计</a> ·
  <a href="#生存路线">生存路线</a> ·
  <a href="#复现与验收">复现与验收</a> ·
  <a href="#项目历程">项目历程</a>
</p>

Bot 根据角色状态、地形、背包和成就进度推进生存任务。移动、采掘、合成、交互和战斗均通过赛事官方 HTTP API 执行。启用 AIA 后，模型可从候选任务、目标和战术中选择，脚本在执行前核对条件。

![Agent 从读取状态、选择行动到通过官方 API 执行的流程图](docs/images/agent-workflow.svg)

## 工程设计

| 层级 | 处理内容 | 代码入口 |
| --- | --- | --- |
| **观察与调度** | 读取实际位置、背包和进度，按当前状态生成下一步候选 | [生存入口](agent/nmo-survival.js) |
| **候选决策** | 在脚本给出的候选中选择目标或战术。模型不可用时由脚本继续推进 | [AIA 规划器](agent/nmo-planner.js) |
| **执行与确认** | 经官方 API 发出动作，读取位置、方块状态或背包变化来确认结果 | [动作模块](agent/nmo-actions.js) |
| **中断与恢复** | 受到威胁时切换防御或撤离，恢复行动后重新观察。持久化保存任务进度和仓储记录 | [防御模块](agent/nmo-defense.js) · [仓储记录](agent/storage-ledger.js) |

## 快速开始

准备 **Node.js 22.9 或更新版本**以及赛事 API 账号或有效 Token。以下命令在仓库根目录运行。

**1. 获取项目并安装依赖**

```sh
git clone https://github.com/HerenYU2007/mc-agent-final.git
cd mc-agent-final
npm ci
```

**2. 创建本机配置**

<details open>
<summary>Windows PowerShell</summary>

```powershell
Copy-Item .env.example .env
```

</details>

<details>
<summary>macOS 或 Linux</summary>

```sh
cp .env.example .env
```

</details>

在 `.env` 填写 `MC_AGENT_USERNAME` 和 `MC_AGENT_PASSWORD`，或填写已有的 `MC_AGENT_TOKEN`。要启用 AIA，再填写 `LLM_API_KEY` 和 `LLM_MODEL`。

**3. 启动**

```sh
npm run nmo:survival
```

Bot 确认角色就绪且处于生存模式后开始行动。终端显示当前阶段、模型选择和已确认的动作。按 `Ctrl+C` 正常停止。

> [!TIP]
> 首次联调可先运行 `npm run nmo:workbench`。它会验证会话、采木和合成，确认工作台进入背包后退出。

## 配置

| 环境变量 | 说明 |
| --- | --- |
| `MC_AGENT_API_URL` | 官方 API 基础地址，包含 `/api/v1`。远程地址使用 HTTPS，本机回环可用 HTTP |
| `MC_AGENT_USERNAME`、`MC_AGENT_PASSWORD` | 用赛事账号创建会话 |
| `MC_AGENT_TOKEN` | 复用已有会话。填写后优先使用 Token |
| `LLM_API_KEY`、`LLM_MODEL` | 可选的 AIA 凭据和可用模型名。留空时采用脚本规则 |
| `LLM_MAX_CALLS` | 可选的模型请求次数上限 |
| `MC_NMO_WORLD`、`MC_NMO_STATE_PATH` | 世界标签和可选状态文件路径 |
| `MC_NMO_LATE_STAGES` | 示例配置为 `1`，启用附魔、下界和后续成就流程 |
| `MC_NMO_ARMOR_AFTER_CHEST` | 设为 `1`，堡垒取物返程后继续储存材料、补镐和制作下界合金护甲 |
| `MC_NMO_RETURN_JOURNAL` | 可选，指定该世界的行进记录文件，用于重走已走过的通道 |

进度默认保存在用户目录的 `.mc-agent/nmo/`。重启后，程序核对当前世界和实际背包再接续任务。换地图时使用新的世界标签，多档并行时给每档独立的状态文件。凭据保存在本机环境或 Git 忽略的 `.env` 中。

## 生存路线

![开局装备、基地补给、附魔与传送门、下界探索四个阶段](docs/images/survival-route.svg)

| 阶段 | Bot 的行动 |
| --- | --- |
| **开局装备** | 采木、制作工作台和工具，采煤炼铁，补齐铁镐、盾牌、武器与护甲 |
| **矿物准备** | 采集钻石和青金石，通过背包增量确认掉落物入包 |
| **基地与维护** | 记录基地、工作站和储物容器，准备食物和照明，按局势决定是否建小屋 |
| **成就探索** | 准备附魔台和下界门，进下界后优先获取一块远古残骸，再按地形、已知目标和装备决定后续行动 |

探索结构时，Bot 通过官方 `find_blocks` 搜索自身周围最多 128 格的指定方块。试炼密室搜铜块、铜格栅、试炼刷怪笼和宝库，下界要塞搜下界砖、砖楼梯和砖栅栏，堡垒遗迹搜磨制黑石砖、裂纹磨制黑石砖和镶金黑石。命中方块后才生成候选位置，最终按服务器返回的成就判定。

下界行进采用封闭隧道。Bot 只对官方 `find_blocks` 返回并重新确认的远古残骸动镐。官方成就确认进入堡垒遗迹后，Bot 用 `find_blocks` 定位附近的底层箱子，从下方接近，取出升级模板、下界合金锭和碎片，再沿去程记录返回。

回到主世界后，护甲流程先核对战利品入箱，再制作一把新的钻石镐。新镐入包后开始累计 14 颗钻石，用于复制两次模板。最后通过锻造台升级装备，并核对对应成就。

危险会打断采矿和施工。遇到落差或液体时，Bot 会检查其他安全落脚点。矿洞遇到夹击且有时间开挖时，会尝试挖入侧壁并封口。阵亡后优先回收掉落装备，必要时重新补装。

## 复现与验收

安装依赖后，可以直接运行本地自动化测试。实机验收应在自己的练习服或本地服上进行，并连接赛事官方 API。

| 验收范围 | 命令 | 如何确认 |
| --- | --- | --- |
| **快速回归** | `node --test scripts/test-nmo-workbench.js scripts/test-nmo-corpse-recovery.js scripts/test-storage-ledger.js` | 通过测试用例核对合成、动作中断后的状态恢复、装备回收和跨世界仓储隔离 |
| **完整回归** | `npm test` | 在终端查看测试统计，确认失败数为零 |
| **实机会话与合成** | `npm run nmo:workbench` | 用空背包测试采木、合成并核对工作台入包，程序随后退出 |
| **持续生存** | `npm run nmo:survival` | 在日志中核对阶段切换、位置、装备和物资变化。配置 AIA 后还能查看模型选择和 Token 用量 |

<details>
<summary><strong>代码导航</strong></summary>

| 文件 | 职责 |
| --- | --- |
| [`agent/nmo-survival.js`](agent/nmo-survival.js) | 生存主循环、装备与补给、状态恢复 |
| [`agent/nmo-actions.js`](agent/nmo-actions.js) | 采矿、移动、战斗撤离和动作确认 |
| [`agent/nmo-planner.js`](agent/nmo-planner.js) | AIA 候选选择和用量记录 |
| [`agent/nmo-full-route.js`](agent/nmo-full-route.js) | 附魔、下界和后续成就 |
| [`scripts/`](scripts/) · [`blueprints/`](blueprints/) | 回归测试与建筑蓝图 |

</details>

## 项目历程

| 时间（2026 年） | 阶段 | 当时完成的内容 |
| --- | --- | --- |
| **11 月 18–19 日** | 生存原型 | 实现装备更换、食物补给和死亡回收。拆分移动、战斗、建造等模块，验证补给站施工和断线续建 |
| **11 月 22 日** | 赛事接口与模型 | 用官方 API 验证从空背包采木到合成工作台，接入熔炼、基地模块和可选 AIA 决策 |
| **11 月 24–27 日** | 扩展生存路线 | 增加防御与撤离处理，接入附魔台、下界传送门、下界探索、酿药和返程阶段 |
| **12 月 1–3 日** | 联调与容错 | 补充后续成就候选，复测矿洞撤离、掉落回收和失装重建 |
| **12 月 4 日** | 整理提交版 | 建立独立交付仓库，整理依赖、运行配置、自动化测试和项目文档 |
| **12 月 5 日** | 下界往返与锻造 | 接入封闭隧道、堡垒箱底取物、返程存箱及钻石镐补给。合金护甲升级流程在独立测试服完成验收 |

[赛事官方 API 文档](https://github.com/Zyzzyva0381/mc-agent-api/blob/main/docs/API.md)
