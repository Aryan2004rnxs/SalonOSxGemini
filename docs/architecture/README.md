# Hivance AI Architecture

Authoritative design for the Hivance AI subsystem: the copilot the salon talks to, the
specialists it invokes, and the opportunity engine that proposes offers.

**This directory is normative.** Code that contradicts it is a bug in the code or a
gap in the docs — resolve it by changing one of them deliberately, never by letting
them drift.

---

## Reading order

Read `00` and `02` before writing any code. They are the two documents that, if
ignored, produce a broken system rather than an untidy one.

| # | Document | What it settles |
|---|---|---|
| [00](00-principles.md) | **Principles & anti-drift rules** | The invariants. Where each kind of code belongs. What is forbidden. |
| [01](01-system-topology.md) | **System topology** | Components, request lifecycle, deployment, trust boundaries. |
| [02](02-identity-and-data-access.md) | **Identity & data access** | How the AI reads data under RLS, and how the `ai` schema is reachable without exposing it. **Resolves the schema/token contradiction.** |
| [03](03-state-management.md) | **State management** | Turn state vs session state vs durable state. The UI-payload bypass. Multi-user isolation. |
| [04](04-failure-and-observability.md) | **Failure & observability** | Failure taxonomy, timeouts, retries, what gets logged, what the owner sees. |
| [05](05-master-agent.md) | **Master agent** | System-prompt contract, routing, cache discipline. |
| [06](06-fast-path-tools.md) | **Fast-path tools** | Single-lookup FunctionTools. When a question must *not* reach a planner. |
| [07](07-analyst-agent.md) | **Analyst agent** | Planning, the typed query layer, deterministic compute, showing the derivation. |
| [08](08-opportunity-finder.md) | **Opportunity finder** | The standalone offer engine. Three invocation paths, one core. |
| [09](09-data-contracts.md) | **Data contracts** | Tool envelope, card kinds, DTOs, error codes. The wire format. |
| [10](10-file-layout.md) | **File layout** | Folder structure, module boundaries, the dependency rule and its test. |
| [11](11-engine-runtime.md) | **Engine runtime** | How the engine is *assembled*: ports, the stage driver, the capability registry, metering. **Who may run it, and what it costs.** |
| [opportunities/](opportunities/README.md) | **The five finders** | One document per opportunity class. |

Cross-cutting plan of record: [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md) — what gets
built, in what order, with what constraints.

**Starting a build session?** Read [`EXECUTION_GUIDE.md`](EXECUTION_GUIDE.md) first. It maps
the plan onto fifteen concrete sessions across seven waves, each with a verbatim prompt, says
what may run in parallel and what may not, and explains the track
IDs (`F1`, `S4`, …) that the plan uses as shorthand. It owns sequencing only — where it
disagrees with a design doc, **the design doc wins.**

## Related documents outside this directory

| Document | Relationship |
|---|---|
| `plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md` | **Gates** the regular-due finder. Must pass before it ships. |
| `plans/workflow/regular_offer_planning/plan.md` and siblings | Original product intent. Superseded by this directory where they conflict. |
| `WHATSAPP_MESSAGE_DESIGN.md` | Template contracts. Normative for anything sent to a customer. |
| `salon-erp-base/CLAUDE.md` | Frontend rules. Normative for UI (vanilla CSS, no utility classes). |
| `AI_CAMPAIGN_ENGINE.md` | **Out of scope. Do not read it, do not implement from it.** Superseded. |

---

## The ten invariants

Every one of these has a specific failure it prevents. They are restated with
rationale in [00-principles.md](00-principles.md); this is the list to keep in your head.

1. **The model never produces a number that reaches a human.** Arithmetic happens in
   SQL or Python. The model may choose among validated options and write prose.
2. **Nothing is sent or made visible to a customer without explicit owner approval.**
   Drafts live in `ai`; only approval promotes them to `public`.
3. **Every data read is RLS-enforced.** There is no service-role key in the AI path.
4. **Tenant authority never comes from model output or request input.** It comes from a
   verified JWT, or from a server-side enumeration on the service path.
5. **Business limits are enforced in code, never in a prompt.** A prompt is a
   suggestion; a validator is a control.
6. **Large payloads bypass the model.** Structured results reach the UI through a side
   channel; the model sees a one-line summary and a handle.
7. **Every refusal is explicit and coded.** A silent empty result is a bug.
8. **The system prompt is a constant.** Per-user and per-turn content goes in later
   blocks, so the cache prefix stays stable.
9. **The opportunity engine is a library, not an endpoint.** It has no idea whether a
   human, a cron, or a test invoked it.
10. **Dependencies point one way.** Specialists never import each other. Enforced by a test.

---

## Status

| Component | State |
|---|---|
| Master agent (`LlmAgent`, 9 tools) | **Built** — `gemini-orchestrator/app/agent.py` |
| Fast-path tools | **Built** — `app/tools/*` |
| Memory (eager load + save/forget) | **Built** — `app/tools/memory.py`, `public.ai_user_memory` |
| Image generation | **Built** — `app/tools/imagegen.py` |
| Claims-injection DB gateway | **Built** (S1) — `app/db/{gateway,context,errors}.py`, guardrail tests green |
| Prompt-cache fix + structured logging | **Built** (S2) — `agents/master/prompts.py`, F3+F9 |
| WhatsApp templates M2–M6 | **Approved by Meta** (S3) — cards at `WHATSAPP_MESSAGE_DESIGN.md:912-1090`, all with `/o/{{1}}` |
| Streaming | **Not built** (S9) — `/api/ai/chat` buffers and returns once |
| Analyst agent | **In progress** (S6) — [07](07-analyst-agent.md) |
| Opportunity finder | **Not built** (S5, S10, S12–S14) — [08](08-opportunity-finder.md) |
| `ai` schema | **Built AND APPLIED** (S4) — `ai_01`–`ai_11` live on `xtvobisolpgiinvqpcrv`: 22 tables (RLS on, 2 policies each), 12 functions, seeds 24/21/37. `verify_ai_access.mjs` **12/12 PASS**. `pg_cron` is not installed, so `ai_11`'s four schedules are absent — the functions are installed and callable. **One known defect** in the lifecycle recompute — see [Plan §11](IMPLEMENTATION_PLAN.md) |
| Owner UI (track U) | **Not built** (S8, S11) — generic `CardMessage` exists; 4 new card kinds + 3 screens needed. [Plan §8b](IMPLEMENTATION_PLAN.md) |
| Phase 0 | **In progress, synthetic only** (S7) — real-data arm **cancelled**: 23 customers / 6 weeks is ~20× short |
| Festival seed (S10) | **Data built, schema not** — `docs/data/*.csv` (21 identities, 37 cited instances, runway 2028-03) → `scripts/build_festival_seed.mjs` → `ai_10_seed_festivals.sql`. **Generated; never hand-edit.** `ai_07_festivals.sql` must match its INSERT column lists |

## Amending these documents

An architecture doc that lags the code is worse than none — it actively misleads the
next agent. So:

- A change that contradicts a document updates that document **in the same commit**.
- A change that is merely *not covered* adds a section, in the same commit.
- Never fork a topic into a new file to avoid editing the file that owns it. Each
  topic has exactly one owner; [10-file-layout.md](10-file-layout.md) lists them.
- Record dated decisions in [`DECISIONS.md`](DECISIONS.md), including ones that were
  reversed and why. A reversal with no recorded reason gets re-litigated forever.
