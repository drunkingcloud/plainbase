// Spike 2：2 万切片 x 1024 维 BLOB 向量内存余弦直算性能
import { DatabaseSync } from "node:sqlite";
import { l2Normalize, topKCosine, vecToBlob, blobToVec } from "../../../../packages/core/src/index.ts";

const ROWS = 20000, DIM = 1024;
const matrix = new Float32Array(ROWS * DIM);
for (let r = 0; r < ROWS; r++) {
  const v = new Float32Array(DIM);
  for (let d = 0; d < DIM; d++) v[d] = Math.random() * 2 - 1;
  matrix.set(l2Normalize(v), r * DIM);
}
console.log(`矩阵: ${ROWS} x ${DIM} float32 = ${(matrix.byteLength / 1048576).toFixed(1)} MB`);

const query = new Float32Array(DIM).map(() => Math.random() * 2 - 1);
// 植入一个已知最近邻验证正确性
matrix.set(l2Normalize(query), 12345 * DIM);

for (let trial = 0; trial < 5; trial++) {
  const t0 = performance.now();
  const top = topKCosine(matrix, ROWS, DIM, query, 8);
  const ms = performance.now() - t0;
  console.log(`全量扫描 trial ${trial + 1}: ${ms.toFixed(1)} ms, top1 index=${top[0].index} score=${top[0].score.toFixed(4)}`);
}

// SQLite BLOB 往返：写入 2000 条后按白名单子集读出再打分
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE chunks(id INTEGER PRIMARY KEY, file_id INTEGER, embedding BLOB)");
const ins = db.prepare("INSERT INTO chunks(id, file_id, embedding) VALUES (?, ?, ?)");
const t0 = performance.now();
db.exec("BEGIN");
for (let r = 0; r < 2000; r++) ins.run(r, r % 50, vecToBlob(matrix.subarray(r * DIM, (r + 1) * DIM)));
db.exec("COMMIT");
console.log(`SQLite 写入 2000 条 BLOB: ${(performance.now() - t0).toFixed(0)} ms`);

const t1 = performance.now();
const rows = db.prepare("SELECT id, embedding FROM chunks WHERE file_id IN (1,2,3,4,5)").all();
const sub = new Float32Array(rows.length * DIM);
rows.forEach((row, i) => sub.set(blobToVec(row.embedding), i * DIM));
const top = topKCosine(sub, rows.length, DIM, query, 8);
console.log(`白名单子集 ${rows.length} 条读出+打分: ${(performance.now() - t1).toFixed(1)} ms, top1 id=${rows[top[0].index].id}`);
