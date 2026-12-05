import { TransportError } from "./jsonRpc";
import { HttpStatusError } from "./failure";

export class HttpClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetcher: typeof globalThis.fetch = globalThis.fetch.bind(globalThis),
  ) {}

  async get<T>(path: string, params?: Record<string, string | number | undefined>): Promise<T> {
    const base = this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`;
    const url = new URL(path.replace(/^\//, ""), new URL(base, globalThis.location?.origin ?? "http://localhost"));
    Object.entries(params ?? {}).forEach(([key, value]) => {
      if (value !== undefined) url.searchParams.set(key, String(value));
    });
    try {
      const response = await this.fetcher(url, { headers: { Accept: "application/json" } });
      if (!response.ok) {
        const failure = await response.json().catch(() => null) as { ok?: unknown; error?: { message?: unknown } } | null;
        // Only the query service's own JSON answer is a statement about the
        // record; a bare gateway status says nothing about it.
        const answered = failure?.ok === false && typeof failure.error?.message === "string";
        const message = answered ? String(failure.error?.message)
          : response.status >= 500 ? `The explorer data service is temporarily unavailable (HTTP ${response.status}).`
            : `The explorer data service refused this request (HTTP ${response.status}).`;
        throw new HttpStatusError(message, response.status, answered);
      }
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof TransportError) throw error;
      if (error instanceof SyntaxError) throw new TransportError("The explorer data service returned an unreadable answer.", error);
      throw new TransportError("The explorer data service is unreachable. Check your connection; the page retries automatically.", error);
    }
  }
}
