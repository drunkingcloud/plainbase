// 本地 Live Bridge HTTP 服务：仅监听 127.0.0.1，每次启动随机 Bearer Token 写入 userData/bridge.json，
// 拒绝带 Origin 头的浏览器请求（防 DNS rebinding），供本机 MCP --admin 实时诊断与控制桌面端。
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        reject(new Error("请求体超过 1MB 上限"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

export function createLiveBridge({
  userDataDir,
  port = 18769,
  getState,
  getLogs,
  onAction,
}) {
  const token = randomBytes(24).toString("hex");
  const bridgeFile = join(userDataDir, "bridge.json");
  let server = null;
  let actualPort = null;

  const handleRequest = async (req, res) => {
    if (req.headers.origin) {
      return sendJson(res, 403, { error: "拒绝带 Origin 头的浏览器跨站请求" });
    }
    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: "缺少或无效的 Bearer Token" });
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (req.method === "GET" && url.pathname === "/status") {
        const state = await getState();
        return sendJson(res, 200, state);
      }
      if (req.method === "GET" && url.pathname === "/logs") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 200);
        const logs = await getLogs(limit);
        return sendJson(res, 200, { logs });
      }
      if (req.method === "POST" && url.pathname === "/action") {
        const body = await readJsonBody(req);
        const action = String(body?.action ?? "").trim();
        if (!action) return sendJson(res, 400, { error: "缺少 action 字段" });
        const result = await onAction(action, body);
        return sendJson(res, 200, { ok: true, result });
      }
      return sendJson(res, 404, { error: `未知接口: ${req.method} ${url.pathname}` });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
    }
  };

  const listen = (targetPort) =>
    new Promise((resolve, reject) => {
      const s = createServer(handleRequest);
      s.once("error", reject);
      s.listen(targetPort, "127.0.0.1", () => {
        s.removeListener("error", reject);
        resolve(s);
      });
    });

  return {
    getPort: () => actualPort,
    getBridgeFile: () => bridgeFile,
    async start() {
      try {
        server = await listen(port);
      } catch (err) {
        if (err?.code === "EADDRINUSE") {
          server = await listen(0);
        } else {
          throw err;
        }
      }
      actualPort = server.address().port;
      mkdirSync(userDataDir, { recursive: true });
      writeFileSync(
        bridgeFile,
        JSON.stringify({
          port: actualPort,
          token,
          pid: process.pid,
          startedAt: new Date().toISOString(),
        }, null, 2),
      );
      return { port: actualPort, bridgeFile };
    },
    async close() {
      if (server) {
        await new Promise((resolve) => server.close(() => resolve()));
        server = null;
      }
      try { unlinkSync(bridgeFile); } catch { /* ignore */ }
    },
  };
}
