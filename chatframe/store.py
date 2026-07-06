"""Store v2: the conversation DOM.

Reads are path-relative: every query about session state takes a node (turn id)
and answers "as seen from this node," by walking root->node and folding event
rows (frame_ops, artifact_ops, context_ops) in path order. Writes are events;
the only mutable session state is the HEAD pointer.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path

from .models import Classification, EdgeType, Label

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "schema.sql"


@dataclass
class FrameState:
    id: int
    goal: str
    parent_frame_id: int | None
    status: str = "live"          # live | popped | archived
    phase: str = "ideate"         # ideate | build | harden
    depth: int = 0


@dataclass
class PathView:
    """Everything path-dependent, folded once per read."""
    turn_ids: list[int]
    frames: dict[int, FrameState]
    live_stack: list[FrameState]              # root-first
    artifacts: dict[str, int]                 # name -> content_turn_id
    pins: set[str] = field(default_factory=set)
    evictions: set[str] = field(default_factory=set)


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

    # -- sessions ----------------------------------------------------------------

    def open_session(self, title: str, root_goal: str) -> tuple[int, int]:
        cur = self.conn.execute("INSERT INTO sessions (title) VALUES (?)", (title,))
        session_id = cur.lastrowid
        cur = self.conn.execute(
            "INSERT INTO frames (session_id, goal) VALUES (?, ?)",
            (session_id, root_goal))
        root_frame = cur.lastrowid
        # genesis op: root frame opens before any turn exists
        self.conn.execute(
            "INSERT INTO frame_ops (turn_id, frame_id, op) VALUES (NULL, ?, 'open')",
            (root_frame,))
        self.conn.commit()
        return session_id, root_frame

    def head(self, session_id: int) -> int | None:
        return self.conn.execute(
            "SELECT head_turn_id FROM sessions WHERE id = ?",
            (session_id,)).fetchone()[0]

    def set_head(self, session_id: int, turn_id: int) -> None:
        """Move HEAD. Old subtree becomes an inactive branch; nothing is lost."""
        self.conn.execute(
            "UPDATE sessions SET head_turn_id = ? WHERE id = ?",
            (turn_id, session_id))
        self.conn.commit()

    # -- tree ---------------------------------------------------------------------

    def append_turn(self, session_id: int, role: str, content: str,
                    parent_turn_id: int | None = None,
                    advance_head: bool = True) -> int:
        """parent defaults to HEAD. A second assistant child under the same
        parent IS a variant — no special casing needed."""
        if parent_turn_id is None:
            parent_turn_id = self.head(session_id)
        seq = self.conn.execute(
            "SELECT COALESCE(MAX(seq), -1) + 1 FROM turns WHERE session_id = ?",
            (session_id,)).fetchone()[0]
        h = hashlib.sha256(content.encode()).hexdigest()
        cur = self.conn.execute(
            "INSERT INTO turns (session_id, parent_turn_id, seq, role, content, content_hash) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (session_id, parent_turn_id, seq, role, content, h))
        turn_id = cur.lastrowid
        if advance_head:
            self.conn.execute(
                "UPDATE sessions SET head_turn_id = ? WHERE id = ?",
                (turn_id, session_id))
        self.conn.commit()
        return turn_id

    def path(self, node_id: int) -> list[int]:
        """Turn ids root -> node."""
        rows = self.conn.execute(
            """WITH RECURSIVE up(id, parent, depth) AS (
                   SELECT id, parent_turn_id, 0 FROM turns WHERE id = ?
                   UNION ALL
                   SELECT t.id, t.parent_turn_id, up.depth + 1
                   FROM turns t JOIN up ON t.id = up.parent
               ) SELECT id FROM up ORDER BY depth DESC""",
            (node_id,)).fetchall()
        return [r["id"] for r in rows]

    def transcript(self, session_id: int) -> list[sqlite3.Row]:
        h = self.head(session_id)
        if h is None:
            return []
        ids = self.path(h)
        qmarks = ",".join("?" * len(ids))
        rows = self.conn.execute(
            f"SELECT * FROM turns WHERE id IN ({qmarks})", ids).fetchall()
        by_id = {r["id"]: r for r in rows}
        return [by_id[i] for i in ids]

    def variants(self, turn_id: int) -> list[sqlite3.Row]:
        """Siblings of an assistant turn = the variant group, with receipts."""
        row = self.conn.execute(
            "SELECT parent_turn_id, role FROM turns WHERE id = ?", (turn_id,)).fetchone()
        return self.conn.execute(
            """SELECT t.*, r.assembly_hash, r.params_json
               FROM turns t LEFT JOIN renders r ON r.turn_id = t.id
               WHERE t.parent_turn_id IS ? AND t.role = ? ORDER BY t.seq""",
            (row["parent_turn_id"], row["role"])).fetchall()

    # -- the fold: path -> state -----------------------------------------------------

    def view(self, node_id: int) -> PathView:
        pids = self.path(node_id)
        qmarks = ",".join("?" * len(pids))

        # frame identities for the session
        session_id = self.conn.execute(
            "SELECT session_id FROM turns WHERE id = ?", (node_id,)).fetchone()[0]
        frames = {
            r["id"]: FrameState(r["id"], r["goal"], r["parent_frame_id"])
            for r in self.conn.execute(
                "SELECT * FROM frames WHERE session_id = ?", (session_id,))
        }

        # fold frame ops: genesis (turn NULL) first, then path order
        ops = self.conn.execute(
            f"""SELECT fo.* FROM frame_ops fo
                WHERE fo.turn_id IS NULL OR fo.turn_id IN ({qmarks})
                ORDER BY fo.id""", pids).fetchall()
        opened: list[int] = []
        for op in ops:
            f = frames[op["frame_id"]]
            if op["op"] == "open":
                f.status = "live"; opened.append(f.id)
            elif op["op"] == "pop":
                f.status = "popped"
            elif op["op"] == "archive":
                f.status = "archived"
            elif op["op"] == "phase_build":
                f.phase = "build"
            elif op["op"] == "phase_harden":
                f.phase = "harden"

        live = [frames[i] for i in opened if frames[i].status == "live"]
        for i, f in enumerate(live):
            f.depth = i

        # fold artifact ops
        arts: dict[str, int] = {}
        for r in self.conn.execute(
                f"""SELECT * FROM artifact_ops WHERE turn_id IN ({qmarks})
                    ORDER BY id""", pids):
            arts[r["name"]] = r["content_turn_id"]

        # fold context ops
        pins: set[str] = set(); evict: set[str] = set()
        for r in self.conn.execute(
                f"""SELECT * FROM context_ops WHERE turn_id IN ({qmarks})
                    ORDER BY id""", pids):
            pins.discard(r["target"]); evict.discard(r["target"])
            if r["kind"] == "pin":
                pins.add(r["target"])
            elif r["kind"] == "evict":
                evict.add(r["target"])

        return PathView(turn_ids=pids, frames=frames, live_stack=live,
                        artifacts=arts, pins=pins, evictions=evict)

    # -- path-relative queries ---------------------------------------------------

    def recent_turns_at(self, node_id: int, k: int) -> list[sqlite3.Row]:
        ids = self.path(node_id)[-k:]
        qmarks = ",".join("?" * len(ids))
        rows = self.conn.execute(
            f"SELECT * FROM turns WHERE id IN ({qmarks})", ids).fetchall()
        by_id = {r["id"]: r for r in rows}
        return [by_id[i] for i in ids]

    def constraints_at(self, node_id: int, view: PathView) -> list[sqlite3.Row]:
        live_ids = [f.id for f in view.live_stack]
        if not view.turn_ids or not live_ids:
            return []
        tq = ",".join("?" * len(view.turn_ids))
        fq = ",".join("?" * len(live_ids))
        return self.conn.execute(
            f"""SELECT el.label, el.reason, el.turn_id, t.content
                FROM effective_labels el JOIN turns t ON t.id = el.turn_id
                WHERE el.turn_id IN ({tq}) AND el.frame_id IN ({fq})
                  AND el.label IN ('REJECT','CORRECT','PREEMPT','CLARIFY_RESP')
                ORDER BY t.seq""",
            [*view.turn_ids, *live_ids]).fetchall()

    def invariants_at(self, view: PathView) -> list[sqlite3.Row]:
        """Global actives + frame-scoped whose frame is live ON THIS PATH."""
        live_ids = [f.id for f in view.live_stack]
        fq = ",".join("?" * len(live_ids)) or "NULL"
        return self.conn.execute(
            f"""SELECT * FROM invariants
                WHERE (scope = 'global' AND active = 1)
                   OR (scope = 'frame' AND frame_id IN ({fq}))
                ORDER BY created_at""", live_ids).fetchall()

    def stale_names_at(self, view: PathView) -> set[str]:
        """Artifact names whose content turn is targeted by a stales edge
        originating on this path."""
        if not view.artifacts:
            return set()
        content_ids = list(view.artifacts.values())
        tq = ",".join("?" * len(view.turn_ids))
        cq = ",".join("?" * len(content_ids))
        hit = {r["to_turn"] for r in self.conn.execute(
            f"""SELECT to_turn FROM edges
                WHERE type = 'stales' AND from_turn IN ({tq}) AND to_turn IN ({cq})""",
            [*view.turn_ids, *content_ids])}
        return {n for n, cid in view.artifacts.items() if cid in hit}

    # -- writes: labels, edges, ops -------------------------------------------------

    def add_label(self, turn_id: int, cls: Classification, source: str) -> int:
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

    def add_context_op(self, turn_id: int, kind: str, target: str) -> None:
        self.conn.execute(
            "INSERT INTO context_ops (turn_id, kind, target) VALUES (?, ?, ?)",
            (turn_id, kind, target))
        self.conn.commit()

    def add_artifact_op(self, turn_id: int, frame_id: int, name: str,
                        content_turn_id: int) -> None:
        self.conn.execute(
            "INSERT INTO artifact_ops (turn_id, frame_id, name, content_turn_id) "
            "VALUES (?, ?, ?, ?)", (turn_id, frame_id, name, content_turn_id))
        self.conn.commit()

    def apply_stack_effect(self, session_id: int, turn_id: int,
                           cls: Classification) -> None:
        """Labels -> frame_ops events. All effects are anchored to turn_id, so
        they exist only on branches that pass through this turn."""
        view = self.view(turn_id)
        current = view.live_stack[-1] if view.live_stack else None
        if current is None:
            return

        if cls.label == Label.PUSH:
            cur = self.conn.execute(
                "INSERT INTO frames (session_id, parent_frame_id, goal) VALUES (?, ?, ?)",
                (session_id, current.id, cls.new_goal or "(unnamed subtask)"))
            self.conn.execute(
                "INSERT INTO frame_ops (turn_id, frame_id, op) VALUES (?, ?, 'open')",
                (turn_id, cur.lastrowid))

        elif cls.label == Label.PIVOT:
            self.conn.execute(
                "INSERT INTO frame_ops (turn_id, frame_id, op) VALUES (?, ?, 'archive')",
                (turn_id, current.id))
            self.add_edge(turn_id, EdgeType.ARCHIVES, "model", to_frame=current.id)
            cur = self.conn.execute(
                "INSERT INTO frames (session_id, parent_frame_id, goal) VALUES (?, ?, ?)",
                (session_id, current.parent_frame_id, cls.new_goal or "(pivot)"))
            self.conn.execute(
                "INSERT INTO frame_ops (turn_id, frame_id, op) VALUES (?, ?, 'open')",
                (turn_id, cur.lastrowid))

        elif cls.label == Label.ACCEPT:
            for t in cls.target_turn_ids:
                self.add_edge(turn_id, EdgeType.SEALS, "model", to_turn=t)
            if current.parent_frame_id is not None:      # root seals, never pops
                self.conn.execute(
                    "INSERT INTO frame_ops (turn_id, frame_id, op) VALUES (?, ?, 'pop')",
                    (turn_id, current.id))

        elif cls.label == Label.BUILD:
            self.conn.execute(
                "INSERT INTO frame_ops (turn_id, frame_id, op) VALUES (?, ?, 'phase_build')",
                (turn_id, current.id))

        elif cls.label in (Label.CORRECT, Label.REJECT):
            for t in cls.target_turn_ids:
                self.add_edge(turn_id, EdgeType.TARGETS, "model", to_turn=t)

        self.conn.commit()

    # -- renders / receipts ------------------------------------------------------------

    def record_render(self, turn_id: int, rendered: str, sections_json: str,
                      params: dict) -> str:
        params_json = json.dumps(params, sort_keys=True)
        h = hashlib.sha256((rendered + params_json).encode()).hexdigest()[:12]
        self.conn.execute(
            "INSERT OR IGNORE INTO assemblies (hash, rendered, sections_json) "
            "VALUES (?, ?, ?)", (h, rendered, sections_json))
        self.conn.execute(
            "INSERT INTO renders (turn_id, assembly_hash, params_json) VALUES (?, ?, ?)",
            (turn_id, h, params_json))
        self.conn.commit()
        return h

    def receipt(self, turn_id: int) -> sqlite3.Row | None:
        return self.conn.execute(
            """SELECT r.*, a.rendered, a.sections_json FROM renders r
               JOIN assemblies a ON a.hash = r.assembly_hash
               WHERE r.turn_id = ?""", (turn_id,)).fetchone()
