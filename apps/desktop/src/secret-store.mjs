// API Key 存储：优先系统凭据管理器（@napi-rs/keyring，Windows 上即凭据管理器），
// 不可用时回退 Electron safeStorage 加密落盘（Windows 上即 DPAPI）。
// Key 绝不以明文进配置文件或日志；本模块只返回后端状态与不含 Key 的说明。
import { createRequire } from "node:module";

export const KEYRING_SERVICE = "PlainotebookLM";
export const LEGACY_KEYRING_SERVICE = "Plainbase";
export const KEYRING_ACCOUNT = "api-key";
export const EMBED_KEYRING_ACCOUNT = "embed-api-key";
export const RERANK_KEYRING_ACCOUNT = "rerank-api-key";

const BACKEND_NOTES = {
  keyring: "API Key 存于系统凭据管理器（Windows 凭据管理器）。",
  "safe-storage": "系统凭据管理器不可用，API Key 已回退为 safeStorage 加密存储。",
  env: "API Key 来自环境变量 KB_API_KEY（开发期）。",
  memory: "凭据管理器与 safeStorage 均不可用，API Key 仅保存在本次运行内存中，重启后需重新填写。",
  none: "尚未保存 API Key。",
};

// keyringEntry: { getPassword(), setPassword(v), deletePassword() } 或 null（加载失败）
// safeStorage: Electron safeStorage 或等价注入（测试用）
export function createSecretStore({ keyringEntry = null, safeStorage = null, log = console } = {}) {
  let backend = "none";
  let keyringBroken = !keyringEntry;

  function tryKeyringGet() {
    if (keyringBroken) return undefined; // undefined = 不可用，null = 无此条目
    try {
      return keyringEntry.getPassword() ?? null;
    } catch (err) {
      keyringBroken = true;
      log.warn(`[secret-store] 凭据管理器读取失败，回退 safeStorage：${err.message}`);
      return undefined;
    }
  }

  function tryKeyringSet(value) {
    if (keyringBroken) return false;
    try {
      keyringEntry.setPassword(value);
      return true;
    } catch (err) {
      keyringBroken = true;
      log.warn(`[secret-store] 凭据管理器写入失败，回退 safeStorage：${err.message}`);
      return false;
    }
  }

  function tryKeyringDelete() {
    if (keyringBroken || typeof keyringEntry?.deletePassword !== "function") return false;
    try {
      keyringEntry.deletePassword();
      return true;
    } catch {
      return false;
    }
  }

  function safeAvailable() {
    try { return Boolean(safeStorage?.isEncryptionAvailable()); } catch { return false; }
  }

  return {
    get backend() { return backend; },
    get note() { return BACKEND_NOTES[backend] ?? ""; },

    // legacyEncrypted: 旧版 config.json 里的 keyEncrypted（base64）或 ""
    // 返回 { apiKey, legacyEncrypted }，legacyEncrypted 为应继续保留在 config 里的值（迁移成功则为 ""）
    load(legacyEncrypted = "") {
      const fromKeyring = tryKeyringGet();
      if (fromKeyring) {
        backend = "keyring";
        return { apiKey: fromKeyring, legacyEncrypted: "" };
      }
      if (legacyEncrypted && safeAvailable()) {
        let decrypted = "";
        try {
          decrypted = safeStorage.decryptString(Buffer.from(legacyEncrypted, "base64"));
        } catch (err) {
          log.warn(`[secret-store] 旧 safeStorage Key 解密失败：${err.message}`);
        }
        if (decrypted) {
          // 迁移到凭据管理器；成功后清掉 config 里的旧密文
          if (tryKeyringSet(decrypted)) {
            backend = "keyring";
            log.info("[secret-store] API Key 已从 safeStorage 迁移到系统凭据管理器。");
            return { apiKey: decrypted, legacyEncrypted: "" };
          }
          backend = "safe-storage";
          return { apiKey: decrypted, legacyEncrypted };
        }
      }
      backend = fromKeyring === null && !keyringBroken ? "keyring" : (safeAvailable() ? "safe-storage" : "none");
      if (!legacyEncrypted && backend === "safe-storage") backend = "none";
      return { apiKey: "", legacyEncrypted: "" };
    },

    // 保存新 Key。返回应写入 config.json 的 legacyEncrypted（keyring 成功则为 ""）。
    save(apiKey) {
      if (!apiKey) { backend = backend === "none" ? "none" : backend; return ""; }
      if (tryKeyringSet(apiKey)) {
        backend = "keyring";
        return "";
      }
      if (safeAvailable()) {
        backend = "safe-storage";
        return safeStorage.encryptString(apiKey).toString("base64");
      }
      backend = "memory";
      log.warn("[secret-store] 无可用安全存储，API Key 仅保存在内存中。");
      return "";
    },

    markEnv() { backend = "env"; },

    // 清除当前槽位的已保存 Key，返回 "" 以清空对应 legacyEncrypted。
    clear() {
      tryKeyringDelete();
      return "";
    },
  };
}

// 加载 @napi-rs/keyring（原生模块，预编译 .node；打包时 asarUnpack）。
// 加载或构造失败返回 null，由 createSecretStore 走回退。
export function loadKeyringEntry(log = console, account = KEYRING_ACCOUNT) {
  try {
    const require = createRequire(import.meta.url);
    const { Entry } = require("@napi-rs/keyring");
    const primary = new Entry(KEYRING_SERVICE, account);
    const legacy = account === KEYRING_ACCOUNT ? new Entry(LEGACY_KEYRING_SERVICE, account) : null;
    return {
      getPassword() {
        const val = primary.getPassword();
        if (val) return val;
        if (legacy) {
          const oldVal = legacy.getPassword();
          if (oldVal) {
            try { primary.setPassword(oldVal); } catch { /* 迁移失败不阻断读取 */ }
            return oldVal;
          }
        }
        return null;
      },
      setPassword(v) { return primary.setPassword(v); },
      deletePassword() {
        try { primary.deletePassword(); } catch { /* ignore */ }
        if (legacy) {
          try { legacy.deletePassword(); } catch { /* ignore */ }
        }
      },
    };
  } catch (err) {
    log.warn(`[secret-store] @napi-rs/keyring 加载失败，回退 safeStorage：${err.message}`);
    return null;
  }
}
