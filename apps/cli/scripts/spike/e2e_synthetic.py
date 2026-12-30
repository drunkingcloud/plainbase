#!/usr/bin/env python3
"""End-to-end synthetic retrieval: embed + FTS5 bigram + RRF + rerank + grounded chat.
Credential comes from Muse Secure Vault via custom.siliconflow surrogate. No key in file."""
import json, math, re, sqlite3, sys, time, urllib.request, urllib.error
from pathlib import Path
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://api.siliconflow.cn/v1"
EMBED_MODEL = "Qwen/Qwen3-Embedding-0.6B"
RERANK_MODEL = "Qwen/Qwen3-Reranker-0.6B"
CHAT_MODEL = "Qwen/Qwen2.5-7B-Instruct"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")

def call(path, body):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"content-type": "application/json"})
    add_surrogate_to_request(req, "custom.siliconflow", allowed_hosts=["api.siliconflow.cn"])
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=90) as resp:
        return read_json_response(resp)

# synthetic corpus: (file, heading, line_start, text)
CHUNKS = [
    ("架构.md", "混合检索", 10, "混合检索由向量召回与 BM25 关键词检索两路组成。两路候选先按 RRF 倒数排名融合去重，再交给重排模型精排，最后取分数最高的片段进入对话上下文。"),
    ("架构.md", "存储", 22, "知识库使用单个 SQLite 文件存储。全文检索用 FTS5 加中文字符 bigram 预分词，向量以预归一化 Float32 BLOB 保存，查询时先按文件白名单过滤再在内存里算余弦相似度。"),
    ("架构.md", "引用", 35, "引用编号由客户端统一分配，服务端只返回稳定的片段定位符。聊天记录持久化原文快照、文件哈希与行号，文件被修改后先校验哈希再尝试重定位。"),
    ("架构.md", "安全", 48, "本地 HTTP 服务必须校验 Origin 与 Host 并要求 Bearer token，防止 DNS rebinding 攻击。API Key 只存 Windows 凭据管理器，配置文件里只有 secretRef 引用。"),
    ("模型配置.md", "嵌入与重排", 5, "嵌入模型负责把文本变成向量，重排模型负责对候选片段逐一打分。Ollama 本地没有原生重排端点，纯本地模式下重排功能关闭，界面需要明确提示。"),
    ("模型配置.md", "云端索引", 14, "把本地文本发到云端做嵌入之前必须逐笔记本显式开启同意，并支持 .kbignore 排除敏感文件。更换嵌入模型需要全量重建索引，执行前先估算 token 量与费用并确认。"),
    ("模型配置.md", "对话模型", 26, "对话模型与嵌入、重排分开配置。选中文本总量在阈值内时走全文直读模式，超过阈值才走检索模式，阈值按对话模型的上下文窗口配置。"),
    ("生活笔记.md", "红烧肉", 3, "红烧肉小火慢炖四十分钟，冰糖炒糖色是关键。五花肉先焯水去腥，再加生抽老抽和八角。"),
    ("生活笔记.md", "旅行", 12, "去京都建议住在四条河原町附近，公交方便。岚山竹林清晨人少，适合早起去拍照。"),
    ("生活笔记.md", "健身", 20, "深蹲注意膝盖方向与脚尖一致，核心收紧。每周练腿两次，组间休息九十秒。"),
    ("财务.md", "预算", 4, "家庭月度预算中房租占三成，餐饮占两成。应急基金目标是六个月生活费，放在货币基金里。"),
    ("财务.md", "保险", 15, "重疾险保额建议覆盖三年收入，医疗险选保证续保的产品。投保前如实健康告知。"),
    ("技术随笔.md", "Electron", 6, "Electron 打包时原生模块不能放在 asar 内部运行，需要配置 unpack。主进程的 Node 版本与系统 Node 可能不一致，内置模块可用性要实测。"),
    ("技术随笔.md", "分词", 18, "中文全文检索的难点是分词。字符 bigram 切分简单确定，不依赖词典，对专有名词友好，代价是索引体积变大、BM25 分数区分度有限。"),
    ("技术随笔.md", "缓存", 30, "提示词缓存要求前缀稳定。检索片段应拼在当前用户消息附近，而不是塞进系统提示词，否则每轮都会打穿缓存。"),
    ("技术随笔.md", "评测", 42, "检索系统上线前要建评测集，包含细节查找、跨文档综合、多轮追问和无答案拒答四类问题。细节召回与引用准确率不达标就不进下一阶段。"),
]

QUESTIONS = [
    "混合检索的流程是什么？候选片段最后怎么进入对话上下文？",
    "纯本地模式下重排怎么办？云端做嵌入又要注意什么？",
    "资料里记录的公司年度预算是多少？",
]

def bigram_tokens(text):
    tokens, buf = [], ""
    for ch in text.lower():
        if re.match(r"[a-z0-9]", ch):
            buf += ch; continue
        if buf: tokens.append(buf); buf = ""
        if "\u4e00" <= ch <= "\u9fff":
            tokens.append(ch)
    if buf: tokens.append(buf)
    # merge adjacent single CJK chars into bigrams where they were consecutive in source
    out, i = [], 0
    cjk_runs = re.findall(r"[\u4e00-\u9fff]+", text)
    for run in cjk_runs:
        out += [run[j:j+2] for j in range(len(run) - 1)] or [run]
    out += re.findall(r"[a-z0-9]+(?:[-.][a-z0-9]+)*", text.lower())
    return out

def fts_text(text):
    return " ".join(bigram_tokens(text))

def cos(a, b):
    dot = sum(x * y for x, y in zip(a, b))
    return dot / (math.sqrt(sum(x*x for x in a)) * math.sqrt(sum(y*y for y in b)))

def main():
    report = []
    def log(s=""):
        print(s); report.append(s)

    t0 = time.time()
    emb = call("/embeddings", {"model": EMBED_MODEL, "input": [c[3] for c in CHUNKS] + QUESTIONS})
    vecs = [d["embedding"] for d in sorted(emb["data"], key=lambda x: x["index"])]
    chunk_vecs, query_vecs = vecs[:len(CHUNKS)], vecs[len(CHUNKS):]
    log(f"嵌入完成: {len(CHUNKS)} 切片, {len(vecs[0])} 维, {time.time()-t0:.1f}s, usage={emb.get('usage')}")

    db = sqlite3.connect(":memory:")
    db.execute("CREATE VIRTUAL TABLE fts USING fts5(body)")
    for i, c in enumerate(CHUNKS):
        db.execute("INSERT INTO fts(rowid, body) VALUES (?, ?)", (i, fts_text(c[3])))

    for qi, q in enumerate(QUESTIONS):
        log(f"\n=== 问题 {qi+1}: {q}")
        vec_rank = sorted(range(len(CHUNKS)), key=lambda i: -cos(query_vecs[qi], chunk_vecs[i]))[:8]
        log("向量路 Top8: " + ", ".join(f"{CHUNKS[i][0]}#{CHUNKS[i][1]}({cos(query_vecs[qi], chunk_vecs[i]):.3f})" for i in vec_rank))
        qtokens = list(dict.fromkeys(bigram_tokens(q)))
        fts_query = " OR ".join(f'"{t}"' for t in qtokens)
        rows = db.execute("SELECT rowid, bm25(fts) FROM fts WHERE fts MATCH ? ORDER BY bm25(fts) LIMIT 8", (fts_query,)).fetchall()
        fts_rank = [r[0] for r in rows]
        log("FTS 路 Top8: " + ", ".join(f"{CHUNKS[i][0]}#{CHUNKS[i][1]}" for i in fts_rank))
        rrf = {}
        for rank_list in (vec_rank, fts_rank):
            for rank, i in enumerate(rank_list):
                rrf[i] = rrf.get(i, 0) + 1 / (60 + rank + 1)
        fused = sorted(rrf, key=lambda i: -rrf[i])[:10]
        log("RRF 融合 Top10: " + ", ".join(f"{CHUNKS[i][0]}#{CHUNKS[i][1]}" for i in fused))
        rr = call("/rerank", {"model": RERANK_MODEL, "query": q, "documents": [CHUNKS[i][3] for i in fused], "top_n": len(fused)})
        ranked = [(fused[r["index"]], r["relevance_score"]) for r in rr["results"]]
        log("重排后: " + ", ".join(f"{CHUNKS[i][0]}#{CHUNKS[i][1]}({s:.4f})" for i, s in ranked))
        top = ranked[:4]
        ctx = "\n".join(f"[{n+1}] 文件: {CHUNKS[i][0]} | {CHUNKS[i][1]} | 行号: L{CHUNKS[i][2]}-L{CHUNKS[i][2]+4}\n{CHUNKS[i][3]}" for n, (i, s) in enumerate(top))
        chat = call("/chat/completions", {"model": CHAT_MODEL, "temperature": 0.2, "max_tokens": 500, "messages": [
            {"role": "system", "content": "你是一个严谨的本地资料库研究助手。所有事实必须来自给定来源，每个关键论断后用 [N] 标注来源编号，编号必须与来源一致。来源未提及则直接说“当前选中的资料中未找到相关内容”，禁止用通用知识补充。"},
            {"role": "user", "content": ctx + "\n\n问题：" + q}]})
        answer = chat["choices"][0]["message"]["content"].strip()
        cited = sorted(set(int(x) for x in re.findall(r"\[N?(\d+)\]", answer)))
        valid = all(1 <= c <= len(top) for c in cited)
        log(f"对话模型回答 ({CHAT_MODEL}, usage={chat.get('usage')}):\n{answer}")
        log(f"引用校验: 引用编号={cited}, 全部有效={valid}")

    out = Path(__file__).resolve().parents[4] / "output" / "e2e-synthetic-2026-12-29.md"
    out.write_text("# 合成语料端到端检索实测（2026-12-29）\n\n搭配: Qwen3-Embedding-0.6B + FTS5 bigram + RRF + Qwen3-Reranker-0.6B + Qwen2.5-7B-Instruct\n\n```\n" + "\n".join(report) + "\n```\n", encoding="utf-8")
    print(f"\n报告已写入 {out}")

if __name__ == "__main__":
    main()
