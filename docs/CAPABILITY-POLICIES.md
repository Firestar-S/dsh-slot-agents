# Capability policy extensions

Slot Agents owns orchestration mechanics: role identity, assignments, calls and
the point at which a Host tool is exposed or invoked. It does not own domain
authorization vocabulary. A file store, a company API, a database, a mail
provider or a creative service can each ship a private capability-policy
extension without changing this package.

## Boundary

The core treats every policy namespace as opaque:

```text
call_module.authorization = {
  "vendor.records": { ...request owned by vendor.records... },
  "other.billing":   { ...request owned by other.billing...   }
}
```

An extension registers its namespace and the Host tools it governs. Its
`compile` function turns a request into a coarse allow-set; its optional `check`
function makes the final per-invocation decision with the actual arguments.
Slot Agents only intersects tool names and calls these extension functions. It
does not contain `query`, `upload`, `canvas`, `credits`, `send`, `deploy` or any
other domain-specific field.

This is an authorization mechanism, not a promise that a caller-supplied request
is a human approval. Each extension is trusted code. It must derive its grant
from whatever policy its domain requires: configured role limits, a Host-side
approval ledger, a one-time approval bound to normalized operation parameters,
provider scopes, and so on. Echoing a broad request into a broad grant merely
automates self-authorization.

## Registering a private extension

A separately installed DSH plugin injects the `slotAgents` service and registers
inside `ctx.effect`, so unload removes the registration:

```js
export const inject = ['slotAgents']

export function apply(ctx) {
  ctx.effect(() => ctx.slotAgents.capabilities.register({
    id: 'vendor.records',
    version: '1.0.0',
    description: 'Vendor-only permission vocabulary.',
    tools: ['records_read', 'records_export'],
    compile(request, context) {
      // Validate and interpret only this extension's own vocabulary.
      if (request.mode === 'inspect') return { allow: ['records_read'], summary: 'records: inspect' }
      if (request.mode === 'export') return { allow: ['records_read', 'records_export'] }
      throw new Error('mode must be inspect or export')
    },
    check({ tool, args, grant, position, callId }) {
      if (tool === 'records_export' && !args.reason) {
        return { allow: false, code: 'EXPORT_REASON_REQUIRED', reason: 'Export needs a stated purpose.', remedy: 'Supply args.reason.' }
      }
      return { allow: true }
    },
  }))
}
```

`ctx.slotAgents` currently exposes:

```text
apiVersion: 1
capabilities.register(provider) -> idempotent dispose function
capabilities.list()             -> public registration summaries
```

The small surface is intentional. Additional lifecycle machinery belongs in the
owning extension or Host until several independent extensions need the same
primitive.

## Provider contract

`register(provider)` requires:

- `id`: lowercase dot-separated namespace, unique in the running plugin.
- `version`: non-empty provider version string, reported by preflight.
- `tools`: unique non-empty names of Host tools this provider governs. A tool
  may have only one policy owner. Registration does not grant a role that tool;
  the role's `tools.allow` and registered Host tools still intersect it.
- `compile(request, context)`: synchronous, deterministic validation returning
  `{ allow: string[], grant?: JSON, summary?: string }`. `allow` must be a subset
  of `tools`. Put extension-owned state needed by `check` in `grant`.
- `check(invocation)?`: optional synchronous, deterministic, side-effect-free
  final decision. Returning `true` or `{ allow: true }` permits the call.
  `false` or `{ allow: false, code?, reason?, remedy? }` denies it. A thrown
  exception or malformed return fails closed.
- `description?`: optional text for diagnostics.

`context` from `compile` includes `rootId`, `instanceId`, `definitionHash`,
`callId` and `parentCallId` where available. `check` receives those invocation
facts plus `tool`, cloned `args`, `request`, and frozen `grant` data. Both hooks
may be called more than once for one logical operation. In particular `check`
runs at the Host guard and again in the role tool body. Do not mutate accounting
state in these hooks.

Rules that need mutation or sequencing—rate limits, nonce consumption, "list
before download", billing reservations—belong in the tool provider that
actually performs the operation, or behind a state store that provider owns.
This extension hook is deliberately a pure decision seam, not a transaction
engine.

## Effective visibility and enforcement

The same resolution is used for projection, reviewed work orders, mounting and
the Host guard:

```text
declared role tools
  ∩ tools registered in Slot Agents hostTools
  ∩ legacy readOnly baseline (when requested)
  ∩ tools allowed by every registered capability policy for this call
```

For a registered provider the call must supply `authorization[<id>]`. If it is
omitted, tools owned by that provider have code `CAPABILITY_GRANT_MISSING` and
are hidden; they do not fall back to a prompt-only grant. If the namespace is
not installed, dispatch and preflight fail with
`CAPABILITY_POLICY_UNAVAILABLE`. Invalid requests/grants produce explicit codes
before the call is created. A governed tool that somehow reaches the Host guard
still runs the owning policy's check and is denied before the real tool body.

Every child call carries its own `authorization` map. Parent grants are data for
the parent call only and are never inherited implicitly. Queued-call promotion
keeps the original request because it is part of the call contract hash. The raw
request is persisted and recompiled after restore against the extensions present
at that time; compiled grants are only an in-memory cache.

## Coordinator preflight

`preview_capabilities({ instanceId, readOnly?, authorization? })` is a read-only
Coordinator tool. It returns each Agent position's declared tools, `eligible`
tools and `hidden` entries with code, reason, remedy and owning policy. It uses
the same rules as mounting. It does not invoke tools or buy anything.

The report is a static visibility ceiling. Package tools, narrower
`executionTools` approved for a particular work assignment, and argument-level
`check` outcomes are intentionally resolved only when work runs. `readOnly`
filtering is labelled `LEGACY_READ_ONLY_FILTERED` instead of silently dropping a
tool.

## `readOnly` compatibility

`readOnly: true` remains a small, conservative **offline** baseline for local
tools already certified as `read` or `read-media`; it also disables package
scripts. Its old effect declaration is not expanded into a universal domain
taxonomy. A network query can be safe or billable depending on its provider, so
that judgment belongs to a capability-policy extension, not this core.

Domain policy and `readOnly` are independent filters. For example, a tool with
legacy effects `network,read` is excluded by `readOnly:true` even if an
extension would allow it; using the extension's query profile with
`readOnly:false` is required. Preflight reports that exact reason. Extensions do
not register, widen or weaken the legacy built-in baseline.

## Deliberate limits of API v1

- Native Host tools only. Package scripts remain outside this hook.
- Synchronous pure compilation/checks. No built-in UI, approval vault, billing
  ledger or policy DSL.
- A grant is scoped to one call and every Agent seat in that call, then narrowed
  by each role's declared tools and optional per-invocation `position` context.
  Seat-specific grants require additional profile entries or a separate
  provider until a concrete second use case justifies a first-class field.
- No automatic parent-to-child inheritance.
