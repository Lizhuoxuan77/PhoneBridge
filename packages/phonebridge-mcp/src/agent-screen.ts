import type { ScreenNode, ScreenSnapshot } from "./link/link.js";

export type ScreenNodesView = "all" | "changed";

/** PC-side presentation options; these never change the phone protocol request. */
export interface ScreenViewOptions {
  clickableOnly?: boolean;
  includeWindows?: boolean;
  nodes?: ScreenNodesView;
}

export interface ProjectedScreenSnapshot extends ScreenSnapshot {
  removedNodes?: ScreenNode[];
  projection: {
    nodes: ScreenNodesView;
    clickableOnly: boolean;
    includeWindows: boolean;
    returnedNodeCount: number;
    omittedNodeCount: number;
    previousCapturedAtMs?: number;
  };
}

function sameNode(a: ScreenNode, b: ScreenNode): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function actionable(nodes: ScreenNode[]): ScreenNode[] {
  return nodes.filter((node) => node.clickable || node.longClickable || node.editable || node.scrollable);
}

/** Project a raw snapshot for model output while sessions retain the full raw tree. */
export function projectScreen(
  snapshot: ScreenSnapshot,
  previous: ScreenSnapshot | null,
  options: ScreenViewOptions = {},
): ProjectedScreenSnapshot {
  const mode = options.nodes ?? "all";
  const clickableOnly = options.clickableOnly ?? false;
  const includeWindows = options.includeWindows ?? true;
  const filter = (nodes: ScreenNode[]) => clickableOnly ? actionable(nodes) : nodes;
  const current = filter(snapshot.nodes);
  let nodes = current;
  let removedNodes: ScreenNode[] | undefined;
  if (mode === "changed" && previous) {
    const oldNodes = filter(previous.nodes);
    const before = new Map(oldNodes.map((node) => [node.id, node]));
    const after = new Map(current.map((node) => [node.id, node]));
    nodes = current.filter((node) => {
      const old = before.get(node.id);
      return !old || !sameNode(old, node);
    });
    removedNodes = oldNodes.filter((node) => !after.has(node.id));
  }
  return {
    ...snapshot,
    windows: includeWindows ? snapshot.windows : [],
    nodes,
    ...(removedNodes !== undefined ? { removedNodes } : {}),
    projection: {
      nodes: mode,
      clickableOnly,
      includeWindows,
      returnedNodeCount: nodes.length,
      omittedNodeCount: Math.max(0, snapshot.nodes.length - nodes.length),
      ...(previous ? { previousCapturedAtMs: previous.capturedAtMs } : {}),
    },
  };
}
