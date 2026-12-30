// Spike 3：embedding 前缀效果 + rerank 分数分布（需真实 API 配置，不伪造数据）
// 环境变量：
//   KB_EMBED_BASE_URL / KB_EMBED_MODEL / KB_EMBED_API_KEY（可选，本地 Ollama 可空）
//   KB_RERANK_BASE_URL / KB_RERANK_MODEL / KB_RERANK_API_KEY（可选）
//   KB_QUERY_PREFIX（可选，如 Qwen3-Embedding 的指令前缀）
// 未配置时明确跳过并说明缺什么，绝不生成假分数。
const samples = [
  { label: "强相关", query: "本地知识库如何做混合检索", doc: "混合检索由向量召回与 BM25 关键词检索两路组成，融合后用重排模型精排。" },
  { label: "弱相关", query: "本地知识库如何做混合检索", doc: "知识库软件的界面通常分为来源面板、对话区和原文预览三栏。" },
  { label: "无关", query: "本地知识库如何做混合检索", doc: "红烧肉需要小火慢炖四十分钟，冰糖炒糖色是关键步骤。" },
];

async function postJson(url, body, apiKey) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const embedBase = process.env.KB_EMBED_BASE_URL;
if (embedBase) {
  const model = process.env.KB_EMBED_MODEL;
  const prefix = process.env.KB_QUERY_PREFIX ?? "";
  for (const withPrefix of [false, true]) {
    if (withPrefix && !prefix) continue;
    const inputs = samples.map((s) => (withPrefix ? prefix + s.query : s.query)).concat(samples.map((s) => s.doc));
    const out = await postJson(`${embedBase.replace(/\/$/, "")}/embeddings`, { model, input: inputs }, process.env.KB_EMBED_API_KEY);
    const vecs = out.data.map((d) => d.embedding);
    const cos = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0) /
      Math.sqrt(a.reduce((s, x) => s + x * x, 0) * b.reduce((s, x) => s + x * x, 0));
    console.log(`embedding ${model} prefix=${withPrefix} dim=${vecs[0].length}`);
    samples.forEach((s, i) => console.log(`  ${s.label}: cos=${cos(vecs[i], vecs[samples.length + i]).toFixed(4)}`));
  }
} else {
  console.log("跳过 embedding 分布：未设置 KB_EMBED_BASE_URL / KB_EMBED_MODEL");
}

const rerankBase = process.env.KB_RERANK_BASE_URL;
if (rerankBase) {
  const out = await postJson(`${rerankBase.replace(/\/$/, "")}/rerank`, {
    model: process.env.KB_RERANK_MODEL,
    query: samples[0].query,
    documents: samples.map((s) => s.doc),
    top_n: samples.length,
  }, process.env.KB_RERANK_API_KEY);
  console.log(`rerank ${process.env.KB_RERANK_MODEL} 原始分数:`);
  for (const r of out.results) console.log(`  ${samples[r.index].label}: score=${r.relevance_score}`);
} else {
  console.log("跳过 rerank 分布：未设置 KB_RERANK_BASE_URL / KB_RERANK_MODEL");
}
