-- chatframe: conversation store schema
-- Principle: turns are append-only archival substrate; labels/edges/frames are
-- the mutable index derived from them. The assembler reads ONLY this store.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Sessions: a session is just the container for a root frame.
-- Cross-session continuity flows ONLY through invariants + mined skills.
-- ---------------------------------------------------------------------------
CREATE TABLE sessions (
    id          INTEGER PRIMARY KEY,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    closed_at   TEXT,
    title       TEXT
);

-- ---------------------------------------------------------------------------
-- Turns: append-only raw log. Never mutated, never deleted.
-- content_hash lets artifacts be referenced/deduped by content.
-- ---------------------------------------------------------------------------
CREATE TABLE turns (
    id           INTEGER PRIMARY KEY,
    session_id   INTEGER NOT NULL REFERENCES sessions(id),
    idx          INTEGER NOT NULL,              -- position within session
    role         TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content      TEXT NOT NULL,
    content_hash TEXT NOT NULL,                 -- sha256 of content
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (session_id, idx)
);
CREATE INDEX idx_turns_session ON turns(session_id, idx);

-- ---------------------------------------------------------------------------
-- Frames: the goal stack. parent_frame_id = NULL for the session root.
-- status transitions: live -> popped (subtask resolved) | archived (pivoted away)
-- phase transitions:  ideate -> build (-> harden, reserved)
-- ---------------------------------------------------------------------------
CREATE TABLE frames (
    id              INTEGER PRIMARY KEY,
    session_id      INTEGER NOT NULL REFERENCES sessions(id),
    parent_frame_id INTEGER REFERENCES frames(id),
    goal            TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'live'
                    CHECK (status IN ('live', 'popped', 'archived')),
    phase           TEXT NOT NULL DEFAULT 'ideate'
                    CHECK (phase IN ('ideate', 'build', 'harden')),
    opened_by_turn  INTEGER REFERENCES turns(id),
    closed_by_turn  INTEGER REFERENCES turns(id),
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_frames_session_status ON frames(session_id, status);

-- ---------------------------------------------------------------------------
-- Labels: classifier or user verdicts on turns. Mutable, but every write is a
-- new row (latest wins per turn) so the history of relabeling is auditable.
-- source='user' rows are ground truth and may never be superseded by 'model'.
-- ---------------------------------------------------------------------------
CREATE TABLE labels (
    id          INTEGER PRIMARY KEY,
    turn_id     INTEGER NOT NULL REFERENCES turns(id),
    label       TEXT NOT NULL CHECK (label IN (
                    -- user-turn labels (stack ops / constraint ops)
                    'ACCEPT', 'REJECT', 'CORRECT', 'PUSH', 'PIVOT',
                    'CLARIFY_RESP', 'PREEMPT', 'META', 'BUILD',
                    -- assistant-turn labels
                    'ARTIFACT', 'PROPOSAL', 'CLARIFY_REQ', 'CLAIM',
                    -- fallback
                    'CHAT'
                )),
    frame_id    INTEGER REFERENCES frames(id),   -- frame the turn operates on
    confidence  REAL,                            -- NULL for user overrides
    source      TEXT NOT NULL CHECK (source IN ('model', 'user')),
    reason      TEXT,                            -- e.g. verbatim rejection reason
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_labels_turn ON labels(turn_id, created_at);

-- Latest effective label per turn (user overrides beat model labels).
CREATE VIEW effective_labels AS
SELECT l.*
FROM labels l
WHERE l.id = (
    SELECT l2.id FROM labels l2
    WHERE l2.turn_id = l.turn_id
    ORDER BY (l2.source = 'user') DESC, l2.created_at DESC, l2.id DESC
    LIMIT 1
);

-- ---------------------------------------------------------------------------
-- Edges: the graph structure between turns/frames.
--   targets   : CORRECT/REJECT -> the turn whose premise/output it hits
--   seals     : ACCEPT -> turns committed as an artifact chain
--   archives  : PIVOT -> frame(s) moved out of default context
--   pairs_with: CLARIFY_RESP <-> CLARIFY_REQ
--   stales    : offline job -> descendants of a corrected premise
-- ---------------------------------------------------------------------------
CREATE TABLE edges (
    id          INTEGER PRIMARY KEY,
    from_turn   INTEGER NOT NULL REFERENCES turns(id),
    to_turn     INTEGER REFERENCES turns(id),
    to_frame    INTEGER REFERENCES frames(id),
    type        TEXT NOT NULL CHECK (type IN
                    ('targets', 'seals', 'archives', 'pairs_with', 'stales')),
    source      TEXT NOT NULL CHECK (source IN ('model', 'user', 'job')),
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK (to_turn IS NOT NULL OR to_frame IS NOT NULL)
);
CREATE INDEX idx_edges_from ON edges(from_turn);
CREATE INDEX idx_edges_to_turn ON edges(to_turn);

-- ---------------------------------------------------------------------------
-- Artifacts: pointer table. The content lives in the turn; this tracks the
-- latest-accepted version per frame + logical name.
-- ---------------------------------------------------------------------------
CREATE TABLE artifacts (
    id           INTEGER PRIMARY KEY,
    frame_id     INTEGER NOT NULL REFERENCES frames(id),
    name         TEXT NOT NULL,                  -- e.g. 'schema.sql', 'regime_posterior'
    turn_id      INTEGER NOT NULL REFERENCES turns(id),
    content_hash TEXT NOT NULL,
    stale        INTEGER NOT NULL DEFAULT 0,     -- set by CORRECT propagation job
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (frame_id, name)                      -- upsert = new accepted version
);

-- ---------------------------------------------------------------------------
-- Invariants: the memory layer. Lives above the stack.
-- scope: global, or bound to a frame (dies when the frame pops).
-- ---------------------------------------------------------------------------
CREATE TABLE invariants (
    id             INTEGER PRIMARY KEY,
    text           TEXT NOT NULL,
    scope          TEXT NOT NULL DEFAULT 'global'
                   CHECK (scope IN ('global', 'frame')),
    frame_id       INTEGER REFERENCES frames(id),  -- required iff scope='frame'
    origin         TEXT NOT NULL CHECK (origin IN ('explicit', 'mined')),
    source_turn_id INTEGER REFERENCES turns(id),   -- provenance
    active         INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK (scope = 'global' OR frame_id IS NOT NULL)
);

-- ---------------------------------------------------------------------------
-- Skill candidates: output of the offline mining job over sealed accept-chains.
-- ---------------------------------------------------------------------------
CREATE TABLE skill_candidates (
    id            INTEGER PRIMARY KEY,
    name          TEXT,
    description   TEXT NOT NULL,
    support_count INTEGER NOT NULL DEFAULT 1,     -- how many accept-chains match
    example_turns TEXT NOT NULL,                  -- JSON array of turn ids
    status        TEXT NOT NULL DEFAULT 'candidate'
                  CHECK (status IN ('candidate', 'promoted', 'dismissed')),
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------------------------------------------------------------------------
-- Convenience view: the live frame stack for a session, root-first.
-- ---------------------------------------------------------------------------
CREATE VIEW live_stack AS
WITH RECURSIVE stack(id, session_id, parent_frame_id, goal, phase, depth) AS (
    SELECT id, session_id, parent_frame_id, goal, phase, 0
    FROM frames WHERE parent_frame_id IS NULL AND status = 'live'
    UNION ALL
    SELECT f.id, f.session_id, f.parent_frame_id, f.goal, f.phase, s.depth + 1
    FROM frames f JOIN stack s ON f.parent_frame_id = s.id
    WHERE f.status = 'live'
)
SELECT * FROM stack;
