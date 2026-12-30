// 中文字符 bigram 预切分：CJK 连续串切为重叠二元组，拉丁词/数字保留完整词。
// 索引端与查询端必须使用同一函数，否则 FTS5 匹配失效。
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();
  let i = 0;
  while (i < lower.length) {
    const ch = lower[i];
    if (CJK.test(ch)) {
      let j = i;
      while (j < lower.length && CJK.test(lower[j])) j++;
      const run = lower.slice(i, j);
      if (run.length === 1) tokens.push(run);
      else for (let k = 0; k < run.length - 1; k++) tokens.push(run.slice(k, k + 2));
      i = j;
    } else if (/[a-z0-9]/.test(ch)) {
      let j = i;
      while (j < lower.length && /[a-z0-9._\-/]/.test(lower[j])) j++;
      tokens.push(lower.slice(i, j).replace(/^[._\-/]+|[._\-/]+$/g, ""));
      i = j;
    } else {
      i++;
    }
  }
  return tokens.filter(Boolean);
}

export function toFtsText(text: string): string {
  return tokenize(text).join(" ");
}

// 查询端：多 token 用 OR 连接交给 BM25 排序，避免短语匹配过严导致零召回。
export function toFtsQuery(text: string): string {
  const toks = [...new Set(tokenize(text))];
  return toks.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}
