import { useState } from "react";

// ---------------------------------------------------------------------------
// chatframe UI draft — instrument panel for conversation working memory.
// Two typographic registers encode the product thesis:
//   serif prose  = the conversation (human layer)
//   mono chrome  = the index (machine layer: chips, stack, rail)
// Signature element: the working-memory rail's BUDGET CUT LINE — you can see
// exactly what the model will and won't see next turn.
// Sample data = this very conversation, hand-labeled.
// ---------------------------------------------------------------------------

const C = {
  bg: "#14171D",
  chat: "#1B1F27",
  rail: "#101318",
  line: "#262C38",
  text: "#D9DEE7",
  dim: "#8A93A3",
  faint: "#5A6272",
  accept: "#5BBF8A",
  constraint: "#D96A6A",
  stack: "#7BA3E8",
  build: "#E8B44C",
  preempt: "#C792EA",
  clarify: "#6BC7D6",
  meta: "#8A93A3",
};

const LABEL_HUES = {
  ACCEPT: C.accept, REJECT: C.constraint, CORRECT: C.constraint,
  PUSH: C.stack, PIVOT: C.stack, BUILD: C.build, PREEMPT: C.preempt,
  CLARIFY_RESP: C.clarify, CLARIFY_REQ: C.clarify, META: C.meta,
  ARTIFACT: C.build, PROPOSAL: C.clarify, CLAIM: C.dim, CHAT: C.faint,
};

const ALL_USER_LABELS = ["ACCEPT","REJECT","CORRECT","PUSH","PIVOT","CLARIFY_RESP","PREEMPT","META","BUILD","CHAT"];

// -- sample data: this conversation, condensed ------------------------------

const FRAMES = [
  { id: 1, goal: "Design a structured chat interface", phase: "ideate", depth: 0 },
  { id: 2, goal: "Label taxonomy + edges", phase: "ideate", depth: 1, closed: true },
  { id: 3, goal: "Build: store, assembler, proxy", phase: "build", depth: 1 },
];

const TURNS = [
  { id: 1, role: "user", label: "PUSH", conf: 0.92,
    text: "I'm thinking of a current goal banner and an index of each question and output, with prompts categorized as accepts, clarifications, pivots…" },
  { id: 2, role: "assistant", label: "PROPOSAL", conf: 0.88,
    text: "Model the banner as a stack, not a scalar. Your taxonomy is dialogue-act classification and three classes is too few — add corrections, rejections, rollbacks, meta." },
  { id: 3, role: "user", label: "ACCEPT", conf: 0.83,
    text: "Agreed about the edges. A few more labels: BUILD for the switch from ideation to concrete design, and PREEMPT." },
  { id: 4, role: "assistant", label: "CLAIM", conf: 0.71,
    text: "BUILD is a phase gate, not a stack op — it flips the frame's retention polarity. PREEMPT is a CLARIFY_RESP with no matching REQ." },
  { id: 5, role: "user", label: "BUILD", conf: 0.94,
    text: "Those are a few key items but what's the overall design? A sqlite schema is a decent first step." },
  { id: 6, role: "assistant", label: "ARTIFACT", conf: 0.97, artifact: "schema.sql",
    text: "Delivered: schema.sql, store.py, assembler.py, classifier.py, proxy.py, dataflow.mermaid. Smoke-tested end to end." },
  { id: 7, role: "user", label: "PUSH", conf: 0.58, needsReview: true,
    text: "ok and how about a ui draft?" },
];

const INVARIANTS = [
  { text: "Stack: Python 3.12, stdlib sqlite3, FastAPI", origin: "explicit", turn: 3 },
  { text: "User overrides always beat model labels", origin: "explicit", turn: 4 },
  { text: "Structure layer only ever adds value — fail soft to plain chat", origin: "mined", turn: 6 },
];

const CONSTRAINTS = [
  { label: "PREEMPT", text: "classifier must run off the hot path", turn: 3 },
  { label: "REJECT", text: "no auto-repair of stale artifacts in v1 — flag only", turn: 5 },
  { label: "CORRECT", text: "ACCEPT on root frame seals without popping", turn: 5 },
];

const MEMORY = {
  budget: 24000,
  sections: [
    { name: "invariants", tokens: 310, kept: true },
    { name: "frame stack", tokens: 180, kept: true },
    { name: "constraints (verbatim)", tokens: 640, kept: true },
    { name: "artifacts · schema.sql", tokens: 3900, kept: true },
    { name: "artifacts · store.py", tokens: 5200, kept: true, stale: false },
    { name: "recent turns (k=6)", tokens: 7400, kept: true },
    { name: "artifacts · dataflow.mermaid", tokens: 2100, kept: false },
    { name: "turns 1–14 (ideation)", tokens: 11800, kept: false },
  ],
};

// ---------------------------------------------------------------------------

function Chip({ label, conf, needsReview, onClick }) {
  const hue = LABEL_HUES[label] || C.faint;
  return (
    <button className="cf-chip" onClick={onClick}
      style={{ color: hue, borderColor: hue + "55", background: hue + "14" }}>
      {label}
      {conf != null && <span style={{ color: C.faint, marginLeft: 6 }}>{conf.toFixed(2)}</span>}
      {needsReview && <span style={{ color: C.build, marginLeft: 5 }}>?</span>}
    </button>
  );
}

function OverrideMenu({ turn, onPick, onClose }) {
  return (
    <div className="cf-override">
      <div className="cf-override-head">
        <span>Override label · turn {turn.id}</span>
        <button className="cf-x" onClick={onClose} aria-label="Close">×</button>
      </div>
      <div className="cf-override-grid">
        {ALL_USER_LABELS.map(l => (
          <button key={l} className="cf-chip" onClick={() => onPick(l)}
            style={{ color: LABEL_HUES[l], borderColor: LABEL_HUES[l] + "55",
                     background: turn.label === l ? LABEL_HUES[l] + "2E" : LABEL_HUES[l] + "10" }}>
            {l}
          </button>
        ))}
      </div>
      <div className="cf-override-note">Your pick becomes ground truth and joins the classifier's eval set.</div>
    </div>
  );
}

export default function ChatframeUI() {
  const [turns, setTurns] = useState(TURNS);
  const [overriding, setOverriding] = useState(null);
  const [railOpen, setRailOpen] = useState(true);
  const [draft, setDraft] = useState("");

  const kept = MEMORY.sections.filter(s => s.kept);
  const cut = MEMORY.sections.filter(s => !s.kept);
  const used = kept.reduce((a, s) => a + s.tokens, 0);

  const pick = (id, label) => {
    setTurns(ts => ts.map(t => t.id === id
      ? { ...t, label, conf: null, needsReview: false, userSet: true } : t));
    setOverriding(null);
  };

  return (
    <div className="cf-root">
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Spectral:ital,wght@0,400;0,500;1,400&family=IBM+Plex+Mono:wght@400;500;600&display=swap');
        .cf-root { display:flex; flex-direction:column; height:100vh; background:${C.bg};
          color:${C.text}; font-family:'Spectral',serif; overflow:hidden; }
        .cf-mono { font-family:'IBM Plex Mono',monospace; }
        /* banner ------------------------------------------------------------ */
        .cf-banner { display:flex; align-items:center; gap:0; padding:10px 16px;
          border-bottom:1px solid ${C.line}; background:${C.rail};
          font-family:'IBM Plex Mono',monospace; font-size:12px; overflow-x:auto; }
        .cf-frame { display:flex; align-items:center; gap:8px; padding:5px 12px;
          border:1px solid ${C.line}; border-radius:3px; white-space:nowrap;
          background:${C.chat}; cursor:pointer; color:${C.text}; }
        .cf-frame:focus-visible, .cf-chip:focus-visible, .cf-x:focus-visible,
        .cf-send:focus-visible, .cf-railtoggle:focus-visible
          { outline:2px solid ${C.stack}; outline-offset:2px; }
        .cf-frame.closed { opacity:.42; text-decoration:line-through; }
        .cf-phase { font-size:9px; letter-spacing:.14em; padding:2px 6px; border-radius:2px; }
        .cf-sep { color:${C.faint}; padding:0 8px; }
        /* main -------------------------------------------------------------- */
        .cf-main { display:flex; flex:1; min-height:0; }
        .cf-chat { flex:1; min-width:0; display:flex; flex-direction:column; background:${C.chat}; }
        .cf-scroll { flex:1; overflow-y:auto; padding:22px 26px; }
        .cf-turn { max-width:760px; margin:0 auto 20px; }
        .cf-turnhead { display:flex; align-items:center; gap:10px; margin-bottom:5px;
          font-family:'IBM Plex Mono',monospace; font-size:10px; color:${C.faint};
          letter-spacing:.1em; text-transform:uppercase; }
        .cf-chip { font-family:'IBM Plex Mono',monospace; font-size:10px; letter-spacing:.08em;
          padding:2px 8px; border-radius:2px; border:1px solid; cursor:pointer;
          background:transparent; }
        .cf-text { font-size:15.5px; line-height:1.62; color:${C.text}; }
        .cf-turn.user .cf-text { color:#EDF0F5; }
        .cf-turn.user { border-left:2px solid ${C.line}; padding-left:14px; }
        .cf-artifact { display:inline-flex; align-items:center; gap:8px; margin-top:8px;
          font-family:'IBM Plex Mono',monospace; font-size:11px; color:${C.build};
          border:1px dashed ${C.build}44; padding:4px 10px; border-radius:3px; }
        /* rail ----------------------------------------------------------------- */
        .cf-rail { width:330px; flex-shrink:0; background:${C.rail}; border-left:1px solid ${C.line};
          overflow-y:auto; padding:16px 16px 24px; font-family:'IBM Plex Mono',monospace; }
        .cf-railhead { display:flex; justify-content:space-between; align-items:baseline;
          font-size:10px; letter-spacing:.16em; color:${C.dim}; margin-bottom:4px; }
        .cf-budgetbar { display:flex; height:6px; border-radius:2px; overflow:hidden;
          background:${C.line}; margin:8px 0 14px; }
        .cf-sec { margin-bottom:14px; }
        .cf-sechead { font-size:9px; letter-spacing:.18em; color:${C.faint}; margin-bottom:6px; }
        .cf-item { font-size:11px; line-height:1.55; color:${C.text}; padding:5px 8px;
          border-left:2px solid ${C.line}; margin-bottom:4px; background:${C.chat}66; }
        .cf-prov { color:${C.faint}; font-size:9.5px; }
        .cf-cutline { border:none; border-top:1px dashed ${C.constraint}88; margin:16px 0 10px;
          position:relative; }
        .cf-cutlabel { font-size:9px; letter-spacing:.16em; color:${C.constraint};
          margin-bottom:8px; }
        .cf-cut .cf-item { opacity:.38; border-left-color:transparent; }
        .cf-railtoggle { position:absolute; right:14px; top:56px; z-index:5;
          font-family:'IBM Plex Mono',monospace; font-size:10px; color:${C.dim};
          background:${C.rail}; border:1px solid ${C.line}; border-radius:3px;
          padding:4px 8px; cursor:pointer; }
        /* composer ----------------------------------------------------------- */
        .cf-composer { border-top:1px solid ${C.line}; background:${C.rail};
          padding:12px 16px; display:flex; gap:10px; align-items:center; }
        .cf-input { flex:1; background:${C.chat}; border:1px solid ${C.line}; border-radius:4px;
          color:${C.text}; font-family:'Spectral',serif; font-size:14.5px; padding:10px 14px; }
        .cf-input::placeholder { color:${C.faint}; }
        .cf-send { font-family:'IBM Plex Mono',monospace; font-size:11px; letter-spacing:.1em;
          background:${C.stack}22; color:${C.stack}; border:1px solid ${C.stack}55;
          border-radius:3px; padding:9px 16px; cursor:pointer; }
        /* override popover ----------------------------------------------------- */
        .cf-override { position:fixed; left:50%; top:38%; transform:translate(-50%,-50%);
          background:${C.rail}; border:1px solid ${C.line}; border-radius:6px;
          padding:14px; width:340px; z-index:20; box-shadow:0 12px 40px #0009;
          font-family:'IBM Plex Mono',monospace; }
        .cf-override-head { display:flex; justify-content:space-between; font-size:11px;
          color:${C.dim}; margin-bottom:10px; }
        .cf-override-grid { display:flex; flex-wrap:wrap; gap:6px; }
        .cf-override-note { font-size:9.5px; color:${C.faint}; margin-top:10px; line-height:1.5; }
        .cf-x { background:none; border:none; color:${C.dim}; font-size:14px; cursor:pointer; }
        @media (max-width: 860px) { .cf-rail { display:none; } .cf-railtoggle { display:none; } }
        @media (prefers-reduced-motion: no-preference) {
          .cf-chip { transition: background .12s ease; } }
      `}</style>

      {/* goal-stack banner */}
      <nav className="cf-banner" aria-label="Goal stack">
        {FRAMES.map((f, i) => (
          <span key={f.id} style={{ display: "flex", alignItems: "center" }}>
            {i > 0 && <span className="cf-sep">▸</span>}
            <button className={`cf-frame${f.closed ? " closed" : ""}`}
              style={{ marginLeft: f.depth ? 0 : 0 }}>
              <span className="cf-phase" style={{
                color: f.phase === "build" ? C.build : C.preempt,
                background: (f.phase === "build" ? C.build : C.preempt) + "1A" }}>
                {f.phase.toUpperCase()}
              </span>
              {f.goal}
            </button>
          </span>
        ))}
      </nav>

      <div className="cf-main">
        {/* transcript */}
        <section className="cf-chat" aria-label="Transcript">
          <div className="cf-scroll">
            {turns.map(t => (
              <article key={t.id} className={`cf-turn ${t.role}`}>
                <div className="cf-turnhead">
                  <span>{t.role} · {t.id}</span>
                  <Chip label={t.label} conf={t.userSet ? null : t.conf}
                    needsReview={t.needsReview}
                    onClick={() => setOverriding(t)} />
                  {t.userSet && <span style={{ color: C.accept, fontSize: 9 }}>ground truth</span>}
                </div>
                <div className="cf-text">{t.text}</div>
                {t.artifact && (
                  <div className="cf-artifact">◈ {t.artifact} — latest accepted version</div>
                )}
              </article>
            ))}
          </div>

          <div className="cf-composer">
            <input className="cf-input" value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder="Message — the sidecar will label it after you send" />
            <button className="cf-send" onClick={() => setDraft("")}>Send</button>
          </div>
        </section>

        {/* working-memory rail */}
        {railOpen && (
          <aside className="cf-rail" aria-label="Working memory">
            <div className="cf-railhead">
              <span>WORKING MEMORY — NEXT TURN</span>
              <span style={{ color: C.text }}>{(used / 1000).toFixed(1)}k / {(MEMORY.budget / 1000).toFixed(0)}k</span>
            </div>
            <div className="cf-budgetbar" title="Token share by section">
              {kept.map(s => (
                <div key={s.name} style={{
                  width: `${(s.tokens / MEMORY.budget) * 100}%`,
                  background: s.name.startsWith("invariants") ? C.preempt
                    : s.name.startsWith("frame") ? C.stack
                    : s.name.startsWith("constraints") ? C.constraint
                    : s.name.startsWith("artifacts") ? C.build : C.accept }} />
              ))}
            </div>

            <div className="cf-sec">
              <div className="cf-sechead" style={{ color: C.preempt }}>INVARIANTS · PINNED</div>
              {INVARIANTS.map(v => (
                <div className="cf-item" key={v.text} style={{ borderLeftColor: C.preempt }}>
                  {v.text}<br />
                  <span className="cf-prov">{v.origin} · turn {v.turn}</span>
                </div>
              ))}
            </div>

            <div className="cf-sec">
              <div className="cf-sechead" style={{ color: C.constraint }}>CONSTRAINTS · VERBATIM</div>
              {CONSTRAINTS.map(c => (
                <div className="cf-item" key={c.text} style={{ borderLeftColor: C.constraint }}>
                  <span style={{ color: C.constraint }}>({c.label})</span> {c.text}
                  <br /><span className="cf-prov">turn {c.turn}</span>
                </div>
              ))}
            </div>

            <div className="cf-sec">
              <div className="cf-sechead" style={{ color: C.build }}>ARTIFACTS · LATEST ACCEPTED</div>
              {kept.filter(s => s.name.startsWith("artifacts")).map(s => (
                <div className="cf-item" key={s.name} style={{ borderLeftColor: C.build }}>
                  {s.name.replace("artifacts · ", "")}
                  <span className="cf-prov"> · {(s.tokens / 1000).toFixed(1)}k tok · inline</span>
                </div>
              ))}
            </div>

            <div className="cf-sec">
              <div className="cf-sechead" style={{ color: C.accept }}>RECENT TURNS</div>
              <div className="cf-item" style={{ borderLeftColor: C.accept }}>
                last 6 raw turns · 7.4k tok
              </div>
            </div>

            {/* the signature: the budget cut line */}
            <hr className="cf-cutline" />
            <div className="cf-cutlabel">— BUDGET CUT · MODEL WILL NOT SEE —</div>
            <div className="cf-cut">
              {cut.map(s => (
                <div className="cf-item" key={s.name}>
                  {s.name}
                  <span className="cf-prov"> · {(s.tokens / 1000).toFixed(1)}k tok · expand_turn to recover</span>
                </div>
              ))}
            </div>
          </aside>
        )}
      </div>

      <button className="cf-railtoggle" onClick={() => setRailOpen(o => !o)}>
        {railOpen ? "hide memory ▸" : "◂ working memory"}
      </button>

      {overriding && (
        <OverrideMenu turn={overriding}
          onPick={l => pick(overriding.id, l)}
          onClose={() => setOverriding(null)} />
      )}
    </div>
  );
}
