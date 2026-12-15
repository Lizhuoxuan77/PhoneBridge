import { LinkStatus, cloneStatus } from './LinkStatus';

export type StatusListener = (status: LinkStatus) => void;

/** 链路状态的唯一事实来源：服务侧 publish，界面/通知侧订阅。 */
export class StatusStore {
  private current: LinkStatus = new LinkStatus();
  private listeners: StatusListener[] = [];

  snapshot(): LinkStatus {
    return this.current;
  }

  publish(status: LinkStatus): void {
    const next = cloneStatus(status, this.current.revision + 1);
    this.current = next;
    const copy = this.listeners.slice();
    for (const l of copy) {
      l(next);
    }
  }

  addListener(listener: StatusListener): void {
    if (!this.listeners.includes(listener)) {
      this.listeners.push(listener);
    }
  }

  removeListener(listener: StatusListener): void {
    const idx = this.listeners.indexOf(listener);
    if (idx >= 0) {
      this.listeners.splice(idx, 1);
    }
  }
}
