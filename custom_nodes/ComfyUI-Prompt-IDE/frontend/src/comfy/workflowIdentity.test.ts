import { describe, expect, test } from "vitest";
import type { ComfyApp, ComfyGraph, ComfyNode, ComfyWidget } from "./host";
import { encodeNodeLocator, locateNode, locatorForNode, promptNodes, rootGraph } from "./workflowIdentity";

function makeNode(id: number | string, type: string, comfyClass?: string): ComfyNode {
  return {
    id,
    type,
    comfyClass,
    addWidget(_type, name, value): ComfyWidget {
      return { name, type: _type, value };
    },
    addDOMWidget(name, _type, element) {
      return { name, type: _type, value: "", element };
    },
  };
}

function makeGraph(id: string, nodes: ComfyNode[], subgraphs?: Map<string, ComfyGraph>): ComfyGraph {
  const graph: ComfyGraph = {
    id,
    nodes,
    subgraphs,
    getNodeById: (targetId) => nodes.find((node) => String(node.id) === String(targetId)) ?? null,
  };
  for (const node of nodes) node.graph = graph;
  return graph;
}

describe("workflowIdentity", () => {
  test("encodes and resolves root and subgraph nodes including colon-bearing ids", () => {
    const rootNode = makeNode(10, "PromptIDE", "PromptIDE");
    const subNode = makeNode("sub:99", "PromptIDE");
    const sub = makeGraph("sg-1", [subNode]);
    const root = makeGraph("wf-root", [rootNode], new Map([["sg-1", sub]]));

    expect(encodeNodeLocator("10")).toBe("10");
    expect(encodeNodeLocator("10", "sg-1")).toBe("sg-1:10");
    expect(encodeNodeLocator("sub:99", "sg-1")).toBe("~subgraph:sg-1:sub%3A99");
    expect(encodeNodeLocator("a:b")).toBe("~root:a%3Ab");

    const rootLocator = locatorForNode(root, rootNode);
    const subLocator = locatorForNode(root, subNode);
    expect(locateNode(root, rootLocator)).toBe(rootNode);
    expect(locateNode(root, subLocator)).toBe(subNode);
    expect(promptNodes(root)).toEqual([rootNode, subNode]);

    const app = { rootGraph: root, graph: sub } as ComfyApp;
    expect(rootGraph(app)).toBe(root);
  });
});
