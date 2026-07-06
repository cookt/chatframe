-- chatframe schema v2 — the conversation DOM.
--
-- Structural shift from v1: turns form a TREE (parent_turn_id), sessions have
-- a HEAD, and the transcript is the root->HEAD walk. Consequence: any state
-- that can differ between branches must be DERIVED FROM THE PATH, never stored
-- as a mutable column. So frame status, artifact versions, and pins/evictions
-- are event rows (ops) anchored to turns, folded along the path at read time.
--
-- Mutable state that legitimately survives: the global memory layer (it sits
-- above the tree) and labels (append-only with user-beats-model resolution).

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE sessions (
    id           INTEGER PRIMARY KEY,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    closed_at    TEXT,
    title        TEXT,
    head_turn_id INTEGER REFERENCES turns(id)      -- the active branch tip
);

-- ---------------------------------------------------------------------------
-- Turns: a tree. seq is append order (audit only — NOT path position).
-- Siblings with role='assistant' under the same parent are a variant group.
-- ---------------------------------------------------------------------------
CREATE TABLE turns (
    id             INTEGER PRIMARY KEY,
    session_id     INTEGER NOT NULL REFERENCES sessions(id),
    parent_turn_id INTEGER REFERENCES turns(id),   -- NULL = session root
    seq            INTEGER NOT NULL,               -- append counter per session
    role           TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content        TEXT NOT NULL,
    content_hash   TEXT NOT NULL,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (session_id, seq)
);
CREATE INDEX idx_turns_parent ON turns(parent_turn_id);
CREATE INDEX idx_turns_session ON turns(session_id, seq);

-- ---------------------------------------------------------------------------
-- Assemblies: content-addressed record of exactly what a render saw.
-- Persisted at render time so receipts are inspectable without replay
-- (replay stays possible — store is append-only — but this is the record).
-- ---------------------------------------------------------------------------
CREATE TABLE assemblies (
    hash          TEXT PRIMARY KEY,                -- sha256(rendered + params)
    rendered      TEXT NOT NULL,                   -- the system block as sent
    sections_json TEXT NOT NULL,                   -- structured AssembledContext
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Receipt: one per assistant turn. reply = f(assembly, params).
CREATE TABLE renders (
    turn_id       INTEGER PRIMARY KEY REFERENCES turns(id),
    assembly_hash TEXT NOT NULL REFERENCES assemblies(hash),
    params_json   TEXT NOT NULL,                   -- {model, temperature, budget, ...}
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------------------------------------------------------------------------
-- Frames: IDENTITY ONLY. No status, no phase — those are path-dependent and
-- live in frame_ops. A frame's state at node N = fold of ops along root->N.
-- ---------------------------------------------------------------------------
CREATE TABLE frames (
    id              INTEGER PRIMARY KEY,
    session_id      INTEGER NOT NULL REFERENCES sessions(id),
    parent_frame_id INTEGER REFERENCES frames(id),
    goal            TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- turn_id NULL = session genesis (root frame opens before any turn exists).
CREATE TABLE frame_ops (
    id       INTEGER PRIMARY KEY,
    turn_id  INTEGER REFERENCES turns(id),
    frame_id INTEGER NOT NULL REFERENCES frames(id),
    op       TEXT NOT NULL CHECK (op IN
             ('open', 'pop', 'archive', 'phase_build', 'phase_harden'))
);
CREATE INDEX idx_frame_ops_turn ON frame_ops(turn_id);

-- ---------------------------------------------------------------------------
-- Labels & edges: unchanged from v1. Labels append-only; user beats model.
-- ---------------------------------------------------------------------------
CREATE TABLE labels (
    id          INTEGER PRIMARY KEY,
    turn_id     INTEGER NOT NULL REFERENCES turns(id),
    label       TEXT NOT NULL CHECK (label IN (
                    'ACCEPT', 'REJECT', 'CORRECT', 'PUSH', 'PIVOT',
                    'CLARIFY_RESP', 'PREEMPT', 'META', 'BUILD',
                    'ARTIFACT', 'PROPOSAL', 'CLARIFY_REQ', 'CLAIM', 'CHAT')),
    frame_id    INTEGER REFERENCES frames(id),
    confidence  REAL,
    source      TEXT NOT NULL CHECK (source IN ('model', 'user')),
    reason      TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_labels_turn ON labels(turn_id, created_at);

CREATE VIEW effective_labels AS
SELECT l.* FROM labels l
WHERE l.id = (
    SELECT l2.id FROM labels l2 WHERE l2.turn_id = l.turn_id
    ORDER BY (l2.source = 'user') DESC, l2.created_at DESC, l2.id DESC LIMIT 1);

CREATE TABLE edges (
    id         INTEGER PRIMARY KEY,
    from_turn  INTEGER NOT NULL REFERENCES turns(id),
    to_turn    INTEGER REFERENCES turns(id),
    to_frame   INTEGER REFERENCES frames(id),
    type       TEXT NOT NULL CHECK (type IN
               ('targets', 'seals', 'archives', 'pairs_with', 'stales')),
    source     TEXT NOT NULL CHECK (source IN ('model', 'user', 'job')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK (to_turn IS NOT NULL OR to_frame IS NOT NULL)
);
CREATE INDEX idx_edges_from ON edges(from_turn);
CREATE INDEX idx_edges_to_turn ON edges(to_turn);

-- ---------------------------------------------------------------------------
-- Artifacts: event-sourced. "Latest accepted schema.sql" is branch-dependent,
-- so versions are ops; latest-at-node = last op on the path for that name.
-- ---------------------------------------------------------------------------
CREATE TABLE artifact_ops (
    id              INTEGER PRIMARY KEY,
    turn_id         INTEGER NOT NULL REFERENCES turns(id),  -- where accepted
    frame_id        INTEGER NOT NULL REFERENCES frames(id),
    name            TEXT NOT NULL,
    content_turn_id INTEGER NOT NULL REFERENCES turns(id)   -- turn holding content
);
CREATE INDEX idx_artifact_ops_turn ON artifact_ops(turn_id);

-- ---------------------------------------------------------------------------
-- Context ops: user steering (pin/evict), anchored to turns => branch-scoped
-- and replayable. target = artifact name or section key.
-- ---------------------------------------------------------------------------
CREATE TABLE context_ops (
    id      INTEGER PRIMARY KEY,
    turn_id INTEGER NOT NULL REFERENCES turns(id),
    kind    TEXT NOT NULL CHECK (kind IN ('pin', 'evict', 'clear')),
    target  TEXT NOT NULL
);
CREATE INDEX idx_context_ops_turn ON context_ops(turn_id);

-- ---------------------------------------------------------------------------
-- Memory layer: global rows are cross-session and legitimately mutable
-- (retire = active->0, never delete). Frame-scoped rows have NO active flag:
-- their liveness is derived from their frame's liveness on the path.
-- ---------------------------------------------------------------------------
CREATE TABLE invariants (
    id             INTEGER PRIMARY KEY,
    text           TEXT NOT NULL,
    scope          TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'frame')),
    frame_id       INTEGER REFERENCES frames(id),
    origin         TEXT NOT NULL CHECK (origin IN ('explicit', 'mined', 'promoted')),
    source_turn_id INTEGER REFERENCES turns(id),
    active         INTEGER NOT NULL DEFAULT 1,     -- global scope only
    retired_at     TEXT,
    retired_reason TEXT,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK (scope = 'global' OR frame_id IS NOT NULL)
);

CREATE TABLE skill_candidates (
    id            INTEGER PRIMARY KEY,
    name          TEXT,
    description   TEXT NOT NULL,
    support_count INTEGER NOT NULL DEFAULT 1,
    example_turns TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'candidate'
                  CHECK (status IN ('candidate', 'promoted', 'dismissed')),
    dismissed_at  TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
