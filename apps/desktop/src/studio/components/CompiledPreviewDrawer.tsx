import { useState } from "react";
import { ChevronDown, ChevronUp, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/platform";
import type { CompiledSceneOutput } from "@/studio/document/compile";

interface CompiledPreviewDrawerProps {
  compiled: CompiledSceneOutput;
  onNotify: (msg: string) => void;
}

export function CompiledPreviewDrawer({ compiled, onNotify }: CompiledPreviewDrawerProps) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-medium text-[var(--fg-secondary)]">编译输出</span>
          <span className="rounded-md bg-[var(--geist-green-soft)] px-2 py-0.5 text-[11px] tabular-mono text-[var(--geist-green)]">
            正面 {compiled.positive.length} 字
          </span>
          <span className="rounded-md bg-[var(--geist-red-soft)] px-2 py-0.5 text-[11px] tabular-mono text-[var(--geist-red)]">
            负面 {compiled.negative.length} 字
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyText(compiled.positive);
              onNotify("已复制正面提示词");
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            复制正面
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyText(compiled.negative);
              onNotify("已复制负面提示词");
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            复制负面
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setExpanded((v) => !v)}>
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
            {expanded ? "收起原文" : "查看原文"}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-elevated)]/60 p-3.5 space-y-2.5">
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
              Positive Prompt
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2.5 text-[11px] font-mono leading-relaxed text-[var(--fg-primary)]">
              {compiled.displayPositive || "(空)"}
            </pre>
          </div>
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
              Negative Prompt
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2.5 text-[11px] font-mono leading-relaxed text-[var(--fg-secondary)]">
              {compiled.displayNegative || "(空)"}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}
