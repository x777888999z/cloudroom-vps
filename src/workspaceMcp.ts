import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as vscode from "vscode";
import { z } from "zod";

export const BASELINE_SCHEME = "cloudroom-baseline";
export const PREVIEW_SCHEME = "cloudroom-preview";
export const PENDING_SNAPSHOTS_STATE_KEY = "cloudroom.pendingSnapshots.v1";

export type GateMode = "ask" | "auto";

export interface ExecutionModeState {
  mode: "chat" | "agent";
  codeActive: boolean;
  gate: GateMode;
  activeSessionId: string;
}

export interface PendingSnapshot {
  id: string;
  sessionId: string;
  kind: "edit" | "write" | "terminal";
  relPath?: string;
  existedBefore?: boolean;
  beforeText?: string;
  proposedText?: string;
  command?: string;
  detached: boolean;
  appliedLocally: boolean;
  decision?: "yes" | "no";
  syncState?: "awaiting_user" | "syncing" | "pending_sync";
  syncError?: string;
  localOutput?: string;
  createdAt: number;
}

export type DeferredWakeCallback = (
  sessionId: string,
  followUpMessage: string
) => Promise<void>;

const CHAT_LOCK_ERROR =
  "Locked: Extension is in read-only Chat Mode. Switch to Agent + CODE in VS Code.";
const CODE_LOCK_ERROR =
  "Locked: Click the CODE button in VS Code to unlock IDE file edits.";
const SNAPSHOT_CONFLICT_ERROR =
  "This thread already has 1 pending Yes/No snapshot awaiting user response in VS Code. Stop and wait for the user's decision.";
const USER_REJECTED_ERROR = "User clicked No. Leave workspace untouched.";
const DETACHED_PENDING_MESSAGE =
  "[PENDING YES/NO IN VSCODE] 15s wait elapsed; action is safely held in this thread's 1-slot IDE snapshot. STOP your turn now and do NOT retry or write to /code — VS Code will automatically wake this thread with the Yes/No outcome whenever the user responds.";
const WORKSPACE_EXCLUDE_GLOB =
  "{**/.git/**,**/node_modules/**,**/.venv/**,**/dist/**,**/*.ipa,**/*.db*}";

function resolveGateWaitMs(): number {
  const raw = process.env.CLOUDROOM_GATE_TIMEOUT_MS;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 50) {
      return parsed;
    }
  }
  return 15_000;
}

class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSecurityError";
  }
}

class FileMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileMissingError";
  }
}

class SnapshotConflictError extends Error {
  constructor(message = SNAPSHOT_CONFLICT_ERROR) {
    super(message);
    this.name = "SnapshotConflictError";
  }
}

class UserRejectedSnapshotError extends Error {
  constructor(message = USER_REJECTED_ERROR) {
    super(message);
    this.name = "UserRejectedSnapshotError";
  }
}

interface BaselineEntry {
  uri: vscode.Uri;
  originalText: string;
  existedBefore: boolean;
}

function normalizeFsKey(uri: vscode.Uri): string {
  return path.resolve(uri.fsPath);
}

function toBaselineUri(fileUri: vscode.Uri): vscode.Uri {
  return fileUri.with({ scheme: BASELINE_SCHEME });
}

function toFileUri(baselineUri: vscode.Uri): vscode.Uri {
  return vscode.Uri.file(baselineUri.fsPath);
}

function buildPreviewBeforeUri(snapshotId: string, relPath: string): vscode.Uri {
  const cleanRel = relPath.replace(/^\/+/, "");
  return vscode.Uri.from({
    scheme: PREVIEW_SCHEME,
    authority: snapshotId,
    path: `/before/${cleanRel}`,
  });
}

function buildPreviewProposedUri(snapshotId: string, relPath: string): vscode.Uri {
  const cleanRel = relPath.replace(/^\/+/, "");
  return vscode.Uri.from({
    scheme: PREVIEW_SCHEME,
    authority: snapshotId,
    path: `/proposed/${cleanRel}`,
  });
}

export class DiffTracker
  implements
    vscode.TextDocumentContentProvider,
    vscode.QuickDiffProvider,
    vscode.CodeLensProvider,
    vscode.Disposable
{
  private readonly baselines = new Map<string, BaselineEntry>();

  private readonly onDidChangeDocEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.onDidChangeDocEmitter.event;

  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  private readonly scm: vscode.SourceControl;
  private readonly pendingGroup: vscode.SourceControlResourceGroup;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly output: vscode.OutputChannel) {
    const rootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
    this.scm = vscode.scm.createSourceControl("cloudroom", "Cloudroom Edits", rootUri);
    this.scm.inputBox.visible = false;
    this.scm.quickDiffProvider = this;
    this.scm.count = 0;

    this.pendingGroup = this.scm.createResourceGroup("pending", "Pending Cloudroom Edits");
    this.pendingGroup.hideWhenEmpty = true;

    this.disposables.push(
      this.scm,
      this.pendingGroup,
      this.onDidChangeDocEmitter,
      this.onDidChangeCodeLensesEmitter,
      vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, this),
      vscode.languages.registerCodeLensProvider({ scheme: "file" }, this)
    );
  }

  public hasBaseline(uri: vscode.Uri): boolean {
    return this.baselines.has(normalizeFsKey(uri));
  }

  public trackBeforeEdit(uri: vscode.Uri, originalText: string, existedBefore: boolean): void {
    const key = normalizeFsKey(uri);
    if (!this.baselines.has(key)) {
      this.baselines.set(key, {
        uri,
        originalText,
        existedBefore,
      });
    }
  }

  public notifyChanged(uri: vscode.Uri): void {
    this.syncScmStates();
    this.onDidChangeDocEmitter.fire(toBaselineUri(uri));
    this.onDidChangeCodeLensesEmitter.fire();
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    const fileUri = toFileUri(uri);
    const entry = this.baselines.get(normalizeFsKey(fileUri));
    return entry ? entry.originalText : "";
  }

  public provideOriginalResource(uri: vscode.Uri): vscode.ProviderResult<vscode.Uri> {
    if (uri.scheme !== "file") {
      return undefined;
    }
    if (!this.baselines.has(normalizeFsKey(uri))) {
      return undefined;
    }
    return toBaselineUri(uri);
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.uri.scheme !== "file") {
      return [];
    }
    if (!this.baselines.has(normalizeFsKey(document.uri))) {
      return [];
    }

    const topRange = new vscode.Range(0, 0, 0, 0);
    return [
      new vscode.CodeLens(topRange, {
        title: "$(check) Accept Edits",
        command: "cloudroom.acceptFile",
        arguments: [document.uri],
      }),
      new vscode.CodeLens(topRange, {
        title: "$(close) Reject & Revert",
        command: "cloudroom.rejectFile",
        arguments: [document.uri],
      }),
    ];
  }

  public async accept(targetUri?: vscode.Uri): Promise<void> {
    const uri = targetUri ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      return;
    }
    const key = normalizeFsKey(uri);
    const entry = this.baselines.get(key);
    if (!entry) {
      return;
    }

    const doc = await vscode.workspace.openTextDocument(uri);
    if (doc.isDirty) {
      await doc.save();
    }

    this.baselines.delete(key);
    this.log(`Accepted edits for ${uri.fsPath}`);
    this.notifyChanged(uri);
  }

  public async reject(targetUri?: vscode.Uri): Promise<void> {
    const uri = targetUri ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      return;
    }
    const key = normalizeFsKey(uri);
    const entry = this.baselines.get(key);
    if (!entry) {
      return;
    }

    if (!entry.existedBefore) {
      const openDoc = vscode.workspace.textDocuments.find(
        (d) => normalizeFsKey(d.uri) === key
      );
      if (openDoc && openDoc.isDirty) {
        await openDoc.save();
      }
      const deleteEdit = new vscode.WorkspaceEdit();
      deleteEdit.deleteFile(uri, { ignoreIfNotExists: true });
      await vscode.workspace.applyEdit(deleteEdit);
      await vscode.workspace.fs.delete(uri, { useTrash: false }).then(undefined, () => {});
      this.log(`Rejected newly created file and deleted ${uri.fsPath}`);
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      const fullRange = new vscode.Range(
        doc.positionAt(0),
        doc.positionAt(doc.getText().length)
      );
      const revertEdit = new vscode.WorkspaceEdit();
      revertEdit.replace(uri, fullRange, entry.originalText);
      await vscode.workspace.applyEdit(revertEdit);
      await doc.save();
      this.log(`Rejected edits and reverted ${uri.fsPath}`);
    }

    this.baselines.delete(key);
    this.notifyChanged(uri);
  }

  private syncScmStates(): void {
    const states: vscode.SourceControlResourceState[] = [];
    for (const entry of this.baselines.values()) {
      const baseName = path.basename(entry.uri.fsPath);
      states.push({
        resourceUri: entry.uri,
        command: {
          title: "View Pending Diff",
          command: "vscode.diff",
          arguments: [
            toBaselineUri(entry.uri),
            entry.uri,
            `${baseName} (Cloudroom Baseline ↔ Working Tree)`,
          ],
        },
      });
    }
    this.pendingGroup.resourceStates = states;
    this.scm.count = states.length;
  }

  private log(msg: string): void {
    this.output.appendLine(`[DiffTracker ${new Date().toISOString()}] ${msg}`);
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

interface ResolvedWorkspacePath {
  folder: vscode.WorkspaceFolder;
  fileUri: vscode.Uri;
  relativePath: string;
}

function getPrimaryWorkspaceFolder(): vscode.WorkspaceFolder {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error("No workspace folder is currently open in VS Code.");
  }
  return folder;
}

function resolveRealAncestor(targetPath: string): string {
  let current = targetPath;
  const tailSegments: string[] = [];

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    tailSegments.unshift(path.basename(current));
    current = parent;
  }

  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return tailSegments.length > 0 ? path.join(realBase, ...tailSegments) : realBase;
}

function resolveSafeWorkspaceFile(requestedPath: string): ResolvedWorkspacePath {
  const folder = getPrimaryWorkspaceFolder();
  const trimmed = requestedPath.trim();
  if (!trimmed) {
    throw new PathSecurityError("File path must not be empty.");
  }

  const rootFsPath = path.resolve(folder.uri.fsPath);
  const candidate = path.resolve(rootFsPath, trimmed);
  const rel = path.relative(rootFsPath, candidate);

  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PathSecurityError(
      `Path "${requestedPath}" resolves outside the workspace root.`
    );
  }

  const realRoot = fs.existsSync(rootFsPath) ? fs.realpathSync(rootFsPath) : rootFsPath;
  const realCandidate = resolveRealAncestor(candidate);
  const realRel = path.relative(realRoot, realCandidate);

  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new PathSecurityError(
      `Path "${requestedPath}" escapes the workspace root via symlink.`
    );
  }

  return {
    folder,
    fileUri: vscode.Uri.file(candidate),
    relativePath: rel.split(path.sep).join("/"),
  };
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  const openDoc = vscode.workspace.textDocuments.find(
    (d) => normalizeFsKey(d.uri) === normalizeFsKey(uri)
  );
  if (openDoc) {
    return true;
  }
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    return (stat.type & vscode.FileType.File) !== 0;
  } catch {
    return false;
  }
}

export function collectOpenWorkspaceTabs(): string[] {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const rootFs = folder ? path.resolve(folder.uri.fsPath) : undefined;

  const toRel = (uri: vscode.Uri): string => {
    if (rootFs) {
      const rel = path.relative(rootFs, path.resolve(uri.fsPath));
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        return rel.split(path.sep).join("/");
      }
    }
    return path.basename(uri.fsPath);
  };

  const tabPaths: string[] = [];
  const seen = new Set<string>();
  const tabGroups = vscode.window.tabGroups?.all ?? [];
  for (const group of tabGroups) {
    for (const tab of group.tabs) {
      const input = tab.input as { uri?: vscode.Uri } | undefined;
      if (input && input.uri && input.uri.scheme === "file") {
        const rel = toRel(input.uri);
        if (!seen.has(rel)) {
          seen.add(rel);
          tabPaths.push(rel);
        }
      }
    }
  }

  if (tabPaths.length === 0) {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === "file") {
        const rel = toRel(doc.uri);
        if (!seen.has(rel)) {
          seen.add(rel);
          tabPaths.push(rel);
        }
      }
    }
  }

  return tabPaths;
}

function stripTerminalControlSequences(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

async function waitForShellIntegration(
  term: vscode.Terminal,
  timeoutMs: number
): Promise<vscode.TerminalShellIntegration | undefined> {
  if (term.shellIntegration) {
    return term.shellIntegration;
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sub.dispose();
      resolve(term.shellIntegration);
    }, timeoutMs);

    const sub = vscode.window.onDidChangeTerminalShellIntegration((event) => {
      if (event.terminal === term) {
        clearTimeout(timer);
        sub.dispose();
        resolve(event.shellIntegration);
      }
    });
  });
}

function normalizeMcpAcceptHeader(req: http.IncomingMessage): void {
  const current = req.headers.accept ?? "";
  if (current.includes("application/json") && current.includes("text/event-stream")) {
    return;
  }

  const normalized = "application/json, text/event-stream";
  req.headers.accept = normalized;

  if (Array.isArray(req.rawHeaders)) {
    const filtered: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const key = req.rawHeaders[i];
      const val = req.rawHeaders[i + 1];
      if (key && key.toLowerCase() !== "accept" && val !== undefined) {
        filtered.push(key, val);
      }
    }
    filtered.push("Accept", normalized);
    req.rawHeaders.splice(0, req.rawHeaders.length, ...filtered);
  }
}

function readRequestBody(req: http.IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeded maximum size limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function sendApiError(res: http.ServerResponse, statusCode: number, message: string): void {
  sendJson(res, statusCode, { error: message, message });
}

interface InterceptFileOutcome {
  detached: boolean;
  message: string;
}

interface InterceptTerminalOutcome {
  detached: boolean;
  output: string;
}

export class WorkspaceMcpServer
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private httpServer: http.Server | undefined;
  private boundPort: number | undefined;

  private readonly pendingSnapshots = new Map<string, PendingSnapshot>();
  private readonly fastPathWaiters = new Map<
    string,
    { resolve: (decision: "yes" | "no") => void; timer: NodeJS.Timeout }
  >();
  private readonly inFlightResolutions = new Set<string>();

  private readonly onDidChangePreviewEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.onDidChangePreviewEmitter.event;

  private readonly onDidChangeSnapshotsEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeSnapshots = this.onDidChangeSnapshotsEmitter.event;

  private deferredWakeCallback: DeferredWakeCallback | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly diffTracker: DiffTracker,
    private readonly workspaceState: vscode.Memento,
    private readonly output: vscode.OutputChannel,
    private readonly getExecutionMode: () => ExecutionModeState = () => ({
      mode: "agent",
      codeActive: true,
      gate: "auto",
      activeSessionId: "",
    })
  ) {
    this.restorePersistedSnapshots();
    this.disposables.push(
      this.onDidChangePreviewEmitter,
      this.onDidChangeSnapshotsEmitter,
      vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, this)
    );
  }

  public setDeferredWakeCallback(cb: DeferredWakeCallback): void {
    this.deferredWakeCallback = cb;
  }

  public get port(): number | undefined {
    return this.boundPort;
  }

  public getPendingSnapshot(sessionId: string): PendingSnapshot | undefined {
    if (!sessionId) {
      return undefined;
    }
    return this.pendingSnapshots.get(sessionId);
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    const snapId = uri.authority;
    for (const snap of this.pendingSnapshots.values()) {
      if (snap.id === snapId) {
        if (uri.path.startsWith("/before/")) {
          return snap.beforeText ?? "";
        }
        if (uri.path.startsWith("/proposed/")) {
          return snap.proposedText ?? "";
        }
      }
    }
    return "";
  }

  private restorePersistedSnapshots(): void {
    const stored =
      this.workspaceState.get<Record<string, PendingSnapshot>>(
        PENDING_SNAPSHOTS_STATE_KEY
      ) ?? {};
    for (const [sessionId, snap] of Object.entries(stored)) {
      if (!snap || !snap.id || !sessionId) {
        continue;
      }
      // Any snapshot surviving an extension host restart is now detached from its original HTTP socket
      snap.detached = true;
      if (snap.appliedLocally && snap.syncState === "syncing") {
        snap.syncState = "pending_sync";
      }
      this.pendingSnapshots.set(sessionId, snap);
    }
  }

  private async persistSnapshots(): Promise<void> {
    const obj: Record<string, PendingSnapshot> = {};
    for (const [sessionId, snap] of this.pendingSnapshots.entries()) {
      obj[sessionId] = snap;
    }
    await this.workspaceState.update(PENDING_SNAPSHOTS_STATE_KEY, obj);
    this.onDidChangeSnapshotsEmitter.fire();
  }

  public async openSnapshotPreviewDiff(sessionId: string): Promise<void> {
    const snap = this.pendingSnapshots.get(sessionId);
    if (!snap || (snap.kind !== "edit" && snap.kind !== "write") || !snap.relPath) {
      return;
    }
    const beforeUri = buildPreviewBeforeUri(snap.id, snap.relPath);
    const proposedUri = buildPreviewProposedUri(snap.id, snap.relPath);
    this.onDidChangePreviewEmitter.fire(beforeUri);
    this.onDidChangePreviewEmitter.fire(proposedUri);
    await vscode.commands.executeCommand(
      "vscode.diff",
      beforeUri,
      proposedUri,
      `Proposed: ${snap.relPath} (Yes / No)`,
      { preview: true, preserveFocus: true }
    );
  }

  private async closeSnapshotPreviewDiff(snapshotId: string): Promise<void> {
    const tabGroups = vscode.window.tabGroups;
    if (!tabGroups || typeof tabGroups.close !== "function") {
      return;
    }

    const tabsToClose: vscode.Tab[] = [];
    for (const group of tabGroups.all ?? []) {
      for (const tab of group.tabs) {
        const input = tab.input as
          | { original?: vscode.Uri; modified?: vscode.Uri; uri?: vscode.Uri }
          | undefined;
        const matches =
          (input?.original?.scheme === PREVIEW_SCHEME &&
            input.original.authority === snapshotId) ||
          (input?.modified?.scheme === PREVIEW_SCHEME &&
            input.modified.authority === snapshotId) ||
          (input?.uri?.scheme === PREVIEW_SCHEME && input.uri.authority === snapshotId);
        if (matches) {
          tabsToClose.push(tab);
        }
      }
    }

    if (tabsToClose.length > 0) {
      try {
        await tabGroups.close(tabsToClose, true);
      } catch {
        // Ignore tab close errors if user already closed the preview tab.
      }
    }
  }

  private resolveTargetSessionId(
    explicitSessionId: unknown,
    reqHeaders?: http.IncomingHttpHeaders
  ): string {
    const execState = this.getExecutionMode();
    const headerVal =
      (typeof reqHeaders?.["x-vsc-session-id"] === "string" &&
        reqHeaders["x-vsc-session-id"]) ||
      (typeof reqHeaders?.["x-cloudroom-session-id"] === "string" &&
        reqHeaders["x-cloudroom-session-id"]) ||
      "";
    const candidate = (
      (typeof explicitSessionId === "string" && explicitSessionId.trim()) ||
      headerVal.trim() ||
      execState.activeSessionId ||
      "default-vscode-thread"
    ).trim();

    if (
      !candidate.startsWith("cr_") &&
      execState.activeSessionId === `cr_${candidate}`
    ) {
      return execState.activeSessionId;
    }
    return candidate;
  }

  public async respondToSnapshot(
    sessionId: string,
    decision: "yes" | "no"
  ): Promise<void> {
    const snap = this.pendingSnapshots.get(sessionId);
    if (!snap) {
      return;
    }

    // 1. Fast Path: HTTP caller is still waiting within the 15s window
    const waiter = this.fastPathWaiters.get(sessionId);
    if (waiter && !snap.detached) {
      if (snap.decision) {
        return;
      }
      snap.decision = decision;
      clearTimeout(waiter.timer);
      this.fastPathWaiters.delete(sessionId);
      waiter.resolve(decision);
      return;
    }

    // 2. Detached Path: 15s elapsed (or extension reloaded), apply locally once then wake VPS thread
    await this.processDetachedResolution(sessionId, decision);
  }

  public async retrySnapshotSync(sessionId: string): Promise<void> {
    const snap = this.pendingSnapshots.get(sessionId);
    if (!snap || !snap.detached || !snap.decision) {
      return;
    }
    await this.processDetachedResolution(sessionId, snap.decision);
  }

  private async processDetachedResolution(
    sessionId: string,
    decision: "yes" | "no"
  ): Promise<void> {
    if (this.inFlightResolutions.has(sessionId)) {
      return;
    }
    const snap = this.pendingSnapshots.get(sessionId);
    if (!snap) {
      return;
    }

    this.inFlightResolutions.add(sessionId);
    try {
      // Step 1: Apply (or reject) locally exactly once so retries never double-apply
      if (!snap.appliedLocally) {
        snap.decision = decision;
        await this.closeSnapshotPreviewDiff(snap.id);

        if (decision === "yes") {
          if ((snap.kind === "edit" || snap.kind === "write") && snap.relPath !== undefined) {
            const msg = await this.commitProposedFileState(
              snap.relPath,
              Boolean(snap.existedBefore),
              snap.beforeText ?? "",
              snap.proposedText ?? ""
            );
            snap.localOutput = msg;
          } else if (snap.kind === "terminal" && snap.command) {
            const out = await this.runInHermesTerminal(snap.command);
            snap.localOutput = out;
          }
        } else {
          snap.localOutput = USER_REJECTED_ERROR;
        }

        snap.appliedLocally = true;
        snap.syncState = "syncing";
        snap.syncError = undefined;
        await this.persistSnapshots();
      } else {
        snap.syncState = "syncing";
        snap.syncError = undefined;
        await this.persistSnapshots();
      }

      // Step 2: Recover VPS connection & wake thread memory via sendPrompt
      if (!this.deferredWakeCallback) {
        throw new Error("Cloudroom sidebar controller is not initialized.");
      }

      const followUpMessage = this.buildDeferredFollowUpPrompt(snap);
      await this.deferredWakeCallback(snap.sessionId, followUpMessage);

      // Step 3: Strict discard ONLY AFTER sendPrompt succeeds
      this.pendingSnapshots.delete(sessionId);
      await this.persistSnapshots();
      this.log(
        `Synced deferred ${snap.decision?.toUpperCase()} outcome to thread ${sessionId} and discarded snapshot.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      snap.syncState = "pending_sync";
      snap.syncError = msg;
      await this.persistSnapshots();
      this.log(
        `Deferred snapshot sync failed for ${sessionId} (held in pending_sync): ${msg}`
      );
    } finally {
      this.inFlightResolutions.delete(sessionId);
    }
  }

  private buildDeferredFollowUpPrompt(snap: PendingSnapshot): string {
    const approved = snap.decision === "yes";
    if (snap.kind === "terminal") {
      if (approved) {
        return `[IDE Snapshot Approved: YES] The user approved your pending terminal command \`${
          snap.command ?? ""
        }\` in VS Code.\nExecution output:\n${snap.localOutput ?? "(no output)"}`;
      }
      return `[IDE Snapshot Rejected: NO] The user clicked No on your pending terminal command \`${
        snap.command ?? ""
      }\`. The command was NOT executed and the workspace was left untouched.`;
    }

    if (approved) {
      return `[IDE Snapshot Approved: YES] The user approved your pending ${snap.kind} on "${
        snap.relPath ?? ""
      }" in VS Code (${
        snap.localOutput ?? "applied to live buffer"
      }). You may continue from where you paused.`;
    }
    return `[IDE Snapshot Rejected: NO] The user clicked No on your pending ${snap.kind} for "${
      snap.relPath ?? ""
    }". No files were modified in the workspace.`;
  }

  private launchToastPrompt(snap: PendingSnapshot): void {
    const desc =
      snap.kind === "terminal"
        ? `Cloudroom (${snap.sessionId.slice(0, 11)}): Run terminal command "${(
            snap.command ?? ""
          ).slice(0, 80)}"?`
        : `Cloudroom (${snap.sessionId.slice(0, 11)}): Apply proposed ${snap.kind} to ${
            snap.relPath ?? "file"
          }?`;

    void vscode.window.showInformationMessage(desc, "Yes", "No").then((choice) => {
      if (choice === "Yes") {
        void this.respondToSnapshot(snap.sessionId, "yes");
      } else if (choice === "No") {
        void this.respondToSnapshot(snap.sessionId, "no");
      }
    });
  }

  private async gateFileProposal(
    sessionId: string,
    kind: "edit" | "write",
    proposal: {
      relPath: string;
      existedBefore: boolean;
      beforeText: string;
      proposedText: string;
    }
  ): Promise<InterceptFileOutcome> {
    if (this.pendingSnapshots.has(sessionId)) {
      throw new SnapshotConflictError();
    }

    const execMode = this.getExecutionMode();
    if (execMode.gate === "auto") {
      const message = await this.commitProposedFileState(
        proposal.relPath,
        proposal.existedBefore,
        proposal.beforeText,
        proposal.proposedText
      );
      return { detached: false, message };
    }

    const snap: PendingSnapshot = {
      id: crypto.randomUUID(),
      sessionId,
      kind,
      relPath: proposal.relPath,
      existedBefore: proposal.existedBefore,
      beforeText: proposal.beforeText,
      proposedText: proposal.proposedText,
      detached: false,
      appliedLocally: false,
      syncState: "awaiting_user",
      createdAt: Date.now(),
    };

    this.pendingSnapshots.set(sessionId, snap);
    await this.persistSnapshots();
    await this.openSnapshotPreviewDiff(sessionId);
    this.launchToastPrompt(snap);

    const waitMs = resolveGateWaitMs();
    const outcome = await new Promise<"yes" | "no" | "timeout">((resolve) => {
      const timer = setTimeout(() => {
        this.fastPathWaiters.delete(sessionId);
        resolve("timeout");
      }, waitMs);

      this.fastPathWaiters.set(sessionId, {
        timer,
        resolve: (decision) => resolve(decision),
      });
    });

    if (outcome === "timeout") {
      snap.detached = true;
      await this.persistSnapshots();
      this.log(
        `15s Yes/No gate elapsed for ${sessionId} (${kind} ${proposal.relPath}); holding detached snapshot.`
      );
      return { detached: true, message: DETACHED_PENDING_MESSAGE };
    }

    await this.closeSnapshotPreviewDiff(snap.id);

    if (outcome === "no") {
      this.pendingSnapshots.delete(sessionId);
      await this.persistSnapshots();
      throw new UserRejectedSnapshotError();
    }

    const message = await this.commitProposedFileState(
      proposal.relPath,
      proposal.existedBefore,
      proposal.beforeText,
      proposal.proposedText
    );
    this.pendingSnapshots.delete(sessionId);
    await this.persistSnapshots();
    return { detached: false, message };
  }

  private async gateTerminalProposal(
    sessionId: string,
    command: string
  ): Promise<InterceptTerminalOutcome> {
    if (this.pendingSnapshots.has(sessionId)) {
      throw new SnapshotConflictError();
    }

    const execMode = this.getExecutionMode();
    if (execMode.gate === "auto") {
      const output = await this.runInHermesTerminal(command);
      return { detached: false, output };
    }

    const snap: PendingSnapshot = {
      id: crypto.randomUUID(),
      sessionId,
      kind: "terminal",
      command,
      detached: false,
      appliedLocally: false,
      syncState: "awaiting_user",
      createdAt: Date.now(),
    };

    this.pendingSnapshots.set(sessionId, snap);
    await this.persistSnapshots();
    this.launchToastPrompt(snap);

    const waitMs = resolveGateWaitMs();
    const outcome = await new Promise<"yes" | "no" | "timeout">((resolve) => {
      const timer = setTimeout(() => {
        this.fastPathWaiters.delete(sessionId);
        resolve("timeout");
      }, waitMs);

      this.fastPathWaiters.set(sessionId, {
        timer,
        resolve: (decision) => resolve(decision),
      });
    });

    if (outcome === "timeout") {
      snap.detached = true;
      await this.persistSnapshots();
      this.log(
        `15s Yes/No gate elapsed for ${sessionId} (terminal "${command.slice(
          0,
          60
        )}"); holding detached snapshot.`
      );
      return { detached: true, output: DETACHED_PENDING_MESSAGE };
    }

    if (outcome === "no") {
      this.pendingSnapshots.delete(sessionId);
      await this.persistSnapshots();
      throw new UserRejectedSnapshotError();
    }

    const output = await this.runInHermesTerminal(command);
    this.pendingSnapshots.delete(sessionId);
    await this.persistSnapshots();
    return { detached: false, output };
  }

  public async start(): Promise<number> {
    if (this.httpServer && this.boundPort !== undefined) {
      return this.boundPort;
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as net.AddressInfo | null;
        if (!addr) {
          reject(new Error("Failed to bind embedded MCP/API HTTP server."));
          return;
        }
        resolve(addr.port);
      });
    });

    this.httpServer = server;
    this.boundPort = port;
    this.log(`Embedded Workspace MCP & /api server listening on http://127.0.0.1:${port}/mcp`);
    return port;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname.startsWith("/api/")) {
      await this.handleApiRoute(url.pathname, req, res);
      return;
    }

    if (url.pathname !== "/mcp") {
      sendApiError(res, 404, "Not Found");
      return;
    }

    if (req.method === "GET" || req.method === "DELETE" || req.method !== "POST") {
      this.log(`${req.method ?? "UNKNOWN"} /mcp -> HTTP 405 (Allow: POST)`);
      res.writeHead(405, {
        Allow: "POST",
        "Content-Type": "application/json",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Method not allowed. Use stateless POST /mcp.",
          },
          id: null,
        })
      );
      return;
    }

    normalizeMcpAcceptHeader(req);

    let parsedBody: unknown;
    try {
      const rawBody = await readRequestBody(req);
      parsedBody = rawBody.trim() ? JSON.parse(rawBody) : {};
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`POST /mcp JSON parse error -> HTTP 400: ${msg}`);
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: `Parse error: ${msg}` },
        id: null,
      });
      return;
    }

    const mcpMethod =
      parsedBody && typeof parsedBody === "object" && "method" in parsedBody
        ? String((parsedBody as { method?: unknown }).method ?? "batch")
        : Array.isArray(parsedBody)
        ? "batch"
        : "unknown";

    const mcpServer = this.buildServerInstance(req.headers);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      this.log(`POST /mcp (${mcpMethod}) -> HTTP ${res.statusCode}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`POST /mcp (${mcpMethod}) handler error: ${msg}`);
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: `Internal MCP server error: ${msg}` },
          id: null,
        });
      }
    }
  }

  private async handleApiRoute(
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const allowGet = pathname === "/api/status" || pathname === "/api/diagnostics";
    if (req.method !== "POST" && !(allowGet && req.method === "GET")) {
      res.writeHead(405, {
        Allow: allowGet ? "GET, POST" : "POST",
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify({ error: "Method Not Allowed", message: "Method Not Allowed" }));
      return;
    }

    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        const rawBody = await readRequestBody(req);
        if (rawBody.trim()) {
          const parsed: unknown = JSON.parse(rawBody);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`${req.method} ${pathname} invalid JSON -> HTTP 400: ${msg}`);
        sendApiError(res, 400, `Invalid JSON body: ${msg}`);
        return;
      }
    }

    const execMode = this.getExecutionMode();

    // Strict mode enforcement before dispatching write/edit/terminal routes (never creates snapshots)
    if (
      pathname === "/api/write" ||
      pathname === "/api/edit" ||
      pathname === "/api/terminal"
    ) {
      if (execMode.mode === "chat") {
        this.log(`POST ${pathname} -> HTTP 403 (${CHAT_LOCK_ERROR})`);
        sendApiError(res, 403, CHAT_LOCK_ERROR);
        return;
      }
      if (
        (pathname === "/api/write" || pathname === "/api/edit") &&
        !execMode.codeActive
      ) {
        this.log(`POST ${pathname} -> HTTP 403 (${CODE_LOCK_ERROR})`);
        sendApiError(res, 403, CODE_LOCK_ERROR);
        return;
      }
    }

    const targetSessionId = this.resolveTargetSessionId(body.session_id, req.headers);

    try {
      switch (pathname) {
        case "/api/status": {
          const folder = vscode.workspace.workspaceFolders?.[0];
          const payload = {
            workspaceName: folder ? folder.name : "",
            rootPath: folder ? path.resolve(folder.uri.fsPath) : "",
            mode: execMode.mode,
            codeActive: execMode.codeActive,
            gate: execMode.gate,
            openTabs: collectOpenWorkspaceTabs(),
          };
          this.log(`${req.method} /api/status -> HTTP 200`);
          sendJson(res, 200, payload);
          return;
        }

        case "/api/list": {
          const glob = typeof body.glob === "string" ? body.glob : undefined;
          const output = await this.listWorkspaceFiles(glob);
          this.log(`POST /api/list(glob=${JSON.stringify(glob ?? "**/*")}) -> HTTP 200`);
          sendJson(res, 200, { output });
          return;
        }

        case "/api/read": {
          if (typeof body.path !== "string" || !body.path.trim()) {
            sendApiError(res, 400, 'Missing required string field "path".');
            return;
          }
          const startLine =
            body.start_line !== undefined && body.start_line !== null
              ? Number(body.start_line)
              : undefined;
          const endLine =
            body.end_line !== undefined && body.end_line !== null
              ? Number(body.end_line)
              : undefined;
          if (
            (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) ||
            (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1))
          ) {
            sendApiError(res, 400, "start_line and end_line must be positive integers.");
            return;
          }
          const content = await this.readWorkspaceFile(body.path, startLine, endLine);
          this.log(`POST /api/read(path=${JSON.stringify(body.path)}) -> HTTP 200`);
          sendJson(res, 200, { content });
          return;
        }

        case "/api/write": {
          if (this.pendingSnapshots.has(targetSessionId)) {
            throw new SnapshotConflictError();
          }
          if (typeof body.path !== "string" || !body.path.trim()) {
            sendApiError(res, 400, 'Missing required string field "path".');
            return;
          }
          if (typeof body.content !== "string") {
            sendApiError(res, 400, 'Missing required string field "content".');
            return;
          }
          const proposal = await this.prepareWriteProposal(body.path, body.content);
          const outcome = await this.gateFileProposal(targetSessionId, "write", proposal);
          if (outcome.detached) {
            this.log(
              `POST /api/write(path=${JSON.stringify(body.path)}, session=${targetSessionId}) -> HTTP 200 (pending_snapshot)`
            );
            sendJson(res, 200, {
              status: "pending_snapshot",
              message: outcome.message,
              output: outcome.message,
            });
            return;
          }
          this.log(`POST /api/write(path=${JSON.stringify(body.path)}) -> HTTP 200`);
          sendJson(res, 200, { message: outcome.message });
          return;
        }

        case "/api/edit": {
          if (this.pendingSnapshots.has(targetSessionId)) {
            throw new SnapshotConflictError();
          }
          if (typeof body.path !== "string" || !body.path.trim()) {
            sendApiError(res, 400, 'Missing required string field "path".');
            return;
          }
          if (!Array.isArray(body.edits) || body.edits.length === 0) {
            sendApiError(res, 400, 'Field "edits" must be a non-empty array.');
            return;
          }
          const normalizedEdits: Array<{ old_string: string; new_string: string }> = [];
          for (let i = 0; i < body.edits.length; i++) {
            const item = body.edits[i] as Record<string, unknown> | undefined;
            if (
              !item ||
              typeof item !== "object" ||
              typeof item.old_string !== "string" ||
              typeof item.new_string !== "string"
            ) {
              sendApiError(
                res,
                400,
                `Edit #${i + 1} must contain string fields "old_string" and "new_string".`
              );
              return;
            }
            normalizedEdits.push({
              old_string: item.old_string,
              new_string: item.new_string,
            });
          }

          const proposal = await this.prepareSequentialEditsProposal(
            body.path,
            normalizedEdits
          );
          const outcome = await this.gateFileProposal(targetSessionId, "edit", proposal);
          if (outcome.detached) {
            this.log(
              `POST /api/edit(path=${JSON.stringify(body.path)}, session=${targetSessionId}) -> HTTP 200 (pending_snapshot)`
            );
            sendJson(res, 200, {
              status: "pending_snapshot",
              message: outcome.message,
              output: outcome.message,
            });
            return;
          }
          this.log(
            `POST /api/edit(path=${JSON.stringify(body.path)}, edits=${normalizedEdits.length}) -> HTTP 200`
          );
          sendJson(res, 200, { message: outcome.message });
          return;
        }

        case "/api/diagnostics": {
          const output = this.collectWorkspaceDiagnostics();
          this.log(`${req.method} /api/diagnostics -> HTTP 200`);
          sendJson(res, 200, { output });
          return;
        }

        case "/api/terminal": {
          if (this.pendingSnapshots.has(targetSessionId)) {
            throw new SnapshotConflictError();
          }
          if (typeof body.command !== "string" || !body.command.trim()) {
            sendApiError(res, 400, 'Missing required string field "command".');
            return;
          }
          const outcome = await this.gateTerminalProposal(targetSessionId, body.command);
          if (outcome.detached) {
            this.log(
              `POST /api/terminal(session=${targetSessionId}) -> HTTP 200 (pending_snapshot)`
            );
            sendJson(res, 200, {
              status: "pending_snapshot",
              message: outcome.output,
              output: outcome.output,
            });
            return;
          }
          this.log(`POST /api/terminal(command=${JSON.stringify(body.command)}) -> HTTP 200`);
          sendJson(res, 200, { output: outcome.output });
          return;
        }

        default: {
          sendApiError(res, 404, `Unknown API endpoint: ${pathname}`);
          return;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const statusCode =
        err instanceof SnapshotConflictError
          ? 409
          : err instanceof PathSecurityError || err instanceof UserRejectedSnapshotError
          ? 403
          : err instanceof FileMissingError
          ? 404
          : 400;
      this.log(`${req.method} ${pathname} -> HTTP ${statusCode}: ${msg}`);
      sendApiError(res, statusCode, msg);
    }
  }

  private async listWorkspaceFiles(glob?: string): Promise<string> {
    const folder = getPrimaryWorkspaceFolder();
    const includePattern = new vscode.RelativePattern(
      folder,
      glob && glob.trim() ? glob.trim() : "**/*"
    );
    const uris = await vscode.workspace.findFiles(
      includePattern,
      WORKSPACE_EXCLUDE_GLOB,
      500
    );
    const rootFs = folder.uri.fsPath;
    const relPaths = uris
      .map((u) => path.relative(rootFs, u.fsPath).split(path.sep).join("/"))
      .sort((a, b) => a.localeCompare(b));
    return relPaths.length > 0 ? relPaths.join("\n") : "(no matching files)";
  }

  private async readWorkspaceFile(
    reqPath: string,
    startLine?: number,
    endLine?: number
  ): Promise<string> {
    const { fileUri, relativePath } = resolveSafeWorkspaceFile(reqPath);
    if (!(await fileExists(fileUri))) {
      throw new FileMissingError(`File "${relativePath}" does not exist.`);
    }

    const doc = await vscode.workspace.openTextDocument(fileUri);
    const fullText = doc.getText();

    if (startLine === undefined && endLine === undefined) {
      return fullText;
    }

    const lines = fullText.split(/\r?\n/);
    const startIdx = Math.max(0, (startLine ?? 1) - 1);
    const endIdx = endLine !== undefined ? Math.min(lines.length, endLine) : lines.length;
    return startIdx < endIdx ? lines.slice(startIdx, endIdx).join("\n") : "";
  }

  private async prepareWriteProposal(
    reqPath: string,
    content: string
  ): Promise<{
    relPath: string;
    existedBefore: boolean;
    beforeText: string;
    proposedText: string;
  }> {
    const { fileUri, relativePath } = resolveSafeWorkspaceFile(reqPath);
    const exists = await fileExists(fileUri);
    const beforeText = exists
      ? (await vscode.workspace.openTextDocument(fileUri)).getText()
      : "";
    return {
      relPath: relativePath,
      existedBefore: exists,
      beforeText,
      proposedText: content,
    };
  }

  private async prepareSequentialEditsProposal(
    reqPath: string,
    edits: Array<{ old_string: string; new_string: string }>
  ): Promise<{
    relPath: string;
    existedBefore: boolean;
    beforeText: string;
    proposedText: string;
  }> {
    const { fileUri, relativePath } = resolveSafeWorkspaceFile(reqPath);
    if (!(await fileExists(fileUri))) {
      throw new FileMissingError(`File "${relativePath}" does not exist.`);
    }

    const doc = await vscode.workspace.openTextDocument(fileUri);
    const beforeText = doc.getText();

    let simText = beforeText;
    for (let i = 0; i < edits.length; i++) {
      const { old_string, new_string } = edits[i];
      if (old_string === "") {
        if (simText !== "") {
          throw new Error(
            `Edit #${i + 1}: old_string cannot be empty when "${relativePath}" is non-empty.`
          );
        }
        simText = new_string;
      } else {
        const idx = simText.indexOf(old_string);
        if (idx === -1) {
          throw new Error(`Edit #${i + 1}: old_string was not found in "${relativePath}".`);
        }
        simText =
          simText.slice(0, idx) + new_string + simText.slice(idx + old_string.length);
      }
    }

    return {
      relPath: relativePath,
      existedBefore: true,
      beforeText,
      proposedText: simText,
    };
  }

  private async commitProposedFileState(
    reqPath: string,
    existedBefore: boolean,
    beforeText: string,
    proposedText: string
  ): Promise<string> {
    const { fileUri, relativePath } = resolveSafeWorkspaceFile(reqPath);
    const currentlyExists = await fileExists(fileUri);

    this.diffTracker.trackBeforeEdit(
      fileUri,
      existedBefore ? beforeText : "",
      existedBefore
    );

    if (!currentlyExists) {
      const createEdit = new vscode.WorkspaceEdit();
      createEdit.createFile(fileUri, { overwrite: false, ignoreIfExists: true });
      const createdOk = await vscode.workspace.applyEdit(createEdit);
      if (!createdOk) {
        throw new Error(`Failed to create file "${relativePath}".`);
      }

      const doc = await vscode.workspace.openTextDocument(fileUri);
      if (proposedText.length > 0) {
        const insertEdit = new vscode.WorkspaceEdit();
        insertEdit.insert(fileUri, new vscode.Position(0, 0), proposedText);
        const insertedOk = await vscode.workspace.applyEdit(insertEdit);
        if (!insertedOk) {
          throw new Error(`Failed to write content into newly created "${relativePath}".`);
        }
      }

      await vscode.window.showTextDocument(doc, {
        preserveFocus: true,
        preview: false,
      });
      this.diffTracker.notifyChanged(fileUri);

      return `Created ${relativePath} (${proposedText.length} chars) with inline Accept/Reject controls.`;
    }

    const doc = await vscode.workspace.openTextDocument(fileUri);
    const currentText = doc.getText();
    const fullRange = new vscode.Range(
      doc.positionAt(0),
      doc.positionAt(currentText.length)
    );
    const replaceEdit = new vscode.WorkspaceEdit();
    replaceEdit.replace(fileUri, fullRange, proposedText);
    const ok = await vscode.workspace.applyEdit(replaceEdit);
    if (!ok) {
      throw new Error(`Failed to apply changes to "${relativePath}".`);
    }

    await vscode.window.showTextDocument(doc, {
      preserveFocus: true,
      preview: false,
    });
    this.diffTracker.notifyChanged(fileUri);

    return `${existedBefore ? "Updated" : "Created"} ${relativePath} (${
      proposedText.length
    } chars) with inline Accept/Reject controls.`;
  }

  private collectWorkspaceDiagnostics(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const rootFs = folder ? path.resolve(folder.uri.fsPath) : undefined;
    const allDiags = vscode.languages.getDiagnostics();
    const formatted: string[] = [];

    for (const [uri, diagnostics] of allDiags) {
      if (uri.scheme !== "file") {
        continue;
      }

      let relPath = uri.fsPath;
      if (rootFs) {
        const rel = path.relative(rootFs, path.resolve(uri.fsPath));
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          continue;
        }
        relPath = rel.split(path.sep).join("/");
      }

      for (const diag of diagnostics) {
        if (
          diag.severity !== vscode.DiagnosticSeverity.Error &&
          diag.severity !== vscode.DiagnosticSeverity.Warning
        ) {
          continue;
        }
        const sevLabel =
          diag.severity === vscode.DiagnosticSeverity.Error ? "Error" : "Warning";
        const line = diag.range.start.line + 1;
        const cleanMessage = diag.message.replace(/\r?\n/g, " ");
        formatted.push(`${relPath}:${line}: [${sevLabel}] ${cleanMessage}`);
      }
    }

    return formatted.length > 0 ? formatted.join("\n") : "No errors or warnings.";
  }

  private async runInHermesTerminal(command: string): Promise<string> {
    let isNew = false;
    let term = vscode.window.terminals.find(
      (t) => t.name === "Hermes" && t.exitStatus === undefined
    );
    if (!term) {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri;
      term = vscode.window.createTerminal({ name: "Hermes", cwd });
      isNew = true;
    }

    term.show(true);

    const shellIntegration = isNew
      ? await waitForShellIntegration(term, 2_000)
      : term.shellIntegration;

    if (!shellIntegration) {
      term.sendText(command, true);
      return 'Sent command to "Hermes" terminal (shell integration unavailable; inspect terminal panel for output).';
    }

    const execution = shellIntegration.executeCommand(command);
    const stream = execution.read();

    let exitCode: number | undefined;
    let endDisposable: vscode.Disposable | undefined;
    const endPromise = new Promise<void>((resolve) => {
      endDisposable = vscode.window.onDidEndTerminalShellExecution((event) => {
        if (event.execution === execution) {
          exitCode = event.exitCode;
          resolve();
        }
      });
    });

    const chunks: string[] = [];
    let totalChars = 0;
    const maxChars = 64 * 1024;
    let timedOut = false;

    const readLoop = (async () => {
      for await (const data of stream) {
        if (totalChars < maxChars) {
          chunks.push(data);
          totalChars += data.length;
        }
      }
    })();

    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timeoutHandle = setTimeout(() => resolve("timeout"), 30_000);
    });

    try {
      const winner = await Promise.race([
        Promise.all([readLoop, endPromise]).then(() => "done" as const),
        readLoop.then(() => "stream_done" as const),
        timeoutPromise,
      ]);
      if (winner === "timeout") {
        timedOut = true;
      }
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      endDisposable?.dispose();
    }

    const cleanedOutput = stripTerminalControlSequences(chunks.join("")).trim();
    const footerParts: string[] = [];
    if (timedOut) {
      footerParts.push('[Timed out after 30s; command continues in "Hermes" terminal]');
    } else if (exitCode !== undefined) {
      footerParts.push(`[Exit code: ${exitCode}]`);
    }
    if (totalChars >= maxChars) {
      footerParts.push("[Output truncated at 64KB]");
    }

    const combined = [cleanedOutput, ...footerParts].filter(Boolean).join("\n");
    return combined || "(command completed with no output)";
  }

  private buildServerInstance(reqHeaders?: http.IncomingHttpHeaders): McpServer {
    const server = new McpServer({
      name: "cloudroom-vscode-workspace",
      version: "0.1.0",
    });

    server.registerTool(
      "workspace_list_files",
      {
        description:
          "List files in the active VS Code workspace (capped at 500 results, excluding build/vcs folders).",
        inputSchema: {
          glob: z
            .string()
            .optional()
            .describe("Optional glob pattern relative to workspace root (default: **/*)"),
        },
      },
      async ({ glob }) => {
        this.log(`Tool call: workspace_list_files(glob=${JSON.stringify(glob ?? "**/*")})`);
        try {
          const text = await this.listWorkspaceFiles(glob);
          return { content: [{ type: "text" as const, text }] };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`workspace_list_files error: ${msg}`);
          return { isError: true, content: [{ type: "text" as const, text: msg }] };
        }
      }
    );

    server.registerTool(
      "workspace_read_file",
      {
        description:
          "Read a file from the active VS Code workspace (reflecting unsaved open editor buffers) with optional 1-based line slicing.",
        inputSchema: {
          path: z.string().describe("Workspace-relative file path"),
          start_line: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("Optional 1-based inclusive start line"),
          end_line: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("Optional 1-based inclusive end line"),
        },
      },
      async ({ path: reqPath, start_line, end_line }) => {
        this.log(
          `Tool call: workspace_read_file(path=${JSON.stringify(reqPath)}, start_line=${
            start_line ?? "all"
          }, end_line=${end_line ?? "all"})`
        );
        try {
          const text = await this.readWorkspaceFile(reqPath, start_line, end_line);
          return { content: [{ type: "text" as const, text }] };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`workspace_read_file error: ${msg}`);
          return { isError: true, content: [{ type: "text" as const, text: msg }] };
        }
      }
    );

    server.registerTool(
      "workspace_edit_file",
      {
        description:
          "Edit an existing workspace file or create a new file in VS Code's live buffer with inline Accept/Reject review.",
        inputSchema: {
          path: z.string().describe("Workspace-relative file path"),
          old_string: z.string().describe("Exact string to replace in the file"),
          new_string: z.string().describe("Replacement string (or full initial content on create)"),
          create_if_missing: z
            .boolean()
            .optional()
            .describe("Create the file if it does not yet exist"),
          session_id: z
            .string()
            .optional()
            .describe("Optional Cloudroom session ID for thread-scoped snapshot gating"),
        },
      },
      async ({ path: reqPath, old_string, new_string, create_if_missing, session_id }) => {
        const execMode = this.getExecutionMode();
        this.log(
          `Tool call: workspace_edit_file(path=${JSON.stringify(reqPath)}, create_if_missing=${Boolean(
            create_if_missing
          )}, mode=${execMode.mode}, codeActive=${execMode.codeActive}, gate=${execMode.gate})`
        );
        if (execMode.mode === "chat") {
          return {
            isError: true,
            content: [{ type: "text" as const, text: CHAT_LOCK_ERROR }],
          };
        }
        if (!execMode.codeActive) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: CODE_LOCK_ERROR }],
          };
        }

        const targetSessionId = this.resolveTargetSessionId(session_id, reqHeaders);

        try {
          if (this.pendingSnapshots.has(targetSessionId)) {
            throw new SnapshotConflictError();
          }

          const { fileUri, relativePath } = resolveSafeWorkspaceFile(reqPath);
          const exists = await fileExists(fileUri);

          if (!exists) {
            if (!create_if_missing) {
              return {
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text: `File "${relativePath}" does not exist. Pass create_if_missing: true to create it.`,
                  },
                ],
              };
            }
            const proposal = await this.prepareWriteProposal(reqPath, new_string);
            const outcome = await this.gateFileProposal(targetSessionId, "write", proposal);
            return { content: [{ type: "text" as const, text: outcome.message }] };
          }

          const proposal = await this.prepareSequentialEditsProposal(reqPath, [
            { old_string, new_string },
          ]);
          const outcome = await this.gateFileProposal(targetSessionId, "edit", proposal);
          return { content: [{ type: "text" as const, text: outcome.message }] };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`workspace_edit_file error: ${msg}`);
          return { isError: true, content: [{ type: "text" as const, text: msg }] };
        }
      }
    );

    server.registerTool(
      "workspace_diagnostics",
      {
        description:
          "Return current VS Code workspace errors and warnings formatted as relativePath:line: [Error|Warning] message.",
        inputSchema: {},
      },
      async () => {
        this.log("Tool call: workspace_diagnostics()");
        try {
          const text = this.collectWorkspaceDiagnostics();
          return { content: [{ type: "text" as const, text }] };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`workspace_diagnostics error: ${msg}`);
          return { isError: true, content: [{ type: "text" as const, text: msg }] };
        }
      }
    );

    server.registerTool(
      "workspace_run_terminal",
      {
        description:
          'Run a shell command in the reusable "Hermes" VS Code terminal using shell integration when available.',
        inputSchema: {
          command: z.string().describe("Shell command line to execute"),
          session_id: z
            .string()
            .optional()
            .describe("Optional Cloudroom session ID for thread-scoped snapshot gating"),
        },
      },
      async ({ command, session_id }) => {
        const execMode = this.getExecutionMode();
        this.log(
          `Tool call: workspace_run_terminal(command=${JSON.stringify(command)}, mode=${
            execMode.mode
          }, codeActive=${execMode.codeActive}, gate=${execMode.gate})`
        );
        if (execMode.mode === "chat") {
          return {
            isError: true,
            content: [{ type: "text" as const, text: CHAT_LOCK_ERROR }],
          };
        }

        const targetSessionId = this.resolveTargetSessionId(session_id, reqHeaders);

        try {
          const outcome = await this.gateTerminalProposal(targetSessionId, command);
          return { content: [{ type: "text" as const, text: outcome.output }] };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`workspace_run_terminal error: ${msg}`);
          return { isError: true, content: [{ type: "text" as const, text: msg }] };
        }
      }
    );

    return server;
  }

  public async stop(): Promise<void> {
    const server = this.httpServer;
    this.httpServer = undefined;
    this.boundPort = undefined;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private log(msg: string): void {
    this.output.appendLine(`[MCP ${new Date().toISOString()}] ${msg}`);
  }

  public dispose(): void {
    for (const waiter of this.fastPathWaiters.values()) {
      clearTimeout(waiter.timer);
    }
    this.fastPathWaiters.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
    void this.stop();
  }
}
