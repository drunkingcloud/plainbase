const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("kb", {
  getConfig: () => ipcRenderer.invoke("config:get"),
  setConfig: (next) => ipcRenderer.invoke("config:set", next),
  pickNotebook: () => ipcRenderer.invoke("notebook:pick"),
  scan: () => ipcRenderer.invoke("notebook:scan"),
  listSources: () => ipcRenderer.invoke("sources:list"),
  generateInsights: () => ipcRenderer.invoke("insights:generate"),
  saveNote: (question, answer, citations) => ipcRenderer.invoke("note:save", question, answer, citations),
  readSource: (chunkId, radius) => ipcRenderer.invoke("source:read", chunkId, radius),
  ask: (question, allowedFileIds, history) => ipcRenderer.invoke("chat:ask", question, allowedFileIds, history),
  onToken: (cb) => ipcRenderer.on("chat:token", (_e, token) => cb(token)),
});
