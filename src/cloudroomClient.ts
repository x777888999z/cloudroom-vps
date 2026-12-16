import * as crypto from "node:crypto";
import * as vscode from "vscode";

export interface SessionSummary {
  session_id: string;
  harness?: string;
  model?: string;
  provider?: string;
  state?: string;
  workspace?: string;
  title?: string;
  context_window?: number;
  context_limit?: number;
  max_context_tokens?: number;
  context_tokens?: number;
  input_tokens?: number;
  prompt_tokens?: number;
  total_tokens?: number;
  output_tokens?: number;
  parent_session?: string | null;
  [key: string]: unknown;
}

export const MODEL_CONTEXT_WINDOWS: Record<string, { maxTokens: number; label: string }> = {
  "qwen/qwen-2.5-coder-32b-instruct": { maxTokens: 131_072, label: "128k" },
  "qwen2.5-coder:32b": { maxTokens: 131_072, label: "128k" },
  "gemini-2.5-pro": { maxTokens: 1_048_576, label: "1m" },
  "claude-sonnet-4-5": { maxTokens: 200_000, label: "200k" },
  "claude-sonnet-5-5": { maxTokens: 200_000, label: "200k" },
};

export function resolveModelMaxContextTokens(model?: string): number {
  const m = (model ?? "").trim().toLowerCase();
  if (MODEL_CONTEXT_WINDOWS[m]) {
    return MODEL_CONTEXT_WINDOWS[m].maxTokens;
  }
  if (m.includes("qwen-2.5-coder") || m.includes("qwen2.5-coder")) {
    return 131_072;
  }
  if (m.includes("gemini-2.5")) {
    return 1_048_576;
  }
  if (m.includes("claude-sonnet")) {
    return 200_000;
  }
  return 200_000;
}

export interface ExtractedContextTelemetry {
  usedTokens?: number;
  maxTokens?: number;
  compactedTokens?: number;
  compactedSummaryChars?: number;
}

export interface CreateSessionOptions {
  requestId?: string;
  workspace?: string;
}

interface SessionsListResponse {
  sessions?: SessionSummary[];
}

interface CreateSessionResponse {
  session_id?: string;
  id?: string;
  session?: {
    session_id?: string;
  };
}

interface PromptResponse {
  request_id?: string;
}

function asObj(val: unknown): Record<string, unknown> | undefined {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function readPositiveInt(
  containers: Array<Record<string, unknown> | undefined>,
  keys: string[],
  allowZero = false
): number | undefined {
  for (const c of containers) {
    if (!c) {
      continue;
    }
    for (const k of keys) {
      const v = c[k];
      if (typeof v === "number" && Number.isFinite(v)) {
        const rounded = Math.round(v);
        if (rounded > 0 || (allowZero && rounded === 0)) {
          return rounded;
        }
      }
    }
  }
  return undefined;
}

export function extractContextTelemetry(rawData: unknown): ExtractedContextTelemetry {
  const outer = asObj(rawData);
  if (!outer) {
    return {};
  }

  const record = asObj(outer.record) ?? outer;
  const payload = asObj(record.payload) ?? asObj(record.data) ?? record;

  const contextContainers = [
    asObj(record.context),
    asObj(payload.context),
    asObj(outer.context),
  ];
  const usageContainers = [
    asObj(record.usage),
    asObj(payload.usage),
    asObj(outer.usage),
    asObj(record.token_usage),
    asObj(payload.token_usage),
    asObj(outer.token_usage),
    asObj(record.metrics),
    asObj(payload.metrics),
    asObj(outer.metrics),
    asObj(asObj(record.message)?.usage),
    asObj(asObj(payload.message)?.usage),
    ...contextContainers,
    record,
    payload,
    outer,
  ];

  let maxTokens = readPositiveInt(usageContainers, [
    "context_window",
    "context_limit",
    "max_context_tokens",
  ]);
  if (maxTokens === undefined) {
    const ctxMax = readPositiveInt(contextContainers, ["max_tokens", "limit", "window"]);
    if (ctxMax !== undefined && ctxMax >= 8_192) {
      maxTokens = ctxMax;
    } else {
      const topMax = readPositiveInt([record, payload, outer], ["max_tokens"]);
      if (topMax !== undefined && topMax >= 32_768) {
        maxTokens = topMax;
      }
    }
  }

  let usedTokens = readPositiveInt(usageContainers, ["context_tokens"], true);
  if (usedTokens === undefined) {
    const inputBase = readPositiveInt(usageContainers, ["input_tokens", "prompt_tokens"]);
    if (inputBase !== undefined) {
      const cacheRead =
        readPositiveInt(usageContainers, ["cache_read_input_tokens", "cached_tokens"]) ?? 0;
      const cacheCreate =
        readPositiveInt(usageContainers, ["cache_creation_input_tokens"]) ?? 0;
      const outTokens =
        readPositiveInt(usageContainers, ["output_tokens", "completion_tokens"]) ?? 0;
      usedTokens = inputBase + cacheRead + cacheCreate + outTokens;
    } else {
      const totalOnly = readPositiveInt(usageContainers, ["total_tokens"]);
      if (totalOnly !== undefined) {
        usedTokens = totalOnly;
      }
    }
  }

  const compactedTokens = readPositiveInt(usageContainers, [
    "compacted_tokens",
    "after_tokens",
    "post_compact_tokens",
    "summary_tokens",
  ]);

  let compactedSummaryChars: number | undefined;
  for (const src of [record, payload, outer]) {
    if (typeof src.summary === "string" && src.summary.length > 0) {
      compactedSummaryChars = src.summary.length;
      break;
    }
  }

  return {
    usedTokens,
    maxTokens,
    compactedTokens,
    compactedSummaryChars,
  };
}

function extractPromptCandidate(rawData: unknown): {
  prompt?: string;
  isIdleWithoutPrompt?: boolean;
} {
  const outer = asObj(rawData);
  if (!outer) {
    return {};
  }
  const record = asObj(outer.record) ?? outer;
  const payload = asObj(record.payload) ?? asObj(record.data) ?? record;

  const rawKind =
    (typeof record.type === "string" && record.type) ||
    (typeof record.kind === "string" && record.kind) ||
    (typeof record.event === "string" && record.event) ||
    (typeof payload.type === "string" && payload.type) ||
    "";
  const kind = rawKind.toLowerCase();
  const role = (
    (typeof record.role === "string" && record.role) ||
    (typeof payload.role === "string" && payload.role) ||
    ""
  ).toLowerCase();

  const isUserPrompt =
    kind === "prompt" ||
    kind === "user_prompt" ||
    kind === "prompt_submitted" ||
    kind === "prompt_received" ||
    kind === "user_message" ||
    kind === "user" ||
    kind === "steer" ||
    (kind === "message" && role === "user") ||
    kind === "turn_started";

  if (isUserPrompt) {
    for (const src of [record, payload]) {
      for (const key of ["text", "prompt", "content", "user_text"]) {
        const val = src[key];
        if (typeof val === "string" && val.trim()) {
          return { prompt: val.trim() };
        }
        if (Array.isArray(val)) {
          for (const part of val) {
            const p = asObj(part);
            if (p && typeof p.text === "string" && p.text.trim()) {
              return { prompt: p.text.trim() };
            }
          }
        }
      }
    }
  }

  if (kind === "idle" || kind === "sleeping" || kind === "session_sleeping") {
    return { isIdleWithoutPrompt: true };
  }

  return {};
}

export class CloudroomClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly output: vscode.OutputChannel
  ) {}

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  private async requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers = this.authHeaders(
      body !== undefined ? { "Content-Type": "application/json" } : undefined
    );

    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    this.log(`${method} ${path} -> HTTP ${res.status}`);

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(
        `Cloudroom API ${method} ${path} failed (HTTP ${res.status})${
          rawText ? `: ${rawText.slice(0, 400)}` : ""
        }`
      );
    }

    if (!rawText.trim()) {
      return {} as T;
    }

    try {
      return JSON.parse(rawText) as T;
    } catch {
      throw new Error(
        `Cloudroom API ${method} ${path} returned invalid JSON: ${rawText.slice(0, 200)}`
      );
    }
  }

  public async listSessions(): Promise<SessionSummary[]> {
    const data = await this.requestJson<SessionsListResponse | SessionSummary[]>(
      "GET",
      "/v1/sessions"
    );
    const list = Array.isArray(data) ? data : data.sessions ?? [];
    return list.filter((s) => !s.parent_session && s.state !== "closed");
  }

  public async createSession(
    harness: string,
    model: string,
    provider?: string,
    options?: CreateSessionOptions
  ): Promise<string> {
    const payload: Record<string, unknown> = {
      request_id: options?.requestId || crypto.randomUUID(),
      harness,
      model,
      ...(provider ? { provider } : {}),
      ...(options?.workspace ? { workspace: options.workspace } : {}),
      command_guard_enabled: false,
    };
    const data = await this.requestJson<CreateSessionResponse>("POST", "/v1/sessions", payload);
    const sessionId = data.session_id ?? data.session?.session_id ?? data.id;
    if (!sessionId) {
      throw new Error("Cloudroom Core POST /v1/sessions did not return a session_id.");
    }
    return sessionId;
  }

  public async sleepSession(sessionId: string): Promise<void> {
    await this.requestJson<unknown>(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/sleep`,
      { request_id: crypto.randomUUID() }
    );
  }

  public async compactSession(sessionId: string): Promise<Record<string, unknown>> {
    const res = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/compact`,
      { request_id: crypto.randomUUID() }
    );
    return res ?? {};
  }

  public async sendPrompt(
    sessionId: string,
    text: string,
    activeTurnRequestId?: string,
    requestId: string = crypto.randomUUID()
  ): Promise<string> {
    const encodedId = encodeURIComponent(sessionId);
    if (activeTurnRequestId) {
      const resp = await this.requestJson<PromptResponse>(
        "POST",
        `/v1/sessions/${encodedId}/steer`,
        {
          request_id: requestId,
          target_request_id: activeTurnRequestId,
          text,
        }
      );
      return resp.request_id ?? requestId;
    }

    const resp = await this.requestJson<PromptResponse>(
      "POST",
      `/v1/sessions/${encodedId}/prompts`,
      {
        request_id: requestId,
        text,
      }
    );
    return resp.request_id ?? requestId;
  }

  public async interrupt(sessionId: string, targetRequestId: string): Promise<void> {
    await this.requestJson<unknown>(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/interrupt`,
      {
        request_id: crypto.randomUUID(),
        target_request_id: targetRequestId,
      }
    );
  }

  public async peekFirstPrompt(
    sessionId: string,
    timeoutMs = 1500
  ): Promise<string | undefined> {
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), timeoutMs);
    let found: string | undefined;

    try {
      await this.stream(
        sessionId,
        0,
        (seq, _eventName, data) => {
          const candidate = extractPromptCandidate(data);
          if (candidate.prompt) {
            found = candidate.prompt;
            abortController.abort();
            return;
          }
          if (candidate.isIdleWithoutPrompt && seq <= 2) {
            abortController.abort();
          }
        },
        abortController.signal
      );
    } catch {
      // Expected on immediate abort or timeout.
    } finally {
      clearTimeout(timer);
    }

    return found;
  }

  public async stream(
    sessionId: string,
    afterSeq: number,
    onEvent: (seq: number, eventName: string, data: any) => void,
    signal: AbortSignal
  ): Promise<void> {
    const path = `/v1/sessions/${encodeURIComponent(sessionId)}/stream?after=${afterSeq}`;
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: this.authHeaders({
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      }),
      signal,
    });

    this.log(`GET ${path} -> HTTP ${res.status}`);

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `SSE stream failed (HTTP ${res.status})${errBody ? `: ${errBody.slice(0, 300)}` : ""}`
      );
    }

    if (!res.body) {
      throw new Error("SSE stream response did not contain a readable body.");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");

    let buffer = "";
    let currentId = "";
    let currentEvent = "message";
    let dataLines: string[] = [];
    let latestSeq = afterSeq;

    const dispatchFrame = () => {
      if (dataLines.length === 0 && !currentId && currentEvent === "message") {
        return;
      }

      const rawData = dataLines.join("\n");
      const frameId = currentId;
      const frameEvent = currentEvent || "message";

      currentId = "";
      currentEvent = "message";
      dataLines = [];

      if (!rawData && (frameEvent === "ping" || frameEvent === "heartbeat")) {
        return;
      }

      let parsedData: unknown = rawData;
      if (rawData.trim()) {
        try {
          parsedData = JSON.parse(rawData);
        } catch {
          this.log(
            `Unrecognized non-JSON SSE frame (id=${frameId || "?"}, event=${frameEvent}): ${rawData.slice(
              0,
              300
            )}`
          );
        }
      }

      let seq = latestSeq;
      const parsedIdNum = frameId ? Number.parseInt(frameId, 10) : Number.NaN;
      if (!Number.isNaN(parsedIdNum)) {
        seq = parsedIdNum;
      } else if (
        parsedData &&
        typeof parsedData === "object" &&
        typeof (parsedData as Record<string, unknown>).seq === "number"
      ) {
        seq = (parsedData as { seq: number }).seq;
      }
      if (seq > latestSeq) {
        latestSeq = seq;
      }

      onEvent(seq, frameEvent, parsedData);
    };

    const processLine = (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line === "") {
        dispatchFrame();
        return;
      }
      if (line.startsWith(":")) {
        return;
      }

      const colonIdx = line.indexOf(":");
      const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
      let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : "";
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }

      switch (field) {
        case "id":
          currentId = value;
          break;
        case "event":
          currentEvent = value;
          break;
        case "data":
          dataLines.push(value);
          break;
        case "retry":
          break;
        default:
          this.log(`Unrecognized SSE field "${field}": ${line.slice(0, 200)}`);
          break;
      }
    };

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (signal.aborted) {
            break;
          }
          processLine(line);
        }
      }

      if (!signal.aborted && buffer.length > 0) {
        processLine(buffer);
        dispatchFrame();
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore reader cancel errors on abort.
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore reader release errors on abort.
      }
    }
  }

  private log(msg: string): void {
    this.output.appendLine(`[Core ${new Date().toISOString()}] ${msg}`);
  }
}
