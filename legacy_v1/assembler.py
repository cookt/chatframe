"""Assembler: (store, session, budget) -> context. Pure w.r.t. the store —
no LLM calls, no mutation, deterministic. Same store state => same context.

Priority order under the budget:
  1. active invariants (pinned, always, with provenance)
  2. live frame stack with phases
  3. constraint sets, VERBATIM (rejections, corrections, preempts, clarify pairs)
  4. latest sealed artifacts (inline if small, by-reference otherwise)
  5. last-k raw turns for local coherence

Everything cut by the budget stays reachable via the expand_turn retrieval tool.
"""

from __future__ import annotations

from .models import AssembledContext
from .store import Store

ARTIFACT_INLINE_LIMIT = 4_000        # chars; beyond this, reference by hash
DEFAULT_RECENT_K = 6


def estimate_tokens(text: str) -> int:
    return max(1, len(text) // 4)    # crude; swap for a real tokenizer later


def assemble(store: Store, session_id: int, budget_tokens: int = 24_000,
             recent_k: int = DEFAULT_RECENT_K) -> AssembledContext:
    stack = store.live_stack(session_id)
    frame_ids = [f["id"] for f in stack]

    # 1. invariants — never cut
    invariants = [
        f"{inv['text']}  [origin: {inv['origin']}, turn {inv['source_turn_id']}]"
        for inv in store.active_invariants(frame_ids)
    ]

    # 2. frame stack — never cut
    frame_stack = [
        {"goal": f["goal"], "phase": f["phase"], "depth": f["depth"]}
        for f in stack
    ]

    # 3. constraints, verbatim
    constraints = [
        {"label": r["label"],
         "text": r["reason"] or r["content"],
         "turn_id": r["turn_id"]}
        for r in store.constraints_for_frames(frame_ids)
    ]

    # 4. artifacts for live frames — latest accepted version only
    qmarks = ",".join("?" * len(frame_ids)) or "NULL"
    art_rows = store.conn.execute(
        f"""SELECT a.name, a.stale, a.turn_id, a.content_hash, t.content
            FROM artifacts a JOIN turns t ON t.id = a.turn_id
            WHERE a.frame_id IN ({qmarks})""", frame_ids).fetchall()
    artifacts = []
    for a in art_rows:
        inline = len(a["content"]) <= ARTIFACT_INLINE_LIMIT
        artifacts.append({
            "name": a["name"],
            "stale": bool(a["stale"]),
            "turn_id": a["turn_id"],
            "content": a["content"] if inline else None,
            "hash": None if inline else a["content_hash"],
        })

    # 5. recent raw turns
    recent = [{"role": t["role"], "content": t["content"]}
              for t in store.recent_turns(session_id, recent_k)]

    ctx = AssembledContext(
        invariants=invariants, frame_stack=frame_stack,
        constraints=constraints, artifacts=artifacts, recent_turns=recent)

    # Budget enforcement: shed from the bottom of the priority list.
    # Recent turns shrink first, then large artifacts drop to by-reference.
    while _size(ctx) > budget_tokens and len(ctx.recent_turns) > 2:
        ctx.recent_turns.pop(0)
    for a in ctx.artifacts:
        if _size(ctx) <= budget_tokens:
            break
        if a["content"] is not None:
            a["hash"] = "(evicted; use expand_turn)"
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
    """Render AssembledContext as the system-side context block for the main call.
    The UI's 'context preview' renders exactly this string — that identity is
    the point."""
    lines: list[str] = []

    if ctx.invariants:
        lines.append("## Invariants (binding)")
        lines += [f"- {i}" for i in ctx.invariants]

    lines.append("\n## Goal stack (root -> current)")
    for f in ctx.frame_stack:
        indent = "  " * f["depth"]
        lines.append(f"{indent}- [{f['phase'].upper()}] {f['goal']}")

    if ctx.constraints:
        lines.append("\n## Constraints (verbatim, still in force)")
        lines += [f"- ({c['label']}) {c['text']}" for c in ctx.constraints]

    if ctx.artifacts:
        lines.append("\n## Accepted artifacts (latest versions)")
        for a in ctx.artifacts:
            flag = " [STALE — premise was corrected]" if a["stale"] else ""
            if a["content"] is not None:
                lines.append(f"### {a['name']}{flag}\n{a['content']}")
            else:
                lines.append(f"### {a['name']}{flag} (by reference: {a['hash']}; "
                             f"call expand_turn({a['turn_id']}) to load)")

    return "\n".join(lines)
