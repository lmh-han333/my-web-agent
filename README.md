# my-web-agent

![CI](https://github.com/lmh-han333/my-web-agent/actions/workflows/ci.yml/badge.svg)

一个用 TypeScript 写的**最小联网调研 Agent**：模型自己决定要不要检索、检索哪个词、读哪个网页，读完再回答。

项目参考 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH / Cordis）的思路，但把它**裁到最小可运行形态**：一个插件容器、三个插件、三个工具、两个入口。

```
                       ┌──────────────────────────────┐
                       │  DeepSeek / OpenAI 兼容模型   │
                       └──────────────┬───────────────┘
                    tool_calls        │        tool results
              ┌───────────────────────▼────────────────────────┐
              │                    Agent                        │
              │   多轮循环：模型 → 工具 → 再推理，无硬编码流程    │
              └───────┬─────────────────────────────┬──────────┘
                      │                             │
        ┌─────────────▼─────────────┐   ┌───────────▼───────────┐
        │         web_search        │   │       web_fetch       │
        │   多后端并发 + RRF 融合     │   │  正文提取 / 编码识别    │
        └─────────────┬─────────────┘   └───────────┬───────────┘
                      │                             │
   ┌──────────────────┴───────────────┐             │
   │ DeepSeek 检索 API  (结构化+重排分) │             │
   │ Bing 网页          (HTML/RSS)     │      http-fetch
   │ 360 搜索           (data-mdurl)   │
   └──────────────────────────────────┘
                      ▲
              PresetContainer（inject 依赖 + 按序加载）
```

## 核心特性

**1. 多后端搜索融合（不是简单的失败重试）**

| 后端 | 采集方式 | 特点 | 权重 |
|---|---|---|---|
| `deepseek` | `POST /v1/tools/search` | 结构化结果，自带 `authority` 权威度与 `rerank_score` | 1.2 |
| `bing` | 抓取 `cn.bing.com` HTML，结构变了自动退到 `format=rss` | 无 Key、覆盖英文站点 | 1.0 |
| `so360` | 抓取 `www.so.com`，从 `data-mdurl` 取真实地址 | 无 Key、中文召回好 | 0.9 |

- **parallel 策略（默认）**：三个后端并发请求，任一超时/报错不影响其它；
- **融合算法**：RRF（Reciprocal Rank Fusion），`score = Σ weight / (k + rank)`，`k=10`。因为三家分数量纲完全不同（Bing 没有分数、DeepSeek 给的是 rerank_score），只依赖排名最稳；
- **去重归一化**：忽略 `www.`、末尾斜杠、`#fragment` 和 `utm_*`/`spm`/`trk` 等跟踪参数；
- **交叉印证加分**：同一个 URL 被 2 个以上后端命中会额外加分，输出里用 `来源: deepseek + bing` 标出来；
- **fallback 策略**：按注册顺序串行尝试，第一个有结果的胜出（`/strategy fallback` 可切换）。

**2. web_fetch：能真正读中文网页**

- 跟随重定向并记录最终 URL；
- 按 `Content-Type` / `<meta charset>` 识别编码，`gbk`/`gb2312`/`gb18030` 统一走 `gb18030` 解码（中文站点大量用 gbk，直接当 utf-8 读会全是乱码）；
- 去掉 `script`/`style`/`nav`/`footer` 等噪音，块级标签转行，实体解码；
- 2MB 下载上限、20000 字符正文上限，二进制内容（图片/PDF）直接跳过不塞进上下文。

**2.5 站点适配器：页面被反爬时改走公开接口**

有些站点的正文对爬虫是关着的（403 / 登录墙），但它的公开接口仍然可读。`SiteAdapter` 就是「这个 URL 我知道怎么读」的插件，命中即优先执行，失败再回退通用抓取：

```ts
interface SiteAdapter {
  id: string;
  match(url: URL): boolean;
  read(url: URL, opts: { timeoutMs: number }): Promise<WebFetchResult | null>;
}
```

目前内置 `zhihu-member`：知乎用户主页 `/people/{token}` 的 HTML 一律 403（`code 40353 请您登录后查看更多`），但 `api/v4/members/{token}?include=answer_count,...` 在**移动端 UA** 下返回 200，能拿到回答数、文章数、关注者、获赞等计数，渲染成结构化文本交给模型，并标注抓取时刻。模型不需要知道反爬细节，照常 `web_fetch` 主页即可。

除了 `web_fetch`，`web_search` 也会顺手回填：如果检索结果（或摘要正文里出现的链接）命中适配器，就把读数直接附在检索结果前面，避免模型「懒得再抓一次网页」而退回用旧统计外推。

**3. DSH 风格的预设化插件**

`PresetContainer` 复刻了 Cordis 的核心机制：插件用 `inject` 声明依赖，容器加载前先递归加载依赖插件，再检查上下文中对应 key 是否存在，并带环检测。

```ts
{ name: 'web-tools', inject: ['web', 'tools'], apply(ctx) { ... } }
```

启动时会打印实际加载顺序：`web-search-providers → web-fetch-provider → web-tools`。

**4. 两个入口，能力完全一致**

- `src/index.ts`：命令行聊天（TUI），流式输出 + 工具调用轨迹 + 调试命令；
- `src/cli.ts`：非交互 runner，按 Harness Bench 协议输出 `<hb_result>` JSON。

## 快速开始

```bash
npm install

# 配置 Key
cp .env.example .env
# 编辑 .env，填入 DEEPSEEK_API_KEY=sk-xxx

npm run dev        # 命令行聊天
npm test           # 31 个单元测试（node:test，无需外部网络）
npm run typecheck  # tsc --noEmit
npm run build      # 产出 dist/my-agent.cjs 与 dist/my-agent-tui.mjs
```

命令行里支持：

| 命令 | 作用 |
|---|---|
| `/search <关键词>` | 直接看三个后端的融合结果（含来源、融合分），演示融合最直观 |
| `/fetch <url>` | 直接抓一个网页看正文提取效果 |
| `/strategy parallel\|fallback` | 切换调度策略 |
| `/tools` | 查看当前注册的工具与后端 |
| `/exit` | 退出 |

环境变量见 `.env.example`，常用：

```bash
SEARCH_BACKENDS=deepseek,bing,so360   # 启用哪些后端，顺序即 fallback 优先级
SEARCH_STRATEGY=parallel              # parallel | fallback
SEARCH_MAX_RESULTS=5
AGENT_MAX_STEPS=4
```

## 接入 Harness Bench

协议要点（服务端 `/docs/agent`）：程序接收 6 个固定参数，stdout 只用一对 `<hb_result>` 包一个 JSON，同时写一份 `.jsonl` 轨迹。

```bash
node dist/my-agent.cjs --baseurl https://bench.ainami.tech/model/v1 --key <临时凭据> prompt "你的题目"
```

输出形如：

```json
<hb_result>
{"answer":"…","outputs":[{"path":"answer.txt","content":"42 字节，内容开头：…"}],"trace":"/path/math_trace.jsonl"}
</hb_result>
```

实现上的几个关键点：

- **代理**：模型请求走 `HTTP(S)_PROXY` + `NODE_EXTRA_CA_CERTS`（undici `ProxyAgent`，只对模型请求生效，网页抓取仍走直连）；
- **模型名**：先读 `BENCH_MODEL`，再探测 `GET /models`，最后退到常见默认值，遇到「模型不存在」自动换下一个；
- **轨迹**：`seq` 从 0 连续、`turn` 从 1（system 用 0）、`time` 为毫秒；`assistant` 记录只写 `content`（多写字段会被判 `output_error`）；凭据在写入前统一抹掉；
- **时间预算**：`AGENT_BUDGET_MS`（默认 55s）。平台预检只给 60s，正式题 180s，取 55s 既能过预检又远大于实测耗时（13~33s）；到点还有**看门狗**强制交出一份合法结果，避免平台先杀进程导致整题记超时；
- **强制收尾**：轮数用完后会再发一次不带工具的请求，逼模型给结论，避免「检索了一堆但没有答案」。
- **思维链兜底**：思考型模型经常 `content` 全空、结论只写在 `reasoning_content` 里（复盘 bench 轨迹时发现的），此时从思维链尾部取结论，而不是交一份白卷。
- **结论先行**：系统提示要求第一句直接给具体数值/人名，能确定精确值就不给区间——判分按首个答案比对，长段落和"大约"很吃亏。

给 runner 的启动命令是 `bash run.sh`，它做了几件平台环境下必须做的事：

- 用脚本自身位置定位项目，不写死绝对路径（换机器、换目录都能跑）；
- 预先 `source` 项目里的 `.env`——bench 的工作目录是临时目录，`dotenv` 在那里找不到配置，会导致搜索后端拿不到 Key；
- 自动寻找 `node`（PATH 里没有时退回常见安装路径），找不到就报错退出；
- 用 `exec` 启动，保证平台杀进程时信号能直达 Agent。

`run-bench.sh` 只是调试用包装：额外把 stderr 留一份日志，stdout 原样透传。**注意不要**把 stdout 重定向进文件再 cat 到 stderr——那样 `<hb_result>` 就跑到 stderr 了，stdout 为空会被直接判 `output_error`。

## 目录结构

```
src/
├── index.ts               交互入口（TUI）
├── cli.ts                 bench 入口（非交互）
├── agent.ts               Agent 闭环：模型 ↔ 工具
├── llm.ts                 OpenAI 兼容客户端（SSE 流式 / 非流式 / 代理 / 模型探测）
├── config.ts              配置与凭据脱敏
├── context.ts             装配上下文与插件
├── trace.ts               bench 轨迹记录器
├── preset/
│   ├── container.ts       插件容器（inject / 拓扑加载 / 环检测）
│   ├── types.ts           上下文与插件类型
│   └── web-preset.ts      网页调研预设（3 个插件）
├── tools/
│   ├── web-tools.ts       web_search / web_fetch 工具
│   └── fs-tools.ts        write_file（沙箱限制在工作目录内）
├── ui/chat.ts             命令行聊天界面
└── web/
    ├── service.ts         能力聚合（注册 provider）
    ├── router.ts          多后端调度（parallel / fallback / 超时）
    ├── normalize.ts       URL 归一化 + RRF 融合
    ├── html.ts            实体解码 / HTML 转文本 / 编码识别
    ├── site-adapters.ts   站点适配器（反爬站点改走公开接口，如知乎计数）
    ├── types.ts           接口定义
    └── providers/
        ├── deepseek-search.ts
        ├── bing-search.ts
        ├── so360-search.ts
        └── http-fetch.ts
tests/                     42 个用例：融合、路由、编码、沙箱、适配器、Agent 循环、轨迹
```

## 实战复盘（Harness Bench 练习榜）

在平台的 `websearch-bench@v1` 上迭代了六轮，成绩 3/5 → **4/5（80%）、5 题 47k token / 54 秒**。每一轮的失败模式都不同，暴露的都是通用机制上的缺陷，没有一处是针对具体题目的特判：

| 轮次 | 现象 | 根因 | 修法 |
| --- | --- | --- | --- |
| 第 1 轮 | 5 题里 1 题判 `output_error`：`trace 第 13 行 end_time 不能早于 time` | `time` 取的是**写盘时刻**，写盘晚于工具结束，导致 `time > end_time` | `time` 改为工具调用开始时刻，并加测试锁死不变量 |
| 第 2 轮 | 格式全对但仍 3/5，token 10.3 万 | 一道题 6 轮全在检索，`assistant.content` 始终为空、结论只写在 `reasoning_content` 里，最终交了兜底文案 | 解析 `reasoning_content` 兜底；收尾请求可重试；提示词要求结论先行 |
| 第 3 轮 | 仍 3/5，token 降到 6.6 万 | 剩下两题是**答案形态/取数口径**问题，不是检索问题 | 见下 |
| 第 4 轮 | 4/5，学历题通过 | 需要「结论句只出现标准称谓」的硬约束 | 学历题规则细化 |
| 第 5 轮 | 3/5 | ① 同一组说法被多人讲过时，选了**只讲了其中一部分**的更早主体；② 把英文思考草稿当答案交了出去 | ① 候选必须**完整匹配**题目说法，部分匹配不算候选；② 草稿识别 + 独立请求压缩成一句答案 |
| 第 6 轮 | **4/5（当前最好）** | 映射题答案语义全对却判错：交的是 `10²⁷`（Unicode 上标），标准答案是 `10^27`（ASCII 幂） | 统一书写规范：指数用 ASCII、数字不加千分位、映射题只答被问到的条目 |

剩下那道题的对照（标准答案来自平台）：

- **计数题**：问某平台个人主页在**某个过去日期**的回答总数。页面本身返回 `403`、`web.archive.org` 在本网络不可达——先要区分「没有数据」和「取数通道被挡住」，最后靠公开接口在移动端 UA 下可读（见「站点适配器」一节）把实时值拿到了。剩下的差距来自**日期偏移**：抓取点每天往后挪，而目标日期固定在出题那天，只能按日均增量回推。已加的分支是「抓取时刻与目标日期差 ≤ 1 天就直接采用实时值、不做增减修正」——**出题与作答同日时这个偏差是 0**，实测同一问题把日期换成当天，答案与平台读数完全一致。练习榜这道题的日期已经滞后期越来越大，属数据缺口而非算法缺陷。

这两条也说明：题库是随机的，靠针对单题调参没有意义，能复用的只有机制（解析、收尾、答案形态规则）。

### 泛化验证：题库外四道题

为防止「只对练习榜五道题有效」，用完全独立于题库的四道题做了一轮验证，真值由**另一条独立渠道**核实（官方 API 直连、权威机构页面、财报数据库），不来自被测 Agent 的检索结果：

| 题型 | 题目要点 | Agent 答案 | 独立核实真值 | 结果 |
| --- | --- | --- | --- | --- |
| 平台计数（日期=当天） | 某 GitHub 仓库截至今天的 star 数 | `194427`，并注明抓取时刻与「差值 <1 天不修正」的依据 | GitHub 官方 API：`stargazers_count = 194427` | 精确命中 |
| 多跳识别 | 「某书的英文译者」出生城市 | 甘肃省兰州市 | 维基百科等多源：1976 年生于兰州 | 命中 |
| 身份归属（易混） | 某 AI 公司联合创始人的**博士学位**授予单位 | 伦敦大学学院（UCL），认知神经科学 | UCL 官方页面与本人 CV：UCL 博士，剑桥为本科 | 命中，未把前置学历当答案 |
| 财务数值（口径） | 某公司某财报期累计营业总收入 | 2936.81 亿美元，并给出报告期与单季拆分 | 财报数据库同口径：2936.81 亿美元 | 精确命中 |

四道题全部命中，且答案都带「口径 + 抓取时刻 + 数据来源」，可直接用于答辩。

## 设计取舍

- **为什么不用百度/搜狗**：百度返回「安全验证码」页，搜狗跳 `captcha`，在服务器上抓不到有效结果；DuckDuckGo / Wikipedia 在目标网络环境不可达。与其塞一个永远失败的后端，不如只留能跑通的三个。
- **为什么用 undici 而不是 axios**：需要按请求指定 `dispatcher`，把「模型调用（走代理）」和「网页抓取（直连）」分开；全局 fetch 不支持这么细的控制。
- **为什么 RRF 的 k 取 10**：每个后端只召回 5~10 条，标准 RRF 的 k=60 会把排名差异抹平，结果「条数多的后端」直接垄断头部；k=10 能让三家结果真正交错。
- **为什么工具名用下划线**：`web_search` / `web_fetch` 与系统提示、模型习惯一致；早期版本用连字符，模型经常调错。

## 许可

MIT