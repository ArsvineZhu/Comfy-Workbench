import { writeClipboardText } from "@/api/client";

export async function copyToClipboard(text: string): Promise<void> {
  try {
    await writeClipboardText(text);
  } catch {
    await navigator.clipboard?.writeText(text);
  }
}
