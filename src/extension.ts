import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  CloudroomClient,
  extractContextTelemetry,
  resolveModelMaxContextTokens,
  SessionSummary,
} from "./cloudroomClient";
import {
  normalizeBareSessionId,
  ResolvedSessionMeta,
  SessionScope,
  stripIdeContextHeader,
  ThreadTitleManager,
} from "./guiTitles";
import { VpsTunnel } from "./vpsTunnel";
import {
  DiffTracker,
  ExecutionModeState,
  GateMode,
  PENDING_SNAPSHOTS_STATE_KEY,
  PendingSnapshot,
  WorkspaceMcpServer,
} from "./workspaceMcp";

export interface EnginePreset {
  id: string;
  label: string;
  harness: string;
  model: string;
  provider?: string;
}

export const DEFAULT_PRESET_ID = "hermes-qwen-coder";
export const DEFAULT_SSH_PLACEHOLDER = "your_ssh_user@100.x.y.z";

export const ENGINE_PRESETS: Record<string, EnginePreset> = {
  "hermes-qwen-coder": {
    id: "hermes-qwen-coder",
    label: "Hermes • Qwen 2.5 Coder 32B (OpenRouter)",
    harness: "hermes",
    model: "qwen/qwen-2.5-coder-32b-instruct",
  },
  "hermes-ollama-local": {
    id: "hermes-ollama-local",
    label: "Hermes • Qwen 2.5 Coder (Local Ollama)",
    harness: "hermes",
    model: "qwen2.5-coder:32b",
  },
  "antigravity-vps": {
    id: "antigravity-vps",
    label: "Antigravity • VPS Harness",
    harness: "antigravity",
    model: "gemini-2.5-pro",
  },
  "claude-sub-sonnet": {
    id: "claude-sub-sonnet",
    label: "Claude Code • Sonnet (Sub)",
    harness: "claude-code",
    model: "claude-sonnet-4-5",
  },
  "hermes-claude-api": {
    id: "hermes-claude-api",
    label: "Hermes • Claude Sonnet (API)",
    harness: "hermes",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
  },
};

function resolveConfiguredSshTarget(cfg: vscode.WorkspaceConfiguration): string {
  const explicitTarget = cfg.get<string>("sshTarget", "").trim();
  if (explicitTarget) {
    return explicitTarget;
  }
  const host = cfg.get<string>("host", "100.x.y.z").trim() || "100.x.y.z";
  if (host.includes("@")) {
    return host;
  }
  const sshUser = cfg.get<string>("sshUser", "your_ssh_user").trim();
  return sshUser ? `${sshUser}@${host}` : host;
}

function resolveConfiguredRemotePort(cfg: vscode.WorkspaceConfiguration): number {
  const port = cfg.get<number>("port", 9840);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 9840;
}

const LAST_ACTIVE_SESSION_KEY = "cloudroom.lastActiveSessionId.v1";

type WebviewInboundMessage =
  | { type: "ready" }
  | { type: "toggleConnect"; sshTarget: string }
  | { type: "newSession"; presetId: string }
  | { type: "selectSession"; sessionId: string }
  | { type: "renameSession" }
  | { type: "setScope"; scope: SessionScope }
  | { type: "compactSession" }
  | { type: "refreshSessions" }
  | { type: "sleepSession" }
  | { type: "selectPreset"; presetId: string }
  | { type: "setMode"; mode: "chat" | "agent" }
  | { type: "toggleCode" }
  | { type: "setGate"; gate: GateMode }
  | { type: "snapshotDecision"; decision: "yes" | "no" }
  | { type: "snapshotPreview" }
  | { type: "snapshotRetrySync" }
  | { type: "sendPrompt"; text: string }
  | { type: "interrupt" };

interface WebviewPendingSnapshotView {
  id: string;
  sessionId: string;
  kind: "edit" | "write" | "terminal";
  target: string;
  hasDiff: boolean;
  syncState: "awaiting_user" | "syncing" | "pending_sync";
  decision?: "yes" | "no";
  syncError?: string;
}

export interface ContextStatsPayload {
  type: "contextStats";
  sessionId: string;
  usedTokens: number;
  maxTokens: number;
  remainingTokens: number;
  usedPct: number;
  leftPct: number;
  turnsLeft: number;
}

interface SessionContextTrackerState {
  sessionId: string;
  model: string;
  maxTokens: number;
  maxTokensOverridden: boolean;
  summaryReportedTokens?: number;
  reportedUsedTokens?: number;
  charsSinceLastCompact: number;
  charsSinceLastUsageReport: number;
  hasAnyTurn: boolean;
  userTurnCount: number;
  turnTokenSamples: number[];
  turnStartTokens?: number;
  countedPromptIds: Set<string>;
}

type WebviewOutboundMessage =
  | {
      type: "state";
      connected: boolean;
      connecting: boolean;
      sshTarget: string;
      presets: EnginePreset[];
      selectedPreset: string;
      scope: SessionScope;
      sessions: Array<{ id: string; label: string; state: string; isVscode: boolean }>;
      activeSessionId: string;
      busy: boolean;
      mode: "chat" | "agent";
      codeActive: boolean;
      gate: GateMode;
      pendingSnapshot: WebviewPendingSnapshotView | null;
    }
  | ContextStatsPayload
  | { type: "clearLog" }
  | { type: "userMessage"; text: string }
  | { type: "agentDelta"; text: string }
  | { type: "agentMessage"; text: string }
  | { type: "finalizeAgent" }
  | { type: "toolBadge"; name: string }
  | { type: "errorBanner"; message: string }
  | { type: "attachSnippet"; text: string };

const VSC_REMOTE_NOTICE =
  "Workspace files live on the user's IDE across 127.0.0.1:19840 via vsc — NEVER check ~/... on this VPS or write into /code.";

function formatSessionLabel(s: SessionSummary, meta?: ResolvedSessionMeta): string {
  const title = meta?.title || `${s.harness || "unknown"} • ${s.model || "default"}`;
  const state = s.state || "idle";
  const shortId = normalizeBareSessionId(s.session_id).slice(0, 8);
  return `${title} (${state}) —${shortId}`;
}

function toSnapshotView(snap: PendingSnapshot | undefined): WebviewPendingSnapshotView | null {
  if (!snap) {
    return null;
  }
  const isFile = snap.kind === "edit" || snap.kind === "write";
  const target = isFile ? snap.relPath ?? "file" : snap.command ?? "command";
  return {
    id: snap.id,
    sessionId: snap.sessionId,
    kind: snap.kind,
    target,
    hasDiff: isFile && Boolean(snap.relPath),
    syncState: snap.syncState ?? "awaiting_user",
    decision: snap.decision,
    syncError: snap.syncError,
  };
}

function buildIdeCodeContextHeader(
  codeActive: boolean,
  sessionId: string
): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder && codeActive) {
    return undefined;
  }

  const rootFs = folder ? path.resolve(folder.uri.fsPath) : "";
  const toRel = (uri: vscode.Uri): string => {
    if (rootFs) {
      const rel = path.relative(rootFs, path.resolve(uri.fsPath));
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        return rel.split(path.sep).join("/");
      }
    }
    return path.basename(uri.fsPath);
  };

  // Collect open editor tab filenames
  const tabPaths: string[] = [];
  const seenTabs = new Set<string>();
  const tabGroups = vscode.window.tabGroups?.all ?? [];
  for (const group of tabGroups) {
    for (const tab of group.tabs) {
      const input = tab.input as { uri?: vscode.Uri } | undefined;
      if (input && input.uri && input.uri.scheme === "file") {
        const rel = toRel(input.uri);
        if (!seenTabs.has(rel)) {
          seenTabs.add(rel);
          tabPaths.push(rel);
        }
      }
    }
  }

  if (tabPaths.length === 0) {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === "file") {
        const rel = toRel(doc.uri);
        if (!seenTabs.has(rel)) {
          seenTabs.add(rel);
          tabPaths.push(rel);
        }
      }
    }
  }

  const activeEditor = vscode.window.activeTextEditor;
  const activeCursorDesc =
    activeEditor && activeEditor.document.uri.scheme === "file"
      ? `${toRel(activeEditor.document.uri)}:${activeEditor.selection.active.line + 1}`
      : "none";

  // Count workspace errors and warnings
  let errorCount = 0;
  let warningCount = 0;
  if (rootFs) {
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      if (uri.scheme !== "file") {
        continue;
      }
      const rel = path.relative(rootFs, path.resolve(uri.fsPath));
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        continue;
      }
      for (const d of diags) {
        if (d.severity === vscode.DiagnosticSeverity.Error) {
          errorCount += 1;
        } else if (d.severity === vscode.DiagnosticSeverity.Warning) {
          warningCount += 1;
        }
      }
    }
  }

  const openTabsText = tabPaths.length > 0 ? tabPaths.slice(0, 20).join(", ") : "none";
  const folderDesc = folder ? `${folder.name} (${rootFs})` : "none (no folder open)";
  const sessionExportLine = `- \`export VSC_SESSION_ID="${sessionId}"\``;

  const cliLines = codeActive
    ? [
        "ACTIVE IDE CODE PRODUCTION MODE (Agent + ⚡ CODE):",
        VSC_REMOTE_NOTICE,
        "Use your native `terminal` tool immediately to run `vsc` commands against the live VS Code workspace (always export VSC_SESSION_ID so `vsc` tags this thread):",
        sessionExportLine,
        "- `vsc list [glob]`",
        '- `vsc read "rel/path" [start_line] [end_line]`',
        "- `vsc edit \"rel/path\" << 'EOF'`",
        "  <<<<<<< SEARCH",
        "  exact existing lines",
        "  =======",
        "  replacement lines",
        "  >>>>>>> REPLACE",
        "  EOF",
        "- `vsc write \"rel/path\" << 'EOF'`",
        "  full file text",
        "  EOF",
        '- `vsc diag` and `vsc run "command"`',
      ]
    : [
        "ACTIVE IDE AGENT MODE (CODE button OFF — file edits locked):",
        VSC_REMOTE_NOTICE,
        "Use your native `terminal` tool immediately to inspect or run commands via `vsc` (`vsc edit` and `vsc write` return 403 until the user clicks CODE in VS Code):",
        sessionExportLine,
        "- `vsc list [glob]`",
        '- `vsc read "rel/path" [start_line] [end_line]`',
        '- `vsc diag` and `vsc run "command"`',
      ];

  return [
    "<ide_code_context>",
    ...cliLines,
    `Workspace Folder: ${folderDesc}`,
    `Open Editor Tabs: ${openTabsText}`,
    `Active Editor: ${activeCursorDesc}`,
    `Diagnostics: ${errorCount} error(s), ${warningCount} warning(s)`,
    "</ide_code_context>",
  ].join("\n");
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function pickString(
  sources: Array<Record<string, unknown> | undefined>,
  keys: string[]
): string | undefined {
  for (const src of sources) {
    if (!src) {
      continue;
    }
    for (const key of keys) {
      const val = src[key];
      if (typeof val === "string" && val.length > 0) {
        return val;
      }
    }
  }
  return undefined;
}

function extractContentText(val: unknown): string {
  if (typeof val === "string") {
    return val;
  }
  if (Array.isArray(val)) {
    const parts: string[] = [];
    for (const item of val) {
      const obj = asRecord(item);
      if (!obj) {
        if (typeof item === "string") {
          parts.push(item);
        }
        continue;
      }
      const itemType = typeof obj.type === "string" ? obj.type.toLowerCase() : "";
      if (
        itemType === "tool_use" ||
        itemType === "tool_call" ||
        itemType === "tool_result" ||
        itemType === "thinking"
      ) {
        continue;
      }
      if (typeof obj.text === "string") {
        parts.push(obj.text);
      } else if (typeof obj.content === "string") {
        parts.push(obj.content);
      }
    }
    return parts.join("");
  }
  const obj = asRecord(val);
  if (obj) {
    if (typeof obj.text === "string") {
      return obj.text;
    }
    if (obj.content !== undefined) {
      return extractContentText(obj.content);
    }
  }
  return "";
}

function extractMessageText(
  record: Record<string, unknown> | undefined,
  payload: Record<string, unknown> | undefined
): string {
  for (const src of [record, payload]) {
    if (!src) {
      continue;
    }
    for (const key of ["text", "prompt", "content", "message", "output", "final_text"]) {
      if (src[key] !== undefined) {
        const extracted = extractContentText(src[key]);
        if (extracted) {
          return extracted;
        }
      }
    }
  }
  return "";
}

function extractDeltaText(
  record: Record<string, unknown> | undefined,
  payload: Record<string, unknown> | undefined
): string {
  for (const src of [record, payload]) {
    if (!src) {
      continue;
    }
    if (typeof src.delta === "string") {
      return src.delta;
    }
    const deltaObj = asRecord(src.delta);
    if (deltaObj && typeof deltaObj.text === "string") {
      return deltaObj.text;
    }
    if (typeof src.text_delta === "string") {
      return src.text_delta;
    }
    if (typeof src.chunk === "string") {
      return src.chunk;
    }
    if (typeof src.text === "string") {
      return src.text;
    }
  }
  return "";
}

function extractEmbeddedToolCalls(
  record: Record<string, unknown> | undefined,
  payload: Record<string, unknown> | undefined
): Array<{ id?: string; name: string }> {
  const found: Array<{ id?: string; name: string }> = [];
  for (const src of [record, payload]) {
    if (!src) {
      continue;
    }
    const content = src.content ?? asRecord(src.message)?.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        const p = asRecord(part);
        if (!p) {
          continue;
        }
        const t = typeof p.type === "string" ? p.type.toLowerCase() : "";
        if (t === "tool_use" || t === "tool_call" || t === "function_call") {
          const name =
            (typeof p.name === "string" && p.name) ||
            (typeof p.tool_name === "string" && p.tool_name) ||
            (typeof asRecord(p.function)?.name === "string" &&
              (asRecord(p.function)?.name as string)) ||
            "tool";
          const id =
            (typeof p.id === "string" && p.id) ||
            (typeof p.tool_call_id === "string" && p.tool_call_id) ||
            (typeof p.call_id === "string" && p.call_id) ||
            undefined;
          found.push({ id, name });
        }
      }
    }
  }
  return found;
}

class CloudroomSidebarController implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = "cloudroom.sidebar";

  private view: vscode.WebviewView | undefined;
  private webviewReady = false;
  private pendingAttachments: string[] = [];

  private client: CloudroomClient | undefined;
  private connecting = false;
  private sshTarget: string;
  private selectedPreset: string;
  private scope: SessionScope = "all";
  private sessions: SessionSummary[] = [];
  private sessionMetaMap = new Map<string, ResolvedSessionMeta>();
  private activeSessionId = "";
  private activeTurnRequestId: string | undefined;
  private busy = false;

  private mode: "chat" | "agent" = "chat";
  private codeActive = false;
  private gate: GateMode = "ask";

  private readonly contextStates = new Map<string, SessionContextTrackerState>();
  private contextPushTimer: NodeJS.Timeout | undefined;

  private streamAbort: AbortController | undefined;
  private lastSeenSeq = -1;
  private streamedAgentBuffer = "";
  private lastCompletedAgentText = "";
  private lastUserTextInTurn = "";
  private readonly renderedUserRequestIds = new Set<string>();
  private readonly optimisticUserQueue: string[] = [];
  private readonly renderedToolCallIds = new Set<string>();

  private readonly statusBar: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly tunnel: VpsTunnel,
    private readonly mcpServer: WorkspaceMcpServer,
    private readonly titleManager: ThreadTitleManager,
    private readonly workspaceState: vscode.Memento,
    private readonly output: vscode.OutputChannel
  ) {
    const cfg = vscode.workspace.getConfiguration("cloudroom");
    this.sshTarget = resolveConfiguredSshTarget(cfg);
    const configuredPreset = cfg.get<string>("defaultPreset", DEFAULT_PRESET_ID);
    this.selectedPreset = ENGINE_PRESETS[configuredPreset] ? configuredPreset : DEFAULT_PRESET_ID;
    const configuredMode = cfg.get<string>("defaultMode", "chat");
    this.mode = configuredMode === "agent" ? "agent" : "chat";

    // Restore last active session ID (or any thread holding a persisted pending snapshot) so reload restores the Yes/No bar immediately
    const storedSnapshots =
      this.workspaceState.get<Record<string, PendingSnapshot>>(
        PENDING_SNAPSHOTS_STATE_KEY
      ) ?? {};
    const lastId = this.workspaceState.get<string>(LAST_ACTIVE_SESSION_KEY) ?? "";
    if (lastId && storedSnapshots[lastId]) {
      this.activeSessionId = lastId;
    } else {
      const firstSnapSession = Object.keys(storedSnapshots)[0];
      this.activeSessionId = firstSnapSession ?? lastId;
    }

    this.mcpServer.setDeferredWakeCallback(async (sessionId, followUpMessage) => {
      await this.wakeSessionWithDeferredSnapshot(sessionId, followUpMessage);
    });

    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.updateStatusBar();
    this.statusBar.show();

    this.disposables.push(
      this.statusBar,
      this.mcpServer.onDidChangeSnapshots(() => {
        this.pushState();
      }),
      this.tunnel.onUnexpectedDisconnect((reason) => {
        this.handleUnexpectedTunnelDrop(reason);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        const folders = vscode.workspace.workspaceFolders;
        if ((!folders || folders.length === 0) && this.codeActive) {
          this.codeActive = false;
          this.pushState();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          (e.affectsConfiguration("cloudroom.sshTarget") ||
            e.affectsConfiguration("cloudroom.host") ||
            e.affectsConfiguration("cloudroom.sshUser")) &&
          !this.tunnel.isConnected
        ) {
          const updated = resolveConfiguredSshTarget(
            vscode.workspace.getConfiguration("cloudroom")
          );
          if (updated) {
            this.sshTarget = updated;
            this.pushState();
          }
        }
        if (e.affectsConfiguration("cloudroom.defaultPreset")) {
          const preset = vscode.workspace
            .getConfiguration("cloudroom")
            .get<string>("defaultPreset", DEFAULT_PRESET_ID);
          if (ENGINE_PRESETS[preset]) {
            this.selectedPreset = preset;
            this.pushState();
          }
        }
      })
    );

    void vscode.commands.executeCommand("setContext", "cloudroomBusy", false);
  }

  public get currentTarget(): string {
    return this.sshTarget;
  }

  public getExecutionMode(): ExecutionModeState {
    return {
      mode: this.mode,
      codeActive: this.codeActive,
      gate: this.gate,
      activeSessionId: this.activeSessionId,
    };
  }

  private setActiveSessionId(sessionId: string): void {
    this.activeSessionId = sessionId;
    if (sessionId) {
      void this.workspaceState.update(LAST_ACTIVE_SESSION_KEY, sessionId);
    }
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.webviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
    };
    webviewView.webview.html = this.buildWebviewHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(
      (msg: WebviewInboundMessage) => {
        void this.onWebviewMessage(msg);
      },
      undefined,
      this.disposables
    );

    webviewView.onDidDispose(
      () => {
        if (this.view === webviewView) {
          this.view = undefined;
          this.webviewReady = false;
        }
      },
      undefined,
      this.disposables
    );
  }

  private async onWebviewMessage(msg: WebviewInboundMessage): Promise<void> {
    switch (msg.type) {
      case "ready": {
        this.webviewReady = true;
        this.pushState();
        this.pushContextStatsImmediate();
        if (this.client && this.activeSessionId) {
          await this.attachSessionStream(this.activeSessionId);
        }
        while (this.pendingAttachments.length > 0) {
          const text = this.pendingAttachments.shift();
          if (text) {
            this.postToWebview({ type: "attachSnippet", text });
          }
        }
        break;
      }
      case "toggleConnect": {
        if (this.tunnel.isConnected || this.connecting) {
          await this.disconnectVps();
        } else {
          await this.loginVps(msg.sshTarget);
        }
        break;
      }
      case "selectPreset": {
        if (ENGINE_PRESETS[msg.presetId]) {
          this.selectedPreset = msg.presetId;
          this.pushState();
          if (!this.activeSessionId) {
            this.pushContextStatsImmediate();
          }
        }
        break;
      }
      case "newSession": {
        if (ENGINE_PRESETS[msg.presetId]) {
          this.selectedPreset = msg.presetId;
        }
        await this.startNewSession();
        break;
      }
      case "selectSession": {
        if (msg.sessionId && msg.sessionId !== this.activeSessionId) {
          await this.switchSession(msg.sessionId);
        }
        break;
      }
      case "renameSession": {
        await this.renameActiveSession();
        break;
      }
      case "setScope": {
        await this.changeSessionScope(msg.scope);
        break;
      }
      case "compactSession": {
        await this.compactActiveSession();
        break;
      }
      case "refreshSessions": {
        await this.refreshSessionList(false);
        break;
      }
      case "sleepSession": {
        await this.sleepActiveSession();
        break;
      }
      case "setMode": {
        this.setMode(msg.mode);
        break;
      }
      case "toggleCode": {
        await this.toggleCodeLatch();
        break;
      }
      case "setGate": {
        if (msg.gate === "ask" || msg.gate === "auto") {
          this.gate = msg.gate;
          this.log(`Approval gate switched to ${this.gate.toUpperCase()}.`);
          this.pushState();
        }
        break;
      }
      case "snapshotDecision": {
        if (this.activeSessionId) {
          await this.mcpServer.respondToSnapshot(this.activeSessionId, msg.decision);
        }
        break;
      }
      case "snapshotPreview": {
        if (this.activeSessionId) {
          await this.mcpServer.openSnapshotPreviewDiff(this.activeSessionId);
        }
        break;
      }
      case "snapshotRetrySync": {
        if (this.activeSessionId) {
          await this.mcpServer.retrySnapshotSync(this.activeSessionId);
        }
        break;
      }
      case "sendPrompt": {
        await this.submitUserPrompt(msg.text);
        break;
      }
      case "interrupt": {
        await this.interruptActiveTurn();
        break;
      }
    }
  }

  private setMode(nextMode: "chat" | "agent"): void {
    if (nextMode === "chat") {
      this.mode = "chat";
      this.codeActive = false;
    } else {
      this.mode = "agent";
    }
    this.log(`Mode switched to ${this.mode.toUpperCase()} (codeActive=${this.codeActive}).`);
    this.pushState();
  }

  private async toggleCodeLatch(): Promise<void> {
    if (this.mode !== "agent") {
      this.codeActive = false;
      this.pushState();
      return;
    }

    if (this.codeActive) {
      this.codeActive = false;
      this.log("Unlatched Active IDE Code mode OFF.");
      this.pushState();
      return;
    }

    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      this.codeActive = false;
      this.pushState();
      const action = await vscode.window.showWarningMessage(
        "Cloudroom: Open a local workspace folder before enabling Active IDE Code mode.",
        "Open Folder"
      );
      if (action === "Open Folder") {
        await vscode.commands.executeCommand("vscode.openFolder");
      }
      return;
    }

    this.codeActive = true;
    this.log(`Latched Active IDE Code mode ON for folder "${folders[0].name}".`);
    this.pushState();
  }

  private resolveEffectiveModel(preset: EnginePreset): string {
    const custom = vscode.workspace
      .getConfiguration("cloudroom")
      .get<string>("customModel", "")
      .trim();
    return custom || preset.model;
  }

  private async syncResolvedTitles(): Promise<void> {
    const client = this.client;
    if (!client) {
      this.sessionMetaMap.clear();
      return;
    }
    for (const s of this.sessions) {
      this.ingestSessionSummaryTelemetry(s);
    }
    this.sessionMetaMap = await this.titleManager.resolveSessions(this.sessions, (id) =>
      client.peekFirstPrompt(id)
    );
  }

  private ensureContextState(sessionId: string, modelHint?: string): SessionContextTrackerState {
    let st = this.contextStates.get(sessionId);
    if (!st) {
      const sessionObj = this.sessions.find((s) => s.session_id === sessionId);
      const preset = ENGINE_PRESETS[this.selectedPreset] ?? ENGINE_PRESETS[DEFAULT_PRESET_ID];
      const model =
        modelHint || sessionObj?.model || this.resolveEffectiveModel(preset);
      st = {
        sessionId,
        model,
        maxTokens: resolveModelMaxContextTokens(model),
        maxTokensOverridden: false,
        charsSinceLastCompact: 0,
        charsSinceLastUsageReport: 0,
        hasAnyTurn: false,
        userTurnCount: 0,
        turnTokenSamples: [],
        countedPromptIds: new Set<string>(),
      };
      this.contextStates.set(sessionId, st);
    } else if (modelHint && modelHint !== st.model) {
      st.model = modelHint;
      if (!st.maxTokensOverridden) {
        st.maxTokens = resolveModelMaxContextTokens(modelHint);
      }
    }
    return st;
  }

  private ingestSessionSummaryTelemetry(s: SessionSummary): void {
    const st = this.ensureContextState(s.session_id, s.model);
    const tel = extractContextTelemetry(s);
    if (tel.maxTokens !== undefined) {
      st.maxTokens = tel.maxTokens;
      st.maxTokensOverridden = true;
    }
    if (tel.usedTokens !== undefined) {
      st.summaryReportedTokens = tel.usedTokens;
      st.reportedUsedTokens = tel.usedTokens;
      st.charsSinceLastUsageReport = 0;
      if (tel.usedTokens > 0) {
        st.hasAnyTurn = true;
      }
    }
  }

  private resetStreamContextTelemetry(sessionId: string): void {
    const sessionObj = this.sessions.find((s) => s.session_id === sessionId);
    const st = this.ensureContextState(sessionId, sessionObj?.model);
    st.reportedUsedTokens = st.summaryReportedTokens;
    st.charsSinceLastCompact = 0;
    st.charsSinceLastUsageReport = 0;
    st.hasAnyTurn = Boolean(st.summaryReportedTokens && st.summaryReportedTokens > 0);
    st.userTurnCount = 0;
    st.turnTokenSamples = [];
    st.turnStartTokens = undefined;
    st.countedPromptIds.clear();
  }

  private computeRawUsedTokens(st: SessionContextTrackerState): number {
    if (st.reportedUsedTokens !== undefined) {
      return st.reportedUsedTokens + Math.ceil(st.charsSinceLastUsageReport / 3.8);
    }
    if (!st.hasAnyTurn && st.charsSinceLastCompact === 0) {
      return 0;
    }
    return 24_000 + Math.ceil(st.charsSinceLastCompact / 3.8);
  }

  private recordContextUserPrompt(
    sessionId: string,
    reqId: string | undefined,
    wireText: string
  ): void {
    if (!sessionId || !wireText) {
      return;
    }
    const st = this.ensureContextState(sessionId);
    if (reqId && st.countedPromptIds.has(reqId)) {
      return;
    }
    if (reqId) {
      st.countedPromptIds.add(reqId);
    }

    const currentUsed = this.computeRawUsedTokens(st);
    if (st.turnStartTokens !== undefined) {
      this.finalizeTurnTokenSample(st, currentUsed);
    }
    st.turnStartTokens = currentUsed;
    st.hasAnyTurn = true;
    st.userTurnCount += 1;
    st.charsSinceLastCompact += wireText.length;
    st.charsSinceLastUsageReport += wireText.length;
  }

  private recordContextStreamChars(sessionId: string, charCount: number): void {
    if (!sessionId || charCount <= 0) {
      return;
    }
    const st = this.ensureContextState(sessionId);
    st.hasAnyTurn = true;
    st.charsSinceLastCompact += charCount;
    st.charsSinceLastUsageReport += charCount;
  }

  private finalizeTurnTokenSample(
    st: SessionContextTrackerState,
    endUsed = this.computeRawUsedTokens(st)
  ): void {
    if (st.turnStartTokens === undefined && !st.hasAnyTurn) {
      return;
    }
    const baseStart =
      st.turnStartTokens !== undefined && st.turnStartTokens > 0
        ? st.turnStartTokens
        : Math.min(endUsed, 24_000);
    const delta = Math.max(250, endUsed - baseStart);
    st.turnTokenSamples.push(delta);
    if (st.turnTokenSamples.length > 10) {
      st.turnTokenSamples.shift();
    }
    st.turnStartTokens = undefined;
  }

  private applyContextCompaction(sessionId: string, rawPayload?: unknown): void {
    const st = this.ensureContextState(sessionId);
    const tel = rawPayload ? extractContextTelemetry(rawPayload) : {};

    if (tel.maxTokens !== undefined) {
      st.maxTokens = tel.maxTokens;
      st.maxTokensOverridden = true;
    }

    if (tel.compactedTokens !== undefined) {
      st.reportedUsedTokens = tel.compactedTokens;
      st.summaryReportedTokens = tel.compactedTokens;
      st.charsSinceLastCompact = 0;
      st.charsSinceLastUsageReport = 0;
      st.hasAnyTurn = tel.compactedTokens > 0;
    } else if (tel.usedTokens !== undefined) {
      st.reportedUsedTokens = tel.usedTokens;
      st.summaryReportedTokens = tel.usedTokens;
      st.charsSinceLastCompact = 0;
      st.charsSinceLastUsageReport = 0;
      st.hasAnyTurn = tel.usedTokens > 0;
    } else {
      const summaryChars =
        tel.compactedSummaryChars ?? Math.min(st.charsSinceLastCompact, 4_000);
      st.reportedUsedTokens = undefined;
      st.summaryReportedTokens = undefined;
      st.charsSinceLastCompact = summaryChars;
      st.charsSinceLastUsageReport = 0;
    }
    st.turnStartTokens = undefined;
    if (sessionId === this.activeSessionId) {
      this.pushContextStatsImmediate();
    }
  }

  public computeContextStats(sessionId: string): ContextStatsPayload {
    if (!sessionId) {
      const preset = ENGINE_PRESETS[this.selectedPreset] ?? ENGINE_PRESETS[DEFAULT_PRESET_ID];
      const maxTokens = resolveModelMaxContextTokens(this.resolveEffectiveModel(preset));
      return {
        type: "contextStats",
        sessionId: "",
        usedTokens: 0,
        maxTokens,
        remainingTokens: maxTokens,
        usedPct: 0,
        leftPct: 100,
        turnsLeft: Math.max(0, Math.round(maxTokens / 3_500)),
      };
    }

    const st = this.ensureContextState(sessionId);
    const maxTokens = Math.max(1, st.maxTokens);
    const usedTokens = Math.max(0, Math.round(this.computeRawUsedTokens(st)));
    const remainingTokens = Math.max(0, maxTokens - usedTokens);
    const usedPct = Math.min(100, Math.round((usedTokens / maxTokens) * 100));
    const leftPct = Math.max(0, 100 - usedPct);

    let observedAvg = 3_500;
    if (st.turnTokenSamples.length > 0) {
      const sum = st.turnTokenSamples.reduce((acc, v) => acc + v, 0);
      observedAvg = sum / st.turnTokenSamples.length;
    } else if (st.userTurnCount > 0) {
      const marginal = Math.max(0, usedTokens - (usedTokens >= 24_000 ? 24_000 : 0));
      observedAvg = Math.max(250, marginal / st.userTurnCount);
    }

    const weight = Math.min(1, st.userTurnCount / 3);
    const avgTokensPerTurn = Math.max(
      250,
      observedAvg * weight + 3_500 * (1 - weight)
    );
    const turnsLeft = Math.max(0, Math.round(remainingTokens / avgTokensPerTurn));

    return {
      type: "contextStats",
      sessionId,
      usedTokens,
      maxTokens,
      remainingTokens,
      usedPct,
      leftPct,
      turnsLeft,
    };
  }

  private pushContextStatsImmediate(): void {
    if (this.contextPushTimer) {
      clearTimeout(this.contextPushTimer);
      this.contextPushTimer = undefined;
    }
    this.postToWebview(this.computeContextStats(this.activeSessionId));
  }

  private scheduleContextStatsPush(sessionId: string): void {
    if (sessionId !== this.activeSessionId) {
      return;
    }
    if (this.contextPushTimer) {
      return;
    }
    this.contextPushTimer = setTimeout(() => {
      this.contextPushTimer = undefined;
      this.postToWebview(this.computeContextStats(this.activeSessionId));
    }, 100);
  }

  private visibleSessionsForScope(): SessionSummary[] {
    if (this.scope === "all") {
      return this.sessions;
    }
    return this.sessions.filter((s) => this.sessionMetaMap.get(s.session_id)?.isVscode);
  }

  private async changeSessionScope(nextScope: SessionScope): Promise<void> {
    if (nextScope !== "all" && nextScope !== "vscode") {
      return;
    }
    this.scope = nextScope;
    const visible = this.visibleSessionsForScope();
    if (visible.length > 0 && !visible.some((s) => s.session_id === this.activeSessionId)) {
      await this.switchSession(visible[0].session_id);
      return;
    }
    this.pushState();
  }

  private async connectTunnelAndClient(target: string): Promise<CloudroomClient> {
    const mcpPort = await this.mcpServer.start();
    const remoteCorePort = resolveConfiguredRemotePort(
      vscode.workspace.getConfiguration("cloudroom")
    );
    const conn = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Cloudroom: Signing in to ${target}…`,
        cancellable: false,
      },
      async () => this.tunnel.connect(target, mcpPort, remoteCorePort)
    );
    const client = new CloudroomClient(conn.baseUrl, conn.token, this.output);
    this.client = client;
    this.updateStatusBar();
    return client;
  }

  public async loginVps(overrideTarget?: string): Promise<void> {
    if (this.connecting) {
      return;
    }

    const chosenTarget =
      (overrideTarget ?? this.sshTarget).trim() || DEFAULT_SSH_PLACEHOLDER;
    this.sshTarget = chosenTarget;
    this.connecting = true;
    this.pushState();

    try {
      await this.connectTunnelAndClient(chosenTarget);
      this.connecting = false;
      this.pushState();

      await this.initializeSessionOnConnect();
    } catch (err) {
      this.connecting = false;
      this.client = undefined;
      this.updateStatusBar();
      this.pushState();
      const message = err instanceof Error ? err.message : String(err);
      this.log(`Login failed: ${message}`);
      this.postToWebview({ type: "errorBanner", message });
      void vscode.window.showErrorMessage(`Cloudroom VPS login failed: ${message}`);
    }
  }

  private async wakeSessionWithDeferredSnapshot(
    targetSessionId: string,
    followUpMessage: string
  ): Promise<void> {
    // 1. Recover VPS SSH tunnel & CloudroomClient if disconnected after sleep
    if (!this.tunnel.isConnected || !this.client) {
      this.connecting = true;
      this.pushState();
      try {
        await this.connectTunnelAndClient(this.sshTarget);
        this.connecting = false;
        this.pushState();
        void this.refreshSessionList(false);
      } catch (err) {
        this.connecting = false;
        this.client = undefined;
        this.updateStatusBar();
        this.pushState();
        throw err;
      }
    }

    const activeClient = this.client;
    if (!activeClient) {
      throw new Error("Cloudroom client unavailable.");
    }

    // 2. Re-attach SSE stream if currently viewing targetSessionId and stream is not open
    if (!this.activeSessionId) {
      this.setActiveSessionId(targetSessionId);
    }
    const isViewingTarget = this.activeSessionId === targetSessionId;
    if (isViewingTarget && !this.streamAbort) {
      await this.attachSessionStream(targetSessionId);
    }

    // 3. Wake sleeping/idle thread memory with the Yes/No outcome
    const requestId = crypto.randomUUID();
    const steerTarget =
      isViewingTarget && this.busy ? this.activeTurnRequestId : undefined;

    if (isViewingTarget) {
      this.renderedUserRequestIds.add(requestId);
    }

    let confirmedId: string;
    try {
      confirmedId = await activeClient.sendPrompt(
        targetSessionId,
        followUpMessage,
        steerTarget,
        requestId
      );
    } catch (err) {
      if (isViewingTarget) {
        this.renderedUserRequestIds.delete(requestId);
      }
      throw err;
    }

    if (isViewingTarget) {
      this.finalizeAgentStreamBlock();
      this.renderedUserRequestIds.add(confirmedId);
      this.optimisticUserQueue.push(followUpMessage);
      this.lastUserTextInTurn = followUpMessage;
      this.postToWebview({ type: "userMessage", text: followUpMessage });
      this.setBusy(true, steerTarget ?? confirmedId);
      this.updateLocalSessionState(targetSessionId, "running");
    }
  }

  private async initializeSessionOnConnect(): Promise<void> {
    if (!this.client) {
      return;
    }

    const existing = await this.client.listSessions();
    this.sessions = existing;

    if (existing.length > 0) {
      await this.syncResolvedTitles();
      const visible = this.visibleSessionsForScope();
      const preserved =
        this.activeSessionId &&
        visible.some((s) => s.session_id === this.activeSessionId)
          ? this.activeSessionId
          : (visible[0] ?? existing[0]).session_id;
      this.setActiveSessionId(preserved);
      this.pushState();
      await this.attachSessionStream(preserved);
      return;
    }

    const preset = ENGINE_PRESETS[this.selectedPreset] ?? ENGINE_PRESETS[DEFAULT_PRESET_ID];
    const model = this.resolveEffectiveModel(preset);
    const { defaultTitle, index } = this.titleManager.computeNextVscodeThreadDefaults([]);
    const requestId = this.titleManager.buildReadableVscodeRequestId(defaultTitle, index, []);

    this.log(
      `Zero active sessions on VPS; creating initial session "${defaultTitle}" (${preset.harness} • ${model}, request_id=${requestId})...`
    );

    const createdId = await this.createVscodeSessionWithFallback(
      preset,
      model,
      requestId
    );
    await this.titleManager.recordCreatedVscodeThread(createdId, requestId, defaultTitle);

    this.sessions = await this.client.listSessions();
    if (!this.sessions.some((s) => s.session_id === createdId)) {
      this.sessions.unshift({
        session_id: createdId,
        harness: preset.harness,
        model,
        provider: preset.provider,
        workspace: "vscode-ide",
        state: "idle",
      });
    }
    await this.syncResolvedTitles();
    this.setActiveSessionId(createdId);
    this.pushState();
    await this.attachSessionStream(createdId);
  }

  private async createVscodeSessionWithFallback(
    preset: EnginePreset,
    model: string,
    requestId: string
  ): Promise<string> {
    if (!this.client) {
      throw new Error("Not connected to Cloudroom Core.");
    }
    try {
      return await this.client.createSession(preset.harness, model, preset.provider, {
        requestId,
        workspace: "vscode-ide",
      });
    } catch (err) {
      const suffix = crypto.randomBytes(2).toString("hex");
      const retryId = `${requestId}-${suffix}`;
      this.log(
        `Retrying session creation with collision-safe request_id=${retryId} (${
          err instanceof Error ? err.message : String(err)
        })`
      );
      return await this.client.createSession(preset.harness, model, preset.provider, {
        requestId: retryId,
        workspace: "vscode-ide",
      });
    }
  }

  public async disconnectVps(): Promise<void> {
    this.abortActiveStream();
    this.connecting = false;
    this.client = undefined;
    this.sessions = [];
    this.sessionMetaMap.clear();
    this.setBusy(false, undefined);
    await this.tunnel.disconnect();
    this.updateStatusBar();
    this.pushState();
  }

  private handleUnexpectedTunnelDrop(reason: string): void {
    this.abortActiveStream();
    this.connecting = false;
    this.client = undefined;
    this.setBusy(false, undefined);
    this.updateStatusBar();
    this.pushState();
    this.postToWebview({ type: "errorBanner", message: reason });
    void vscode.window.showWarningMessage(reason);
  }

  private async startNewSession(): Promise<void> {
    if (!this.client) {
      this.postToWebview({
        type: "errorBanner",
        message: "Sign in to VPS first before starting a new session.",
      });
      return;
    }

    const { defaultTitle, index } = this.titleManager.computeNextVscodeThreadDefaults(
      this.sessions
    );
    const enteredTitle = await vscode.window.showInputBox({
      title: "New Cloudroom Working Thread",
      prompt: "Enter a name for the new VS Code thread",
      value: defaultTitle,
      placeHolder: defaultTitle,
      ignoreFocusOut: true,
    });

    if (enteredTitle === undefined) {
      return;
    }

    const chosenTitle = enteredTitle.trim() || defaultTitle;
    const requestId = this.titleManager.buildReadableVscodeRequestId(
      chosenTitle,
      index,
      this.sessions
    );

    const preset = ENGINE_PRESETS[this.selectedPreset] ?? ENGINE_PRESETS[DEFAULT_PRESET_ID];
    const model = this.resolveEffectiveModel(preset);

    try {
      this.log(
        `Creating VS Code thread "${chosenTitle}" (request_id=${requestId}, ${preset.harness} • ${model})...`
      );
      const newSessionId = await this.createVscodeSessionWithFallback(
        preset,
        model,
        requestId
      );
      await this.titleManager.recordCreatedVscodeThread(
        newSessionId,
        requestId,
        chosenTitle
      );

      this.sessions = await this.client.listSessions();
      if (!this.sessions.some((s) => s.session_id === newSessionId)) {
        this.sessions.unshift({
          session_id: newSessionId,
          harness: preset.harness,
          model,
          provider: preset.provider,
          workspace: "vscode-ide",
          state: "idle",
        });
      }
      await this.syncResolvedTitles();
      await this.switchSession(newSessionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`createSession error: ${msg}`);
      this.postToWebview({ type: "errorBanner", message: msg });
    }
  }

  private async renameActiveSession(): Promise<void> {
    if (!this.activeSessionId) {
      return;
    }
    const currentMeta = this.sessionMetaMap.get(this.activeSessionId);
    const currentTitle = currentMeta?.title ?? "";

    const nextName = await vscode.window.showInputBox({
      title: "Rename Cloudroom Thread",
      prompt: "Set display title for this session in VS Code",
      value: currentTitle,
      placeHolder: "Thread display name",
      ignoreFocusOut: true,
    });

    if (!nextName || !nextName.trim()) {
      return;
    }

    await this.titleManager.renameThread(this.activeSessionId, nextName.trim());
    await this.syncResolvedTitles();
    this.pushState();
  }

  private async compactActiveSession(): Promise<void> {
    if (!this.client || !this.activeSessionId) {
      return;
    }
    const targetId = this.activeSessionId;
    try {
      const compactRes = await this.client.compactSession(targetId);
      this.applyContextCompaction(targetId, compactRes);
      this.postToWebview({
        type: "toolBadge",
        name: "session_compact (context compacted)",
      });
      await this.refreshSessionList(false);
      this.pushContextStatsImmediate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`compactSession error: ${msg}`);
      this.postToWebview({ type: "errorBanner", message: msg });
    }
  }

  private async switchSession(sessionId: string): Promise<void> {
    this.setActiveSessionId(sessionId);
    this.pushState();
    await this.attachSessionStream(sessionId);
    const pending = this.mcpServer.getPendingSnapshot(sessionId);
    if (pending && (pending.kind === "edit" || pending.kind === "write") && !pending.appliedLocally) {
      void this.mcpServer.openSnapshotPreviewDiff(sessionId);
    }
  }

  private async refreshSessionList(reattachIfChanged: boolean): Promise<void> {
    if (!this.client) {
      return;
    }
    try {
      const list = await this.client.listSessions();
      this.sessions = list;
      await this.syncResolvedTitles();

      const visible = this.visibleSessionsForScope();
      const stillExists = visible.some((s) => s.session_id === this.activeSessionId);
      if (!stillExists && visible.length > 0) {
        this.setActiveSessionId(visible[0].session_id);
        this.pushState();
        if (reattachIfChanged) {
          await this.attachSessionStream(this.activeSessionId);
        }
        return;
      }
      this.pushState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`listSessions error: ${msg}`);
      this.postToWebview({ type: "errorBanner", message: msg });
    }
  }

  private async sleepActiveSession(): Promise<void> {
    if (!this.client || !this.activeSessionId) {
      return;
    }
    try {
      await this.client.sleepSession(this.activeSessionId);
      this.setBusy(false, undefined);
      this.updateLocalSessionState(this.activeSessionId, "sleeping");
      await this.refreshSessionList(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`sleepSession error: ${msg}`);
      this.postToWebview({ type: "errorBanner", message: msg });
    }
  }

  private async submitUserPrompt(rawText: string): Promise<void> {
    const displayPrompt = rawText.trim();
    if (!displayPrompt) {
      return;
    }
    if (!this.client || !this.activeSessionId) {
      this.postToWebview({
        type: "errorBanner",
        message: "Not connected to a VPS session. Click Connect first.",
      });
      return;
    }

    let wirePrompt = displayPrompt;
    if (this.mode === "agent") {
      const header = buildIdeCodeContextHeader(this.codeActive, this.activeSessionId);
      if (header) {
        wirePrompt = `${header}\n\n${displayPrompt}`;
      }
    }

    this.titleManager.cacheStreamTitle(this.activeSessionId, displayPrompt);

    const requestId = crypto.randomUUID();
    const steerTarget = this.busy ? this.activeTurnRequestId : undefined;

    this.finalizeAgentStreamBlock();
    this.renderedUserRequestIds.add(requestId);
    this.optimisticUserQueue.push(displayPrompt);
    this.lastUserTextInTurn = displayPrompt;
    this.recordContextUserPrompt(this.activeSessionId, requestId, wirePrompt);
    this.postToWebview({ type: "userMessage", text: displayPrompt });
    this.pushContextStatsImmediate();

    const nextActiveTurnId = steerTarget ?? requestId;
    this.setBusy(true, nextActiveTurnId);
    this.updateLocalSessionState(this.activeSessionId, "running");

    try {
      const confirmedId = await this.client.sendPrompt(
        this.activeSessionId,
        wirePrompt,
        steerTarget,
        requestId
      );
      this.renderedUserRequestIds.add(confirmedId);
      if (!steerTarget) {
        this.setBusy(true, confirmedId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`sendPrompt error: ${msg}`);
      if (!steerTarget) {
        this.setBusy(false, undefined);
        this.updateLocalSessionState(this.activeSessionId, "idle");
      }
      this.postToWebview({ type: "errorBanner", message: msg });
    }
  }

  public async interruptActiveTurn(): Promise<void> {
    if (!this.client || !this.activeSessionId) {
      return;
    }
    const targetReqId = this.activeTurnRequestId;
    if (!targetReqId) {
      return;
    }
    try {
      await this.client.interrupt(this.activeSessionId, targetReqId);
      this.log(`Sent interrupt for turn ${targetReqId} on session ${this.activeSessionId}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`interrupt error: ${msg}`);
      this.postToWebview({ type: "errorBanner", message: msg });
    }
  }

  public async attachEditorSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage("Cloudroom: No active text editor to attach.");
      return;
    }

    const doc = editor.document;
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    const relPath = folder
      ? path.relative(folder.uri.fsPath, doc.uri.fsPath).split(path.sep).join("/")
      : path.basename(doc.uri.fsPath);

    let snippet: string;
    if (!editor.selection.isEmpty) {
      const selectedText = doc.getText(editor.selection);
      const startLine = editor.selection.start.line + 1;
      let endLine = editor.selection.end.line + 1;
      if (editor.selection.end.character === 0 && endLine > startLine) {
        endLine -= 1;
      }
      const lineRef = startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
      snippet = `@${relPath}:${lineRef}\n\`\`\`\n${selectedText}\n\`\`\``;
    } else {
      const line = editor.selection.active.line + 1;
      snippet = `@${relPath}:${line} `;
    }

    await vscode.commands.executeCommand("cloudroom.sidebar.focus");
    if (this.view && this.webviewReady) {
      this.postToWebview({ type: "attachSnippet", text: snippet });
    } else {
      this.pendingAttachments.push(snippet);
    }
  }

  private abortActiveStream(): void {
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = undefined;
    }
    this.resetTranscriptTracking();
  }

  private resetTranscriptTracking(): void {
    this.lastSeenSeq = -1;
    this.streamedAgentBuffer = "";
    this.lastCompletedAgentText = "";
    this.lastUserTextInTurn = "";
    this.renderedUserRequestIds.clear();
    this.optimisticUserQueue.length = 0;
    this.renderedToolCallIds.clear();
  }

  private async attachSessionStream(sessionId: string): Promise<void> {
    const activeClient = this.client;
    if (!activeClient) {
      return;
    }

    this.abortActiveStream();
    this.resetStreamContextTelemetry(sessionId);
    this.setBusy(false, undefined);
    this.postToWebview({ type: "clearLog" });
    this.pushContextStatsImmediate();

    const abortController = new AbortController();
    this.streamAbort = abortController;

    void (async () => {
      try {
        await activeClient.stream(
          sessionId,
          0,
          (seq, eventName, data) => {
            if (abortController.signal.aborted || this.activeSessionId !== sessionId) {
              return;
            }
            this.handleSseFrame(sessionId, seq, eventName, data);
          },
          abortController.signal
        );
      } catch (err) {
        if (abortController.signal.aborted) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`SSE stream ended with error for ${sessionId}: ${msg}`);
        this.postToWebview({
          type: "errorBanner",
          message: `Session stream disconnected: ${msg}`,
        });
      }
    })();
  }

  private finalizeAgentStreamBlock(): void {
    if (this.streamedAgentBuffer.length > 0) {
      this.lastCompletedAgentText = this.streamedAgentBuffer;
      this.streamedAgentBuffer = "";
      this.postToWebview({ type: "finalizeAgent" });
    }
  }

  private handleSseFrame(
    sessionId: string,
    seq: number,
    eventName: string,
    rawData: unknown
  ): void {
    const outer = asRecord(rawData);
    const effectiveSeq =
      typeof outer?.seq === "number"
        ? outer.seq
        : typeof asRecord(outer?.record)?.seq === "number"
        ? (asRecord(outer?.record)?.seq as number)
        : seq;

    if (effectiveSeq > 0 && effectiveSeq <= this.lastSeenSeq) {
      return;
    }
    if (effectiveSeq > this.lastSeenSeq) {
      this.lastSeenSeq = effectiveSeq;
    }

    const normalizedEvent = eventName.trim().toLowerCase();
    if (
      normalizedEvent === "ping" ||
      normalizedEvent === "heartbeat" ||
      normalizedEvent === "keepalive"
    ) {
      return;
    }

    if (!outer) {
      if (typeof rawData === "string" && rawData.trim()) {
        this.log(
          `Unrecognized string SSE frame (seq=${effectiveSeq}, event=${eventName}): ${rawData.slice(
            0,
            240
          )}`
        );
      }
      return;
    }

    const record = asRecord(outer.record) ?? outer;
    const payload = asRecord(record.payload) ?? asRecord(record.data) ?? record;
    const sources = [record, payload, outer];

    const rawKind =
      pickString(sources, ["type", "kind", "event", "record_type"]) ??
      (normalizedEvent !== "record" && normalizedEvent !== "message" ? normalizedEvent : "");
    const kind = rawKind.toLowerCase();
    const role = (pickString(sources, ["role", "sender", "author"]) ?? "").toLowerCase();
    const reqId = pickString(sources, [
      "request_id",
      "turn_request_id",
      "target_request_id",
      "prompt_id",
    ]);

    const isCompactionKind =
      kind === "session_compacted" ||
      kind === "compacted" ||
      kind === "compact" ||
      kind === "context_compacted" ||
      kind === "compaction_completed";

    if (isCompactionKind) {
      this.applyContextCompaction(sessionId, rawData);
      const newState = pickString(sources, ["state", "status"]);
      if (newState) {
        this.applyRemoteSessionState(sessionId, newState, reqId);
      }
      return;
    }

    // Extract authoritative usage / context window telemetry from any SSE frame
    const frameTel = extractContextTelemetry(rawData);
    if (frameTel.maxTokens !== undefined || frameTel.usedTokens !== undefined) {
      const st = this.ensureContextState(sessionId);
      if (frameTel.maxTokens !== undefined) {
        st.maxTokens = frameTel.maxTokens;
        st.maxTokensOverridden = true;
      }
      if (frameTel.usedTokens !== undefined) {
        st.reportedUsedTokens = frameTel.usedTokens;
        st.charsSinceLastUsageReport = 0;
        if (frameTel.usedTokens > 0) {
          st.hasAnyTurn = true;
        }
      }
      this.scheduleContextStatsPush(sessionId);
    }

    // 1. Metadata / Heartbeat / Thinking records
    if (
      kind === "ping" ||
      kind === "heartbeat" ||
      kind === "keepalive" ||
      kind === "ready" ||
      kind === "connected" ||
      kind === "session_created" ||
      kind === "session_started" ||
      kind === "session_updated" ||
      kind === "session_resumed" ||
      kind === "session_woke" ||
      kind === "wake" ||
      kind === "usage" ||
      kind === "token_usage" ||
      kind === "metrics" ||
      kind === "thinking" ||
      kind === "thinking_delta" ||
      kind === "reasoning" ||
      kind === "reasoning_delta" ||
      kind === "thought"
    ) {
      const modelFromFrame = pickString(sources, ["model"]);
      if (modelFromFrame) {
        this.ensureContextState(sessionId, modelFromFrame);
        this.scheduleContextStatsPush(sessionId);
      }
      const newState = pickString(sources, ["state", "status"]);
      if (newState) {
        this.applyRemoteSessionState(sessionId, newState, reqId);
      }
      return;
    }

    // 2. Explicit state / sleep transitions
    if (
      kind === "state" ||
      kind === "status" ||
      kind === "state_changed" ||
      kind === "session_state" ||
      kind === "sleep" ||
      kind === "slept" ||
      kind === "sleeping" ||
      kind === "session_sleeping"
    ) {
      const nextState =
        kind.includes("sleep") || kind === "slept"
          ? "sleeping"
          : pickString(sources, ["state", "status"]) ?? "idle";
      this.applyRemoteSessionState(sessionId, nextState, reqId);
      return;
    }

    // 3. User prompt / steer records
    if (
      kind === "prompt" ||
      kind === "user_prompt" ||
      kind === "prompt_submitted" ||
      kind === "prompt_received" ||
      kind === "steer" ||
      kind === "steer_submitted" ||
      kind === "user_message" ||
      kind === "user" ||
      (kind === "message" && role === "user")
    ) {
      const rawText = extractMessageText(record, payload).trim();
      const text = stripIdeContextHeader(rawText);
      const targetTurn =
        pickString(sources, ["target_request_id", "turn_request_id", "request_id"]) ??
        this.activeTurnRequestId ??
        "active";

      this.setBusy(true, targetTurn);
      this.updateLocalSessionState(sessionId, "running");

      if (!text) {
        if (reqId) {
          this.renderedUserRequestIds.add(reqId);
        }
        return;
      }

      this.titleManager.cacheStreamTitle(sessionId, text);

      const alreadyById = Boolean(reqId && this.renderedUserRequestIds.has(reqId));
      const optimisticIdx = this.optimisticUserQueue.indexOf(text);
      if (optimisticIdx !== -1) {
        this.optimisticUserQueue.splice(optimisticIdx, 1);
      }
      if (reqId) {
        this.renderedUserRequestIds.add(reqId);
      }

      if (!alreadyById && optimisticIdx === -1) {
        this.recordContextUserPrompt(sessionId, reqId, rawText || text);
        this.scheduleContextStatsPush(sessionId);
      }

      if (!alreadyById && optimisticIdx === -1 && text !== this.lastUserTextInTurn) {
        this.finalizeAgentStreamBlock();
        this.lastCompletedAgentText = "";
        this.lastUserTextInTurn = text;
        this.postToWebview({ type: "userMessage", text });
      }
      return;
    }

    // 4. Turn start records
    if (
      kind === "turn_started" ||
      kind === "turn_start" ||
      kind === "run_started" ||
      kind === "prompt_accepted"
    ) {
      const turnId = reqId ?? this.activeTurnRequestId ?? "active";
      this.setBusy(true, turnId);
      this.updateLocalSessionState(sessionId, "running");

      const maybePrompt = pickString(sources, ["prompt", "user_text"]);
      if (maybePrompt) {
        const trimmed = stripIdeContextHeader(maybePrompt);
        const seenId = Boolean(reqId && this.renderedUserRequestIds.has(reqId));
        const optIdx = this.optimisticUserQueue.indexOf(trimmed);
        if (optIdx !== -1) {
          this.optimisticUserQueue.splice(optIdx, 1);
        }
        if (reqId) {
          this.renderedUserRequestIds.add(reqId);
        }
        if (trimmed && !seenId && optIdx === -1 && trimmed !== this.lastUserTextInTurn) {
          this.finalizeAgentStreamBlock();
          this.lastUserTextInTurn = trimmed;
          this.postToWebview({ type: "userMessage", text: trimmed });
        }
      }
      return;
    }

    // 5. Streaming assistant delta records
    if (
      kind === "assistant_delta" ||
      kind === "text_delta" ||
      kind === "delta" ||
      kind === "message_delta" ||
      kind === "content_block_delta" ||
      kind === "output_text_delta" ||
      kind === "agent_delta" ||
      kind === "chunk"
    ) {
      const delta = extractDeltaText(record, payload);
      if (delta) {
        this.lastUserTextInTurn = "";
        this.streamedAgentBuffer += delta;
        this.recordContextStreamChars(sessionId, delta.length);
        this.postToWebview({ type: "agentDelta", text: delta });
        this.scheduleContextStatsPush(sessionId);
      }
      return;
    }

    // 6. Tool call records
    if (
      kind === "tool_call" ||
      kind === "tool_use" ||
      kind === "tool_started" ||
      kind === "tool_call_started" ||
      kind === "mcp_tool_call" ||
      kind === "function_call"
    ) {
      this.finalizeAgentStreamBlock();
      this.lastCompletedAgentText = "";
      this.lastUserTextInTurn = "";

      const fnObj = asRecord(record.function) ?? asRecord(payload.function);
      const toolName =
        pickString([record, payload, fnObj], ["tool_name", "name", "tool"]) ?? "tool";
      const callId = pickString(sources, ["tool_call_id", "call_id", "id"]);

      if (callId) {
        if (this.renderedToolCallIds.has(callId)) {
          return;
        }
        this.renderedToolCallIds.add(callId);
      }
      this.recordContextStreamChars(
        sessionId,
        Math.min(4_000, JSON.stringify(payload).length)
      );
      this.postToWebview({ type: "toolBadge", name: toolName });
      this.scheduleContextStatsPush(sessionId);
      return;
    }

    // 7. Tool result / completion records
    if (
      kind === "tool_result" ||
      kind === "tool_output" ||
      kind === "tool_completed" ||
      kind === "tool_call_completed" ||
      kind === "function_call_output"
    ) {
      const outText = extractMessageText(record, payload);
      if (outText) {
        this.recordContextStreamChars(sessionId, outText.length);
        this.scheduleContextStatsPush(sessionId);
      }
      return;
    }

    // 8. Complete assistant message records
    if (
      kind === "assistant_message" ||
      kind === "assistant" ||
      kind === "agent_message" ||
      kind === "message_completed" ||
      kind === "response" ||
      kind === "output_message" ||
      (kind === "message" && (role === "assistant" || role === "agent" || !role))
    ) {
      const fullText = extractMessageText(record, payload);
      if (fullText) {
        this.lastUserTextInTurn = "";
        if (this.streamedAgentBuffer.length > 0) {
          if (
            fullText === this.streamedAgentBuffer ||
            this.streamedAgentBuffer.endsWith(fullText)
          ) {
            this.finalizeAgentStreamBlock();
          } else if (fullText.startsWith(this.streamedAgentBuffer)) {
            const remainder = fullText.slice(this.streamedAgentBuffer.length);
            this.streamedAgentBuffer += remainder;
            this.recordContextStreamChars(sessionId, remainder.length);
            this.postToWebview({ type: "agentDelta", text: remainder });
            this.finalizeAgentStreamBlock();
          } else {
            this.finalizeAgentStreamBlock();
            this.lastCompletedAgentText = fullText;
            this.recordContextStreamChars(sessionId, fullText.length);
            this.postToWebview({ type: "agentMessage", text: fullText });
          }
        } else if (fullText !== this.lastCompletedAgentText) {
          this.lastCompletedAgentText = fullText;
          this.recordContextStreamChars(sessionId, fullText.length);
          this.postToWebview({ type: "agentMessage", text: fullText });
        }
        this.scheduleContextStatsPush(sessionId);
      }

      const embeddedTools = extractEmbeddedToolCalls(record, payload);
      for (const tc of embeddedTools) {
        if (tc.id) {
          if (this.renderedToolCallIds.has(tc.id)) {
            continue;
          }
          this.renderedToolCallIds.add(tc.id);
        }
        this.finalizeAgentStreamBlock();
        this.postToWebview({ type: "toolBadge", name: tc.name });
      }
      return;
    }

    // 9. Turn completion / idle / interrupt records
    if (
      kind === "idle" ||
      kind === "turn_completed" ||
      kind === "turn_complete" ||
      kind === "turn_finished" ||
      kind === "run_completed" ||
      kind === "completed" ||
      kind === "done" ||
      kind === "interrupted" ||
      kind === "turn_interrupted" ||
      kind === "cancelled" ||
      kind === "canceled" ||
      kind === "aborted"
    ) {
      const finalTurnText = extractMessageText(record, payload);
      if (
        finalTurnText &&
        this.streamedAgentBuffer.length === 0 &&
        !this.lastCompletedAgentText &&
        !kind.includes("interrupt") &&
        !kind.includes("cancel")
      ) {
        this.recordContextStreamChars(sessionId, finalTurnText.length);
        this.postToWebview({ type: "agentMessage", text: finalTurnText });
      }

      this.finalizeAgentStreamBlock();
      this.finalizeTurnTokenSample(this.ensureContextState(sessionId));
      this.lastCompletedAgentText = "";
      this.lastUserTextInTurn = "";
      this.setBusy(false, undefined);
      this.updateLocalSessionState(sessionId, "idle");
      if (sessionId === this.activeSessionId) {
        this.pushContextStatsImmediate();
      }
      return;
    }

    // 10. Error records
    if (
      kind === "error" ||
      kind === "turn_failed" ||
      kind === "session_error" ||
      kind === "harness_error" ||
      kind === "failed"
    ) {
      this.finalizeAgentStreamBlock();
      this.lastCompletedAgentText = "";
      this.lastUserTextInTurn = "";
      this.setBusy(false, undefined);
      this.updateLocalSessionState(sessionId, "idle");

      const errObj = asRecord(record.error) ?? asRecord(payload.error);
      const errMsg =
        pickString([errObj, record, payload, outer], ["message", "error", "detail", "reason"]) ??
        "Cloudroom turn error";
      this.postToWebview({ type: "errorBanner", message: errMsg });
      return;
    }

    this.log(
      `Unrecognized SSE frame (seq=${effectiveSeq}, event=${eventName}, kind=${
        kind || "none"
      }): ${JSON.stringify(rawData).slice(0, 400)}`
    );
  }

  private applyRemoteSessionState(
    sessionId: string,
    rawState: string,
    reqId?: string
  ): void {
    const normalized = rawState.toLowerCase();
    this.updateLocalSessionState(sessionId, normalized);
    if (
      normalized === "idle" ||
      normalized === "sleeping" ||
      normalized === "ready" ||
      normalized === "stopped"
    ) {
      this.finalizeAgentStreamBlock();
      this.lastCompletedAgentText = "";
      this.lastUserTextInTurn = "";
      this.setBusy(false, undefined);
    } else if (normalized === "running" || normalized === "busy" || normalized === "active") {
      this.setBusy(true, reqId ?? this.activeTurnRequestId ?? "active");
    }
  }

  private updateLocalSessionState(sessionId: string, nextState: string): void {
    const target = this.sessions.find((s) => s.session_id === sessionId);
    if (target && target.state !== nextState) {
      target.state = nextState;
      this.pushState();
    }
  }

  private setBusy(nextBusy: boolean, turnRequestId: string | undefined): void {
    const changed = this.busy !== nextBusy || this.activeTurnRequestId !== turnRequestId;
    this.busy = nextBusy;
    this.activeTurnRequestId = nextBusy ? turnRequestId : undefined;
    if (changed) {
      void vscode.commands.executeCommand("setContext", "cloudroomBusy", nextBusy);
      this.pushState();
    }
  }

  private updateStatusBar(): void {
    const conn = this.tunnel.connection;
    if (conn) {
      this.statusBar.text = `$(vm-active) VPS: ${conn.sshTarget}`;
      this.statusBar.tooltip = `Connected to Cloudroom Core on ${conn.sshTarget} (${conn.baseUrl}) — click to focus Hermes Workspace`;
      this.statusBar.command = "cloudroom.sidebar.focus";
    } else {
      this.statusBar.text = "$(vm-outline) Cloudroom: Sign In";
      this.statusBar.tooltip = "Click to sign in to Cloudroom Core on VPS";
      this.statusBar.command = "cloudroom.login";
    }
  }

  private pushState(): void {
    const visible = this.visibleSessionsForScope();
    const snap = this.activeSessionId
      ? this.mcpServer.getPendingSnapshot(this.activeSessionId)
      : undefined;

    this.postToWebview({
      type: "state",
      connected: this.tunnel.isConnected,
      connecting: this.connecting,
      sshTarget: this.sshTarget,
      presets: Object.values(ENGINE_PRESETS),
      selectedPreset: this.selectedPreset,
      scope: this.scope,
      sessions: visible.map((s) => {
        const meta = this.sessionMetaMap.get(s.session_id);
        return {
          id: s.session_id,
          label: formatSessionLabel(s, meta),
          state: s.state || "idle",
          isVscode: Boolean(meta?.isVscode),
        };
      }),
      activeSessionId: this.activeSessionId,
      busy: this.busy,
      mode: this.mode,
      codeActive: this.codeActive,
      gate: this.gate,
      pendingSnapshot: toSnapshotView(snap),
    });
    this.pushContextStatsImmediate();
  }

  private postToWebview(msg: WebviewOutboundMessage): void {
    if (this.view && this.webviewReady) {
      void this.view.webview.postMessage(msg);
    }
  }

  private log(msg: string): void {
    this.output.appendLine(`[Ext ${new Date().toISOString()}] ${msg}`);
  }

  private buildWebviewHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';"
  />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Hermes Workspace</title>
  <style nonce="${nonce}">
    * {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      width: 100%;
      overflow: hidden;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background-color: var(--vscode-sideBar-background);
    }
    .shell {
      display: flex;
      flex-direction: column;
      height: 100%;
    }
    .toolbar {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 5px;
      padding: 8px;
      border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, transparent));
      background: var(--vscode-sideBarSectionHeader-background, transparent);
    }
    .row {
      display: flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
    }
    .row.space-between {
      justify-content: space-between;
    }
    input[type="text"],
    select,
    textarea {
      font-family: var(--vscode-font-family);
      font-size: 12px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, transparent);
      border-radius: 3px;
      padding: 4px 6px;
      outline: none;
      min-width: 0;
    }
    input[type="text"]:focus,
    select:focus,
    textarea:focus {
      border-color: var(--vscode-focusBorder);
    }
    select {
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      background: var(--vscode-dropdown-background, var(--vscode-input-background));
      border-color: var(--vscode-dropdown-border, var(--vscode-input-border, transparent));
      flex: 1;
      text-overflow: ellipsis;
    }
    #sshTargetInput {
      flex: 1;
    }
    button {
      font-family: var(--vscode-font-family);
      font-size: 12px;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      border: 1px solid transparent;
      border-radius: 3px;
      padding: 4px 8px;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
    }
    button:hover:not(:disabled) {
      background: var(--vscode-button-hoverBackground);
    }
    button.secondary {
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
    }
    button.secondary:hover:not(:disabled) {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    button.icon-btn {
      padding: 3px 6px;
      font-size: 11.5px;
      font-weight: 600;
    }
    button.compact-btn {
      padding: 3px 7px;
      font-size: 11px;
    }
    button.danger {
      background: var(--vscode-statusBarItem-errorBackground, #be1100);
      color: var(--vscode-statusBarItem-errorForeground, #ffffff);
    }
    button:disabled,
    select:disabled,
    textarea:disabled,
    input:disabled {
      opacity: 0.5;
      cursor: default;
    }
    .scope-group,
    .segmented {
      display: inline-flex;
      align-items: center;
      border: 1px solid var(--vscode-widget-border, rgba(127, 127, 127, 0.35));
      border-radius: 4px;
      overflow: hidden;
      background: var(--vscode-input-background);
    }
    .scope-label {
      font-size: 10.5px;
      color: var(--vscode-descriptionForeground);
      padding: 0 5px;
      user-select: none;
    }
    .seg-btn {
      background: transparent;
      color: var(--vscode-descriptionForeground);
      border: none;
      border-radius: 0;
      padding: 3px 6px;
      font-size: 11px;
      font-weight: 500;
    }
    .seg-btn:hover:not(:disabled) {
      background: var(--vscode-list-hoverBackground, rgba(127, 127, 127, 0.15));
      color: var(--vscode-foreground);
    }
    .seg-btn.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      font-weight: 600;
    }
    .session-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .context-ring-btn {
      width: 22px;
      height: 22px;
      min-width: 22px;
      padding: 0;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: rgba(127, 127, 127, 0.14);
      border: 1px solid var(--vscode-widget-border, rgba(127, 127, 127, 0.3));
      cursor: pointer;
    }
    .context-ring-btn:hover:not(:disabled),
    .context-ring-btn.pinned {
      background: rgba(127, 127, 127, 0.28);
      border-color: var(--vscode-focusBorder, rgba(255, 255, 255, 0.45));
    }
    .context-popover {
      display: none;
      position: absolute;
      top: calc(100% + 4px);
      right: 6px;
      width: min(262px, calc(100vw - 12px));
      padding: 10px 12px;
      border-radius: 8px;
      background: #14161b;
      color: #f3f4f6;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
      z-index: 80;
      flex-direction: column;
      gap: 8px;
      font-size: 11.5px;
      user-select: none;
    }
    .context-popover.open {
      display: flex;
    }
    .ctx-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
      white-space: nowrap;
    }
    .ctx-bold {
      font-weight: 700;
      color: #ffffff;
    }
    .ctx-muted {
      color: rgba(255, 255, 255, 0.58);
      font-size: 11px;
    }
    .ctx-ratio {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      color: rgba(255, 255, 255, 0.85);
    }
    .context-dot-grid {
      display: grid;
      grid-template-rows: repeat(5, 6px);
      grid-template-columns: repeat(20, 6px);
      grid-auto-flow: column;
      justify-content: space-between;
      row-gap: 4px;
      padding: 2px 0;
    }
    .ctx-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.14);
      transition: background-color 120ms ease;
    }
    .ctx-dot.lit {
      background: #86efac;
      box-shadow: 0 0 3px rgba(74, 222, 128, 0.55);
    }
    .ctx-dot.lit.warn {
      background: #fde68a;
      box-shadow: 0 0 3px rgba(251, 191, 36, 0.55);
    }
    .ctx-dot.lit.crit {
      background: #fca5a5;
      box-shadow: 0 0 3px rgba(248, 113, 113, 0.55);
    }
    #log {
      flex: 1;
      overflow-y: auto;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .empty-hint {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      line-height: 1.45;
      padding: 10px 4px;
      text-align: center;
    }
    .user {
      align-self: stretch;
      background: var(--vscode-textBlockQuote-background, rgba(127, 127, 127, 0.12));
      border-left: 3px solid var(--vscode-textLink-foreground);
      border-radius: 3px;
      padding: 6px 8px;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 12.5px;
      line-height: 1.45;
    }
    .agent {
      align-self: stretch;
      background: var(--vscode-editor-background);
      border: 1px solid var(--vscode-widget-border, rgba(127, 127, 127, 0.2));
      border-radius: 4px;
      padding: 7px 9px;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 12.5px;
      line-height: 1.5;
    }
    .tool {
      align-self: flex-start;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      color: var(--vscode-badge-foreground);
      background: var(--vscode-badge-background);
      border-radius: 3px;
      padding: 2px 6px;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .error {
      align-self: stretch;
      color: var(--vscode-inputValidation-errorForeground, var(--vscode-errorForeground));
      background: var(--vscode-inputValidation-errorBackground, rgba(220, 38, 38, 0.15));
      border: 1px solid var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground));
      border-radius: 3px;
      padding: 6px 8px;
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .snapshot-bar {
      display: none;
      flex-direction: column;
      gap: 6px;
      margin: 0 8px 6px;
      padding: 7px 9px;
      border-radius: 4px;
      border: 1px solid var(--vscode-focusBorder, var(--vscode-textLink-foreground));
      background: var(--vscode-editorWidget-background, rgba(56, 189, 248, 0.1));
    }
    .snapshot-bar.visible {
      display: flex;
    }
    .snapshot-title {
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.35;
      word-break: break-word;
    }
    .snapshot-target {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      color: var(--vscode-textPreformat-foreground, var(--vscode-foreground));
      background: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, 0.14));
      padding: 3px 6px;
      border-radius: 3px;
      word-break: break-all;
    }
    .snapshot-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 5px;
    }
    .composer-wrap {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 7px 8px 8px;
      border-top: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, transparent));
      background: var(--vscode-sideBarSectionHeader-background, transparent);
      transition: border-color 120ms ease, box-shadow 120ms ease;
    }
    .composer-wrap.code-active {
      border-top: 2px solid var(--vscode-focusBorder, var(--vscode-textLink-foreground));
      box-shadow: inset 0 0 0 1px var(--vscode-focusBorder, var(--vscode-textLink-foreground));
    }
    .composer-wrap.code-active #composerInput {
      border-color: var(--vscode-focusBorder, var(--vscode-textLink-foreground));
    }
    .mode-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 5px;
      flex-wrap: wrap;
    }
    .mode-left {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }
    .code-btn {
      padding: 3px 7px;
      font-size: 11px;
      font-weight: 600;
      border-radius: 4px;
      border: 1px solid var(--vscode-widget-border, rgba(127, 127, 127, 0.35));
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    .code-btn.latched {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: var(--vscode-focusBorder, var(--vscode-textLink-foreground));
      box-shadow: 0 0 6px rgba(56, 189, 248, 0.35);
    }
    .mode-status {
      font-size: 10.5px;
      color: var(--vscode-descriptionForeground);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .composer-row {
      display: flex;
      gap: 5px;
      align-items: flex-end;
    }
    #composerInput {
      flex: 1;
      resize: vertical;
      min-height: 52px;
      max-height: 180px;
      line-height: 1.4;
    }
    #sendStopBtn {
      height: 30px;
      min-width: 54px;
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="toolbar">
      <div class="row">
        <input id="sshTargetInput" type="text" value="your_ssh_user@100.x.y.z" placeholder="your_ssh_user@100.x.y.z" title="SSH config alias or your_ssh_user@100.x.y.z" />
        <button id="connectBtn" type="button">Connect</button>
      </div>
      <div class="row">
        <select id="presetSelect" title="Engine Preset"></select>
        <button id="newBtn" type="button" class="secondary" title="Start a named VS Code session with this engine">+ New</button>
      </div>
      <div class="row">
        <select id="sessionSelect" title="Active Cloudroom Session"></select>
        <button id="renameBtn" type="button" class="secondary icon-btn" title="Rename Thread in VS Code">✎</button>
      </div>
      <div class="row space-between">
        <div class="scope-group" title="Filter sessions by scope">
          <span class="scope-label">Scope:</span>
          <button id="scopeAllBtn" type="button" class="seg-btn active">All</button>
          <button id="scopeVscodeBtn" type="button" class="seg-btn">VS Code</button>
        </div>
        <div class="session-actions">
          <button id="contextBtn" type="button" class="context-ring-btn" aria-label="Context Usage" title="Context window usage (hover or click to pin)">
            <svg width="20" height="20" viewBox="0 0 22 22" aria-hidden="true">
              <circle cx="11" cy="11" r="7.8" fill="none" stroke="rgba(255,255,255,0.18)" stroke-width="2.3" />
              <circle id="contextArc" cx="11" cy="11" r="7.8" fill="none" stroke="#4ade80" stroke-width="2.3" stroke-linecap="round" transform="rotate(-90 11 11)" stroke-dasharray="0 49.01" />
              <circle id="contextTip" cx="11" cy="3.2" r="2.0" fill="#4ade80" />
            </svg>
          </button>
          <button id="compactBtn" type="button" class="secondary compact-btn" title="Compact Session Context">Compact</button>
          <button id="refreshBtn" type="button" class="secondary icon-btn" title="Refresh Sessions & GUI Titles">↻</button>
          <button id="sleepBtn" type="button" class="secondary icon-btn" title="Sleep Session">☾</button>
        </div>
      </div>

      <div id="contextPopover" class="context-popover" role="dialog" aria-label="Context Telemetry">
        <div class="ctx-row">
          <span><strong id="ctxUsedPct" class="ctx-bold">0%</strong> context used <span id="ctxLeftPct" class="ctx-muted">(100% left)</span></span>
          <span id="ctxRatioText" class="ctx-ratio">0 /1m</span>
        </div>
        <div id="contextDotGrid" class="context-dot-grid"></div>
        <div class="ctx-row">
          <span id="ctxFreeText" class="ctx-bold">1m free</span>
          <span id="ctxTurnsText" class="ctx-muted">about 300 turns left</span>
        </div>
      </div>
    </div>

    <div id="log">
      <div id="emptyHint" class="empty-hint">
        Sign in to your Cloudroom VPS (<strong>your_ssh_user@100.x.y.z</strong>) to sync threads and connect workspace MCP tools.
      </div>
    </div>

    <div id="snapshotBar" class="snapshot-bar" role="region" aria-label="Pending Approval">
      <div id="snapshotTitle" class="snapshot-title"></div>
      <div id="snapshotTarget" class="snapshot-target"></div>
      <div class="snapshot-actions">
        <button id="snapshotDiffBtn" type="button" class="secondary compact-btn">Preview Diff</button>
        <button id="snapshotYesBtn" type="button" class="compact-btn">Yes</button>
        <button id="snapshotNoBtn" type="button" class="danger compact-btn">No</button>
        <button id="snapshotRetryBtn" type="button" class="compact-btn">Retry Sync</button>
      </div>
    </div>

    <div id="composerWrap" class="composer-wrap">
      <div class="mode-bar">
        <div class="mode-left">
          <div class="segmented" role="group" aria-label="Execution Mode">
            <button id="modeChatBtn" type="button" class="seg-btn active" title="Read-only Chat Mode (blocks file edits & terminal)">Chat</button>
            <button id="modeAgentBtn" type="button" class="seg-btn" title="Agent Mode (unlocks workspace edits & terminal)">Agent</button>
          </div>
          <button id="codeToggleBtn" type="button" class="code-btn" disabled title="Switch to Agent mode to unlock Active IDE Code mode">🔒 Code</button>
          <div class="scope-group" role="group" aria-label="Approval Gate" title="Pre-apply gate for edits and terminal commands">
            <span class="scope-label">Gate:</span>
            <button id="gateAskBtn" type="button" class="seg-btn active">Ask</button>
            <button id="gateAutoBtn" type="button" class="seg-btn">Auto</button>
          </div>
        </div>
        <span id="modeStatusText" class="mode-status">Read-only</span>
      </div>
      <div class="composer-row">
        <textarea
          id="composerInput"
          rows="2"
          placeholder="Ask Hermes… (Enter to send, Shift+Enter for newline, Ctrl+Alt+L attaches selection)"
        ></textarea>
        <button id="sendStopBtn" type="button">Send</button>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();

      const sshTargetInput = document.getElementById("sshTargetInput");
      const connectBtn = document.getElementById("connectBtn");
      const presetSelect = document.getElementById("presetSelect");
      const newBtn = document.getElementById("newBtn");
      const sessionSelect = document.getElementById("sessionSelect");
      const renameBtn = document.getElementById("renameBtn");
      const scopeAllBtn = document.getElementById("scopeAllBtn");
      const scopeVscodeBtn = document.getElementById("scopeVscodeBtn");
      const contextBtn = document.getElementById("contextBtn");
      const contextArc = document.getElementById("contextArc");
      const contextTip = document.getElementById("contextTip");
      const contextPopover = document.getElementById("contextPopover");
      const ctxUsedPct = document.getElementById("ctxUsedPct");
      const ctxLeftPct = document.getElementById("ctxLeftPct");
      const ctxRatioText = document.getElementById("ctxRatioText");
      const contextDotGrid = document.getElementById("contextDotGrid");
      const ctxFreeText = document.getElementById("ctxFreeText");
      const ctxTurnsText = document.getElementById("ctxTurnsText");
      const compactBtn = document.getElementById("compactBtn");
      const refreshBtn = document.getElementById("refreshBtn");
      const sleepBtn = document.getElementById("sleepBtn");
      const logEl = document.getElementById("log");
      const snapshotBar = document.getElementById("snapshotBar");
      const snapshotTitle = document.getElementById("snapshotTitle");
      const snapshotTarget = document.getElementById("snapshotTarget");
      const snapshotDiffBtn = document.getElementById("snapshotDiffBtn");
      const snapshotYesBtn = document.getElementById("snapshotYesBtn");
      const snapshotNoBtn = document.getElementById("snapshotNoBtn");
      const snapshotRetryBtn = document.getElementById("snapshotRetryBtn");
      const composerWrap = document.getElementById("composerWrap");
      const modeChatBtn = document.getElementById("modeChatBtn");
      const modeAgentBtn = document.getElementById("modeAgentBtn");
      const codeToggleBtn = document.getElementById("codeToggleBtn");
      const gateAskBtn = document.getElementById("gateAskBtn");
      const gateAutoBtn = document.getElementById("gateAutoBtn");
      const modeStatusText = document.getElementById("modeStatusText");
      const composerInput = document.getElementById("composerInput");
      const sendStopBtn = document.getElementById("sendStopBtn");

      let appState = {
        connected: false,
        connecting: false,
        busy: false,
        activeSessionId: "",
        scope: "all",
        mode: "chat",
        codeActive: false,
        gate: "ask",
        pendingSnapshot: null,
      };

      let streamingAgentEl = null;
      let contextPinned = false;
      let contextHoverTimer = null;

      // Pre-build 100 dots (20 columns x 5 rows, column-flow)
      const contextDots = [];
      for (let i = 0; i < 100; i++) {
        const d = document.createElement("span");
        d.className = "ctx-dot";
        contextDotGrid.appendChild(d);
        contextDots.push(d);
      }

      function fmtTokens(n) {
        const v = Math.max(0, Math.round(n || 0));
        if (v === 1048576) return "1m";
        if (v >= 1000000) {
          if (v % 1048576 === 0) return (v / 1048576) + "m";
          const m = (v / 1000000).toFixed(v >= 10000000 ? 0 : 1).replace(/\\.0$/, "");
          return m + "m";
        }
        if (v >= 1000) {
          return Math.round(v / 1000) + "k";
        }
        return String(v);
      }

      function fmtMaxTokens(n) {
        const v = Math.max(1, Math.round(n || 200000));
        if (v === 1048576 || v === 1000000) return "1m";
        if (v >= 1000000) {
          if (v % 1048576 === 0) return (v / 1048576) + "m";
          return (v / 1000000).toFixed(1).replace(/\\.0$/, "") + "m";
        }
        if (v >= 1000) {
          return Math.round(v / 1000) + "k";
        }
        return String(v);
      }

      function renderContextStats(stats) {
        if (!stats) return;
        const usedPct = Math.max(0, Math.min(100, Math.round(stats.usedPct || 0)));
        const leftPct = Math.max(0, 100 - usedPct);

        let ringColor = "#4ade80";
        let dotTone = "";
        if (usedPct > 85) {
          ringColor = "#f87171";
          dotTone = "crit";
        } else if (usedPct >= 65) {
          ringColor = "#fbbf24";
          dotTone = "warn";
        }

        const r = 7.8;
        const circumference = 2 * Math.PI * r;
        const arcLen = (usedPct / 100) * circumference;
        contextArc.setAttribute(
          "stroke-dasharray",
          arcLen.toFixed(2) + " " + circumference.toFixed(2)
        );
        contextArc.setAttribute("stroke", ringColor);

        const angleRad = ((-90 + (usedPct / 100) * 360) * Math.PI) / 180;
        const tipX = 11 + r * Math.cos(angleRad);
        const tipY = 11 + r * Math.sin(angleRad);
        contextTip.setAttribute("cx", tipX.toFixed(2));
        contextTip.setAttribute("cy", tipY.toFixed(2));
        contextTip.setAttribute("fill", ringColor);

        ctxUsedPct.textContent = usedPct + "%";
        ctxLeftPct.textContent = "(" + leftPct + "% left)";
        ctxRatioText.textContent =
          fmtTokens(stats.usedTokens) + " / " + fmtMaxTokens(stats.maxTokens);
        ctxFreeText.textContent = fmtTokens(stats.remainingTokens) + " free";
        ctxTurnsText.textContent = "about " + Math.max(0, Math.round(stats.turnsLeft || 0)) + " turns left";

        for (let i = 0; i < 100; i++) {
          const dot = contextDots[i];
          if (i < usedPct) {
            dot.className = dotTone ? "ctx-dot lit " + dotTone : "ctx-dot lit";
          } else {
            dot.className = "ctx-dot";
          }
        }
      }

      function openContextPopover() {
        if (contextHoverTimer) {
          clearTimeout(contextHoverTimer);
          contextHoverTimer = null;
        }
        contextPopover.classList.add("open");
      }

      function scheduleCloseContextPopover() {
        if (contextPinned) return;
        if (contextHoverTimer) clearTimeout(contextHoverTimer);
        contextHoverTimer = setTimeout(() => {
          if (!contextPinned) {
            contextPopover.classList.remove("open");
          }
        }, 140);
      }

      function closeAndUnpinContextPopover() {
        contextPinned = false;
        contextBtn.classList.remove("pinned");
        if (contextHoverTimer) {
          clearTimeout(contextHoverTimer);
          contextHoverTimer = null;
        }
        contextPopover.classList.remove("open");
      }

      function ensureHintRemoved() {
        const hint = document.getElementById("emptyHint");
        if (hint) {
          hint.remove();
        }
      }

      function scrollToBottom() {
        logEl.scrollTop = logEl.scrollHeight;
      }

      function clearLog() {
        logEl.innerHTML = "";
        streamingAgentEl = null;
      }

      function appendBlock(className, text) {
        ensureHintRemoved();
        const div = document.createElement("div");
        div.className = className;
        div.textContent = text;
        logEl.appendChild(div);
        scrollToBottom();
        return div;
      }

      function appendAgentDelta(delta) {
        ensureHintRemoved();
        if (!streamingAgentEl) {
          streamingAgentEl = document.createElement("div");
          streamingAgentEl.className = "agent";
          streamingAgentEl.textContent = "";
          logEl.appendChild(streamingAgentEl);
        }
        streamingAgentEl.textContent += delta;
        scrollToBottom();
      }

      function finalizeAgent() {
        streamingAgentEl = null;
      }

      function renderSnapshotBanner(snap) {
        if (!snap) {
          snapshotBar.classList.remove("visible");
          return;
        }

        snapshotBar.classList.add("visible");
        snapshotTarget.textContent = snap.target;

        if (snap.syncState === "pending_sync") {
          const verb = snap.decision === "yes" ? "Approved (YES)" : "Rejected (NO)";
          snapshotTitle.textContent =
            verb +
            " locally — waiting to wake VPS thread memory" +
            (snap.syncError ? " (" + snap.syncError + ")" : "");
          snapshotDiffBtn.style.display = "none";
          snapshotYesBtn.style.display = "none";
          snapshotNoBtn.style.display = "none";
          snapshotRetryBtn.style.display = "";
          snapshotRetryBtn.disabled = false;
        } else if (snap.syncState === "syncing") {
          snapshotTitle.textContent = "Syncing outcome to VPS thread memory…";
          snapshotDiffBtn.style.display = "none";
          snapshotYesBtn.style.display = "none";
          snapshotNoBtn.style.display = "none";
          snapshotRetryBtn.style.display = "";
          snapshotRetryBtn.disabled = true;
        } else {
          const actionLabel =
            snap.kind === "terminal"
              ? "Approve Terminal Command?"
              : "Approve Proposed " + snap.kind.toUpperCase() + "?";
          snapshotTitle.textContent = actionLabel;
          snapshotDiffBtn.style.display = snap.hasDiff ? "" : "none";
          snapshotYesBtn.style.display = "";
          snapshotNoBtn.style.display = "";
          snapshotRetryBtn.style.display = "none";
        }
      }

      function renderState(next) {
        appState = next;

        if (!next.connected && !next.connecting && document.activeElement !== sshTargetInput) {
          sshTargetInput.value = next.sshTarget || "your_ssh_user@100.x.y.z";
        }
        sshTargetInput.disabled = next.connected || next.connecting;

        if (next.connecting) {
          connectBtn.textContent = "Connecting…";
          connectBtn.classList.add("secondary");
        } else if (next.connected) {
          connectBtn.textContent = "Disconnect";
          connectBtn.classList.add("secondary");
        } else {
          connectBtn.textContent = "Connect";
          connectBtn.classList.remove("secondary");
        }

        presetSelect.innerHTML = "";
        for (const p of next.presets) {
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = p.label;
          if (p.id === next.selectedPreset) {
            opt.selected = true;
          }
          presetSelect.appendChild(opt);
        }

        const hasActiveSession = Boolean(next.connected && next.activeSessionId);
        newBtn.disabled = !next.connected;
        sessionSelect.disabled = !next.connected || next.sessions.length === 0;
        renameBtn.disabled = !hasActiveSession;
        compactBtn.disabled = !hasActiveSession;
        refreshBtn.disabled = !next.connected;
        sleepBtn.disabled = !hasActiveSession;
        scopeAllBtn.disabled = !next.connected;
        scopeVscodeBtn.disabled = !next.connected;

        scopeAllBtn.classList.toggle("active", next.scope === "all");
        scopeVscodeBtn.classList.toggle("active", next.scope === "vscode");

        sessionSelect.innerHTML = "";
        if (next.sessions.length === 0) {
          const placeholder = document.createElement("option");
          placeholder.value = "";
          placeholder.textContent = !next.connected
            ? "(Disconnected)"
            : next.scope === "vscode"
            ? "(No VS Code threads — click + New)"
            : "(No active sessions)";
          sessionSelect.appendChild(placeholder);
        } else {
          for (const s of next.sessions) {
            const opt = document.createElement("option");
            opt.value = s.id;
            opt.textContent = s.label;
            if (s.id === next.activeSessionId) {
              opt.selected = true;
            }
            sessionSelect.appendChild(opt);
          }
        }

        // Render Pending Snapshot Yes/No Banner
        renderSnapshotBanner(next.pendingSnapshot);

        // Render Chat | Agent + locked/latched Code + Gate: Ask | Auto
        const isChat = next.mode === "chat";
        modeChatBtn.classList.toggle("active", isChat);
        modeAgentBtn.classList.toggle("active", !isChat);

        gateAskBtn.classList.toggle("active", next.gate === "ask");
        gateAutoBtn.classList.toggle("active", next.gate === "auto");

        if (isChat) {
          codeToggleBtn.disabled = true;
          codeToggleBtn.textContent = "🔒 Code";
          codeToggleBtn.classList.remove("latched");
          codeToggleBtn.title = "Switch to Agent mode to unlock Active IDE Code mode";
          composerWrap.classList.remove("code-active");
          modeStatusText.textContent = "Read-only";
        } else if (next.codeActive) {
          codeToggleBtn.disabled = false;
          codeToggleBtn.textContent = "⚡ CODE";
          codeToggleBtn.classList.add("latched");
          codeToggleBtn.title = "Active IDE Code Production Mode ON (click to unlatch)";
          composerWrap.classList.add("code-active");
          modeStatusText.textContent = next.gate === "ask" ? "Ask Gate" : "Auto";
        } else {
          codeToggleBtn.disabled = false;
          codeToggleBtn.textContent = "Code";
          codeToggleBtn.classList.remove("latched");
          codeToggleBtn.title = "Click to latch Active IDE Code Production Mode ON";
          composerWrap.classList.remove("code-active");
          modeStatusText.textContent = "Agent";
        }

        if (next.busy) {
          sendStopBtn.textContent = "Stop";
          sendStopBtn.classList.add("danger");
          composerInput.placeholder =
            "Turn active — Enter to steer, Stop or Esc to interrupt…";
        } else {
          sendStopBtn.textContent = "Send";
          sendStopBtn.classList.remove("danger");
          composerInput.placeholder = next.codeActive
            ? "Build or edit in VS Code… (IDE context + inline Accept/Reject active)"
            : "Ask Hermes… (Enter to send, Shift+Enter for newline, Ctrl+Alt+L attaches selection)";
        }
        sendStopBtn.disabled = !next.connected;
      }

      function dispatchComposerSend() {
        const text = composerInput.value.trim();
        if (!text || !appState.connected) {
          return;
        }
        composerInput.value = "";
        vscode.postMessage({ type: "sendPrompt", text });
      }

      connectBtn.addEventListener("click", () => {
        vscode.postMessage({
          type: "toggleConnect",
          sshTarget: sshTargetInput.value.trim() || "your_ssh_user@100.x.y.z",
        });
      });

      sshTargetInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !appState.connected && !appState.connecting) {
          e.preventDefault();
          vscode.postMessage({
            type: "toggleConnect",
            sshTarget: sshTargetInput.value.trim() || "your_ssh_user@100.x.y.z",
          });
        }
      });

      presetSelect.addEventListener("change", () => {
        vscode.postMessage({
          type: "selectPreset",
          presetId: presetSelect.value,
        });
      });

      newBtn.addEventListener("click", () => {
        vscode.postMessage({
          type: "newSession",
          presetId: presetSelect.value,
        });
      });

      sessionSelect.addEventListener("change", () => {
        if (sessionSelect.value) {
          vscode.postMessage({
            type: "selectSession",
            sessionId: sessionSelect.value,
          });
        }
      });

      renameBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "renameSession" });
      });

      scopeAllBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "setScope", scope: "all" });
      });

      scopeVscodeBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "setScope", scope: "vscode" });
      });

      contextBtn.addEventListener("mouseenter", () => {
        openContextPopover();
      });

      contextBtn.addEventListener("mouseleave", () => {
        scheduleCloseContextPopover();
      });

      contextPopover.addEventListener("mouseenter", () => {
        openContextPopover();
      });

      contextPopover.addEventListener("mouseleave", () => {
        scheduleCloseContextPopover();
      });

      contextBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        contextPinned = !contextPinned;
        contextBtn.classList.toggle("pinned", contextPinned);
        if (contextPinned) {
          openContextPopover();
        } else {
          contextPopover.classList.remove("open");
        }
      });

      document.addEventListener("mousedown", (e) => {
        if (
          contextPopover.classList.contains("open") &&
          !contextPopover.contains(e.target) &&
          !contextBtn.contains(e.target)
        ) {
          closeAndUnpinContextPopover();
        }
      });

      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && contextPopover.classList.contains("open")) {
          closeAndUnpinContextPopover();
        }
      });

      compactBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "compactSession" });
      });

      refreshBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "refreshSessions" });
      });

      sleepBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "sleepSession" });
      });

      modeChatBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "setMode", mode: "chat" });
      });

      modeAgentBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "setMode", mode: "agent" });
      });

      codeToggleBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "toggleCode" });
      });

      gateAskBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "setGate", gate: "ask" });
      });

      gateAutoBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "setGate", gate: "auto" });
      });

      snapshotDiffBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "snapshotPreview" });
      });

      snapshotYesBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "snapshotDecision", decision: "yes" });
      });

      snapshotNoBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "snapshotDecision", decision: "no" });
      });

      snapshotRetryBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "snapshotRetrySync" });
      });

      composerInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          dispatchComposerSend();
        }
      });

      sendStopBtn.addEventListener("click", () => {
        if (appState.busy) {
          vscode.postMessage({ type: "interrupt" });
        } else {
          dispatchComposerSend();
        }
      });

      window.addEventListener("message", (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== "object") {
          return;
        }
        switch (msg.type) {
          case "state":
            renderState(msg);
            break;
          case "contextStats":
            renderContextStats(msg);
            break;
          case "clearLog":
            clearLog();
            break;
          case "userMessage":
            finalizeAgent();
            appendBlock("user", msg.text);
            break;
          case "agentDelta":
            appendAgentDelta(msg.text);
            break;
          case "agentMessage":
            finalizeAgent();
            appendBlock("agent", msg.text);
            break;
          case "finalizeAgent":
            finalizeAgent();
            break;
          case "toolBadge":
            finalizeAgent();
            appendBlock("tool", "[Tool] " + msg.name);
            break;
          case "errorBanner":
            finalizeAgent();
            appendBlock("error", msg.message);
            break;
          case "attachSnippet": {
            const existing = composerInput.value;
            const sep = existing && !existing.endsWith("\\n") ? "\\n\\n" : "";
            composerInput.value =
              existing + sep + msg.text + (msg.text.endsWith(" ") ? "" : "\\n");
            composerInput.focus();
            composerInput.selectionStart = composerInput.value.length;
            composerInput.selectionEnd = composerInput.value.length;
            break;
          }
        }
      });

      vscode.postMessage({ type: "ready" });
    })();
  </script>
</body>
</html>`;
  }

  public dispose(): void {
    this.abortActiveStream();
    if (this.contextPushTimer) {
      clearTimeout(this.contextPushTimer);
      this.contextPushTimer = undefined;
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

let activeTunnel: VpsTunnel | undefined;
let activeMcpServer: WorkspaceMcpServer | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Cloudroom VPS");
  output.appendLine(`[Init ${new Date().toISOString()}] Activating Cloudroom VPS v0.1.0.`);

  let sidebarRef: CloudroomSidebarController | undefined;

  const diffTracker = new DiffTracker(output);
  const mcpServer = new WorkspaceMcpServer(
    diffTracker,
    context.workspaceState,
    output,
    () =>
      sidebarRef?.getExecutionMode() ?? {
        mode: "chat",
        codeActive: false,
        gate: "ask",
        activeSessionId: "",
      }
  );
  const tunnel = new VpsTunnel(context.secrets, output);
  const titleManager = new ThreadTitleManager(context.globalState, output);
  const sidebar = new CloudroomSidebarController(
    tunnel,
    mcpServer,
    titleManager,
    context.workspaceState,
    output
  );
  sidebarRef = sidebar;

  activeTunnel = tunnel;
  activeMcpServer = mcpServer;

  context.subscriptions.push(
    output,
    diffTracker,
    mcpServer,
    tunnel,
    sidebar,
    vscode.window.registerWebviewViewProvider(CloudroomSidebarController.viewType, sidebar, {
      webviewOptions: {
        retainContextWhenHidden: true,
      },
    }),
    vscode.commands.registerCommand("cloudroom.login", async () => {
      await vscode.commands.executeCommand("cloudroom.sidebar.focus");
      await sidebar.loginVps();
    }),
    vscode.commands.registerCommand("cloudroom.disconnect", async () => {
      await sidebar.disconnectVps();
    }),
    vscode.commands.registerCommand("cloudroom.resetToken", async () => {
      const target =
        sidebar.currentTarget ||
        resolveConfiguredSshTarget(vscode.workspace.getConfiguration("cloudroom"));
      await tunnel.resetToken(target);
      void vscode.window.showInformationMessage(
        `Cloudroom: Cleared saved token for "${target}".`
      );
    }),
    vscode.commands.registerCommand("cloudroom.sendSelection", async () => {
      await sidebar.attachEditorSelection();
    }),
    vscode.commands.registerCommand("cloudroom.interrupt", async () => {
      await sidebar.interruptActiveTurn();
    }),
    vscode.commands.registerCommand("cloudroom.acceptFile", async (uri?: vscode.Uri) => {
      await diffTracker.accept(uri);
    }),
    vscode.commands.registerCommand("cloudroom.rejectFile", async (uri?: vscode.Uri) => {
      await diffTracker.reject(uri);
    })
  );

  void mcpServer.start().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    output.appendLine(`[Init] Failed to pre-bind Workspace MCP server: ${msg}`);
  });
}

export async function deactivate(): Promise<void> {
  await Promise.allSettled([activeTunnel?.disconnect(), activeMcpServer?.stop()]);
  activeTunnel = undefined;
  activeMcpServer = undefined;
}
