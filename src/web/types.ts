// ============ 搜索相关 ============
export interface WebSearchRequest {
  query: string;
  maxResults?: number;
}

export interface WebSearchResult {
  query: string;
  results: Array<{
    title: string;
    url: string;
    summary: string;
    content?: string;
  }>;
  providerId: string;
  truncated?: boolean;
}

export interface WebSearchProvider {
  readonly id: string;
  search(req: WebSearchRequest): Promise<WebSearchResult>;
}