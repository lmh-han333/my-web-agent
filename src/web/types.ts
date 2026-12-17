/**
 * Web 检索层的公共类型。
 *
 * 设计要点：search 与 fetch 都是「能力接口 + 多实现」的形式，
 * 上层（WebService / Router / Tool）只依赖接口，不依赖具体后端。
 */

// ============ 搜索 ============

export interface WebSearchRequest {
  query: string;
  /** 期望条数，后端可自行截断 */
  maxResults?: number;
  /** 单次后端调用超时，默认 15s */
  timeoutMs?: number;
}

export interface WebSearchItem {
  title: string;
  url: string;
  /** 给模型看的摘要（可能被后端直接返回正文片段） */
  summary: string;
  /** 原始搜索摘要 */
  snippet?: string;
  /** 发布时间，ISO 字符串 */
  date?: string;
  /** 站点名 */
  siteName?: string;
  /** 权威度（DeepSeek 检索接口返回 1~5） */
  authority?: number;
  /** 后端自带的重排分（DeepSeek 检索接口返回） */
  rerankScore?: number;
  /** 哪些后端命中过该结果，融合后可能是多个，如 ['deepseek','bing'] */
  sources?: string[];
  /** 融合排序分（RRF） */
  score?: number;
}

export interface WebSearchResult {
  query: string;
  providerId: string;
  results: WebSearchItem[];
  /** 是否因为条数限制被截断 */
  truncated?: boolean;
  /** 该后端耗时（毫秒） */
  tookMs?: number;
  /** 该后端的错误信息（融合模式下用于汇报降级情况） */
  errors?: string[];
}

export interface WebSearchProvider {
  readonly id: string;
  /** 展示名，例如「DeepSeek 检索」 */
  readonly label?: string;
  /** 融合时的权重，默认 1 */
  readonly weight?: number;
  search(req: WebSearchRequest): Promise<WebSearchResult>;
}

// ============ 抓取 ============

export interface WebFetchRequest {
  url: string;
  timeoutMs?: number;
  /** 返回正文的最大字符数，默认 20000 */
  maxChars?: number;
  /** 只列出页面里的链接（翻页、找子栏目入口用），不返回正文 */
  links?: boolean;
  /** 在正文里按关键词取片段（长文档里定位某个数字/句子），只回命中处上下文 */
  find?: string;
  /** find 的上下文半径（字符），默认 500 */
  findWindow?: number;
}

export interface WebFetchResult {
  /** 请求的原始 URL */
  url: string;
  /** 跟随重定向后的最终 URL */
  finalUrl: string;
  status: number;
  contentType: string;
  title?: string;
  content: string;
  /** 是否因为长度限制被截断 */
  truncated?: boolean;
  /** 实际下载字节数 */
  bytes?: number;
}

export interface WebFetchProvider {
  readonly id: string;
  fetch(req: WebFetchRequest): Promise<WebFetchResult>;
}

// ============ 站点适配器 ============

/**
 * 站点适配器：某些站点页面被反爬（403 / 登录墙）但公开接口仍可读。
 * 适配器命中时优先执行；返回 null 或抛错都会回退到通用抓取后端。
 */
export interface SiteAdapter {
  readonly id: string;
  /** 是否接管该 URL */
  match(url: URL): boolean;
  /** 结构化读取；无法处理时返回 null */
  read(url: URL, opts: { timeoutMs: number }): Promise<WebFetchResult | null>;
}