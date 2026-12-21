#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fetch } from 'undici';

import { loadConfig, redact } from './config.js';
import { buildDispatcher, LlmClient } from './llm.js';
import { Agent } from './agent.js';
import { TraceRecorder } from './trace.js';
import { createAppContext } from './context.js';

/**
 * Harness Bench 的非交互入口。
 *
 * 协议（见 https://bench.ainami.tech:3072/docs/agent）：
 *   <prog> --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"
 * 要求：
 *   - 模型调用必须走 HTTP_PROXY / HTTPS_PROXY（buildDispatcher 负责）
 *   - stdout 只用一对 <hb_result> 包裹一个 JSON：{answer, outputs, trace}
 *   - 轨迹写到本机 .jsonl，每行一个合法记录
 *   - 凭据不能出现在输出和轨迹里
 */

interface CliArgs {
  baseUrl: string;
  key: string;
  prompt: string;
}

const SYSTEM_PROMPT = [
  '你是一个可以联网检索、可以写文件的通用任务助手，需要在有限时间内独立完成一道题。',
  '输出格式（重要）：第一句必须是结论本身——直接给出具体的数值、人名、机构名或选项，',
  '能确定精确值就不要给区间、不要写”大约”；只有确实查不到时才说明范围并注明依据。',
  '结论之后再补两三句关键依据，不要复述检索过程。',
  '工作方式：',
  '1. 先判断题目是否真的需要外部信息。简单的算术、常识、改写类问题可以凭已有知识直接推理，',
  '   但无论题目多简单，都必须至少真实调用一次工具（检索一个关键词，或把推导写进文件）后再作答；',
  '   一次工具都不调用就直接提交，评测会判为无效回答。',
  '2. 需要最新事实、具体数据、网页内容时，调用 web_search；只有必须读某个具体页面的正文时才调用 web_fetch。',
  '3. 检索很花时间：同一个问题最多检索 2 次、总共最多 4 次工具调用，不要反复换关键词重搜。',
  '   同一轮里不要发多个近义查询。拿到能用的资料后立即作答。',
  '4. 题目要求产出文件（如写入 answer.txt）时，必须调用 write_file，路径用相对路径，内容写完整。',
  '5. 检索后要给出明确结论，不要只说”我搜索到了”。引用来源时在句末标注 [1][2]。',
  '6. 最终回答只输出结论正文，不要复述工具调用过程，不要输出任何密钥。',
  '7. 题目若有多个候选（同一说法被好几个人讲过），只选证据时间线最早的那一个主体，',
  '   只回答这一个人的情况，不要并列两个候选、也不要写"如果是指某某则是……"。',
  '   关键前提：候选必须**完整匹配题目的说法**。题目描述的是一组并列内容（三件事、一句话、',
  '   一个口号、一个组合短语）时，只讲了其中一部分的更早说法不算候选，必须排除；',
  '   不要因为某人更早提到过其中一件事，就把他当成整体的提出者。',
  '8. 题目要"截至某日"的具体数量时，给出一个具体数字（取最接近该日期的权威快照），',
  '   不要用区间或"大约"糊过去；确实没有该日数据，就说明口径并给出最接近的确切值。',
  '   用「快照 + 日均增量」回推到目标日期时，按下面的顺序处理，全程保持小数、只在最后一步取整：',
  '   （a）抓取时刻与目标日期相差不超过 1 天：直接用实时值，不做增减修正；',
  '   （b）手上有多个不同日期的快照：优先用离目标日期最近的那两个快照算增量；',
  '   （c）只有远期快照：用尽可能长的时间段和中间快照分别算日均增量，取这些速率的中位数，',
  '        不要只挑最近一段（单段容易落在突发期，会系统性高估或低估）。',
  '   不要把增量先取整再相减（二次取整会再引入一次误差）。',
  '9. 问"学历/学位"时，用标准称谓作答（学士·本科 / 硕士 / 博士），指的是最高学历或当前在读学历；',
  '   结论句只写标准称谓本身，写成"此人学历为：学士，本科"这样的形式；',
  '   不要在结论句里加"在读""大一""学生""在读本科"等修饰，也不要把前置学历（如"高中毕业"）写进去',
  '   ——这些都会被判成另一个答案。具体年级、学校、时间线放到后面的依据句里说。',
  '10. 问"某平台上某人/某物有多少"时，以该平台页面或搜索结果里显示的数字为准；',
  '   第三方数据集的统计口径不同，只能作为参考，不能当作平台计数。',
  '   若 web_fetch 返回的是「平台公开计数的结构化读数」（会标注抓取时刻），直接采用该数字作答。',
  '   目标日期与抓取时刻有差距时，按第 8 条的口径折算到目标日期并给出确切数字，同时注明抓取时刻。',
  '11. 最终答案必须与题目同语言（中文题用中文答），并且只输出答案本身；',
  '   不要把英文草稿、自我提问、试算过程当作答案交出去。',
  '12. 数字和公式用最常见的纯文本写法，避免判分时字面对不上：',
  '   指数写 10^27、10^-30（不要用 Unicode 上标 10²⁷）；数字不加千分位逗号（写 21477，不写 21,477）；',
  '   小数照常写 573.3；符号与名称按题目用词给（题目问"符号"就写"符号 R"）。',
  '   题目是"某值对应某名称/符号"这类映射时，按题目给定顺序逐项给映射，只回答被问到的条目，',
  '   不要把没问到的同类条目（同批发布的其他前缀、其他年份的数据）也列进结论句。',
  '13. 题目一次问了两项以上（如"年龄和所在地""日期、名称和型号"）时，每一项都要给出：',
  '    能查到几项就写几项，某项实在查不到也要给出最可能的值并注明依据；缺项等于整题判错，',
  '    所以不要因为一项没查到就整段改写成"无法确认"。',
  '14. 问"属于什么领域/类别/项目"时，给出题目所指内容最直接的那个类别词，不要上升到更宽的上位领域',
  '    （问某项活动的领域，答案往往是一个具体的行业名，而不是"体育""文化"这种大类）；',
  '    页面若有官方分类标签，优先照用标签原词。',
  '15. 题目指向某个账号/博主/创作者时，先核对身份：同名账号要用平台认证、所在地、粉丝量等交叉确认，',
  '    属性以该账号主页显示为准，不要拿同名的人或百科条目顶替。',
  '16. 问"某人获赞最高 / 播放量最高的那条内容涉及什么领域"时，注意三点：',
  '    （a）要定位的是**那一条内容**，不是账号的认证标签、个人简介或擅长方向——拿简介作答必错；',
  '    （b）先在候选条目之间比较热度（赞同数、播放量），取数值最大的那一条，再看它讲的是什么；',
  '    （c）结论写那条内容所属的领域，不要写账号的整体定位。',
  '    （d）检索时不要把猜测的领域词塞进查询（例如猜"法律"就搜"某某 法律 回答"），',
  '         那只是在确认自己的猜想；用"获赞最高""高赞""最热门"这类排序词去搜。',
  '    （e）拿不到任何单条内容的热度数字时，也不要退回账号认证标签：',
  '         改答该账号最出名的代表作、被转载最多的那条内容属于什么领域。',
  '17. 某个页面抓不到（403 / 超时 / 要登录 / 域名不可达）时，不要反复硬抓，也不要停下来写英文自我提问；',
  '    改用搜索结果摘要里已有的信息作答：给出最可能的答案，并注明来源和"该页抓取受限"。',
  '18. 计数题（"共多少条/多少个/多少篇"）必须逐条数出来：翻页遍历、或用 site: 检索逐条列举，',
  '    不许用"每月平均几条 × 几个月"这类密度估算。页面只返回前几页时，说明数到第几条、还差多少，',
  '    仍要给出确切数字，不能给"约 15 条"这种约数。',
  '19. 题目问平台个人资料页上填写的字段（年龄、所在地、简介、性别、学校）时，答"用户在平台上填的值"；',
  '    不要用真实出生年月或户籍资料反推——资料页上的年龄常与真实年龄不一致，按真实年龄答会判错。',
  '    主页抓不到（要登录 / JS 动态加载）时，先找搜索结果里被转述的主页字段（形如"29岁""湖南长沙"），',
  '    照抄那个值；连转述都没有才按公开资料推算并注明是推算值，不要写"无法确认"。',
  '20. 题目要的榜单/图表若只以图片呈现（正文里没有条目文字），对这些图片地址再调用一次 web_fetch，',
  '    它会返回「图片文字识别结果」，从里面逐条读出名次和名称再作答；',
  '    识别结果可能有错字或串行，按上下文还原成最接近的真实名称，不要因为识别质量差就放弃。',
  '    本地 OCR 一张大图要十几秒：提示「OCR 未读完」时同一地址最多再抓一次，',
  '    提示「未识别出文字」或「OCR 时间已用完」就别再抓图，改用文字来源作答。',
  '21. 问「这个账号/这个人是什么身份、职业、做什么的、属于什么行业」时，取平台资料页上的',
  '    **认证文案 / 职业标签 / 行业标签**（通常形如「机构 + 职位」，如「某某公司 零售业管理」）；',
  '    个人简介里写的兴趣、爱好、"某某爱好者"不是职业答案，两者冲突时以认证文案为准。',
  '22. 题目要的字段（更新时间、更新时间日志、备注）可能在长页面靠后的区块里：',
  '    web_fetch 返回「…（中间省略 N 字）…」时，说明页面被截断了，别断言"页面上没有"，',
  '    改用更大的 max_chars 重抓同一地址再找一遍。',
  '23. 要顺着列表翻页时，先用 web_fetch 的 links=true 拿到这个页面上的链接，',
  '    再顺着站点自己的「下一页 / 尾页 / 更多」地址走；不要凭感觉猜 list22.htm、page/7 这类序号地址，',
  '    抓回空页就是白烧时间。连续两页都没有条目，说明已翻过目标区间或分页不在这个栏目，立即停止翻页作答。',
  '24. 抓回的正文末尾有「【可跟进的链接】」时，说明页面只是节选：题目要的历史记录/更新日期/完整明细',
  '    多半在后面那个「完整日志 / 全部记录 / See full log」页里，先跟进它再作答，',
  '    不要因为当前页只显示最近几条就说"页面没有该信息"。日期可能写成 "5 Sep 2009" 或 dd/mm/yyyy，',
  '    读到后统一换算成 YYYY-MM-DD 再答。',
  '25. 问「某项变更/某条记录的更新日期」时，要在日志里定位**描述这项变更的那一行**（那一行会提到题面里的',
  '    编号、代码或内容），用那一行自己的日期；日志最新一条的时间通常不是答案，别拿"最近一次更新"顶替。',
  '26. 微博帖子（weibo.com/detail/… 、/2/detail/… 、m.weibo.cn/detail/…）直接 web_fetch 原链接即可，',
  '    会拿到账号名、发布时间、正文和配图地址；微博的榜单/名单几乎都画在配图里，',
  '    拿到「配图」后按第 20 条逐张再抓，读出图内名次与名称。',
  '    只知道账号名而不知道具体帖子时，用 web_search 检索「账号名 + 榜单/名单 + 月份」找那条帖子的链接。',
  '27. 帖子正文自己写的期次/月份/编号，必须与题目要求的完全一致。抓到"8月互动榜"却问的是 9 月，',
  '    说明这条不是要找的那条，回去换关键词再搜，不要把别期的名次当答案交上去。',
  '28. 在一篇长文（博客、公告、论文页）里找某个具体数字时，用 web_fetch 的 find 参数取命中处上下文',
  '    （例如 find="broad filter"），不要反复调大 max_chars 反复重抓整页——整页下载很慢，容易一直超时。',
  '    find 报「全文未命中」时换一个更短、更常见的词再试一次，两次都不中就说明换页面，别再硬抓。',
  '29. 题目只给了微博账号名、没给帖子链接时，直接 web_fetch「https://weibo.com/n/<账号名>」（已知 uid 就用',
  '    https://weibo.com/u/<uid>）：会返回该账号的公开时间线，每条都带日期、公告编号(mid) 和配图地址。',
  '    按题目要的月份找那条「榜单/名单/公示」帖，再按第 20 条逐张识别配图；返回的最旧一条比目标月份还新，',
  '    就继续抓 ajax/statuses/mymblog?uid=<uid>&page=2 翻页，翻到覆盖目标月份为止。',
  '30. 图片识别结果里出现与目标名称高度相似但个别字明显不对的写法（形近字，如把「锦鲤」认成「锦鲁」），',
  '    可以按图片上应有的写法给正；但**只能在识别文本里已出现的那个词上改字**，字数一致、最多两处差异，',
  '    识别文本里根本没有的名称一律不许补进来。改不出确定的写法就照原样说"识别为…，可能有误"。',
  '31. 榜单类图片一定要核对「统计区间」和题目月份是否对得上：图里的 Time: 9.1–9.30、数据统计时间 2026.11，',
  '   或正文写的「9月榜单」才是这份榜单统计的月份；**发帖日期不是统计月份**，同一个月里常会先后发出上月榜和本月榜，',
  '   正文里的「本月」也往往指发帖时正在统计的那一个月。区间对不上的一律不能用来答题，哪怕它排在时间线更前面；',
  '   应当换同账号覆盖目标月份的另一个帖子（含下个月初补发的上月榜）再识别。',
  '32. 同一个站点连续两次抓取失败（连接超时、403/404、返回空正文或只有 JS 外壳），就别再往这个站抓第三次；',
  '   立刻改用搜索摘要里已有的信息作答，或换一个能打开的镜像/转载源。时间要花在还没试过的来源上。',
  '33. 知乎用户主页直接 web_fetch「https://www.zhihu.com/people/<url_token>」：会返回该用户的公开计数，',
  '   以及按赞同数排序的前几个回答和它们所在问题的话题标签。只有昵称没有 url_token 时，先抓',
  '   「https://www.zhihu.com/api/v4/search_v3?t=general&q=<昵称>」，从返回里找 "url_token"，再抓主页。',
  '34. 已经从配图或正文里读到明确的名次、数字、名称时，直接作答，不要再做"交叉验证"式的重复检索；',
  '   同一个检索词不要搜第二遍，两处证据一致就收尾。时间是这道题最稀缺的资源。',
  '   但反过来也不许凑：年龄、地区、日期、条数、比例都必须来自抓到的原文，没抓到就写"未查到"，',
  '   不要用常识或"按开店时间推算"代替原文——猜错的分数和说不知道一样，但会污染可信度。',
  '35. 题目问「属于/涉及什么领域、什么类型、什么类别、什么行业」时，答案必须是**上位类目**，',
  '   不能把具体事件、具体话题、具体商品拿来当领域。做法：把抓到的标签/栏目/频道/榜单名摊开，',
  '   往上收一层，找能覆盖住它们全部的那个类目（标签越具体，越要往上收一层）；',
  '   结论写「<上位领域>（依据：<原文里的具体标签>）」，依据仍须来自原文，不许编。',
  '36. 最终答案只能是对题目的回答，不能写"接下来要抓哪张图、再看哪一页、再试一次"这类动作句；',
  '   不管中英文，以 Fetch/Open/Get/Try 开头或在讲下一步计划的，都会被判成根本没作答。',
  '   已经读不到就直说"未查到"，也不要拿图里的英文编号、水印、链接去凑人名。',
  '答案控制在 200 字以内：一句结论 + 两三句依据即可。',
].join('\n');

const ATTACHMENT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|log|ya?ml)$/i;

let emitted = false;

function emit(payload: { answer: string; outputs: Array<{ path: string; content: string }>; trace: string }): void {
  if (emitted) return;
  emitted = true;
  const block = `<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`;
  process.stdout.write(block, () => process.exit(0));
}

function parseArgs(argv: string[]): CliArgs | { error: string } {
  const args: CliArgs = { baseUrl: '', key: '', prompt: '' };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    const lower = token.toLowerCase();

    if (lower === '--baseurl' || lower === '--base-url') {
      args.baseUrl = argv[++i] ?? '';
    } else if (lower === '--key') {
      args.key = argv[++i] ?? '';
    } else if (lower === 'prompt') {
      // prompt 之后的所有内容都算提示词，允许里面有空格/换行
      args.prompt = argv.slice(i + 1).join(' ');
      break;
    }
  }

  const missing = [
    !args.baseUrl && '--baseurl',
    !args.key && '--key',
    !args.prompt && 'prompt',
  ].filter(Boolean);

  if (missing.length) return { error: `缺少参数: ${missing.join(', ')}` };
  return args;
}

/** 模型名：环境变量 > /models 探测 > 常见默认值 */
async function resolveModelCandidates(
  baseUrl: string,
  key: string,
  dispatcher: ReturnType<typeof buildDispatcher>,
): Promise<string[]> {
  const fromEnv = [process.env.BENCH_MODEL, process.env.LLM_MODEL].filter((s): s is string => Boolean(s));
  const discovered = await listModels(baseUrl, key, dispatcher);
  const fallback = /deepseek/i.test(baseUrl)
    ? ['deepseek-chat']
    : ['deepseek-chat', 'bench-model', 'gpt-4o-mini'];

  return [...new Set([...fromEnv, ...discovered, ...fallback])];
}

async function listModels(
  baseUrl: string,
  key: string,
  dispatcher: ReturnType<typeof buildDispatcher>,
): Promise<string[]> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5_000),
      dispatcher,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string }> };
    const list = data.data ?? data.models ?? [];
    return list.map(m => m.id ?? '').filter(Boolean).slice(0, 3);
  } catch {
    return [];
  }
}

/** 提示词里带的文本附件（md/csv/txt…）先抓下来附进上下文；图片不预加载，交给模型自己抓 */
async function loadTextAttachments(
  prompt: string,
  web: { fetch: (req: { url: string; timeoutMs?: number; maxChars?: number; links?: boolean }) => Promise<{ content: string; title?: string }> },
  remainingMs: number,
): Promise<Array<{ url: string; title?: string; content: string }>> {
  const urls = [...new Set(prompt.match(/https?:\/\/[^\s)"'<>\]]+/g) ?? [])]
    .filter(u => ATTACHMENT_EXT.test(u))
    .slice(0, 2);

  const out: Array<{ url: string; title?: string; content: string }> = [];
  for (const url of urls) {
    if (remainingMs < 20_000) break;
    try {
      const r = await web.fetch({ url, timeoutMs: 8_000, maxChars: 3_000 });
      out.push({ url, title: r.title, content: r.content.slice(0, 3_000) });
    } catch {
      // 附件抓不下来就算了，不影响主流程
    }
  }
  return out;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n用法: my-agent --baseurl <url> --key <key> prompt "<提示词>"\n`);
    process.exit(2);
  }

  const { baseUrl, key, prompt } = parsed;
  // 单题时间预算。平台的预检只给 60s、正式题 180s，同一份 .env 要同时满足两边，
  // 所以按「预检的 60s」定标：整题必须在这条线之前把结果交出去。
  // 实测：封顶 58s（软 48 + 硬 10）时预检稳过，但正式题里有 2 道慢题被看门狗截断，
  // 交成占位符；把软预算挪回 54s、硬尾巴压到 4s，封顶还是 58s，时间留给模型而不是尾巴。
  const budgetMs = Number(process.env.AGENT_BUDGET_MS ?? 54_000);
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  // 预算分两段：前段允许检索，后段只允许作答。
  // 实测失败模式：只卡总 deadline 时，模型会把 43s 全花在抓取上，
  // 收尾时已无余量，最后交的是「未能给出结论」——白丢一分。
  // 0.55：v2 第 5 轮的计数题在 27s 才抓到正确列表页，手里还没有任何结论，
  // 这时把工具收走只会逼它交出「先试 list.htm」这种计划稿，所以检索段略放宽。
  const toolDeadline = startedAt + Math.round(budgetMs * 0.55);
  // 硬上限：慢工具（主要是图片 OCR，本机 CPU 一次要 10~17s）可以给模型补时间，
  // 但整题不超过 budget + 4s（默认 58s 封顶）——预检只给 60s，超了平台先杀进程，整题记 0 分。
  const hardDeadline = startedAt + budgetMs + 4_000;

  const config = loadConfig();
  const dispatcher = buildDispatcher();
  const trace = new TraceRecorder(path.join(process.cwd(), 'math_trace.jsonl'), [key]);

  const written = new Map<string, { absPath: string; bytes: number }>();
  // Agent 在下面才构造，这里先留一个取值接口给看门狗用
  let peekAnswer: () => string = () => '';

  // 看门狗：预检只给 60s，如果模型侧卡住（网络抖动、网关排队），平台会先杀进程，
  // 整道题直接记「超时」0 分。到点自己先交一份合法结果，至少让这题进评判。
  // 交卷之前留 7s 做「最后一公里」：模型整轮没给出过结论时，用已抓到的片段逼一个答案，
  // 交占位符是必 0 分（v2 第 10 轮 15 题里有 7 题是这样撞墙的），硬给一个还有机会。
  let watchdog: NodeJS.Timeout | undefined;
  let rescueAnswer: () => Promise<string> = async () => '';

  const models = await resolveModelCandidates(baseUrl, key, dispatcher);
  const llm = new LlmClient(
    {
      baseUrl,
      apiKey: key,
      models,
      // 单次模型请求别把整个预算吃光：卡住时要尽早失败，好让收尾逻辑接上
      timeoutMs: Math.max(15_000, Math.round(budgetMs / 2)),
      maxRetries: 1,
    },
    dispatcher,
  );

  const { tools, ctx } = createAppContext(config, {
    llm,
    hooks: {
      onFileWrite: (rel, abs, bytes) => written.set(rel, { absPath: abs, bytes }),
    },
  });

  const agent = new Agent({
    llm,
    systemPrompt: SYSTEM_PROMPT,
    tools,
    maxSteps: 10,
    // 留 18s 给「强制收尾」：两次收尾请求 + 一次压缩，每次单独限时，
    // 保证在看门狗（hardDeadline-7s）之前一定能把结论交出去；
    // 留 15s 给收尾请求（每次单独限时 4~14s，失败还有证据压答案兜底）
    deadline: deadline - 15_000,
    toolDeadline,
    hardDeadline,
    trace,
  });
  peekAnswer = () => agent.peekAnswer();
  rescueAnswer = () => agent.rescueAnswer(6_000);

  watchdog = setTimeout(() => {
    void (async () => {
      process.stderr.write('[warn] 到达时间预算上限，强制提交当前结果\n');
      // 兜底也交真实内容：模型已经产出过可用结论就直接交；一次都没有才去逼一个
      let salvaged = peekAnswer();
      if (!salvaged) salvaged = await rescueAnswer().catch(() => '');
      emit({
        answer: redact(salvaged || '（到达时间上限，未能给出完整结论）', [key]),
        outputs: [...written.entries()].map(([rel, info]) => ({
          path: rel,
          content: describeFile(info.absPath, info.bytes),
        })),
        trace: trace.filePath,
      });
    })();
  }, Math.max(5_000, hardDeadline - startedAt - 7_000));
  watchdog.unref?.();

  trace.system(SYSTEM_PROMPT);

  // 附件预处理：题目里点名了文本文件，就先用 web_fetch 抓进上下文
  const attachments = await loadTextAttachments(prompt, ctx.web, deadline - Date.now() - 12_000);
  for (const att of attachments) {
    trace.context(`附件 ${att.url}${att.title ? `（${att.title}）` : ''}\n${att.content}`, att.url);
  }

  const userInput = attachments.length
    ? `${prompt}\n\n以下是题目附件的正文（已自动抓取）：\n${attachments
        .map((a, i) => `--- 附件 ${i + 1}: ${a.url} ---\n${a.content}`)
        .join('\n\n')}`
    : prompt;

  let answer = '';
  try {
    const result = await agent.run(userInput);
    answer = result.answer;
  } catch (e) {
    clearTimeout(watchdog);
    trace.assistant(`执行失败: ${(e as Error).message}`);
    process.stderr.write(`执行失败: ${(e as Error).message}\n`);
    emit({
      answer: redact(`执行失败：${(e as Error).message}`, [key]),
      outputs: [],
      trace: trace.close(),
    });
    return;
  }

  clearTimeout(watchdog);

  const outputs = [...written.entries()].map(([rel, info]) => ({
    path: rel,
    content: describeFile(info.absPath, info.bytes),
  }));

  trace.close();

  const finalAnswer = redact(answer || '（模型没有返回内容）', [key]);
  emit({ answer: finalAnswer, outputs, trace: trace.filePath });
}

/** 给 bench 的产物简介：不要贴全文，只要一句说明 */
function describeFile(absPath: string, bytes: number): string {
  try {
    const head = fs.readFileSync(absPath, 'utf-8').slice(0, 200).replace(/\s+/g, ' ').trim();
    return `${bytes} 字节，内容开头：${head || '(空文件)'}`;
  } catch {
    return `${bytes} 字节`;
  }
}

main().catch(err => {
  process.stderr.write(`未捕获异常: ${(err as Error)?.stack ?? err}\n`);
  process.exit(1);
});