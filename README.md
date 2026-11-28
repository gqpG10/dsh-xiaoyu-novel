# 小鱼创作台 · dsh-xiaoyu-novel

[中文](README.md) | [English](README.en.md)

> 一支替你守稿的笔。

小鱼创作台是 **DSH（DeepSeek Harness）** 里的网文创作辅助插件。装上之后，你的 AI 主助手不再是一个什么都聊的对话框，而是一位**网文主编**：它带大纲师、写手、去 AI 味师、审校、设定管理员、素材调研员六个帮手，一起把一部长篇从选题写到完结。

整本书就是工作区里的一个 `novel/` 目录——纯 markdown 与 YAML，没有数据库，没有 API 层，没有迁移。想查「所有还没回收的伏笔」，就是 grep 一行的事。

**版本**：3.25.3 ｜ **许可**：MIT ｜ **运行时依赖**：零 ｜ **兼容**：Windows / macOS / Linux / Android 上的 DSH Web

> 本项目由 [dsh-maoying（毛颖创作台）](https://github.com/lifangjin/dsh-maoying) 更改而来 —— 书稿结构、主编 + 帮手分工、创作台面板的形态都源自那里；小鱼在它之后把帮手扩到六个、加重了去 AI 味门禁与体检体系。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [安装](#安装)
- [五分钟上手](#五分钟上手)
- [创作台面板](#创作台面板)
- [写作流程](#写作流程)
- [命令行](#命令行)
- [novel/ 目录结构](#novel-目录结构)
- [技能包](#技能包)
- [语言风格档位](#语言风格档位)
- [质量工具](#质量工具)
- [更新与国内加速](#更新与国内加速)
- [常见问题](#常见问题)
- [名字与致谢](#名字与致谢)

---

## 它解决什么问题

用 AI 写长篇，卡人的从来不是「写不出一章」，而是这几件事：

| 痛点 | 小鱼的解法 |
|---|---|
| 写到第 80 章，AI 忘了前面埋的伏笔 | **伏笔状态机**：埋设 → 推进 → 回收/弃用，每条记章节号与预期回收章，账本随时查 |
| 角色今天黑眼睛明天红头发 | **连续性体检**：角色卡属性与正文描述自动比对，时间线倒流自动报错 |
| 设定写了几十页，写手从来不看 | **活设定集**：设定被引用就打时间戳，按最近使用排序，没人用的自动沉底 |
| 每章像流水线生成的 | **逐章去 AI 味门禁**：人味指数不到线就打回重写，五项检测器视角逐条卡 |
| 动笔就跑偏，章尾没钩子 | **章节蓝图**：先写小目标/冲突转折/章尾钩子，三填齐才准开写 |
| 读者不知道的事，正文提前泄底 | **信息差警戒**：读者未知的伏笔，正文、对话、心理活动一律禁提 |
| 发出去被平台拦 | **合规体检**：三级敏感词库（拒绝级/风险级/提示级）逐章扫描 |
| 不知道现在什么题材火 | **题材雷达**：番茄公开榜单聚合成题材排行，断网也有上次快照 |

---

## 安装

### 方式一：面板导入（推荐）

1. 从 [Releases](https://github.com/gqpG10/dsh-xiaoyu-novel/releases) 下载最新的 `dsh-xiaoyu-novel-x.y.z.zip`
2. 在 DSH 里执行 `dsha-plugin import <zip 路径>`
3. 重启 DSH Web

### 方式二：命令行

```bash
dsha-plugin import ./dsh-xiaoyu-novel-3.25.1.zip
```

装好后，左侧栏面板列表会出现**小鱼创作台**，点开即用。

---

## 五分钟上手

```bash
# 1. 建一本书（在工作区里生成 novel/ 目录，九个面全部就位）
xiaoyu-novel init ./我的书

# 2. 检查开书清单是否填齐（缺项退出码 1）
xiaoyu-novel setup ./我的书

# 3. 把 novel/ 登记成 DSH 工作区（也可在面板顶部「接入项目」里点）
xiaoyu-novel handoff ./我的书
```

然后在 DSH 里对主编说一句：**「用小鱼创作台，把《我的书》的设定补完，然后写第一章」**。

主编会按阶段推进：选题 → 设定 → 大纲 → 写作 → 审阅 → 一致性 → 导出，每个里程碑向你汇报一次，需要拍板的地方（设定一览、分卷规划）会停下来等你。

---

## 创作台面板

面板是**独立版单页**，不依赖宿主 CSS，深色主题，手机竖屏可用。顶栏 15 个 tab：

| tab | 干什么 |
|---|---|
| **概览** | 书稿元信息、分卷规划、今日新增字数、近 120 天写作热力格、连续更新天数 |
| **项目** | project.yml 表单化编辑；**题材雷达**（番茄榜单聚合）；拍板账 |
| **章节** | 章节列表，按门禁分排序，一键进阅读页 |
| **门禁** | 逐章人味指数、批量修复、**合规体检**卡、重点章节定位 |
| **体检** | **六维质量趋势**（人味/爽点/钩子/节奏/一致性/追读力六线走势 + 追读力预警）、**连续性体检**（属性矛盾/时间倒流）、跨章重复、角色 0 出场、字数离群、章末平收 |
| **待办** | 问题清单与勾选 |
| **本章** | 写这一章前必看：命中角色、到期伏笔、背景伏笔、**泄底警戒**、**前情摘要**、**章节蓝图**（六节拍表单）、**本章上下文包** |
| **角色** | 角色卡、**出席矩阵**（角色 × 章节出场网格，一眼看戏份断档）、出场热力 |
| **伏笔** | 伏笔账本，状态机流转，待回收排期 |
| **关系** | 关系图（力导向布局，带漂移治理）、关系去重维护 |
| **时间线** | 时间线视图与编辑 |
| **设定** | 世界观 / 科学设定 / 考据，**活设定集**（按最近使用排序 + 标记已用） |
| **索引** | 章节索引、线索板 |
| **风格** | 语言风格档位查看与一键套用 |
| **工具** | 名词生成器、清账、瘦身、导出、版本历史、Git 操作等 |

阅读页：章纲对照、正文编辑保存（外部改过 409 拒写）、逐句去 AI 味建议带「改」一键微调、整章批量保守修并可撤销、复制全章。

---

## 写作流程

### 七阶段工作流

`idea 选题 → setting 设定 → outline 大纲 → writing 写作 → review 审阅 → consistency 一致性 → export 导出`

阶段记在 `novel/project.yml` 的 `phase` 键。推进有硬判据（核心设定落盘、分卷规划与前三章大纲在案才准进 writing），不满足就退回补齐。

### 写作七步法（逐章循环）

1. **衔接检查** —— 读上一章结尾与本章章纲
2. **出蓝图** —— 小目标 / 冲突转折 / 章尾钩子（面板「本章」tab 表单）
3. **写正文** —— 写手出手，只拿本章需要的角色与伏笔
4. **去 AI 味** —— 交给去 AI 味师改稿，改前改后各跑一次扫描器
5. **审稿** —— 审校按七层清单挑错
6. **修改** —— 按清单改
7. **定稿维护** —— 回写伏笔、角色状态、时间线，重建 index.yml 章概要（面板一键「定稿维护」）

### 主编 + 六帮手

| 角色 | 干什么 |
|---|---|
| **主编（主 agent）** | 规划、衔接、验收、状态推进 |
| 大纲师 outline | 卷纲、章纲、节奏曲线 |
| 写手 draft | 按蓝图与上下文写正文 |
| 去 AI 味师 polish | 十二式手术，去套话、拆长句、补体感 |
| 审校 review | 七层清单逐项挑错（只读） |
| 设定管理员 lore | 维护角色卡、设定、伏笔、关系、时间线 |
| 素材调研员 research | 联网考据，区分史实/通说/演义并附来源 |

---

## 命令行

```bash
xiaoyu-novel <命令> [目录]
```

| 命令 | 作用 |
|---|---|
| `init` | 建书：生成 novel/ 九件套 |
| `setup` | 开书清单检查（缺项退出码 1） |
| `check` | 格式硬校验（键名/键序/围栏/文件名/索引一致性） |
| `stats` / `wc` | 字数统计 |
| `index` | 重建章节索引 |
| `brief` | 生成写作简报（前情 + 本章要点） |
| `gate` | 单章或全书去 AI 味门禁打分 |
| `report` | 门禁/体检报告落盘 |
| `audit` | 全书体检（跨章重复、0 出场、章纲兑现、节奏） |
| `ledger` / `clean` | 伏笔账本统计与清理 |
| `relations` | 关系账去重（默认 dry-run，`--apply` 才写） |
| `find` | 全书检索 |
| `export` | 导出全书（txt / docx / epub） |
| `handoff` | 交接/登记工作区 |
| `slim` | 瘦身：归档旧章节 |
| `undo` | 撤销上一步写操作 |
| `history` / `git-*` | 章节版本快照与 Git 操作 |
| `progress` | 写作进度账 |
| `portable` | 打包成可迁移的便携包 |
| `doctor` | 环境体检（Python / Node / 权限 / 路径） |
| `update` | 检查并升级插件 |
| `token` | 查看/设置更新通道令牌 |

---

## novel/ 目录结构

```
novel/
├── project.yml          书稿元信息（书名/题材/阶段/模式）
├── volumes.yml          分卷规划
├── chapters/            正文，一章一文件（v01-c001.md）
├── outlines/            章纲，与正文同名配对
├── characters/          角色卡
├── world/               世界观设定（活设定集）
├── science/             科学/技术设定
├── research/            考据笔记（带来源）
├── foreshadows.yml      伏笔账本（状态机）
├── relations.yml        人物关系账
├── timeline.yml         时间线
├── clue-board.yml       线索板
├── decisions.yml        拍板账
├── memories.yml         叙事记忆
├── index.yml            章节索引
├── style.md             写作风格基线
├── blueprints/          章节蓝图（3.22.0+）
├── memory/              章后记忆摘要（3.23.0+）
├── reports/             体检报告、题材雷达快照
└── exports/             导出成品
```

全部是 grep 友好的 YAML 与 markdown —— 人可以直接改，git 可以版本化，换电脑拷走就能继续写。

---

## 技能包

插件自带十个可复用技能（`skills/`），DSH 里可直接调用：

| 技能 | 用途 |
|---|---|
| `xiaoyu-book-setup` | 开书九件套的必填内容与合格线 |
| `xiaoyu-golden-opening` | 黄金三章方法论、开篇四型 |
| `xiaoyu-beat-pacing` | 爽点节奏、压抑-释放配比、章尾钩子 |
| `xiaoyu-suspense-craft` | 悖论式悬念、信息差四象限 |
| `xiaoyu-volume-craft` | 卷纲四定、情节五步循环、群像戏份账 |
| `xiaoyu-foreshadow-discipline` | 伏笔埋设登记、推进节奏、回收标准 |
| `xiaoyu-qu-ai-wei` | 去 AI 味五层病征、十二式改写手术 |
| `xiaoyu-review-checklist` | 七层审校清单、P0/P1/P2 分级 |
| `xiaoyu-reader-review` | 追更读者视角：期待感账目、节奏体感 |
| `xiaoyu-teardown` | 拆书：结构骨架 + 文风指纹蒸馏 |

---

## 语言风格档位

`templates/novel/style-presets/` 内置 19 档风格（面板「风格」tab 可一键套用）：

- **商业向**：`fanqie`（番茄）、`qidian`（起点）、`qimao`（七猫）、`fast`（快节奏）、`plain`（大白话）、`humor`（搞笑）、`tomatohumor`（番茄沙雕）、`suspense`（悬疑）、`tianchong`（天蚕土豆风）、`zhongtian`（中天）等
- **文学向**：`classical`（古典）、`epic`（史诗）、`romance`（言情）、`nuelian`（虐恋）、`warm`（温情）、`niandai`（年代）、`guize`（规则怪谈）、`semi`（半文半白）、`minimal`（极简）

每档都写清了句长、段落、对话密度、禁用句式与章末钩子的具体约束，不是一句形容词。

---

## 质量工具

### 去 AI 味门禁

每章正文写完先过一遍，改前改后各跑一次自带扫描器（`skills/xiaoyu-qu-ai-wei/scripts/aiwei_scan.py`）：

- **人味指数** < 78 或出现硬伤维度 → 打回重改
- 五项目视角：句长突变度 ≥ 0.55 ｜ 连接词 ≤ 6/千字 ｜ 四字格 ≤ 1.5/千字 ｜ 口语标记 ≥ 5/千字 ｜ 标点种类 ≥ 6
- 只改写法，不动情节、对话语义与伏笔点位，字数浮动 ≤ 10%

### 六维质量趋势

人味 · 爽点 · 钩子 · 节奏 · 一致性 · 追读力，逐章打分画六线走势；连续三章追读力均值低于 45 自动预警。

### 合规体检

三级敏感词（拒绝级 / 风险级 / 提示级）逐章扫描，命中带上下文；词库可用 `novel/compliance.yml` 自定义扩充。

### 连续性体检

角色卡属性 vs 正文描述（红瞳被写成黑眼自动报）、时间倒流（第 1 章引用第 5 章的事）。

### 全书体检

跨章重复片段、角色 0 出场、章纲点名未落地、字数离群、连续平收，一键成报告。

---

## 更新与国内加速

面板设置里有「检测更新」，三通道并行竞速：

- GitHub REST API（带令牌）/ 匿名 API / raw 主分支 / 四个公共镜像 / **Gitee tags**

谁先响应谁赢，单源 8 秒收敛。下载同样四通道竞速（REST tarball / codeload / 镜像链 / Gitee archive），第一个校验通过的落盘。

GitHub 被墙时，Gitee 通道仍然可用——这也是本仓库在 Gitee 上同步一份的原因。

环境变量逃生阀：

```bash
XIAOYU_GITHUB_REPO=off      # 只用 Gitee
XIAOYU_GITEE_REPO=off       # 只用 GitHub
XIAOYU_GH_MIRRORS=...       # 覆盖镜像链
```

---

## 常见问题

**Q：需要额外装 Python 吗？**
去 AI 味扫描器（`aiwei_scan.py`）需要 Python 3。没有也能用，面板会标注「python3 缺失，分数不可用」，其余功能不受影响。`xiaoyu-novel doctor` 可以体检。

**Q：手机上能用吗？**
能。面板是独立单页，手机竖屏布局专门适配过；Windows 与 Android 上的 DSH 都跑同一套测试。

**Q：我的书稿在哪？**
在你自己的工作区 `novel/` 目录里，纯文本。插件不碰云、不上传、不改格式，拷走就能继续写。

**Q：能直接发番茄/起点吗？**
插件不发布章节、不碰作者后台。合规体检是发之前的自查工具；导出支持 txt / docx / epub。

**Q：会不会改乱我的稿子？**
所有写操作有前置校验（格式、结构、哈希），编辑外部改过会 409 拒写，章节有版本快照可撤销；`ledger clean` / `relations` 默认 dry-run，`--apply` 才落盘且写前备份。

---

## 优化说明（架构 / 功能 / 体验 / 安全）

> 本轮只优化既有功能，不新增 MCP 工具；所有改动在源码里带 `【OPTIMIZE】` 注释。

### 模块地图（各自独立、可单独替换）

| 模块 | 分类 | 作用 |
|---|---|---|
| `lib/perf-monitor.mjs` | 架构 | 运行状态监控：每路由调用数 / 成功率 / 分位耗时 / 慢请求 / 最近错误，`GET perf-report` 出报告 |
| `lib/job-core.mjs` | 功能 | 长任务：进度、分段、让出事件循环、暂停 / 恢复 / 取消 |
| `lib/context-cache.mjs` | 架构 | 上下文缓存（TTL 3600s）：后端可替换——harness-cache 预留适配点 → `node:sqlite` → JSON 文件 → 内存 |
| `lib/context-compress.mjs` | 功能 | 上下文压缩：长文按段 / 按节压缩并标注省略量，写作卡按节分配预算 |
| `lib/ledger-guard.mjs` + `lib/ledger-check.mjs` | 功能 | 台账防污染：规则层 + 磁盘事实层；面板保存闸、check、agent 守卫三处共用 |
| `lib/log-core.mjs` + `lib/error-core.mjs` | 体验 | 日志分级 / 脱敏 / 长堆栈摘要；Agent 可读错误负载 `{ ok:false, error, code, status, retryable, hint }` |
| `lib/schema-core.mjs` | 体验 | 轻量 schema 校验与响应形状自检（`{ ok, error }` 契约） |
| `lib/config-backup.mjs` + `lib/route-manifest.mjs` | 体验 | 全量配置备份 / 还原；路由清单（工具描述与参数说明） |
| `lib/update-verify.mjs` | 安全 | 自更新完整性校验：解包结果逐文件对照 GitHub 官方 git tree 的 blob 哈希 |

### 安装与生效

- 改动已原地落在 DSH 加载的插件目录，**重启 DSH**（或「禁用 → 启用」）即生效。
- 首次启动安装器会把新版守卫 `guard.mjs` 复制到 `<home>/.agent-presets/xiaoyu-novel/`，并在旁边写一个 `.plugin-root` 指针文件——**agent 写账后校验**靠这个指针找到校验模块；没有指针时守卫静默跳过校验，不影响工具执行。

### 怎么用

- **面板 → 设置区**：「备份配置」导出 JSON（DSH home 插件文件 + 各书配置 / 设定 / 账本，不含正文、不含凭据）；「还原配置」选文件后逐个文件先留 `.bak-config-<时间戳>` 再写回，不在当前 DSH home / 已登记工作区内的文件会被跳过并列出原因；「性能报告」看路由耗时、成功率与缓存命中。
- **长任务**：全书替换 `POST replace` 带 `"async": true` 时转后台分段执行并立即返回 job；`GET job-status?id=` 查进度，`POST job-pause / job-resume / job-cancel` 控制。不带 `async` 走原同步路径，面板行为不变。
- **CLI**：`check` 新增台账防污染（引用不存在的章 / 未来章、关系指向没有卡的角色、重复 id 报 error；缺字段 / 枚举 / 长度报 warn）与合规硬禁词；`brief` / `handoff` 超长自动按节压缩并标注；任何文件 / 目录参数可写成 `@` 开头（对话里 @ 引用出来的路径原样粘贴）。
- **删除整本书**：面板「书库」每行有「删除」。默认把整本书目录移入 `<工作区>/.xiaoyu-book-trash/`（同卷原子移动，可恢复），书库卡片的「回收站」里可恢复或彻底删除（二次确认）；接口 `POST book-delete`（`mode: 'purge'` 彻底删除需 `confirm_name` 等于书目录名）、`book-info` / `book-trash` / `book-restore` / `book-trash-purge`。围栏：书目录必须是已登记工作区内的子目录（不能是工作区根本身）、必须是真书、不能是符号链接；回收站最多留 5 本，超量自动清最旧。
- **工具清单**：`GET /api/xiaoyu-novel/routes` 一次给出常用路由的描述与参数说明。

### 环境变量

| 变量 | 作用 | 缺省 |
|---|---|---|
| `XIAOYU_LOG_LEVEL` | 日志级别 `debug / info / warn / error` | `info` |
| `XIAOYU_COMPRESS` | `0` 关闭 brief / handoff / 交接卡的上下文压缩 | 开 |
| `XIAOYU_COMPLIANCE_GATE` | `0` 关闭「硬禁词章不得定稿」门禁 | 开 |

### 调试与排障

- 日志在 **DSH 调试面板**按级别过滤：4xx 入参类错误是 info（只有 message），5xx 才是 error 且带裁剪过的堆栈；日志里的 token / cookie / Authorization 一律脱敏。
- `curl -s http://127.0.0.1:15172/api/xiaoyu-novel/perf-report` 看哪个路由慢、哪个路由常失败（`perf.errors` 是最近错误表）。
- `node --test test/*.test.mjs` 跑全量测试（本轮新增 15 个测试文件）。

### 已知边界（DSH 环境限制，插件内无法根治）

- **`harness-cache` 在本机不存在**（已装插件与 DSH 检出里都没有同名插件）：缓存模块预留了探测适配点，当前实际落的是 `node:sqlite`（Node < 22.5 或宿主禁用时自动降级 JSON 文件 → 内存）。
- **本插件不直接调用模型**（创作由 DSH agent 完成），所以性能报告的 token 一栏标为「不适用」并写明原因；只预留了记录接口。
- **守卫是 `tools/post-execute`（执行后判定）**：写账后校验只能「提示修正」，不能在写入前拦截——改成执行前拦截需要宿主提供 pre-execute 钩子，本轮未在宿主里核实到该事件名，不敢臆造。
- 长任务只在进程内存活：进程重启，未完成的任务即丢（面板会提示「任务不存在或已过期」）。

## 名字与致谢

### 名字

「小鱼」是本插件自己的名字，取「笔」之意。写小说的人都知道，真正干活的从来不是灵感，是那支被攥得发烫的笔。

（至于「韩愈《小鱼传》」那个说法——韩愈写的是《毛颖传》，喻毛笔「毛颖」，封管城子，跟「小鱼」没有半点关系。以讹传讹的典故，作者一概不背。）

### 致谢

本插件零第三方运行时依赖（`dependencies: {}`），但不少设计是从这些开源项目与公开作品里学来的，这里逐条列明，谢在明处：

**源头**

- [dsh-maoying（毛颖创作台）](https://github.com/lifangjin/dsh-maoying) —— 本项目由它更改而来。书稿的 `novel/` 文件化结构、主编 + 帮手的分工、创作台面板的形态，最初都在这里成型；小鱼创作台在此基础上把帮手扩到六个、加重了去 AI 味门禁与体检体系。

**构思与结构借鉴**

- [Pagekin](https://github.com/EthanYoQ/Pagekin) —— 章节蓝图范式：动笔前先写小目标 / 冲突转折 / 章尾钩子。
- [oh-story-claudecode](https://github.com/zenstory-ai/oh-story-claudecode) —— 「只加载不知道就会写错的信息」与逐章质检记录。
- [webnovel-writer](https://github.com/lingfengQAQ/webnovel-writer) —— 六维质量审查（爽点 / 一致性 / 节奏 / 钩子 / 人味 / 追读力）。
- [chronicler](https://github.com/a9549521/chronicler) 与 [墨屿 ai-creation](https://github.com/z19910928-afk/ai-creation) —— 「作者管资产、AI 只管填充」与章后记忆。
- [novel-skills](https://github.com/aeopress/novel-skills) —— 活设定集与连续性体检的问题清单。
- [sumeru 须弥写作](https://github.com/xindoo/sumeru) —— 三级敏感内容检测的分级方式。
- [fanqie-radar](https://github.com/WindXRan/fanqie-radar) —— 榜单零依赖抓取落本地快照的形态。
- StoryGraphs —— 角色出席矩阵（人物 × 时序网格）。
- obsidian-writing-studio —— 写作冲刺（番茄钟）交互。
- obsidian-snowflake-method —— 雪花法十步向导的拆解顺序。
- open-wrimo —— 近七日日均与单日最佳的统计口径。
- random_chinese_fantasy_names —— 名词生成的类目法。
- graphify-novel —— 群像结构的 hub 检测思路。

**平台与工具**

- [DeepSeek Harness（DSH）](https://github.com/deepseek-ai) —— 本插件运行的宿主。
- [Node.js](https://nodejs.org/) —— 零依赖实现（ustar/gzip、YAML 解析、ZIP 打包）全靠它的标准库。
- [node:test](https://nodejs.org/api/test.html) —— 全部 339 项测试跑在它上面。
- 番茄小说公开榜单、Gitee / GitHub 页面 —— 题材雷达只读这些公开数据。

**如果哪条漏了**

这插件的代码是一稿一稿攒出来的，借鉴的痕迹散在注释里。如果发现某处学了一个没列出的项目，告诉一声，立刻补进这份名单。

---

## 许可

[MIT](LICENSE) © 2026 lifangjin

本项目仅提供创作辅助工具，不对使用者的作品内容负责。
