/** 当前界面快照 DTO（协议 §6.16 screen 扩展；与 Android/mock 的 /v1/screen JSON 对齐） */
export interface ScreenNodeJson {
  id: number;
  parent: number | null;
  depth: number;
  text?: string;
  desc?: string;
  hint?: string;
  viewId?: string;
  cls?: string;
  pkg?: string;
  bounds: number[];
  clickable?: boolean;
  longClickable?: boolean;
  editable?: boolean;
  checkable?: boolean;
  checked?: boolean;
  selected?: boolean;
  enabled?: boolean;
  focused?: boolean;
  scrollable?: boolean;
  visible?: boolean;
}

export interface ScreenWindowJson {
  id: number;
  type: string;
  packageName?: string;
  title?: string;
  bounds?: number[];
  focused?: boolean;
  active?: boolean;
}

export interface ScreenShotJson {
  mime: string;
  width: number;
  height: number;
  bytes: number;
  data?: string;
}

export interface ScreenAccessibilityJson {
  enabled: boolean;
  windowsIncluded: boolean;
}

export interface ScreenSnapshotJson {
  capturedAtMs: number;
  platform: string;
  width: number;
  height: number;
  orientation: string;
  density?: number;
  packageName?: string;
  activity?: string;
  title?: string;
  windows: ScreenWindowJson[];
  nodes: ScreenNodeJson[];
  nodeCount: number;
  nodesTruncated: boolean;
  accessibility: ScreenAccessibilityJson;
  screenshot: ScreenShotJson | null;
  errors?: string[];
}

/** 由 service 层（鸿蒙无障碍扩展服务）实现，供 ProtocolRouter 异步路由 /v1/screen 调用 */
export interface ScreenHandler {
  available(): boolean;
  snapshot(includeImage: boolean, maxEdge: number, maxNodes: number): Promise<ScreenSnapshotJson>;
}
