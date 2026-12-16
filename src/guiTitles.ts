import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionSummary } from "./cloudroomClient";

export type SessionScope = "all" | "vscode";

export interface StoredThreadTitle {
  title: string;
  updatedAt: number;
  explicitOverride?: boolean;
  isVscodeThread?: boolean;
}

export interface GuiThreadRecord {
  sessionId: string;
  title: string;
  updatedAt: number;
  workspace?: string;
}

export interface ResolvedSessionMeta {
  sessionId: string;
  title: string;
  isVscode: boolean;
}

const GLOBAL_STATE_KEY = "cloudroom.threadTitles.v1";

export function stripIdeContextHeader(raw: string): string {
  return raw.replace(/^<ide_code_context>[\s\S]*?<\/ide_code_context>\s*/i, "").trim();
}

export function normalizeBareSessionId(sessionId: string): string {
  return sessionId.startsWith("cr_") ? sessionId.slice(3) : sessionId;
}

export function normalizeCrSessionId(idOrBare: string): string {
  const trimmed = idOrBare.trim();
  if (!trimmed) {
    return "";
  }
  return trimmed.startsWith("cr_") ? trimmed : `cr_${trimmed}`;
}

export function cleanSingleLineTitle(raw: string, maxLen = 64): string {
  const withoutHeader = stripIdeContextHeader(raw);
  for (const rawLine of withoutHeader.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+/g, " ").trim();
    if (!line) {
      continue;
    }
    return line.length > maxLen ? `${line.slice(0, maxLen - 1).trimEnd()}…` : line;
  }
  return "";
}

function normalizeTimestampMs(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e11 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 0;
}

function execFileSafe(
  bin: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as unknown as { code?: unknown }).code === "number"
            ? (err as unknown as { code: number }).code
            : err
            ? 1
            : 0;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? (err ? err.message : ""),
          exitCode: code,
        });
      }
    );
  });
}

function collectDataFiles(
  rootDir: string,
  maxDepth = 3
): { dbFiles: string[]; jsonFiles: string[] } {
  const dbFiles: string[] = [];
  const jsonFiles: string[] = [];

  const skipDirs = new Set([
    "caller-proofs",
    "chat-file-copies",
    "logs",
    "plugins",
    "plugin-host-artifacts",
    "skills-generated",
    ".cloudroom-tmp",
    "node_modules",
  ]);

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (
        lower.startsWith("auth") ||
        lower.includes("secret") ||
        lower.includes("token-telemetry") ||
        lower.endsWith(".lock")
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) {
          walk(fullPath, depth + 1);
        }
      } else if (entry.isFile()) {
        if (lower.endsWith(".db") || lower.endsWith(".sqlite") || lower.endsWith(".sqlite3")) {
          dbFiles.push(fullPath);
        } else if (lower.endsWith(".json")) {
          jsonFiles.push(fullPath);
        }
      }
    }
  };

  walk(rootDir, 0);
  return { dbFiles, jsonFiles };
}

const PYTHON_SQLITE_EXTRACTOR = `
import json, sqlite3, sys

results = []
thr_map = {}

for db_path in sys.argv[1:]:
    con = None
    for uri in (f"file:{db_path}?mode=ro", f"file:{db_path}?mode=ro&immutable=1"):
        try:
            con = sqlite3.connect(uri, uri=True, timeout=1.5)
            con.row_factory = sqlite3.Row
            con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchall()
            break
        except Exception:
            if con:
                try:
                    con.close()
                except Exception:
                    pass
            con = None
    if not con:
        continue
    try:
        tables = {
            r[0]
            for r in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        if "cloudroom_threads" in tables and "threads" in tables:
            t_cols = {
                r[1] for r in con.execute("PRAGMA table_info('threads')").fetchall()
            }
            ct_cols = {
                r[1]
                for r in con.execute("PRAGMA table_info('cloudroom_threads')").fetchall()
            }
            title_expr = (
                "COALESCE(NULLIF(TRIM(t.title), ''), NULLIF(TRIM(t.title_fallback), ''))"
                if "title_fallback" in t_cols
                else "NULLIF(TRIM(t.title), '')"
            )
            ws_expr = "ct.last_workspace" if "last_workspace" in ct_cols else "NULL"
            del_clause = "WHERE t.deleted_at IS NULL" if "deleted_at" in t_cols else ""
            upd_expr = (
                "COALESCE(t.updated_at, t.created_at, 0)"
                if "updated_at" in t_cols and "created_at" in t_cols
                else ("COALESCE(t.updated_at, 0)" if "updated_at" in t_cols else "0")
            )
            q = f"""
                SELECT
                    ct.thread_id AS thread_id,
                    ct.session_id AS session_id,
                    ct.start_request_id AS start_request_id,
                    {title_expr} AS resolved_title,
                    {upd_expr} AS updated_at,
                    {ws_expr} AS workspace
                FROM cloudroom_threads ct
                JOIN threads t ON t.id = ct.thread_id
                {del_clause}
            """
            for row in con.execute(q).fetchall():
                sid = row["session_id"] or (
                    f"cr_{row['start_request_id']}" if row["start_request_id"] else ""
                )
                tid = row["thread_id"] or ""
                if tid and sid:
                    thr_map[tid] = sid
                if sid:
                    results.append(
                        {
                            "sessionId": sid,
                            "requestId": row["start_request_id"] or "",
                            "threadId": tid,
                            "title": row["resolved_title"] or "",
                            "updatedAt": row["updated_at"] or 0,
                            "workspace": row["workspace"] or "",
                        }
                    )
        else:
            for tbl in tables:
                if tbl.startswith("sqlite_") or "fts" in tbl or "trigram" in tbl:
                    continue
                cols = {
                    r[1] for r in con.execute(f"PRAGMA table_info('{tbl}')").fetchall()
                }
                id_col = next(
                    (c for c in ("session_id", "start_request_id", "id") if c in cols),
                    None,
                )
                title_col = next(
                    (c for c in ("title", "title_fallback", "name") if c in cols), None
                )
                if not id_col or not title_col:
                    continue
                upd_col = next(
                    (c for c in ("updated_at", "updatedAt", "created_at") if c in cols),
                    None,
                )
                upd_sel = f'"{upd_col}"' if upd_col else "0"
                for row in con.execute(
                    f'SELECT "{id_col}" AS sid, "{title_col}" AS ttl, {upd_sel} AS upd FROM "{tbl}" LIMIT 500'
                ).fetchall():
                    if row["sid"] and row["ttl"]:
                        results.append(
                            {
                                "sessionId": str(row["sid"]),
                                "requestId": "",
                                "threadId": "",
                                "title": str(row["ttl"]),
                                "updatedAt": row["upd"] or 0,
                                "workspace": "",
                            }
                        )
    except Exception:
        pass
    finally:
        try:
            con.close()
        except Exception:
            pass

print(json.dumps({"records": results, "thrMap": thr_map}))
`;

function scanSqliteBinaryStringsFallback(
  dbFiles: string[],
  upsert: (rec: GuiThreadRecord) => void
): void {
  for (const dbFile of dbFiles) {
    for (const candidate of [dbFile, `${dbFile}-wal`]) {
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024) {
          continue;
        }
        const raw = fs.readFileSync(candidate, "latin1");
        const regex = /(cr_[A-Za-z0-9_-]{6,64})/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(raw)) !== null) {
          const sid = match[1];
          const windowSlice = raw.slice(
            Math.max(0, match.index - 220),
            Math.min(raw.length, match.index + 260)
          );
          const printable = windowSlice
            .split(/[\x00-\x1f\x7f-\xff]+/)
            .map((s) => s.trim())
            .filter(
              (s) =>
                s.length >= 4 &&
                s.length <= 100 &&
                !s.startsWith("cr_") &&
                !s.startsWith("thr_") &&
                !s.startsWith("http") &&
                /[A-Za-z]{3}/.test(s) &&
                s.includes(" ")
            );
          if (printable.length > 0) {
            upsert({
              sessionId: sid,
              title: cleanSingleLineTitle(printable[0]),
              updatedAt: 1,
            });
          }
        }
      } catch {
        // Ignore unreadable DB files in fallback path.
      }
    }
  }
}

export class ThreadTitleManager {
  private readonly streamTitleCache = new Map<string, string>();
  private readonly cloudroomDataDir: string;

  constructor(
    private readonly globalState: vscode.Memento,
    private readonly output: vscode.OutputChannel,
    customDataDir?: string
  ) {
    this.cloudroomDataDir =
      customDataDir ??
      path.join(os.homedir(), ".local", "share", "humai-harness", "cloudroom-data");
  }

  private getStoredMap(): Record<string, StoredThreadTitle> {
    return {
      ...(this.globalState.get<Record<string, StoredThreadTitle>>(GLOBAL_STATE_KEY) ?? {}),
    };
  }

  public getStoredEntry(sessionId: string): StoredThreadTitle | undefined {
    const map = this.getStoredMap();
    const crKey = normalizeCrSessionId(sessionId);
    const bareKey = normalizeBareSessionId(sessionId);
    return map[crKey] ?? map[bareKey];
  }

  public async recordCreatedVscodeThread(
    sessionId: string,
    requestId: string,
    title: string
  ): Promise<void> {
    const cleaned = cleanSingleLineTitle(title, 80) || title.trim();
    if (!cleaned) {
      return;
    }
    const map = this.getStoredMap();
    const entry: StoredThreadTitle = {
      title: cleaned,
      updatedAt: Date.now(),
      explicitOverride: false,
      isVscodeThread: true,
    };
    map[normalizeCrSessionId(sessionId)] = entry;
    if (requestId) {
      map[normalizeCrSessionId(requestId)] = entry;
    }
    await this.globalState.update(GLOBAL_STATE_KEY, map);
  }

  public async renameThread(sessionId: string, newTitle: string): Promise<void> {
    const cleaned = cleanSingleLineTitle(newTitle, 80);
    if (!cleaned) {
      return;
    }
    const map = this.getStoredMap();
    const crKey = normalizeCrSessionId(sessionId);
    const prev = map[crKey] ?? map[normalizeBareSessionId(sessionId)];
    map[crKey] = {
      title: cleaned,
      updatedAt: Date.now(),
      explicitOverride: true,
      isVscodeThread: prev?.isVscodeThread ?? crKey.startsWith("cr_vscode-"),
    };
    await this.globalState.update(GLOBAL_STATE_KEY, map);
    this.log(`Renamed thread ${crKey} -> "${cleaned}" in VS Code globalState.`);
  }

  public computeNextVscodeThreadDefaults(existingSessions: SessionSummary[]): {
    defaultTitle: string;
    index: number;
  } {
    const usedNumbers = new Set<number>();
    const map = this.getStoredMap();

    for (const s of existingSessions) {
      const m = /^cr_vscode-(?:working-)?(\d+)/i.exec(s.session_id);
      if (m) {
        usedNumbers.add(Number.parseInt(m[1], 10));
      }
    }

    for (const [key, entry] of Object.entries(map)) {
      const keyMatch = /^cr_vscode-(?:working-)?(\d+)/i.exec(key);
      if (keyMatch) {
        usedNumbers.add(Number.parseInt(keyMatch[1], 10));
      }
      const titleMatch = /^VSCode Working Thread\s+(\d+)$/i.exec(entry.title.trim());
      if (titleMatch) {
        usedNumbers.add(Number.parseInt(titleMatch[1], 10));
      }
    }

    let idx = 1;
    while (usedNumbers.has(idx)) {
      idx += 1;
    }
    const padded = String(idx).padStart(2, "0");
    return {
      defaultTitle: `VSCode Working Thread ${padded}`,
      index: idx,
    };
  }

  public buildReadableVscodeRequestId(
    chosenTitle: string,
    fallbackIndex: number,
    existingSessions: SessionSummary[]
  ): string {
    const existingCrIds = new Set<string>(
      existingSessions.map((s) => normalizeCrSessionId(s.session_id))
    );
    for (const key of Object.keys(this.getStoredMap())) {
      existingCrIds.add(normalizeCrSessionId(key));
    }

    const defaultMatch = /^VSCode\s+Working\s+Thread\s+(\d+)$/i.exec(chosenTitle.trim());
    let baseSlug: string;
    let num = fallbackIndex;

    if (defaultMatch) {
      num = Number.parseInt(defaultMatch[1], 10) || fallbackIndex;
      baseSlug = "vscode-working";
    } else {
      const slug = chosenTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .replace(/^vscode-/, "")
        .slice(0, 28)
        .replace(/-+$/g, "");
      baseSlug = slug ? `vscode-${slug}` : "vscode-working";
    }

    let candidate = defaultMatch
      ? `${baseSlug}-${String(num).padStart(2, "0")}`
      : baseSlug;

    while (existingCrIds.has(`cr_${candidate}`)) {
      num += 1;
      candidate = `${baseSlug}-${String(num).padStart(2, "0")}`;
    }

    return candidate;
  }

  public async loadGuiTitles(): Promise<Map<string, GuiThreadRecord>> {
    const byCrId = new Map<string, GuiThreadRecord>();
    const thrToCr = new Map<string, string>();

    const upsert = (rec: GuiThreadRecord) => {
      const crId = normalizeCrSessionId(rec.sessionId);
      if (!crId) {
        return;
      }
      const cleanedTitle = rec.title ? cleanSingleLineTitle(rec.title) : "";
      const prev = byCrId.get(crId);
      if (!prev) {
        byCrId.set(crId, {
          sessionId: crId,
          title: cleanedTitle,
          updatedAt: rec.updatedAt,
          workspace: rec.workspace,
        });
        return;
      }

      const nextTitle =
        cleanedTitle && (!prev.title || rec.updatedAt >= prev.updatedAt)
          ? cleanedTitle
          : prev.title;
      const nextUpdated = Math.max(prev.updatedAt, rec.updatedAt);
      const nextWorkspace = rec.workspace || prev.workspace;
      byCrId.set(crId, {
        sessionId: crId,
        title: nextTitle,
        updatedAt: nextUpdated,
        workspace: nextWorkspace,
      });
    };

    if (fs.existsSync(this.cloudroomDataDir)) {
      const { dbFiles, jsonFiles } = collectDataFiles(this.cloudroomDataDir, 3);

      // 1a. Parse JSON metadata files (including cloudroom-thread-state.json)
      for (const jsonPath of jsonFiles) {
        try {
          const stat = fs.statSync(jsonPath);
          if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
            continue;
          }
          const parsed: unknown = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
          this.harvestJsonNode(parsed, thrToCr, upsert);
        } catch {
          // Ignore malformed or locked JSON files.
        }
      }

      // 1b. Read WAL-safe SQLite .db files via python3 (with pure-Node binary string fallback)
      if (dbFiles.length > 0) {
        const pyRes = await execFileSafe(
          "python3",
          ["-c", PYTHON_SQLITE_EXTRACTOR, ...dbFiles],
          4_000
        );
        if (pyRes.exitCode === 0 && pyRes.stdout.trim()) {
          try {
            const payload = JSON.parse(pyRes.stdout) as {
              records?: Array<{
                sessionId?: string;
                requestId?: string;
                threadId?: string;
                title?: string;
                updatedAt?: unknown;
                workspace?: string;
              }>;
              thrMap?: Record<string, string>;
            };
            if (payload.thrMap) {
              for (const [tid, sid] of Object.entries(payload.thrMap)) {
                if (tid && sid) {
                  thrToCr.set(tid, normalizeCrSessionId(sid));
                }
              }
            }
            for (const row of payload.records ?? []) {
              const sid = row.sessionId || (row.requestId ? `cr_${row.requestId}` : "");
              if (!sid) {
                continue;
              }
              upsert({
                sessionId: sid,
                title: row.title ?? "",
                updatedAt: normalizeTimestampMs(row.updatedAt),
                workspace: row.workspace || undefined,
              });
            }
          } catch {
            scanSqliteBinaryStringsFallback(dbFiles, upsert);
          }
        } else {
          scanSqliteBinaryStringsFallback(dbFiles, upsert);
        }
      }
    }

    // 1c. Also query `room-cli thread list --include-archived --json` if room-cli is in PATH
    const cliRes = await execFileSafe(
      "room-cli",
      ["thread", "list", "--include-archived", "--json"],
      3_000
    );
    if (cliRes.exitCode === 0 && cliRes.stdout.trim()) {
      try {
        const cliData: unknown = JSON.parse(cliRes.stdout);
        this.harvestJsonNode(cliData, thrToCr, upsert);
      } catch {
        // Ignore non-JSON CLI output.
      }
    }

    return byCrId;
  }

  private harvestJsonNode(
    node: unknown,
    thrToCr: Map<string, string>,
    upsert: (rec: GuiThreadRecord) => void
  ): void {
    if (!node || typeof node !== "object") {
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        this.harvestJsonNode(item, thrToCr, upsert);
      }
      return;
    }

    const obj = node as Record<string, unknown>;

    // Handle map keyed by thr_* -> { session: "cr_*" }
    for (const [k, v] of Object.entries(obj)) {
      if (k.startsWith("thr_") && v && typeof v === "object" && !Array.isArray(v)) {
        const rec = v as Record<string, unknown>;
        const sess =
          (typeof rec.session === "string" && rec.session) ||
          (typeof rec.session_id === "string" && rec.session_id) ||
          (typeof rec.sessionId === "string" && rec.sessionId);
        if (sess) {
          thrToCr.set(k, normalizeCrSessionId(sess));
        }
      }
    }

    const rawThreadId =
      (typeof obj.thread_id === "string" && obj.thread_id) ||
      (typeof obj.threadId === "string" && obj.threadId) ||
      (typeof obj.id === "string" && obj.id.startsWith("thr_") ? obj.id : "");

    const rawSessionId =
      (typeof obj.session_id === "string" && obj.session_id) ||
      (typeof obj.sessionId === "string" && obj.sessionId) ||
      (typeof obj.session === "string" && obj.session.startsWith("cr_") ? obj.session : "") ||
      (typeof obj.start_request_id === "string" && obj.start_request_id
        ? `cr_${obj.start_request_id}`
        : "") ||
      (typeof obj.startRequestId === "string" && obj.startRequestId
        ? `cr_${obj.startRequestId}`
        : "") ||
      (typeof obj.id === "string" && obj.id.startsWith("cr_") ? obj.id : "") ||
      (rawThreadId ? thrToCr.get(rawThreadId) ?? "" : "");

    if (rawThreadId && rawSessionId) {
      thrToCr.set(rawThreadId, normalizeCrSessionId(rawSessionId));
    }

    const rawTitle =
      (typeof obj.title === "string" && obj.title.trim()) ||
      (typeof obj.title_fallback === "string" && obj.title_fallback.trim()) ||
      (typeof obj.titleFallback === "string" && obj.titleFallback.trim()) ||
      "";

    if (rawSessionId && rawTitle) {
      const updated = normalizeTimestampMs(
        obj.updated_at ?? obj.updatedAt ?? obj.latest_attention_at ?? obj.created_at ?? obj.createdAt
      );
      const workspace =
        typeof obj.workspace === "string"
          ? obj.workspace
          : typeof obj.last_workspace === "string"
          ? obj.last_workspace
          : undefined;
      upsert({
        sessionId: rawSessionId,
        title: rawTitle,
        updatedAt: updated,
        workspace,
      });
    }

    for (const childKey of ["threads", "items", "sessions", "data", "results"]) {
      if (obj[childKey] && typeof obj[childKey] === "object") {
        this.harvestJsonNode(obj[childKey], thrToCr, upsert);
      }
    }
  }

  public cacheStreamTitle(sessionId: string, promptText: string): void {
    const cleaned = cleanSingleLineTitle(promptText);
    if (cleaned) {
      this.streamTitleCache.set(normalizeCrSessionId(sessionId), cleaned);
    }
  }

  public async resolveSessions(
    sessions: SessionSummary[],
    peekFirstPrompt: (sessionId: string) => Promise<string | undefined>
  ): Promise<Map<string, ResolvedSessionMeta>> {
    const guiMap = await this.loadGuiTitles();
    const storedMap = this.getStoredMap();
    const resolved = new Map<string, ResolvedSessionMeta>();
    const missingStreamSessions: SessionSummary[] = [];

    for (const s of sessions) {
      const crId = normalizeCrSessionId(s.session_id);
      const bareId = normalizeBareSessionId(s.session_id);
      const guiEntry = guiMap.get(crId);
      const vsEntry = storedMap[crId] ?? storedMap[bareId];

      let chosenTitle = "";
      if (vsEntry?.explicitOverride && vsEntry.title) {
        chosenTitle = vsEntry.title;
      } else if (guiEntry?.title && vsEntry?.title) {
        chosenTitle =
          guiEntry.updatedAt >= vsEntry.updatedAt ? guiEntry.title : vsEntry.title;
      } else if (guiEntry?.title) {
        chosenTitle = guiEntry.title;
      } else if (vsEntry?.title) {
        chosenTitle = vsEntry.title;
      } else if (typeof s.title === "string" && s.title.trim()) {
        chosenTitle = cleanSingleLineTitle(s.title);
      } else {
        const cached = this.streamTitleCache.get(crId);
        if (cached) {
          chosenTitle = cached;
        } else {
          missingStreamSessions.push(s);
        }
      }

      const isVscode = Boolean(
        s.workspace === "vscode-ide" ||
          crId.startsWith("cr_vscode-") ||
          guiEntry?.workspace === "vscode-ide" ||
          vsEntry?.isVscodeThread
      );

      resolved.set(s.session_id, {
        sessionId: s.session_id,
        title: chosenTitle,
        isVscode,
      });
    }

    // Tertiary stream fallback with bounded concurrency (max 4 at once)
    const concurrency = 4;
    for (let i = 0; i < missingStreamSessions.length; i += concurrency) {
      const batch = missingStreamSessions.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (s) => {
          const crId = normalizeCrSessionId(s.session_id);
          let fallbackTitle = "";
          try {
            const firstPrompt = await peekFirstPrompt(s.session_id);
            if (firstPrompt) {
              fallbackTitle = cleanSingleLineTitle(firstPrompt);
              if (fallbackTitle) {
                this.streamTitleCache.set(crId, fallbackTitle);
              }
            }
          } catch {
            // Ignore stream peek errors and use harness/model label fallback.
          }

          const existing = resolved.get(s.session_id);
          if (existing) {
            existing.title =
              fallbackTitle || `${s.harness || "session"} • ${s.model || "default"}`;
          }
        })
      );
    }

    for (const s of sessions) {
      const meta = resolved.get(s.session_id);
      if (meta && !meta.title) {
        meta.title = `${s.harness || "session"} • ${s.model || "default"}`;
      }
    }

    return resolved;
  }

  private log(msg: string): void {
    this.output.appendLine(`[Titles ${new Date().toISOString()}] ${msg}`);
  }
}
