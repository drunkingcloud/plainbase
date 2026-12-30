// 自动更新控制器：
// - NSIS 安装版（app.isPackaged 且非 portable）：使用 electron-updater 从 GitHub Releases 自动校验/下载/重启安装；
// - Portable 便携版（PORTABLE_EXECUTABLE_DIR 非空）：回退到 GitHub Releases API 比对版本号并打开下载页；
// - 开发模式（!app.isPackaged）：不触发自动更新，避免开发期误请求或报错。
const GITHUB_OWNER = "drunkingcloud";
const GITHUB_REPO = "plainotebooklm";
const RELEASES_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;

export function compareVersions(a, b) {
  const parse = (v) => String(v ?? "").replace(/^v/i, "").split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function createUpdater({ app, shell, autoUpdater, onStatus, fetchImpl = fetch, env = process.env }) {
  const isPortable = Boolean(env.PORTABLE_EXECUTABLE_DIR);
  const isSupported = Boolean(app.isPackaged);
  const mode = !isSupported ? "dev" : isPortable ? "portable" : "nsis";
  let state = {
    mode,
    currentVersion: app.getVersion(),
    phase: mode === "dev" ? "unsupported" : "idle",
    latestVersion: null,
    releaseUrl: RELEASES_PAGE,
    percent: 0,
    message: mode === "dev" ? "开发模式不执行自动更新（打包版可用）" : "",
  };

  function emit(patch) {
    state = { ...state, ...patch };
    onStatus?.(state);
    return state;
  }

  let silentCheck = false;
  if (mode === "nsis" && autoUpdater) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on("checking-for-update", () => emit({ phase: "checking", message: "正在检查更新…" }));
    autoUpdater.on("update-available", (info) => emit({
      phase: "available",
      latestVersion: info.version,
      percent: 0,
      message: `发现新版本 v${info.version}`,
    }));
    autoUpdater.on("update-not-available", () => emit({
      phase: "up-to-date",
      latestVersion: state.currentVersion,
      percent: 0,
      message: `当前已是最新版本 v${state.currentVersion}`,
    }));
    autoUpdater.on("download-progress", (p) => {
      const percent = Math.round(p.percent ?? 0);
      emit({ phase: "downloading", percent, message: `正在下载更新… ${percent}%` });
    });
    autoUpdater.on("update-downloaded", (info) => emit({
      phase: "downloaded",
      latestVersion: info.version,
      percent: 100,
      message: `v${info.version} 下载完成，重启即可完成更新`,
    }));
    autoUpdater.on("error", (err) => {
      if (silentCheck) return emit({ phase: "idle", message: "" });
      emit({ phase: "error", message: `检查/下载更新失败：${err?.message ?? err}` });
    });
  }

  async function checkPortable(silent) {
    emit({ phase: "checking", message: "正在检查更新…" });
    try {
      const res = await fetchImpl(RELEASES_API, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "PlainotebookLM" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const latest = String(data.tag_name ?? "").replace(/^v/i, "");
      if (!latest) throw new Error("未找到有效版本号");
      const url = data.html_url || RELEASES_PAGE;
      if (compareVersions(latest, state.currentVersion) > 0) {
        return emit({
          phase: "available",
          latestVersion: latest,
          releaseUrl: url,
          message: `发现新版本 v${latest}（便携版请点击下载替换）`,
        });
      }
      return emit({
        phase: "up-to-date",
        latestVersion: state.currentVersion,
        releaseUrl: url,
        message: `当前已是最新版本 v${state.currentVersion}`,
      });
    } catch (err) {
      if (silent) return emit({ phase: "idle", message: "" });
      return emit({ phase: "error", message: `检查更新失败：${err?.message ?? err}` });
    }
  }

  return {
    getState: () => state,
    async check({ silent = false } = {}) {
      if (mode === "dev") return state;
      if (mode === "portable") return checkPortable(silent);
      silentCheck = silent;
      try {
        await autoUpdater.checkForUpdates();
        return state;
      } catch (err) {
        if (silent) return emit({ phase: "idle", message: "" });
        return emit({ phase: "error", message: `检查更新失败：${err?.message ?? err}` });
      } finally {
        silentCheck = false;
      }
    },
    async download() {
      if (mode === "portable") {
        await shell.openExternal(state.releaseUrl || RELEASES_PAGE);
        return state;
      }
      if (mode !== "nsis" || !autoUpdater) return state;
      emit({ phase: "downloading", percent: 0, message: "正在准备下载更新…" });
      try {
        await autoUpdater.downloadUpdate();
      } catch (err) {
        emit({ phase: "error", message: `下载更新失败：${err?.message ?? err}` });
      }
      return state;
    },
    install() {
      if (mode !== "nsis" || !autoUpdater) return false;
      autoUpdater.quitAndInstall();
      return true;
    },
    openReleases() {
      return shell.openExternal(state.releaseUrl || RELEASES_PAGE);
    },
  };
}
