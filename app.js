/* LKW-Abnahme – App-Logik */
(() => {
  "use strict";
  const CFG = window.APP_CONFIG;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };

  // ───────────── Lokaler Speicher (IndexedDB) ─────────────
  const db = {
    _db: null,
    async open() {
      if (this._db) return this._db;
      return (this._db = await new Promise((res, rej) => {
        const r = indexedDB.open("lkw-abnahme", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("kv");
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      }));
    },
    async _req(mode, fn) {
      const d = await this.open();
      return new Promise((res, rej) => {
        const t = d.transaction("kv", mode), q = fn(t.objectStore("kv"));
        t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error);
      });
    },
    get(k) { return this._req("readonly", (s) => s.get(k)).catch(() => null); },
    set(k, v) { return this._req("readwrite", (s) => s.put(v, k)).catch(() => toast("⚠ Lokales Speichern fehlgeschlagen")); },
    del(k) { return this._req("readwrite", (s) => s.delete(k)).catch(() => {}); },
    keys() { return this._req("readonly", (s) => s.getAllKeys()).catch(() => []); },
  };

  // ───────────── GitHub-Speicher (privates Daten-Repo) ─────────────
  const b64enc = (str) => {
    const bytes = new TextEncoder().encode(str); let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };
  const b64dec = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

  const gh = {
    cfg() { try { return JSON.parse(lsGet("gh-cfg")) || {}; } catch { return {}; } },
    ok() { const c = this.cfg(); return !!(c.token && c.repo); },
    async req(path, { method = "GET", accept = "application/vnd.github+json", body } = {}, cfg = this.cfg()) {
      const r = await fetch(`https://api.github.com/repos/${cfg.repo}${path}`, {
        method, cache: "no-store",
        headers: { Authorization: `Bearer ${cfg.token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return r;
    },
    async test(cfg) {
      const r = await this.req("", {}, cfg);
      if (r.status === 401) throw new Error("Token ungültig");
      if (r.status === 404) throw new Error("Repo nicht gefunden oder kein Zugriff");
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (j.permissions && !j.permissions.push) throw new Error("Token hat keine Schreibrechte");
      return j;
    },
    async getIndex() {
      const r = await this.req("/contents/index.json");
      if (r.status === 404) return { data: { checks: {} }, sha: null };
      if (!r.ok) throw new Error("Index: HTTP " + r.status);
      const j = await r.json();
      return { data: JSON.parse(b64dec(j.content)), sha: j.sha };
    },
    async listShas() {
      const r = await this.req("/contents/checks");
      if (r.status === 404) return {};
      if (!r.ok) throw new Error("Liste: HTTP " + r.status);
      const out = {}; (await r.json()).forEach((f) => (out[f.name] = f.sha)); return out;
    },
    async getCheck(id) {
      const r = await this.req(`/contents/checks/${id}.json`, { accept: "application/vnd.github.raw+json" });
      if (!r.ok) throw new Error("Laden: HTTP " + r.status);
      return JSON.parse(await r.text());
    },
    put(path, text, sha, message) {
      return this.req("/contents/" + path, { method: "PUT", body: { message, content: b64enc(text), ...(sha ? { sha } : {}) } });
    },
    del(path, sha, message) { return this.req("/contents/" + path, { method: "DELETE", body: { message, sha } }); },
  };

  // ───────────── Zustand ─────────────
  const today = () => new Date().toISOString().slice(0, 10);
  const nowIso = () => new Date().toISOString();
  const newId = () => new Date().toISOString().slice(0, 10).replace(/-/g, "") + "-" + Math.random().toString(36).slice(2, 8);
  const fresh = () => ({
    id: newId(), created: nowIso(), updated: nowIso(), syncedAt: "", sentAt: "",
    meta: { datum: today(), kategorie: "", pruefer: lsGet("last-pruefer") || "" },
    items: {}, custom: [], result: "", sig: {}, emails: [],
  });
  let S = null;              // aktuell geöffnete Abnahme
  let saveTimer, syncTimer;

  function save() {
    if (!S) return;
    S.updated = nowIso();
    if (S.meta.pruefer) lsSet("last-pruefer", S.meta.pruefer);
    const c = S;
    clearTimeout(saveTimer); saveTimer = setTimeout(() => db.set("check:" + c.id, c), 250);
    scheduleSync(c, 4000);
    setSync(gh.ok() ? "pending" : "local");
  }

  // ───────────── Synchronisation ─────────────
  let queue = Promise.resolve(), shas = null;
  const enqueue = (fn) => (queue = queue.then(fn, fn));

  function setSync(state, msg) {
    const el = $("#syncState");
    const map = {
      local: ["💾 nur lokal", "Kein GitHub-Zugang eingerichtet – nur auf diesem Gerät gespeichert"],
      pending: ["⟳ wird gespeichert …", ""],
      ok: ["☁ gespeichert", "In GitHub gespeichert"],
      error: ["⚠ nicht in Cloud", msg || "Synchronisation fehlgeschlagen – lokal gespeichert, neuer Versuch bei nächster Änderung"],
    };
    const [t, title] = map[state] || ["", ""];
    el.textContent = t; el.title = title; el.dataset.state = state;
  }

  function scheduleSync(c, ms) {
    if (!gh.ok()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => syncCheck(c), ms);
  }

  function syncCheck(c) {
    return enqueue(async () => {
      if (!gh.ok() || !c) return;
      const ver = c.updated;
      if (c.syncedAt === ver) return;
      try {
        await db.set("check:" + c.id, c);
        const name = c.id + ".json", text = JSON.stringify(c);
        const label = `${c.meta.kennzeichen || c.meta.fin || c.id}`;
        for (let a = 0; ; a++) {
          if (!shas || a) shas = await gh.listShas();
          const r = await gh.put("checks/" + name, text, shas[name], "Abnahme " + label);
          if (r.ok) { shas[name] = (await r.json()).content.sha; break; }
          if (a || ![409, 422].includes(r.status)) throw new Error("HTTP " + r.status);
        }
        for (let a = 0; ; a++) {
          const idx = await gh.getIndex();
          idx.data.checks[c.id] = summarize(c);
          const r = await gh.put("index.json", JSON.stringify(idx.data, null, 1), idx.sha, "Index: " + label);
          if (r.ok) break;
          if (a > 1 || ![409, 422].includes(r.status)) throw new Error("Index HTTP " + r.status);
        }
        c.syncedAt = ver;
        await db.set("check:" + c.id, c);
        if (c === S) setSync(c.updated === ver ? "ok" : "pending");
      } catch (err) {
        if (c === S) setSync("error", "Cloud-Speichern fehlgeschlagen: " + err.message + " – lokal gesichert");
      }
    });
  }

  // ───────────── Toast ─────────────
  let toastTimer;
  function toast(msg, ms = 2600) {
    const t = $("#toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), ms);
  }

  // ───────────── Ansichten ─────────────
  function showView(v) {
    document.body.dataset.view = v;
    $("#overview").hidden = v !== "overview";
    $("#editor").hidden = v !== "editor";
    window.scrollTo({ top: 0 });
  }
  function goto(n) {
    $$(".step").forEach((s) => s.classList.toggle("active", s.id === "step" + n));
    $$("#steps button").forEach((b) => b.classList.toggle("active", b.dataset.step == n));
    if (n == 2) renderChecklist();
    if (n == 3) { renderSummary(); requestAnimationFrame(initSigs); }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  document.addEventListener("click", (e) => {
    const g = e.target.closest("[data-goto]"); if (g) goto(g.dataset.goto);
    const st = e.target.closest("#steps button"); if (st) goto(st.dataset.step);
  });

  // ───────────── Schritt 1: Kategorie + Meta ─────────────
  function renderCats() {
    $("#cats").innerHTML = CATEGORIES.map((c) =>
      `<button data-cat="${c.id}" class="${S.meta.kategorie === c.id ? "active" : ""}"><span>${c.icon}</span>${esc(c.name)}</button>`).join("");
  }
  $("#cats").addEventListener("click", (e) => {
    const b = e.target.closest("[data-cat]"); if (!b) return;
    S.meta.kategorie = b.dataset.cat; renderCats(); renderTypeFields(); updateBadge(); save();
  });
  // Typ-/Seriennummern-Felder passend zur Kategorie (Definition in checklist.js)
  const typeFieldsFor = (cat) => (window.META_FIELDS || []).filter((f) => !f.static && (f.for.includes("*") || f.for.includes(cat)));
  function renderTypeFields() {
    const fs = typeFieldsFor(S.meta.kategorie);
    $("#typeFields").hidden = !fs.length;
    $("#typeGrid").innerHTML = fs.map((f) =>
      `<label>${esc(f.label)}<input data-meta="${f.id}" placeholder="${esc(f.ph || "")}" autocomplete="off"${f.sn ? ' autocapitalize="characters" spellcheck="false"' : ""}></label>`).join("");
    bindMeta();
  }
  function bindMeta() {
    $$("[data-meta]").forEach((el) => {
      el.value = S.meta[el.dataset.meta] ?? "";
      el.oninput = () => { S.meta[el.dataset.meta] = el.value; save(); };
    });
  }

  // ───────────── Schritt 2: Checkliste ─────────────
  const sectionsFor = (cat) => SECTIONS.filter((s) => s.for.includes("*") || s.for.includes(cat));
  // Stabiler Schlüssel aus dem Prüfpunkt-Text – Ändern/Entfernen anderer Punkte verschiebt nichts
  const hash = (s) => { let x = 5381; for (const ch of s) x = ((x << 5) + x + ch.charCodeAt(0)) | 0; return (x >>> 0).toString(36); };
  const itemKey = (sec, it) => `${sec.id}:h${hash(it.t)}`;
  const DEFS = {};
  SECTIONS.forEach((sec) => sec.items.forEach((it) => (DEFS[itemKey(sec, it)] = it)));
  const visItems = (sec, cat = S.meta.kategorie) => sec.items.filter((it) => !(it.not || []).includes(cat));
  const getItem = (k) => (S.items[k] ||= { s: "", note: "", val: "", photos: [] });

  function allItems(c = S) {
    const out = [];
    for (const sec of sectionsFor(c.meta.kategorie)) {
      visItems(sec, c.meta.kategorie).forEach((it) => { const key = itemKey(sec, it); out.push({ sec, def: it, key, st: c.items[key] || {} }); });
    }
    c.custom.forEach((x, i) => out.push({ sec: { id: "custom", title: "Zusätzliche Prüfpunkte (AB)" }, def: { t: x.t, v: true }, key: "custom:" + i, st: x }));
    return out;
  }

  function itemHtml(key, def, st, custom) {
    const sv = st.s || "";
    return `<div class="item st-${sv}" data-key="${key}">
      <div class="itemrow">
        <div class="itemtext">${esc(def.t)}${def.h ? `<div class="hint">${esc(def.h)}</div>` : ""}</div>
        <div class="tri">
          <button data-s="ok" class="${sv === "ok" ? "on" : ""}" title="in Ordnung">✓</button>
          <button data-s="nok" class="${sv === "nok" ? "on" : ""}" title="Mangel">✗</button>
          <button data-s="na" class="${sv === "na" ? "on" : ""}" title="nicht vorhanden / nicht zutreffend">–</button>
        </div>
      </div>
      <div class="itemextra">
        ${def.v ? `<input type="text" data-f="val" placeholder="Ist-Wert / Angabe" value="${esc(st.val)}">` : ""}
        <input type="text" data-f="note" placeholder="${sv === "nok" ? "Mangel beschreiben …" : "Bemerkung"}" value="${esc(st.note)}">
        <label class="photobtn">📷 Foto<input type="file" accept="image/*" capture="environment" multiple data-f="photo"></label>
        ${custom ? `<button class="ghost small delcustom" data-del="${key}">entfernen</button>` : ""}
      </div>
      <div class="thumbs">${(st.photos || []).map((p, i) => `<div class="th"><img src="${p}" alt=""><button data-delphoto="${i}" title="Foto löschen">×</button></div>`).join("")}</div>
    </div>`;
  }

  function secProgress(keys) {
    const sts = keys.map((k) => stateOf(k).s);
    const done = sts.filter(Boolean).length, nok = sts.filter((s) => s === "nok").length;
    return { done, total: keys.length, nok };
  }
  const stateOf = (key) => key.startsWith("custom:") ? S.custom[+key.split(":")[1]] : getItem(key);

  function progText(p) { return `${p.done}/${p.total}${p.nok ? ` · ${p.nok} Mangel` : ""}`; }
  function progClass(p) { return p.nok ? "bad" : p.done === p.total ? "done" : ""; }

  function renderChecklist() {
    const cat = CATEGORIES.find((c) => c.id === S.meta.kategorie);
    $("#catLabel").textContent = cat ? `${cat.icon} ${cat.name}` : "⚠️ Bitte zuerst Kategorie wählen";
    const openIds = new Set($$("details.sec[open]").map((d) => d.dataset.sec));
    const first = !$("#sections").children.length;
    let html = "";
    sectionsFor(S.meta.kategorie).forEach((sec, si) => {
      const vis = visItems(sec);
      const keys = vis.map((it) => itemKey(sec, it));
      const p = secProgress(keys);
      const isOpen = openIds.has(sec.id) || (first && si === 0);
      html += `<details class="sec" data-sec="${sec.id}" ${isOpen ? "open" : ""}>
        <summary>${esc(sec.title)}<span class="secprog ${progClass(p)}">${progText(p)}</span></summary>
        <div class="secbar"><button class="ghost small" data-allok="${sec.id}">Rest alle i.O.</button></div>
        ${vis.map((it) => itemHtml(itemKey(sec, it), it, S.items[itemKey(sec, it)] || {}, false)).join("")}
      </details>`;
    });
    if (S.custom.length) {
      const keys = S.custom.map((_, i) => "custom:" + i);
      const p = secProgress(keys);
      html += `<details class="sec" data-sec="custom" open>
        <summary>Zusätzliche Prüfpunkte (AB)<span class="secprog ${progClass(p)}">${progText(p)}</span></summary>
        ${S.custom.map((c, i) => itemHtml("custom:" + i, { t: c.t, v: true }, c, true)).join("")}
      </details>`;
    }
    $("#sections").innerHTML = html;
    updateBadge();
  }

  function refreshItem(itemEl) {
    const key = itemEl.dataset.key, st = stateOf(key);
    const custom = key.startsWith("custom:");
    const def = custom ? { t: st.t, v: true } : DEFS[key];
    const tmp = document.createElement("div");
    tmp.innerHTML = itemHtml(key, def, st, custom);
    itemEl.replaceWith(tmp.firstElementChild);
    const det = $(`details.sec[data-sec="${custom ? "custom" : key.split(":")[0]}"]`);
    const keys = $$(".item", det).map((x) => x.dataset.key);
    const p = secProgress(keys), sp = $(".secprog", det);
    sp.textContent = progText(p); sp.className = "secprog " + progClass(p);
    updateBadge();
  }

  function updateBadge() {
    if (!S.meta.kategorie) { $("#progressBadge").textContent = ""; return; }
    const all = allItems();
    $("#progressBadge").textContent = `${all.filter((x) => x.st.s).length}/${all.length}`;
  }

  $("#sections").addEventListener("click", (e) => {
    const sb = e.target.closest(".tri button");
    if (sb) {
      const itemEl = sb.closest(".item"), st = stateOf(itemEl.dataset.key);
      st.s = st.s === sb.dataset.s ? "" : sb.dataset.s;
      save(); refreshItem(itemEl);
      if (st.s === "nok") setTimeout(() => $(`.item[data-key="${itemEl.dataset.key}"] [data-f="note"]`)?.focus(), 50);
      return;
    }
    const all = e.target.closest("[data-allok]");
    if (all) {
      const sec = SECTIONS.find((s) => s.id === all.dataset.allok);
      visItems(sec).forEach((it) => { const st = getItem(itemKey(sec, it)); if (!st.s) st.s = "ok"; });
      save(); renderChecklist(); return;
    }
    const dp = e.target.closest("[data-delphoto]");
    if (dp) {
      const itemEl = dp.closest(".item"), st = stateOf(itemEl.dataset.key);
      st.photos.splice(+dp.dataset.delphoto, 1); save(); refreshItem(itemEl); return;
    }
    const dc = e.target.closest("[data-del]");
    if (dc && confirm("Prüfpunkt entfernen?")) {
      S.custom.splice(+dc.dataset.del.split(":")[1], 1); save(); renderChecklist();
    }
  });
  $("#sections").addEventListener("input", (e) => {
    const f = e.target.dataset.f; if (f !== "val" && f !== "note") return;
    stateOf(e.target.closest(".item").dataset.key)[f] = e.target.value; save();
  });
  $("#sections").addEventListener("change", async (e) => {
    if (e.target.dataset.f !== "photo") return;
    const itemEl = e.target.closest(".item"), st = stateOf(itemEl.dataset.key);
    st.photos ||= [];
    for (const f of e.target.files) {
      try { st.photos.push(await shrink(f, 1280, 0.72)); } catch { toast("Foto konnte nicht gelesen werden"); }
    }
    save(); refreshItem(itemEl);
  });

  $("#btnAddCustom").onclick = () => {
    const lines = $("#customInput").value.split(/\r?\n/).map((l) => l.replace(/^[\s\-•*·]+/, "").trim()).filter(Boolean);
    if (!lines.length) return;
    lines.forEach((t) => S.custom.push({ t, s: "", note: "", val: "", photos: [] }));
    $("#customInput").value = ""; save(); renderChecklist();
    toast(`${lines.length} Prüfpunkt(e) hinzugefügt`);
  };

  function shrink(file, max, q) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => {
        const sc = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * sc); c.height = Math.round(img.height * sc);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url); res(c.toDataURL("image/jpeg", q));
      };
      img.onerror = () => { URL.revokeObjectURL(url); rej(); };
      img.src = url;
    });
  }

  // ───────────── Schritt 3: Zusammenfassung, Ergebnis, Unterschrift ─────────────
  function counts(c = S) {
    const all = allItems(c);
    return {
      all,
      ok: all.filter((x) => x.st.s === "ok").length,
      nok: all.filter((x) => x.st.s === "nok"),
      na: all.filter((x) => x.st.s === "na").length,
      open: all.filter((x) => !x.st.s).length,
    };
  }
  function summarize(c) {
    const k = counts(c), done = k.all.length - k.open;
    return {
      id: c.id, updated: c.updated, created: c.created, sentAt: c.sentAt || "",
      kategorie: c.meta.kategorie, lieferant: c.meta.lieferant || "", kennzeichen: c.meta.kennzeichen || "",
      fin: c.meta.fin || "", fzNr: c.meta.fzNr || "", fahrgestell: c.meta.fahrgestell || "", datum: c.meta.datum || "",
      pruefer: c.meta.pruefer || "", result: c.result || "",
      sn: (window.META_FIELDS || []).filter((f) => f.sn).map((f) => c.meta[f.id]).filter(Boolean).join(" "),
      total: k.all.length, done, nok: k.nok.length,
      status: c.sentAt ? "abgeschlossen" : done ? "in Prüfung" : "vorbereitet",
    };
  }
  function renderSummary() {
    const c = counts();
    $("#summary").innerHTML = `<div class="ok"><b>${c.ok}</b>i.O.</div><div class="nok"><b>${c.nok.length}</b>Mängel</div><div class="na"><b>${c.na}</b>n.v.</div><div class="open"><b>${c.open}</b>offen</div>`;
    let h = "";
    if (c.nok.length) h += `<ul>${c.nok.map((x) => `<li><b>${esc(x.def.t)}</b>${x.st.note ? ": " + esc(x.st.note) : ""}</li>`).join("")}</ul>`;
    if (c.open) h += `<div class="warn">${c.open} Prüfpunkt(e) noch nicht bewertet – sie erscheinen im Protokoll als „offen“.</div>`;
    $("#defects").innerHTML = h;
    renderResult(); renderMail();
  }
  function renderResult() { $$("#result button").forEach((b) => b.classList.toggle("active", b.dataset.result === S.result)); }
  $("#result").addEventListener("click", (e) => {
    const b = e.target.closest("[data-result]"); if (!b) return;
    S.result = b.dataset.result; renderResult(); save();
  });

  const sigPads = {};
  function initSigs() {
    $$("canvas[data-sig]").forEach((cv) => {
      const name = cv.dataset.sig;
      const r = cv.getBoundingClientRect(); if (!r.width) return;
      const dpr = window.devicePixelRatio || 1;
      if (cv.width !== Math.round(r.width * dpr)) { cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); }
      const ctx = cv.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, r.width, r.height);
      ctx.lineWidth = 2.2; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.strokeStyle = "#0b2545";
      if (S.sig[name]) { const im = new Image(); im.onload = () => ctx.drawImage(im, 0, 0, r.width, r.height); im.src = S.sig[name]; }
      if (sigPads[name]) return;
      sigPads[name] = true;
      let drawing = false, last;
      const pos = (e) => { const b = cv.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
      cv.addEventListener("pointerdown", (e) => { drawing = true; last = pos(e); cv.setPointerCapture(e.pointerId); });
      cv.addEventListener("pointermove", (e) => {
        if (!drawing) return; const p = pos(e), c2 = cv.getContext("2d");
        c2.beginPath(); c2.moveTo(...last); c2.lineTo(...p); c2.stroke(); last = p;
      });
      const end = () => { if (!drawing) return; drawing = false; S.sig[name] = cv.toDataURL("image/png"); save(); };
      cv.addEventListener("pointerup", end); cv.addEventListener("pointercancel", end);
    });
  }
  $$("[data-clear]").forEach((b) => b.onclick = () => { delete S.sig[b.dataset.clear]; save(); initSigs(); });
  window.addEventListener("resize", () => { if ($("#step3").classList.contains("active")) initSigs(); });

  // ───────────── E-Mail-Empfänger ─────────────
  const isMail = (m) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m);
  function renderMail() {
    const has = (m) => S.emails.some((x) => x.toLowerCase() === m.toLowerCase());
    $("#presets").innerHTML = CFG.presetEmails.map((p) =>
      `<button data-preset="${esc(p.email)}" class="${has(p.email) ? "added" : ""}" title="${esc(p.email)}">${has(p.email) ? "✓" : "+"} ${esc(p.label)}</button>`).join("");
    $("#chips").innerHTML = S.emails.map((m, i) => `<span class="chip">${esc(m)}<button data-rm="${i}" title="entfernen">×</button></span>`).join("");
    const mode = CFG.sendEndpoint ? "Das Protokoll wird direkt an die Empfänger versendet."
      : navigator.canShare ? "Öffnet das Teilen-Menü (z. B. Outlook/Mail) mit dem PDF als Anhang. Die Empfänger werden vorher in die Zwischenablage kopiert."
      : "Das PDF wird heruntergeladen und das Mailprogramm mit den Empfängern geöffnet – bitte PDF anhängen.";
    $("#sendHint").textContent = mode + (S.sentAt ? ` Bereits versendet am ${new Date(S.sentAt).toLocaleString("de-DE")}.` : "");
  }
  function addMail(m) {
    m = m.trim().replace(/[;,]$/, "");
    if (!m) return;
    if (!isMail(m)) { toast("Ungültige E-Mail-Adresse"); return false; }
    if (!S.emails.some((x) => x.toLowerCase() === m.toLowerCase())) S.emails.push(m);
    save(); renderMail(); return true;
  }
  $("#presets").addEventListener("click", (e) => {
    const b = e.target.closest("[data-preset]"); if (!b) return;
    const m = b.dataset.preset, i = S.emails.findIndex((x) => x.toLowerCase() === m.toLowerCase());
    if (i >= 0) S.emails.splice(i, 1); else S.emails.push(m);
    save(); renderMail();
  });
  $("#chips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rm]"); if (!b) return;
    S.emails.splice(+b.dataset.rm, 1); save(); renderMail();
  });
  const commitInput = () => {
    const parts = $("#mailInput").value.split(/[\s,;]+/).filter(Boolean);
    if (parts.every((p) => addMail(p) !== false)) $("#mailInput").value = "";
  };
  $("#mailInput").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === "," || e.key === ";") { e.preventDefault(); commitInput(); } });
  $("#mailInput").addEventListener("blur", () => { if ($("#mailInput").value.trim()) commitInput(); });
  $("#btnAddMail").onclick = commitInput;

  // ───────────── PDF ─────────────
  const pdfText = (s) => String(s ?? "")
    .replace(/≤/g, "<=").replace(/≥/g, ">=").replace(/[→⇒]/g, "->").replace(/[✓✔]/g, "i.O.").replace(/[✗✘]/g, "X")
    .replace(/[^\x00-\xFF€–—„“”‚‘’•…]/g, "");
  const RESULT_TXT = { ok: "ABGENOMMEN – ohne Mängel", nacharbeit: "ABGENOMMEN – mit Nacharbeit", abgelehnt: "NICHT ABGENOMMEN", "": "– kein Ergebnis gewählt –" };
  const STATUS_TXT = { ok: "i.O.", nok: "MANGEL", na: "n.v.", "": "offen" };
  const fmtDate = (d) => d ? d.split("-").reverse().join(".") : "";

  function fileName() {
    const m = S.meta;
    const id = (m.kennzeichen || m.fin || m.fzNr || "Fahrzeug").replace(/[^\w\-äöüÄÖÜß]+/g, "_");
    return `Abnahmeprotokoll_${id}_${m.datum || today()}.pdf`;
  }

  function validate() {
    const m = S.meta, miss = [];
    if (!m.kategorie) miss.push("Kategorie");
    if (!m.lieferant) miss.push("Lieferant");
    if (!m.fin && !m.kennzeichen) miss.push("FIN oder Kennzeichen");
    if (!m.pruefer) miss.push("Prüfer");
    if (miss.length) { toast("Bitte ausfüllen: " + miss.join(", "), 4000); goto(1); return false; }
    return true;
  }

  function buildPdf() {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: "mm", format: "a4" });
    const W = 210, M = 14;
    const m = S.meta, c = counts();
    const cat = CATEGORIES.find((x) => x.id === m.kategorie);
    const BRAND = [11, 61, 110];

    // Kopf
    doc.setFillColor(...BRAND); doc.rect(0, 0, W, 22, "F");
    doc.setTextColor(255); doc.setFont("helvetica", "bold"); doc.setFontSize(15);
    doc.text("Abnahmeprotokoll Neufahrzeug", M, 10);
    doc.setFont("helvetica", "normal"); doc.setFontSize(9.5);
    doc.text(pdfText(`${CFG.firma} · Kategorie: ${cat ? cat.name : "-"}`), M, 16.5);
    doc.text(pdfText(fmtDate(m.datum)), W - M, 10, { align: "right" });
    doc.setTextColor(0);

    // Stammdaten
    const meta = [
      ["Lieferant", m.lieferant, "AB-/Angebots-Nr.", m.abNr],
      ["Fahrgestell", m.fahrgestell, "Aufbau/Anbaugerät", m.aufbau],
      ["FIN", m.fin, "Kennzeichen", m.kennzeichen],
      ["Interne Fzg.-Nr.", m.fzNr, "Ort", m.ort],
      ["Prüfer (WEGO)", m.pruefer, "Vertreter Lieferant", m.vertreter],
    ];
    const tf = typeFieldsFor(m.kategorie).map((f) => [f.label, m[f.id] || ""]);
    for (let i = 0; i < tf.length; i += 2) meta.push([...tf[i], ...(tf[i + 1] || ["", ""])]);
    meta.forEach((r, i) => (meta[i] = r.map(pdfText)));
    doc.autoTable({
      startY: 27, body: meta, theme: "grid", margin: { left: M, right: M },
      styles: { fontSize: 8.6, cellPadding: 1.8 },
      columnStyles: { 0: { fontStyle: "bold", fillColor: [238, 242, 247], cellWidth: 44 }, 2: { fontStyle: "bold", fillColor: [238, 242, 247], cellWidth: 44 } },
    });

    // Ergebnis-Box
    let y = doc.lastAutoTable.finalY + 5;
    const rc = { ok: [30, 142, 62], nacharbeit: [214, 137, 0], abgelehnt: [198, 40, 40], "": [120, 120, 120] }[S.result || ""];
    doc.setDrawColor(...rc); doc.setLineWidth(0.8); doc.roundedRect(M, y, W - 2 * M, 14, 2, 2);
    doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.setTextColor(...rc);
    doc.text(pdfText("Ergebnis: " + RESULT_TXT[S.result || ""]), M + 4, y + 6);
    doc.setFont("helvetica", "normal"); doc.setFontSize(9); doc.setTextColor(60);
    doc.text(`Prüfpunkte: ${c.all.length}  ·  i.O.: ${c.ok}  ·  Mängel: ${c.nok.length}  ·  n.v.: ${c.na}  ·  offen: ${c.open}`, M + 4, y + 11);
    doc.setTextColor(0); doc.setLineWidth(0.2);
    y += 19;

    // Mängelliste
    if (c.nok.length) {
      doc.setFont("helvetica", "bold"); doc.setFontSize(11); doc.setTextColor(198, 40, 40);
      doc.text(pdfText(`Mängelliste (${c.nok.length})`), M, y); doc.setTextColor(0);
      doc.autoTable({
        startY: y + 2, margin: { left: M, right: M }, theme: "grid",
        head: [["#", "Bereich", "Prüfpunkt", "Mangel / Bemerkung"]],
        body: c.nok.map((x, i) => [i + 1, x.sec.title, x.def.t, [x.st.val, x.st.note].filter(Boolean).join(" – ")].map(pdfText)),
        headStyles: { fillColor: [198, 40, 40] }, styles: { fontSize: 8.5, cellPadding: 1.6 },
        columnStyles: { 0: { cellWidth: 8 }, 1: { cellWidth: 34 }, 2: { cellWidth: 62 } },
      });
      y = doc.lastAutoTable.finalY + 6;
    }
    if (m.bemerkung) {
      doc.setFont("helvetica", "bold"); doc.setFontSize(10); doc.text("Bemerkungen / Vereinbarungen", M, y);
      doc.setFont("helvetica", "normal"); doc.setFontSize(9);
      const lines = doc.splitTextToSize(pdfText(m.bemerkung), W - 2 * M);
      doc.text(lines, M, y + 5); y += 7 + lines.length * 4;
    }

    // Checkliste je Abschnitt
    const groups = [];
    c.all.forEach((x) => {
      let g = groups.find((g) => g.id === x.sec.id);
      if (!g) groups.push((g = { id: x.sec.id, title: x.sec.title, rows: [] }));
      g.rows.push(x);
    });
    const statusColor = { ok: [30, 142, 62], nok: [198, 40, 40], na: [110, 120, 130], "": [214, 137, 0] };
    doc.setFont("helvetica", "bold"); doc.setFontSize(11);
    if (y > 260) { doc.addPage(); y = 18; }
    doc.text(pdfText("Prüfpunkte im Detail"), M, y); y += 2;
    groups.forEach((g) => {
      doc.autoTable({
        startY: y, margin: { left: M, right: M, top: 14 }, theme: "grid",
        head: [[{ content: pdfText(g.title), colSpan: 4 }], ["#", "Prüfpunkt", "Ist / Bemerkung", "Status"]],
        body: g.rows.map((x, i) => [
          i + 1,
          pdfText(x.def.t) + (x.def.h ? `\n${pdfText(x.def.h)}` : ""),
          pdfText([x.st.val, x.st.note].filter(Boolean).join(" – ")) + ((x.st.photos || []).length ? `  [${x.st.photos.length} Foto]` : ""),
          STATUS_TXT[x.st.s || ""],
        ]),
        headStyles: { fillColor: BRAND, fontSize: 9 },
        styles: { fontSize: 8.3, cellPadding: 1.5, valign: "middle" },
        columnStyles: { 0: { cellWidth: 8 }, 1: { cellWidth: 82 }, 3: { cellWidth: 18, halign: "center", fontStyle: "bold" } },
        didParseCell: (d) => {
          if (d.section === "body" && d.column.index === 3) d.cell.styles.textColor = statusColor[g.rows[d.row.index].st.s || ""];
          if (d.section === "head" && d.row.index === 1) { d.cell.styles.fillColor = [238, 242, 247]; d.cell.styles.textColor = 40; }
        },
      });
      y = doc.lastAutoTable.finalY + 4;
    });

    // Fotos
    const photos = c.all.flatMap((x) => (x.st.photos || []).map((p) => ({ p, cap: `${STATUS_TXT[x.st.s || ""]} · ${x.def.t}${x.st.note ? " – " + x.st.note : ""}` })));
    if (photos.length) {
      doc.addPage(); y = 18;
      doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.text("Fotodokumentation", M, y); y += 5;
      const cw = (W - 2 * M - 6) / 2, ch = 62;
      photos.forEach((ph, i) => {
        const col = i % 2;
        if (col === 0 && i > 0) y += ch + 14;
        if (y + ch + 12 > 285) { doc.addPage(); y = 18; }
        const x = M + col * (cw + 6);
        try {
          const prop = doc.getImageProperties(ph.p);
          const r = Math.min(cw / prop.width, ch / prop.height);
          const w = prop.width * r, h = prop.height * r;
          doc.addImage(ph.p, "JPEG", x + (cw - w) / 2, y, w, h);
        } catch {}
        doc.setFont("helvetica", "normal"); doc.setFontSize(7.5);
        doc.text(doc.splitTextToSize(pdfText(`Foto ${i + 1}: ${ph.cap}`), cw).slice(0, 3), x, y + ch + 4);
      });
      y += ch + 18;
    }

    // Unterschriften
    if (y > 245) { doc.addPage(); y = 20; }
    doc.setFont("helvetica", "bold"); doc.setFontSize(11); doc.text("Unterschriften", M, y); y += 4;
    const sw = (W - 2 * M - 10) / 2;
    [["pruefer", "Prüfer (WEGO)", m.pruefer], ["lieferant", "Lieferant", m.vertreter]].forEach(([k, lbl, name], i) => {
      const x = M + i * (sw + 10);
      if (S.sig[k]) try {
        const pr = doc.getImageProperties(S.sig[k]);
        const r = Math.min(sw / pr.width, 28 / pr.height);
        doc.addImage(S.sig[k], "PNG", x, y + 28 - pr.height * r, pr.width * r, pr.height * r, undefined, "FAST");
      } catch {}
      doc.setDrawColor(120); doc.line(x, y + 30, x + sw, y + 30);
      doc.setFont("helvetica", "normal"); doc.setFontSize(8.5);
      doc.text(pdfText(`${lbl}${name ? ": " + name : ""} · ${fmtDate(m.datum)}${m.ort ? ", " + m.ort : ""}`), x, y + 34);
    });

    // Fußzeile
    const n = doc.getNumberOfPages();
    for (let i = 1; i <= n; i++) {
      doc.setPage(i); doc.setFontSize(7.5); doc.setTextColor(130);
      doc.text(pdfText(`Abnahmeprotokoll ${m.kennzeichen || m.fin || ""} · ${m.lieferant || ""}`), M, 291);
      doc.text(`Seite ${i} / ${n}`, W - M, 291, { align: "right" });
      doc.text(`App v${window.APP_VERSION || "?"}`, W / 2, 291, { align: "center" });
    }
    doc.setTextColor(0);
    return doc;
  }

  $("#btnPdf").onclick = () => {
    if (!validate()) return;
    const blob = buildPdf().output("blob");
    const url = URL.createObjectURL(blob);
    const w = window.open(url, "_blank");
    if (!w) { const a = document.createElement("a"); a.href = url; a.download = fileName(); a.click(); }
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };

  function mailTexts() {
    const m = S.meta, cat = CATEGORIES.find((x) => x.id === m.kategorie);
    const subject = `Abnahmeprotokoll ${m.kennzeichen || m.fin || ""} – ${m.lieferant || ""} (${fmtDate(m.datum)})`.replace(/\s+/g, " ");
    const nok = counts().nok;
    const body = [
      "Hallo,", "",
      `anbei das Abnahmeprotokoll für ${cat ? cat.name + "-" : ""}Fahrzeug ${m.kennzeichen || ""} ${m.fin ? "(FIN " + m.fin + ")" : ""}.`.replace(/\s+/g, " "),
      `Lieferant: ${m.lieferant || "-"}${m.abNr ? ", AB " + m.abNr : ""}`,
      `Ergebnis: ${RESULT_TXT[S.result || ""]}`,
      nok.length ? `\nMängel (${nok.length}):\n` + nok.map((x) => `- ${x.def.t}${x.st.note ? ": " + x.st.note : ""}`).join("\n") : "",
      "", `Prüfer: ${m.pruefer || ""}`,
    ].join("\n");
    return { subject, body };
  }

  const markSent = () => { S.sentAt = nowIso(); save(); renderMail(); };

  $("#btnSend").onclick = async () => {
    if ($("#mailInput").value.trim()) commitInput();
    if (!validate()) return;
    if (!S.emails.length) { toast("Bitte mindestens einen Empfänger hinzufügen"); $("#mailInput").focus(); return; }
    if (!S.result && !confirm("Es wurde noch kein Ergebnis gewählt. Trotzdem senden?")) return;
    const doc = buildPdf();
    const blob = doc.output("blob"), name = fileName();
    const { subject, body } = mailTexts();
    const btn = $("#btnSend");

    if (CFG.sendEndpoint) {
      btn.disabled = true; btn.textContent = "Sende …";
      try {
        const pdfBase64 = doc.output("datauristring").split(",")[1];
        // text/plain verhindert den CORS-Preflight, den Google Apps Script nicht beantwortet
        const r = await fetch(CFG.sendEndpoint, {
          method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, redirect: "follow",
          body: JSON.stringify({ to: S.emails.join(","), subject, message: body, filename: name, pdf_base64: pdfBase64 }),
        });
        if (!r.ok) throw new Error("HTTP " + r.status);
        let res = {};
        try { res = await r.json(); } catch {}
        if (res.status && res.status !== "ok") throw new Error(res.message || res.status);
        markSent();
        toast("✓ Protokoll versendet an " + S.emails.length + " Empfänger", 4000);
      } catch (err) {
        toast("Versand fehlgeschlagen (" + err.message + ") – bitte über Mailprogramm senden", 5000);
        fallbackMail(blob, name, subject, body);
      } finally { btn.disabled = false; btn.textContent = "PDF per Mail senden"; }
      return;
    }

    const file = new File([blob], name, { type: "application/pdf" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.clipboard.writeText(S.emails.join("; ")); toast("Empfänger in Zwischenablage kopiert – im Mailprogramm einfügen", 4000); } catch {}
      try {
        await navigator.share({ files: [file], title: subject, text: body });
        markSent();
        return;
      } catch (err) { if (err.name === "AbortError") return; }
    }
    fallbackMail(blob, name, subject, body);
  };

  function fallbackMail(blob, name, subject, body) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    const mailto = `mailto:${S.emails.map(encodeURIComponent).join(",")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body + "\n\n(PDF bitte anhängen: " + name + ")")}`;
    markSent();
    setTimeout(() => { location.href = mailto; }, 400);
    toast("PDF gespeichert – bitte im Mailprogramm anhängen", 5000);
  }

  // ───────────── Übersicht ─────────────
  let filter = lsGet("ov-filter") || "offen";
  let remoteIdx = null;      // zuletzt geladener Cloud-Index
  const STATUS_CLS = { vorbereitet: "st-prep", "in Prüfung": "st-run", abgeschlossen: "st-done" };
  const RESULT_SHORT = { ok: "abgenommen", nacharbeit: "Nacharbeit", abgelehnt: "nicht abgenommen" };
  const fmtTs = (iso) => iso ? new Date(iso).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";

  async function localChecks() {
    const keys = (await db.keys()).filter((k) => String(k).startsWith("check:"));
    const out = {};
    for (const k of keys) { const c = await db.get(k); if (c && c.id) out[c.id] = c; }
    return out;
  }

  async function renderOverview(refreshRemote = true) {
    const local = await localChecks();
    const cloudOn = gh.ok();
    $("#cloudHint").hidden = cloudOn;
    if (cloudOn && refreshRemote) {
      $("#ovState").textContent = "Lade aus GitHub …";
      try { remoteIdx = (await gh.getIndex()).data.checks || {}; $("#ovState").textContent = ""; }
      catch (err) { $("#ovState").textContent = "⚠ GitHub nicht erreichbar (" + err.message + ") – zeige lokale Daten"; }
    }
    const remote = cloudOn ? remoteIdx || {} : {};
    const ids = new Set([...Object.keys(local), ...Object.keys(remote)]);
    let rows = [...ids].map((id) => {
      const l = local[id], r = remote[id];
      const sum = l && (!r || l.updated >= r.updated) ? summarize(l) : r;
      let sync;
      if (!cloudOn) sync = "local";
      else if (!l) sync = "cloud";
      else if (!r || l.updated > r.updated) sync = l.syncedAt === l.updated ? "ok" : "pending";
      else if (r.updated > l.updated) sync = "newer";
      else sync = "ok";
      return { ...sum, sync };
    });
    // noch nicht hochgeladene lokale Abnahmen nachziehen
    if (cloudOn) rows.filter((x) => x.sync === "pending").forEach((x) => syncCheck(local[x.id]).then(() => { if (document.body.dataset.view === "overview") renderOverview(false); }));

    const q = $("#ovSearch").value.trim().toLowerCase();
    const cnt = { alle: rows.length, offen: rows.filter((x) => x.status !== "abgeschlossen").length, abgeschlossen: rows.filter((x) => x.status === "abgeschlossen").length };
    $$("#ovFilter button").forEach((b) => { b.classList.toggle("active", b.dataset.f === filter); b.querySelector("i").textContent = cnt[b.dataset.f]; });
    if (filter === "offen") rows = rows.filter((x) => x.status !== "abgeschlossen");
    if (filter === "abgeschlossen") rows = rows.filter((x) => x.status === "abgeschlossen");
    if (q) rows = rows.filter((x) => [x.kennzeichen, x.fin, x.lieferant, x.fahrgestell, x.fzNr, x.pruefer, x.sn].join(" ").toLowerCase().includes(q));
    rows.sort((a, b) => (b.updated || "").localeCompare(a.updated || ""));

    const SYNC_TXT = { local: "💾 nur dieses Gerät", cloud: "☁ in GitHub", newer: "☁ neuere Version in GitHub", pending: "⟳ noch nicht hochgeladen", ok: "☁ gespeichert" };
    $("#checkList").innerHTML = rows.length ? rows.map((x) => {
      const cat = CATEGORIES.find((c) => c.id === x.kategorie);
      const pct = x.total ? Math.round((x.done / x.total) * 100) : 0;
      return `<article class="ckcard" data-open="${esc(x.id)}" tabindex="0">
        <div class="ckhead">
          <div class="ckicon">${cat ? cat.icon : "❔"}</div>
          <div class="cktitle"><b>${esc(x.kennzeichen || x.fin || x.fzNr || "Ohne Kennzeichen/FIN")}</b>
            <span>${esc([cat ? cat.name : "Kategorie offen", x.lieferant, x.fahrgestell].filter(Boolean).join(" · "))}</span></div>
          <span class="stbadge ${STATUS_CLS[x.status] || ""}">${esc(x.status)}</span>
        </div>
        <div class="ckbar"><div style="width:${pct}%"></div></div>
        <div class="ckmeta">
          <span>${x.done}/${x.total} geprüft</span>
          ${x.nok ? `<span class="bad">${x.nok} Mängel</span>` : ""}
          ${x.result ? `<span class="res-${x.result}">${RESULT_SHORT[x.result]}</span>` : ""}
          <span>Abnahme ${esc(fmtDate(x.datum))}</span>
          <span class="muted">geändert ${esc(fmtTs(x.updated))}</span>
          <span class="sync sync-${x.sync}">${SYNC_TXT[x.sync]}</span>
          <button class="ghost small ckdel" data-delcheck="${esc(x.id)}" title="Abnahme löschen">🗑</button>
        </div>
      </article>`;
    }).join("") : `<div class="empty">${ids.size ? "Keine Abnahmen für diesen Filter." : "Noch keine Abnahmen. Mit „+ Neue Abnahme“ beginnen – z. B. am PC vorbereiten und später auf dem iPad weiterprüfen."}</div>`;
  }

  async function openCheck(id) {
    const local = await db.get("check:" + id);
    const r = gh.ok() && remoteIdx ? remoteIdx[id] : null;
    let c = local;
    if (gh.ok() && (!local || (r && r.updated > local.updated))) {
      try {
        toast("Lade aus GitHub …", 1500);
        c = await gh.getCheck(id); c.syncedAt = c.updated;
        await db.set("check:" + id, c);
      } catch (err) {
        if (!local) { toast("Laden fehlgeschlagen: " + err.message, 4000); return; }
        toast("GitHub nicht erreichbar – öffne lokale Version", 3500);
      }
    }
    if (!c) return;
    startEditor(c);
  }

  function startEditor(c) {
    S = Object.assign(fresh(), c);
    migrateKeys(S);
    history.replaceState(null, "", "#c=" + S.id);
    $("#sections").innerHTML = "";
    renderCats(); renderTypeFields(); updateBadge();
    setSync(!gh.ok() ? "local" : S.syncedAt === S.updated ? "ok" : "pending");
    showView("editor");
    const done = allItems().some((x) => x.st.s);
    goto(S.sentAt ? 3 : done ? 2 : 1);
    if (gh.ok() && S.syncedAt !== S.updated) scheduleSync(S, 500);
  }

  // Abnahmen aus der ersten Version (Index-Schlüssel "abschnitt:3") auf Text-Schlüssel umstellen
  function migrateKeys(c) {
    for (const k of Object.keys(c.items)) {
      const m = /^([a-z]+):(\d+)$/.exec(k); if (!m) continue;
      const sec = SECTIONS.find((s) => s.id === m[1]), it = sec && sec.items[+m[2]];
      if (it && !c.items[itemKey(sec, it)]) c.items[itemKey(sec, it)] = c.items[k];
      delete c.items[k];
    }
    // Typ-/Seriennummern, die früher als Prüfpunkt erfasst wurden, in die Stammdaten übernehmen
    (window.META_FIELDS || []).forEach((f) => {
      if (!f.from || c.meta[f.id]) return;
      const st = c.items[`${f.from[0]}:h${hash(f.from[1])}`];
      if (st && st.val) c.meta[f.id] = st.val;
    });
  }

  async function goHome() {
    clearTimeout(saveTimer);
    if (S) { await db.set("check:" + S.id, S); if (gh.ok() && S.syncedAt !== S.updated) { clearTimeout(syncTimer); syncCheck(S); } }
    S = null;
    history.replaceState(null, "", location.pathname);
    showView("overview");
    await queue.catch(() => {});   // laufende Synchronisation abwarten, damit die Liste stimmt
    renderOverview();
  }

  $("#btnHome").onclick = goHome;
  $("#btnNewCheck").onclick = async () => {
    const c = fresh(); await db.set("check:" + c.id, c); startEditor(c);
  };
  $("#ovFilter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]"); if (!b) return;
    filter = b.dataset.f; lsSet("ov-filter", filter); renderOverview(false);
  });
  $("#ovSearch").addEventListener("input", () => renderOverview(false));
  $("#btnReload").onclick = () => renderOverview(true);
  $("#checkList").addEventListener("click", async (e) => {
    const d = e.target.closest("[data-delcheck]");
    if (d) {
      e.stopPropagation();
      const id = d.dataset.delcheck;
      const inCloud = gh.ok() && remoteIdx && remoteIdx[id];
      if (!confirm(`Diese Abnahme endgültig löschen?${inCloud ? "\nSie wird auch aus GitHub entfernt (auf allen Geräten)." : ""}\nDas kann nicht rückgängig gemacht werden.`)) return;
      await db.del("check:" + id);
      if (inCloud) {
        try {
          await enqueue(async () => {
            shas = await gh.listShas();
            if (shas[id + ".json"]) await gh.del(`checks/${id}.json`, shas[id + ".json"], "Abnahme gelöscht");
            for (let a = 0; a < 3; a++) {
              const idx = await gh.getIndex(); delete idx.data.checks[id];
              const r = await gh.put("index.json", JSON.stringify(idx.data, null, 1), idx.sha, "Index: gelöscht");
              if (r.ok) break;
            }
          });
        } catch (err) { toast("Aus GitHub löschen fehlgeschlagen: " + err.message, 4000); }
      }
      toast("Abnahme gelöscht"); renderOverview(true); return;
    }
    const o = e.target.closest("[data-open]"); if (o) openCheck(o.dataset.open);
  });
  $("#checkList").addEventListener("keydown", (e) => { const o = e.target.closest("[data-open]"); if (o && e.key === "Enter") openCheck(o.dataset.open); });

  // ───────────── Einstellungen (GitHub-Zugang) ─────────────
  const dlg = $("#settings");
  function openSettings() {
    const c = gh.cfg();
    $("#setRepo").value = c.repo || CFG.dataRepo || "";
    $("#setToken").value = c.token || "";
    $("#setState").textContent = gh.ok() ? "✓ Eingerichtet" : "Noch nicht eingerichtet";
    dlg.showModal();
  }
  $("#btnSettings").onclick = openSettings;
  $("#cloudHint button").onclick = openSettings;
  $("#btnSetClose").onclick = () => dlg.close();
  $("#btnSetSave").onclick = async () => {
    const cfg = { repo: $("#setRepo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, ""), token: $("#setToken").value.trim() };
    if (!cfg.repo || !cfg.token) { $("#setState").textContent = "Bitte Repo und Token eintragen"; return; }
    $("#setState").textContent = "Prüfe Zugang …";
    try {
      await gh.test(cfg);
      lsSet("gh-cfg", JSON.stringify(cfg)); shas = null; remoteIdx = null;
      $("#setState").textContent = "✓ Verbunden";
      setTimeout(() => dlg.close(), 600);
      if (S) scheduleSync(S, 100); else renderOverview(true);
    } catch (err) { $("#setState").textContent = "⚠ " + err.message; }
  };
  $("#btnSetRemove").onclick = () => {
    if (!confirm("GitHub-Zugang auf diesem Gerät entfernen? Gespeicherte Abnahmen bleiben in GitHub erhalten.")) return;
    lsSet("gh-cfg", null); remoteIdx = null; dlg.close(); if (!S) renderOverview(false); else setSync("local");
  };

  // Beim Verlassen/Wechseln der App noch speichern
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && S) { clearTimeout(saveTimer); db.set("check:" + S.id, S); if (gh.ok() && S.syncedAt !== S.updated) { clearTimeout(syncTimer); syncCheck(S); } }
  });
  window.addEventListener("online", () => { if (S && gh.ok()) scheduleSync(S, 500); });

  // ───────────── Start ─────────────
  $("#appVersion").textContent = "v" + (window.APP_VERSION || "?");
  (async () => {
    // Übernahme der Einzel-Abnahme aus der ersten App-Version
    const old = await db.get("abnahme-current");
    if (old && old.meta) {
      const c = Object.assign(fresh(), old, { id: newId(), updated: nowIso() });
      migrateKeys(c);
      const hasData = c.meta.kategorie || c.meta.lieferant || c.meta.fin || Object.keys(c.items).length;
      if (hasData) await db.set("check:" + c.id, c);
      await db.del("abnahme-current");
    }
    const m = /#c=([\w-]+)/.exec(location.hash);
    if (m && (await db.get("check:" + m[1]))) { if (gh.ok()) { try { remoteIdx = (await gh.getIndex()).data.checks; } catch {} } openCheck(m[1]); }
    else { showView("overview"); renderOverview(); }
  })();

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  }
})();
