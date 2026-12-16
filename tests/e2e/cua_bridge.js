(() => {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return (
      r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && !el.disabled
    );
  };
  const fireClick = (el) => {
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    el.click();
  };
  async function wailsCall(methodName, args) {
    const body = JSON.stringify({
      object: 0,
      method: 0,
      args: { "call-id": `cua-${Math.random()}`, methodName, args },
    });
    const r = await fetch("/wails/runtime", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-wails-client-id": "cua" },
      body,
    });
    const txt = await r.text();
    if (!r.ok) throw new Error(`RPC ${r.status}: ${txt}`);
    try {
      return JSON.parse(txt);
    } catch {
      return txt;
    }
  }
  globalThis.cwCuaBridge = {
    bootStatus: () => wailsCall("main.DesktopBridge.BootStatus", []),
    dispatch: (opName, payloadJson) => wailsCall("main.DesktopBridge.Dispatch", [opName, payloadJson]),
    viewport: () => ({ w: window.innerWidth, h: window.innerHeight, href: location.href }),
    bodyText: () => document.body?.innerText || "",
    hasText: (substr) => (document.body?.innerText || "").includes(substr),
    waitFrame: () => new Promise((r) => requestAnimationFrame(() => r(Date.now()))),
    inspect(scopeSel, maxItems) {
      const root = scopeSel === "document" ? document : document.querySelector(scopeSel);
      if (!root) return [];
      const q = [
        "button",
        "input",
        "textarea",
        "select",
        "[role=tab]",
        "[role=button]",
        "[role=switch]",
        "[role=combobox]",
        "[role=option]",
        "[role=menuitem]",
      ].join(",");
      const out = [];
      for (const el of root.querySelectorAll(q)) {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        if (r.width <= 0 || r.height <= 0 || st.visibility === "hidden" || st.display === "none") continue;
        out.push({
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") || "",
          type: el.getAttribute("type") || "",
          text: norm(el.innerText).slice(0, 80),
          ariaLabel: el.getAttribute("aria-label") || "",
          title: el.getAttribute("title") || "",
          placeholder: el.getAttribute("placeholder") || "",
          value: typeof el.value === "string" ? el.value.slice(0, 80) : "",
          checked: el.getAttribute("aria-checked"),
          disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        });
        if (out.length >= maxItems) break;
      }
      return out;
    },
    clickText(wants, scopeSel, exact) {
      const root = scopeSel === "document" ? document : document.querySelector(scopeSel);
      if (!root) return null;
      const els = Array.from(root.querySelectorAll("button,[role=tab],[role=button],[role=option],[role=menuitem]"));
      for (const w of wants) {
        for (const el of els) {
          if (!vis(el)) continue;
          const f = [norm(el.innerText), norm(el.getAttribute("aria-label")), norm(el.getAttribute("title"))];
          if (exact ? f.some((v) => v === w) : f.some((v) => v.includes(w))) {
            fireClick(el);
            return f.find(Boolean) || w;
          }
        }
      }
      return null;
    },
    clickSelector(selector) {
      const el = document.querySelector(selector);
      if (!el) return false;
      fireClick(el);
      return true;
    },
    fillInput(selectors, value) {
      for (const s of selectors) {
        const el = document.querySelector(s);
        if (!el || el.getBoundingClientRect().width <= 0) continue;
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.focus();
        return s;
      }
      return null;
    },
    setSwitch(ariaLabel, desired) {
      const esc = CSS.escape(ariaLabel);
      const el = document.querySelector(`[role=switch][aria-label="${esc}"]`);
      if (!el) return null;
      if ((el.getAttribute("aria-checked") === "true") !== desired) {
        el.scrollIntoView({ block: "nearest" });
        el.click();
      }
      return desired;
    },
    openTrigger(selectors) {
      for (const s of selectors) {
        const el = document.querySelector(s);
        if (!el || el.getBoundingClientRect().width <= 0) continue;
        el.focus();
        fireClick(el);
        return s;
      }
      return null;
    },
    pickOption(want) {
      const opts = Array.from(document.querySelectorAll("[role=option]"));
      const hit = opts.find((o) => (o.innerText || "").includes(want));
      if (!hit) return `OPTS:${opts.map((o) => o.innerText).join("|")}`;
      hit.scrollIntoView({ block: "nearest" });
      hit.click();
      return (hit.innerText || "").trim();
    },
    closeOverlay() {
      const btns = Array.from(document.querySelectorAll("button"));
      const hit = btns
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
        })
        .reverse()
        .find((b) => {
          const a = (b.getAttribute("aria-label") || "").trim();
          const t = (b.innerText || "").trim();
          return (
            ["关闭", "Close", "关闭预览", "完成"].includes(a) ||
            t === "完成" ||
            (t === "" && Boolean(b.querySelector("svg.lucide-x")))
          );
        });
      if (hit) {
        hit.click();
        return true;
      }
      return false;
    },
    async fetchMediaBase64(sha, variant) {
      const r = await fetch(`/_wb/media/${encodeURIComponent(variant)}/${encodeURIComponent(sha)}`);
      if (!r.ok) throw new Error(`media HTTP ${r.status}`);
      const buf = new Uint8Array(await r.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      }
      return btoa(bin);
    },
  };
  return true;
})();
