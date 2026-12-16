# `cloudroom-vps`

A sovereign VS Code extension bridging local workspaces to a self-hosted Cloudroom + Hermes Agent runtime on a Linux VPS over Tailscale/SSH, featuring human-in-the-loop execution gates and snapshot recovery.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![VS Code Engine](https://img.shields.io/badge/VS%20Code-%5E1.93.0-007ACC.svg)](package.json)
[![Companion Repo](https://img.shields.io/badge/Companion-humai--harness-10b981.svg)](https://github.com/x777888999z/humai-harness)

---

## 1. The 5-Layer Ecosystem Architecture (Upstream vs. Custom Engineered)

`cloudroom-vps` is **Layer 4** of a 5-layer self-hosted agentic engineering stack that keeps long-running agent memory and compute on an isolated Linux VPS while preserving strict human-in-the-loop control over local workstation source trees:

| Layer | Component | Provenance | Architectural Role |
| :--- | :--- | :--- | :--- |
| **Layer 1** | **Linux VPS + Tailscale** | Upstream Infrastructure | Private WireGuard mesh network (`100.x.y.z` / Tailscale MagicDNS) and key-only OpenSSH transport with zero public WAN ports exposed. |
| **Layer 2** | **Open-Source Cloudroom (`cloudroom-core`)** | Upstream Rust Service | Headless session daemon (`:9840`) isolating agent processes under an unprivileged `cloudroom-agent` OS account with Command Guard shell filtering, local disk SSE journaling, sleep/wake lifecycle management, and a `CLOUDROOM_TOKEN`-protected HTTP API. |
| **Layer 3** | **Nous Research [`hermes-agent`](https://github.com/NousResearch/hermes-agent)** | Upstream MIT Agent Runtime | Persistent multi-turn agent harness (`hermes acp`) with durable memory, skills, subagent delegation, workspace `AGENTS.md` enforcement, and OpenAI-compatible `~/.hermes` provider endpoints (e.g., OpenRouter or local Ollama). |
| **Layer 4** | **[`cloudroom-vps`](https://github.com/x777888999z/cloudroom-vps)** *(This Repo)* | **Custom Engineered** | Sovereign VS Code extension creating a multiplexed bidirectional SSH bridge to `cloudroom-core`, embedding a local `/api/*` + `/mcp` buffer server, `Chat \| Agent \| ⚡ CODE` safety interlocks, a 1-slot **Yes / No Approval Gate**, pre-execution baseline snapshots, and live 100-dot context telemetry. |
| **Layer 5** | **[`humai-harness`](https://github.com/x777888999z/humai-harness)** | **Custom Engineered** | Companion 4-Tab Desktop Command Center pairing deep Cloudroom research threads, local operational tooling, and real-time `/v1/sessions` fleet task management alongside VS Code. |

---

## 2. Why `cloudroom-vps` Exists

Out of the box, remote VPS agent daemons execute inside a server-side scratch directory. Editing a local project on a Linux or Windows workstation would normally require either exposing public ports, running continuous `git push` / `git pull` sync loops, or granting an unsupervised remote process direct write access to local disks—all while the remote agent remains blind to unsaved VS Code editor buffers and live language-server diagnostics.

`cloudroom-vps` solves this without public ports or unsupervised writes:

- **Zero-Collision Bidirectional SSH Multiplexing (`src/vpsTunnel.ts`):** Spawns a single system `ssh` process over Tailscale (`100.x.y.z`) carrying both an ephemeral local forward tunnel (`-L 127.0.0.1:<ephemeralCorePort>:127.0.0.1:9840`, avoiding collisions with any background `:9840` desktop tunnel) and a reverse workspace bridge (`-R 127.0.0.1:19840:127.0.0.1:<ephemeralBridgePort>`).
- **Keyring-Backed Credential Isolation:** Reads `CLOUDROOM_TOKEN` from VS Code's OS-encrypted `SecretStorage` (or environment/SSH bootstrap) — never hardcoded in source or settings.
- **Live IDE Buffer & Diagnostics Bridge (`scripts/vsc.example` -> `/usr/local/bin/vsc` + `AGENTS.md`):** Lets `hermes-agent` inspect unsaved VS Code buffers and TypeScript/LSP diagnostics over `127.0.0.1:19840` while forcing every file edit or terminal command through local safety interlocks and human approval gates.

---

## 3. How It Works: End-to-End Operational Process

```mermaid
sequenceDiagram
    autonumber
    actor Op as Operator (VS Code)
    participant Ext as cloudroom-vps Extension<br/>(Interlock + Snapshot Gate)
    participant Core as cloudroom-core (:9840)<br/>(Command Guard + SSE Journal)
    participant Hermes as hermes-agent<br/>(AGENTS.md + /usr/local/bin/vsc)

    Op->>Ext: Open workspace with AGENTS.md & connect over Tailscale/SSH (100.x.y.z)
    Note over Ext: Starts in locked Chat Mode (🔒 Code disabled, mutations return HTTP 403)
    Ext->>Core: Multiplexed SSH (-L ephemeral->9840, -R 19840->local /api & /mcp)
    Op->>Ext: Send research prompt & inspect Context-Usage Telemetry ring
    Ext->>Core: POST /v1/sessions/{id}/prompts (Auth: CLOUDROOM_TOKEN)
    Core->>Hermes: Dispatch turn through Command Guard
    Hermes-->>Ext: Stream SSE deltas + token usage telemetry
    Op->>Ext: Switch Scope to VS Code ("VScode Working Thread") & arm Agent + ⚡ CODE
    Op->>Ext: Request code change (Gate: Ask)
    Ext->>Core: Prompt + <ide_code_context> (open tabs, cursor, diagnostics, VSC_SESSION_ID)
    Core->>Hermes: Execute turn under unprivileged cloudroom-agent
    Hermes->>Ext: vsc edit "src/file.ts" (reverse SSH 127.0.0.1:19840/api/edit)
    Note over Ext: Pause at 1-Slot Yes / No Approval Gate & open cloudroom-preview diff
    Op->>Ext: Click Yes to approve proposal
    Note over Ext: Capture Pre-Execution Snapshot baseline (DiffTracker) & apply to buffer
    Op->>Ext: Run local QA checks (vsc diag / tests)
    alt Local QA fails
        Op->>Ext: Click "✕ Reject & Revert" (1-click Snapshot Rollback to baseline)
    else Local QA passes
        Op->>Ext: Click "✓ Accept Edits" to finalize working tree
    end
```

### Step-by-Step Operational Walkthrough

1. **Workspace Guardrails (`AGENTS.md`):** Open your local project containing `AGENTS.md` (seeded from [`examples/AGENTS.example.md`](examples/AGENTS.example.md)). Both the local workspace contract and `~/.hermes/AGENTS.md` on the VPS instruct `hermes-agent` to respect workspace boundaries, test commands, and approval gates.
2. **Default Locked Chat Mode:** On startup, `cloudroom-vps` enforces read-only **Chat Mode** (`cloudroom.defaultMode = "chat"`). The `🔒 Code` button is disabled, and the embedded workspace bridge rejects `/api/write`, `/api/edit`, and `/api/terminal` requests with `HTTP 403`.
3. **Encrypted Tailscale Transport & Command Guard:** Clicking **Connect** authenticates over Tailscale (`100.x.y.z`) via SSH, verifies readiness against `cloudroom-core` (`GET /v1/sessions`), and routes prompts through `cloudroom-core`'s Command Guard and SSE journal to `hermes-agent`.
4. **Live Context-Usage Telemetry:** As turns stream back, the toolbar's SVG progress ring and 100-dot telemetry popup continuously compute token consumption, remaining free context, and estimated turns left—allowing proactive in-place compaction (**`Compact`**) or zero-RAM parking (**`☾`** Sleep).
5. **Persistent Thread Switching & `VScode Working Thread`:** Use **`Scope: All | VS Code`** to switch seamlessly between long-running VPS research threads (synced with [`humai-harness`](https://github.com/x777888999z/humai-harness)) and isolated IDE sessions (**`VScode Working Thread`** / `VSCode Working Thread 01`, tagged `workspace: "vscode-ide"`).
6. **Arming Agent Mode (`Agent` + `⚡ CODE`):** Switching from **Chat** to **Agent** and latching **`⚡ CODE`** verifies that a local folder is open and attaches live `<ide_code_context>` metadata (active editor cursor, open tabs, error/warning counts, and `VSC_SESSION_ID`) to outgoing turns.
7. **Yes / No Operator Approval Gate (`Gate: Ask`):** When `hermes-agent` proposes a file mutation (`vsc edit` / `vsc write`) or shell command (`vsc run`), `cloudroom-vps` intercepts the payload before touching disk, opens a read-only side-by-side `cloudroom-preview` diff, and presents the **`Preview Diff | Yes | No`** banner. If unanswered after 15 seconds, the extension detaches the 1-slot snapshot cleanly (`[PENDING YES/NO IN VSCODE]`) so the VPS session can rest idle and automatically wakes the thread whenever you click **Yes** or **No**.
8. **Automatic Pre-Execution Snapshot (`DiffTracker`):** Upon **Yes** approval, `DiffTracker` records an immutable `cloudroom-baseline` snapshot of the file's original state (including whether the file existed prior to the turn) before applying the edit to the live VS Code buffer.
9. **One-Click Snapshot Rollback:** Every modified file surfaces inline **`✓ Accept Edits`** and **`✕ Reject & Revert`** CodeLens actions (plus a dedicated **Cloudroom Edits** Source Control group). If `vsc diag`, type-checking, or unit tests fail during local QA, one click restores the exact pre-execution baseline (or deletes newly created files).

---

## 4. Operator Safety & QA Controls

- **Right-Hand Docked Operator Panel:** Registers the `Hermes Workspace` WebviewView (`cloudroom.sidebar`), which can be dragged into VS Code's Right-Hand Secondary Sidebar so persistent chat, approval banners, and context gauges stay docked beside active code editors and diff views.
- **Persistent Thread Switching + `VScode Working Thread`:** `src/guiTitles.ts` resolves human-readable thread names across `cloudroom-core` sessions and [`humai-harness`](https://github.com/x777888999z/humai-harness) local metadata while isolating coding sessions (`cr_vscode-working-01` / `VSCode Working Thread 01`) under the **`VS Code`** scope filter.
- **Chat vs. Agent Mode Interlock:** Two-stage hardware-style UI latch (`Chat` -> `Agent` -> `⚡ CODE`) backed by server-side `HTTP 403` route enforcement in `src/workspaceMcp.ts`, preventing accidental writes during architectural Q&A.
- **Yes / No Approval + Single-Snapshot Recovery:** Enforces at most **one** pending proposal snapshot per thread persisted in `workspaceState` (surviving laptop sleep or VS Code reloads) paired with `DiffTracker` baseline snapshots for instant zero-Git rollback.
- **Context-Usage Telemetry Popup:** Real-time circular SVG arc indicator next to **`Compact`** that opens a `20 × 5` (100-dot) usage matrix on hover or click-to-pin, color-coded across nominal (`<65%`), warning (`65–85%`), and critical (`>85%`) thresholds.

---

## 5. Quick-Start Setup Guide (3 Steps)

### Step 1: Configure `cloudroom-core`, `hermes-agent`, and `/usr/local/bin/vsc` on Your VPS

1. Provision `cloudroom-core` (bound to `127.0.0.1:9840` or your private Tailscale IP `100.x.y.z`) and [`hermes-agent`](https://github.com/NousResearch/hermes-agent) under an unprivileged `cloudroom-agent` user using the sanitized template in [`examples/.env.example`](examples/.env.example) (supports OpenRouter `https://openrouter.ai/api/v1` or local Ollama `http://127.0.0.1:11434/v1` with `qwen/qwen-2.5-coder-32b-instruct`).
2. Install the reverse-bridge CLI helper on your Linux VPS:
   ```bash
   sudo install -m 0755 scripts/vsc.example /usr/local/bin/vsc
   ```

### Step 2: Build & Install the `cloudroom-vps` VS Code Extension

```bash
git clone https://github.com/x777888999z/cloudroom-vps.git
cd cloudroom-vps
npm ci
npm run typecheck
npm run build
npx @vscode/vsce package --no-dependencies -o cloudroom-vps-0.1.0.vsix
code --install-extension cloudroom-vps-0.1.0.vsix
```

### Step 3: Add Workspace Guardrails & Connect Over Tailscale

1. Copy [`examples/AGENTS.example.md`](examples/AGENTS.example.md) to `AGENTS.md` in your project workspace (and `~/.hermes/AGENTS.md` on the VPS).
2. Configure your Tailscale SSH target in VS Code Settings (`cloudroom.host`, `cloudroom.sshUser`, `cloudroom.port`, or an `~/.ssh/config` alias via `cloudroom.sshTarget`).
3. Open **Cloudroom VPS** (`Hermes Workspace`), drag it to your right-hand panel if desired, click **Connect**, verify your `CLOUDROOM_TOKEN` is stored in VS Code `SecretStorage`, and start in safe **Chat Mode** before arming **Agent + `⚡ CODE`**.

---

## 6. Repository Directory Tree

```text
cloudroom-vps/
├── .gitignore
├── .vscodeignore
├── LICENSE
├── README.md
├── examples/
│   ├── .env.example
│   └── AGENTS.example.md
├── package-lock.json
├── package.json
├── resources/
│   └── icon.svg
├── scripts/
│   └── vsc.example
├── src/
│   ├── cloudroomClient.ts
│   ├── extension.ts
│   ├── guiTitles.ts
│   ├── vpsTunnel.ts
│   └── workspaceMcp.ts
└── tsconfig.json
```

---

## Companion Repository

- **[`humai-harness`](https://github.com/x777888999z/humai-harness)** — 4-Tab Desktop Command Center for Cloudroom research threads, operational tooling, and real-time `/v1/sessions` fleet management.

## License

Released under the [MIT License](LICENSE) (`Copyright (c) 2026 x777888999z`).
