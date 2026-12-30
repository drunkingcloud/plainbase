// updater 离线测试：版本比较、dev 模式禁用、portable 检查与静默失败、nsis 状态流转。
import assert from "node:assert";
import { EventEmitter } from "node:events";
import { compareVersions, createUpdater } from "../src/updater.mjs";

assert.equal(compareVersions("0.2.0", "0.1.9"), 1);
assert.equal(compareVersions("v1.0.0", "1.0.0"), 0);
assert.equal(compareVersions("0.1.0", "0.1.1"), -1);
assert.equal(compareVersions("1.2", "1.2.0"), 0);
assert.equal(compareVersions("0.2.0-beta.1", "0.1.9"), 1);

// dev 模式
{
  const u = createUpdater({
    app: { isPackaged: false, getVersion: () => "0.1.0" },
    shell: { openExternal: async () => {} },
    autoUpdater: null,
    env: {},
  });
  assert.equal(u.getState().mode, "dev");
  assert.equal(u.getState().phase, "unsupported");
  assert.equal((await u.check()).phase, "unsupported");
}

// portable 模式：有新版本 & 静默网络失败
{
  const opened = [];
  const u = createUpdater({
    app: { isPackaged: true, getVersion: () => "0.1.0" },
    shell: { openExternal: async (url) => opened.push(url) },
    autoUpdater: null,
    env: { PORTABLE_EXECUTABLE_DIR: "C:\\Portable" },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ tag_name: "v0.2.0", html_url: "https://example.com/r/0.2.0" }),
    }),
  });
  assert.equal(u.getState().mode, "portable");
  const st = await u.check();
  assert.equal(st.phase, "available");
  assert.equal(st.latestVersion, "0.2.0");
  await u.download();
  assert.deepEqual(opened, ["https://example.com/r/0.2.0"]);

  const offline = createUpdater({
    app: { isPackaged: true, getVersion: () => "0.1.0" },
    shell: { openExternal: async () => {} },
    autoUpdater: null,
    env: { PORTABLE_EXECUTABLE_DIR: "C:\\Portable" },
    fetchImpl: async () => { throw new Error("network down"); },
  });
  assert.equal((await offline.check({ silent: true })).phase, "idle");
  assert.equal((await offline.check({ silent: false })).phase, "error");
}

// nsis 模式：发现更新 -> 下载 -> 重启安装 + 静默错误
{
  class FakeAutoUpdater extends EventEmitter {
    autoDownload = true;
    autoInstallOnAppQuit = false;
    installed = false;
    failNext = false;
    async checkForUpdates() {
      this.emit("checking-for-update");
      if (this.failNext) {
        const err = new Error("timeout");
        this.emit("error", err);
        throw err;
      }
      this.emit("update-available", { version: "0.3.0" });
    }
    async downloadUpdate() {
      this.emit("download-progress", { percent: 55.4 });
      this.emit("update-downloaded", { version: "0.3.0" });
    }
    quitAndInstall() { this.installed = true; }
  }
  const fake = new FakeAutoUpdater();
  const events = [];
  const u = createUpdater({
    app: { isPackaged: true, getVersion: () => "0.1.0" },
    shell: { openExternal: async () => {} },
    autoUpdater: fake,
    onStatus: (s) => events.push(s.phase),
    env: {},
  });
  assert.equal(fake.autoDownload, false);
  assert.equal(u.getState().mode, "nsis");
  assert.equal((await u.check()).phase, "available");
  assert.equal((await u.download()).phase, "downloaded");
  assert.equal(u.install(), true);
  assert.equal(fake.installed, true);
  fake.failNext = true;
  assert.equal((await u.check({ silent: true })).phase, "idle");
  assert.equal((await u.check({ silent: false })).phase, "error");
  assert.ok(events.includes("downloading"));
}

console.log("updater 测试通过: 版本比较 / dev 禁用 / portable API 回退 / nsis 一键流转 / 静默失败");
