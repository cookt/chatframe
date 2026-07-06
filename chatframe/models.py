"""Shared types: labels, stack effects, and the assembled-context contract."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum


class Label(str, Enum):
    # -- user-turn labels ----------------------------------------------------
    ACCEPT = "ACCEPT"              # seals current frame's pending artifact; may pop
    REJECT = "REJECT"              # discard output, KEEP the reason verbatim
    CORRECT = "CORRECT"            # overwrite a premise; triggers staleness prop
    PUSH = "PUSH"                  # open a subtask frame
    PIVOT = "PIVOT"                # replace a frame; archive its subtree
    CLARIFY_RESP = "CLARIFY_RESP"  # answers a pending CLARIFY_REQ
    PREEMPT = "PREEMPT"            # unsolicited constraint (no matching REQ)
    META = "META"                  # operates on the index itself; not task record
    BUILD = "BUILD"                # phase gate: ideate -> build on current frame
    # -- assistant-turn labels -----------------------------------------------
    ARTIFACT = "ARTIFACT"          # code/doc/decision; referenced by hash
    PROPOSAL = "PROPOSAL"          # options awaiting verdict; unpaired = dangling
    CLARIFY_REQ = "CLARIFY_REQ"    # question to user; unpaired = open loop
    CLAIM = "CLAIM"                # factual assertion downstream turns rely on
    # -- fallback --------------------------------------------------------------
    CHAT = "CHAT"                  # no structural effect


USER_LABELS = {
    Label.ACCEPT, Label.REJECT, Label.CORRECT, Label.PUSH, Label.PIVOT,
    Label.CLARIFY_RESP, Label.PREEMPT, Label.META, Label.BUILD, Label.CHAT,
}
ASSISTANT_LABELS = {
    Label.ARTIFACT, Label.PROPOSAL, Label.CLARIFY_REQ, Label.CLAIM, Label.CHAT,
}

# Labels whose text must survive verbatim into assembled context.
CONSTRAINT_LABELS = {Label.REJECT, Label.CORRECT, Label.PREEMPT, Label.CLARIFY_RESP}


class EdgeType(str, Enum):
    TARGETS = "targets"        # CORRECT/REJECT -> offending turn
    SEALS = "seals"            # ACCEPT -> committed turn span
    ARCHIVES = "archives"      # PIVOT -> archived frame
    PAIRS_WITH = "pairs_with"  # CLARIFY_RESP <-> CLARIFY_REQ
    STALES = "stales"          # correction propagation -> suspect descendant


@dataclass
class Classification:
    """Sidecar classifier output for a single turn."""
    label: Label
    confidence: float
    frame_id: int | None = None
    reason: str | None = None            # e.g. extracted rejection reason
    target_turn_ids: list[int] = field(default_factory=list)
    new_goal: str | None = None          # for PUSH / PIVOT: goal text of new frame


@dataclass
class AssembledContext:
    """What the assembler hands the main model. Pure data; rendering is separate."""
    invariants: list[str]
    frame_stack: list[dict]              # [{goal, phase, depth}], root-first
    constraints: list[dict]              # [{label, text, turn_id}] verbatim
    artifacts: list[dict]                # [{name, content|hash, stale, turn_id}]
    recent_turns: list[dict]             # last-k raw [{role, content}]
    token_estimate: int = 0
