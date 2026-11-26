"use strict";

const POLL_MS = 2000;
const STATUS = {
  ok:       { label: "In Ordnung", order: 3 },
  warning:  { label: "Warnung",    order: 1 },
  critical: { label: "Kritisch",   order: 0 },
  offline:  { label: "Offline",    order: 2 },
};
const PLURAL = { Workstation: "Workstations", Laptop: "Laptops", Server: "Server", "Thin Client": "Thin Clients", Drucker: "Drucker", Netzwerk: "Netzwerkgeräte", Alle: "Alle Assets" };
const SUBTITLE = {
  Workstation: "Live-Zustand aller Arbeitsplatzrechner. Der eigene Rechner wird mit echten Messwerten angezeigt, alle anderen Geräte sind Beispieldaten.",
  Alle: "Alle erfassten Geräte über alle Standorte. Der eigene Rechner liefert echte Messwerte, alle anderen sind Beispieldaten.",
};

const state = {
  assets: [], types: [], type: "Workstation", status: "", q: "",
  sort: { key: "status", dir: "asc" }, selected: null, connected: false,
  locations: [],                // Standort-Verzeichnis vom Server: [{name, depts, protected}]
  loc: null,                    // null = alle Standorte, "s:Hamburg" oder "d:Hamburg|Disposition"
  treeOpen: new Set(["all"]),   // aufgeklappte Ordner im Standort-Baum
};

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const slug = t => t.toLowerCase().replace(/\s+/g, "-");
const fmtPct = v => `${Math.round(v)} %`;
const nf = new Intl.NumberFormat("de-DE");

function fmtUptime(a) {
  if (a.status === "offline") {
    const d = new Date(a.last_seen * 1000);
    return "zuletzt " + d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" }) + " " + d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  }
  const s = a.uptime_s, d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return d ? `${d} T ${h} Std` : h ? `${h} Std ${m} Min` : `${m} Min`;
}
const level = (v, kind) => (kind === "disk" ? (v >= 97 ? "crit" : v >= 90 ? "warn" : "") : (v >= 90 ? "warn" : ""));
const fmtGB = gb => gb >= 1024 ? `${nf.format(+(gb / 1024).toFixed(1))} TB` : `${nf.format(gb)} GB`;

/* ---------------- Daten ---------------- */
async function load() {
  try {
    const r = await fetch("/api/assets", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    const data = await r.json();
    state.assets = data.assets;
    state.types = data.types;
    state.locations = data.locations || [];
    $("server-time").textContent = new Date(data.server_time * 1000).toLocaleTimeString("de-DE");
    setLive(true);
    render();
    if (state.selected && !ui.modalOpen) loadDetail();
  } catch (e) {
    setLive(false);
  }
}
function setLive(ok) {
  const el = $("live");
  el.className = "hdr-live " + (ok ? "on" : "err");
  el.querySelector("span").textContent = ok ? "Live · alle 2 s" : "Server nicht erreichbar";
}

/* ---------------- Filter & Sortierung ---------------- */
const ofType = () => state.type === "Alle" ? state.assets : state.assets.filter(a => a.type === state.type);

/* Standort und Abteilung aus "Hamburg · Disposition" */
const NO_SITE = "Ohne Standort";
function locOf(a) {
  const parts = String(a.location || "").split(" · ").map(x => x.trim()).filter(x => x && x !== "—");
  return { site: parts[0] || NO_SITE, dept: parts.length > 1 ? parts.slice(1).join(" · ") : null };
}
const siteKey = site => `s:${site}`;
const deptKey = (site, dept) => `d:${site}|${dept}`;
function inLoc(a, key = state.loc) {
  if (!key) return true;
  const { site, dept } = locOf(a);
  return key === siteKey(site) || (dept != null && key === deptKey(site, dept));
}
function locParts(key) {
  if (!key) return null;
  if (key.startsWith("s:")) return { site: key.slice(2), dept: null };
  const [site, ...rest] = key.slice(2).split("|");
  return { site, dept: rest.join("|") };
}
const scoped = () => ofType().filter(a => inLoc(a));
function visible() {
  const q = state.q.trim().toLowerCase();
  let list = scoped().filter(a => {
    if (state.status === "issues" ? !["warning", "critical"].includes(a.status) : state.status && a.status !== state.status) return false;
    if (!q) return true;
    return [a.name, a.owner, a.location, a.ip, a.os].some(v => String(v).toLowerCase().includes(q));
  });
  const { key, dir } = state.sort, f = dir === "asc" ? 1 : -1;
  list.sort((a, b) => {
    let x = a[key], y = b[key];
    if (key === "status") { x = STATUS[x].order; y = STATUS[y].order; }
    if (typeof x === "string") return x.localeCompare(y, "de") * f || a.name.localeCompare(b.name);
    return ((x > y) - (x < y)) * f || a.name.localeCompare(b.name);
  });
  return list;
}

/* ---------------- Rendering ---------------- */
function render() {
  if (ui.modalOpen) return;   // Hintergrund steht still, solange der Dialog offen ist
  renderNav(); renderTree(); renderHead(); renderTiles(); renderNotifications(); renderTable(); renderPanel();
}

function renderNav() {
  const types = ["Alle", ...state.types];
  $("type-nav").innerHTML = types.map(t => {
    const list = (t === "Alle" ? state.assets : state.assets.filter(a => a.type === t)).filter(a => inLoc(a));
    const crit = list.some(a => a.status === "critical"), warn = list.some(a => a.status === "warning");
    const dot = crit ? '<span class="dot" title="Kritische Geräte"></span>' : warn ? '<span class="dot warn" title="Geräte mit Warnung"></span>' : "";
    return `<li><button type="button" data-type="${esc(t)}" aria-current="${t === state.type}">${esc(PLURAL[t] || t)}${dot}<span class="cnt">${list.length}</span></button></li>`;
  }).join("");
}

function renderHead() {
  const lp = locParts(state.loc);
  const where = lp ? (lp.dept ? `${lp.site} · ${lp.dept}` : lp.site) : "";
  const typeName = PLURAL[state.type] || state.type;
  $("page-title").textContent = where ? `${typeName} · ${where}` : typeName;
  $("page-sub").textContent = where
    ? `Geräte am Standort ${where}. Der eigene Rechner liefert echte Messwerte, alle anderen sind Beispieldaten.`
    : SUBTITLE[state.type] || `Live-Zustand aller Geräte vom Typ ${state.type}. Messwerte sind simulierte Beispieldaten.`;
  document.title = `${where ? `${typeName} · ${where}` : typeName} · Asset Monitor`;
  // Pfad: Assets / Typ / Standort / Abteilung – alles außer dem letzten Teil ist klickbar
  const crumbs = [{ label: "Assets", attr: `data-type="Alle" data-loc=""` }, { label: state.type === "Alle" ? "Alle" : state.type, attr: `data-loc=""` }];
  if (lp) crumbs.push({ label: lp.site, attr: `data-loc="${esc(siteKey(lp.site))}"` });
  if (lp?.dept) crumbs.push({ label: lp.dept, attr: "" });
  $("crumbs").innerHTML = crumbs.map((c, i) => i < crumbs.length - 1
    ? `<a href="#" ${c.attr}>${esc(c.label)}</a><span aria-hidden="true">/</span>`
    : `<span aria-current="page">${esc(c.label)}</span>`).join("");
}

/* ---------------- Standort-Baum (Carbon Tree view) ---------------- */
const worst = list => list.some(a => a.status === "critical") ? "critical" : list.some(a => a.status === "warning") ? "warning" : "";
const ICON_FOLDER = (cls, isLocked) => isLocked
  ? `<svg slot="icon" class="tree-ic ${cls}" viewBox="0 0 16 16" role="img" aria-label="gesperrt"><path d="M1.5 3h4.2l1.6 1.7h7.2v3.3M7 13.5H1.5V3"/><g class="lock-badge"><path class="shackle" d="M10 9V7.6a2 2 0 0 1 4 0V9"/><rect x="8.5" y="9" width="7" height="5.5" rx=".6"/></g></svg>`
  : `<svg slot="icon" class="tree-ic ${cls}" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3h4.2l1.6 1.7h7.2v8.8h-13z"/></svg>`;
/* Sperrstatus aus dem Verzeichnis */
const siteInfo = site => state.locations.find(l => l.name === site);
const isSiteLocked = site => !!siteInfo(site)?.locked;
const isDeptLocked = (site, dept) => !!siteInfo(site)?.locked_depts?.includes(dept);
// Sperren gelten nur für den Ordner selbst – eine Abteilung erbt die Sperre ihres Standorts nicht
const isLockedFolder = (site, dept) => dept == null ? isSiteLocked(site) : isDeptLocked(site, dept);
const ICON_DOT = a => `<svg slot="icon" class="tree-dot ${a.status}" viewBox="0 0 16 16" role="img" aria-label="${STATUS[a.status].label}"><circle cx="8" cy="8" r="4"/></svg>`;
let treeSig = "";

function treeData() {
  const sites = new Map();
  for (const l of state.locations) {
    sites.set(l.name, { assets: [], depts: new Map(l.depts.map(d => [d, []])), protected: l.protected });
  }
  for (const a of ofType()) {
    const { site, dept } = locOf(a);
    if (!sites.has(site)) sites.set(site, { assets: [], depts: new Map(), protected: site === NO_SITE });
    const s = sites.get(site);
    if (dept == null) s.assets.push(a);
    else { if (!s.depts.has(dept)) s.depts.set(dept, []); s.depts.get(dept).push(a); }
  }
  const byName = (x, y) => x.localeCompare(y, "de");
  return [...sites.entries()].sort(([x], [y]) => (x === NO_SITE) - (y === NO_SITE) || byName(x, y));
}

function renderTree() {
  const tree = $("loc-tree"), data = treeData(), all = ofType();
  // Ausgewählten Ordner verwerfen, wenn es ihn nicht mehr gibt
  if (state.loc && !folderExists(state.loc, data)) state.loc = null;
  const sig = state.type + "\n" + JSON.stringify(state.locations) + "\n" + all.map(a => `${a.id}|${a.name}|${a.location}`).sort().join("\n");
  syncMenu(data);
  if (sig === treeSig) return updateTreeStatus(data, all);
  treeSig = sig;
  const open = k => state.treeOpen.has(k) ? " is-expanded" : "";
  const sel = k => (state.loc || "all") === k ? " selected" : "";
  const leaf = (a, d) => `<cds-tree-node data-key="a:${esc(a.id)}" label="${esc(a.name)}" style="--d:${d};--leaf:16px">${ICON_DOT(a)}</cds-tree-node>`;
  const byName = (x, y) => x.name.localeCompare(y.name, "de");
  let html = `<cds-tree-node data-key="all" label="Alle Standorte (${all.length})" style="--d:0"${open("all")}${sel("all")}>${ICON_FOLDER(worst(all), false)}`;
  for (const [site, s] of data) {
    const siteList = [...s.assets, ...[...s.depts.values()].flat()];
    const sk = siteKey(site);
    const siteEmpty = !s.depts.size && !s.assets.length;   // ohne Kinder zeigt Carbon keinen Pfeil: Einzug ausgleichen
    html += `<cds-tree-node data-key="${esc(sk)}" label="${esc(site)} (${siteList.length})" style="--d:1${siteEmpty ? ";--leaf:16px" : ""}"${open(sk)}${sel(sk)}>${ICON_FOLDER(worst(siteList), isSiteLocked(site))}`;
    for (const [dept, list] of [...s.depts.entries()].sort(([x], [y]) => x.localeCompare(y, "de"))) {
      const dk = deptKey(site, dept);
      html += `<cds-tree-node data-key="${esc(dk)}" label="${esc(dept)} (${list.length})" style="--d:2${list.length ? "" : ";--leaf:16px"}"${open(dk)}${sel(dk)}>${ICON_FOLDER(worst(list), isLockedFolder(site, dept))}${list.sort(byName).map(a => leaf(a, 3)).join("")}</cds-tree-node>`;
    }
    html += s.assets.sort(byName).map(a => leaf(a, 2)).join("") + `</cds-tree-node>`;
  }
  tree.innerHTML = html + `</cds-tree-node>`;
  patchTree();
}

/* Carbon-Web-Component-Eigenheit: verschachtelte Knoten addieren je Ebene zusätzlichen Einzug und
   eine negative Marge im Shadow DOM. Ergebnis: abgeschnittene Namen und zu kurze Markierung.
   Eigenes Stylesheet im Shadow DOM jedes Knotens: volle Breite, 16 px Einzug pro Ebene. */
/* Tooltip am ⋮-Knopf darf keine Klicks auf den Baum darunter abfangen.
   Die Sprechblase ist eine eigene Komponente (cds-tooltip-content) im Shadow DOM des Menüs. */
const CLICK_THROUGH = new CSSStyleSheet();
CLICK_THROUGH.replaceSync(":host, * { pointer-events: none !important; }");
const addSheet = (root, sheet) => { if (root && !root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]; };
Promise.all(["cds-overflow-menu", "cds-tooltip-content"].map(t => customElements.whenDefined(t))).then(async () => {
  const m = $("loc-menu");
  await m.updateComplete;
  for (const tc of m.shadowRoot?.querySelectorAll("cds-tooltip-content") || []) {
    await tc.updateComplete;
    addSheet(tc.shadowRoot, CLICK_THROUGH);
  }
});

const TREE_SHEET = new CSSStyleSheet();
TREE_SHEET.replaceSync(".cds--tree-node__label { margin-inline-start: 0 !important; padding-inline-start: calc(16px + var(--d, 0) * 16px + var(--leaf, 0px)) !important; }");
async function patchTree() {
  await customElements.whenDefined("cds-tree-node");
  for (const n of $("loc-tree").querySelectorAll("cds-tree-node")) {
    await n.updateComplete;
    const root = n.shadowRoot;
    if (root && !root.adoptedStyleSheets.includes(TREE_SHEET)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, TREE_SHEET];
  }
}

/* Nur Statusfarben anpassen, ohne den Baum neu aufzubauen (behält Fokus und Aufklappzustand) */
function updateTreeStatus(data, all) {
  const tree = $("loc-tree");
  const setIcon = (key, cls) => { const ic = tree.querySelector(`cds-tree-node[data-key="${CSS.escape(key)}"] > svg[slot="icon"]`); if (ic) ic.setAttribute("class", cls); };
  setIcon("all", `tree-ic ${worst(all)}`);
  for (const [site, s] of data) {
    setIcon(siteKey(site), `tree-ic ${worst([...s.assets, ...[...s.depts.values()].flat()])}`);
    for (const [dept, list] of s.depts) setIcon(deptKey(site, dept), `tree-ic ${worst(list)}`);
  }
  for (const a of all) {
    const ic = tree.querySelector(`cds-tree-node[data-key="${CSS.escape("a:" + a.id)}"] > svg[slot="icon"]`);
    if (ic && !ic.classList.contains(a.status)) { ic.setAttribute("class", `tree-dot ${a.status}`); ic.setAttribute("aria-label", STATUS[a.status].label); }
  }
}

/* Markierung im Baum auf den aktiven Standortfilter setzen */
function syncTreeSelection() {
  const want = state.loc || "all";
  $("loc-tree").querySelectorAll("cds-tree-node").forEach(n => {
    const on = n.dataset.key === want;
    if (n.selected !== on) n.selected = on;
  });
}

function setLoc(key) {
  state.loc = key || null;
  // Vorfahren aufklappen, damit die Auswahl sichtbar ist
  const lp = locParts(state.loc);
  if (lp) { state.treeOpen.add("all"); state.treeOpen.add(siteKey(lp.site)); }
  $("side-nav").classList.remove("open"); $("menu-btn").setAttribute("aria-expanded", "false");
  render();
  syncTreeSelection();
}

function folderExists(key, data = treeData()) {
  const lp = locParts(key);
  if (!lp) return true;
  const site = data.find(([n]) => n === lp.site);
  return !!site && (lp.dept == null || site[1].depts.has(lp.dept));
}

/* ---------------- Ordner verwalten (⋮-Menü) ---------------- */
function syncMenu(data = treeData()) {
  const lp = locParts(state.loc);
  const site = lp && data.find(([n]) => n === lp.site);
  const isVirtual = !lp || lp.site === NO_SITE;
  const isProtected = !!site && !lp.dept && site[1].protected;
  const name = lp ? (lp.dept || lp.site) : "";
  const item = id => $(id);
  item("m-new-dept").hidden = isVirtual;
  item("m-new-dept").textContent = "Neue Abteilung";
  item("m-rename").hidden = isVirtual;
  item("m-rename").textContent = "Umbenennen";
  item("m-move").hidden = isVirtual;
  item("m-move").textContent = "Verschieben";
  item("m-delete").hidden = isVirtual;
  item("m-delete").textContent = "Löschen";
  // Sperre gilt nur für den markierten Ordner selbst (Lokal ist immer gesperrt, seine Abteilungen nicht)
  const lockedNow = !!lp && isLockedFolder(lp.site, lp.dept);
  item("m-rename").disabled = lockedNow;
  item("m-move").disabled = lockedNow;
  item("m-delete").disabled = lockedNow;     // gesperrte Abteilungen darin erklärt der Löschen-Dialog
  item("m-lock").hidden = isVirtual;
  item("m-lock").disabled = isProtected;
  // Kurze Verben wie bei Carbon üblich; der markierte Ordner zeigt, worauf sie wirken
  item("m-lock").textContent = isProtected ? "Immer gesperrt" : lockedNow ? "Entsperren" : "Sperren";
  // Standort mit Abteilungen: alles auf einmal sperren oder entsperren
  const info = !isVirtual && !lp.dept ? siteInfo(lp.site) : null;
  const depts = info?.depts || [];
  const lockedDepts = info?.locked_depts?.length || 0;
  const allLocked = !!info && (info.locked || isProtected) && lockedDepts === depts.length;
  const anyLocked = !!info && ((info.locked && !isProtected) || lockedDepts > 0);
  item("m-lock-all").hidden = !depts.length || allLocked;
  item("m-unlock-all").hidden = !depts.length || !anyLocked;
  $("loc-menu").setAttribute("aria-label", lp ? `Ordner verwalten: ${name}` : "Ordner verwalten");
}
const assetsIn = (site, dept) => state.assets.filter(a => { const l = locOf(a); return l.site === site && (dept == null || l.dept === dept); });

/* Dropdown-Optionen setzen und danach den Wert – erst, wenn die neuen Einträge fertig sind */
async function setOptions(dd, options, value) {
  dd.innerHTML = options.map(o => `<cds-dropdown-item value="${esc(o.value)}">${esc(o.label)}</cds-dropdown-item>`).join("");
  await customElements.whenDefined("cds-dropdown-item");
  await Promise.all([...dd.querySelectorAll("cds-dropdown-item")].map(i => i.updateComplete));
  await dd.updateComplete;
  dd.value = "";            // erst leeren: sonst aktualisiert Carbon die Anzeige nicht, wenn der Wert gleich bleibt
  await dd.updateComplete;
  dd.value = value;
  await dd.updateComplete;
}

const fm = { mode: null, site: null, dept: null, returnTo: null };
function fmSetError(msg) {
  $("fm-name-err").textContent = msg || "";
  if (msg) $("fm-name").setAttribute("aria-invalid", "true"); else $("fm-name").removeAttribute("aria-invalid");
}
async function openFolderDialog(mode, asset = null) {
  const lp = asset ? locOf(asset) : locParts(state.loc);
  Object.assign(fm, { mode, asset, site: lp?.site ?? null, dept: lp?.dept ?? null, returnTo: asset ? $("p-move") : null });
  const name = asset ? asset.name : (fm.dept || fm.site);
  const usesName = mode === "new-site" || mode === "new-dept" || mode === "rename";
  $("fm-submit").disabled = false;
  $("fm-target-label").textContent = "Geräte verschieben nach";
  fmSetError(""); $("fm-error").textContent = "";
  $("fm-name").value = mode === "rename" ? name : "";
  $("fm-name-field").hidden = !usesName;
  $("fm-target-field").hidden = true;
  $("fm-text").textContent = "";
  $("fm-submit").className = "btn " + (mode === "delete" ? "btn-danger" : "btn-primary");
  const titles = {
    "new-site": ["Standorte", "Neuer Standort", "Anlegen"],
    "new-dept": [fm.site, "Neue Abteilung", "Anlegen"],
    "rename": [fm.dept ? fm.site : "Standorte", `${name} umbenennen`, "Umbenennen"],
    "delete": [fm.dept ? fm.site : "Standorte", `${name} löschen`, "Löschen"],
    "move": [fm.dept ? fm.site : "Standorte", `${name} verschieben`, "Verschieben"],
    "move-asset": [asset?.type || "Gerät", `${name} verschieben`, "Verschieben"],
  }[mode];
  [$("fm-eyebrow").textContent, $("fm-title").textContent, $("fm-submit").textContent] = titles;
  if (mode === "rename") $("fm-text").textContent = `Alle Geräte in ${name} ziehen mit um.`;
  const lockedInside = mode === "delete" && !fm.dept ? (siteInfo(fm.site)?.locked_depts || []) : [];
  if (lockedInside.length) {
    $("fm-text").textContent = `In ${fm.site} ${lockedInside.length === 1 ? "ist die Abteilung" : "sind die Abteilungen"} ${lockedInside.join(", ")} gesperrt. Entsperre ${lockedInside.length === 1 ? "sie" : "sie"} zuerst oder nutze „Alles entsperren“.`;
    $("fm-submit").disabled = true;
  } else if (mode === "delete") {
    const inside = assetsIn(fm.site, fm.dept);
    const subs = !fm.dept ? (state.locations.find(l => l.name === fm.site)?.depts.length || 0) : 0;
    if (!inside.length) {
      $("fm-text").textContent = `${name} ist leer${subs ? ` (${subs} leere Abteilung${subs > 1 ? "en" : ""} werden mitgelöscht)` : ""}. Der Ordner wird endgültig entfernt.`;
    } else {
      $("fm-text").textContent = `${name} enthält ${inside.length} ${inside.length === 1 ? "Gerät" : "Geräte"}${subs ? " und alle Abteilungen darin" : ""}. Wohin sollen die Geräte verschoben werden?`;
      const targets = [{ value: "__none", label: "Ohne Standort" }];
      for (const l of state.locations) {
        if (l.name === fm.site && !fm.dept) continue;
        if (!(l.name === fm.site && fm.dept == null)) targets.push({ value: l.name, label: l.name });
        for (const d of l.depts) if (!(l.name === fm.site && d === fm.dept)) targets.push({ value: `${l.name} · ${d}`, label: `${l.name} · ${d}` });
      }
      $("fm-target-field").hidden = false;
      await setOptions($("target-dd"), targets, "__none");
    }
  }
  if (mode === "move") {
    const inside = assetsIn(fm.site, fm.dept).length;
    const what = `${inside} ${inside === 1 ? "Gerät" : "Geräte"}`;
    const others = state.locations.filter(l => l.name !== fm.site);
    const subs = state.locations.find(l => l.name === fm.site)?.depts.length || 0;
    if (!fm.dept && subs) {
      $("fm-text").textContent = `${fm.site} hat ${subs} ${subs === 1 ? "Abteilung" : "Abteilungen"}. Es gibt nur zwei Ebenen, deshalb kann ein Standort mit Abteilungen nicht in einen anderen Standort verschoben werden. Verschiebe zuerst die Abteilungen.`;
      $("fm-submit").disabled = true;
    } else {
      $("fm-text").textContent = fm.dept
        ? `${fm.dept} wird mit ${what} verschoben. Gibt es am Ziel schon eine Abteilung mit diesem Namen, werden beide zusammengeführt.`
        : `${fm.site} wird mit ${what} zu einer Abteilung im Ziel-Standort. Gibt es dort schon eine gleichnamige Abteilung, werden beide zusammengeführt.`;
      const targets = [
        ...(fm.dept ? [{ value: "__own", label: "Als eigener Standort" }] : []),
        ...others.map(l => ({ value: l.name, label: fm.dept ? `Nach ${l.name}` : `In ${l.name}` })),
      ];
      $("fm-target-label").textContent = "Ziel";
      $("fm-target-field").hidden = false;
      await setOptions($("target-dd"), targets, targets[0]?.value || "__none");
      if (!targets.length) $("fm-submit").disabled = true;
    }
  }
  if (mode === "move-asset") {
    $("fm-text").textContent = `Aktueller Ort: ${fm.site === NO_SITE ? "Ohne Standort" : fm.dept ? `${fm.site} · ${fm.dept}` : fm.site}`;
    const targets = [{ value: "__none", label: "Ohne Standort" }];
    for (const l of state.locations) {
      targets.push({ value: l.name, label: l.name });
      for (const d of l.depts) targets.push({ value: `${l.name} · ${d}`, label: `${l.name} · ${d}` });
    }
    const cur = fm.site === NO_SITE ? "__none" : fm.dept ? `${fm.site} · ${fm.dept}` : fm.site;
    $("fm-target-label").textContent = "Neuer Ort";
    $("fm-target-field").hidden = false;
    await setOptions($("target-dd"), targets, cur);
  }
  ui.modalOpen = true;
  show($("folder-modal"));
  lockScroll();
  (usesName ? $("fm-name") : $("fm-target-field").hidden ? $("fm-submit") : $("target-dd")).focus();
  if (mode === "rename") $("fm-name").select();
}
function closeFolderDialog() {
  $("target-dd").open = false;
  ui.modalOpen = false;
  render();
  (fm.returnTo || $("loc-tree").querySelector("cds-tree-node[selected]"))?.focus?.();
  hide($("folder-modal")).then(lockScroll);
}

$("m-new-site").addEventListener("click", () => openFolderDialog("new-site"));
$("m-new-dept").addEventListener("click", () => openFolderDialog("new-dept"));
$("m-rename").addEventListener("click", e => { if (!e.currentTarget.disabled) openFolderDialog("rename"); });
$("m-delete").addEventListener("click", e => { if (!e.currentTarget.disabled) openFolderDialog("delete"); });
$("m-move").addEventListener("click", e => { if (!e.currentTarget.disabled) openFolderDialog("move"); });
async function setLock(want, all) {
  const lp = locParts(state.loc);
  if (!lp) return;
  const name = lp.dept || lp.site;
  try {
    const r = await fetch("/api/locations/lock", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ site: lp.site, dept: lp.dept, locked: want, all }) });
    const res = await r.json().catch(() => ({}));
    if (!r.ok) return toast(res.error || "Das hat nicht geklappt.", true);
    state.locations = res.locations;
    render();
    syncTreeSelection();
    if (all) toast(want ? `${name} und alle Abteilungen gesperrt` : `${name} und alle Abteilungen entsperrt`);
    else toast(want ? (lp.dept || !siteInfo(lp.site)?.depts.length ? `${name} gesperrt` : `${name} gesperrt, Abteilungen darin bleiben frei`) : `${name} entsperrt`);
  } catch (err) { toast("Server nicht erreichbar. Läuft server.py noch?", true); }
}
$("m-lock").addEventListener("click", e => {
  if (e.currentTarget.disabled) return;
  const lp = locParts(state.loc);
  if (lp) setLock(!isLockedFolder(lp.site, lp.dept), false);
});
$("m-lock-all").addEventListener("click", () => setLock(true, true));
$("m-unlock-all").addEventListener("click", () => setLock(false, true));
$("p-move").addEventListener("click", () => {
  const a = state.assets.find(x => x.id === state.selected);
  if (a && !a.real) openFolderDialog("move-asset", a);
});
$("folder-modal").addEventListener("click", e => { if (e.target === $("folder-modal") || e.target.closest("[data-fclose]")) closeFolderDialog(); });
$("fm-name").addEventListener("input", () => fmSetError(""));

let fmBusy = false;
$("folder-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (fmBusy) return;
  const name = $("fm-name").value.trim().replace(/\s+/g, " ");
  if (["new-site", "new-dept", "rename"].includes(fm.mode)) {
    if (!name) return fmSetError("Bitte einen Namen angeben."), $("fm-name").focus();
    if (/[·|]/.test(name)) return fmSetError("Die Zeichen · und | sind im Namen nicht erlaubt."), $("fm-name").focus();
  }
  let method, body, url = "/api/locations";
  const target = $("target-dd").value;
  if (fm.mode === "move") { method = "POST"; url = "/api/locations/move"; body = { site: fm.site, dept: fm.dept, to_site: target === "__own" ? null : target }; }
  else if (fm.mode === "move-asset") {
    const a = fm.asset, [site, ...rest] = target === "__none" ? [""] : target.split(" · ");
    const v = x => (x == null || x === "—" ? "" : String(x));
    method = "PUT"; url = `/api/assets/${encodeURIComponent(a.id)}`;
    body = { name: a.name, type: a.type, owner: v(a.owner), os: v(a.os), ip: v(a.ip), cpu_model: v(a.cpu_model), serial: v(a.serial),
             ram_gb: String(a.ram_gb), disk_gb: String(a.disk_gb), site, dept: rest.join(" · ") };
  }
  else if (fm.mode === "new-site") { method = "POST"; body = { site: name }; }
  else if (fm.mode === "new-dept") { method = "POST"; body = { site: fm.site, dept: name }; }
  else if (fm.mode === "rename") { method = "PATCH"; body = { site: fm.site, dept: fm.dept, name }; }
  else {
    method = "DELETE"; body = { site: fm.site, dept: fm.dept };
    if (!$("fm-target-field").hidden) body.move_to = $("target-dd").value === "__none" ? "—" : $("target-dd").value;
  }
  fmBusy = true; $("fm-submit").disabled = true;
  try {
    const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const res = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (res.fields?.name) { fmSetError(res.fields.name); $("fm-name").focus(); }
      else $("fm-error").textContent = res.error || "Das hat nicht geklappt. Bitte erneut versuchen.";
      return;
    }
    if (res.locations) state.locations = res.locations;
    const old = fm.dept || fm.site;
    let msg;
    if (fm.mode === "move") {
      state.loc = res.dept ? deptKey(res.site, res.dept) : siteKey(res.site);
      state.treeOpen.add(siteKey(res.site));
      msg = `${old} verschoben nach ${res.dept ? `${res.site} · ${res.dept}` : `${res.site} (eigener Standort)`}${res.merged ? ", zusammengeführt" : ""}`;
    }
    else if (fm.mode === "move-asset") {
      const l = locOf(res);
      if (l.site !== NO_SITE) state.treeOpen.add(siteKey(l.site));
      msg = `${res.name} verschoben nach ${res.location === "—" ? "Ohne Standort" : res.location}`;
    }
    else if (fm.mode === "new-site") { state.loc = siteKey(name); msg = `Standort ${name} angelegt`; }
    else if (fm.mode === "new-dept") { state.loc = deptKey(fm.site, name); state.treeOpen.add(siteKey(fm.site)); msg = `Abteilung ${name} angelegt`; }
    else if (fm.mode === "rename") {
      if (fm.dept) state.loc = deptKey(fm.site, name);
      else { state.loc = siteKey(name); if (state.treeOpen.delete(siteKey(old))) state.treeOpen.add(siteKey(name)); }
      msg = `${old} heißt jetzt ${name}`;
    } else { state.loc = fm.dept ? siteKey(fm.site) : null; msg = `${old} gelöscht${res.moved ? `, ${res.moved} ${res.moved === 1 ? "Gerät" : "Geräte"} verschoben` : ""}`; }
    state.treeOpen.add("all");
    closeFolderDialog();
    toast(msg);
    await load();
    syncTreeSelection();
    // Fokus auf den betroffenen Ordner im Baum, nicht zurück auf ⋮ (dessen Tooltip sonst offen bliebe)
    if (!fm.asset) $("loc-tree").querySelector(`cds-tree-node[data-key="${CSS.escape(state.loc || "all")}"]`)?.focus();
  } catch (err) {
    $("fm-error").textContent = "Server nicht erreichbar. Läuft server.py noch?";
  } finally {
    fmBusy = false; $("fm-submit").disabled = false;
  }
});

$("loc-tree").addEventListener("cds-tree-node-selected", e => {
  const key = e.target?.dataset?.key;
  if (!key) return;
  if (key.startsWith("a:")) {
    // Gerät: Details öffnen, Filter-Markierung bleibt auf dem Ordner
    openPanel(key.slice(2));
    setTimeout(syncTreeSelection, 0);
    return;
  }
  const loc = key === "all" ? null : key;
  if (loc !== state.loc) setLoc(loc);
});
$("loc-tree").addEventListener("cds-tree-node-toggled", e => {
  const key = e.target?.dataset?.key;
  if (!key) return;
  if (e.detail.expanded) state.treeOpen.add(key); else state.treeOpen.delete(key);
});

function renderTiles() {
  const list = scoped();
  const n = s => list.filter(a => s.includes(a.status)).length;
  const online = list.length - n(["offline"]);
  const tiles = [
    { f: "", lbl: "Gesamt", val: list.length, sub: `${online} online`, col: "var(--cds-interactive)" },
    { f: "ok", lbl: "In Ordnung", val: n(["ok"]), sub: list.length ? `${Math.round(n(["ok"]) / list.length * 100)} % der Geräte` : "—", col: "var(--cds-support-success)" },
    { f: "issues", lbl: "Mit Problemen", val: n(["warning", "critical"]), sub: `${n(["critical"])} kritisch · ${n(["warning"])} Warnung`, col: "var(--cds-support-warning)" },
    { f: "offline", lbl: "Offline", val: n(["offline"]), sub: "keine Verbindung", col: "var(--cds-icon-disabled)" },
  ];
  $("tiles").innerHTML = tiles.map(t =>
    `<button type="button" class="tile" data-filter="${t.f}" aria-pressed="${state.status === t.f}"><span class="lbl"><i style="background:${t.col}"></i>${t.lbl}</span><span class="val">${t.val}</span><span class="sub">${t.sub}</span></button>`).join("");
}

const ICON_ERR = '<svg class="ic" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="currentColor" stroke="none"/><path d="M7 7l6 6M13 7l-6 6" stroke="var(--cds-notification-background-error)" stroke-width="1.8"/></svg>';
const ICON_WARN = '<svg class="ic" viewBox="0 0 20 20"><path d="M10 2l8.5 15h-17z" fill="currentColor" stroke="none"/><path d="M10 8v4M10 14.5v.5" stroke="#161616" stroke-width="1.8"/></svg>';

function renderNotifications() {
  const list = scoped();
  const crit = list.filter(a => a.status === "critical");
  const warn = list.filter(a => a.status === "warning");
  let html = "";
  crit.forEach(a => {
    html += `<div class="notification error" role="alert">${ICON_ERR}<div class="msg"><b>${esc(a.name)}:</b>${esc(a.issues.join(", "))}. Daten sichern oder Speicher freigeben.</div><button class="ghost-link" type="button" data-open="${esc(a.id)}">Details</button></div>`;
  });
  if (warn.length) {
    html += `<div class="notification">${ICON_WARN}<div class="msg"><b>${warn.length} ${warn.length === 1 ? "Gerät meldet" : "Geräte melden"} eine Warnung:</b>${warn.map(a => esc(a.name)).join(", ")}</div><button class="ghost-link" type="button" data-filter="issues">Nur diese anzeigen</button></div>`;
  }
  $("notifications").innerHTML = html;
  $("notifications").hidden = !html;
}

function meter(v, kind, off) {
  if (off) return `<td class="num off">—</td>`;
  const lv = level(v, kind);
  return `<td class="num"><div class="cell-meter"><div class="meter"><i class="${lv}" style="width:${Math.min(100, v)}%"></i></div><span>${fmtPct(v)}</span></div></td>`;
}

function renderTable() {
  const list = visible(), total = scoped().length;
  document.querySelectorAll(".data-table th button").forEach(b => {
    if (b.dataset.sort === state.sort.key) b.dataset.dir = state.sort.dir; else delete b.dataset.dir;
  });
  $("tbl-desc").textContent = `${list.length} von ${total} ${state.type === "Alle" ? "Assets" : PLURAL[state.type] || state.type} · nach ${document.querySelector(`[data-sort="${state.sort.key}"]`).textContent} sortiert`;
  if (!list.length) {
    $("rows").innerHTML = `<tr><td colspan="9" class="empty">Keine Geräte passen zu diesen Filtern. Suche leeren oder Status auf „Alle Status“ stellen.</td></tr>`;
  } else {
    $("rows").innerHTML = list.map(a => {
      const off = a.status === "offline";
      return `<tr data-id="${esc(a.id)}" class="${a.id === state.selected ? "sel" : ""}" tabindex="0">
        <td class="name">${esc(a.name)}${a.real ? '<span class="tag blue you">Dieser Rechner</span>' : ""}</td>
        <td><span class="tag ${a.status}">${STATUS[a.status].label}</span></td>
        <td class="col-type">${esc(a.type)}</td>
        <td>${esc(a.owner)}</td>
        <td>${esc(a.location)}</td>
        ${meter(a.cpu, "cpu", off)}${meter(a.mem, "mem", off)}${meter(a.disk, "disk", off)}
        <td class="${off ? "off" : ""}">${fmtUptime(a)}</td></tr>`;
    }).join("");
  }
  $("table-foot").textContent = `Aktualisiert ${new Date().toLocaleTimeString("de-DE")}`;
}

/* ---------------- Verlaufsdiagramm (CPU / RAM) ---------------- */
const SVGNS = "http://www.w3.org/2000/svg";
const SERIES = [{ key: "cpu", label: "CPU" }, { key: "mem", label: "RAM" }];
const CW = 448, CH = 208, CL = 36, CR = 12, CT = 12, CB = 26, PW = CW - CL - CR, PH = CH - CT - CB;
const TICKS = { 60: [60, 45, 30, 15, 0], 300: [300, 240, 180, 120, 60, 0], 900: [900, 600, 300, 0] };
const chartState = { range: 300, hidden: new Set(), hoverT: null, keyboard: false };
const cy = v => CT + (100 - v) / 100 * PH;
const relLabel = (sec, range) => sec === 0 ? "jetzt" : range === 60 ? `−${sec} s` : `−${sec / 60} min`;
const clock = t => new Date(t * 1000).toLocaleTimeString("de-DE");

function el(tag, attrs = {}, text) {
  const n = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
}

/* Sichtbarer Ausschnitt: Zeitachse und die Indizes der Punkte darin */
function chartWindow() {
  const h = state.detail?.history;
  const now = h?.t.length ? h.t[h.t.length - 1] : Date.now() / 1000;
  const t0 = now - chartState.range;
  const idx = [];
  if (h) h.t.forEach((t, i) => { if (t >= t0) idx.push(i); });
  const x = t => CL + (t - t0) / chartState.range * PW;
  return { h, now, t0, idx, x };
}

function drawChart() {
  const svg = $("c-svg");
  const { h, now, t0, idx, x } = chartWindow();
  svg.replaceChildren();
  // Raster und y-Achse
  const grid = el("g", { class: "grid" });
  [0, 25, 50, 75, 100].forEach(v => {
    grid.append(el("line", { class: "gl", x1: CL, x2: CW - CR, y1: cy(v), y2: cy(v) }));
    grid.append(el("text", { x: CL - 8, y: cy(v) + 3.5, "text-anchor": "end" }, `${v}`));
  });
  TICKS[chartState.range].forEach((sec, i, arr) => {
    const anchor = i === 0 ? "start" : i === arr.length - 1 ? "end" : "middle";
    grid.append(el("text", { x: x(now - sec), y: CH - 8, "text-anchor": anchor }, relLabel(sec, chartState.range)));
  });
  // Warnschwelle 90 %
  grid.append(el("line", { class: "threshold", x1: CL, x2: CW - CR, y1: cy(90), y2: cy(90) }));
  grid.append(el("text", { class: "threshold-lbl", x: CW - CR, y: cy(90) - 4, "text-anchor": "end" }, "Warnschwelle 90 %"));
  svg.append(grid);

  if (!h || idx.length < 2) {
    svg.append(el("text", { class: "nodata", x: CL + PW / 2, y: CT + PH / 2, "text-anchor": "middle" },
      !state.detail ? "Lade Verlauf …" : state.detail.status === "offline" ? "Keine Messwerte, das Gerät ist offline" : "Noch zu wenige Messwerte"));
    renderStats(null); hideTip(); return;
  }
  // Datenreihen
  const visible = SERIES.filter(s => !chartState.hidden.has(s.key));
  const path = key => idx.map((i, n) => `${n ? "L" : "M"}${x(h.t[i]).toFixed(1)},${cy(h[key][i]).toFixed(1)}`).join("");
  if (visible.some(s => s.key === "cpu")) {
    const first = x(h.t[idx[0]]).toFixed(1), last = x(h.t[idx[idx.length - 1]]).toFixed(1);
    svg.append(el("path", { class: "area s-cpu", d: `${path("cpu")}L${last},${cy(0)}L${first},${cy(0)}Z` }));
  }
  visible.forEach(s => svg.append(el("path", { class: `line s-${s.key}`, d: path(s.key) })));
  // Fadenkreuz
  const cross = el("g", { class: "cross", id: "c-cross" });
  svg.append(cross);
  // Trefferfläche über den ganzen Plotbereich
  svg.append(el("rect", { class: "hit", x: CL, y: CT, width: PW, height: PH }));
  renderStats({ h, idx, t0 });
  if (chartState.hoverT != null && chartState.hoverT < t0) chartState.hoverT = null;
  drawCross();
}

function drawCross() {
  const cross = $("c-cross");
  if (!cross) return;
  cross.replaceChildren();
  const { h, idx, x } = chartWindow();
  const i = h ? h.t.indexOf(chartState.hoverT) : -1;
  if (i < 0 || !idx.includes(i)) { hideTip(); return; }
  const px = x(h.t[i]);
  cross.append(el("line", { x1: px, x2: px, y1: CT, y2: CT + PH }));
  SERIES.filter(s => !chartState.hidden.has(s.key)).forEach(s =>
    cross.append(el("circle", { class: `dot s-${s.key}`, cx: px, cy: cy(h[s.key][i]), r: 4 })));
  showTip(i, px);
}

function showTip(i, px) {
  const h = state.detail.history, tip = $("c-tip"), wrap = $("c-wrap");
  const ago = Math.round(h.t[h.t.length - 1] - h.t[i]);
  const head = document.createElement("div");
  head.className = "tip-time";
  head.textContent = `${clock(h.t[i])} · ${ago ? `vor ${ago >= 60 ? `${Math.floor(ago / 60)} min ${ago % 60} s` : `${ago} s`}` : "jetzt"}`;
  const rows = SERIES.filter(s => !chartState.hidden.has(s.key)).map(s => {
    const r = document.createElement("div"); r.className = "tip-row";
    const k = document.createElement("i"); k.className = `key s-${s.key}`;
    const v = document.createElement("b"); v.textContent = `${Math.round(h[s.key][i])} %`;
    const l = document.createElement("span"); l.textContent = s.label;
    r.append(k, v, l); return r;
  });
  tip.replaceChildren(head, ...rows);
  tip.hidden = false;
  const w = wrap.clientWidth, left = px / CW * w;
  tip.classList.toggle("flip", left > w * 0.6);
  tip.style.left = `${left}px`;
  if (chartState.keyboard) $("c-live").textContent = `${head.textContent}: ` +
    SERIES.filter(s => !chartState.hidden.has(s.key)).map(s => `${s.label} ${Math.round(h[s.key][i])} %`).join(", ");
}
function hideTip() { $("c-tip").hidden = true; }

function renderStats(data) {
  const box = $("c-stats");
  box.replaceChildren();
  if (!data) return;
  const { h, idx, t0 } = data;
  SERIES.filter(s => !chartState.hidden.has(s.key)).forEach(s => {
    const vals = idx.map(i => h[s.key][i]);
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length, max = Math.max(...vals);
    const d = document.createElement("div"); d.className = "stat";
    const k = document.createElement("i"); k.className = `key s-${s.key}`;
    const name = document.createElement("span"); name.className = "stat-name"; name.textContent = s.label;
    const v = document.createElement("span");
    v.innerHTML = `Ø <b>${Math.round(avg)} %</b> · max <b class="${max >= 90 ? "over" : ""}">${Math.round(max)} %</b>`;
    d.append(k, name, v); box.append(d);
  });
  const first = h.t[idx[0]];
  if (first - t0 > 2 * (state.detail.tick_s || 2)) {
    const n = document.createElement("div"); n.className = "stat-note";
    n.textContent = `Messwerte erst seit ${clock(first)}`;
    box.append(n);
  }
}

/* Interaktion: Zeiger, Tastatur, Zeitraum, Legende */
function pointToT(clientX) {
  const { h, idx, x } = chartWindow();
  if (!h || !idx.length) return null;
  const r = $("c-svg").getBoundingClientRect();
  const vx = (clientX - r.left) / r.width * CW;
  let best = idx[0], bd = Infinity;
  for (const i of idx) { const d = Math.abs(x(h.t[i]) - vx); if (d < bd) { bd = d; best = i; } }
  return h.t[best];
}
$("c-svg").addEventListener("pointermove", e => {
  if (!e.target.classList.contains("hit")) return;
  chartState.keyboard = false;
  const t = pointToT(e.clientX);
  if (t !== chartState.hoverT) { chartState.hoverT = t; drawCross(); }
});
$("c-svg").addEventListener("pointerleave", () => { if (!chartState.keyboard) { chartState.hoverT = null; drawCross(); } });
$("c-wrap").addEventListener("keydown", e => {
  const { h, idx } = chartWindow();
  if (!h || !idx.length) return;
  let pos = idx.indexOf(h.t.indexOf(chartState.hoverT));
  if (e.key === "ArrowLeft") pos = pos < 0 ? idx.length - 1 : Math.max(0, pos - 1);
  else if (e.key === "ArrowRight") pos = pos < 0 ? idx.length - 1 : Math.min(idx.length - 1, pos + 1);
  else if (e.key === "Home") pos = 0;
  else if (e.key === "End") pos = idx.length - 1;
  else if (e.key === "Escape" && chartState.hoverT != null) { e.stopPropagation(); chartState.hoverT = null; drawCross(); return; }
  else return;
  e.preventDefault();
  chartState.keyboard = true;
  chartState.hoverT = h.t[idx[pos]];
  drawCross();
});
$("c-wrap").addEventListener("blur", () => { if (chartState.keyboard) { chartState.keyboard = false; chartState.hoverT = null; drawCross(); } });
document.querySelectorAll(".switcher button").forEach(b => b.addEventListener("click", () => {
  chartState.range = +b.dataset.range;
  document.querySelectorAll(".switcher button").forEach(x => x.setAttribute("aria-pressed", x === b));
  try { localStorage.setItem("chartRange", b.dataset.range); } catch (e) {}
  drawChart();
}));
document.querySelectorAll(".c-legend button").forEach(b => b.addEventListener("click", () => {
  const k = b.dataset.series;
  if (!chartState.hidden.has(k) && chartState.hidden.size === SERIES.length - 1) return;  // eine Reihe bleibt immer sichtbar
  chartState.hidden.has(k) ? chartState.hidden.delete(k) : chartState.hidden.add(k);
  b.setAttribute("aria-pressed", !chartState.hidden.has(k));
  drawChart();
}));
try {
  const r = localStorage.getItem("chartRange");
  if (TICKS[r]) document.querySelector(`.switcher [data-range="${r}"]`).click();
} catch (e) {}

/* Auslastungsanzeigen an Ort und Stelle aktualisieren, damit die Balken weich gleiten */
function updateGauges(list) {
  const box = $("p-gauges");
  if (box.children.length !== list.length) {
    box.innerHTML = list.map(([k]) => `<div class="gauge"><span class="k">${k}</span><span class="v"></span><div class="meter"><i></i></div></div>`).join("");
  }
  list.forEach(([, v, kind, off], i) => {
    const g = box.children[i];
    g.querySelector(".v").textContent = off ? "—" : fmtPct(v);
    const bar = g.querySelector("i");
    bar.className = level(v, kind);
    bar.style.width = `${off ? 0 : Math.min(100, v)}%`;
  });
}

function renderPanel() {
  const a = state.assets.find(x => x.id === state.selected);
  if (!a) { if (state.selected) closePanel(); return; }
  const off = a.status === "offline";
  $("p-type").textContent = a.type + (a.real ? " · echte Messwerte" : " · Beispieldaten");
  $("p-name").textContent = a.name;
  $("p-status").innerHTML = `<span class="tag ${a.status}">${STATUS[a.status].label}</span>`;
  $("p-issues-sect").hidden = !a.issues.length;
  $("p-issues").className = `issues ${a.status === "critical" || off ? "crit" : ""}`;
  $("p-issues").innerHTML = a.issues.map(i => `<li>${esc(i)}</li>`).join("");
  updateGauges([["CPU", a.cpu, "cpu", off], ["Arbeitsspeicher", a.mem, "mem", off], ["Festplatte", a.disk, "disk", false]]);
  $("p-specs").innerHTML = `
      <dt>Benutzer</dt><dd>${esc(a.owner)}</dd>
      <dt>Standort</dt><dd>${esc(a.location)}</dd>
      <dt>Betriebssystem</dt><dd>${esc(a.os)}</dd>
      <dt>IP-Adresse</dt><dd class="mono">${esc(a.ip)}</dd>
      <dt>Prozessor</dt><dd>${esc(a.cpu_model)}</dd>
      <dt>Arbeitsspeicher</dt><dd>${fmtGB(a.ram_gb)}</dd>
      <dt>Speicher</dt><dd>${fmtGB(a.disk_gb)}</dd>
      <dt>Seriennummer</dt><dd class="mono">${esc(a.serial)}</dd>
      <dt>${off ? "Zuletzt gesehen" : "Laufzeit"}</dt><dd>${fmtUptime(a)}</dd>`;
  $("p-delete").hidden = !!a.real;
  $("p-edit").hidden = !!a.real;
  $("p-move").hidden = !!a.real;
  $("p-note").textContent = a.real ? "Wird automatisch erfasst und kann nicht bearbeitet werden." : "";
  if (state.detail?.id === a.id) drawChart();
}

async function loadDetail() {
  const id = state.selected;
  if (!id) return;
  try {
    const r = await fetch(`/api/assets/${encodeURIComponent(id)}`, { cache: "no-store" });
    if (!r.ok || state.selected !== id) return;
    state.detail = await r.json();
    drawChart();
  } catch (e) { /* nächster Abruf versucht es erneut */ }
}

/* ---------------- Ein-/Ausblenden mit Carbon-Motion ---------------- */
const ui = { modalOpen: false };
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function show(el) {
  el._seq = (el._seq || 0) + 1;          // laufendes Ausblenden abbrechen
  el.classList.remove("leaving");
  el.hidden = false;
}
function hide(el) {
  return new Promise(resolve => {
    if (el.hidden) return resolve(true);
    const seq = el._seq = (el._seq || 0) + 1;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.removeEventListener("animationend", onEnd);
      if (el._seq !== seq) return resolve(false);   // wurde zwischendurch wieder geöffnet
      el.classList.remove("leaving");
      el.hidden = true;
      resolve(true);
    };
    const onEnd = e => { if (e.target === el) finish(); };
    if (reduceMotion()) return finish();
    el.addEventListener("animationend", onEnd);
    el.classList.add("leaving");
    setTimeout(finish, 600);               // Sicherheitsnetz, falls kein animationend kommt
  });
}

/* ---------------- Panel ---------------- */
let lastFocus = null;
function openPanel(id) {
  lastFocus = document.activeElement;
  if (state.selected !== id) { state.detail = null; chartState.hoverT = null; }
  state.selected = id;
  resetDelete();
  show($("panel")); show($("overlay"));
  lockScroll();
  renderPanel(); renderTable(); drawChart(); loadDetail();
  $("panel-close").focus();
}
function closePanel() {
  state.selected = null; state.detail = null; chartState.hoverT = null;
  hideTip();
  renderTable();
  lastFocus?.focus?.();
  Promise.all([hide($("panel")), hide($("overlay"))]).then(lockScroll);
}
function resetDelete() { const b = $("p-delete"); b.textContent = "Asset entfernen"; b.classList.remove("confirm"); delete b.dataset.confirm; }

$("p-delete").addEventListener("click", async () => {
  const b = $("p-delete");
  if (!b.dataset.confirm) { b.dataset.confirm = "1"; b.classList.add("confirm"); b.textContent = "Endgültig entfernen"; return; }
  const a = state.assets.find(x => x.id === state.selected);
  const r = await fetch(`/api/assets/${encodeURIComponent(state.selected)}`, { method: "DELETE" });
  if (r.ok) { toast(`${a?.name ?? "Asset"} entfernt`); closePanel(); load(); }
  else { const e = await r.json().catch(() => ({})); toast(e.error || "Entfernen fehlgeschlagen", true); }
});
$("panel-close").addEventListener("click", closePanel);
$("overlay").addEventListener("click", closePanel);

/* ---------------- Modal: Anlegen / Bearbeiten ---------------- */
const FIELDS = { name: "f-name", owner: "f-owner", os: "f-os", ip: "f-ip", ram_gb: "f-ram", disk_gb: "f-disk", cpu_model: "f-cpu", serial: "f-serial" };
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
let editingId = null, modalReturn = null;

const DD_FIELDS = { type: ["f-type", "type-dd"], site: ["f-site", "site-dd"], dept: ["f-dept", "dept-dd"] };
function setFieldError(key, msg) {
  if (DD_FIELDS[key]) {
    const [id, dd] = DD_FIELDS[key];
    $(id + "-err").textContent = msg || "";
    if (msg) $(dd).setAttribute("invalid", ""); else $(dd).removeAttribute("invalid");
    return;
  }
  const id = FIELDS[key];
  if (!id) return;
  const input = $(id), err = $(id + "-err");
  if (err) err.textContent = msg || "";
  if (msg) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
}
function clearErrors() {
  Object.keys(FIELDS).forEach(k => setFieldError(k, ""));
  Object.keys(DD_FIELDS).forEach(k => setFieldError(k, ""));
  $("form-error").textContent = "";
}
function validate(d) {
  const e = {};
  if (!d.name.trim()) e.name = "Bitte einen Namen angeben, zum Beispiel WS-HH-0170.";
  else if (d.name.trim().length > 40) e.name = "Der Name darf höchstens 40 Zeichen lang sein.";
  else if (state.assets.some(a => a.name.toLowerCase() === d.name.trim().toLowerCase() && a.id !== editingId)) e.name = `Ein Asset namens ${d.name.trim()} existiert bereits.`;
  if (!state.types.includes(d.type)) e.type = "Bitte einen Typ auswählen.";
  if (d.ip.trim() && !IPV4.test(d.ip.trim())) e.ip = "Keine gültige IPv4-Adresse, zum Beispiel 10.12.4.170.";
  if (!/^\d+$/.test(d.ram_gb.trim()) || +d.ram_gb < 1) e.ram_gb = "RAM muss eine ganze Zahl ab 1 sein.";
  if (!/^\d+$/.test(d.disk_gb.trim()) || +d.disk_gb < 1) e.disk_gb = "Speicher muss eine ganze Zahl ab 1 sein.";
  return e;
}
function showErrors(errs) {
  Object.entries(errs).forEach(([k, v]) => setFieldError(k, v));
  const first = Object.keys(FIELDS).find(k => errs[k]);
  if (first) $(FIELDS[first]).focus(); else { const dd = Object.keys(DD_FIELDS).find(k => errs[k]); if (dd) $(DD_FIELDS[dd][1]).focus(); }
}

/* Standort- und Abteilungsauswahl aus dem Verzeichnis */
async function fillSites(site) {
  const opts = [{ value: "__none", label: "Ohne Standort" }, ...state.locations.map(l => ({ value: l.name, label: l.name }))];
  await setOptions($("site-dd"), opts, site || "__none");
  $("f-site").value = site || "";
}
async function fillDepts(site, dept) {
  const l = state.locations.find(x => x.name === site);
  const opts = [{ value: "__none", label: l ? "Keine Abteilung" : "Erst einen Standort wählen" }, ...(l ? l.depts.map(d => ({ value: d, label: d })) : [])];
  await setOptions($("dept-dd"), opts, dept && l?.depts.includes(dept) ? dept : "__none");
  $("dept-dd").disabled = !l || !l.depts.length;
  $("f-dept").value = $("dept-dd").value === "__none" ? "" : $("dept-dd").value;
}
$("site-dd").addEventListener("cds-dropdown-selected", () => {
  const v = $("site-dd").value === "__none" ? "" : $("site-dd").value;
  if (v === $("f-site").value) return;
  $("f-site").value = v; setFieldError("site", ""); setFieldError("dept", "");
  fillDepts(v, null);
});
$("dept-dd").addEventListener("cds-dropdown-selected", () => {
  $("f-dept").value = $("dept-dd").value === "__none" ? "" : $("dept-dd").value;
  setFieldError("dept", "");
});

async function openModal(asset) {
  modalReturn = document.activeElement;
  editingId = asset ? asset.id : null;
  $("add-form").reset();
  clearErrors();
  const val = v => (v == null || v === "—" ? "" : String(v));
  if (asset) {
    Object.entries(FIELDS).forEach(([k, id]) => { $(id).value = val(asset[k]); });
  } else {
    $("f-ram").value = "32"; $("f-disk").value = "1024";
  }
  const t = asset ? asset.type : (state.type === "Alle" ? "Workstation" : state.type);
  typeDD.value = t; $("f-type").value = t;
  // Standort: beim Bearbeiten der des Geräts, beim Anlegen der gerade gewählte Ordner
  const lp = asset ? locOf(asset) : locParts(state.loc);
  const site = lp && lp.site !== NO_SITE ? lp.site : "";
  await fillSites(site);
  await fillDepts(site, lp?.dept ?? null);
  $("m-title").textContent = asset ? `${asset.name} bearbeiten` : "Asset hinzufügen";
  $("m-submit").textContent = asset ? "Speichern" : "Hinzufügen";
  ui.modalOpen = true;
  show($("modal"));
  lockScroll();
  $("f-name").focus();
}
function closeModal() {
  typeDD.open = false; $("site-dd").open = false; $("dept-dd").open = false;
  ui.modalOpen = false;
  editingId = null;
  render();   // Hintergrund nach der Pause wieder aktualisieren
  modalReturn?.focus?.();
  hide($("modal")).then(lockScroll);
}
function lockScroll() {
  const lock = ui.modalOpen || state.selected != null;
  if (lock && !document.body.classList.contains("lock")) {
    // Breite der Scrollleiste ausgleichen, damit nichts seitlich springt
    document.documentElement.style.setProperty("--sbw", `${innerWidth - document.documentElement.clientWidth}px`);
  }
  document.body.classList.toggle("lock", lock);
}

$("add-btn").addEventListener("click", () => openModal(null));
$("p-edit").addEventListener("click", () => {
  const a = state.assets.find(x => x.id === state.selected);
  if (a && !a.real) openModal(a);
});
$("modal").addEventListener("click", e => { if (e.target === $("modal") || e.target.closest("[data-close]")) closeModal(); });
Object.entries(FIELDS).forEach(([k, id]) => $(id).addEventListener("input", () => setFieldError(k, "")));

let saving = false;
$("add-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (saving) return;
  clearErrors();
  const data = Object.fromEntries(new FormData(e.target));
  const errs = validate(data);
  if (Object.keys(errs).length) return showErrors(errs);

  saving = true; $("m-submit").disabled = true;
  try {
    const url = editingId ? `/api/assets/${encodeURIComponent(editingId)}` : "/api/assets";
    const r = await fetch(url, { method: editingId ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (body.fields) showErrors(body.fields);
      else $("form-error").textContent = body.error || "Speichern fehlgeschlagen. Bitte erneut versuchen.";
      return;
    }
    const wasEdit = !!editingId;
    closeModal();
    toast(wasEdit ? `${body.name} gespeichert` : `${body.name} hinzugefügt`);
    await load();
  } catch (err) {
    $("form-error").textContent = "Server nicht erreichbar. Läuft server.py noch?";
  } finally {
    saving = false; $("m-submit").disabled = false;
  }
});

/* ---------------- Toast ---------------- */
let toastTimer;
function toast(msg, err) {
  const t = $("toast");
  t.textContent = msg; t.classList.toggle("err", !!err);
  show(t); clearTimeout(toastTimer);
  toastTimer = setTimeout(() => hide(t), 3500);
}

/* ---------------- Ereignisse ---------------- */
const statusDD = $("status-dd"), typeDD = $("type-dd");
statusDD.addEventListener("cds-dropdown-selected", () => {
  const v = statusDD.value === "all" ? "" : statusDD.value;
  if (v !== state.status) { state.status = v; render(); }
});
typeDD.addEventListener("cds-dropdown-selected", () => { $("f-type").value = typeDD.value; setFieldError("type", ""); });
function setType(t) {
  state.type = t; state.status = "";
  statusDD.value = "all";
  if (location.hash !== "#" + slug(t)) history.replaceState(null, "", "#" + slug(t));
  $("side-nav").classList.remove("open"); $("menu-btn").setAttribute("aria-expanded", "false");
  render();
}
function setStatus(f) {
  state.status = state.status === f && f !== "" ? "" : f;
  statusDD.value = state.status || "all";
  render();
}

document.addEventListener("click", e => {
  const c = e.target.closest("#crumbs a");
  if (c) {
    e.preventDefault();
    if (c.dataset.type) { state.type = c.dataset.type; if (location.hash !== "#" + slug(c.dataset.type)) history.replaceState(null, "", "#" + slug(c.dataset.type)); }
    return setLoc(c.dataset.loc || null);
  }
  const t = e.target.closest("[data-type]");
  if (t) { e.preventDefault(); return setType(t.dataset.type); }
  const f = e.target.closest("[data-filter]");
  if (f) return setStatus(f.dataset.filter);
  const o = e.target.closest("[data-open]");
  if (o) return openPanel(o.dataset.open);
  const row = e.target.closest("tr[data-id]");
  if (row) return openPanel(row.dataset.id);
  const s = e.target.closest("[data-sort]");
  if (s) {
    const k = s.dataset.sort;
    state.sort = state.sort.key === k ? { key: k, dir: state.sort.dir === "asc" ? "desc" : "asc" } : { key: k, dir: ["cpu", "mem", "disk", "uptime_s"].includes(k) ? "desc" : "asc" };
    renderTable();
  }
});
$("rows").addEventListener("keydown", e => {
  const row = e.target.closest("tr[data-id]");
  if (row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openPanel(row.dataset.id); }
});
document.addEventListener("keydown", e => {
  if (e.key !== "Escape") return;
  if ([...document.querySelectorAll("cds-dropdown")].some(d => d.open)) return;   // Escape schließt zuerst nur das offene Dropdown
  if (!$("folder-modal").hidden && ui.modalOpen) closeFolderDialog();
  else if (ui.modalOpen) closeModal();
  else if (state.selected) closePanel();
});
$("search").addEventListener("input", e => { state.q = e.target.value; renderTable(); });
$("menu-btn").addEventListener("click", () => {
  const open = $("side-nav").classList.toggle("open");
  $("menu-btn").setAttribute("aria-expanded", open);
});
$("theme-btn").addEventListener("click", () => {
  const root = document.documentElement;
  const cur = root.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  const next = cur === "dark" ? "light" : "dark";
  root.dataset.theme = next;
  try { localStorage.setItem("theme", next); } catch (e) {}
});
window.addEventListener("hashchange", () => {
  const t = ["Alle", ...state.types].find(x => slug(x) === location.hash.slice(1));
  if (t && t !== state.type) setType(t);
});

/* ---------------- Start ---------------- */
(async () => {
  await load();
  const fromHash = ["Alle", ...state.types].find(x => slug(x) === location.hash.slice(1));
  setType(fromHash || "Workstation");
  setInterval(load, POLL_MS);
})();
