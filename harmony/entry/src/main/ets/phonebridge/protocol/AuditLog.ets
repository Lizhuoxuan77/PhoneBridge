/** One recorded phone-side security event (never stores tokens). */
export interface AuditEntry {
  atMs: number;
  action: string;
  clientId: string;
  clientName: string;
  path: string;
  targetPath: string;
  ok: boolean;
  detail: string;
}

interface AuditQueryJson {
  entries: AuditEntryJson[];
  total: number;
}

interface AuditEntryJson {
  atMs: number;
  action: string;
  clientId: string;
  clientName: string;
  ok: boolean;
  path?: string;
  targetPath?: string;
  detail?: string;
}

/**
 * Bounded in-memory audit trail (protocol v0.3): pairing approvals/denials/revocations and
 * every write path outcome. Newest-first `queryJson(limit, since, actionPrefix)` feeds
 * `GET /v1/audit`; `snapshot()` feeds the app UI.
 */
export class AuditLog {
  private max: number;
  private clockFn: () => number;
  private entries: AuditEntry[] = [];

  constructor(max: number = 500, clockFn?: () => number) {
    this.max = max;
    this.clockFn = clockFn === undefined ? (): number => Date.now() : clockFn;
  }

  log(action: string, clientId: string, clientName: string, path: string = '',
    targetPath: string = '', ok: boolean = true, detail: string = ''): void {
    const entry: AuditEntry = {
      atMs: this.clockFn(),
      action: action,
      clientId: clientId,
      clientName: clientName,
      path: path,
      targetPath: targetPath,
      ok: ok,
      detail: detail
    };
    this.entries.push(entry);
    while (this.entries.length > this.max) {
      this.entries.shift();
    }
  }

  snapshot(): AuditEntry[] {
    return this.entries.slice();
  }

  queryJson(limit: number, since: number, actionPrefix: string): string {
    const filtered: AuditEntry[] = [];
    const newestFirst = this.entries.slice().reverse();
    for (const e of newestFirst) {
      if (since >= 0 && e.atMs < since) {
        continue;
      }
      if (actionPrefix.length > 0 && !e.action.startsWith(actionPrefix)) {
        continue;
      }
      filtered.push(e);
    }
    const outEntries: AuditEntryJson[] = [];
    const n = Math.min(limit, filtered.length);
    for (let i = 0; i < n; i++) {
      const e = filtered[i];
      const item: AuditEntryJson = {
        atMs: e.atMs,
        action: e.action,
        clientId: e.clientId,
        clientName: e.clientName,
        ok: e.ok
      };
      if (e.path.length > 0) {
        item.path = e.path;
      }
      if (e.targetPath.length > 0) {
        item.targetPath = e.targetPath;
      }
      if (e.detail.length > 0) {
        item.detail = e.detail;
      }
      outEntries.push(item);
    }
    const out: AuditQueryJson = { entries: outEntries, total: filtered.length };
    return JSON.stringify(out);
  }
}
