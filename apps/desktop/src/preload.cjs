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
  ask: (question, allowedFileIds, conversationId) => ipcRenderer.invoke("chat:ask", question, allowedFileIds, conversationId),
  chatMode: (allowedFileIds) => ipcRenderer.invoke("chat:mode", allowedFileIds),
  latestConversation: () => ipcRenderer.invoke("chat:latest"),
  newConversation: () => ipcRenderer.invoke("chat:new"),
  onToken: (cb) => ipcRenderer.on("chat:token", (_e, token) => cb(token)),
  onScanProgress: (cb) => ipcRenderer.on("scan:progress", (_e, progress) => cb(progress)),
  onScanError: (cb) => ipcRenderer.on("scan:error", (_e, message) => cb(message)),
});
