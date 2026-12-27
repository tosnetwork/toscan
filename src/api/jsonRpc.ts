import { boundedText, ResponseLimitError } from "../../services/query/src/response";
interface RpcSuccess<T> {
  jsonrpc: "2.0";
  id: number;
  result: T;
}

export interface RpcErrorInfo {
  schema_version: 1; reason: string; retryable: boolean;
}

interface RpcFailure {
  jsonrpc: "2.0";
  id: number;
  error: { code: number; message: string; data?: unknown };
  error_info?: RpcErrorInfo;
}

interface RestFailure {
  jsonrpc?: "2.0";
  id?: number | null;
  ok?: false;
  error: string;
  code: number;
  error_info?: RpcErrorInfo;
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
    readonly errorInfo?: RpcErrorInfo,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export class TransportError extends Error {
  // `httpStatus` is set when an HTTP answer arrived that was not a node answer.
  constructor(message: string, readonly cause?: unknown, readonly httpStatus?: number) {
    super(message);
    this.name = "TransportError";
  }
}

export interface RpcCallOptions { maxResponseBytes?: number }


export interface JsonRpcClientOptions {
  endpoint: string;
  transport?: "json-rpc" | "rest";
  timeout?: number;
  fetch?: typeof globalThis.fetch;
}

export class JsonRpcClient {
  private requestId = 0;
  private readonly fetcher: typeof globalThis.fetch;

  constructor(private readonly options: JsonRpcClientOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, options: RpcCallOptions = {}): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeout ?? 12_000);

    try {
      const rest = this.options.transport === "rest";
      const response = await this.fetcher(rest
        ? `${this.options.endpoint.replace(/\/$/, "")}/${encodeURIComponent(method)}`
        : this.options.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rest ? params : { jsonrpc: "2.0", id: ++this.requestId, method, params }),
        signal: controller.signal,
      });
      const text = await boundedText(response, options.maxResponseBytes ?? 16 * 1024 * 1024);
      let payload: RpcSuccess<T> | RpcFailure | RestFailure;
      try {
        payload = JSON.parse(text) as RpcSuccess<T> | RpcFailure | RestFailure;
      } catch (error) {
        // A gateway's own error page in front of an unavailable node is not
        // an answer from the node.
        if (response.status >= 500) throw new TransportError(`The TOS node is temporarily unavailable (HTTP ${response.status}).`, error, response.status);
        throw new TransportError(`The TOS node returned an unreadable answer (HTTP ${response.status}).`, error, response.status);
      }
      if (!payload || typeof payload !== "object") throw new TransportError("TOS RPC returned an invalid envelope");
      if ("error" in payload) {
        if (typeof payload.error === "string") {
          throw new RpcError(payload.error, "code" in payload ? payload.code : -32603, undefined, payload.error_info);
        }
        throw new RpcError(payload.error.message, payload.error.code, payload.error.data, payload.error_info);
      }
      if (!response.ok) {
        throw new TransportError(`The TOS node is temporarily unavailable (HTTP ${response.status}).`, undefined, response.status);
      }
      if (!("result" in payload)) throw new TransportError("TOS RPC returned an invalid envelope");
      return payload.result;
    } catch (error) {
      if (error instanceof RpcError || error instanceof TransportError) throw error;
      if (error instanceof ResponseLimitError) throw new TransportError(error.message, error);
      const message = error instanceof DOMException && error.name === "AbortError"
        ? `TOS RPC timed out after ${this.options.timeout ?? 12_000}ms`
        : "TOS RPC is unavailable";
      throw new TransportError(message, error);
    } finally {
      clearTimeout(timeout);
    }
  }
}
