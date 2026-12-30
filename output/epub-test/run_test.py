#!/usr/bin/env python3
"""真实语料测试: Laughable Loves epub 提取文本 -> 嵌入 -> 混合检索 -> 重排 -> 带引用作答。
凭据走 Muse Secure Vault 连接器, 脚本内无 Key。报告只含短引与定位, 不复制长原文。"""
import json, math, re, sqlite3, struct, sys, time, urllib.request
from pathlib import Path
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://api.siliconflow.cn/v1"
import os
EMBED, RERANK = "Qwen/Qwen3-Embedding-0.6B", "Qwen/Qwen3-Reranker-0.6B"
CHAT = os.environ.get("KB_CHAT_MODEL", "Qwen/Qwen2.5-7B-Instruct")
DB = Path(__file__).parent / "kb.db"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args): raise RuntimeError("redirect refused")

def call(path, body):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"content-type": "application/json"})
    add_surrogate_to_request(req, "custom.siliconflow", allowed_hosts=["api.siliconflow.cn"])
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=120) as r:
        return read_json_response(r)

def embed(texts):
    out, tokens = [], 0
    for i in range(0, len(texts), 32):
        resp = call("/embeddings", {"model": EMBED, "input": texts[i:i+32]})
        out += [d["embedding"] for d in sorted(resp["data"], key=lambda x: x["index"])]
        tokens += resp.get("usage", {}).get("total_tokens", 0)
    return out, tokens

def normalize(v):
    n = math.sqrt(sum(x*x for x in v)) or 1
    return [x/n for x in v]

def bigram_tokens(text):
    out = []
    for run in re.findall(r"[\u4e00-\u9fff]+", text):
        out += [run[j:j+2] for j in range(len(run)-1)] or [run]
    out += re.findall(r"[a-z0-9]+", text.lower())
    return out

QUESTIONS = [
    ("细节-英文", "What does Mr. Zaturecky want from the narrator, and why does the narrator keep avoiding him?"),
    ("细节-中文跨语言", "第一篇故事里，扎图雷茨基先生想让叙述者帮他做什么？叙述者为什么一直躲着他？"),
    ("细节-搭车游戏", "In the hitchhiking game story, what game do the young man and the girl start playing at the gas station, and how does it change their relationship?"),
    ("细节-哈维尔医生", "Why does Dr. Havel go to the spa, and what does he try to prove to himself there?"),
    ("细节-爱德华", "Why does Eduard pretend to believe in God, and what trouble does his pretence cause at school?"),
    ("跨篇综合", "Across these stories, how do characters use lies or role-playing in their love affairs? Give examples from at least two stories."),
    ("无答案拒答", "What is the narrator's bank account number and home address in Prague?"),
]

def main():
    db = sqlite3.connect(DB)
    chunks = db.execute("SELECT c.id, f.rel_path, c.heading, c.start_line, c.end_line, c.text FROM chunks c JOIN files f ON f.id=c.file_id ORDER BY c.id").fetchall()
    print(f"chunks={len(chunks)}")
    existing = db.execute("SELECT count(*) FROM embeddings WHERE profile_id=?", (EMBED,)).fetchone()[0]
    if existing < len(chunks):
        t0 = time.time()
        vecs, tokens = embed([c[5] for c in chunks])
        for (cid, *_), vec in zip(chunks, vecs):
            nv = normalize(vec)
            db.execute("INSERT OR REPLACE INTO embeddings(chunk_id, profile_id, dim, vector) VALUES (?,?,?,?)",
                       (cid, EMBED, len(nv), struct.pack(f"<{len(nv)}f", *nv)))
        db.commit()
        print(f"embedded {len(vecs)} chunks, {tokens} tokens, {time.time()-t0:.1f}s")
    else:
        print("embeddings already present, reuse")

    stored = {cid: struct.unpack(f"<{dim}f", blob) for cid, dim, blob in
              db.execute("SELECT chunk_id, dim, vector FROM embeddings WHERE profile_id=?", (EMBED,))}
    by_id = {c[0]: c for c in chunks}
    report = []

    qvecs, qtokens = embed([q for _, q in QUESTIONS])
    print(f"query embed tokens={qtokens}")
    for (label, q), qv in zip(QUESTIONS, qvecs):
        qn = normalize(qv)
        vec_rank = sorted(stored, key=lambda cid: -sum(a*b for a, b in zip(qn, stored[cid])))[:30]
        qtoks = list(dict.fromkeys(bigram_tokens(q)))
        fts_rank = []
        if qtoks:
            fts_q = " OR ".join(f'"{t}"' for t in qtoks)
            fts_rank = [r[0] for r in db.execute(
                "SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT 30", (fts_q,))]
        rrf = {}
        for rank_list in (vec_rank, fts_rank):
            for rank, cid in enumerate(rank_list):
                rrf[cid] = rrf.get(cid, 0) + 1/(60+rank+1)
        fused = sorted(rrf, key=lambda cid: -rrf[cid])[:20]
        rr = call("/rerank", {"model": RERANK, "query": q, "documents": [by_id[c][5] for c in fused], "top_n": len(fused)})
        ranked = [(fused[r["index"]], r["relevance_score"]) for r in rr["results"]]
        top = ranked[:6]
        ctx = "\n\n".join(f"[{n+1}] file: {by_id[c][1]} | heading: {by_id[c][2]} | lines L{by_id[c][3]}-L{by_id[c][4]}\n{by_id[c][5]}" for n, (c, s) in enumerate(top))
        chat = call("/chat/completions", {"model": CHAT, "temperature": 0.2, "max_tokens": 700, "messages": [
            {"role": "system", "content": "You are a rigorous research assistant for a local library. Every factual claim must come from the given sources and carry a [N] citation matching the source number. If the sources do not contain the answer, say exactly: 当前选中的资料中未找到相关内容。Answer in the language of the question. Paraphrase, do not copy long passages."},
            {"role": "user", "content": ctx + "\n\nQuestion: " + q}]})
        answer = chat["choices"][0]["message"]["content"].strip()
        cited = sorted(set(int(x) for x in re.findall(r"\[N?(\d+)\]", answer)))
        print(f"\n=== {label}: {q}")
        print("rerank top6:", [(by_id[c][1], by_id[c][2][:20], round(s, 4)) for c, s in top])
        print("answer:", answer[:900])
        print("cited:", cited, "valid:", all(1 <= c <= len(top) for c in cited))
        report.append((label, q, [(by_id[c][1], by_id[c][2], by_id[c][3], by_id[c][4], round(s, 4)) for c, s in top], answer, cited))

    out = Path(__file__).parent / os.environ.get("KB_REPORT", "report.md")
    lines = ["# Laughable Loves 真实语料检索测试（2026-12-29）", "",
             f"语料: epub 提取 7 个故事文件, {len(chunks)} 切片。搭配: {EMBED} + FTS5 bigram + RRF + {RERANK} + {CHAT}。", ""]
    for label, q, top, answer, cited in report:
        lines += [f"## {label}", f"问题: {q}", "", "重排 Top6 定位:"]
        lines += [f"- {f} | {h} | L{a}-L{b} | score {s}" for f, h, a, b, s in top]
        lines += ["", "回答:", "", answer, "", f"引用编号: {cited}", ""]
    out.write_text("\n".join(lines), encoding="utf-8")
    print("\nreport:", out)

if __name__ == "__main__":
    main()
