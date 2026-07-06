"""Assembler v2: (store, node_id, budget, overrides) -> context.

Still pure. Now node-relative: it assembles the context AS SEEN FROM any turn
in the tree, which makes both normal messaging (node = HEAD) and re-runs
(node = some historical turn, with overrides) the same code path.

Pin/evict resolution order: explicit overrides (re-run panel) beat path
context_ops beat the budget. Pins bind to artifact NAMES, not turns, so a pin
always follows the latest accepted version on the path.
"""

from __future__ import annotations

import json
from dataclasses import asdict

from .models import AssembledContext
from .store import Store

ARTIFACT_INLINE_LIMIT = 4_000
DEFAULT_RECENT_K = 6


def estimate_tokens(text: str) -> int:
    return max(1, len(text) // 4)


def assemble(store: Store, node_id: int, budget_tokens: int = 24_000,
             recent_k: int = DEFAULT_RECENT_K,
             pin_overrides: set[str] | None = None,
             evict_overrides: set[str] | None = None) -> AssembledContext:
    view = store.view(node_id)
    pins = (view.pins | (pin_overrides or set())) - (evict_overrides or set())
    evictions = (view.evictions | (evict_overrides or set())) - (pin_overrides or set())

    invariants = [
        f"{inv['text']}  [{inv['origin']}"
        + (f", turn {inv['source_turn_id']}" if inv["source_turn_id"] else "")
        + "]"
        for inv in store.invariants_at(view)
    ]

    frame_stack = [
        {"goal": f.goal, "phase": f.phase, "depth": f.depth}
        for f in view.live_stack
    ]

    constraints = [
        {"label": r["label"], "text": r["reason"] or r["content"], "turn_id": r["turn_id"]}
        for r in store.constraints_at(node_id, view)
    ]

    stale = store.stale_names_at(view)
    artifacts = []
    for name, content_turn in view.artifacts.items():
        if name in evictions:
            continue
        content = store.conn.execute(
            "SELECT content, content_hash FROM turns WHERE id = ?",
            (content_turn,)).fetchone()
        inline = len(content["content"]) <= ARTIFACT_INLINE_LIMIT or name in pins
        artifacts.append({
            "name": name, "stale": name in stale, "turn_id": content_turn,
            "pinned": name in pins,
            "content": content["content"] if inline else None,
            "hash": None if inline else content["content_hash"][:12],
        })

    recent = [{"role": t["role"], "content": t["content"]}
              for t in store.recent_turns_at(node_id, recent_k)]

    ctx = AssembledContext(
        invariants=invariants, frame_stack=frame_stack,
        constraints=constraints, artifacts=artifacts, recent_turns=recent)

    # budget: shed recent turns first, then unpinned artifacts drop to reference
    while _size(ctx) > budget_tokens and len(ctx.recent_turns) > 2:
        ctx.recent_turns.pop(0)
    for a in ctx.artifacts:
        if _size(ctx) <= budget_tokens:
            break
        if a["content"] is not None and not a["pinned"]:
            a["hash"] = "(cut by budget; expand_turn to recover)"
            a["content"] = None

    ctx.token_estimate = _size(ctx)
    return ctx


def _size(ctx: AssembledContext) -> int:
    total = 0
    for inv in ctx.invariants:
        total += estimate_tokens(inv)
    for f in ctx.frame_stack:
        total += estimate_tokens(f["goal"]) + 8
    for c in ctx.constraints:
        total += estimate_tokens(c["text"]) + 8
    for a in ctx.artifacts:
        total += estimate_tokens(a["content"] or a["name"]) + 8
    for t in ctx.recent_turns:
        total += estimate_tokens(t["content"]) + 4
    return total


def render_system_block(ctx: AssembledContext) -> str:
    lines: list[str] = []
    if ctx.invariants:
        lines.append("## Invariants (binding)")
        lines += [f"- {i}" for i in ctx.invariants]
    lines.append("\n## Goal stack (root -> current)")
    for f in ctx.frame_stack:
        lines.append(f"{'  ' * f['depth']}- [{f['phase'].upper()}] {f['goal']}")
    if ctx.constraints:
        lines.append("\n## Constraints (verbatim, still in force)")
        lines += [f"- ({c['label']}) {c['text']}" for c in ctx.constraints]
    if ctx.artifacts:
        lines.append("\n## Accepted artifacts (latest on this branch)")
        for a in ctx.artifacts:
            flag = " [STALE — premise was corrected]" if a["stale"] else ""
            if a["content"] is not None:
                lines.append(f"### {a['name']}{flag}\n{a['content']}")
            else:
                lines.append(f"### {a['name']}{flag} (ref {a['hash']}; "
                             f"expand_turn({a['turn_id']}) to load)")
    return "\n".join(lines)


def sections_json(ctx: AssembledContext) -> str:
    """Structured form persisted alongside the rendered block, so receipt
    diffs can be computed section-wise instead of textually."""
    return json.dumps(asdict(ctx), sort_keys=True)
