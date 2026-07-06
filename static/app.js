const USER_LABELS = [
  "ACCEPT",
  "REJECT",
  "CORRECT",
  "PUSH",
  "PIVOT",
  "CLARIFY_RESP",
  "PREEMPT",
  "META",
  "BUILD",
  "CHAT",
];

let sessionId = Number(localStorage.getItem("chatframe.sessionId") || 0) || null;
let head = null;
let turns = [];
let selectedTurnForLabel = null;
let selectedAssistantTurn = null;
let rerunTurn = null;
let budget = Number(localStorage.getItem("chatframe.budget") || 24000);

const els = {
  sessionForm: document.querySelector("#session-form"),
  sessionTitle: document.querySelector("#session-title"),
  sessionGoal: document.querySelector("#session-goal"),
  providerStatus: document.querySelector("#provider-status"),
  status: document.querySelector("#status"),
  transcript: document.querySelector("#transcript"),
  messageForm: document.querySelector("#message-form"),
  messageInput: document.querySelector("#message-input"),
  sendButton: document.querySelector("#send-button"),
  contextPreview: document.querySelector("#context-preview"),
  tokenEstimate: document.querySelector("#token-estimate"),
  budgetSlider: document.querySelector("#budget-slider"),
  budgetValue: document.querySelector("#budget-value"),
  variants: document.querySelector("#variants"),
  diffPreview: document.querySelector("#diff-preview"),
  artifacts: document.querySelector("#artifacts"),
  invariantForm: document.querySelector("#invariant-form"),
  runOfflineJobs: document.querySelector("#run-offline-jobs"),
  invariantScope: document.querySelector("#invariant-scope"),
  invariantText: document.querySelector("#invariant-text"),
  memory: document.querySelector("#memory"),
  contextOpForm: document.querySelector("#context-op-form"),
  contextOpKind: document.querySelector("#context-op-kind"),
  contextOpTarget: document.querySelector("#context-op-target"),
  labelDialog: document.querySelector("#label-dialog"),
  labelOptions: document.querySelector("#label-options"),
  labelReason: document.querySelector("#label-reason"),
  turnDialog: document.querySelector("#turn-dialog"),
  turnDialogTitle: document.querySelector("#turn-dialog-title"),
  turnDetails: document.querySelector("#turn-details"),
  rerunDialog: document.querySelector("#rerun-dialog"),
  rerunTitle: document.querySelector("#rerun-title"),
  rerunModel: document.querySelector("#rerun-model"),
  rerunTemperature: document.querySelector("#rerun-temperature"),
  rerunBudget: document.querySelector("#rerun-budget"),
  rerunPins: document.querySelector("#rerun-pins"),
  rerunEvicts: document.querySelector("#rerun-evicts"),
  rerunPromote: document.querySelector("#rerun-promote"),
  rerunSubmit: document.querySelector("#rerun-submit"),
};

els.budgetSlider.value = String(budget);
els.budgetValue.textContent = `${Math.round(budget / 1000)}k`;

function setStatus(message, isError = false) {
  els.status.textContent = message;
  els.status.style.color = isError ? "var(--bad)" : "var(--muted)";
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await response.json();
  if (!response.ok || data.error) {
    throw new Error(data.error || `${response.status} ${response.statusText}`);
  }
  return data;
}

function enableChat(enabled) {
  els.messageInput.disabled = !enabled;
  els.sendButton.disabled = !enabled;
}

function renderTranscript() {
  els.transcript.innerHTML = "";
  if (!turns.length) {
    const empty = document.createElement("div");
    empty.className = "turn";
    empty.innerHTML = '<p class="body">No turns yet. Send the first message.</p>';
    els.transcript.appendChild(empty);
    return;
  }

  for (const turn of turns) {
    const node = document.createElement("article");
    node.className = `turn ${turn.role}`;
    node.innerHTML = `
      <div class="turn-head">
        <span class="who">${turn.role}</span>
        <span class="turn-id">turn ${turn.turn_id}</span>
        <button class="label" data-action="label" data-turn="${turn.turn_id}">${labelText(turn)}</button>
      </div>
      <div class="body"></div>
      <div class="turn-actions"></div>
    `;
    node.querySelector(".body").textContent = turn.content;

    const actions = node.querySelector(".turn-actions");
    if (turn.role === "assistant") {
      const inspect = document.createElement("button");
      inspect.type = "button";
      inspect.className = "secondary";
      inspect.textContent = "inspect";
      inspect.addEventListener("click", () => inspectTurn(turn.turn_id));
      actions.appendChild(inspect);

      const variants = document.createElement("button");
      variants.type = "button";
      variants.className = "secondary";
      variants.textContent = "variants";
      variants.addEventListener("click", () => selectVariants(turn.turn_id));
      actions.appendChild(variants);

      const rerun = document.createElement("button");
      rerun.type = "button";
      rerun.className = "secondary";
      rerun.textContent = "rerun";
      rerun.addEventListener("click", () => openRerun(turn));
      actions.appendChild(rerun);

      const accept = document.createElement("button");
      accept.type = "button";
      accept.className = "secondary";
      accept.textContent = "accept artifact";
      accept.addEventListener("click", () => acceptArtifact(turn));
      actions.appendChild(accept);
    } else {
      const inspect = document.createElement("button");
      inspect.type = "button";
      inspect.className = "secondary";
      inspect.textContent = "inspect";
      inspect.addEventListener("click", () => inspectTurn(turn.turn_id));
      actions.appendChild(inspect);
    }

    node.querySelector("[data-action='label']").addEventListener("click", () => {
      selectedTurnForLabel = turn;
      els.labelReason.value = "";
      els.labelDialog.showModal();
    });

    els.transcript.appendChild(node);
  }
  els.transcript.scrollTop = els.transcript.scrollHeight;
}

function renderContext(context) {
  if (!context) {
    els.contextPreview.textContent = "No context yet.";
    els.tokenEstimate.textContent = "0 tok";
    return;
  }
  els.contextPreview.textContent = context.rendered || "(empty system block)";
  els.tokenEstimate.textContent = `${context.token_estimate} tok`;
}

function labelText(turn) {
  if (!turn.label) return "label";
  const confidence = turn.label.confidence == null
    ? turn.label.source
    : Number(turn.label.confidence).toFixed(2);
  return `${turn.label.label} ${confidence}`;
}

function renderArtifacts(artifacts) {
  els.artifacts.innerHTML = "";
  if (!artifacts.length) {
    els.artifacts.innerHTML = '<p class="body">No accepted artifacts yet.</p>';
    return;
  }
  for (const artifact of artifacts) {
    const node = document.createElement("div");
    node.className = "artifact";
    node.innerHTML = `
      <div class="artifact-name">
        <strong></strong>
        <span>${artifact.stale ? "stale" : artifact.hash}</span>
      </div>
      <pre></pre>
    `;
    node.querySelector("strong").textContent = artifact.name;
    node.querySelector("pre").textContent = artifact.content;
    els.artifacts.appendChild(node);
  }
}

function renderMemory(memory) {
  els.memory.innerHTML = "";
  const invariants = memory?.invariants || [];
  const candidates = memory?.candidates || [];
  if (!invariants.length && !candidates.length) {
    els.memory.innerHTML = '<p class="body">No memories or mined candidates yet.</p>';
    return;
  }

  for (const invariant of invariants) {
    const node = document.createElement("div");
    node.className = "memory-card";
    node.innerHTML = `
      <div></div>
      <div class="memory-meta"></div>
      <div class="memory-actions"></div>
    `;
    node.querySelector("div").textContent = invariant.text;
    node.querySelector(".memory-meta").textContent =
      `${invariant.scope} · ${invariant.origin} · ${invariant.active ? "active" : "retired"}`;
    const actions = node.querySelector(".memory-actions");
    if (invariant.scope === "global" && invariant.active) {
      const retire = document.createElement("button");
      retire.type = "button";
      retire.className = "secondary";
      retire.textContent = "retire";
      retire.addEventListener("click", () => retireInvariant(invariant.id));
      actions.appendChild(retire);
    }
    els.memory.appendChild(node);
  }

  for (const candidate of candidates.filter((c) => c.status === "candidate")) {
    const node = document.createElement("div");
    node.className = "memory-card";
    node.innerHTML = `
      <div></div>
      <div class="memory-meta"></div>
      <div class="memory-actions"></div>
    `;
    node.querySelector("div").textContent = candidate.description;
    node.querySelector(".memory-meta").textContent =
      `candidate · support ${candidate.support_count}`;
    const actions = node.querySelector(".memory-actions");
    for (const status of ["promoted", "dismissed"]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary";
      button.textContent = status;
      button.addEventListener("click", () => reviewCandidate(candidate.id, status));
      actions.appendChild(button);
    }
    els.memory.appendChild(node);
  }
}

async function renderVariants(turnId) {
  selectedAssistantTurn = turnId;
  const variants = await api(`/variants/${turnId}`);
  els.variants.innerHTML = "";
  els.diffPreview.textContent = variants.length > 1
    ? "Choose diff against first variant."
    : "No sibling variants yet. Use rerun to create one.";

  for (const variant of variants) {
    const node = document.createElement("div");
    node.className = `variant-card${variant.is_head ? " head" : ""}`;
    node.innerHTML = `
      <div><strong>turn ${variant.turn_id}</strong>${variant.is_head ? " · HEAD" : ""}</div>
      <div class="variant-meta"></div>
      <div class="variant-actions"></div>
    `;
    const params = variant.params || {};
    node.querySelector(".variant-meta").textContent =
      `receipt ${variant.receipt || "none"} · ${params.model || "unknown model"} · temp ${params.temperature ?? "?"} · budget ${params.budget ?? "?"}`;
    const actions = node.querySelector(".variant-actions");

    const inspect = document.createElement("button");
    inspect.type = "button";
    inspect.className = "secondary";
    inspect.textContent = "inspect";
    inspect.addEventListener("click", () => inspectTurn(variant.turn_id));
    actions.appendChild(inspect);

    const rerun = document.createElement("button");
    rerun.type = "button";
    rerun.className = "secondary";
    rerun.textContent = "rerun";
    rerun.addEventListener("click", () => openRerun({ turn_id: variant.turn_id }));
    actions.appendChild(rerun);

    if (!variant.is_head) {
      const promote = document.createElement("button");
      promote.type = "button";
      promote.className = "secondary";
      promote.textContent = "promote HEAD";
      promote.addEventListener("click", () => moveHead(variant.turn_id));
      actions.appendChild(promote);
    }

    if (variants[0]?.turn_id !== variant.turn_id) {
      const diff = document.createElement("button");
      diff.type = "button";
      diff.className = "secondary";
      diff.textContent = "diff vs first";
      diff.addEventListener("click", () => showDiff(variants[0].turn_id, variant.turn_id));
      actions.appendChild(diff);
    }
    els.variants.appendChild(node);
  }
}

async function refresh() {
  if (!sessionId) {
    enableChat(false);
    return;
  }
  const state = await api(`/state/${sessionId}?budget=${budget}`);
  head = state.head;
  turns = state.transcript || [];
  localStorage.setItem("chatframe.sessionId", String(sessionId));
  enableChat(true);
  renderTranscript();
  renderContext(state.context);
  renderArtifacts(state.artifacts || []);
  renderMemory(state.memory);
  if (selectedAssistantTurn) {
    await renderVariants(selectedAssistantTurn);
  }
  setStatus(`Session ${sessionId}${head ? ` · HEAD ${head}` : ""}`);
}

async function refreshProviders() {
  try {
    const providers = await api("/providers");
    const main = providers.main;
    const classifier = providers.classifier_disabled
      ? "classifier off"
      : `${providers.classifier.provider}/${providers.classifier.model}`;
    els.providerStatus.textContent = `provider: ${main.provider}/${main.model} · ${classifier}`;
  } catch (error) {
    els.providerStatus.textContent = "provider: unavailable";
  }
}

async function acceptArtifact(turn) {
  const fallback = `turn-${turn.turn_id}`;
  const name = prompt("Artifact name", fallback);
  if (!name) return;
  setStatus(`Accepting ${name}...`);
  await api("/artifact", {
    method: "POST",
    body: JSON.stringify({
      session_id: sessionId,
      name,
      content_turn_id: turn.turn_id,
    }),
  });
  await refresh();
}

async function selectVariants(turnId) {
  try {
    await renderVariants(turnId);
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function showDiff(a, b) {
  try {
    const diff = await api(`/diff?a=${a}&b=${b}`);
    els.diffPreview.textContent = JSON.stringify(diff, null, 2);
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function moveHead(turnId) {
  if (!sessionId) return;
  setStatus(`Moving HEAD to ${turnId}...`);
  try {
    await api("/head", {
      method: "POST",
      body: JSON.stringify({ session_id: sessionId, turn_id: turnId }),
    });
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function inspectTurn(turnId) {
  try {
    const turn = await api(`/turn/${turnId}`);
    els.turnDialogTitle.textContent = `turn ${turnId} inspector`;
    els.turnDetails.innerHTML = `
      <div class="detail-grid">
        <div class="detail-card">
          <div class="detail-meta">role / seq / parent</div>
          <div>${turn.role} · seq ${turn.seq} · parent ${turn.parent_turn_id ?? "root"}</div>
        </div>
        <div class="detail-card">
          <div class="detail-meta">frame stack</div>
          <pre></pre>
        </div>
        <div class="detail-card">
          <div class="detail-meta">labels</div>
          <pre></pre>
        </div>
        <div class="detail-card">
          <div class="detail-meta">edges</div>
          <pre></pre>
        </div>
        <div class="detail-card">
          <div class="detail-meta">receipt</div>
          <pre></pre>
        </div>
        <div class="detail-card">
          <div class="detail-meta">content</div>
          <pre></pre>
        </div>
      </div>
    `;
    const blocks = els.turnDetails.querySelectorAll("pre");
    blocks[0].textContent = JSON.stringify(turn.frame_stack, null, 2);
    blocks[1].textContent = JSON.stringify(turn.labels, null, 2);
    blocks[2].textContent = JSON.stringify({
      from: turn.edges_from,
      to: turn.edges_to,
    }, null, 2);
    blocks[3].textContent = turn.receipt
      ? JSON.stringify({
          assembly_hash: turn.receipt.assembly_hash,
          params: JSON.parse(turn.receipt.params_json),
        }, null, 2)
      : "No render receipt.";
    blocks[4].textContent = turn.content;
    els.turnDialog.showModal();
  } catch (error) {
    setStatus(error.message, true);
  }
}

function openRerun(turn) {
  rerunTurn = turn;
  els.rerunTitle.textContent = `rerun turn ${turn.turn_id}`;
  els.rerunModel.value = "";
  els.rerunTemperature.value = "0.7";
  els.rerunBudget.value = String(budget);
  els.rerunPins.value = "";
  els.rerunEvicts.value = "";
  els.rerunPromote.checked = true;
  els.rerunDialog.showModal();
}

function splitNames(value) {
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}

async function retireInvariant(invariantId) {
  const reason = prompt("Retire reason", "no longer applies");
  if (reason === null) return;
  try {
    await api(`/invariant/${invariantId}/retire`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function reviewCandidate(candidateId, status) {
  try {
    await api(`/skill_candidate/${candidateId}`, {
      method: "POST",
      body: JSON.stringify({ status }),
    });
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
}

els.sessionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  setStatus("Starting session...");
  try {
    const created = await api("/session", {
      method: "POST",
      body: JSON.stringify({
        title: els.sessionTitle.value || "Untitled",
        goal: els.sessionGoal.value || "Untitled goal",
      }),
    });
    sessionId = created.session_id;
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
});

els.messageForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const content = els.messageInput.value.trim();
  if (!content || !sessionId) return;
  els.messageInput.value = "";
  enableChat(false);
  setStatus("Rendering reply...");
  try {
    await api("/message", {
      method: "POST",
      body: JSON.stringify({ session_id: sessionId, content }),
    });
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    enableChat(true);
  }
});

els.contextOpForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const target = els.contextOpTarget.value.trim();
  if (!target || !sessionId) return;
  setStatus(`Applying ${els.contextOpKind.value}...`);
  try {
    await api("/context_op", {
      method: "POST",
      body: JSON.stringify({
        session_id: sessionId,
        kind: els.contextOpKind.value,
        target,
      }),
    });
    els.contextOpTarget.value = "";
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
});

els.budgetSlider.addEventListener("input", async () => {
  budget = Number(els.budgetSlider.value);
  localStorage.setItem("chatframe.budget", String(budget));
  els.budgetValue.textContent = `${Math.round(budget / 1000)}k`;
  try {
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
});

els.invariantForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = els.invariantText.value.trim();
  if (!text || !sessionId) return;
  try {
    await api("/invariant", {
      method: "POST",
      body: JSON.stringify({
        session_id: sessionId,
        text,
        scope: els.invariantScope.value,
        source_turn_id: head,
      }),
    });
    els.invariantText.value = "";
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
});

els.runOfflineJobs.addEventListener("click", async () => {
  if (!sessionId) return;
  setStatus("Running offline jobs...");
  try {
    const result = await api("/jobs/offline", {
      method: "POST",
      body: JSON.stringify({ session_id: sessionId, min_support: 2 }),
    });
    setStatus(
      `Offline jobs complete · invariants ${result.invariant_promotion.invariants_promoted} · candidates ${result.skill_mining.candidates_created}`,
    );
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
});

els.rerunSubmit.addEventListener("click", async (event) => {
  event.preventDefault();
  if (!rerunTurn) return;
  setStatus(`Rerunning turn ${rerunTurn.turn_id}...`);
  try {
    const body = {
      turn_id: rerunTurn.turn_id,
      budget: Number(els.rerunBudget.value) || budget,
      temperature: Number(els.rerunTemperature.value),
      pin: splitNames(els.rerunPins.value),
      evict: splitNames(els.rerunEvicts.value),
      promote_to_head: els.rerunPromote.checked,
    };
    if (els.rerunModel.value.trim()) {
      body.model = els.rerunModel.value.trim();
    }
    const out = await api("/rerun", {
      method: "POST",
      body: JSON.stringify(body),
    });
    selectedAssistantTurn = out.reply_turn_id;
    els.rerunDialog.close();
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
});

for (const label of USER_LABELS) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary";
  button.textContent = label;
  button.addEventListener("click", async () => {
    if (!selectedTurnForLabel) return;
    setStatus(`Setting turn ${selectedTurnForLabel.turn_id} to ${label}...`);
    try {
      await api("/label", {
        method: "POST",
        body: JSON.stringify({
          turn_id: selectedTurnForLabel.turn_id,
          label,
          reason: els.labelReason.value || null,
        }),
      });
      els.labelDialog.close();
      await refresh();
    } catch (error) {
      setStatus(error.message, true);
    }
  });
  els.labelOptions.appendChild(button);
}

refreshProviders();
refresh().catch((error) => {
  localStorage.removeItem("chatframe.sessionId");
  sessionId = null;
  setStatus(error.message, true);
});
