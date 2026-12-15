/**
 * 协议层失败：HTTP 状态码 + 稳定错误码 + 可选附加响应头（docs/protocol.md §5）。
 */
export class ProtocolError extends Error {
  status: number;
  code: string;
  extraHeaders: Map<string, string>;

  constructor(status: number, code: string, message: string, extraHeaders?: Map<string, string>) {
    super(message);
    this.name = 'ProtocolError';
    this.status = status;
    this.code = code;
    this.extraHeaders = extraHeaders ?? new Map<string, string>();
  }
}
