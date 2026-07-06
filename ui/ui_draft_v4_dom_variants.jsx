import { useState, useRef, useMemo } from "react";

// ---------------------------------------------------------------------------
// chatframe UI v2 — shadcn-neutral surface, serif prose, working memory you
// can actually STEER:
//   · pin / evict any context section (pins survive the budget, evictions
//     drop below the cut regardless of budget)
//   · drag the token budget; the cut line recomputes live
//   · promote a constraint to an invariant in one click
//   · minimap: every turn as a tick, colored by label, dimmed when outside
//     assembled context — click to jump
// ---------------------------------------------------------------------------

const HUES = {
  ACCEPT: "#3D8168", REJECT: "#B4554E", CORRECT: "#B4554E",
  PUSH: "#4A6FA5", PIVOT: "#4A6FA5", BUILD: "#A07617", PREEMPT: "#7C5CA6",
  CLARIFY_RESP: "#3C7F8A", CLARIFY_REQ: "#3C7F8A", META: "#71717A",
  ARTIFACT: "#A07617", PROPOSAL: "#3C7F8A", CLAIM: "#71717A", CHAT: "#A1A1AA",
};
const USER_LABELS = ["ACCEPT","REJECT","CORRECT","PUSH","PIVOT","CLARIFY_RESP","PREEMPT","META","BUILD","CHAT"];

// -- specimen data: this conversation ---------------------------------------

const FRAMES = [
  { id: 1, goal: "Structured chat interface", phase: "ideate", closed: false },
  { id: 2, goal: "Label taxonomy + edges", phase: "ideate", closed: true },
  { id: 3, goal: "Store · assembler · proxy", phase: "build", closed: false },
  { id: 4, goal: "UI draft", phase: "build", closed: false },
];

const TURNS = [
  { id: 1, role: "user", label: "PUSH", conf: 0.92, inCtx: false,
    text: "I'm thinking of a current goal banner and an index of each question and output, categorized as accepts, clarifications, pivots…" },
  { id: 2, role: "assistant", label: "PROPOSAL", conf: 0.88, inCtx: false,
    text: "Model the banner as a stack, not a scalar. Three classes is too few — add corrections, rejections, rollbacks, meta. The index should BE the context." },
  { id: 3, role: "user", label: "ACCEPT", conf: 0.83, inCtx: false,
    text: "Agreed about the edges. Two more labels: BUILD for the ideation→design switch, and PREEMPT." },
  { id: 4, role: "assistant", label: "CLAIM", conf: 0.71, inCtx: false,
    text: "BUILD is a phase gate — it flips the frame's retention polarity. PREEMPT is a CLARIFY_RESP with no matching REQ." },
  { id: 5, role: "user", label: "BUILD", conf: 0.94, inCtx: true,
    text: "Those are a few key items but what's the overall design? A sqlite schema is a decent first step." },
  { id: 6, role: "assistant", label: "ARTIFACT", conf: 0.97, inCtx: true, artifact: "schema.sql + 5 modules",
    text: "Delivered schema.sql, store.py, assembler.py, classifier.py, proxy.py, dataflow.mermaid — smoke-tested end to end." },
  { id: 7, role: "user", label: "PUSH", conf: 0.58, needsReview: true, inCtx: true,
    text: "ok and how about a ui draft?" },
  { id: 8, role: "assistant", label: "ARTIFACT", conf: 0.95, inCtx: true, artifact: "ui_draft.jsx",
    variantGroup: true,
    text: "" },
  { id: 9, role: "user", label: "CORRECT", conf: 0.81, inCtx: true, targets: 8, parentVariant: "8c",
    text: "Cast this as a DOM for conversations — and we might want versions of specific steps where we change context or call params." },
];

// Memory layer: global = cross-session (the durable "memories"),
// frame = session-local invariants that die when their frame pops.
// candidates = the mining job's output, awaiting explicit review — mined
// memories NEVER apply silently.
const MEMORY_GLOBAL = [
  { id: "m1", text: "JAX/Equinox over Flax; Polars over pandas", origin: "explicit",
    prov: "session · Jun 12", tokens: 40 },
  { id: "m2", text: "Direct pushback preferred over validation", origin: "explicit",
    prov: "standing preference", tokens: 30 },
  { id: "m3", text: "Corrections must overwrite premises, not append", origin: "mined",
    prov: "3 sessions · promoted Jun 28", tokens: 45 },
];
const MEMORY_FRAME = [
  { id: "f1", text: "Python 3.12, stdlib sqlite3, FastAPI", origin: "explicit",
    prov: "turn 3 · dies with frame 3", tokens: 35 },
  { id: "f2", text: "shadcn-neutral serif; dark theme rejected", origin: "explicit",
    prov: "turn 9 · dies with frame 4", tokens: 30 },
];
const MEMORY_CANDIDATES = [
  { id: "c1", text: "User evicts diagram artifacts from context (2 sessions)", support: 2 },
  { id: "c2", text: "Prefers single-file deliverables for UI drafts", support: 3 },
];

// -- variants: turn 8 is a variant group — one step, three renders -----------
// Each variant is f(assembled_context, params); the receipt content-addresses
// the inputs. Diffs between variants are diffs of RECEIPTS, not of prose.
const VARIANTS_8 = [
  { id: "8a", tag: "v1", active: false,
    receipt: { hash: "c41f92", model: "sonnet-4.6", temp: 0.7, budget: "18k",
      delta: [] },
    note: "baseline render",
    text: "Dark instrument-panel draft: oscilloscope palette, mono chrome, budget cut line in the rail." },
  { id: "8b", tag: "v2", active: false,
    receipt: { hash: "a7d310", model: "sonnet-4.6", temp: 0.7, budget: "18k",
      delta: ["+ CORRECT(9): shadcn-neutral serif, dark rejected", "+ constraint: minimap requested"] },
    note: "context changed → re-render",
    text: "shadcn-neutral serif restyle with pin/evict controls, draggable budget, minimap as context map." },
  { id: "8c", tag: "v3", active: true,
    receipt: { hash: "f02b6e", model: "sonnet-4.6", temp: 0.7, budget: "22k",
      delta: ["+ memory tray spec (global/frame/candidates)", "budget 18k → 22k"] },
    note: "HEAD — downstream turns hang here",
    text: "Memory tray added: global vs session scope, provenance, mined candidates gated on explicit review." },
];

const INITIAL_SECTIONS = [
  { id: "inv",  name: "Invariants", tokens: 310, pinned: true,  locked: true,  kind: "inv" },
  { id: "stk",  name: "Frame stack", tokens: 180, pinned: true, locked: true,  kind: "stk" },
  { id: "con",  name: "Constraints (verbatim)", tokens: 640, pinned: true, kind: "con" },
  { id: "a1",   name: "schema.sql", tokens: 3900, kind: "art" },
  { id: "a2",   name: "store.py", tokens: 5200, kind: "art" },
  { id: "a3",   name: "ui_draft.jsx", tokens: 4600, kind: "art", stale: true },
  { id: "rec",  name: "Recent turns (k=6)", tokens: 7400, kind: "rec" },
  { id: "a4",   name: "dataflow.mermaid", tokens: 2100, kind: "art" },
  { id: "old",  name: "Turns 1–4 (ideation, compressed)", tokens: 1900, kind: "rec" },
];

const KIND_HUE = { inv: HUES.PREEMPT, stk: HUES.PUSH, con: HUES.REJECT, art: HUES.BUILD, rec: HUES.ACCEPT };

// ---------------------------------------------------------------------------

export default function ChatframeUI() {
  const [turns, setTurns] = useState(TURNS);
  const [sections, setSections] = useState(INITIAL_SECTIONS);
  const [budget, setBudget] = useState(18000);
  const [overriding, setOverriding] = useState(null);
  const [memGlobal, setMemGlobal] = useState(MEMORY_GLOBAL);
  const [memFrame, setMemFrame] = useState(MEMORY_FRAME);
  const [candidates, setCandidates] = useState(MEMORY_CANDIDATES);
  const [retired, setRetired] = useState([]);
  const [selectedVariant, setSelectedVariant] = useState("8c");
  const [inspecting, setInspecting] = useState(null);
  const turnRefs = useRef({});
  const headVariant = VARIANTS_8.find(v => v.active);
  const viewingVariant = VARIANTS_8.find(v => v.id === selectedVariant);
  const offHead = selectedVariant !== headVariant.id;

  // Assembler-mirroring logic: pins always kept, evictions always cut,
  // everything else greedily kept in priority order until the budget runs out.
  const { kept, cut, used } = useMemo(() => {
    let remaining = budget;
    const kept = [], cutList = [];
    for (const s of sections) {
      if (s.evicted) { cutList.push(s); continue; }
      if (s.pinned) { kept.push(s); remaining -= s.tokens; continue; }
      if (s.tokens <= remaining) { kept.push(s); remaining -= s.tokens; }
      else cutList.push(s);
    }
    return { kept, cut: cutList, used: kept.reduce((a, s) => a + s.tokens, 0) };
  }, [sections, budget]);

  const toggle = (id, field) =>
    setSections(ss => ss.map(s => s.id === id
      ? { ...s, [field]: !s[field], ...(field === "pinned" ? { evicted: false } : { pinned: false }) }
      : s));

  // Memory verbs — each maps 1:1 to a store mutation on the invariants table.
  const promoteConstraint = (c) =>
    setMemFrame(v => [...v, { id: "f" + Date.now(), text: c.text, origin: "promoted",
      prov: `turn ${c.turn} · dies with frame`, tokens: 30 }]);
  const liftToGlobal = (m) => {
    setMemFrame(v => v.filter(x => x.id !== m.id));
    setMemGlobal(v => [...v, { ...m, prov: "lifted from this session", origin: m.origin }]);
  };
  const retire = (m, scope) => {
    (scope === "global" ? setMemGlobal : setMemFrame)(v => v.filter(x => x.id !== m.id));
    setRetired(r => [...r, m.text]);
  };
  const acceptCandidate = (c) => {
    setCandidates(v => v.filter(x => x.id !== c.id));
    setMemGlobal(v => [...v, { id: "m" + Date.now(), text: c.text, origin: "mined",
      prov: `${c.support} sessions · promoted today`, tokens: 35 }]);
  };
  const dismissCandidate = (c) => setCandidates(v => v.filter(x => x.id !== c.id));

  const pickLabel = (id, label) => {
    setTurns(ts => ts.map(t => t.id === id ? { ...t, label, conf: null, needsReview: false, userSet: true } : t));
    setOverriding(null);
  };

  const jump = (id) => turnRefs.current[id]?.scrollIntoView({ behavior: "smooth", block: "center" });

  const constraints = [
    { label: "PREEMPT", text: "classifier must run off the hot path", turn: 3 },
    { label: "REJECT", text: "no auto-repair of stale artifacts in v1 — flag only", turn: 5 },
    { label: "CORRECT", text: "dark theme rejected → shadcn-neutral serif", turn: 9 },
  ];

  return (
    <div className="cf">
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Newsreader:ital,opsz,wght@0,6..72,400;0,6..72,500;0,6..72,600;1,6..72,400&family=JetBrains+Mono:wght@400;500&display=swap');
        .cf { --bg:#FFFFFF; --muted:#FAFAF9; --border:#E7E5E4; --ink:#1C1917; --dim:#78716C;
          --faint:#A8A29E; --ring:#4A6FA5;
          display:flex; flex-direction:column; height:100vh; background:var(--bg); color:var(--ink);
          font-family:'Newsreader',serif; overflow:hidden; }
        .mono { font-family:'JetBrains Mono',monospace; }
        button { font:inherit; }
        button:focus-visible, input:focus-visible { outline:2px solid var(--ring); outline-offset:2px; border-radius:4px; }

        /* banner */
        .banner { display:flex; align-items:center; padding:12px 20px; gap:2px;
          border-bottom:1px solid var(--border); background:var(--bg); overflow-x:auto; }
        .crumb { display:flex; align-items:center; gap:8px; padding:5px 12px; border-radius:8px;
          border:1px solid transparent; background:none; cursor:pointer; white-space:nowrap;
          font-size:14px; color:var(--ink); }
        .crumb:hover { background:var(--muted); border-color:var(--border); }
        .crumb.closed { color:var(--faint); text-decoration:line-through; }
        .crumb .ph { font-family:'JetBrains Mono',monospace; font-size:9px; letter-spacing:.12em;
          padding:2px 7px; border-radius:99px; border:1px solid; }
        .sep { color:var(--faint); font-size:12px; padding:0 2px; }

        .main { display:flex; flex:1; min-height:0; }

        /* minimap */
        .minimap { width:64px; flex-shrink:0; border-right:1px solid var(--border);
          background:var(--muted); padding:14px 0; display:flex; flex-direction:column;
          align-items:center; gap:4px; overflow-y:auto; }
        .mm-label { font-family:'JetBrains Mono',monospace; font-size:8px; letter-spacing:.18em;
          color:var(--faint); writing-mode:vertical-rl; margin-bottom:8px; }
        .tick { width:34px; border-radius:3px; border:none; cursor:pointer; position:relative;
          transition:transform .1s ease; }
        .tick:hover { transform:scaleX(1.25); }
        .tick.out { opacity:.22; }
        .tick .tt { display:none; position:absolute; left:44px; top:50%; transform:translateY(-50%);
          background:var(--ink); color:#fff; font-family:'JetBrains Mono',monospace; font-size:9px;
          padding:3px 8px; border-radius:5px; white-space:nowrap; z-index:30; }
        .tick:hover .tt { display:block; }
        .mm-cut { width:44px; border-top:1px dashed #B4554E; margin:3px 0; }

        /* transcript */
        .chat { flex:1; min-width:0; display:flex; flex-direction:column; }
        .scroll { flex:1; overflow-y:auto; padding:28px 32px; }
        .turn { max-width:680px; margin:0 auto 26px; }
        .turn.out { opacity:.45; }
        .thead { display:flex; align-items:center; gap:10px; margin-bottom:6px; }
        .who { font-family:'JetBrains Mono',monospace; font-size:10px; letter-spacing:.14em;
          text-transform:uppercase; color:var(--faint); }
        .chip { font-family:'JetBrains Mono',monospace; font-size:10px; letter-spacing:.06em;
          padding:2px 9px; border-radius:99px; border:1px solid; cursor:pointer; background:var(--bg); }
        .gt { font-family:'JetBrains Mono',monospace; font-size:9px; color:${HUES.ACCEPT}; }
        .ctxdot { width:6px; height:6px; border-radius:99px; background:${HUES.ACCEPT}; margin-left:auto; }
        .ctxdot.out { background:var(--border); }
        .ttext { font-size:17px; line-height:1.65; }
        .turn.user .ttext { font-weight:500; }
        .art { display:inline-flex; gap:8px; margin-top:8px; font-family:'JetBrains Mono',monospace;
          font-size:11px; color:${HUES.BUILD}; border:1px solid var(--border); background:var(--muted);
          padding:5px 12px; border-radius:8px; }

        .composer { border-top:1px solid var(--border); padding:14px 20px; display:flex; gap:10px; }
        .input { flex:1; border:1px solid var(--border); border-radius:10px; padding:11px 16px;
          font-family:'Newsreader',serif; font-size:15.5px; color:var(--ink); background:var(--bg); }
        .send { font-family:'JetBrains Mono',monospace; font-size:11px; letter-spacing:.08em;
          border:1px solid var(--ink); background:var(--ink); color:#fff; border-radius:10px;
          padding:0 18px; cursor:pointer; }

        /* rail */
        .rail { width:340px; flex-shrink:0; border-left:1px solid var(--border);
          overflow-y:auto; padding:18px; background:var(--bg); }
        .rhead { font-family:'JetBrains Mono',monospace; font-size:10px; letter-spacing:.16em;
          color:var(--dim); display:flex; justify-content:space-between; align-items:baseline; }
        .budget { margin:10px 0 4px; }
        .bbar { display:flex; height:8px; border-radius:99px; overflow:hidden; background:var(--muted);
          border:1px solid var(--border); }
        .bslider { width:100%; margin-top:8px; accent-color:var(--ink); }
        .bnote { font-family:'JetBrains Mono',monospace; font-size:9.5px; color:var(--faint); margin-top:2px; }
        .sechead { font-family:'JetBrains Mono',monospace; font-size:9px; letter-spacing:.18em;
          color:var(--dim); margin:16px 0 6px; }
        .card { border:1px solid var(--border); border-radius:10px; padding:9px 12px; margin-bottom:6px;
          background:var(--bg); font-size:13.5px; line-height:1.5; position:relative; }
        .card .prov { font-family:'JetBrains Mono',monospace; font-size:9px; color:var(--faint); }
        .card .acts { position:absolute; top:7px; right:8px; display:flex; gap:4px; }
        .iconb { font-family:'JetBrains Mono',monospace; font-size:10px; border:1px solid var(--border);
          background:var(--muted); color:var(--dim); border-radius:6px; padding:1px 7px; cursor:pointer; }
        .iconb:hover { color:var(--ink); border-color:var(--dim); }
        .iconb.on { background:var(--ink); color:#fff; border-color:var(--ink); }
        .stale { font-family:'JetBrains Mono',monospace; font-size:9px; color:${HUES.REJECT};
          border:1px dashed ${HUES.REJECT}66; border-radius:99px; padding:1px 7px; margin-left:6px; }
        .cutline { border:none; border-top:1px dashed ${HUES.REJECT}; margin:18px 0 6px; }
        .cutlbl { font-family:'JetBrains Mono',monospace; font-size:9px; letter-spacing:.16em;
          color:${HUES.REJECT}; margin-bottom:8px; }
        .cutzone .card { opacity:.5; background:var(--muted); }

        /* override */
        .pop { position:fixed; inset:0; background:#00000022; z-index:20; display:flex;
          align-items:center; justify-content:center; }
        .popcard { background:var(--bg); border:1px solid var(--border); border-radius:14px;
          padding:18px; width:360px; box-shadow:0 20px 50px #00000018; }
        .pophead { display:flex; justify-content:space-between; font-family:'JetBrains Mono',monospace;
          font-size:11px; color:var(--dim); margin-bottom:12px; }
        .popgrid { display:flex; flex-wrap:wrap; gap:6px; }
        .popnote { font-size:12.5px; color:var(--dim); margin-top:12px; font-style:italic; }
        /* variants & receipts */
        .vtabs { display:flex; gap:6px; margin:8px 0; align-items:center; }
        .vtab { font-family:'JetBrains Mono',monospace; font-size:10px; padding:3px 11px;
          border-radius:99px; border:1px solid var(--border); background:var(--bg);
          color:var(--dim); cursor:pointer; }
        .vtab.sel { border-color:var(--ink); color:var(--ink); }
        .vtab.head::after { content:'HEAD'; font-size:7px; letter-spacing:.1em; margin-left:6px;
          color:${HUES.ACCEPT}; }
        .receipt { border:1px solid var(--border); border-radius:10px; background:var(--muted);
          padding:9px 12px; margin-top:8px; font-family:'JetBrains Mono',monospace; font-size:10.5px;
          color:var(--dim); line-height:1.7; }
        .receipt .h { color:var(--ink); }
        .receipt .d { color:${HUES.PUSH}; }
        .offhead { border:1px dashed ${HUES.BUILD}88; background:${HUES.BUILD}0D;
          border-radius:10px; padding:8px 12px; margin-top:10px; font-size:12.5px;
          color:var(--dim); font-style:italic; }
        .rerun { font-family:'JetBrains Mono',monospace; font-size:10px; border:1px solid var(--border);
          background:var(--bg); color:var(--dim); border-radius:99px; padding:3px 11px; cursor:pointer; }
        .rerun:hover { border-color:var(--ink); color:var(--ink); }
        /* minimap fork lanes */
        .fork { display:flex; gap:3px; align-items:center; }
        .fork .tick { width:14px; }
        /* inspector */
        .insp { position:fixed; right:360px; top:80px; width:300px; background:var(--bg);
          border:1px solid var(--border); border-radius:14px; box-shadow:0 20px 50px #00000018;
          padding:14px; z-index:25; font-size:12.5px; }
        .insp h4 { font-family:'JetBrains Mono',monospace; font-size:9px; letter-spacing:.16em;
          color:var(--dim); margin:10px 0 4px; font-weight:500; }
        .insp .kv { display:flex; justify-content:space-between; padding:2px 0;
          font-family:'JetBrains Mono',monospace; font-size:10.5px; }
        .insp .kv span:first-child { color:var(--faint); }
        @media (max-width:900px){ .rail{display:none} .minimap{display:none} }
      `}</style>

      {/* frame-stack banner */}
      <nav className="banner" aria-label="Goal stack">
        {FRAMES.map((f, i) => (
          <span key={f.id} style={{ display: "flex", alignItems: "center" }}>
            {i > 0 && <span className="sep">/</span>}
            <button className={`crumb${f.closed ? " closed" : ""}`}>
              <span className="ph" style={{ color: f.phase === "build" ? HUES.BUILD : HUES.PREEMPT,
                borderColor: (f.phase === "build" ? HUES.BUILD : HUES.PREEMPT) + "55" }}>
                {f.phase}
              </span>
              {f.goal}
            </button>
          </span>
        ))}
      </nav>

      <div className="main">
        {/* minimap */}
        <div className="minimap" aria-label="Conversation minimap">
          <span className="mm-label">SESSION</span>
          {turns.map((t, i) => (
            <span key={t.id} style={{ display: "contents" }}>
              {i === 4 && <div className="mm-cut" title="context horizon" />}
              {t.variantGroup ? (
                <div className="fork" title="variant group — 3 renders of one step">
                  {VARIANTS_8.map(v => (
                    <button key={v.id}
                      className={`tick${v.id === selectedVariant ? "" : " out"}`}
                      style={{ background: HUES[t.label], height: 22 }}
                      onClick={() => { setSelectedVariant(v.id); jump(t.id); }}
                      aria-label={`Variant ${v.tag}`}>
                      <span className="tt">{t.id} · {v.tag}{v.active ? " · HEAD" : ""}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <button
                  className={`tick${t.inCtx && !(t.parentVariant && offHead) ? "" : " out"}`}
                  style={{ background: HUES[t.label], height: Math.max(10, Math.min(30, t.text.length / 6)) }}
                  onClick={() => jump(t.id)}
                  aria-label={`Jump to turn ${t.id}`}>
                  <span className="tt">{t.id} · {t.label}{t.inCtx ? "" : " · out of context"}</span>
                </button>
              )}
            </span>
          ))}
        </div>

        {/* transcript */}
        <section className="chat">
          <div className="scroll">
            {turns.map(t => (
              <article key={t.id} ref={el => (turnRefs.current[t.id] = el)}
                className={`turn ${t.role}${t.inCtx ? "" : " out"}`}
                style={t.parentVariant && offHead ? { opacity: 0.3 } : undefined}>
                <div className="thead">
                  <span className="who">{t.role} · {t.id}</span>
                  <button className="chip" onClick={() => setOverriding(t)}
                    style={{ color: HUES[t.label], borderColor: HUES[t.label] + "66" }}>
                    {t.label}{t.conf != null && !t.userSet ? ` ${t.conf.toFixed(2)}` : ""}{t.needsReview ? " ?" : ""}
                  </button>
                  {t.userSet && <span className="gt">ground truth</span>}
                  {t.targets && <span className="who">→ targets {t.targets}</span>}
                  <button className="rerun" onClick={() => setInspecting(t)}>inspect</button>
                  <span className={`ctxdot${t.inCtx ? "" : " out"}`}
                    title={t.inCtx ? "in next-turn context" : "outside context — expand_turn to recover"} />
                </div>

                {t.variantGroup ? (
                  <>
                    <div className="vtabs">
                      {VARIANTS_8.map(v => (
                        <button key={v.id}
                          className={`vtab${v.id === selectedVariant ? " sel" : ""}${v.active ? " head" : ""}`}
                          onClick={() => setSelectedVariant(v.id)}>
                          {v.tag}
                        </button>
                      ))}
                      <button className="rerun" title="Re-render this step with edited context/params">
                        + re-run…
                      </button>
                    </div>
                    <div className="ttext">{viewingVariant.text}</div>
                    <div className="receipt">
                      <span className="h">receipt {viewingVariant.receipt.hash}</span>
                      {"  ·  "}{viewingVariant.receipt.model} · temp {viewingVariant.receipt.temp} · budget {viewingVariant.receipt.budget}
                      {viewingVariant.receipt.delta.length > 0 && (
                        <>
                          <br /><span className="h">Δ vs v1:</span>
                          {viewingVariant.receipt.delta.map(d => (
                            <span key={d}><br />&nbsp;&nbsp;<span className="d">{d}</span></span>
                          ))}
                        </>
                      )}
                      <br /><span style={{ color: "var(--faint)" }}>{viewingVariant.note}</span>
                    </div>
                    {offHead && (
                      <div className="offhead">
                        Viewing {viewingVariant.tag}, but HEAD is {headVariant.tag} — 1 downstream turn
                        hangs off {headVariant.tag}. Promote {viewingVariant.tag} to HEAD to branch here;
                        the {headVariant.tag} subtree stays recoverable.
                      </div>
                    )}
                    {t.artifact && <div className="art">◈ {t.artifact} · {viewingVariant.tag}</div>}
                  </>
                ) : (
                  <>
                    <div className="ttext">{t.text}</div>
                    {t.artifact && <div className="art">◈ {t.artifact}</div>}
                  </>
                )}
              </article>
            ))}
          </div>
          <div className="composer">
            <input className="input" placeholder="Message — labeled by the sidecar after send" />
            <button className="send">Send</button>
          </div>
        </section>

        {/* working memory rail */}
        <aside className="rail" aria-label="Working memory">
          <div className="rhead">
            <span>WORKING MEMORY</span>
            <span style={{ color: "var(--ink)" }}>{(used / 1000).toFixed(1)}k / {(budget / 1000).toFixed(0)}k</span>
          </div>

          <div className="budget">
            <div className="bbar">
              {kept.map(s => (
                <div key={s.id} style={{ width: `${(s.tokens / budget) * 100}%`, background: KIND_HUE[s.kind] }}
                  title={`${s.name} · ${(s.tokens / 1000).toFixed(1)}k`} />
              ))}
            </div>
            <input className="bslider" type="range" min="6000" max="32000" step="1000"
              value={budget} onChange={e => setBudget(+e.target.value)}
              aria-label="Token budget" />
            <div className="bnote">drag to resize the budget — the cut recomputes live</div>
          </div>

          <div className="sechead" style={{ color: HUES.PREEMPT }}>
            MEMORY · GLOBAL <span style={{ color: "var(--faint)" }}>· crosses sessions</span>
          </div>
          {memGlobal.map(m => (
            <div className="card" key={m.id} style={{ borderLeft: `3px solid ${HUES.PREEMPT}` }}>
              {m.text}
              <br /><span className="prov">{m.origin} · {m.prov} · {m.tokens} tok</span>
              <div className="acts">
                <button className="iconb" onClick={() => retire(m, "global")}
                  title="Retire: stops applying, kept in history">retire</button>
              </div>
            </div>
          ))}

          <div className="sechead" style={{ color: HUES.PREEMPT }}>
            MEMORY · THIS SESSION <span style={{ color: "var(--faint)" }}>· dies with its frame</span>
          </div>
          {memFrame.map(m => (
            <div className="card" key={m.id}>
              {m.text}
              <br /><span className="prov">{m.origin} · {m.prov}</span>
              <div className="acts">
                <button className="iconb" onClick={() => liftToGlobal(m)}
                  title="Lift to global: applies to every future session">↑ global</button>
                <button className="iconb" onClick={() => retire(m, "frame")} title="Retire">×</button>
              </div>
            </div>
          ))}

          {candidates.length > 0 && (
            <>
              <div className="sechead" style={{ color: HUES.BUILD }}>
                MINED · AWAITING YOUR REVIEW <span style={{ color: "var(--faint)" }}>· never applied silently</span>
              </div>
              {candidates.map(c => (
                <div className="card" key={c.id} style={{ borderStyle: "dashed", background: "var(--muted)" }}>
                  {c.text}
                  <br /><span className="prov">support: {c.support} sessions · not yet in context</span>
                  <div className="acts">
                    <button className="iconb on" onClick={() => acceptCandidate(c)} title="Promote to global memory">keep</button>
                    <button className="iconb" onClick={() => dismissCandidate(c)} title="Dismiss candidate">×</button>
                  </div>
                </div>
              ))}
            </>
          )}
          {retired.length > 0 && (
            <div className="prov" style={{ margin: "4px 2px 0", fontFamily: "'JetBrains Mono',monospace",
              fontSize: 9, color: "var(--faint)" }}>
              retired this session: {retired.length} · recoverable from history
            </div>
          )}

          <div className="sechead" style={{ color: HUES.REJECT }}>CONSTRAINTS · VERBATIM</div>
          {constraints.map((c, i) => (
            <div className="card" key={i}>
              <span style={{ color: HUES.REJECT, fontFamily: "'JetBrains Mono',monospace", fontSize: 10 }}>
                ({c.label})</span> {c.text}
              <br /><span className="prov">turn {c.turn}</span>
              <div className="acts">
                <button className="iconb" onClick={() => promoteConstraint(c)} title="Promote to session memory">↑ mem</button>
              </div>
            </div>
          ))}

          <div className="sechead">SECTIONS · PIN OR EVICT</div>
          {kept.filter(s => !s.locked && s.kind !== "con").map(s => (
            <div className="card" key={s.id}>
              {s.name}{s.stale && <span className="stale">stale</span>}
              <br /><span className="prov">{(s.tokens / 1000).toFixed(1)}k tok · {s.kind === "art" ? "latest accepted" : "raw"}</span>
              <div className="acts">
                <button className={`iconb${s.pinned ? " on" : ""}`} onClick={() => toggle(s.id, "pinned")}
                  title="Pin: survives any budget">pin</button>
                <button className="iconb" onClick={() => toggle(s.id, "evicted")}
                  title="Evict: drops below the cut">evict</button>
              </div>
            </div>
          ))}

          <hr className="cutline" />
          <div className="cutlbl">BUDGET CUT · THE MODEL WILL NOT SEE</div>
          <div className="cutzone">
            {cut.map(s => (
              <div className="card" key={s.id}>
                {s.name}
                <br /><span className="prov">{(s.tokens / 1000).toFixed(1)}k tok · recover via expand_turn</span>
                <div className="acts">
                  <button className={`iconb${s.evicted ? " on" : ""}`}
                    onClick={() => toggle(s.id, s.evicted ? "evicted" : "pinned")}
                    title={s.evicted ? "Un-evict" : "Pin back in"}>
                    {s.evicted ? "unevict" : "pin"}
                  </button>
                </div>
              </div>
            ))}
            {cut.length === 0 && <div className="card">Nothing cut — everything fits.</div>}
          </div>
        </aside>
      </div>

      {inspecting && (
        <div className="insp" role="dialog" aria-label={`Inspect turn ${inspecting.id}`}>
          <div className="pophead">
            <span>node · turn {inspecting.id}</span>
            <button className="iconb" onClick={() => setInspecting(null)}>esc</button>
          </div>
          <h4>ATTRIBUTES</h4>
          <div className="kv"><span>role</span><span>{inspecting.role}</span></div>
          <div className="kv"><span>label</span><span style={{ color: HUES[inspecting.label] }}>{inspecting.label}</span></div>
          <div className="kv"><span>confidence</span><span>{inspecting.conf ?? "ground truth"}</span></div>
          <div className="kv"><span>frame</span><span>{inspecting.id <= 4 ? "2 · taxonomy" : inspecting.id <= 6 ? "3 · build" : "4 · ui draft"}</span></div>
          <div className="kv"><span>in context</span><span>{inspecting.inCtx ? "yes" : "no · expand_turn"}</span></div>
          <h4>EDGES</h4>
          {inspecting.targets
            ? <div className="kv"><span>targets</span><span>turn {inspecting.targets}</span></div>
            : <div className="kv"><span>—</span><span>none</span></div>}
          {inspecting.id === 8 && <div className="kv"><span>targeted-by</span><span>turn 9 (CORRECT)</span></div>}
          <h4>RECEIPT</h4>
          {inspecting.variantGroup ? (
            <>
              <div className="kv"><span>assembly</span><span>{viewingVariant.receipt.hash}</span></div>
              <div className="kv"><span>params</span><span>{viewingVariant.receipt.model} · t{viewingVariant.receipt.temp}</span></div>
              <div className="kv"><span>variants</span><span>{VARIANTS_8.length} · HEAD {headVariant.tag}</span></div>
            </>
          ) : inspecting.role === "assistant" ? (
            <div className="kv"><span>assembly</span><span>replayable · as-of turn {inspecting.id}</span></div>
          ) : (
            <div className="kv"><span>—</span><span>user node · no render</span></div>
          )}
        </div>
      )}

      {overriding && (
        <div className="pop" onClick={() => setOverriding(null)}>
          <div className="popcard" onClick={e => e.stopPropagation()}>
            <div className="pophead">
              <span>Override label · turn {overriding.id}</span>
              <button className="iconb" onClick={() => setOverriding(null)}>esc</button>
            </div>
            <div className="popgrid">
              {USER_LABELS.map(l => (
                <button key={l} className="chip" onClick={() => pickLabel(overriding.id, l)}
                  style={{ color: HUES[l], borderColor: HUES[l] + "66",
                    background: overriding.label === l ? HUES[l] + "18" : "transparent" }}>
                  {l}
                </button>
              ))}
            </div>
            <div className="popnote">Your pick becomes ground truth and joins the classifier's eval set.</div>
          </div>
        </div>
      )}
    </div>
  );
}
