"""Store: the single source of truth. All writers go through this module.

Turns are append-only. Labels are append-only per turn (latest effective wins,
user overrides beat model labels — see the `effective_labels` view). Frames and
artifacts mutate through explicit stack operations only.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path

from .models import Classification, EdgeType, Label

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "schema.sql"


class Store:
    def __init__(self, db_path: str | Path):
        self.conn = sqlite3.connect(str(db_path))
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys = ON")

    @classmethod
    def create(cls, db_path: str | Path) -> "Store":
        store = cls(db_path)
        store.conn.executescript(SCHEMA_PATH.read_text())
        return store

    # -- sessions / frames ----------------------------------------------------

    def open_session(self, title: str, root_goal: str) -> tuple[int, int]:
        cur = self.conn.execute(
            "INSERT INTO sessions (title) VALUES (?)", (title,))
        session_id = cur.lastrowid
        cur = self.conn.execute(
            "INSERT INTO frames (session_id, goal) VALUES (?, ?)",
            (session_id, root_goal))
        self.conn.commit()
        return session_id, cur.lastrowid

    def live_stack(self, session_id: int) -> list[sqlite3.Row]:
        return self.conn.execute(
            "SELECT * FROM live_stack WHERE session_id = ? ORDER BY depth",
            (session_id,)).fetchall()

    def current_frame(self, session_id: int) -> sqlite3.Row:
        stack = self.live_stack(session_id)
        if not stack:
            raise RuntimeError(f"session {session_id} has no live frames")
        return stack[-1]

    # -- turns ------------------------------------------------------------------

    def append_turn(self, session_id: int, role: str, content: str) -> int:
        idx = self.conn.execute(
            "SELECT COALESCE(MAX(idx), -1) + 1 FROM turns WHERE session_id = ?",
            (session_id,)).fetchone()[0]
        h = hashlib.sha256(content.encode()).hexdigest()
        cur = self.conn.execute(
            "INSERT INTO turns (session_id, idx, role, content, content_hash) "
            "VALUES (?, ?, ?, ?, ?)",
            (session_id, idx, role, content, h))
        self.conn.commit()
        return cur.lastrowid

    def recent_turns(self, session_id: int, k: int) -> list[sqlite3.Row]:
        rows = self.conn.execute(
            "SELECT * FROM turns WHERE session_id = ? ORDER BY idx DESC LIMIT ?",
            (session_id, k)).fetchall()
        return list(reversed(rows))

    # -- labels & edges ----------------------------------------------------------

    def add_label(self, turn_id: int, cls: Classification, source: str) -> int:
        """source='user' rows are ground truth; assembler reads effective_labels."""
        cur = self.conn.execute(
            "INSERT INTO labels (turn_id, label, frame_id, confidence, source, reason) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (turn_id, cls.label.value, cls.frame_id,
             None if source == "user" else cls.confidence, source, cls.reason))
        self.conn.commit()
        return cur.lastrowid

    def add_edge(self, from_turn: int, type_: EdgeType, source: str,
                 to_turn: int | None = None, to_frame: int | None = None) -> int:
        cur = self.conn.execute(
            "INSERT INTO edges (from_turn, to_turn, to_frame, type, source) "
            "VALUES (?, ?, ?, ?, ?)",
            (from_turn, to_turn, to_frame, type_.value, source))
        self.conn.commit()
        return cur.lastrowid

    def constraints_for_frames(self, frame_ids: list[int]) -> list[sqlite3.Row]:
        """Verbatim constraint set: REJECT reasons, CORRECTs, PREEMPTs, CLARIFY pairs."""
        if not frame_ids:
            return []
        qmarks = ",".join("?" * len(frame_ids))
        return self.conn.execute(
            f"""SELECT el.label, el.reason, el.turn_id, t.content
                FROM effective_labels el JOIN turns t ON t.id = el.turn_id
                WHERE el.frame_id IN ({qmarks})
                  AND el.label IN ('REJECT', 'CORRECT', 'PREEMPT', 'CLARIFY_RESP')
                ORDER BY t.idx""",
            frame_ids).fetchall()

    # -- stack operations (applied AFTER classification) ---------------------------

    def apply_stack_effect(self, session_id: int, turn_id: int,
                           cls: Classification) -> None:
        """Translate a label into its effect on frames/artifacts/invariants."""
        frame = self.current_frame(session_id)

        if cls.label == Label.PUSH:
            self.conn.execute(
                "INSERT INTO frames (session_id, parent_frame_id, goal, opened_by_turn) "
                "VALUES (?, ?, ?, ?)",
                (session_id, frame["id"], cls.new_goal or "(unnamed subtask)", turn_id))

        elif cls.label == Label.PIVOT:
            # Archive current frame subtree; replace with a sibling under its parent.
            self.conn.execute(
                "UPDATE frames SET status = 'archived', closed_by_turn = ? "
                "WHERE id = ?", (turn_id, frame["id"]))
            self.add_edge(turn_id, EdgeType.ARCHIVES, "model", to_frame=frame["id"])
            self.conn.execute(
                "INSERT INTO frames (session_id, parent_frame_id, goal, opened_by_turn) "
                "VALUES (?, ?, ?, ?)",
                (session_id, frame["parent_frame_id"], cls.new_goal or "(pivot)", turn_id))

        elif cls.label == Label.ACCEPT:
            for t in cls.target_turn_ids:
                self.add_edge(turn_id, EdgeType.SEALS, "model", to_turn=t)
            # Pop only non-root frames; sealing the root just commits the artifact.
            if frame["parent_frame_id"] is not None:
                self.conn.execute(
                    "UPDATE frames SET status = 'popped', closed_by_turn = ? "
                    "WHERE id = ?", (turn_id, frame["id"]))
                # Frame-scoped invariants die with their frame.
                self.conn.execute(
                    "UPDATE invariants SET active = 0 "
                    "WHERE scope = 'frame' AND frame_id = ?", (frame["id"],))

        elif cls.label == Label.BUILD:
            self.conn.execute(
                "UPDATE frames SET phase = 'build' WHERE id = ?", (frame["id"],))

        elif cls.label in (Label.CORRECT, Label.REJECT):
            for t in cls.target_turn_ids:
                self.add_edge(turn_id, EdgeType.TARGETS, "model", to_turn=t)
            # NOTE: staleness propagation is the offline job's business, not the
            # hot path's. v1 flags descendants; it does not auto-repair.

        self.conn.commit()

    # -- artifacts / invariants -------------------------------------------------

    def upsert_artifact(self, frame_id: int, name: str, turn_id: int) -> None:
        h = self.conn.execute(
            "SELECT content_hash FROM turns WHERE id = ?", (turn_id,)).fetchone()[0]
        self.conn.execute(
            "INSERT INTO artifacts (frame_id, name, turn_id, content_hash) "
            "VALUES (?, ?, ?, ?) "
            "ON CONFLICT (frame_id, name) DO UPDATE SET "
            "turn_id = excluded.turn_id, content_hash = excluded.content_hash, "
            "stale = 0", (frame_id, name, turn_id, h))
        self.conn.commit()

    def active_invariants(self, frame_ids: list[int]) -> list[sqlite3.Row]:
        qmarks = ",".join("?" * len(frame_ids)) or "NULL"
        return self.conn.execute(
            f"""SELECT * FROM invariants
                WHERE active = 1
                  AND (scope = 'global' OR frame_id IN ({qmarks}))
                ORDER BY created_at""",
            frame_ids).fetchall()

    def add_invariant(self, text: str, origin: str, scope: str = "global",
                      frame_id: int | None = None,
                      source_turn_id: int | None = None) -> int:
        cur = self.conn.execute(
            "INSERT INTO invariants (text, scope, frame_id, origin, source_turn_id) "
            "VALUES (?, ?, ?, ?, ?)",
            (text, scope, frame_id, origin, source_turn_id))
        self.conn.commit()
        return cur.lastrowid
