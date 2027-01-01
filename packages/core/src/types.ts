export interface EmbeddingProfile {
  id: string;
  provider: "openai-compatible" | "ollama";
  baseUrl: string;
  model: string;
  secretRef?: string;
  dimensions: number;
  batchSize: number;
  queryPrefix: string;
  documentPrefix: string;
  isLocal: boolean;
}

export interface RerankProfile {
  enabled: boolean;
  baseUrl: string;
  model: string;
  secretRef?: string;
  // 按 Spike 实测的模型分数分布可选设置；默认不做硬过滤，只取 topK
  minScoreThreshold?: number;
}

export interface ChatModelProfile {
  id: string;
  baseUrl: string;
  model: string;
  secretRef?: string;
  contextWindow: number;
  outputReserveTokens?: number;
  fullReadMaxTokens: number;
}

// MCP 工具返回的稳定定位对象；展示编号 [N] 由客户端 CitationRegistry 分配
export interface SourceLocator {
  chunkId: number;
  notebookId: string;
  file: string;
  fileSha256: string;
  heading: string;
  startLine: number;
  endLine: number;
  text: string;
  score?: number;
}

export interface Scope {
  notebookId: string;
  allowedFileIds?: number[];
}
