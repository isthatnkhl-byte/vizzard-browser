import { contextBridge, ipcRenderer } from "electron";

let claimed = false;

contextBridge.exposeInMainWorld("__vizzardTabRunClaim", (claimToken: string) => {
  if (claimed || typeof claimToken !== "string" || claimToken.length < 16) {
    throw new Error("tab_run RPC capability cannot be claimed.");
  }
  claimed = true;
  return Object.freeze({
    invoke(
      method: string,
      argsJson: string,
    ): Promise<{ ok: true; raw?: string } | { ok: false; error: string }> {
      return ipcRenderer.invoke("vizzard:tab-run-call", {
        token: claimToken,
        method: String(method),
        argsJson: String(argsJson),
      });
    },
    log(line: string): void {
      ipcRenderer.send("vizzard:tab-run-log", {
        token: claimToken,
        line: String(line).slice(0, 4000),
      });
    },
  });
});
