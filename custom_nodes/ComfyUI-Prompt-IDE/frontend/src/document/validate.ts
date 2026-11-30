import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import schema from "../../../contracts/document.schema.json";
import { compileDocument } from "./compile";
import { polarities, same } from "./model";
import type { FrozenPromptDocument, PromptAsset, PromptContent, PromptDocument } from "./types";

interface Issue { path: string; message: string }

export class DocumentFormatError extends Error {
  constructor(readonly issues: Issue[]) {
    super(issues.map(({ path, message }) => `${path || "/"} ${message}`).join("\n"));
    this.name = "DocumentFormatError";
  }
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
ajv.addSchema(schema);
const validator = <T>(name: string): ValidateFunction<T> => ajv.compile<T>({ $ref: `${schema.$id}#/$defs/${name}` });
const documentShape = validator<PromptDocument>("PromptDocument");
const assetShape = validator<PromptAsset>("PromptAsset");
const freezeShape = validator<FrozenPromptDocument>("FrozenPromptDocument");

function checkShape<T>(value: unknown, validate: ValidateFunction<T>): T {
  if (validate(value)) return value;
  throw new DocumentFormatError(validate.errors!.map(({ instancePath, message }) => ({ path: instancePath, message: message ?? "字段无效" })));
}

function checkText(value: unknown, path: string, issues: Issue[]): void {
  if (typeof value === "string" && !value.isWellFormed()) issues.push({ path, message: "包含未配对的 Unicode 代理字符" });
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) checkText(child, `${path}/${key}`, issues);
    if ("start" in value && "end" in value && typeof value.start === "number" && typeof value.end === "number" && value.end < value.start) {
      issues.push({ path, message: "区间结束早于起点" });
    }
  }
}

function unique(id: string, seen: Set<string>, path: string, issues: Issue[]): void {
  if (seen.has(id)) issues.push({ path, message: "重复的对象 ID" });
  seen.add(id);
}

function checkContent(content: PromptContent, path: string, issues: Issue[]) {
  const groups = new Set<string>();
  const runs = new Set<string>();
  const items = new Set<string>();
  for (const [groupIndex, group] of content.groups.entries()) {
    const groupPath = `${path}/groups/${groupIndex}`;
    unique(group.id, groups, `${groupPath}/id`, issues);
    for (const side of polarities) {
      for (const [runIndex, run] of group.lanes[side].runs.entries()) {
        const runPath = `${groupPath}/lanes/${side}/runs/${runIndex}`;
        unique(run.id, runs, `${runPath}/id`, issues);
        if (run.kind === "tokens") {
          for (const [itemIndex, item] of run.items.entries()) unique(item.id, items, `${runPath}/items/${itemIndex}/id`, issues);
        }
      }
    }
  }
}

function checkDocument(document: PromptDocument, path: string, issues: Issue[]) {
  const blocks = new Set<string>();
  for (const [index, block] of document.blocks.entries()) {
    const base = `${path}/blocks/${index}`;
    unique(block.id, blocks, `${base}/id`, issues);
    if (block.kind === "local") checkContent(block.content, `${base}/content`, issues);
    else {
      checkContent(block.pinned.asset.content, `${base}/pinned/asset/content`, issues);
      if (block.working) checkContent(block.working, `${base}/working`, issues);
    }
  }
}

export function validateDocument(value: unknown): PromptDocument {
  const document = checkShape(value, documentShape);
  const issues: Issue[] = [];
  checkText(document, "", issues);
  checkDocument(document, "", issues);
  if (issues.length) throw new DocumentFormatError(issues);
  return document;
}

export function validateAsset(value: unknown): PromptAsset {
  const asset = checkShape(value, assetShape);
  const issues: Issue[] = [];
  checkText(asset, "", issues);
  checkContent(asset.content, "/content", issues);
  if (issues.length) throw new DocumentFormatError(issues);
  return asset;
}

export function validateFreeze(value: unknown): FrozenPromptDocument {
  const freeze = checkShape(value, freezeShape);
  const issues: Issue[] = [];
  checkText(freeze, "", issues);
  checkDocument(freeze.document, "/document", issues);
  const compiled = compileDocument(freeze.document);
  for (const side of polarities) {
    if (compiled[side] !== freeze[side]) issues.push({ path: `/${side}`, message: "与文档编译结果不同" });
    if (!same(compiled.sourceMap[side], freeze.sourceMap[side])) issues.push({
      path: `/sourceMap/${side}`, message: "来源区间与文档编译结果不同",
    });
  }
  if (issues.length) throw new DocumentFormatError(issues);
  return freeze;
}
