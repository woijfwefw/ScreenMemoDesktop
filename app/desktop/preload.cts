import { contextBridge, ipcRenderer } from "electron";

const preferences = ipcRenderer.sendSync("screenmemo:preferences") as Record<string, string>;
for (const [key, value] of Object.entries(preferences)) {
  if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
}
ipcRenderer.send("screenmemo:preferences-imported");

contextBridge.exposeInMainWorld("screenmemo", {
  setTheme: (theme: "light" | "dark") => ipcRenderer.send("screenmemo:theme", theme),
  invoke: (command: string, args?: Record<string, unknown>) =>
    ipcRenderer.invoke("screenmemo:invoke", command, args ?? {}),
  subscribe: (requestId: string, handler: (event: unknown) => void) => {
    const listener = (_event: unknown, payload: { requestId: string; event: unknown }) => {
      if (payload.requestId === requestId) handler(payload.event);
    };
    ipcRenderer.on("screenmemo:cli-event", listener);
    return () => ipcRenderer.removeListener("screenmemo:cli-event", listener);
  },
  mediaUrl: (path: string) => `screenmemo-media://file/?path=${encodeURIComponent(path)}`,
  request: (input: unknown) => ipcRenderer.invoke("screenmemo:http", input),
  httpSubscribe: (id: string, handler: (event: unknown) => void) => {
    const listener = (_event: unknown, payload: { id: string; event: unknown }) => {
      if (payload.id === id) handler(payload.event);
    };
    ipcRenderer.on("screenmemo:http-event", listener);
    return () => ipcRenderer.removeListener("screenmemo:http-event", listener);
  },
  httpStart: (id: string) => ipcRenderer.send("screenmemo:http-start", id),
  httpCancel: (id: string) => ipcRenderer.send("screenmemo:http-cancel", id),
});
