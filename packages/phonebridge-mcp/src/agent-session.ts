import { createHash } from "node:crypto";
import {
  PhoneBridgeError,
  type ControlCommand,
  type ControlResult,
  type ScreenNode,
  type ScreenOptions,
  type ScreenSnapshot,
  type ScreenUiEvents,
} from "./link/link.js";
import {
  conditionMatches,
  describeUiEventActivity,
  describeWaitMiss,
  runAgentFlow,
  semanticSignature,
  validateFlowCondition,
  type AgentFlowInput,
  type FlowCondition,
} from "./agent-flow.js";

export interface AgentTransport {
  screen(device: string | undefined, options: ScreenOptions): Promise<ScreenSnapshot>;
  control(device: string | undefined, command: ControlCommand): Promise<ControlResult>;
}

export interface ScreenTreeDiff {
  fromFrame: number | null;
  toFrame: number;
  changed: boolean;
  contextChanged: boolean;
  added: ScreenNode[];
  removed: ScreenNode[];
  updated: Array<{ before: ScreenNode; after: ScreenNode }>;
}

interface Frame {
  frameId: number;
  stateId: number;
  contextHash: string;
  revision: number;
  capturedAtMs: number;
  receivedAtMs: number;
  snapshot: ScreenSnapshot;
  diff: ScreenTreeDiff;
}

interface Session {
  id: string;
  device?: string;
  running: boolean;
  revision: number;
  intervalMs: number;
  requestedIntervalMs: number;
  minIntervalMs: number;
  maxIntervalMs: number;
  adaptive: boolean;
  stableSamples: number;
  consecutiveErrors: number;
  options: ScreenOptions;
  waiters: Set<() => void>;
  createdAtMs: number;
  stoppedAtMs?: number;
  cancelledAtMs?: number;
  latest: Frame | null;
  history: Array<{ frameId: number; stateId: number; capturedAtMs: number; diff: ScreenTreeDiff }>;
  lastError: { code: string; message: string; atMs: number } | null;
  timer?: NodeJS.Timeout;
}

export interface AgentWaitCondition extends FlowCondition {
  timeoutMs?: number;
  pollMs?: number;
}

export interface AgentControlAction extends ControlCommand {
  basedOnFrame?: number;
  basedOnState?: number;
  contextHash?: string;
  maxFrameAgeMs?: number;
  expiresAtMs?: number;
  /** PC-only delay after this action, before its screenshot or the next action. */
  settleMs?: number;
  /** Generic post-action readiness condition. */
  waitFor?: AgentWaitCondition;
}

export interface AgentFlowExecutionInput extends AgentFlowInput {
  sessionId?: string;
  planRevision?: number;
  basedOnState?: number;
  contextHash?: string;
  maxFrameAgeMs?: number;
}

export interface ControlBatchInput {
  actions: AgentControlAction[];
  device?: string;
  sessionId?: string;
  planRevision?: number;
  basedOnFrame?: number;
  basedOnState?: number;
  contextHash?: string;
  maxFrameAgeMs?: number;
  returnScreen: "never" | "final" | "each";
  stopOnError: boolean;
  /** Explicit opt-in to continue after an expired action; false by default. */
  continueOnExpired?: boolean;
  pollMs?: number;
  screenOptions?: ScreenOptions;
}

export interface SessionStatusOptions {
  includeSnapshot?: boolean;
  historyLimit?: number;
}

const CANCEL_CODES = new Set(["batch_cancelled", "plan_stale", "stale_frame", "stale_state", "context_changed", "session_stopped"]);

export function screenContextHash(snapshot: ScreenSnapshot): string {
  return createHash("sha256").update(JSON.stringify({
    packageName: snapshot.packageName,
    activity: snapshot.activity,
    width: snapshot.width,
    height: snapshot.height,
    orientation: snapshot.orientation,
    windows: snapshot.windows,
  })).digest("hex").slice(0, 16);
}

function errorInfo(err: unknown): { code: string; message: string } {
  if (err instanceof PhoneBridgeError) return { code: err.code, message: err.message };
  return { code: "internal", message: err instanceof Error ? err.message : String(err) };
}

function sameNode(a: ScreenNode, b: ScreenNode): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Diff the flat accessibility trees without requiring another phone request. */
export function diffScreenSnapshots(
  previous: ScreenSnapshot | null,
  current: ScreenSnapshot,
  fromFrame: number | null,
  toFrame: number,
): ScreenTreeDiff {
  if (!previous) {
    return {
      fromFrame,
      toFrame,
      changed: true,
      contextChanged: true,
      added: current.nodes,
      removed: [],
      updated: [],
    };
  }
  const before = new Map(previous.nodes.map((node) => [node.id, node]));
  const after = new Map(current.nodes.map((node) => [node.id, node]));
  const added: ScreenNode[] = [];
  const removed: ScreenNode[] = [];
  const updated: Array<{ before: ScreenNode; after: ScreenNode }> = [];
  for (const [id, node] of after) {
    const old = before.get(id);
    if (!old) added.push(node);
    else if (!sameNode(old, node)) updated.push({ before: old, after: node });
  }
  for (const [id, node] of before) if (!after.has(id)) removed.push(node);
  const contextChanged =
    previous.packageName !== current.packageName ||
    previous.activity !== current.activity ||
    previous.width !== current.width ||
    previous.height !== current.height ||
    previous.orientation !== current.orientation ||
    JSON.stringify(previous.windows) !== JSON.stringify(current.windows);
  return {
    fromFrame,
    toFrame,
    changed: contextChanged || added.length > 0 || removed.length > 0 || updated.length > 0,
    contextChanged,
    added,
    removed,
    updated,
  };
}

export function validateControlCommand(command: ControlCommand): void {
  if ((command.action === "tap" || command.action === "long_press" || command.action === "swipe") &&
      (command.x === undefined || command.y === undefined)) {
    throw new PhoneBridgeError("bad_request", `action=${command.action} requires x and y`);
  }
  if (command.action === "swipe" && (command.x2 === undefined || command.y2 === undefined)) {
    throw new PhoneBridgeError("bad_request", "action=swipe requires x2 and y2");
  }
  if (command.action === "key" && command.key === undefined) {
    throw new PhoneBridgeError("bad_request", "action=key requires key");
  }
  if (command.action === "set_text" && command.text === undefined) {
    throw new PhoneBridgeError("bad_request", "action=set_text requires text (an empty string is allowed)");
  }
}

function validateFrameGuard(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 60_000)) {
    throw new PhoneBridgeError("bad_request", name + " must be an integer between 1 and 60000");
  }
}

/** PC-side persistent perception and cancellable control orchestration. */
export class AgentSessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly executionLocks = new Map<string, Promise<void>>();
  private nextSessionId = 1;
  private nextBatchId = 1;

  constructor(private readonly transport: AgentTransport) {}

  async start(input: {
    device?: string;
    intervalMs?: number;
    includeImage?: boolean;
    maxEdge?: number;
    maxNodes?: number;
    adaptive?: boolean;
    minIntervalMs?: number;
    maxIntervalMs?: number;
  }): Promise<ReturnType<AgentSessionManager["status"]>> {
    const device = input.device;
    const requestedIntervalMs = input.intervalMs ?? 500;
    const minIntervalMs = input.minIntervalMs ?? Math.min(100, requestedIntervalMs);
    const maxIntervalMs = input.maxIntervalMs ?? Math.max(2_000, requestedIntervalMs);
    if (![requestedIntervalMs, minIntervalMs, maxIntervalMs].every((v) => Number.isInteger(v) && v >= 50 && v <= 30_000) ||
        minIntervalMs > maxIntervalMs) {
      throw new PhoneBridgeError("bad_request", "intervals must be integers between 50 and 30000 with minIntervalMs <= maxIntervalMs");
    }
    for (const session of this.sessions.values()) {
      if (session.running && session.device === device) this.stop(session.id);
    }
    const id = `screen-${Date.now().toString(36)}-${this.nextSessionId++}`;
    const session: Session = {
      id,
      device,
      running: true,
      revision: 1,
      intervalMs: Math.max(minIntervalMs, Math.min(maxIntervalMs, requestedIntervalMs)),
      requestedIntervalMs,
      minIntervalMs,
      maxIntervalMs,
      adaptive: input.adaptive ?? true,
      stableSamples: 0,
      consecutiveErrors: 0,
      waiters: new Set(),
      options: {
        includeImage: input.includeImage ?? false,
        maxEdge: input.maxEdge,
        maxNodes: input.maxNodes,
      },
      createdAtMs: Date.now(),
      latest: null,
      history: [],
      lastError: null,
    };
    this.sessions.set(id, session);
    await this.poll(session);
    if (!session.latest) {
      this.stop(id);
      const error = session.lastError;
      throw new PhoneBridgeError(error?.code ?? "screen_unavailable", error?.message ?? "could not capture the first frame");
    }
    this.schedule(session);
    this.pruneStoppedSessions();
    return this.status(id, { historyLimit: 0 });
  }

  status(id: string, options: SessionStatusOptions = {}) {
    const session = this.requireSession(id);
    const includeSnapshot = options.includeSnapshot ?? true;
    const historyLimit = options.historyLimit ?? 3;
    const frame = (value: Frame | null, withSnapshot: boolean) => value ? {
      frameId: value.frameId,
      stateId: value.stateId,
      contextHash: value.contextHash,
      revision: value.revision,
      capturedAtMs: value.capturedAtMs,
      receivedAtMs: value.receivedAtMs,
      ageMs: Math.max(0, Date.now() - value.capturedAtMs),
      snapshot: withSnapshot ? value.snapshot : null,
      diff: value.diff,
    } : null;
    return {
      sessionId: session.id,
      device: session.device,
      running: session.running,
      revision: session.revision,
      intervalMs: session.intervalMs,
      requestedIntervalMs: session.requestedIntervalMs,
      minIntervalMs: session.minIntervalMs,
      maxIntervalMs: session.maxIntervalMs,
      adaptive: session.adaptive,
      stableSamples: session.stableSamples,
      consecutiveErrors: session.consecutiveErrors,
      captureOptions: session.options,
      frameId: session.latest?.frameId ?? 0,
      stateId: session.latest?.stateId ?? 0,
      contextHash: session.latest?.contextHash ?? null,
      latestFrame: frame(session.latest, includeSnapshot),
      history: (historyLimit === 0 ? [] : session.history.slice(-historyLimit)).map((value) => ({
        frameId: value.frameId,
        stateId: value.stateId,
        capturedAtMs: value.capturedAtMs,
        diff: value.diff,
      })),
      lastError: session.lastError,
      createdAtMs: session.createdAtMs,
      stoppedAtMs: session.stoppedAtMs,
      cancelledAtMs: session.cancelledAtMs,
    };
  }

  cancel(id: string) {
    const session = this.requireSession(id);
    if (!session.running) throw new PhoneBridgeError("session_stopped", `screen session ${id} is stopped`);
    session.revision++;
    session.cancelledAtMs = Date.now();
    this.wakeWaiters(session);
    return this.status(id, { historyLimit: 0 });
  }

  stop(id: string) {
    const session = this.requireSession(id);
    if (session.timer) clearTimeout(session.timer);
    session.timer = undefined;
    if (session.running) session.revision++;
    session.running = false;
    session.stoppedAtMs = Date.now();
    this.wakeWaiters(session);
    return this.status(id, { historyLimit: 0 });
  }

  async executeFlow(input: AgentFlowExecutionInput) {
    const deviceKey = input.device ?? "default";
    return this.serialize(deviceKey, async () => {
      const session = input.sessionId ? this.requireSession(input.sessionId) : null;
      if (session && !session.running) throw new PhoneBridgeError("session_stopped", "screen session " + session.id + " is stopped");
      const revision = input.planRevision ?? session?.revision;
      if (session && revision !== session.revision) {
        throw new PhoneBridgeError("plan_stale", "plan revision " + revision + " does not match current revision " + session.revision);
      }
      if (session && input.basedOnState !== undefined) this.assertState(session, input.basedOnState);
      if (session && input.contextHash !== undefined) this.assertContext(session, input.contextHash);
      if (session && input.maxFrameAgeMs !== undefined) this.assertFreshness(session, input.maxFrameAgeMs);
      const result = await runAgentFlow(this.transport, input, {
        assertActive: () => {
          if (session) {
            this.assertRevision(session, revision!);
            if (input.contextHash !== undefined) this.assertContext(session, input.contextHash);
            if (input.maxFrameAgeMs !== undefined) this.assertFreshness(session, input.maxFrameAgeMs);
          }
        },
        onSnapshot: (snapshot) => {
          if (session) this.recordSnapshot(session, snapshot);
        },
        wait: (ms) => this.wait(ms, session, revision),
      });
      return {
        ...result,
        sessionId: input.sessionId,
        planRevision: revision,
        stateId: session?.latest?.stateId,
      };
    });
  }

  async executeBatch(input: ControlBatchInput) {
    if (input.actions.length < 1 || input.actions.length > 50) {
      throw new PhoneBridgeError("bad_request", "actions must contain between 1 and 50 items");
    }
    validateFrameGuard(input.maxFrameAgeMs, "maxFrameAgeMs");
    input.actions.forEach((action) => {
      validateControlCommand(action);
      validateFrameGuard(action.maxFrameAgeMs, "action.maxFrameAgeMs");
      if (action.settleMs !== undefined &&
          (!Number.isInteger(action.settleMs) || action.settleMs < 0 || action.settleMs > 10_000)) {
        throw new PhoneBridgeError("bad_request", "settleMs must be an integer between 0 and 10000");
      }
      if (action.waitFor) {
        validateFlowCondition(action.waitFor, "action.waitFor");
        const timeoutMs = action.waitFor.timeoutMs ?? 5_000;
        const pollMs = action.waitFor.pollMs ?? input.pollMs ?? 120;
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
          throw new PhoneBridgeError("bad_request", "waitFor.timeoutMs must be between 1 and 30000");
        }
        if (!Number.isInteger(pollMs) || pollMs < 25 || pollMs > 5_000) {
          throw new PhoneBridgeError("bad_request", "waitFor.pollMs must be between 25 and 5000");
        }
      }
    });
    const deviceKey = input.device ?? "default";
    return this.serialize(deviceKey, async () => {
      const batchId = `batch-${Date.now().toString(36)}-${this.nextBatchId++}`;
      const session = input.sessionId ? this.requireSession(input.sessionId) : null;
      if (session && !session.running) throw new PhoneBridgeError("session_stopped", `screen session ${session.id} is stopped`);
      const revision = input.planRevision ?? session?.revision;
      if (session && revision !== session.revision) {
        throw new PhoneBridgeError("plan_stale", `plan revision ${revision} does not match current revision ${session.revision}`);
      }
      if (session && input.basedOnFrame !== undefined) this.assertFrame(session, input.basedOnFrame);
      if (session && input.basedOnState !== undefined) this.assertState(session, input.basedOnState);
      if (session && input.contextHash !== undefined) this.assertContext(session, input.contextHash);
      if (session && input.maxFrameAgeMs !== undefined) this.assertFreshness(session, input.maxFrameAgeMs);

      const results: Array<Record<string, unknown>> = [];
      let stopReason: { code: string; message: string } | null = null;
      let executed = 0;
      for (let index = 0; index < input.actions.length; index++) {
        const action = input.actions[index];
        if (stopReason) {
          results.push({ index, action: action.action, status: "skipped", error: stopReason });
          continue;
        }
        let control: ControlResult | null = null;
        try {
          if (session) this.assertRevision(session, revision!);
          if (action.expiresAtMs !== undefined && action.expiresAtMs <= Date.now()) {
            throw new PhoneBridgeError("action_expired", `action ${index} expired at ${action.expiresAtMs}`);
          }
          if (session && action.basedOnFrame !== undefined) this.assertFrame(session, action.basedOnFrame);
          if (session && action.basedOnState !== undefined) this.assertState(session, action.basedOnState);
          if (session && action.contextHash !== undefined) this.assertContext(session, action.contextHash);
          if (session && action.maxFrameAgeMs !== undefined) this.assertFreshness(session, action.maxFrameAgeMs);
          if (session && input.maxFrameAgeMs !== undefined) this.assertFreshness(session, input.maxFrameAgeMs);
          const {
            basedOnFrame: _basedOnFrame,
            basedOnState: _basedOnState,
            contextHash: _contextHash,
            maxFrameAgeMs: _maxFrameAgeMs,
            expiresAtMs: _expiresAtMs,
            settleMs,
            waitFor,
            ...command
          } = action;
          control = await this.transport.control(input.device, command);
          executed++;
          const result: Record<string, unknown> = { index, status: "executed", ...control };
          if (settleMs !== undefined) {
            await this.wait(settleMs, session, revision);
            result.settleMs = settleMs;
            result.settledAtMs = Date.now();
          }
          if (waitFor) {
            const waitStartedAtMs = Date.now();
            const snapshot = await this.waitForCondition(input.device, session, revision, waitFor, input.pollMs);
            result.waitFor = {
              ok: true,
              durationMs: Date.now() - waitStartedAtMs,
              capturedAtMs: snapshot.capturedAtMs,
              frameId: session?.latest?.frameId,
              stateId: session?.latest?.stateId,
            };
          }
          if (input.returnScreen === "each") {
            try {
              const snapshot = await this.transport.screen(input.device, { ...input.screenOptions, includeImage: true });
              if (session) {
                this.assertRevision(session, revision!);
                this.recordSnapshot(session, snapshot);
              }
              result.screen = snapshot;
            } catch (err) {
              result.screenError = errorInfo(err);
            }
          }
          results.push(result);
        } catch (err) {
          const error = errorInfo(err);
          const precheck = CANCEL_CODES.has(error.code) || error.code === "action_expired";
          results.push({
            index,
            action: action.action,
            status: control ? "failed" : precheck ? "skipped" : "failed",
            ...(control ? { ...control, controlExecuted: true } : {}),
            error,
          });
          const expired = error.code === "action_expired";
          if (CANCEL_CODES.has(error.code) ||
              (expired && !input.continueOnExpired) ||
              (input.stopOnError && !(expired && input.continueOnExpired))) {
            stopReason = error;
          }
        }
      }

      let finalScreen: ScreenSnapshot | undefined;
      let finalScreenError: { code: string; message: string } | undefined;
      const wasCancelled = stopReason !== null && CANCEL_CODES.has(stopReason.code);
      if (input.returnScreen === "final" && executed > 0 && !wasCancelled) {
        try {
          finalScreen = await this.transport.screen(input.device, { ...input.screenOptions, includeImage: true });
          if (session) {
            this.assertRevision(session, revision!);
            this.recordSnapshot(session, finalScreen);
          }
        } catch (err) {
          finalScreenError = errorInfo(err);
        }
      }
      const failed = results.filter((r) => r.status === "failed").length;
      const skipped = results.filter((r) => r.status === "skipped").length;
      return {
        ok: failed === 0 && skipped === 0 && executed === input.actions.length,
        batchId,
        sessionId: input.sessionId,
        planRevision: revision,
        stateId: session?.latest?.stateId,
        contextHash: session?.latest?.contextHash,
        total: input.actions.length,
        executed,
        skipped,
        failed,
        cancelled: wasCancelled,
        stopReason,
        results,
        finalScreen,
        finalScreenError,
        completedAtMs: Date.now(),
      };
    });
  }

  private requireSession(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new PhoneBridgeError("session_not_found", `unknown screen session: ${id}`);
    return session;
  }

  private assertRevision(session: Session, revision: number): void {
    if (!session.running) throw new PhoneBridgeError("session_stopped", `screen session ${session.id} is stopped`);
    if (session.revision !== revision) {
      throw new PhoneBridgeError("batch_cancelled", `screen session ${session.id} changed from revision ${revision} to ${session.revision}`);
    }
  }

  private assertFrame(session: Session, frameId: number): void {
    if (!session.latest || session.latest.frameId !== frameId) {
      throw new PhoneBridgeError("stale_frame", `action is based on frame ${frameId}, current frame is ${session.latest?.frameId ?? 0}`);
    }
  }

  private assertState(session: Session, stateId: number): void {
    if (!session.latest || session.latest.stateId !== stateId) {
      throw new PhoneBridgeError("stale_state", "action is based on semantic state " + stateId + ", current state is " + (session.latest?.stateId ?? 0));
    }
  }

  private assertContext(session: Session, contextHash: string): void {
    if (!session.latest || session.latest.contextHash !== contextHash) {
      throw new PhoneBridgeError("context_changed", "action context " + contextHash + " does not match current context " + (session.latest?.contextHash ?? "none"));
    }
  }

  private assertFreshness(session: Session, maxFrameAgeMs: number): void {
    validateFrameGuard(maxFrameAgeMs, "maxFrameAgeMs");
    const capturedAtMs = session.latest?.capturedAtMs;
    if (capturedAtMs === undefined || Date.now() - capturedAtMs > maxFrameAgeMs) {
      throw new PhoneBridgeError("stale_frame", "latest frame age exceeds " + maxFrameAgeMs + "ms");
    }
  }

  private async waitForCondition(
    device: string | undefined,
    session: Session | null,
    revision: number | undefined,
    waitFor: AgentWaitCondition,
    defaultPollMs: number | undefined,
  ): Promise<ScreenSnapshot> {
    const timeoutMs = waitFor.timeoutMs ?? 5_000;
    const pollMs = waitFor.pollMs ?? defaultPollMs ?? 120;
    const deadline = Date.now() + timeoutMs;
    const condition: FlowCondition = waitFor;
    const requiredFrames = condition.stableFrames ?? (condition.stable ? 2 : 1);
    const targetOnly = condition.target !== undefined && condition.packageName === undefined &&
      condition.activity === undefined && condition.activitySuffix === undefined;
    const idleBudgetMs = targetOnly ? condition.idleTimeoutMs ?? 1_000 : 0;
    let lastProgressAtMs = Date.now();
    let previousObservedSignature: string | null = null;
    let previousEventCount: number | undefined;
    let previousSignature: string | null = null;
    let matchingFrames = 0;
    let lastObserved: ScreenSnapshot | null = null;
    let firstEventCount: number | undefined;
    let lastEvents: ScreenUiEvents | undefined;
    for (;;) {
      if (session) this.assertRevision(session, revision!);
      const snapshot = await this.transport.screen(device, { includeImage: false, maxNodes: 1000 });
      if (session) {
        this.assertRevision(session, revision!);
        this.recordSnapshot(session, snapshot);
      }
      lastObserved = snapshot;
      const observedSignature = semanticSignature(snapshot);
      const eventCount = snapshot.uiEvents?.count;
      if ((previousObservedSignature !== null && observedSignature !== previousObservedSignature) ||
          (previousEventCount !== undefined && eventCount !== undefined && eventCount > previousEventCount)) {
        lastProgressAtMs = Date.now();
      }
      previousObservedSignature = observedSignature;
      previousEventCount = eventCount;
      if (snapshot.uiEvents) {
        if (firstEventCount === undefined) firstEventCount = snapshot.uiEvents.count;
        lastEvents = snapshot.uiEvents;
      }
      if (conditionMatches(snapshot, condition)) {
        matchingFrames = observedSignature === previousSignature ? matchingFrames + 1 : 1;
        previousSignature = observedSignature;
        if (matchingFrames >= requiredFrames) return snapshot;
      } else {
        previousSignature = null;
        matchingFrames = 0;
      }
      const idleMs = Date.now() - lastProgressAtMs;
      const idleExpired = idleBudgetMs > 0 && idleMs >= idleBudgetMs;
      if (Date.now() >= deadline || idleExpired) {
        throw new PhoneBridgeError(
          "wait_timeout",
          (idleExpired
            ? "post-action condition made no UI progress for " + idleMs + "ms (idleTimeoutMs=" + idleBudgetMs + ")"
            : "post-action condition was not met within " + timeoutMs + "ms") +
            describeWaitMiss(lastObserved, condition) + describeUiEventActivity(firstEventCount, lastEvents),
        );
      }
      const nextDeadline = idleBudgetMs > 0
        ? Math.min(deadline, lastProgressAtMs + idleBudgetMs)
        : deadline;
      await this.wait(Math.max(0, Math.min(pollMs, nextDeadline - Date.now())), session, revision);
    }
  }

  private wait(ms: number, session: Session | null, revision: number | undefined): Promise<void> {
    if (session) this.assertRevision(session, revision!);
    if (ms <= 0) return Promise.resolve();
    if (!session) return new Promise((resolve) => setTimeout(resolve, ms));
    return new Promise((resolve, reject) => {
      let done = false;
      let timer: NodeJS.Timeout;
      const finish = (error?: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        session.waiters.delete(wake);
        if (error) reject(error);
        else resolve();
      };
      const wake = () => {
        try {
          this.assertRevision(session, revision!);
        } catch (err) {
          finish(err);
        }
      };
      session.waiters.add(wake);
      timer = setTimeout(() => {
        try {
          this.assertRevision(session, revision!);
          finish();
        } catch (err) {
          finish(err);
        }
      }, ms);
      timer.unref();
    });
  }

  private wakeWaiters(session: Session): void {
    for (const wake of [...session.waiters]) wake();
  }

  private schedule(session: Session): void {
    if (!session.running) return;
    session.timer = setTimeout(async () => {
      await this.poll(session);
      this.schedule(session);
    }, session.intervalMs);
    session.timer.unref();
  }

  private async poll(session: Session): Promise<void> {
    const deviceKey = session.device ?? "default";
    await this.serialize(deviceKey, async () => {
      if (!session.running) return;
      try {
        const snapshot = await this.transport.screen(session.device, session.options);
        if (!session.running) return;
        this.recordSnapshot(session, snapshot);
      } catch (err) {
        session.lastError = { ...errorInfo(err), atMs: Date.now() };
        session.consecutiveErrors++;
        if (session.adaptive) {
          session.stableSamples = 0;
          session.intervalMs = Math.min(session.maxIntervalMs, Math.max(1_000, session.intervalMs * 2));
        }
      }
    });
  }

  private recordSnapshot(session: Session, snapshot: ScreenSnapshot): void {
    const previous = session.latest;
    if (!session.running || (previous && snapshot.capturedAtMs < previous.capturedAtMs)) return;
    const frameId = (previous?.frameId ?? 0) + 1;
    const diff = diffScreenSnapshots(previous?.snapshot ?? null, snapshot, previous?.frameId ?? null, frameId);
    const stateId = previous ? previous.stateId + (diff.changed ? 1 : 0) : 1;
    const frame: Frame = {
      frameId,
      stateId,
      contextHash: screenContextHash(snapshot),
      revision: session.revision,
      capturedAtMs: snapshot.capturedAtMs,
      receivedAtMs: Date.now(),
      snapshot,
      diff,
    };
    session.latest = frame;
    session.consecutiveErrors = 0;
    if (previous && session.adaptive) {
      if (diff.changed) {
        session.stableSamples = 0;
        session.intervalMs = Math.max(session.minIntervalMs, Math.round(session.intervalMs / 2));
      } else {
        session.stableSamples++;
        if (session.stableSamples >= 2) {
          session.intervalMs = Math.min(session.maxIntervalMs, Math.round(session.intervalMs * 1.5));
        }
      }
    }
    session.history.push({ frameId, stateId, capturedAtMs: frame.capturedAtMs, diff: frame.diff });
    if (session.history.length > 20) session.history.shift();
    session.lastError = null;
  }

  private pruneStoppedSessions(): void {
    if (this.sessions.size <= 8) return;
    for (const session of this.sessions.values()) {
      if (!session.running) this.sessions.delete(session.id);
      if (this.sessions.size <= 8) break;
    }
  }

  private async serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.executionLocks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.executionLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.executionLocks.get(key) === tail) this.executionLocks.delete(key);
    }
  }
}
