import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
for (const f of ["spike1-encoding-fts.mjs", "spike2-vector-bench.mjs", "spike3-model-distribution.mjs"]) {
  console.log(`\n=== ${f} ===`);
  execFileSync(process.execPath, [join(here, f), ...process.argv.slice(2)], { stdio: "inherit" });
}
