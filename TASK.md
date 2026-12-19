# TASK.md

PROJECT: CHAT-CLI (ChatCLI-Studio — Media / Multi-Domain Template)
BASELINE: CONSOLIDATED / IMPLEMENTATION BASELINE (FIXED)
REFERENCE: CHAT-CLI — ARCHITECTURE SPECIFICATION & DISTRIBUTED EXECUTION PLATFORM v1.0
SCOPE: REAL END-TO-END ORCHESTRATOR RUNTIME (NO SYNTHETIC UNIT-TEST STUBS)
STATUS: ACTIVE (TEST RUNNERS REMOVED — RUNTIME AUDIT)

---

## 00. SYSTEM CONTRACT & DEPLOYMENT SIMPLIFICATION

```text
S = (C, SV, WEB, CLI)
C = (ORCH, LLM, TOOLS, EVENTS, STORE, ATTACHMENTS)
I = (session_id, client_request_id, content, attachments, metadata)
O = (turn_id, response, execution_results, terminal_state)
F_CHATCLI : I × σ → O × σ' ⊎ E_SYSTEM
```

### 11 Logical Components → 4 Deployment Units (+ 2 external)

| Unit | Kind | Logical Components | Runtime Mapping |
| --- | --- | --- | --- |
| `[1] client` | runtime | `ClientUI` | `src/studio/*` (Responsive Web/Desktop/Mobile UI + XR Blocks 3D Osmo Pocket 3 Rig) |
| `[2] server` | runtime | `Gateway`, `ControlPlane`, `Orchestrator`, `ModelGateway`, `ToolRegistry`, `PolicyEngine` | `src/chatcli/core/index.ts`, `orchestrator.ts`, `llm.ts`, `events.ts`, `taskTracker.ts` |
| `[3] worker` | runtime | `WorkerRuntime`, `CapabilityServer` | `src/chatcli/core/tools/*` + `StudioCapabilityEngine` bridge |
| `[4] postgres` | runtime | `StateStore` | `src/chatcli/core/store.ts` (WAL-transactional `localStorage` store; no real Postgres/SQLite server) |
| `[ext] IdentityProvider` | external | `IdentityProvider` | Not wired (no OIDC / auth server) |
| `[ext] Model Provider` | external | `ModelProvider` | Browser HTTP adapters (`openai` / `anthropic` / `google`) + `$0` local deterministic router fallback |

---

## PHASE 01–12. IMPLEMENTATION & REAL RUNTIME STATUS

| Phase | Spec Component | File(s) | Status | Actual State |
| --- | --- | --- | --- | --- |
| 01.2 | Canonical Contracts | `src/chatcli/core/contracts.ts` | `working` | Vendor-independent types shared by all Core modules. |
| 02.1 | Core Public API | `src/chatcli/core/index.ts` | `working` | Single allowed UI import surface (baseline + `classifyTask`, `getDeploymentTopology`, `generateTaskMarkdown`, `exportBackup`/`importBackup`). |
| 03 | Store (`σ`) | `src/chatcli/core/store.ts` | `client-local` | Atomic rollback, unique `(session_id, client_request_id)`, monotonic `seq`, recovery, JSON backup. Runs in browser `localStorage` (not Postgres/SQLite); vault uses XOR+Base64 obfuscation. |
| 04 | Events | `src/chatcli/core/events.ts` | `working` | Notify-after-COMMIT, ephemeral `model.delta`, `tool.output` coalescing (`100ms`/`8KB`), replay-to-live handoff. |
| 05 | LLM Adapters | `src/chatcli/core/llm.ts` | `partial` | `LocalDeterministicAdapter` works 100% locally as rule-based router. Direct browser `fetch()` to Anthropic/OpenAI/Google hits CORS/quota limits without a backend proxy (`server.ts`). |
| 06 | Tools & Registry | `src/chatcli/core/tools/*` | `partial` | Zero direct Store access; all tools run locally. Hardware (`camera.*`, gimbal), `shell.exec`, media export, and domain tools (`healthcare.*`, `finance.*`, `education.*`) are local simulations/calculators. |
| 07 | Attachments | `src/chatcli/core/attachments.ts` | `working` | MIME/size validation, storage refs, `mapToModel` (in-browser). |
| 08 | Orchestrator | `src/chatcli/core/orchestrator.ts` | `working` | Single persist order, parallel `read_only` vs sequential mutation, post-response budget check + compensation, abort, startup recovery. |
| 10 | Web UI | `src/studio/chatCliPanel.ts` | `working` | Orchestrator Execution Console (`Chat`, `Term`, `Plan`, `Caps`, `Spec`, `Key`) with pinned live status bar, history/autocomplete, log filters, split pane, copy/clear, and JSON backup. |
| 12 | Live `TASK.md` Generator | `src/chatcli/core/taskTracker.ts` | `working` | Deterministic task classification + live `TASK.md` snapshots from persisted Store context. |

---

## EXECUTABLE COMMANDS (Chatbox Console)

- [ ] `/camera.set_resolution_fps resolution=4K fps=60`
- [ ] `/camera.set_iso iso=800 exposureMode=manual`
- [ ] `/camera.set_ev ev=0.3`
- [ ] `/camera.set_wb wbMode=manual kelvin=5200`
- [ ] `/camera.gimbal.mode mode=FPV`
- [ ] `/camera.gimbal.joystick panDelta=10 tiltDelta=5`
- [ ] `/camera.gimbal.recenter`
- [ ] `/editor.media.import`
- [ ] `/editor.playback.seek time=4.5`
- [ ] `/editor.clip.speed speed=1.5`
- [ ] `/editor.audio.adjust volume=80`
- [ ] `/editor.text.add content=Highlight`
- [ ] `/editor.color.grade exposure=10 contrast=15 saturation=8`
- [ ] `/editor.clip.split`
- [ ] `/editor.export resolution=4K fps=60 format=MP4`
- [ ] `!spec`
- [ ] `/system.stop`
- [ ] `/camera.set_zoom zoom=1`
