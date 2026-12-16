# Workspace Agent Guardrail Contract (`AGENTS.md`)

> Copy this template to `AGENTS.md` in your local project root (and/or `~/.hermes/AGENTS.md` on your Cloudroom VPS) so `hermes-agent` enforces deterministic workspace boundaries, local QA commands, and human-in-the-loop patch approval gates.

---

## 1. Directory & Filesystem Boundaries

- **Live IDE Bridge Only:** Active project files reside on the operator's workstation across the reverse SSH tunnel (`127.0.0.1:19840`) accessed exclusively via `/usr/local/bin/vsc`.
- **Workspace-Relative Paths:** Always pass workspace-relative paths (e.g., `src/index.ts`, `tests/app.test.ts`) to `vsc` commands. Never attempt path traversal (`../`), symlink escapes, or writes to `/code` or `~/` on the VPS when editing an active VS Code workspace.
- **Protected Files:** Never read, print, stage, or overwrite `.env`, `.env.*`, `*.pem`, `*.key`, `id_ed25519*`, `.cloudroom-snapshots/`, or OS credential stores.
- **Session Tagging:** Always export the active thread identifier supplied in `<ide_code_context>` before calling `vsc`:
  ```bash
  export VSC_SESSION_ID="cr_vscode-working-01"
  ```

---

## 2. Reverse-Bridge Inspection & Mutation Protocol

1. **Inspect Before Proposing Edits:**
   - Check workspace mode and open editor buffers: `vsc status`
   - Discover project structure: `vsc list "src/**/*"`
   - Read live (including unsaved) editor buffers: `vsc read "src/extension.ts" 1 120`
   - Query live language-server diagnostics: `vsc diag`
2. **Respect the Safety Interlock (`Chat` vs. `Agent + ⚡ CODE`):**
   - When `cloudroom-vps` is in default **`Chat`** mode, `vsc edit`, `vsc write`, and `vsc run` intentionally return `HTTP 403`. Provide analysis or inline code blocks in chat until the operator arms **`Agent`** and latches **`⚡ CODE`**.
3. **Minimal `SEARCH / REPLACE` Proposals:**
   - Prefer surgical `vsc edit` blocks over full-file `vsc write` overwrites:
     ```bash
     vsc edit "src/example.ts" << 'EOF'
     <<<<<<< SEARCH
     const retries = 1;
     =======
     const retries = 3;
     >>>>>>> REPLACE
     EOF
     ```

---

## 3. Human-in-the-Loop Patch Approval & Snapshot Recovery

- **1-Slot Pre-Execution Gate (`Gate: Ask`):**
  - Every `vsc edit`, `vsc write`, or `vsc run` pauses at the operator's **Yes / No Approval Gate** in VS Code with a side-by-side `cloudroom-preview` diff before any file or terminal state is mutated.
  - Only **one** pending proposal snapshot is allowed per thread at a time.
  - If the operator does not click **Yes** or **No** within 15 seconds, `vsc` returns `[PENDING YES/NO IN VSCODE]`. **Stop your turn immediately** and do not retry; VS Code holds the detached snapshot and automatically wakes the thread with the outcome as soon as the operator decides.
- **Baseline Snapshot Rollback:**
  - Approved file mutations automatically capture an original pre-edit baseline in `DiffTracker`, exposing one-click **`✓ Accept Edits`** and **`✕ Reject & Revert`** CodeLens/SCM rollback controls in VS Code if local QA checks fail.

---

## 4. Required Local Verification & QA Commands

After the operator approves a code change, verify compilation and tests before declaring the task complete:

```bash
# 1. Check live VS Code TypeScript / language-server diagnostics
vsc diag

# 2. Run project type-checking, linting, and unit tests in the IDE terminal
vsc run "npm run typecheck"
vsc run "npm test"
```

If any check fails, inspect the diagnostic output and propose a targeted fix—or advise the operator to trigger **`✕ Reject & Revert`** for instant baseline rollback.
