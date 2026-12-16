globalThis.cwSmokeProbe = async (zeroSha) => {
  const booted = document.readyState === "complete" && Boolean(document.querySelector("#root"));
  let s = { kind: "unknown", build: "" };
  let mediaCode = -1;
  try {
    const args = { "call-id": "cdp-1", methodName: "main.DesktopBridge.BootStatus", args: [] };
    const headers = { "Content-Type": "application/json", "x-wails-client-id": "cdp-smoke" };
    const body = JSON.stringify({ object: 0, method: 0, args });
    const rpc = await fetch("/wails/runtime", { method: "POST", headers, body });
    if (rpc.ok) {
      const p = await rpc.json();
      s = p?.status ?? p ?? s;
    }
  } catch {
    // keep fallback status when boot probe fails
  }
  try {
    mediaCode = (await fetch(`/_wb/media/thumb/${zeroSha}`)).status;
  } catch {
    // keep -1 status when media fetch fails
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const c1 = document.querySelector("canvas")?.toDataURL?.() ?? "static";
  await new Promise((r) => setTimeout(r, 40));
  const c2 = document.querySelector("canvas")?.toDataURL?.() ?? "static";
  return {
    booted,
    statusKind: String(s?.kind ?? ""),
    build: String(s?.build ?? ""),
    hasVersion: Boolean(s && "version" in s),
    mediaCode,
    reducedStatic: reduced && c1 === c2,
  };
};
