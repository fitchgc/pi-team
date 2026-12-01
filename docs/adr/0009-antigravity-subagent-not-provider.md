# ADR 0009: Antigravity as subagent, not as model provider

- Status: accepted (john, 2026-12-01 — "改指南，加 agy-subagent 形态")
- Date: 2026-12-01
- Supersedes: the agy-override sentences of ADR 0006 and ADR 0008 (for agy only)

## Context

On 2026-12-01 Google rewrote clause 6 of the Antigravity Additional Terms
(verified against https://antigravity.google/terms the same day). The line is
now explicit:

- **Permitted**: running the unmodified Antigravity harness through its
  supported interfaces — including wrapping it with a third-party UI (e.g. via
  agent client protocol), calling it as a tool or subagent from another
  harness, using the Antigravity CLI in headless mode, or configuring it
  through supported customization mechanisms.
- **Banned (clause 6(b))**: modifying or bypassing the runtime, or repurposing
  the harness to act as a raw model proxy for an external agent loop or
  inference backend.
- **Enforcement**: suspension of Antigravity access only, with an appeal path
  for re-enablement; no impact on the broader Google account.

The earlier warning (2026-11-24, from Google employee statements on the
official forum, not a formal ToS change) said wrapping `agy acp` as a model
provider inside a third-party harness on a consumer oauth-personal plan was not
permitted. The rewritten terms confirm that for the provider shape — and now
explicitly permit the subagent shape.

## Decision

- pi-team does **not** register agy models as Pi models. No
  `antigravity-acp/*` in role agent files or in `.pi/team.json` model
  overrides. The provider bridges (`pi-antigravity-acp-provider`,
  `@timmyjl12/pi-agy-bridge`, `teededung/pi-agy-provider`) are not supported.
- The supported agy shape is **subagent-call**: a role (coder) delegates to
  `agy -p`, agy runs its own agent loop under the user's Antigravity
  subscription and returns a finished result; the Pi role verifies (diff +
  tests) and writes the implementation record.
- Defaults are unchanged: all roles default to Llmapi per ADR 0008.
  Per-project agy use is prompt-level (`promptAppend` in `.pi/team.json` or a
  custom coder agent file), not a model override.
- No plugin code change is needed: the engine passes model strings through;
  the shape lives in role prompts, not in the engine.

## Consequences

- Guide (`pi-only-multi-agent-guide.md` §2.2, role table, role files, cost
  table, troubleshooting, §12) and plugin design doc (§2.1, §6, appendix A)
  updated 2026-12-01 to the subagent shape.
- ADR 0006 ("Projects that have agy models override per role in
  `.pi/team.json`") and ADR 0008 ("A project can still override any role in
  `.pi/team.json` (agy models included)") no longer apply to agy. The override
  mechanism itself stays valid for other providers (Llmapi, Vertex).
- Precondition, user-side and unverified: agy on the user's machine must be
  logged into an Antigravity-entitled account that is not banned. The bought
  Google AI Pro account was banned in Antigravity on 2026-11-14; agy logged
  into that account fails too.
