import { FsNode, ServedRoot } from './Types';

/** One indexed entry (snapshot of FsNode kept in memory; no platform handles). */
export class IndexHit {
  vpath: string;
  name: string;
  node: FsNode;

  constructor(vpath: string, name: string, node: FsNode) {
    this.vpath = vpath;
    this.name = name;
    this.node = node;
  }
}

export class RootIndexStat {
  entries: number;
  truncated: boolean;
  updatedAtMs: number;

  constructor(entries: number, truncated: boolean, updatedAtMs: number) {
    this.entries = entries;
    this.truncated = truncated;
    this.updatedAtMs = updatedAtMs;
  }
}

export class IndexQueryResult {
  hits: IndexHit[];
  total: number;
  truncated: boolean;
  visited: number;

  constructor(hits: IndexHit[], total: number, truncated: boolean, visited: number) {
    this.hits = hits;
    this.total = total;
    this.truncated = truncated;
    this.visited = visited;
  }
}

export type IndexFilter = (name: string, node: FsNode) => boolean;

/**
 * Bounded per-root file index (protocol v0.3): built by one bounded traversal of every
 * ServedRoot, skipping the hidden trash folder. Searches/recent use it when ready.
 */
export class BuiltIndex {
  entries: IndexHit[];
  truncated: boolean;
  updatedAtMs: number;
  rootStats: Map<string, RootIndexStat>;

  constructor(entries: IndexHit[], truncated: boolean, updatedAtMs: number,
    rootStats: Map<string, RootIndexStat>) {
    this.entries = entries;
    this.truncated = truncated;
    this.updatedAtMs = updatedAtMs;
    this.rootStats = rootStats;
  }

  query(prefix: string, nameQueryLower: string | null, filter: IndexFilter,
    sort: string | null, limit: number): IndexQueryResult {
    const matched: IndexHit[] = [];
    const prefixSlash = prefix.length === 0 ? '' : prefix + '/';
    for (const e of this.entries) {
      if (prefixSlash.length > 0 && !e.vpath.startsWith(prefixSlash)) {
        continue;
      }
      if (nameQueryLower !== null && !e.name.toLowerCase().includes(nameQueryLower)) {
        continue;
      }
      if (!filter(e.name, e.node)) {
        continue;
      }
      matched.push(e);
    }
    if (sort === 'name') {
      matched.sort((a: IndexHit, b: IndexHit): number => {
        const la = a.name.toLowerCase();
        const lb = b.name.toLowerCase();
        return la < lb ? -1 : (la > lb ? 1 : 0);
      });
    } else if (sort === 'mtime') {
      matched.sort((a: IndexHit, b: IndexHit): number => {
        const ma = a.node.mtimeMs === null ? 0 : a.node.mtimeMs;
        const mb = b.node.mtimeMs === null ? 0 : b.node.mtimeMs;
        if (ma !== mb) {
          return mb - ma;
        }
        return a.vpath < b.vpath ? -1 : (a.vpath > b.vpath ? 1 : 0);
      });
    } else if (sort === 'size') {
      matched.sort((a: IndexHit, b: IndexHit): number => {
        const sa = a.node.isDir ? 0 : Math.max(a.node.size, 0);
        const sb = b.node.isDir ? 0 : Math.max(b.node.size, 0);
        if (sa !== sb) {
          return sb - sa;
        }
        return a.vpath < b.vpath ? -1 : (a.vpath > b.vpath ? 1 : 0);
      });
    }
    const total = matched.length;
    const n = Math.min(limit, total);
    const hits: IndexHit[] = [];
    for (let i = 0; i < n; i++) {
      hits.push(matched[i]);
    }
    return new IndexQueryResult(hits, total, this.truncated || total > hits.length, this.entries.length);
  }

  static build(roots: ServedRoot[], maxVisited: number, timeoutMs: number,
    trashDir: string): BuiltIndex {
    const deadline = Date.now() + timeoutMs;
    const entries: IndexHit[] = [];
    const stats: Map<string, RootIndexStat> = new Map<string, RootIndexStat>();
    let visited = 0;
    let allTruncated = false;

    for (const root of roots) {
      let rootCount = 0;
      let rootTruncated = false;
      const stackNodes: FsNode[] = [];
      const stackPaths: string[] = [];
      stackNodes.push(root.fs.rootNode());
      stackPaths.push('/' + root.alias);
      let stopRoot = false;
      while (stackNodes.length > 0 && !stopRoot) {
        if (Date.now() > deadline || visited >= maxVisited) {
          allTruncated = true;
          rootTruncated = true;
          break;
        }
        const curNode = stackNodes.pop() as FsNode;
        const curPath = stackPaths.pop() as string;
        let children: FsNode[] = [];
        try {
          children = root.fs.children(curNode);
        } catch (e) {
          continue;
        }
        for (const child of children) {
          if (child.name === trashDir) {
            continue;
          }
          if (Date.now() > deadline || visited >= maxVisited) {
            allTruncated = true;
            rootTruncated = true;
            stopRoot = true;
            break;
          }
          visited++;
          const vpath = curPath + '/' + child.name;
          const snap = new FsNode(child.locator, child.name, child.isDir,
            child.isDir ? 0 : Math.max(child.size, 0), child.mtimeMs, child.mime, child.uri);
          entries.push(new IndexHit(vpath, child.name, snap));
          rootCount++;
          if (child.isDir) {
            stackNodes.push(child);
            stackPaths.push(vpath);
          }
        }
      }
      stats.set(root.alias, new RootIndexStat(rootCount, rootTruncated, Date.now()));
    }
    return new BuiltIndex(entries, allTruncated, Date.now(), stats);
  }
}
