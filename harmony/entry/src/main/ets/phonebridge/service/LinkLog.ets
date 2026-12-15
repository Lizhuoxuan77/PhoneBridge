/** 进程内日志环形缓冲：界面每秒轮询显示，日志变更不触发状态发布。 */
export class LinkLog {
  private lines: string[] = [];
  private maxLines: number;

  constructor(maxLines: number = 300) {
    this.maxLines = maxLines;
  }

  log(message: string): void {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    this.lines.push(hh + ':' + mm + ':' + ss + ' ' + message);
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines);
    }
  }

  text(): string {
    return this.lines.join('\n');
  }

  clear(): void {
    this.lines = [];
  }
}
