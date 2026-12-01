import {
  EMPTY_NSFW_CATALOG,
  type AxNsfwCatalog,
  type CompiledNsfwCatalog,
  compileNsfwCatalog,
} from "./nsfwCatalog";
import { isModelTriggerGroup } from "../document/groupCatalog";
import { effectiveContent, polarities, redactedPath, resolveNode } from "../document/model";
import type {
  DocumentDiagnostic, EditCommand, ItemOrigin, NodeLocator, Polarity,
  PromptContent, PromptDocument, PromptGroup, PromptItem, PromptRun,
} from "../document/types";

export const REDACTED_TOKEN = "[REDACTED]";
export const REDACTED_IMAGE_TOKEN = "[REDACTED IMAGE]";

export type AxAccessMode = "off" | "restricted" | "full-access";

export interface AxRedactionRules {
  patterns: string[];
  redactModelTriggers: boolean;
}

export interface CompiledRedactionMatcher {
  redactModelTriggers: boolean;
  respectExplicitFlags: boolean;
  scrubImages: boolean;
  patternCount: number;
  matchesText(text: string): boolean;
  redactOpaque(raw: string): string;
  toFullAccess(): CompiledRedactionMatcher;
}

export interface PatternValidationResult {
  valid: boolean;
  error?: string;
}

type PatternTest = (text: string, normalizedText: string) => boolean;

export function validateRedactionPattern(rawPattern: string): PatternValidationResult {
  const trimmed = rawPattern.trim();
  if (!trimmed) return { valid: true };
  if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
    const split = trimmed.lastIndexOf("/");
    const body = trimmed.slice(1, split);
    const rawFlags = trimmed.slice(split + 1);
    const safeFlags = rawFlags.replace(/[^imsu]/g, "");
    try {
      new RegExp(body, safeFlags);
      return { valid: true };
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { valid: true };
}

function parsePattern(rawPattern: string): PatternTest | null {
  const trimmed = rawPattern.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
    const split = trimmed.lastIndexOf("/");
    const body = trimmed.slice(1, split);
    const rawFlags = trimmed.slice(split + 1);
    const safeFlags = rawFlags.replace(/[^imsu]/g, "");
    try {
      const regex = new RegExp(body, safeFlags);
      return (text, normalizedText) => regex.test(text) || regex.test(normalizedText);
    } catch {
      // Fall back to literal matching when user enters an incomplete regex.
    }
  }
  const needle = trimmed.toLowerCase();
  const normalizedNeedle = needle.replace(/_/g, " ");
  return (text, normalizedText) => text.includes(needle) || normalizedText.includes(normalizedNeedle);
}

export function compileRedactionMatcher(
  rules: AxRedactionRules,
  mode: AxAccessMode = "restricted",
  nsfwCatalog: AxNsfwCatalog | CompiledNsfwCatalog = EMPTY_NSFW_CATALOG,
): CompiledRedactionMatcher {
  const fullAccess = mode === "full-access";
  const compiledNsfw = "matchesText" in nsfwCatalog ? nsfwCatalog : compileNsfwCatalog(nsfwCatalog);
  const userTests: PatternTest[] = [];
  for (const entry of rules.patterns) {
    const compiled = parsePattern(entry);
    if (compiled) userTests.push(compiled);
  }
  const activeUserTests = fullAccess ? [] : userTests;
  const hasRules = activeUserTests.length > 0 || compiledNsfw.loaded;
  const matchesText = (raw: string): boolean => {
    if (!hasRules || !raw) return false;
    if (activeUserTests.length) {
      const lower = raw.toLowerCase();
      const normalized = lower.replace(/_/g, " ");
      if (activeUserTests.some((fn) => fn(lower, normalized))) return true;
    }
    return compiledNsfw.matchesText(raw);
  };
  const matcher: CompiledRedactionMatcher = {
    redactModelTriggers: fullAccess ? false : rules.redactModelTriggers,
    respectExplicitFlags: !fullAccess,
    scrubImages: !fullAccess,
    patternCount: userTests.length,
    matchesText,
    redactOpaque(raw: string): string {
      if (!raw.trim() || !hasRules) return raw;
      const parts = raw.split(/([,\n;]+)/);
      let changed = false;
      const mapped = parts.map((part, index) => {
        if (index % 2 === 1) return part;
        const trimmed = part.trim();
        if (!trimmed || !matchesText(trimmed)) return part;
        changed = true;
        const start = part.indexOf(trimmed);
        return `${part.slice(0, start)}${REDACTED_TOKEN}${part.slice(start + trimmed.length)}`;
      });
      if (changed) return mapped.join("");
      return matchesText(raw) ? REDACTED_TOKEN : raw;
    },
    toFullAccess(): CompiledRedactionMatcher {
      if (!matcher.respectExplicitFlags && !matcher.scrubImages && !matcher.redactModelTriggers && activeUserTests.length === 0) {
        return matcher;
      }
      return compileRedactionMatcher({ patterns: [], redactModelTriggers: false }, "full-access", compiledNsfw);
    },
  };
  return matcher;
}

function effectiveMatcherForMode(
  accessMode: AxAccessMode,
  matcher: CompiledRedactionMatcher,
): CompiledRedactionMatcher {
  return accessMode === "full-access" ? matcher.toFullAccess() : matcher;
}

function isOpaqueRunMatching(run: Extract<PromptRun, { kind: "opaque" }>, matcher: CompiledRedactionMatcher): boolean {
  return Boolean(run.raw.trim() && matcher.matchesText(run.raw));
}

export function isItemRedacted(
  item: PromptItem,
  inheritedRedacted: boolean,
  inTriggerGroup: boolean,
  matcher: CompiledRedactionMatcher,
): boolean {
  if (inheritedRedacted || (matcher.respectExplicitFlags && item.redacted)) return true;
  if (matcher.redactModelTriggers && (inTriggerGroup || item.origin.kind === "model-trigger")) return true;
  if (matcher.matchesText(item.raw)) return true;
  return item.interpretation.kind === "tag" && Boolean(item.interpretation.canonical && matcher.matchesText(item.interpretation.canonical));
}

export function isContainerRedacted(
  inheritedRedacted: boolean,
  ownRedacted: boolean | undefined,
  inTriggerGroup: boolean,
  matcher: CompiledRedactionMatcher,
  origin?: ItemOrigin,
): boolean {
  if (inheritedRedacted || (matcher.respectExplicitFlags && ownRedacted)) return true;
  if (matcher.redactModelTriggers && (inTriggerGroup || origin?.kind === "model-trigger")) return true;
  return false;
}

function scrubOrigin(origin: ItemOrigin): ItemOrigin {
  if (origin.kind === "search") return { kind: "search", provider: origin.provider };
  if (origin.kind === "model-trigger") return { kind: "model-trigger", provider: origin.provider, modelId: REDACTED_TOKEN };
  if (origin.kind === "import") {
    const { originalRange: _drop, ...rest } = origin;
    return rest;
  }
  return origin;
}

function redactGroupInPlace(group: PromptGroup, blockRedacted: boolean, matcher: CompiledRedactionMatcher): void {
  const triggerGroup = isModelTriggerGroup(group);
  const groupRedacted = isContainerRedacted(blockRedacted, group.redacted, triggerGroup, matcher);
  if (group.note && (groupRedacted || matcher.matchesText(group.note))) group.note = REDACTED_TOKEN;

  for (const side of polarities) {
    for (const run of group.lanes[side].runs) {
      const runRedacted = isContainerRedacted(groupRedacted, run.redacted, triggerGroup, matcher, run.origin);
      if (run.kind === "opaque") {
        if (runRedacted) {
          if (run.raw.trim()) run.raw = REDACTED_TOKEN;
          run.origin = scrubOrigin(run.origin);
        } else {
          const masked = matcher.redactOpaque(run.raw);
          if (masked !== run.raw) {
            run.raw = masked;
            run.origin = scrubOrigin(run.origin);
          }
        }
      } else {
        for (const item of run.items) {
          if (isItemRedacted(item, runRedacted, triggerGroup, matcher)) {
            item.raw = REDACTED_TOKEN;
            item.interpretation = { kind: "opaque" };
            item.origin = scrubOrigin(item.origin);
          }
        }
      }
    }
  }
}

function scrubReferences<T extends PromptDocument["references"][number]>(references: T[]): T[] {
  return references.map((ref) =>
    ref.kind === "image"
      ? {
        ...ref,
        id: REDACTED_IMAGE_TOKEN,
        ...(ref.name !== undefined ? { name: REDACTED_IMAGE_TOKEN } : {}),
        ...(ref.fileName !== undefined ? { fileName: REDACTED_IMAGE_TOKEN } : {}),
      }
      : ref,
  );
}

function redactContentInPlace(content: PromptContent, blockRedacted: boolean, matcher: CompiledRedactionMatcher): void {
  for (const group of content.groups) redactGroupInPlace(group, blockRedacted, matcher);
}

export function redactDocumentClone(document: PromptDocument, matcher: CompiledRedactionMatcher): PromptDocument {
  const clone = structuredClone(document);
  if (matcher.scrubImages) clone.references = scrubReferences(clone.references);
  for (const block of clone.blocks) {
    const blockRedacted = Boolean(matcher.respectExplicitFlags && block.redacted);
    if (block.kind === "local") {
      redactContentInPlace(block.content, blockRedacted, matcher);
      continue;
    }
    if (block.working) redactContentInPlace(block.working, blockRedacted, matcher);
    redactContentInPlace(block.pinned.asset.content, blockRedacted, matcher);
    if (matcher.scrubImages) block.pinned.asset.references = scrubReferences(block.pinned.asset.references);
  }
  return clone;
}

function nodeOrDescendantRedacted(
  document: PromptDocument,
  target: NodeLocator,
  matcher: CompiledRedactionMatcher,
  includeDescendants: boolean,
): boolean {
  if (matcher.respectExplicitFlags && redactedPath(document, target).length > 0) return true;
  const resolved = resolveNode(document, target);
  if (!resolved) return false;
  const { block, group, run, item } = resolved;
  const blockRedacted = Boolean(matcher.respectExplicitFlags && block.redacted);

  if (item && group) {
    const inherited = Boolean(blockRedacted || (matcher.respectExplicitFlags && (group.redacted || run?.redacted)));
    return isItemRedacted(item, inherited, isModelTriggerGroup(group), matcher);
  }
  if (run && group) {
    const triggerGroup = isModelTriggerGroup(group);
    const parentRedacted = Boolean(blockRedacted || (matcher.respectExplicitFlags && group.redacted));
    if (isContainerRedacted(parentRedacted, run.redacted, triggerGroup, matcher, run.origin)) return true;
    if (run.kind === "opaque") return isOpaqueRunMatching(run, matcher);
    return includeDescendants && run.items.some((entry) => isItemRedacted(entry, false, triggerGroup, matcher));
  }
  if (group) {
    const triggerGroup = isModelTriggerGroup(group);
    if (isContainerRedacted(blockRedacted, group.redacted, triggerGroup, matcher)) return true;
    if (!includeDescendants) return false;
    return polarities.some((side) =>
      group.lanes[side].runs.some((entry) => {
        if (isContainerRedacted(false, entry.redacted, triggerGroup, matcher, entry.origin)) return true;
        return entry.kind === "opaque"
          ? isOpaqueRunMatching(entry, matcher)
          : entry.items.some((token) => isItemRedacted(token, false, triggerGroup, matcher));
      }),
    );
  }
  if (!includeDescendants) return blockRedacted;
  return effectiveContent(block).groups.some((entry) =>
    nodeOrDescendantRedacted(document, { kind: "group", instanceId: block.id, groupId: entry.id }, matcher, true),
  );
}

export function hasAnyRedactedContent(document: PromptDocument, matcher: CompiledRedactionMatcher): boolean {
  return document.blocks.some((block) =>
    nodeOrDescendantRedacted(document, { kind: "block", instanceId: block.id }, matcher, true),
  );
}

function containerTargetOf(target: { instanceId: string; groupId: string; polarity: Polarity; runId: string | null }): NodeLocator {
  return target.runId
    ? { kind: "run", instanceId: target.instanceId, groupId: target.groupId, polarity: target.polarity, runId: target.runId }
    : { kind: "lane", instanceId: target.instanceId, groupId: target.groupId, polarity: target.polarity };
}

function isInsertionContainerRedacted(
  document: PromptDocument,
  container: NodeLocator,
  matcher: CompiledRedactionMatcher,
): boolean {
  const resolved = resolveNode(document, container);
  if (!resolved?.group) return false;
  return isContainerRedacted(
    Boolean(matcher.respectExplicitFlags && (resolved.block.redacted || resolved.group.redacted)),
    resolved.run?.redacted,
    isModelTriggerGroup(resolved.group),
    matcher,
    resolved.run?.origin,
  );
}

export function isCommandBlockedByRedaction(
  document: PromptDocument,
  command: EditCommand,
  accessMode: AxAccessMode,
  matcher: CompiledRedactionMatcher,
): string | null {
  if (command.type === "set-redacted") return "外部 Agent 不能修改保密标记。";
  const activeMatcher = effectiveMatcherForMode(accessMode, matcher);

  switch (command.type) {
    case "edit-raw": {
      const target: NodeLocator = command.target.kind === "item"
        ? command.target
        : { kind: "run", instanceId: command.target.instanceId, groupId: command.target.groupId, polarity: command.target.polarity, runId: command.target.runId };
      return nodeOrDescendantRedacted(document, target, activeMatcher, true) ? "目标内容包含保密或 NSFW 规则，不可修改。" : null;
    }
    case "set-weight":
      return nodeOrDescendantRedacted(document, { ...command.target, kind: "item" }, activeMatcher, false)
        ? "目标词条包含保密或 NSFW 规则，不可修改权重。" : null;
    case "set-enabled":
    case "set-locked":
    case "remove":
    case "reset-override":
      return nodeOrDescendantRedacted(document, command.target, activeMatcher, true) ? "目标包含保密或 NSFW 内容，不可修改。" : null;
    case "split-raw-run":
      return nodeOrDescendantRedacted(document, { ...command.target, kind: "run" }, activeMatcher, true)
        ? "目标片段包含保密或 NSFW 内容，不可拆分。" : null;
    case "replace-preset":
      return nodeOrDescendantRedacted(document, { kind: "block", instanceId: command.instanceId }, activeMatcher, true)
        ? "目标组合包含保密或 NSFW 内容，不可替换。" : null;
    case "set-metadata": {
      if (command.target.kind === "document") return null;
      if (command.target.kind === "group") {
        const note = resolveNode(document, command.target)?.group?.note;
        if (note && activeMatcher.matchesText(note)) return "目标包含保密或 NSFW 内容，不可修改。";
      }
      return nodeOrDescendantRedacted(document, command.target, activeMatcher, command.target.kind !== "group")
        ? "目标包含保密或 NSFW 内容，不可修改。" : null;
    }
    case "insert-items":
      return isInsertionContainerRedacted(document, containerTargetOf(command.target), activeMatcher)
        ? "目标区域已设保密，受限模式下不可插入词条。" : null;
    case "insert-group":
      return nodeOrDescendantRedacted(document, { kind: "block", instanceId: command.instanceId }, activeMatcher, false)
        ? "目标组合已设保密，受限模式下不可添加分组。" : null;
    case "move-item":
      if (nodeOrDescendantRedacted(document, { ...command.source, kind: "item" }, activeMatcher, false)) {
        return "来源词条包含保密或 NSFW 内容，不可移动。";
      }
      return isInsertionContainerRedacted(document, containerTargetOf(command.target), activeMatcher)
        ? "目标区域已设保密，受限模式下不可移入词条。" : null;
    case "move-group": {
      if (nodeOrDescendantRedacted(document, { ...command.target, kind: "group" }, activeMatcher, true)) {
        return "目标分组包含保密或 NSFW 内容，不可移动。";
      }
      const destInstanceId = command.destinationInstanceId ?? command.target.instanceId;
      if (destInstanceId !== command.target.instanceId
          && nodeOrDescendantRedacted(document, { kind: "block", instanceId: destInstanceId }, activeMatcher, false)) {
        return "目标组合已设保密，受限模式下不可移入分组。";
      }
      return null;
    }
    case "move-block":
      return nodeOrDescendantRedacted(document, { kind: "block", instanceId: command.instanceId }, activeMatcher, true)
        ? "目标组合包含保密或 NSFW 内容，不可移动。" : null;
    case "insert-block":
      return null;
    case "replace-entire-prompt":
      return hasAnyRedactedContent(document, activeMatcher) ? "当前作品包含保密或 NSFW 内容，禁止整段替换。" : null;
  }
}

function collectRedactedNodeStates(document: PromptDocument, matcher: CompiledRedactionMatcher): Map<string, string> {
  const states = new Map<string, string>();
  for (const block of document.blocks) {
    const blockRedacted = Boolean(matcher.respectExplicitFlags && block.redacted);
    if (blockRedacted) {
      states.set(`block:${block.id}`, JSON.stringify({ redacted: true, enabled: block.enabled, locked: block.locked }));
    }
    for (const group of effectiveContent(block).groups) {
      const triggerGroup = isModelTriggerGroup(group);
      const groupRedacted = isContainerRedacted(blockRedacted, group.redacted, triggerGroup, matcher);
      if (groupRedacted || Boolean(group.note && matcher.matchesText(group.note))) {
        states.set(`group:${block.id}/${group.id}`, JSON.stringify({
          redacted: Boolean(matcher.respectExplicitFlags && group.redacted), enabled: group.enabled, locked: group.locked,
          title: group.title, note: group.note ?? "",
        }));
      }
      for (const side of polarities) {
        for (const run of group.lanes[side].runs) {
          const runRedacted = isContainerRedacted(groupRedacted, run.redacted, triggerGroup, matcher, run.origin);
          const opaqueMatches = run.kind === "opaque"
            && Boolean(run.raw.trim() && (matcher.matchesText(run.raw) || matcher.redactOpaque(run.raw) !== run.raw));
          if (runRedacted || opaqueMatches) {
            states.set(`run:${block.id}/${group.id}/${side}/${run.id}`, JSON.stringify({
              kind: run.kind, redacted: Boolean(matcher.respectExplicitFlags && run.redacted), enabled: run.enabled, locked: run.locked,
              raw: run.kind === "opaque" ? run.raw : "",
            }));
          }
          if (run.kind === "tokens") {
            for (const item of run.items) {
              if (isItemRedacted(item, runRedacted, triggerGroup, matcher)) {
                states.set(`item:${block.id}/${group.id}/${side}/${run.id}/${item.id}`, JSON.stringify({
                  redacted: Boolean(matcher.respectExplicitFlags && item.redacted), enabled: item.enabled, locked: item.locked, raw: item.raw,
                }));
              }
            }
          }
        }
      }
    }
  }
  return states;
}

export function isHistoryStepBlockedByRedaction(
  currentDoc: PromptDocument,
  targetDoc: PromptDocument,
  accessMode: AxAccessMode,
  matcher: CompiledRedactionMatcher,
): string | null {
  const activeMatcher = effectiveMatcherForMode(accessMode, matcher);
  const beforeMap = collectRedactedNodeStates(currentDoc, activeMatcher);
  const afterMap = collectRedactedNodeStates(targetDoc, activeMatcher);
  for (const key of new Set([...beforeMap.keys(), ...afterMap.keys()])) {
    if (beforeMap.get(key) !== afterMap.get(key)) {
      return "该历史步骤涉及保密或 NSFW 内容，不可撤销或重做。";
    }
  }
  return null;
}

export function scrubDiagnosticsForAgent(
  document: PromptDocument,
  diagnostics: DocumentDiagnostic[],
  accessMode: AxAccessMode,
  matcher: CompiledRedactionMatcher,
): Array<{ code: DocumentDiagnostic["code"]; severity: DocumentDiagnostic["severity"]; message: string }> {
  const activeMatcher = effectiveMatcherForMode(accessMode, matcher);
  const hiddenStrings: string[] = [];
  for (const block of document.blocks) {
    const blockRedacted = Boolean(activeMatcher.respectExplicitFlags && block.redacted);
    for (const group of effectiveContent(block).groups) {
      const groupRedacted = Boolean(blockRedacted || (activeMatcher.respectExplicitFlags && group.redacted));
      const triggerGroup = isModelTriggerGroup(group);
      for (const side of polarities) {
        for (const run of group.lanes[side].runs) {
          const runRedacted = isContainerRedacted(groupRedacted, run.redacted, triggerGroup, activeMatcher, run.origin);
          if (run.kind === "opaque") {
            if ((runRedacted || isOpaqueRunMatching(run, activeMatcher)) && run.raw.trim()) hiddenStrings.push(run.raw.trim());
          } else {
            for (const item of run.items) {
              if (isItemRedacted(item, runRedacted, triggerGroup, activeMatcher) && item.raw.trim()) hiddenStrings.push(item.raw.trim());
            }
          }
        }
      }
    }
  }
  return diagnostics.map(({ code, severity, message, targets }) => {
    const hitsTarget = targets.some((target) => nodeOrDescendantRedacted(document, target, activeMatcher, true));
    const hitsText = activeMatcher.matchesText(message) || hiddenStrings.some((secret) => secret.length >= 2 && message.includes(secret));
    if (!hitsTarget && !hitsText) return { code, severity, message };
    const safeMessage = code === "DUPLICATE_TEXT"
      ? `重复描述：${REDACTED_TOKEN}`
      : code === "POSITIVE_NEGATIVE_TEXT"
        ? `正负两侧都有：${REDACTED_TOKEN}`
        : "提示词存在语法或结构提醒（含保密或 NSFW 内容已隐藏）。";
    return { code, severity, message: safeMessage };
  });
}
