// secret-store 离线测试：注入假 keyring / safeStorage，覆盖正常、迁移、回退、双不可用。
// 运行：node apps/desktop/scripts/test-secret-store.mjs
import assert from "node:assert";
import { createSecretStore } from "../src/secret-store.mjs";

const quiet = { info() {}, warn() {} };
const fakeSafe = {
  isEncryptionAvailable: () => true,
  encryptString: (v) => Buffer.from(`enc:${v}`),
  decryptString: (buf) => buf.toString().replace(/^enc:/, ""),
};
const brokenSafe = { isEncryptionAvailable: () => false };
function fakeKeyring(initial = null) {
  let value = initial;
  return {
    getPassword: () => value,
    setPassword: (v) => { value = v; },
    deletePassword: () => { value = null; },
    peek: () => value,
  };
}
const throwingKeyring = {
  getPassword() { throw new Error("no secret service"); },
  setPassword() { throw new Error("no secret service"); },
};

// 1) keyring 有值：直接读，旧密文清掉
{
  const store = createSecretStore({ keyringEntry: fakeKeyring("sk-from-keyring"), safeStorage: fakeSafe, log: quiet });
  const r = store.load(Buffer.from("enc:sk-old").toString("base64"));
  assert.equal(r.apiKey, "sk-from-keyring");
  assert.equal(r.legacyEncrypted, "");
  assert.equal(store.backend, "keyring");
}
// 2) 旧 safeStorage 密文迁移到 keyring，config 密文清空
{
  const kr = fakeKeyring(null);
  const store = createSecretStore({ keyringEntry: kr, safeStorage: fakeSafe, log: quiet });
  const r = store.load(Buffer.from("enc:sk-legacy").toString("base64"));
  assert.equal(r.apiKey, "sk-legacy");
  assert.equal(kr.peek(), "sk-legacy");
  assert.equal(r.legacyEncrypted, "");
  assert.equal(store.backend, "keyring");
}
// 3) keyring 抛错（Linux 无 secret service）：回退 safeStorage，旧密文保留，save 写密文
{
  const store = createSecretStore({ keyringEntry: throwingKeyring, safeStorage: fakeSafe, log: quiet });
  const legacy = Buffer.from("enc:sk-legacy").toString("base64");
  const r = store.load(legacy);
  assert.equal(r.apiKey, "sk-legacy");
  assert.equal(r.legacyEncrypted, legacy);
  assert.equal(store.backend, "safe-storage");
  const written = store.save("sk-new");
  assert.equal(Buffer.from(written, "base64").toString(), "enc:sk-new");
  assert.equal(store.backend, "safe-storage");
}
// 4) keyring 加载失败（null）+ safeStorage 不可用：仅内存，不崩
{
  const store = createSecretStore({ keyringEntry: null, safeStorage: brokenSafe, log: quiet });
  const r = store.load("");
  assert.equal(r.apiKey, "");
  assert.equal(store.save("sk-mem"), "");
  assert.equal(store.backend, "memory");
}
// 5) keyring 正常 save：不产生 config 密文；clear 可清除槽位
{
  const kr = fakeKeyring(null);
  const store = createSecretStore({ keyringEntry: kr, safeStorage: fakeSafe, log: quiet });
  store.load("");
  assert.equal(store.save("sk-saved"), "");
  assert.equal(kr.peek(), "sk-saved");
  assert.equal(store.backend, "keyring");
  assert.equal(store.clear(), "");
  assert.equal(kr.peek(), null);
}
console.log("secret-store tests passed");
