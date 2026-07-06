"""Proxy v2: tree-aware. New surface area vs v1:

  POST /message           append at HEAD (or explicit parent) -> reply child
  POST /rerun             re-render an assistant turn with edited context/params
                          -> sibling variant; optionally promote to HEAD
  POST /head              move HEAD (branch switch); old subtree stays
  GET  /transcript/{sid}  root -> HEAD walk
  GET  /variants/{tid}    variant group + receipts for a turn
  GET  /diff              receipt diff between two variants (structured)
  POST /context_op        pin/evict, anchored at HEAD (branch-scoped)
  POST /label, GET /turn/{id}, GET /context — as before, node-relative
"""

from __future__ import annotations

import json
import os

import anthropic
from fastapi import FastAPI
from pydantic import BaseModel

from .assembler import assemble, render_system_block, sections_json
from .classifier import CONFIDENCE_FLOOR, classify_turn
from .models import Classification, Label
from .store import Store

MAIN_MODEL = "claude-sonnet-4-6"
DB_PATH = os.environ.get("CHATFRAME_DB", "chatframe.db")

app = FastAPI()
store: Store = None  # type: ignore[assignment]


@app.on_event("startup")
def _startup() -> None:
    global store
    from pathlib import Path
    store = Store(DB_PATH) if Path(DB_PATH).exists() else Store.create(DB_PATH)


class NewSession(BaseModel):
    title: str
    goal: str


class UserMessage(BaseModel):
    session_id: int
    content: str
    parent_turn_id: int | None = None      # None = HEAD; set to branch mid-tree


class Rerun(BaseModel):
    turn_id: int                            # assistant turn to re-render
    budget: int | None = None
    model: str | None = None
    temperature: float | None = None
    pin: list[str] = []
    evict: list[str] = []
    promote_to_head: bool = False


class HeadMove(BaseModel):
    session_id: int
    turn_id: int


class ContextOp(BaseModel):
    session_id: int
    kind: str                               # pin | evict | clear
    target: str


class LabelOverride(BaseModel):
    turn_id: int
    label: str
    reason: str | None = None
    frame_id: int | None = None


def _call_main(system: str, messages: list[dict], model: str,
               temperature: float, max_tokens: int = 4_000) -> str:
    client = anthropic.Anthropic(api_key=os.environ["ANTHROPIC_API_KEY"])
    resp = client.messages.create(model=model, max_tokens=max_tokens,
                                  temperature=temperature, system=system,
                                  messages=messages)
    return "".join(b.text for b in resp.content if b.type == "text")


def _render_step(session_id: int, user_turn_id: int, budget: int,
                 model: str, temperature: float,
                 pins: set[str] | None = None,
                 evicts: set[str] | None = None) -> dict:
    """One render: assemble at the user node, call, record child + receipt.
    Used by both /message and /rerun — a re-run IS a render at an old node."""
    ctx = assemble(store, user_turn_id, budget_tokens=budget,
                   pin_overrides=pins, evict_overrides=evicts)
    system = render_system_block(ctx)
    reply = _call_main(system, [{"role": t["role"], "content": t["content"]}
                                for t in ctx.recent_turns], model, temperature)
    reply_turn = store.append_turn(session_id, "assistant", reply,
                                   parent_turn_id=user_turn_id,
                                   advance_head=False)
    params = {"model": model, "temperature": temperature, "budget": budget,
              "pins": sorted(pins or []), "evicts": sorted(evicts or [])}
    receipt_hash = store.record_render(reply_turn, system, sections_json(ctx), params)
    return {"reply": reply, "reply_turn_id": reply_turn,
            "receipt": receipt_hash, "params": params,
            "token_estimate": ctx.token_estimate}


@app.post("/session")
def new_session(req: NewSession):
    session_id, root_frame_id = store.open_session(req.title, req.goal)
    return {"session_id": session_id, "root_frame_id": root_frame_id}


@app.post("/message")
def message(req: UserMessage):
    turn_id = store.append_turn(req.session_id, "user", req.content,
                                parent_turn_id=req.parent_turn_id)
    view = store.view(turn_id)
    frame = view.live_stack[-1] if view.live_stack else None

    snippet = "\n".join(
        f"[{t['id']}] {t['role']}: {t['content'][:400]}"
        for t in store.recent_turns_at(turn_id, 6))
    cls = classify_turn("user", req.content, snippet)
    cls.frame_id = frame.id if frame else None
    store.add_label(turn_id, cls, source="model")
    if cls.confidence >= CONFIDENCE_FLOOR:
        store.apply_stack_effect(req.session_id, turn_id, cls)

    out = _render_step(req.session_id, turn_id, budget=24_000,
                       model=MAIN_MODEL, temperature=0.7)
    store.set_head(req.session_id, out["reply_turn_id"])

    reply_cls = classify_turn("assistant", out["reply"], snippet)
    reply_cls.frame_id = cls.frame_id
    store.add_label(out["reply_turn_id"], reply_cls, source="model")

    out["user_turn"] = {"turn_id": turn_id, "label": cls.label.value,
                        "confidence": cls.confidence,
                        "needs_review": cls.confidence < CONFIDENCE_FLOOR}
    return out


@app.post("/rerun")
def rerun(req: Rerun):
    """Sibling variant: same parent (the user turn), edited inputs, new receipt."""
    orig = store.conn.execute(
        "SELECT session_id, parent_turn_id, role FROM turns WHERE id = ?",
        (req.turn_id,)).fetchone()
    if orig is None or orig["role"] != "assistant":
        return {"error": "rerun targets an assistant turn"}
    prev = store.receipt(req.turn_id)
    prev_params = json.loads(prev["params_json"]) if prev else {}

    out = _render_step(
        orig["session_id"], orig["parent_turn_id"],
        budget=req.budget or prev_params.get("budget", 24_000),
        model=req.model or prev_params.get("model", MAIN_MODEL),
        temperature=req.temperature if req.temperature is not None
                    else prev_params.get("temperature", 0.7),
        pins=set(req.pin) or None, evicts=set(req.evict) or None)

    if req.promote_to_head:
        store.set_head(orig["session_id"], out["reply_turn_id"])
    out["variant_of"] = req.turn_id
    out["is_head"] = req.promote_to_head
    return out


@app.post("/head")
def move_head(req: HeadMove):
    store.set_head(req.session_id, req.turn_id)
    return {"ok": True, "head": req.turn_id}


@app.get("/transcript/{session_id}")
def transcript(session_id: int):
    return [{"turn_id": t["id"], "parent": t["parent_turn_id"],
             "role": t["role"], "content": t["content"]}
            for t in store.transcript(session_id)]


@app.get("/variants/{turn_id}")
def variants(turn_id: int):
    return [{"turn_id": v["id"], "seq": v["seq"],
             "receipt": v["assembly_hash"],
             "params": json.loads(v["params_json"]) if v["params_json"] else None}
            for v in store.variants(turn_id)]


@app.get("/diff")
def diff(a: int, b: int):
    """Receipt diff between two assistant turns: params delta + section-wise
    context delta. Diffing INPUTS, not prose."""
    ra, rb = store.receipt(a), store.receipt(b)
    if not ra or not rb:
        return {"error": "both turns need receipts"}
    pa, pb = json.loads(ra["params_json"]), json.loads(rb["params_json"])
    params_delta = {k: {"a": pa.get(k), "b": pb.get(k)}
                    for k in set(pa) | set(pb) if pa.get(k) != pb.get(k)}
    sa, sb = json.loads(ra["sections_json"]), json.loads(rb["sections_json"])
    section_delta = {}
    for key in ("invariants", "frame_stack", "constraints", "artifacts"):
        ja, jb = json.dumps(sa[key], sort_keys=True), json.dumps(sb[key], sort_keys=True)
        if ja != jb:
            section_delta[key] = {"a": sa[key], "b": sb[key]}
    return {"params": params_delta, "sections": section_delta,
            "assembly": {"a": ra["assembly_hash"], "b": rb["assembly_hash"]}}


@app.post("/context_op")
def context_op(req: ContextOp):
    """Pin/evict anchored at HEAD => applies to this branch's future renders."""
    h = store.head(req.session_id)
    store.add_context_op(h, req.kind, req.target)
    return {"ok": True, "anchored_at": h}


@app.post("/label")
def override_label(req: LabelOverride):
    cls = Classification(label=Label(req.label), confidence=1.0,
                         reason=req.reason, frame_id=req.frame_id)
    store.add_label(req.turn_id, cls, source="user")
    return {"ok": True}


@app.get("/context")
def context_preview(node: int, budget: int = 24_000):
    ctx = assemble(store, node, budget_tokens=budget)
    return {"rendered": render_system_block(ctx),
            "token_estimate": ctx.token_estimate}


@app.get("/turn/{turn_id}")
def expand_turn(turn_id: int):
    row = store.conn.execute(
        "SELECT role, content FROM turns WHERE id = ?", (turn_id,)).fetchone()
    return dict(row) if row else {"error": "not found"}
