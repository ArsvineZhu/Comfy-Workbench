import type { CollectionBundle } from "@/studio/contracts/document";

export function downloadBundleJson(bundle: CollectionBundle, filename = "comfy-workbench-prompts.bundle.json"): void {
  const text = JSON.stringify(bundle, null, 2);
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function parseBundleJsonText(rawText: string): CollectionBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("数据包不是合法的 JSON 文本。");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("数据包根节点必须是 JSON 对象。");
  }
  const record = parsed as Record<string, unknown>;
  if (record.kind !== "prompt-ide.bundle" || record.schemaVersion !== 2) {
    throw new Error("不支持的数据包版本，仅支持 prompt-ide.bundle v2。");
  }
  if (!Array.isArray(record.presets) || !Array.isArray(record.collections)) {
    throw new Error("数据包缺少 presets 或 collections 数组。");
  }
  return parsed as CollectionBundle;
}
