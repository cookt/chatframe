"""Sidecar classifier: labels each turn asynchronously with a small model.

Runs OFF the hot path. Labels for turn N only need to land before turn N+1's
assembly. On failure or low confidence, the turn stays labeled CHAT and the
assembler degrades to raw recent-turns — structure only ever ADDS value.

Bootstrap the few-shot block from your own hand-labeled sessions; user label
overrides accumulate as the eval set (source='user' rows in `labels`).
"""

from __future__ import annotations

import json
import os

import anthropic

from .models import ASSISTANT_LABELS, USER_LABELS, Classification, Label

CLASSIFIER_MODEL = "claude-haiku-4-5-20251001"
CONFIDENCE_FLOOR = 0.6   # below this, surface a "?" chip in the UI

SYSTEM = """You label turns in a structured chat protocol. Respond ONLY with JSON:
{"label": <LABEL>, "confidence": 0..1, "reason": <short verbatim constraint or null>,
 "target_turn_ids": [ints], "new_goal": <string or null>}

User-turn labels:
  ACCEPT   - approves prior output as final ("looks good", "yes do that", "ship it")
  REJECT   - discards prior output; extract WHY into `reason` verbatim
  CORRECT  - amends a premise ("no, I meant X"); set target_turn_ids to the turn(s)
             stating the old premise
  PUSH     - opens a subtask under the current goal; set new_goal
  PIVOT    - abandons/replaces the current goal; set new_goal
  CLARIFY_RESP - answers a question the assistant asked
  PREEMPT  - unsolicited constraint ("before you suggest it, no Redis");
             extract it into `reason` verbatim
  META     - about the conversation itself ("summarize where we are")
  BUILD    - phase shift from ideation to concrete design ("ok how do I build this")
  CHAT     - none of the above

Assistant-turn labels:
  ARTIFACT - delivers code/doc/decision
  PROPOSAL - offers options awaiting a verdict
  CLARIFY_REQ - asks the user a question
  CLAIM    - asserts a fact later turns may rely on
  CHAT     - none of the above

A turn can imply a compound (e.g. ACCEPT + BUILD: "looks good, how do I build it").
Emit the label with the larger structural effect (stack ops > phase gates > CHAT)
and mention the secondary in `reason`."""


def classify_turn(role: str, content: str, context_snippet: str) -> Classification:
    """Classify one turn given a short window of preceding turns."""
    client = anthropic.Anthropic(api_key=os.environ["ANTHROPIC_API_KEY"])
    valid = USER_LABELS if role == "user" else ASSISTANT_LABELS

    try:
        resp = client.messages.create(
            model=CLASSIFIER_MODEL,
            max_tokens=300,
            system=SYSTEM,
            messages=[{
                "role": "user",
                "content": (f"Recent context:\n{context_snippet}\n\n"
                            f"Turn to label (role={role}):\n{content}"),
            }],
        )
        raw = resp.content[0].text.strip().removeprefix("```json").removesuffix("```")
        data = json.loads(raw)
        label = Label(data["label"])
        if label not in valid:
            raise ValueError(f"{label} invalid for role={role}")
        return Classification(
            label=label,
            confidence=float(data.get("confidence", 0.5)),
            reason=data.get("reason"),
            target_turn_ids=[int(t) for t in data.get("target_turn_ids", [])],
            new_goal=data.get("new_goal"),
        )
    except Exception:
        # Fail soft: unlabeled turns cost nothing, wrong stack ops cost a lot.
        return Classification(label=Label.CHAT, confidence=0.0)
