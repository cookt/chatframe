# chatframe

A conversation DOM: a chat interface where the structure of the conversation —
goal stack, typed turns, constraints, memories, branches — is a first-class,
user-visible, user-editable data structure, and the LLM's context is assembled
from that structure by a pure function rather than by dragging a transcript.

## Core ideas

1. **The index IS the context.** The store (turn tree + labels + edges + frames
   + invariants) is the source of truth; the assembled context is a pure,
   deterministic view over it. The UI's "working memory" rail renders the same
   string the model receives — legible, user-correctable compression instead of
   invisible summarization.

2. **Typed turns with stack effects.** A sidecar classifier labels each turn
   (ACCEPT / REJECT / CORRECT / PUSH / PIVOT / PREEMPT / BUILD / …); labels map
   to operations on a goal stack and to retention policy (rejection reasons and
   corrections survive verbatim; deliberation compresses). User overrides beat
   model labels and accumulate as the classifier's eval set.

3. **Conversations are trees.** Turns have parents; sessions have a HEAD; the
   transcript is the root→HEAD walk. Re-running a step with different context
   or params creates a sibling variant. Every assistant turn carries a
   *receipt* — a content-addressed hash of exactly the assembled context and
   params that produced it — so variants are compared by diffing inputs, not
   prose.

4. **Path-derived state.** Because branches can disagree, session state is
   never stored mutably: frame status/phase, artifact versions, and pin/evict
   steering are event rows anchored to turns, folded along the path at read
   time. The only mutable session state is the HEAD pointer.

5. **Memory with provenance, never silent.** Global (cross-session) memories
   and frame-scoped invariants are pinned atop every assembly with origin and
   provenance. Mined candidates from offline jobs require explicit review
   before they ever enter context.

## Layout

```
schema.sql              current schema (tree / event-sourced, "v2")
chatframe/
  models.py             label taxonomy, edge types, shared dataclasses
  store.py              the DOM: tree walks, event folds, receipts
  assembler.py          pure (store, node, budget) -> context; render + hash
  classifier.py         Haiku sidecar; fails soft to CHAT
  proxy.py              FastAPI: /message /rerun /head /diff /context_op ...
legacy_v1/              first linear-history implementation, for reference
ui/
  ui_draft_v1_dark.jsx          instrument-panel dark draft
  ui_draft_v2_shadcn.jsx        light restyle; pin/evict, budget slider, minimap
  ui_draft_v3_memory.jsx        + memory tray (global/session/mined review)
  ui_draft_v4_dom_variants.jsx  + variant tabs, receipts, fork lanes, inspector
dataflow.mermaid        architecture diagram (drawn for v1; hot path & jobs
                        still accurate — tree/receipt layer not yet redrawn)
```

## Running

```bash
pip install fastapi anthropic uvicorn
export ANTHROPIC_API_KEY=...
uvicorn chatframe.proxy:app --reload
```

UI drafts are self-contained React components (mock data, no wiring yet).

## Build order / status

- [x] Store + pure assembler + smoke tests (branch-divergent frame state,
      path-scoped pins, variant groups, receipts)
- [x] Classifier prompt + fail-soft wiring
- [x] UI drafts v1–v4 (mock data)
- [ ] Resume test: hand-label a real session; verify a fresh instance resumes
      from `render_system_block(assemble(store, HEAD))` alone — per branch
- [ ] Wire UI to proxy (pins/evicts/budget/label overrides round-trip)
- [ ] CORRECT-propagation job (writes `stales` edges; machinery is plumbed,
      nothing emits them yet)
- [ ] Offline jobs: invariant promotion, skill mining (+ dismissals as
      negative signal)
- [ ] Async classifier; PathView memoization if sessions get deep

## Known sharp edges

- `constraints_at` trusts the classifier's frame stamping; a mis-stamped frame
  silently drops a constraint from context. Surface frame attribution in the
  inspector before trusting it.
- Root PIVOT archives the root frame and opens a sibling root — chosen
  deliberately; forbid it if you'd rather force explicit session close.
- Token counting is `len/4`; swap in a real tokenizer before budget numbers
  mean anything.
