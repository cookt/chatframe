"""Proxy: the process boundary. UI talks to this; this talks to the Anthropic API.

Per exchange:
  1. append user turn to store
  2. classify it (sync here for simplicity; make async once the UI exists —
     labels for turn N only need to land before turn N+1's assembly)
  3. apply stack effects
  4. assemble context (pure) -> main model call
  5. append + classify assistant turn
  6. return response + the assembled context (for the UI's context preview)

Failure posture: classifier down => CHAT labels => assembler falls back to
recent raw turns => system degrades to a plain chat client.
"""

from __future__ import annotations

import os

import anthropic
from fastapi import FastAPI
from pydantic import BaseModel

from .assembler import assemble, render_system_block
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
    store = (Store(DB_PATH) if Path(DB_PATH).exists() else Store.create(DB_PATH))


# -- request/response shapes ---------------------------------------------------

class NewSession(BaseModel):
    title: str
    goal: str


class UserMessage(BaseModel):
    session_id: int
    content: str


class LabelOverride(BaseModel):
    turn_id: int
    label: str
    reason: str | None = None
    frame_id: int | None = None


# -- endpoints -------------------------------------------------------------------

@app.post("/session")
def new_session(req: NewSession):
    session_id, root_frame_id = store.open_session(req.title, req.goal)
    return {"session_id": session_id, "root_frame_id": root_frame_id}


@app.post("/message")
def message(req: UserMessage):
    frame = store.current_frame(req.session_id)

    # 1. append user turn
    turn_id = store.append_turn(req.session_id, "user", req.content)

    # 2. classify (sync for now)
    snippet = "\n".join(
        f"[{t['idx']}] {t['role']}: {t['content'][:400]}"
        for t in store.recent_turns(req.session_id, 6))
    cls = classify_turn("user", req.content, snippet)
    cls.frame_id = frame["id"]
    store.add_label(turn_id, cls, source="model")

    # 3. stack effects (skip if the classifier punted)
    if cls.confidence >= CONFIDENCE_FLOOR:
        store.apply_stack_effect(req.session_id, turn_id, cls)

    # 4. assemble -> main call
    ctx = assemble(store, req.session_id)
    client = anthropic.Anthropic(api_key=os.environ["ANTHROPIC_API_KEY"])
    resp = client.messages.create(
        model=MAIN_MODEL,
        max_tokens=4_000,
        system=render_system_block(ctx),
        messages=[{"role": t["role"], "content": t["content"]}
                  for t in ctx.recent_turns],
    )
    reply = "".join(b.text for b in resp.content if b.type == "text")

    # 5. record + classify assistant turn
    reply_turn_id = store.append_turn(req.session_id, "assistant", reply)
    reply_cls = classify_turn("assistant", reply, snippet)
    reply_cls.frame_id = frame["id"]
    store.add_label(reply_turn_id, reply_cls, source="model")

    # 6. respond; include context + label chips so the UI shows working memory
    return {
        "reply": reply,
        "reply_turn_id": reply_turn_id,
        "user_turn": {"turn_id": turn_id, "label": cls.label.value,
                      "confidence": cls.confidence,
                      "needs_review": cls.confidence < CONFIDENCE_FLOOR},
        "context_preview": render_system_block(ctx),
        "token_estimate": ctx.token_estimate,
    }


@app.post("/label")
def override_label(req: LabelOverride):
    """User overrides always win and become the classifier's eval set."""
    cls = Classification(label=Label(req.label), confidence=1.0,
                         reason=req.reason, frame_id=req.frame_id)
    store.add_label(req.turn_id, cls, source="user")
    return {"ok": True}


@app.get("/session/{session_id}/stack")
def stack(session_id: int):
    return [dict(f) for f in store.live_stack(session_id)]


@app.get("/session/{session_id}/context")
def context_preview(session_id: int):
    ctx = assemble(store, session_id)
    return {"rendered": render_system_block(ctx),
            "token_estimate": ctx.token_estimate}


@app.get("/turn/{turn_id}")
def expand_turn(turn_id: int):
    """Retrieval tool target: anything the budget cut stays reachable."""
    row = store.conn.execute(
        "SELECT role, content FROM turns WHERE id = ?", (turn_id,)).fetchone()
    return dict(row) if row else {"error": "not found"}
