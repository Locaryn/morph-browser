// Barre latérale : la conversation avec Locaryn. L'état vit dans le service
// worker (storage.session) ; cette page l'affiche et lui envoie les consignes.
"use strict";
const api = typeof browser !== "undefined" ? browser : chrome; // Firefox expose `browser`, les navigateurs Chromium `chrome`

const PANEL_PREFIX = "panel:";
const PANEL_PORT = "locaryn-panel";
const DRAFT_KEY = "panelDraft";
const MODELS_KEY = "panelModels";
const LABEL_KEY = "browserLabel";
/** Au-delà, une consigne non relevée laisse penser que Locaryn est fermé. */
const UNDELIVERED_MS = 8000;
/** Locaryn envoie sa liste de modèles quelques secondes après la liaison. */
const MODELS_WAIT_MS = 10000;

const $ = (id) => document.getElementById(id);
const store = api.storage.session || api.storage.local;

const view = {
  messages: [],
  draft: null,
  connected: false,
  sending: false,
  seen: new Set(),
  models: null,
  label: "",
  switching: false,
  /** Depuis quand la liaison tient : sans liste de modèles au bout de
   *  quelques secondes, Locaryn est trop ancien pour la donner. */
  connectedSince: 0,
  /** Réflexions dépliées par l'utilisateur (identifiants de message). */
  openReasoning: new Set(),
  /** La fenêtre de cette barre latérale, et la conversation de son onglet
   *  actif : `t<onglet>`, ou `g<groupe>` pour tous les onglets d'un groupe. */
  windowId: null,
  conversation: "",
  scope: "",
};

/** Même règle que le service worker : le groupe l'emporte sur l'onglet. */
function conversationOf(tab) {
  if (!tab || tab.id === undefined) return "";
  const groupe = typeof tab.groupId === "number" ? tab.groupId : -1;
  return groupe >= 0 ? `g${groupe}` : `t${tab.id}`;
}

async function scopeLabel(tab) {
  const groupe = typeof tab.groupId === "number" ? tab.groupId : -1;
  if (groupe >= 0 && api.tabGroups) {
    try {
      const g = await api.tabGroups.get(groupe);
      return g && g.title ? `Groupe « ${g.title} »` : "Groupe d'onglets";
    } catch (e) {
      console.warn("Locaryn : groupe illisible", e);
    }
  }
  return tab.title || tab.url || "Cet onglet";
}

/** Suit l'onglet actif de la fenêtre : chaque onglet a sa conversation. */
async function followActiveTab() {
  if (view.windowId === null) {
    const w = await api.windows.getCurrent();
    view.windowId = w.id;
  }
  const [tab] = await api.tabs.query({ active: true, windowId: view.windowId });
  const conv = conversationOf(tab);
  const scope = tab ? await scopeLabel(tab) : "";
  const changed = conv !== view.conversation;
  view.conversation = conv;
  view.scope = scope;
  $("scope").textContent = scope;
  $("scope").title = scope;
  if (changed) {
    showError("");
    await loadAll();
  }
}

function refollow() {
  followActiveTab().catch((e) => console.warn("Locaryn : onglet actif illisible", e));
}

/** La version lisible (« 0.1.0-beta.17 »), la même que celle du morph. */
function versionName() {
  const m = api.runtime.getManifest();
  return m.version_name || m.version;
}

// ── Rendu ───────────────────────────────────────────────────────────────────

const KIND_LABEL = {
  selection: "Sélection",
  link: "Lien",
  image: "Image",
  page: "Page",
};

function attachmentSummary(a) {
  if (!a) return "";
  if (a.kind === "selection") return a.text || "";
  if (a.kind === "link") return a.text ? `${a.text} — ${a.url}` : a.url;
  if (a.kind === "image") return a.url || "";
  return (a.page && (a.page.title || a.page.url)) || "";
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function statusLine(m) {
  if (m.status === "answered") return null;
  if (m.status === "delivered") return { text: "Reçu par Locaryn", warn: false };
  if (Date.now() - (m.at || 0) > UNDELIVERED_MS) {
    return { text: "Pas encore reçu : Locaryn est-il ouvert ?", warn: true };
  }
  return { text: "Envoyé", warn: false };
}

function renderUser(m) {
  const box = el("div", "msg user");
  const bubble = el("div", "bubble");
  if (m.attachment) {
    const q = el("div", "quote");
    q.append(el("b", "", KIND_LABEL[m.attachment.kind] || "Pièce jointe"));
    q.append(document.createTextNode(attachmentSummary(m.attachment)));
    bubble.append(q);
  }
  if (m.text) bubble.append(document.createTextNode(m.text));
  box.append(bubble);
  const s = statusLine(m);
  if (s) box.append(el("div", s.warn ? "meta warn" : "meta", s.text));
  return box;
}

/** Réflexion repliée, comme dans le chat de l'app ; l'état ouvert survit au
 *  redessin du fil (toutes les 3 s). */
function renderReasoning(m, reasoning) {
  const d = el("details", "reasoning");
  d.open = view.openReasoning.has(m.id);
  d.addEventListener("toggle", () => {
    if (d.open) view.openReasoning.add(m.id);
    else view.openReasoning.delete(m.id);
  });
  d.append(el("summary", "", "Réflexion"));
  d.append(el("div", "reasoning-body", reasoning));
  return d;
}

function renderAssistant(m) {
  const box = el("div", m.error ? "msg assistant error" : "msg assistant");
  box.append(el("div", "who", "Locaryn"));
  if (m.error) {
    box.append(el("div", "text plain", m.text));
    return box;
  }
  const { reasoning, answer } = LocarynMarkdown.splitReasoning(m.text);
  if (reasoning) box.append(renderReasoning(m, reasoning));
  const body = el("div", "text md");
  body.append(LocarynMarkdown.renderMarkdown(answer));
  box.append(body);
  return box;
}

function renderWorking() {
  const box = el("div", "msg assistant");
  box.append(el("div", "who", "Locaryn"));
  const dots = el("div", "working");
  dots.setAttribute("aria-label", "Locaryn travaille");
  dots.append(el("span"), el("span"), el("span"));
  box.append(dots);
  return box;
}

function renderThread() {
  const thread = $("thread");
  const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
  thread.querySelectorAll(".msg").forEach((n) => n.remove());
  $("empty").hidden = view.messages.length > 0;
  for (const m of view.messages) {
    const n = m.role === "assistant" ? renderAssistant(m) : renderUser(m);
    // Seul un message nouveau s'anime : le fil est redessiné toutes les 3 s.
    if (!view.seen.has(m.id)) n.classList.add("fresh");
    view.seen.add(m.id);
    thread.append(n);
  }
  const last = view.messages[view.messages.length - 1];
  if (last && last.role === "user" && last.status === "delivered") thread.append(renderWorking());
  if (atBottom || view.sending) thread.scrollTop = thread.scrollHeight;
}

function renderDraft() {
  const a = view.draft;
  $("attachment").hidden = !a;
  if (!a) return;
  const page = a.page && a.page.title ? ` · ${a.page.title}` : "";
  $("att-kind").textContent = `${KIND_LABEL[a.kind] || "Pièce jointe"}${page}`;
  $("att-text").textContent = attachmentSummary(a);
}

function renderState() {
  $("dot").classList.toggle("on", view.connected);
  $("state-text").textContent = view.connected ? "Relié" : "Non relié";
  const empty = !$("input").value.trim() && !view.draft;
  $("send").disabled = view.sending || empty;
  $("send").classList.toggle("loading", view.sending);
}

/** Le sélecteur de modèle : caché tant que Locaryn n'a pas donné sa liste. */
function renderModels() {
  const m = view.models;
  const row = $("model-row");
  const select = $("model");
  const tags = m && Array.isArray(m.installed) ? [...m.installed] : [];
  if (m && m.active && !tags.includes(m.active)) tags.unshift(m.active);
  row.hidden = !view.connected || tags.length === 0;
  const attente = view.connected && view.connectedSince && Date.now() - view.connectedSince > MODELS_WAIT_MS;
  $("model-hint").hidden = !(row.hidden && attente && !m);
  if (row.hidden) return;
  const actuels = [...select.options].map((o) => o.value).join("\n");
  if (actuels !== tags.join("\n")) {
    select.replaceChildren(...tags.map((t) => {
      const o = document.createElement("option");
      o.value = t;
      o.textContent = t;
      return o;
    }));
  }
  select.value = m.active || tags[0];
  select.disabled = view.switching;
}

function renderVersion() {
  const navigateur = view.label ? ` · ${view.label}` : "";
  const texte = `Extension ${versionName()}${navigateur}`;
  $("version").textContent = texte;
  $("empty-version").textContent = texte;
  $("state").title = texte;
}

function showError(text) {
  $("error").hidden = !text;
  $("error").textContent = text || "";
}

// ── État ────────────────────────────────────────────────────────────────────

async function loadAll() {
  const key = PANEL_PREFIX + view.conversation;
  const r = await store.get([key, DRAFT_KEY, MODELS_KEY, LABEL_KEY]);
  const p = view.conversation ? r[key] : null;
  view.messages = p && Array.isArray(p.messages) ? p.messages : [];
  view.draft = r[DRAFT_KEY] || null;
  view.models = r[MODELS_KEY] || null;
  view.label = typeof r[LABEL_KEY] === "string" ? r[LABEL_KEY] : "";
  renderThread();
  renderDraft();
  renderState();
  renderModels();
  renderVersion();
}

async function refreshStatus() {
  try {
    const s = await api.runtime.sendMessage({ type: "popup_status" });
    view.connected = Boolean(s && s.connected);
    if (!view.connected) view.connectedSince = 0;
    else if (!view.connectedSince) view.connectedSince = Date.now();
    $("unblock").hidden = !(s && s.blocked && s.blocked.length);
  } catch (e) {
    console.warn("Locaryn : état de l'extension illisible", e);
    view.connected = false;
  }
  renderState();
  renderModels();
}

api.storage.onChanged.addListener((changes) => {
  if (PANEL_PREFIX + view.conversation in changes || DRAFT_KEY in changes || MODELS_KEY in changes || LABEL_KEY in changes) {
    loadAll().catch((e) => console.warn("Locaryn : conversation illisible", e));
  }
});

// ── Envoi ───────────────────────────────────────────────────────────────────

async function send(text) {
  if (view.sending) return;
  const clean = text.trim();
  if (!clean && !view.draft) return;
  view.sending = true;
  showError("");
  renderState();
  try {
    const r = await api.runtime.sendMessage({
      type: "panel_send",
      conversation: view.conversation,
      text: clean,
      attachment: view.draft,
    });
    if (r && r.error) throw new Error(r.error);
    $("input").value = "";
    autosize();
  } catch (e) {
    showError(String(e && e.message ? e.message : e));
  } finally {
    view.sending = false;
    renderState();
  }
}

function autosize() {
  const t = $("input");
  t.style.height = "auto";
  t.style.height = `${Math.min(t.scrollHeight, 160)}px`;
}

$("form").addEventListener("submit", (e) => {
  e.preventDefault();
  send($("input").value);
});

$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send($("input").value);
  }
});

$("input").addEventListener("input", () => {
  autosize();
  renderState();
});

document.querySelectorAll(".idea").forEach((b) => {
  b.addEventListener("click", () => send(b.textContent || ""));
});

$("att-remove").addEventListener("click", async () => {
  await store.remove(DRAFT_KEY);
  $("input").focus();
});

$("clear").addEventListener("click", async () => {
  const r = await api.runtime.sendMessage({ type: "panel_clear", conversation: view.conversation });
  if (r && r.error) showError(r.error);
});

// ── Réglages ────────────────────────────────────────────────────────────────

$("settings-toggle").addEventListener("click", async () => {
  const s = $("settings");
  s.hidden = !s.hidden;
  $("settings-toggle").setAttribute("aria-expanded", String(!s.hidden));
  if (!s.hidden) {
    const c = await api.storage.local.get(["token", "port"]);
    $("token").value = c.token || "";
    $("port").value = c.port || 17421;
  }
});

$("save").addEventListener("click", async () => {
  await api.storage.local.set({
    token: $("token").value.trim(),
    port: Number($("port").value) || 17421,
  });
  setTimeout(refreshStatus, 800);
});

$("unblock").addEventListener("click", async () => {
  await api.runtime.sendMessage({ type: "unblock_all" });
  refreshStatus();
});

$("model").addEventListener("change", async (e) => {
  const tag = e.target.value;
  view.switching = true;
  renderModels();
  showError("");
  try {
    const r = await api.runtime.sendMessage({ type: "panel_model", model: tag });
    if (r && r.error) showError(r.error);
  } catch (err) {
    showError(String(err && err.message ? err.message : err));
  } finally {
    view.switching = false;
    renderModels();
  }
});

renderVersion();

// Le service worker sait ainsi qu'une barre est ouverte : il attend qu'elle
// se ferme pour se recharger (un rechargement la laissait vide).
function announcePanel() {
  const port = api.runtime.connect({ name: PANEL_PORT });
  port.onDisconnect.addListener(() => {
    // Service worker endormi ou rechargé : se présenter de nouveau.
    setTimeout(announcePanel, 1000);
  });
}
announcePanel();

api.tabs.onActivated.addListener((info) => {
  if (info.windowId === view.windowId) refollow();
});
api.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (tab.windowId !== view.windowId || !tab.active) return;
  if ("groupId" in change || "title" in change) refollow();
});
if (api.tabGroups && api.tabGroups.onUpdated) {
  api.tabGroups.onUpdated.addListener((g) => {
    if (view.conversation === `g${g.id}`) refollow();
  });
}
refollow();
refreshStatus();
// L'état de la liaison et les consignes restées sans accusé changent seuls.
setInterval(() => {
  refreshStatus();
  renderThread();
}, 3000);
$("input").focus();
