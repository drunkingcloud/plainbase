// 预归一化向量内存直算：入库前 L2 归一化，检索时点积即余弦相似度。
export function l2Normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

export interface ScoredIndex {
  index: number;
  score: number;
}

// matrix 为 row-major 的连续 Float32Array，rows 行、dim 列，均已归一化。
export function topKCosine(
  matrix: Float32Array,
  rows: number,
  dim: number,
  query: Float32Array,
  k: number,
): ScoredIndex[] {
  const q = l2Normalize(query);
  const best: ScoredIndex[] = [];
  let worst = -Infinity;
  for (let r = 0; r < rows; r++) {
    const base = r * dim;
    let dot = 0;
    for (let d = 0; d < dim; d++) dot += matrix[base + d] * q[d];
    if (best.length < k) {
      best.push({ index: r, score: dot });
      if (best.length === k) {
        best.sort((a, b) => a.score - b.score);
        worst = best[0].score;
      }
    } else if (dot > worst) {
      best[0] = { index: r, score: dot };
      best.sort((a, b) => a.score - b.score);
      worst = best[0].score;
    }
  }
  return best.sort((a, b) => b.score - a.score);
}

export function vecToBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToVec(buf: Buffer): Float32Array {
  // 复制一份，避免与 SQLite 返回的 Buffer 共享底层内存导致对齐问题
  const copy = new Uint8Array(buf.length);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}
