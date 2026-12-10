/* 2D view: for each selected border A–B, hourly net positions of A (x) and B (y) as points.
   The flow-based domain slice is switched off for now (SHOW_DOMAINS); set it to true and re-enable the
   domain step in .github/workflows/update-data.yml to bring it back. Uses window.NPF from app.js. */
(() => {
  "use strict";
  const NPF = window.NPF;
  const $ = (s) => document.querySelector(s);
  const CORE = ["AT", "BE", "CZ", "DE_LU", "FR", "HR", "HU", "NL", "PL", "RO", "SI", "SK"];
  const hubOf = (z) => (z === "DE_LU" ? "DE" : z);
  const SHOW_DOMAINS = false;

  const st = { view: "map", borders: null, pts: "period", mtu: null, show: true };
  let HOURLY = null, INDEX = null, loading = null;
  const dayCache = {};
  let plots = [];

  // ---------- formatting ----------
  const fmtAxis = (v) => {
    const a = Math.abs(v);
    if (a >= 1000) return `${v < 0 ? "−" : ""}${+(a / 1000).toFixed(a % 1000 ? 1 : 0)} GW`;
    return `${v < 0 ? "−" : ""}${Math.round(a)} MW`;
  };
  const fmtLocal = (d) => d.toLocaleString("en-GB", { timeZone: "Europe/Brussels", day: "numeric", month: "short",
    year: "numeric", hour: "2-digit", minute: "2-digit" });
  const hourLabel = (iso) => new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Europe/Brussels", hour: "2-digit", minute: "2-digit" });

  // ---------- state in URL ----------
  function readHash() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get("v") === "dom") st.view = "dom";
    if (h.get("b")) st.borders = h.get("b").split(",").filter(Boolean);
    if (h.get("pts") === "all") st.pts = "all";
    if (h.get("mtu")) st.mtu = h.get("mtu");
    if (h.get("dom") === "0") st.show = false;
  }
  NPF.hashExtra = () => st.view !== "dom" ? {} : {
    v: "dom", b: (st.borders || []).join(","), pts: st.pts === "all" ? "all" : "",
    mtu: SHOW_DOMAINS ? st.mtu || "" : "", dom: SHOW_DOMAINS && !st.show ? "0" : "",
  };

  // ---------- data ----------
  async function ensureData() {
    if (HOURLY) return;
    if (!loading) {
      const get = (u) => fetch(u, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      loading = Promise.all([get("data/np_hourly.json"), SHOW_DOMAINS ? get("data/domains/index.json") : null]).then(([h, i]) => {
        HOURLY = h; INDEX = i && i.days && i.days.length ? i : null;
      });
    }
    await loading;
  }
  async function getMtu(iso) {
    if (!iso || !INDEX) return null;
    const entry = INDEX.days.find((d) => d.mtus.includes(iso));
    if (!entry) return null;
    if (!dayCache[entry.day]) {
      dayCache[entry.day] = fetch(`data/domains/${entry.day}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    }
    const day = await dayCache[entry.day];
    if (!day) return null;
    const m = day.mtus.find((x) => x.t === iso);
    return m ? { ...m, names: day.names } : null;
  }
  const allMtus = () => (INDEX ? INDEX.days.flatMap((d) => d.mtus) : []);

  // ---------- geometry: 2D slice of the domain ----------
  // Constraint: sum_h ptdf_h * np_h <= ram. In the plane (x = NP_A, y = NP_B) with all other hubs at the
  // market result and the change dx + dy offset equally by the other Core zones, it becomes
  // (pA - pbar) x + (pB - pbar) y <= ram - sum_h ptdf_h np*_h + (pA - pbar) np*_A + (pB - pbar) np*_B.
  function slice(m, za, zb) {
    const hubs = m.hubs, iA = hubs.indexOf(hubOf(za)), iB = hubs.indexOf(hubOf(zb));
    if (iA < 0 || iB < 0) return null;
    const others = CORE.filter((z) => z !== za && z !== zb).map((z) => hubs.indexOf(hubOf(z))).filter((i) => i >= 0);
    const x0 = m.np[iA], y0 = m.np[iB];
    const lines = [];
    for (const row of m.c) {
      const ram = row[0], p = row.slice(1, 1 + hubs.length), name = m.names[row[1 + hubs.length]];
      let flow = 0; for (let k = 0; k < hubs.length; k++) flow += p[k] * m.np[k];
      let pbar = 0; for (const k of others) pbar += p[k]; pbar /= others.length || 1;
      const a = p[iA] - pbar, b = p[iB] - pbar;
      if (Math.abs(a) + Math.abs(b) < 1e-6) continue;
      lines.push({ a, b, c: ram - flow + a * x0 + b * y0, name });
    }
    const R = 60000;
    let poly = [[x0 - R, y0 - R], [x0 + R, y0 - R], [x0 + R, y0 + R], [x0 - R, y0 + R]];
    for (const L of lines) {
      const out = [], f = (p) => L.a * p[0] + L.b * p[1] - L.c;
      for (let i = 0; i < poly.length; i++) {
        const P = poly[i], Q = poly[(i + 1) % poly.length], fp = f(P), fq = f(Q);
        if (fp <= 0) out.push(P);
        if ((fp < 0 && fq > 0) || (fp > 0 && fq < 0)) { const t = fp / (fp - fq); out.push([P[0] + t * (Q[0] - P[0]), P[1] + t * (Q[1] - P[1])]); }
      }
      poly = out; if (!poly.length) break;
    }
    // label every edge with the constraint it lies on
    const edges = [];
    for (let i = 0; i < poly.length; i++) {
      const P = poly[i], Q = poly[(i + 1) % poly.length];
      let best = null, bd = Infinity;
      for (const L of lines) {
        const n = Math.hypot(L.a, L.b), d = Math.abs(L.a * P[0] + L.b * P[1] - L.c) / n + Math.abs(L.a * Q[0] + L.b * Q[1] - L.c) / n;
        if (d < bd) { bd = d; best = L; }
      }
      const len = Math.hypot(Q[0] - P[0], Q[1] - P[1]);
      if (best && bd < 1) edges.push({ P, Q, name: best.name, len });
    }
    return { poly, edges, x0, y0, inside: lines.every((L) => L.a * x0 + L.b * y0 <= L.c + 1) };
  }

  // ---------- points ----------
  function pointRange() {
    if (st.pts === "all" || !HOURLY) return [0, HOURLY ? HOURLY.zones.AT.length - 1 : -1];
    const r = NPF.range(), ds = HOURLY.dayStart;
    const i0 = ds[r.i0] ?? 0, i1 = r.i1 + 1 < ds.length ? ds[r.i1 + 1] - 1 : HOURLY.zones.AT.length - 1;
    return [Math.max(0, i0), i1];
  }

  // ---------- plotting ----------
  function niceTicks(lo, hi, n = 5) {
    const span = hi - lo, step0 = span / n, p = Math.pow(10, Math.floor(Math.log10(step0)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= step0) || 10 * p;
    const out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v));
    return out;
  }

  function drawPlot(pl) {
    const { canvas, xs, ys, sl, za, zb } = pl;
    const dpr = window.devicePixelRatio || 1, W = canvas.clientWidth, H = Math.round(W * 0.82);
    canvas.style.height = H + "px"; canvas.width = W * dpr; canvas.height = H * dpr;
    const g = canvas.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const M = { l: 70, r: 10, t: 8, b: 40 };
    // ranges: points + market point, extended a little towards the domain
    let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    for (let i = 0; i < xs.length; i++) { const x = xs[i], y = ys[i]; if (x < xmin) xmin = x; if (x > xmax) xmax = x; if (y < ymin) ymin = y; if (y > ymax) ymax = y; }
    if (sl) { xmin = Math.min(xmin, sl.x0); xmax = Math.max(xmax, sl.x0); ymin = Math.min(ymin, sl.y0); ymax = Math.max(ymax, sl.y0); }
    if (!isFinite(xmin)) { xmin = -1000; xmax = 1000; ymin = -1000; ymax = 1000; }
    const ext = (lo, hi, dlo, dhi) => { const s = Math.max(hi - lo, 200); return [Math.max(Math.min(lo, dlo), lo - 0.35 * s), Math.min(Math.max(hi, dhi), hi + 0.35 * s)]; };
    if (sl && st.show && sl.poly.length) {
      const px = sl.poly.map((p) => p[0]), py = sl.poly.map((p) => p[1]);
      [xmin, xmax] = ext(xmin, xmax, Math.min(...px), Math.max(...px));
      [ymin, ymax] = ext(ymin, ymax, Math.min(...py), Math.max(...py));
    }
    const padx = (xmax - xmin) * 0.06 || 100, pady = (ymax - ymin) * 0.06 || 100;
    xmin -= padx; xmax += padx; ymin -= pady; ymax += pady;
    const X = (v) => M.l + (v - xmin) / (xmax - xmin) * (W - M.l - M.r);
    const Y = (v) => H - M.b - (v - ymin) / (ymax - ymin) * (H - M.t - M.b);
    pl.X = X; pl.Y = Y; pl.inv = { xmin, xmax, ymin, ymax, M, W, H };

    const text2 = NPF.css("--text-2"), border = NPF.css("--border"), text = NPF.css("--text"), accent = NPF.css("--accent"), surf = NPF.css("--surface");
    g.font = "11px system-ui, sans-serif"; g.fillStyle = text2; g.strokeStyle = border; g.lineWidth = 1;
    // grid + ticks
    for (const v of niceTicks(xmin, xmax)) { const x = Math.round(X(v)) + 0.5; g.strokeStyle = v === 0 ? text2 : border; g.beginPath(); g.moveTo(x, M.t); g.lineTo(x, H - M.b); g.stroke(); g.textAlign = "center"; g.fillText(fmtAxis(v), x, H - M.b + 14); }
    for (const v of niceTicks(ymin, ymax)) { const y = Math.round(Y(v)) + 0.5; g.strokeStyle = v === 0 ? text2 : border; g.beginPath(); g.moveTo(M.l, y); g.lineTo(W - M.r, y); g.stroke(); g.textAlign = "right"; g.fillText(fmtAxis(v), M.l - 6, y + 4); }
    g.textAlign = "center"; g.fillStyle = text;
    g.fillText(`Net position ${NPF.short(za)}  (→ export)`, M.l + (W - M.l - M.r) / 2, H - 6);
    g.save(); g.translate(11, M.t + (H - M.t - M.b) / 2); g.rotate(-Math.PI / 2); g.fillText(`Net position ${NPF.short(zb)}  (→ export)`, 0, 0); g.restore();

    g.save(); g.beginPath(); g.rect(M.l, M.t, W - M.l - M.r, H - M.t - M.b); g.clip();
    // domain
    if (sl && st.show && sl.poly.length > 2) {
      g.beginPath(); sl.poly.forEach((p, i) => (i ? g.lineTo(X(p[0]), Y(p[1])) : g.moveTo(X(p[0]), Y(p[1])))); g.closePath();
      g.globalAlpha = 0.14; g.fillStyle = accent; g.fill(); g.globalAlpha = 1; g.strokeStyle = accent; g.lineWidth = 1.5; g.stroke();
    }
    // points
    const n = xs.length, alpha = Math.max(0.05, Math.min(0.6, 2500 / Math.max(1, n)));
    g.fillStyle = text2; g.globalAlpha = alpha;
    for (let i = 0; i < n; i++) g.fillRect(X(xs[i]) - 1.2, Y(ys[i]) - 1.2, 2.4, 2.4);
    g.globalAlpha = 1;
    // highlighted point (hover) and market point
    if (pl.hi != null) { g.fillStyle = accent; g.beginPath(); g.arc(X(xs[pl.hi]), Y(ys[pl.hi]), 4, 0, 7); g.fill(); }
    if (pl.hiEdge) { g.strokeStyle = accent; g.lineWidth = 3.5; g.beginPath(); g.moveTo(X(pl.hiEdge.P[0]), Y(pl.hiEdge.P[1])); g.lineTo(X(pl.hiEdge.Q[0]), Y(pl.hiEdge.Q[1])); g.stroke(); }
    if (sl) { g.fillStyle = text; g.strokeStyle = surf; g.lineWidth = 2; g.beginPath(); g.arc(X(sl.x0), Y(sl.y0), 5, 0, 7); g.fill(); g.stroke(); }
    g.restore();
  }

  function hover(pl, e) {
    const rect = pl.canvas.getBoundingClientRect(), mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const tip = $("#dom-tip");
    let best = -1, bd = 49;
    for (let i = 0; i < pl.xs.length; i++) { const dx = pl.X(pl.xs[i]) - mx, dy = pl.Y(pl.ys[i]) - my, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = i; } }
    let html = "", edge = null;
    if (best >= 0) {
      const t = new Date(Date.parse(HOURLY.start) + pl.idx[best] * 3600e3);
      html = `<b>${fmtLocal(t)}</b><br>${NPF.short(pl.za)} ${NPF.fmtPower(pl.xs[best])}<br>${NPF.short(pl.zb)} ${NPF.fmtPower(pl.ys[best])}`;
    } else if (pl.sl && st.show) {
      let ed = 6;
      for (const E of pl.sl.edges) {
        const ax = pl.X(E.P[0]), ay = pl.Y(E.P[1]), bx = pl.X(E.Q[0]), by = pl.Y(E.Q[1]);
        const L2 = (bx - ax) ** 2 + (by - ay) ** 2; if (!L2) continue;
        const t = Math.max(0, Math.min(1, ((mx - ax) * (bx - ax) + (my - ay) * (by - ay)) / L2));
        const d = Math.hypot(ax + t * (bx - ax) - mx, ay + t * (by - ay) - my);
        if (d < ed) { ed = d; edge = E; }
      }
      if (edge) html = `<b>Limiting CNEC</b><br>${edge.name}`;
      else if (Math.hypot(pl.X(pl.sl.x0) - mx, pl.Y(pl.sl.y0) - my) < 8) html = `<b>Market result ${fmtLocal(new Date(st.mtu))}</b><br>${NPF.short(pl.za)} ${NPF.fmtPower(pl.sl.x0)}<br>${NPF.short(pl.zb)} ${NPF.fmtPower(pl.sl.y0)}`;
    }
    const nh = best >= 0 ? best : null;
    if (nh !== pl.hi || edge !== pl.hiEdge) { pl.hi = nh; pl.hiEdge = edge; drawPlot(pl); }
    if (html) { tip.innerHTML = html; tip.hidden = false; tip.style.left = Math.min(window.innerWidth - 370, e.clientX + 14) + "px"; tip.style.top = (e.clientY + 14) + "px"; }
    else tip.hidden = true;
  }

  // quadrant shares: how often each zone exports/imports at the same time
  function stats(xs, ys, za, zb) {
    const n = xs.length; if (!n) return "";
    let ee = 0, ei = 0, ie = 0, ii = 0;
    for (let i = 0; i < n; i++) { const a = xs[i] >= 0, b = ys[i] >= 0; if (a && b) ee++; else if (a) ei++; else if (b) ie++; else ii++; }
    const p = (k) => `${Math.round((k / n) * 100)}%`, A = NPF.short(za), B = NPF.short(zb);
    return `<table class="quad"><tr><td></td><th>${B} exports</th><th>${B} imports</th></tr>
      <tr><th>${A} exports</th><td>${p(ee)}</td><td>${p(ei)}</td></tr>
      <tr><th>${A} imports</th><td>${p(ie)}</td><td>${p(ii)}</td></tr></table>`;
  }

  // ---------- UI ----------
  function buildSide() {
    const D = NPF.data(), r0 = { i0: 0, i1: D.days.length - 1 };
    const keys = Object.keys(D.borders).sort();
    const avg = (k) => { const s = D.borders[k]; let S = 0, H = 0; for (let i = r0.i0; i <= r0.i1; i++) if (s.d[i] != null) { S += s.s[i]; H += s.d[i]; } return H ? S / H : 0; };
    if (!st.borders) st.borders = keys.slice().sort((a, b) => Math.abs(avg(b)) - Math.abs(avg(a))).slice(0, 4);
    st.borders = keys.filter((k) => st.borders.includes(k)); // keep plots in list order
    $("#dom-borders").innerHTML = keys.map((k) => {
      const [a, b] = k.split(">");
      return `<li><label><span><input type="checkbox" value="${k}" ${st.borders.includes(k) ? "checked" : ""}> ${NPF.short(a)} ⇄ ${NPF.short(b)}</span></label></li>`;
    }).join("");
    $("#dom-borders").addEventListener("change", () => {
      st.borders = [...document.querySelectorAll("#dom-borders input:checked")].map((i) => i.value); refresh();
    });
    $("#dom-all").addEventListener("click", () => { document.querySelectorAll("#dom-borders input").forEach((i) => (i.checked = true)); st.borders = keys.slice(); refresh(); });
    $("#dom-none").addEventListener("click", () => { document.querySelectorAll("#dom-borders input").forEach((i) => (i.checked = false)); st.borders = []; refresh(); });
  }

  function buildMtuPicker() {
    const list = allMtus();
    if (!list.length) { $("#dom-day").innerHTML = "<option>not downloaded yet</option>"; $("#dom-day").disabled = $("#dom-hour").disabled = true; return; }
    if (!st.mtu || !list.includes(st.mtu)) st.mtu = list[list.length - 1];
    $("#dom-day").innerHTML = INDEX.days.slice().reverse().map((d) => `<option value="${d.day}">${NPF.fmtDate(d.day)}</option>`).join("");
    const fillHours = () => {
      const d = INDEX.days.find((x) => x.day === $("#dom-day").value);
      $("#dom-hour").innerHTML = d.mtus.map((m) => `<option value="${m}">${hourLabel(m)}</option>`).join("");
    };
    const sync = () => {
      const d = INDEX.days.find((x) => x.mtus.includes(st.mtu));
      $("#dom-day").value = d.day; fillHours(); $("#dom-hour").value = st.mtu;
      const i = list.indexOf(st.mtu); $("#dom-prev").disabled = i <= 0; $("#dom-next").disabled = i >= list.length - 1;
    };
    $("#dom-day").addEventListener("change", () => { fillHours(); const d = INDEX.days.find((x) => x.day === $("#dom-day").value); const hh = hourLabel(st.mtu); st.mtu = d.mtus.find((m) => hourLabel(m) === hh) || d.mtus[0]; sync(); refresh(); });
    $("#dom-hour").addEventListener("change", () => { st.mtu = $("#dom-hour").value; sync(); refresh(); });
    $("#dom-prev").addEventListener("click", () => { const i = list.indexOf(st.mtu); if (i > 0) { st.mtu = list[i - 1]; sync(); refresh(); } });
    $("#dom-next").addEventListener("click", () => { const i = list.indexOf(st.mtu); if (i < list.length - 1) { st.mtu = list[i + 1]; sync(); refresh(); } });
    sync();
  }

  let token = 0;
  async function refresh() {
    if (st.view !== "dom") return;
    NPF.writeHash();
    const my = ++token;
    await ensureData();
    const m = SHOW_DOMAINS ? await getMtu(st.mtu) : null;
    if (my !== token) return;
    const grid = $("#dom-grid");
    if (!HOURLY) { grid.innerHTML = `<p class="dom-empty">Hourly net positions are not available yet – the GitHub Action builds them.</p>`; return; }
    const [h0, h1] = pointRange();
    $("#dom-count").textContent = `${(h1 - h0 + 1).toLocaleString("en-GB")} hours` + (st.pts === "period" ? ` · ${NPF.range().label}` : " · all history");
    if (!st.borders.length) { grid.innerHTML = `<p class="dom-empty">Tick one or more borders on the left.</p>`; plots = []; return; }
    grid.innerHTML = st.borders.map((k, i) => {
      const [a, b] = k.split(">");
      return `<div class="dom-card"><div class="dom-card-head"><h3>${NPF.short(a)} ⇄ ${NPF.short(b)}</h3><p class="sub" id="dc-sub-${i}"></p></div>
        <canvas id="dc-${i}"></canvas><div class="dom-lim" id="dc-lim-${i}"></div></div>`;
    }).join("");
    plots = st.borders.map((k, i) => {
      const [za, zb] = k.split(">");
      const xa = HOURLY.zones[za] || [], yb = HOURLY.zones[zb] || [];
      const xs = [], ys = [], idx = [];
      for (let h = h0; h <= h1; h++) { const x = xa[h], y = yb[h]; if (x != null && y != null) { xs.push(x); ys.push(y); idx.push(h); } }
      const sl = m ? slice(m, za, zb) : null;
      const pl = { canvas: $(`#dc-${i}`), xs, ys, idx, sl, za, zb, hi: null, hiEdge: null };
      const sub = $(`#dc-sub-${i}`);
      sub.textContent = !SHOW_DOMAINS ? `${xs.length.toLocaleString("en-GB")} hours` : m ? `Domain ${fmtLocal(new Date(st.mtu))}` : (INDEX ? "No domain for this MTU" : "");
      const lim = $(`#dc-lim-${i}`);
      if (!SHOW_DOMAINS) lim.innerHTML = stats(xs, ys, za, zb);
      else if (sl && st.show && sl.edges.length) {
        const byName = new Map(); for (const E of sl.edges) byName.set(E.name, Math.max(byName.get(E.name) || 0, E.len));
        const top = [...byName.entries()].sort((p, q) => q[1] - p[1]).slice(0, 4).map(([n]) => `<li title="${n}">${n}</li>`).join("");
        lim.innerHTML = `Limiting CNECs in this plane:<ol>${top}</ol>` + (sl.inside ? "" : `<p>Note: the market result lies outside this slice.</p>`);
      } else if (sl && st.show && !sl.poly.length) lim.textContent = "The domain slice is empty in this plane.";
      else lim.textContent = "";
      pl.canvas.addEventListener("mousemove", (e) => hover(pl, e));
      pl.canvas.addEventListener("mouseleave", () => { $("#dom-tip").hidden = true; if (pl.hi != null || pl.hiEdge) { pl.hi = null; pl.hiEdge = null; drawPlot(pl); } });
      return pl;
    });
    plots.forEach(drawPlot);
  }

  function setView(v) {
    st.view = v;
    document.body.classList.toggle("dom", v === "dom");
    $("#dom-view").hidden = v !== "dom";
    document.querySelectorAll(".views button").forEach((b) => b.classList.toggle("on", b.dataset.v === v));
    if (v === "dom") { setup().then(refresh); } else { NPF.writeHash(); setTimeout(NPF.invalidateMap, 50); }
  }

  let setupDone = null;
  function setup() {
    if (!setupDone) setupDone = (async () => {
      await ensureData();
      buildSide();
      if (SHOW_DOMAINS) {
        buildMtuPicker();
        $("#dom-show").checked = st.show;
        $("#dom-show").addEventListener("change", (e) => { st.show = e.target.checked; refresh(); });
      }
      document.querySelectorAll("[data-pts]").forEach((b) => {
        b.classList.toggle("on", b.dataset.pts === st.pts);
        b.addEventListener("click", () => { st.pts = b.dataset.pts; document.querySelectorAll("[data-pts]").forEach((x) => x.classList.toggle("on", x === b)); refresh(); });
      });
      let rt; window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => plots.forEach(drawPlot), 150); });
    })();
    return setupDone;
  }

  NPF.init = () => {
    readHash();
    document.querySelectorAll(".views button").forEach((b) => b.addEventListener("click", () => setView(b.dataset.v)));
    if (st.view === "dom") setView("dom");
  };
  NPF.onRender = () => { if (st.view === "dom" && setupDone) refresh(); };
})();
