// Live Bridge 单元测试：校验 401 未授权、403 Origin 跨站拒绝、/status、/logs、/action 及关闭时清理 bridge.json。
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLiveBridge } from "../src/bridge.mjs";

const dir = mkdtempSync(join(tmpdir(), "plainbase-bridge-test-"));
const bridge = createLiveBridge({
  userDataDir: dir,
  port: 0,
  getState: async () => ({ notebookId: "abc123", fts5: true, ui: { drawerOpen: false } }),
  getLogs: async (limit) => [{ ts: "2026-12-30T00:00:00Z", level: "error", source: "renderer", message: "boom" }].slice(-limit),
  onAction: async (action, body) => ({ action, echoed: body?.question ?? null }),
});

try {
  const { port, bridgeFile } = await bridge.start();
  assert.ok(port > 0, "应绑定有效端口");
  assert.ok(existsSync(bridgeFile), "启动后应写入 bridge.json");
  const info = JSON.parse(readFileSync(bridgeFile, "utf-8"));
  assert.equal(info.port, port);
  assert.ok(typeof info.token === "string" && info.token.length >= 32);

  const base = `http://127.0.0.1:${port}`;
  const unauth = await fetch(`${base}/status`);
  assert.equal(unauth.status, 401, "无 Bearer Token 必须返回 401");

  const withOrigin = await fetch(`${base}/status`, {
    headers: { authorization: `Bearer ${info.token}`, origin: "https://evil.example" },
  });
  assert.equal(withOrigin.status, 403, "带 Origin 头必须返回 403");

  const statusResp = await fetch(`${base}/status`, {
    headers: { authorization: `Bearer ${info.token}` },
  });
  assert.equal(statusResp.status, 200);
  const statusData = await statusResp.json();
  assert.equal(statusData.notebookId, "abc123");
  assert.equal(statusData.ui.drawerOpen, false);

  const logsResp = await fetch(`${base}/logs?limit=10`, {
    headers: { authorization: `Bearer ${info.token}` },
  });
  assert.equal(logsResp.status, 200);
  const logsData = await logsResp.json();
  assert.equal(logsData.logs.length, 1);
  assert.equal(logsData.logs[0].message, "boom");

  const actionResp = await fetch(`${base}/action`, {
    method: "POST",
    headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "ask", question: "测试提问" }),
  });
  assert.equal(actionResp.status, 200);
  const actionData = await actionResp.json();
  assert.equal(actionData.ok, true);
  assert.equal(actionData.result.echoed, "测试提问");

  await bridge.close();
  assert.ok(!existsSync(bridgeFile), "关闭后应删除 bridge.json");
  console.log("bridge 测试通过: 401 / 403 Origin / status / logs / action / bridge.json 清理");
} finally {
  await bridge.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
