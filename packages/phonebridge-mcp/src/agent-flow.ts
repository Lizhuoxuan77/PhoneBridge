import {
  PhoneBridgeError,
  type ControlCommand,
  type ControlResult,
  type ScreenNode,
  type ScreenOptions,
  type ScreenSnapshot,
  type ScreenUiEvents,
} from "./link/link.js";

/** Semantic node selector resolved against a fresh tree by the PC-side runner. */
export interface FlowTarget {
  viewId?: string;
  text?: string;
  desc?: string;
  hint?: string;
  pkg?: string;
  cls?: string;
  clickable?: boolean;
  editable?: boolean;
  enabled?: boolean;
  visible?: boolean;
  focused?: boolean;
  selected?: boolean;
}

export interface FlowCondition {
  packageName?: string;
  activity?: string;
  activitySuffix?: string;
  target?: FlowTarget;
  /** Require two consecutive matching, semantically identical tree samples. */
  stable?: boolean;
  /** Match when the target is absent instead of present. Requires target. */
  absent?: boolean;
  /** Number of consecutive matching, semantically identical samples (stable=true means 2). */
  stableFrames?: number;
  /** Fail a target-only wait early when neither the tree nor accessibility events progress. 0 disables. */
  idleTimeoutMs?: number;
}

export interface AgentFlowStep {
  action: "tap" | "long_press" | "swipe" | "key" | "set_text" | "wait_for" | "assert";
  target?: FlowTarget;
  packageName?: string;
  activity?: string;
  activitySuffix?: string;
  stable?: boolean;
  absent?: boolean;
  stableFrames?: number;
  idleTimeoutMs?: number;
  /** Optional condition to wait for after a control action. */
  waitFor?: FlowCondition;
  /** waitFor timeout; for assert: bounded window in which the condition may still become true (default 300ms). */
  timeoutMs?: number;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  durationMs?: number;
  key?: "back" | "home" | "recents" | "notifications" | "quick_settings";
  text?: string;
  /** set_text result confirmation through the accessibility tree (default auto). */
  verify?: "auto" | "none";
  /** Marks an externally visible/non-idempotent action. The runner never auto-retries it. */
  commit?: boolean;
}

export interface AgentFlowInput {
  steps: AgentFlowStep[];
  device?: string;
  timeoutMs?: number;
  pollMs?: number;
  maxNodes?: number;
  maxEdge?: number;
  returnScreen: "never" | "final" | "on_error";
  returnSnapshot: "none" | "compact" | "full";
  /**
   * PC-only quiet-wait budget before the final observation when the last executed
   * step was a control action without waitFor. 0 disables (default 800ms).
   */
  finalSettleMs?: number;
}

export interface FlowTransport {
  screen(device: string | undefined, options: ScreenOptions): Promise<ScreenSnapshot>;
  control(device: string | undefined, command: ControlCommand): Promise<ControlResult>;
}

export interface FlowHooks {
  assertActive(): void;
  onSnapshot(snapshot: ScreenSnapshot): void;
  /** Optional cancellable delay supplied by the session runner. */
  wait?(ms: number): Promise<void>;
}

let nextFlowId = 1;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function errorInfo(err: unknown): { code: string; message: string } {
  if (err instanceof PhoneBridgeError) return { code: err.code, message: err.message };
  const candidate = err as { code?: unknown };
  return {
    code: typeof candidate?.code === "string" ? candidate.code : "internal",
    message: err instanceof Error ? err.message : String(err),
  };
}

function conditionFromStep(step: AgentFlowStep): FlowCondition {
  return {
    packageName: step.packageName,
    activity: step.activity,
    activitySuffix: step.activitySuffix,
    target: step.target,
    stable: step.stable,
    absent: step.absent,
    stableFrames: step.stableFrames,
    idleTimeoutMs: step.idleTimeoutMs,
  };
}

export function hasFlowCondition(condition: FlowCondition): boolean {
  return condition.packageName !== undefined || condition.activity !== undefined ||
    condition.activitySuffix !== undefined || condition.target !== undefined;
}

function validateTarget(target: FlowTarget): void {
  if (Object.values(target).every((value) => value === undefined)) {
    throw new PhoneBridgeError("bad_request", "target must contain at least one selector");
  }
}

export function validateFlowCondition(condition: FlowCondition, prefix = "condition"): void {
  if (!hasFlowCondition(condition)) {
    throw new PhoneBridgeError("bad_request", prefix + " must contain packageName/activity/activitySuffix/target");
  }
  if (condition.target) validateTarget(condition.target);
  if (condition.absent && !condition.target) {
    throw new PhoneBridgeError("bad_request", prefix + ".absent requires target");
  }
  const stableFrames = condition.stableFrames;
  if (stableFrames !== undefined && (!Number.isInteger(stableFrames) || stableFrames < 1 || stableFrames > 20)) {
    throw new PhoneBridgeError("bad_request", prefix + ".stableFrames must be an integer between 1 and 20");
  }
  const idleTimeoutMs = condition.idleTimeoutMs;
  if (idleTimeoutMs !== undefined && (!Number.isInteger(idleTimeoutMs) ||
      (idleTimeoutMs !== 0 && (idleTimeoutMs < 50 || idleTimeoutMs > 30_000)))) {
    throw new PhoneBridgeError("bad_request", prefix + ".idleTimeoutMs must be 0 or an integer between 50 and 30000");
  }
}

export function validateAgentFlowInput(input: AgentFlowInput): void {
  if (input.steps.length < 1 || input.steps.length > 50) {
    throw new PhoneBridgeError("bad_request", "steps must contain between 1 and 50 items");
  }
  if (input.finalSettleMs !== undefined &&
      (!Number.isInteger(input.finalSettleMs) || input.finalSettleMs < 0 || input.finalSettleMs > 5_000)) {
    throw new PhoneBridgeError("bad_request", "finalSettleMs must be an integer between 0 and 5000");
  }
  for (const [index, step] of input.steps.entries()) {
    const prefix = "steps[" + index + "]";
    if (step.target) validateTarget(step.target);
    if (step.waitFor) validateFlowCondition(step.waitFor, prefix + ".waitFor");
    if (step.action === "wait_for" || step.action === "assert") {
      if (step.waitFor) throw new PhoneBridgeError("bad_request", prefix + ".waitFor is only valid after a control action");
      const condition = conditionFromStep(step);
      validateFlowCondition(condition, prefix);
      if (step.action === "assert" && (step.stable || step.stableFrames !== undefined || step.idleTimeoutMs !== undefined)) {
        throw new PhoneBridgeError("bad_request", prefix + ": stable/stableFrames/idleTimeoutMs are only valid for wait_for");
      }
      if (step.commit) throw new PhoneBridgeError("bad_request", prefix + ": commit is only valid for control actions");
      continue;
    }
    if (step.packageName !== undefined || step.activity !== undefined || step.activitySuffix !== undefined ||
        step.stable !== undefined || step.absent !== undefined || step.stableFrames !== undefined || step.idleTimeoutMs !== undefined) {
      throw new PhoneBridgeError("bad_request", prefix + ": condition fields require action=wait_for/assert; use waitFor after a control action");
    }
    if (step.verify !== undefined && step.action !== "set_text") {
      throw new PhoneBridgeError("bad_request", prefix + ": verify is only valid for action=set_text");
    }
    if (step.action === "tap" || step.action === "long_press") {
      const hasCoordinates = step.x !== undefined || step.y !== undefined;
      if (step.target && hasCoordinates) {
        throw new PhoneBridgeError("bad_request", prefix + ": use either target or x/y, not both");
      }
      if (!step.target && (step.x === undefined || step.y === undefined)) {
        throw new PhoneBridgeError("bad_request", prefix + ": action=" + step.action + " requires target or x and y");
      }
    }
    if (step.action === "swipe" &&
        (step.x === undefined || step.y === undefined || step.x2 === undefined || step.y2 === undefined)) {
      throw new PhoneBridgeError("bad_request", prefix + ": action=swipe requires x, y, x2 and y2");
    }
    if (step.action === "key" && step.key === undefined) {
      throw new PhoneBridgeError("bad_request", prefix + ": action=key requires key");
    }
    if (step.action === "set_text" && step.text === undefined) {
      throw new PhoneBridgeError("bad_request", prefix + ": action=set_text requires text");
    }
    if (step.target && step.action !== "tap" && step.action !== "long_press" && step.action !== "set_text") {
      throw new PhoneBridgeError("bad_request", prefix + ": action=" + step.action + " does not accept target");
    }
  }
}

function flagMatches(actual: boolean | undefined, expected: boolean, defaultTrue = false): boolean {
  return (actual ?? defaultTrue) === expected;
}

export function matchesFlowTarget(node: ScreenNode, target: FlowTarget): boolean {
  if (target.viewId !== undefined && node.viewId !== target.viewId) return false;
  if (target.text !== undefined && node.text !== target.text) return false;
  if (target.desc !== undefined && node.desc !== target.desc) return false;
  if (target.hint !== undefined && node.hint !== target.hint) return false;
  if (target.pkg !== undefined && node.pkg !== target.pkg) return false;
  if (target.cls !== undefined && node.cls !== target.cls) return false;
  if (target.clickable !== undefined && !flagMatches(node.clickable, target.clickable)) return false;
  if (target.editable !== undefined && !flagMatches(node.editable, target.editable)) return false;
  if (target.enabled !== undefined && !flagMatches(node.enabled, target.enabled, true)) return false;
  if (target.visible !== undefined && !flagMatches(node.visible, target.visible, true)) return false;
  if (target.focused !== undefined && !flagMatches(node.focused, target.focused)) return false;
  if (target.selected !== undefined && !flagMatches(node.selected, target.selected)) return false;
  return true;
}

function matchingNodes(snapshot: ScreenSnapshot, target: FlowTarget): ScreenNode[] {
  return snapshot.nodes.filter((node) => matchesFlowTarget(node, target));
}

/**
 * Explain why a target-shaped condition did not match: list nodes that still share
 * the target's strongest identity field (viewId/text/desc) but differ in state.
 * Lets the caller see a recycled container (same viewId, new desc) instead of guessing.
 */
function nearMissDiagnostic(snapshot: ScreenSnapshot, target: FlowTarget): string {
  const anchors: Array<"viewId" | "text" | "desc"> = ["viewId", "text", "desc"];
  for (const anchor of anchors) {
    const expected = target[anchor];
    if (expected === undefined) continue;
    const hits = snapshot.nodes.filter((node) => node[anchor] === expected);
    if (hits.length === 0) continue;
    const brief = hits.slice(0, 3).map((node) => ({
      id: node.id,
      viewId: node.viewId,
      text: node.text,
      ...(node.hint !== undefined ? { hint: node.hint } : {}),
      desc: node.desc,
      bounds: node.bounds,
      ...(node.clickable !== undefined ? { clickable: node.clickable } : {}),
      ...(node.editable !== undefined ? { editable: node.editable } : {}),
      ...(node.selected !== undefined ? { selected: node.selected } : {}),
      ...(node.checked !== undefined ? { checked: node.checked } : {}),
      ...(node.focused !== undefined ? { focused: node.focused } : {}),
    }));
    return `; ${hits.length} node(s) still match ${anchor}=${JSON.stringify(expected)} but not the full target: ${JSON.stringify(brief)}`;
  }
  return "";
}

/** True when an editable node still shares the target's strongest identity field. */
function hasEditableNearMiss(snapshot: ScreenSnapshot, target: FlowTarget): boolean {
  return snapshot.nodes.some((node) => node.editable === true && (
    (target.viewId !== undefined && node.viewId === target.viewId) ||
    (target.text !== undefined && node.text === target.text) ||
    (target.desc !== undefined && node.desc === target.desc)
  ));
}

/** Human-readable state snapshot appended to wait_timeout errors so one round-trip explains the miss. */
export function describeWaitMiss(snapshot: ScreenSnapshot | null, condition: FlowCondition): string {
  if (!snapshot) return "";
  let detail = "";
  const fg = `${snapshot.packageName}/${snapshot.activity ?? ""}`;
  const fgMismatch = (condition.packageName !== undefined && snapshot.packageName !== condition.packageName) ||
    (condition.activity !== undefined && snapshot.activity !== condition.activity) ||
    (condition.activitySuffix !== undefined && !(snapshot.activity ?? "").endsWith(condition.activitySuffix));
  if (fgMismatch) detail += `; foreground is ${fg}`;
  if (condition.target) detail += nearMissDiagnostic(snapshot, condition.target);
  if (snapshot.nodesTruncated) detail += `; tree truncated (${snapshot.nodes.length} of ${snapshot.nodeCount} nodes)`;
  return detail;
}

/** Summarize accessibility UI events seen while waiting; empty when the phone does not report them. */
export function describeUiEventActivity(firstCount: number | undefined, last: ScreenUiEvents | undefined): string {
  if (last === undefined || firstCount === undefined) return "";
  const during = last.count - firstCount;
  if (during <= 0) return "; no UI events during wait";
  return "; UI events during wait: " + during + (last.lastType ? " (last: " + last.lastType + ")" : "");
}

export function conditionMatches(snapshot: ScreenSnapshot, condition: FlowCondition): boolean {
  if (condition.packageName !== undefined && snapshot.packageName !== condition.packageName) return false;
  if (condition.activity !== undefined && snapshot.activity !== condition.activity) return false;
  if (condition.activitySuffix !== undefined && !(snapshot.activity ?? "").endsWith(condition.activitySuffix)) return false;
  if (condition.target) {
    const count = matchingNodes(snapshot, condition.target).length;
    if (condition.absent ? count !== 0 : count === 0) return false;
  }
  return true;
}

export function semanticSignature(snapshot: ScreenSnapshot): string {
  return JSON.stringify({
    packageName: snapshot.packageName,
    activity: snapshot.activity,
    width: snapshot.width,
    height: snapshot.height,
    orientation: snapshot.orientation,
    windows: snapshot.windows,
    nodes: snapshot.nodes,
  });
}

function resolveUniqueTarget(snapshot: ScreenSnapshot, target: FlowTarget): ScreenNode {
  const matches = matchingNodes(snapshot, target);
  if (matches.length === 0) {
    const hint = snapshot.nodesTruncated
      ? ` (UI tree truncated: ${snapshot.nodes.length} of ${snapshot.nodeCount} nodes returned; increase maxNodes before concluding the target is absent)`
      : "";
    throw new PhoneBridgeError("target_not_found", "no UI node matches target in the latest tree" + hint);
  }
  if (matches.length > 1) {
    const candidates = matches.slice(0, 5).map((node) => ({
      id: node.id,
      viewId: node.viewId,
      text: node.text,
      desc: node.desc,
      bounds: node.bounds,
    }));
    throw new PhoneBridgeError("ambiguous_target", "target matched " + matches.length + " nodes: " + JSON.stringify(candidates));
  }
  return matches[0];
}

function nodeCenter(node: ScreenNode): { x: number; y: number } {
  const [left, top, right, bottom] = node.bounds;
  if (!(right > left && bottom > top)) {
    throw new PhoneBridgeError("target_not_actionable", "node " + node.id + " has empty bounds");
  }
  if (node.visible === false || node.enabled === false) {
    throw new PhoneBridgeError("target_not_actionable", "node " + node.id + " is not visible/enabled");
  }
  return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
}

function finalSummary(snapshot: ScreenSnapshot | null) {
  return snapshot ? {
    capturedAtMs: snapshot.capturedAtMs,
    packageName: snapshot.packageName,
    activity: snapshot.activity,
    title: snapshot.title,
    nodeCount: snapshot.nodeCount,
    nodesTruncated: snapshot.nodesTruncated,
  } : null;
}

const DEFAULT_FINAL_SETTLE_MS = 800;
/**
 * Default bounded poll window for an `assert` step. A control action (e.g. set_text) returns
 * before its UI refresh is visible in the accessibility tree; sampling exactly once right
 * after it races the phone and reports a false assertion_failed.
 */
const DEFAULT_ASSERT_SETTLE_MS = 300;
/** Target-only waits stop early after this much completely idle UI time; foreground transitions still use timeoutMs. */
const DEFAULT_WAIT_IDLE_MS = 1_000;

interface FlowActionResult {
  step: number;
  action: "set_text";
  verification: {
    status: "verified" | "unverified";
    channel: "accessibility";
    fallback?: "screenshot";
  };
}

/** Execute a complete UI plan inside the MCP process without per-action model turns. */
export async function runAgentFlow(
  transport: FlowTransport,
  input: AgentFlowInput,
  hooks: FlowHooks = { assertActive: () => undefined, onSnapshot: () => undefined, wait: sleep },
) {
  validateAgentFlowInput(input);
  const startedAtMs = Date.now();
  const globalDeadline = startedAtMs + (input.timeoutMs ?? 15_000);
  const pollMs = input.pollMs ?? 120;
  const flowId = "flow-" + startedAtMs.toString(36) + "-" + nextFlowId++;
  const pause = async (ms: number) => {
    if (hooks.wait) await hooks.wait(ms);
    else {
      hooks.assertActive();
      await sleep(ms);
      hooks.assertActive();
    }
  };
  let lastSnapshot: ScreenSnapshot | null = null;
  let observationFresh = false;
  let completed = 0;
  let executed = 0;
  const actionResults: FlowActionResult[] = [];
  let visualConfirmation: { reason: "text_not_exposed"; setTextStep: number } | undefined;
  const wantsFinalObservation = input.returnScreen === "final" || input.returnSnapshot !== "none";
  const settleBudgetMs = input.finalSettleMs ?? DEFAULT_FINAL_SETTLE_MS;
  // Semantic tree captured right before the latest control action. The final quiet-wait
  // compares against it so "UI settled after reacting" can be told apart from
  // "UI is still showing the pre-action screen because it has not reacted yet".
  let baselineSignature: string | null = null;
  // Accessibility event count at the pre-action baseline sample (Android only). Later samples
  // compare against it so the runner can tell "no UI activity at all" from "UI is reacting".
  let baselineEventCount: number | null = null;
  const uiEventCountOf = (snapshot: ScreenSnapshot | null): number | null => snapshot?.uiEvents?.count ?? null;

  // Effective per-sample node cap. Starts from the caller's maxNodes and only ever grows:
  // a check must never draw a negative conclusion from a truncated tree.
  let effectiveMaxNodes = input.maxNodes ?? 300;
  const capture = async (includeImage: boolean): Promise<ScreenSnapshot> => {
    hooks.assertActive();
    const snapshot = await transport.screen(input.device, {
      includeImage,
      maxEdge: input.maxEdge,
      maxNodes: effectiveMaxNodes,
    });
    lastSnapshot = snapshot;
    observationFresh = true;
    hooks.onSnapshot(snapshot);
    return snapshot;
  };
  /** Re-sample once with a cap large enough for the whole tree when a sample was truncated. */
  const captureComplete = async (snapshot: ScreenSnapshot): Promise<ScreenSnapshot> => {
    if (!snapshot.nodesTruncated) return snapshot;
    const wanted = Math.min(1000, Math.max(snapshot.nodeCount, effectiveMaxNodes));
    if (wanted <= effectiveMaxNodes) return snapshot;
    effectiveMaxNodes = wanted;
    return capture(false);
  };
  const currentSnapshot = async (): Promise<ScreenSnapshot> => {
    const snapshot = observationFresh && lastSnapshot ? lastSnapshot : await capture(false);
    return snapshot.nodesTruncated ? captureComplete(snapshot) : snapshot;
  };

  const waitFor = async (condition: FlowCondition, timeoutMs?: number): Promise<ScreenSnapshot> => {
    const deadline = Math.min(globalDeadline, Date.now() + (timeoutMs ?? 5_000));
    const requiredFrames = condition.stableFrames ?? (condition.stable ? 2 : 1);
    const targetOnly = condition.target !== undefined && condition.packageName === undefined &&
      condition.activity === undefined && condition.activitySuffix === undefined;
    const idleBudgetMs = targetOnly ? condition.idleTimeoutMs ?? DEFAULT_WAIT_IDLE_MS : 0;
    let lastProgressAtMs = Date.now();
    let previousSignature: string | null = null;
    let previousEventCount: number | undefined;
    let previousMatchSignature: string | null = null;
    let matchingFrames = 0;
    let firstEventCount: number | undefined;
    let lastEvents: ScreenUiEvents | undefined;
    for (;;) {
      let snapshot = await capture(false);
      if (snapshot.nodesTruncated) snapshot = await captureComplete(snapshot);
      const signature = semanticSignature(snapshot);
      const eventCount = snapshot.uiEvents?.count;
      if ((previousSignature !== null && signature !== previousSignature) ||
          (previousEventCount !== undefined && eventCount !== undefined && eventCount > previousEventCount)) {
        lastProgressAtMs = Date.now();
      }
      previousSignature = signature;
      previousEventCount = eventCount;
      if (snapshot.uiEvents) {
        if (firstEventCount === undefined) firstEventCount = snapshot.uiEvents.count;
        lastEvents = snapshot.uiEvents;
      }
      if (conditionMatches(snapshot, condition)) {
        matchingFrames = signature === previousMatchSignature ? matchingFrames + 1 : 1;
        previousMatchSignature = signature;
        if (matchingFrames >= requiredFrames) return snapshot;
      } else {
        previousMatchSignature = null;
        matchingFrames = 0;
      }
      const idleMs = Date.now() - lastProgressAtMs;
      const idleExpired = idleBudgetMs > 0 && idleMs >= idleBudgetMs;
      if (Date.now() >= deadline || idleExpired) {
        const budget = timeoutMs ?? 5_000;
        throw new PhoneBridgeError(
          "wait_timeout",
          (idleExpired
            ? "condition made no UI progress for " + idleMs + "ms (idleTimeoutMs=" + idleBudgetMs + ")"
            : "condition was not met within " + budget + "ms") + ": " + JSON.stringify(condition) +
            describeWaitMiss(snapshot, condition) + describeUiEventActivity(firstEventCount, lastEvents),
        );
      }
      const nextDeadline = idleBudgetMs > 0
        ? Math.min(deadline, lastProgressAtMs + idleBudgetMs)
        : deadline;
      await pause(Math.max(0, Math.min(pollMs, nextDeadline - Date.now())));
    }
  };

  const control = async (command: ControlCommand): Promise<ControlResult> => {
    hooks.assertActive();
    const result = await transport.control(input.device, command);
    observationFresh = false;
    return result;
  };

  for (let index = 0; index < input.steps.length; index++) {
    const step = input.steps[index];
    try {
      if (Date.now() >= globalDeadline) throw new PhoneBridgeError("flow_timeout", "flow global timeout elapsed");
      if (step.action === "wait_for") {
        await waitFor(conditionFromStep(step), step.timeoutMs);
      } else if (step.action === "assert") {
        const condition = conditionFromStep(step);
        // Poll for a short bounded window instead of sampling once: a control action in the
        // previous step may still be rendering, so a single immediate sample races the UI tree.
        const budgetMs = step.timeoutMs ?? DEFAULT_ASSERT_SETTLE_MS;
        const assertDeadline = Math.min(globalDeadline, Date.now() + budgetMs);
        let firstAssertSample = true;
        for (;;) {
          let snapshot = firstAssertSample && observationFresh && lastSnapshot ? lastSnapshot : await capture(false);
          firstAssertSample = false;
          if (snapshot.nodesTruncated) snapshot = await captureComplete(snapshot);
          if (conditionMatches(snapshot, condition)) {
            const lastWrite = actionResults.at(-1);
            if (lastWrite && condition.target?.text !== undefined && input.steps[lastWrite.step]?.text === condition.target.text) {
              lastWrite.verification.status = "verified";
              delete lastWrite.verification.fallback;
            }
            break;
          }
          if (Date.now() >= assertDeadline) {
            const hint = snapshot.nodesTruncated
              ? ` (UI tree still truncated: ${snapshot.nodes.length} of ${snapshot.nodeCount} nodes returned; raise maxNodes)`
              : "";
            const lastWrite = actionResults.at(-1);
            const textNotExposed = condition.target?.text !== undefined && lastWrite !== undefined &&
              input.steps[lastWrite.step]?.text === condition.target.text &&
              (condition.target.editable === true || hasEditableNearMiss(snapshot, condition.target));
            if (textNotExposed) {
              visualConfirmation = { reason: "text_not_exposed", setTextStep: lastWrite.step };
              lastWrite.verification.status = "unverified";
              lastWrite.verification.fallback = "screenshot";
            }
            throw new PhoneBridgeError(
              textNotExposed ? "confirmation_required" : "assertion_failed",
              (textNotExposed ? "text input needs visual confirmation" : "screen assertion failed") + hint + ": " + JSON.stringify(condition) +
                ` (foreground ${snapshot.packageName}/${snapshot.activity ?? ""})` +
                describeWaitMiss(snapshot, condition) +
                (condition.target && (condition.target.editable === true || hasEditableNearMiss(snapshot, condition.target))
                  ? "; hint: editable text can lag ACTION_SET_TEXT or may not be exposed as text — use the attached screenshot before any commit"
                  : ""),
            );
          }
          await pause(Math.max(0, Math.min(pollMs, assertDeadline - Date.now())));
        }
      } else {
        if (step.target) {
          const snapshot = await currentSnapshot();
          let node: ScreenNode;
          try {
            node = resolveUniqueTarget(snapshot, step.target);
          } catch (err) {
            const missing = err instanceof PhoneBridgeError && err.code === "target_not_found";
            if (!missing || !snapshot.nodesTruncated) throw err;
            node = resolveUniqueTarget(await captureComplete(snapshot), step.target);
          }
          const center = nodeCenter(node);
          baselineSignature = observationFresh && lastSnapshot ? semanticSignature(lastSnapshot) : null;
          baselineEventCount = uiEventCountOf(lastSnapshot);
          if (step.action === "set_text") {
            if (!node.editable) throw new PhoneBridgeError("target_not_actionable", "node " + node.id + " is not editable");
            if (!node.focused) {
              await control({ action: "tap", x: center.x, y: center.y });
              await waitFor({ target: { ...step.target, focused: true } }, step.timeoutMs);
            }
            await control({ action: "set_text", text: step.text! });
          } else if (step.action === "tap" || step.action === "long_press") {
            await control({
              action: step.action,
              x: center.x,
              y: center.y,
              ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
            });
          } else {
            throw new PhoneBridgeError("bad_request", "action=" + step.action + " does not accept target");
          }
        } else {
          // Coordinate actions may start without a fresh sample; take one when a final
          // observation is wanted so the settle wait has a pre-action baseline to compare with.
          if (wantsFinalObservation && settleBudgetMs > 0 && !observationFresh) {
            await capture(false);
          }
          baselineSignature = observationFresh && lastSnapshot ? semanticSignature(lastSnapshot) : null;
          baselineEventCount = uiEventCountOf(lastSnapshot);
          await control({
            action: step.action,
            x: step.x,
            y: step.y,
            x2: step.x2,
            y2: step.y2,
            durationMs: step.durationMs,
            key: step.key,
            text: step.text,
          } as ControlCommand);
        }
        executed++;
        if (step.waitFor) await waitFor(step.waitFor, step.timeoutMs);
        if (step.action === "set_text" && step.verify !== "none") {
          if (!step.waitFor) await pause(pollMs);
          const snapshot = await currentSnapshot();
          const verified = step.target
            ? matchingNodes(snapshot, { ...step.target, text: step.text! }).length > 0
            : snapshot.nodes.some((node) => node.editable === true && node.focused === true && node.text === step.text);
          actionResults.push({
            step: index,
            action: "set_text",
            verification: {
              status: verified ? "verified" : "unverified",
              channel: "accessibility",
              ...(verified ? {} : { fallback: "screenshot" as const }),
            },
          });
        }
      }
      completed++;
    } catch (err) {
      const error = errorInfo(err);
      let screenError: { code: string; message: string } | undefined;
      try {
        await capture(error.code === "confirmation_required" || input.returnScreen === "on_error" || input.returnScreen === "final");
      } catch (captureErr) {
        screenError = errorInfo(captureErr);
      }
      return {
        ok: false,
        flowId,
        total: input.steps.length,
        completed,
        executed,
        failedStep: { index, action: step.action },
        cancelled: ["batch_cancelled", "plan_stale", "session_stopped"].includes(error.code),
        error,
        ...(actionResults.length > 0 ? { actions: actionResults } : {}),
        ...(visualConfirmation ? { confirmation: { status: "required", channel: "screenshot", ...visualConfirmation } } : {}),
        final: finalSummary(lastSnapshot),
        screen: lastSnapshot,
        screenError,
        durationMs: Date.now() - startedAtMs,
        completedAtMs: Date.now(),
      };
    }
  }

  let screenError: { code: string; message: string } | undefined;
  let finalSettle: {
    waitedMs: number;
    budgetMs: number;
    quiet: boolean;
    changed: boolean;
    samples: number;
    uiEventsSinceAction?: number;
    noUiEventsSinceAction?: boolean;
  } | undefined;
  let settleFailed = false;
  if (wantsFinalObservation && !observationFresh && executed > 0) {
    const budgetMs = settleBudgetMs;
    if (budgetMs > 0) {
      const settleStartedAtMs = Date.now();
      const deadline = Math.min(globalDeadline, settleStartedAtMs + budgetMs);
      try {
        const initialDelay = Math.max(0, Math.min(pollMs, deadline - Date.now()));
        if (initialDelay > 0) await pause(initialDelay);
        let previousSignature: string | null = null;
        let samples = 0;
        let quiet = false;
        // Without a pre-action baseline, stability is all we can check (legacy behaviour).
        // With one, the screen must also have changed at least once: a slow UI that has not
        // reacted yet would otherwise look "quiet" while still showing the old screen.
        let changed = baselineSignature === null;
        // Accessibility events are supporting evidence only: the tree comparison above stays
        // authoritative, but events reveal "UI is reacting" / "no UI activity at all".
        let eventsSupported = false;
        let eventsSinceAction = 0;
        for (;;) {
          const snapshot = await capture(false);
          samples++;
          const signature = semanticSignature(snapshot);
          if (baselineSignature !== null && signature !== baselineSignature) changed = true;
          if (snapshot.uiEvents && baselineEventCount !== null) {
            eventsSupported = true;
            eventsSinceAction = Math.max(eventsSinceAction, snapshot.uiEvents.count - baselineEventCount);
          }
          if (previousSignature !== null && signature === previousSignature) {
            quiet = true;
            if (changed) break;
            // Two identical trees plus no accessibility activity is enough evidence that
            // waiting out the remaining budget cannot reveal a transition.
            if (baselineEventCount !== null && snapshot.uiEvents && eventsSinceAction === 0) break;
          }
          previousSignature = signature;
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await pause(Math.max(0, Math.min(pollMs, remaining)));
        }
        finalSettle = {
          waitedMs: Date.now() - settleStartedAtMs,
          budgetMs,
          quiet,
          changed,
          samples,
          ...(eventsSupported
            ? {
                uiEventsSinceAction: eventsSinceAction,
                ...(!changed && eventsSinceAction === 0 ? { noUiEventsSinceAction: true } : {}),
              }
            : {}),
        };
      } catch (err) {
        screenError = errorInfo(err);
        settleFailed = true;
      }
    }
  }
  try {
    if (!settleFailed) {
      const settledWithoutImage = finalSettle?.quiet === true && input.returnScreen !== "final";
      const needFinalCapture = input.returnScreen === "final" ||
        (wantsFinalObservation ? !settledWithoutImage : !observationFresh);
      if (needFinalCapture) {
        await capture(input.returnScreen === "final");
      }
    }
  } catch (err) {
    screenError = errorInfo(err);
    if (!lastSnapshot) {
      return {
        ok: false,
        flowId,
        total: input.steps.length,
        completed,
        executed,
        failedStep: null,
        cancelled: false,
        error: screenError,
        final: null,
        screen: null,
        screenError,
        durationMs: Date.now() - startedAtMs,
        completedAtMs: Date.now(),
      };
    }
  }
  return {
    ok: true,
    flowId,
    total: input.steps.length,
    completed,
    executed,
    failedStep: null,
    cancelled: false,
    ...(actionResults.length > 0 ? { actions: actionResults } : {}),
    final: finalSummary(lastSnapshot),
    screen: input.returnSnapshot === "none" && input.returnScreen === "never" ? null : lastSnapshot,
    screenError,
    ...(finalSettle ? { finalSettle } : {}),
    durationMs: Date.now() - startedAtMs,
    completedAtMs: Date.now(),
  };
}
