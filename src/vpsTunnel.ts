import { ChildProcess, execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as vscode from "vscode";

export interface VpsConnectionInfo {
  sshTarget: string;
  localCorePort: number;
  baseUrl: string;
  token: string;
}

const SSH_BINARY = fs.existsSync("/usr/bin/ssh") ? "/usr/bin/ssh" : "ssh";
const RESERVED_LOCAL_PORT = 9840;
const DEFAULT_REMOTE_CORE_PORT = 9840;
const REMOTE_MCP_PORT = 19840;

export function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to read allocated ephemeral port.")));
        return;
      }
      const chosenPort = addr.port;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        if (chosenPort === RESERVED_LOCAL_PORT) {
          allocateEphemeralPort().then(resolve, reject);
          return;
        }
        resolve(chosenPort);
      });
    });
  });
}

function sanitizeSshTarget(rawTarget: string): string {
  const target = rawTarget.trim();
  if (!target) {
    throw new Error("SSH target cannot be empty.");
  }
  if (target.includes("100.x.y.z") || target.startsWith("your_ssh_user@")) {
    throw new Error(
      'Replace placeholder SSH target ("your_ssh_user@100.x.y.z") in Settings (cloudroom.host / cloudroom.sshUser) or the sidebar toolbar before connecting.'
    );
  }
  if (target.startsWith("-") || !/^[A-Za-z0-9._@:\[\]-]+$/.test(target)) {
    throw new Error(`Invalid SSH target "${target}". Expected a host alias or user@host.`);
  }
  return target;
}

function parseTokenLine(stdout: string): string {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1).trim();
    }
    if (val) {
      return val;
    }
  }
  return "";
}

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class VpsTunnel implements vscode.Disposable {
  private sshProc: ChildProcess | undefined;
  private activeInfo: VpsConnectionInfo | undefined;
  private intentionalDisconnect = false;

  private readonly unexpectedDisconnectEmitter = new vscode.EventEmitter<string>();
  public readonly onUnexpectedDisconnect = this.unexpectedDisconnectEmitter.event;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly output: vscode.OutputChannel
  ) {}

  public get connection(): VpsConnectionInfo | undefined {
    return this.activeInfo;
  }

  public get isConnected(): boolean {
    return Boolean(this.sshProc && this.activeInfo);
  }

  private secretKey(sshTarget: string): string {
    return `cloudroom.token.${sshTarget}`;
  }

  public async resetToken(rawTarget: string): Promise<void> {
    const target = sanitizeSshTarget(rawTarget);
    await this.secrets.delete(this.secretKey(target));
    this.log(`Cleared saved CLOUDROOM_TOKEN for "${target}" from SecretStorage.`);
  }

  private async resolveToken(sshTarget: string): Promise<string> {
    const envToken = process.env.CLOUDROOM_TOKEN?.trim();
    if (envToken) {
      this.log("Loaded CLOUDROOM_TOKEN from environment variable.");
      return stripSurroundingQuotes(envToken);
    }

    const key = this.secretKey(sshTarget);
    const existing = (await this.secrets.get(key))?.trim();
    if (existing) {
      this.log(`Loaded saved CLOUDROOM_TOKEN for "${sshTarget}" from SecretStorage.`);
      return existing;
    }

    this.log(`Bootstrapping CLOUDROOM_TOKEN from ${sshTarget} via passwordless sudo...`);
    const remoteCmd =
      "sudo -n grep -h '^CLOUDROOM_TOKEN=' /etc/cloudroom/core.env /etc/cloudroom/*.env 2>/dev/null | head -n1";
    const bootstrapOut = await this.execSsh(
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", sshTarget, remoteCmd],
      10_000
    );

    if (bootstrapOut.stderr.trim()) {
      this.log(`Token bootstrap stderr: ${bootstrapOut.stderr.trim()}`);
    }

    let token = parseTokenLine(bootstrapOut.stdout);
    if (token) {
      await this.secrets.store(key, token);
      this.log(`Bootstrapped and saved CLOUDROOM_TOKEN for "${sshTarget}".`);
      return token;
    }

    this.log(`Automatic token bootstrap returned empty; prompting user via input box.`);
    const manualInput = await vscode.window.showInputBox({
      password: true,
      ignoreFocusOut: true,
      prompt: "Paste CLOUDROOM_TOKEN (saved to keyring)",
      placeHolder: "CLOUDROOM_TOKEN",
    });

    token = manualInput ? stripSurroundingQuotes(manualInput) : "";
    if (!token) {
      throw new Error("VPS sign-in cancelled: CLOUDROOM_TOKEN was not provided.");
    }

    await this.secrets.store(key, token);
    this.log(`Saved manually entered CLOUDROOM_TOKEN for "${sshTarget}" to SecretStorage.`);
    return token;
  }

  private async cleanupStaleReversePort(sshTarget: string): Promise<void> {
    this.log(`Cleaning up any stale listener on VPS 127.0.0.1:${REMOTE_MCP_PORT}...`);
    const cleanupCmd = `fuser -k ${REMOTE_MCP_PORT}/tcp 2>/dev/null || sudo -n fuser -k ${REMOTE_MCP_PORT}/tcp 2>/dev/null || true`;
    const res = await this.execSsh(
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6", sshTarget, cleanupCmd],
      8_000
    );
    if (res.exitCode !== 0 && res.stderr.trim()) {
      this.log(`Stale reverse port cleanup exited (${res.exitCode}): ${res.stderr.trim()}`);
    }
  }

  public async connect(
    rawTarget: string,
    localMcpPort: number,
    remoteCorePort = DEFAULT_REMOTE_CORE_PORT
  ): Promise<VpsConnectionInfo> {
    const sshTarget = sanitizeSshTarget(rawTarget);
    const validRemotePort =
      Number.isInteger(remoteCorePort) && remoteCorePort >= 1 && remoteCorePort <= 65535
        ? remoteCorePort
        : DEFAULT_REMOTE_CORE_PORT;
    await this.disconnect();

    const token = await this.resolveToken(sshTarget);
    await this.cleanupStaleReversePort(sshTarget);

    const localCorePort = await allocateEphemeralPort();
    const baseUrl = `http://127.0.0.1:${localCorePort}`;
    const args = [
      "-N",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-L",
      `127.0.0.1:${localCorePort}:127.0.0.1:${validRemotePort}`,
      "-R",
      `127.0.0.1:${REMOTE_MCP_PORT}:127.0.0.1:${localMcpPort}`,
      sshTarget,
    ];

    this.log(
      `Spawning SSH tunnel: ${SSH_BINARY} ${args.join(" ")} (local Core=${localCorePort}, local MCP=${localMcpPort})`
    );

    this.intentionalDisconnect = false;
    const child = spawn(SSH_BINARY, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.sshProc = child;

    const stderrChunks: string[] = [];
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrChunks.push(chunk);
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) {
          this.log(`[ssh stderr] ${line}`);
        }
      }
    });

    let earlyExitReason: Error | undefined;
    let earlyExitResolve: ((err: Error) => void) | undefined;
    const earlyExitPromise = new Promise<never>((_, reject) => {
      earlyExitResolve = reject;
    });

    const onEarlyError = (err: Error) => {
      const detail = stderrChunks.join("").trim();
      earlyExitReason = new Error(
        `Failed to launch ${SSH_BINARY}: ${err.message}${detail ? ` (${detail})` : ""}`
      );
      earlyExitResolve?.(earlyExitReason);
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = stderrChunks.join("").trim();
      earlyExitReason = new Error(
        `SSH tunnel exited prematurely (code=${code ?? "null"}, signal=${signal ?? "none"})${
          detail ? `: ${detail}` : ""
        }`
      );
      earlyExitResolve?.(earlyExitReason);
    };

    child.once("error", onEarlyError);
    child.once("exit", onEarlyExit);

    try {
      await this.probeReadiness(baseUrl, token, () => earlyExitReason, earlyExitPromise);
    } catch (err) {
      child.removeListener("error", onEarlyError);
      child.removeListener("exit", onEarlyExit);
      await this.disconnect();
      throw err;
    }

    child.removeListener("error", onEarlyError);
    child.removeListener("exit", onEarlyExit);

    child.on("exit", (code, signal) => {
      if (this.sshProc === child) {
        this.sshProc = undefined;
        this.activeInfo = undefined;
      }
      if (!this.intentionalDisconnect) {
        const detail = stderrChunks.slice(-5).join("").trim();
        const reason = `SSH tunnel to ${sshTarget} closed (code=${code ?? "null"}, signal=${
          signal ?? "none"
        })${detail ? `: ${detail}` : ""}`;
        this.log(reason);
        this.unexpectedDisconnectEmitter.fire(reason);
      } else {
        this.log(`SSH tunnel to ${sshTarget} disconnected cleanly.`);
      }
    });

    const info: VpsConnectionInfo = {
      sshTarget,
      localCorePort,
      baseUrl,
      token,
    };
    this.activeInfo = info;
    this.log(`Connected to Cloudroom Core on ${sshTarget} via ${baseUrl}.`);
    return info;
  }

  private async probeReadiness(
    baseUrl: string,
    token: string,
    getEarlyExit: () => Error | undefined,
    earlyExitPromise: Promise<never>
  ): Promise<void> {
    const maxAttempts = 15;
    let lastError = "No response from Cloudroom Core";

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const exited = getEarlyExit();
      if (exited) {
        throw exited;
      }

      try {
        const res = await Promise.race([
          fetch(`${baseUrl}/v1/sessions`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
            },
            signal: AbortSignal.timeout(2_000),
          }),
          earlyExitPromise,
        ]);

        this.log(`Readiness probe ${attempt}/${maxAttempts}: GET /v1/sessions -> HTTP ${res.status}`);

        if (res.ok) {
          return;
        }

        if (res.status === 401 || res.status === 403) {
          throw new Error(
            `Cloudroom Core rejected token (HTTP ${res.status}). Run "Cloudroom: Reset Saved VPS Token" and reconnect.`
          );
        }

        const bodyText = await res.text().catch(() => "");
        lastError = `HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`;
      } catch (err) {
        const exitedAfter = getEarlyExit();
        if (exitedAfter) {
          throw exitedAfter;
        }
        if (
          err instanceof Error &&
          err.message.includes("Cloudroom Core rejected token")
        ) {
          throw err;
        }
        lastError = err instanceof Error ? err.message : String(err);
        this.log(`Readiness probe ${attempt}/${maxAttempts} waiting: ${lastError}`);
      }

      if (attempt < maxAttempts) {
        await Promise.race([sleep(250), earlyExitPromise]);
      }
    }

    throw new Error(
      `Timed out waiting for Cloudroom Core tunnel readiness after ${maxAttempts} attempts (${lastError}).`
    );
  }

  public async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    this.activeInfo = undefined;
    const proc = this.sshProc;
    this.sshProc = undefined;

    if (!proc) {
      return;
    }

    if (proc.exitCode !== null || proc.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        resolve();
      }, 1_500);

      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });

      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  private execSsh(
    args: string[],
    timeoutMs: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve) => {
      execFile(
        SSH_BINARY,
        args,
        { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
              ? ((error as unknown as { code: number }).code)
              : error
              ? 1
              : 0;
          resolve({
            stdout: stdout ?? "",
            stderr: stderr ?? (error ? error.message : ""),
            exitCode: code,
          });
        }
      );
    });
  }

  private log(msg: string): void {
    this.output.appendLine(`[SSH ${new Date().toISOString()}] ${msg}`);
  }

  public dispose(): void {
    void this.disconnect();
    this.unexpectedDisconnectEmitter.dispose();
  }
}
