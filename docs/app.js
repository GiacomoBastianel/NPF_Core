/* Core day-ahead net positions & exchanges map.
   Reads docs/data/daily.json (built by scripts/build_daily.py) and aggregates any period in the browser. */
(() => {
  "use strict";

  const NAMES = {
    AT: "Austria", BE: "Belgium", CZ: "Czechia", DE_LU: "Germany–Luxembourg", FR: "France",
    HR: "Croatia", HU: "Hungary", NL: "Netherlands", PL: "Poland", RO: "Romania", SI: "Slovenia", SK: "Slovakia",
  };
  const short = (z) => z.replace("_", "-");
  // Diverging scheme: gray midpoint, blue arm = net export, red arm = net import.
  const MID = "#efefef";
  const EXP_ARM = [MID, "#cce3fd", "#84b9f3", "#338ced", "#1b64be", "#0e3d7e"];
  const IMP_ARM = [MID, "#fbd3d3", "#f4a3a3", "#ec6b6b", "#d63a3b", "#9e2223"];
  const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

  // Leave empty for the self-contained background. Paste a free CARTO basemap key here
  // (https://carto.com/basemaps/apikey) to use detailed map tiles instead.
  const CARTO_KEY = "";
  let CONTEXT = null;

  const state = { period: "all", unit: "mw", sel: null, tab: "zones", sortKey: "abs", sortDir: -1, showBorders: true };
  let DATA, GEO, ANCHORS, map, zoneLayer, labelLayer, flowLayer, chart;
  const labelPts = {};
  const zoneShapes = {};

  // ---------- helpers ----------
  const $ = (s) => document.querySelector(s);
  const fmtInt = (v) => Math.round(v).toLocaleString("en-GB");
  function fmtPower(v, signed = true) {
    const s = !signed ? "" : v > 0 ? "+" : v < 0 ? "−" : "";
    const a = Math.abs(v);
    return a >= 1000 ? `${s}${(a / 1000).toFixed(2)} GW` : `${s}${fmtInt(a)} MW`;
  }
  function fmtEnergy(mwh, signed = true) {
    const s = !signed ? "" : mwh > 0 ? "+" : mwh < 0 ? "−" : "";
    const a = Math.abs(mwh);
    return a >= 1e6 ? `${s}${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)} TWh` : `${s}${fmtInt(a / 1e3)} GWh`;
  }
  const pct = (x) => `${Math.round(x * 100)}%`;
  const fmtDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const fmtMonth = (ym) => new Date(ym + "-15T12:00:00").toLocaleDateString("en-GB", { month: "long", year: "numeric" });

  function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
  function mix(a, b, t) {
    const A = hexToRgb(a), B = hexToRgb(b);
    return "#" + A.map((x, i) => Math.round(x + (B[i] - x) * t).toString(16).padStart(2, "0")).join("");
  }
  function divergingColor(t) { // t in [-1, 1]
    const arm = t >= 0 ? EXP_ARM : IMP_ARM;
    const x = Math.min(1, Math.abs(t)) * (arm.length - 1);
    const i = Math.min(arm.length - 2, Math.floor(x));
    return mix(arm[i], arm[i + 1], x - i);
  }
  function niceMax(v) {
    if (v <= 0) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }

  // ---------- periods ----------
  function resolvePeriod(p) {
    const days = DATA.days, n = days.length;
    let i0 = 0, i1 = n - 1, label = "All time";
    const idx = (d) => days.findIndex((x) => x >= d);
    const lastIdx = (d) => { for (let i = n - 1; i >= 0; i--) if (days[i] <= d) return i; return -1; };
    if (p.startsWith("last")) {
      const k = +p.slice(4); i0 = Math.max(0, n - k); label = `Last ${k === 365 ? "12 months" : k + " days"}`;
    } else if (p.startsWith("y")) {
      const y = p.slice(1); i0 = idx(`${y}-01-01`); i1 = lastIdx(`${y}-12-31`); label = y;
    } else if (p.startsWith("m")) {
      const m = p.slice(1); i0 = idx(`${m}-01`); i1 = lastIdx(`${m}-31`); label = fmtMonth(m);
    } else if (p.startsWith("c")) {
      const [a, b] = p.slice(1).split("_"); i0 = idx(a); i1 = lastIdx(b); label = "Custom";
    }
    if (i0 < 0 || i1 < 0 || i1 < i0) { i0 = 0; i1 = n - 1; label = "All time"; }
    return { i0, i1, label, from: days[i0], to: days[i1], ndays: i1 - i0 + 1 };
  }

  function agg(series, i0, i1) {
    let s = 0, d = 0, p = 0, ng = 0, lo = Infinity, hi = -Infinity, nd = 0;
    for (let i = i0; i <= i1; i++) {
      if (series.d[i] == null) continue;
      s += series.s[i]; d += series.d[i]; p += series.p[i]; ng += series.n ? series.n[i] : 0;
      lo = Math.min(lo, series.lo[i]); hi = Math.max(hi, series.hi[i]); nd++;
    }
    if (!d) return null;
    return { mean: s / d, energy: s, hours: d, pos: p / d, neg: ng / d, lo, hi, days: nd };
  }
  const val = (a) => (state.unit === "mw" ? a.mean : a.energy);
  const fmtVal = (a, signed = true) => (state.unit === "mw" ? fmtPower(a.mean, signed) : fmtEnergy(a.energy, signed));

  // ---------- URL state ----------
  function readHash() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get("p")) state.period = h.get("p");
    if (h.get("u") === "twh") state.unit = "twh";
    const s = h.get("s");
    if (s) { const [k, key] = s.split(":"); state.sel = { kind: k === "b" ? "border" : "zone", key }; }
  }
  function writeHash() {
    const h = new URLSearchParams();
    h.set("p", state.period);
    if (state.unit !== "mw") h.set("u", state.unit);
    if (state.sel) h.set("s", (state.sel.kind === "border" ? "b:" : "z:") + state.sel.key);
    if (NPF.hashExtra) for (const [k, v] of Object.entries(NPF.hashExtra())) if (v) h.set(k, v);
    history.replaceState(null, "", "#" + h.toString());
  }

  // ---------- controls ----------
  function buildControls() {
    const years = [...new Set(DATA.days.map((d) => d.slice(0, 4)))];
    const months = [...new Set(DATA.days.map((d) => d.slice(0, 7)))].reverse();
    $("#year").insertAdjacentHTML("beforeend", years.map((y) => `<option value="y${y}">${y}</option>`).join(""));
    $("#month").insertAdjacentHTML("beforeend", months.map((m) => `<option value="m${m}">${fmtMonth(m)}</option>`).join(""));
    $("#from").min = $("#to").min = DATA.days[0];
    $("#from").max = $("#to").max = DATA.days[DATA.days.length - 1];

    document.querySelectorAll("#quick .chip").forEach((b) =>
      b.addEventListener("click", () => setPeriod(b.dataset.p === "all" ? "all" : b.dataset.p)));
    $("#year").addEventListener("change", (e) => e.target.value && setPeriod(e.target.value));
    $("#month").addEventListener("change", (e) => e.target.value && setPeriod(e.target.value));
    $("#apply").addEventListener("click", () => {
      const a = $("#from").value, b = $("#to").value;
      if (a && b) setPeriod(`c${a <= b ? a : b}_${a <= b ? b : a}`);
    });
    document.querySelectorAll(".map-options .seg button").forEach((b) =>
      b.addEventListener("click", () => { state.unit = b.dataset.u; render(); }));
    $("#show-borders").addEventListener("change", (e) => { state.showBorders = e.target.checked; renderFlows(currentRange()); });
    document.querySelectorAll(".table-head .seg button").forEach((b) =>
      b.addEventListener("click", () => { state.tab = b.dataset.t; renderTable(currentRange()); }));
  }
  function setPeriod(p) { state.period = p; render(); }
  function syncControls(r) {
    const p = state.period;
    document.querySelectorAll("#quick .chip").forEach((b) => b.classList.toggle("on", b.dataset.p === p));
    $("#year").value = p.startsWith("y") ? p : "";
    $("#month").value = p.startsWith("m") ? p : "";
    $("#year").parentElement.classList.toggle("on", p.startsWith("y"));
    $("#month").parentElement.classList.toggle("on", p.startsWith("m"));
    $("#from").value = r.from; $("#to").value = r.to;
    $("#apply").classList.toggle("on", p.startsWith("c"));
    document.querySelectorAll(".map-options .seg button").forEach((b) => b.classList.toggle("on", b.dataset.u === state.unit));
    document.querySelectorAll(".table-head .seg button").forEach((b) => b.classList.toggle("on", b.dataset.t === state.tab));
    $("#range-label").textContent =
      `${r.label} · ${fmtDate(r.from)} – ${fmtDate(r.to)} · ${r.ndays.toLocaleString("en-GB")} delivery days`;
  }
  const currentRange = () => resolvePeriod(state.period);

  // ---------- map ----------
  function buildMap() {
    map = L.map("map", { zoomSnap: 0.25, minZoom: 4, maxZoom: 9, attributionControl: true, maxBounds: [[30, -20], [66, 45]] });
    if (CARTO_KEY) {
      // Optional detailed background tiles (free key: https://carto.com/basemaps/apikey)
      const style = dark ? "dark_nolabels" : "light_nolabels";
      L.tileLayer(`https://basemaps.cartocdn.com/rastertiles/${style}/{z}/{x}/{y}{r}.png?key=${CARTO_KEY}`, {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a> · Borders: Natural Earth',
      }).addTo(map);
    } else {
      // Self-contained background: neighbouring countries from Natural Earth, no tile service needed
      map.attributionControl.addAttribution("Borders: Natural Earth");
      if (CONTEXT) L.geoJSON(CONTEXT, { interactive: false,
        style: { weight: 0.8, color: css("--surface"), fillColor: css("--land"), fillOpacity: 1 } }).addTo(map);
    }
    map.createPane("flows"); map.getPane("flows").style.zIndex = 650;
    map.createPane("labels"); map.getPane("labels").style.zIndex = 640;

    zoneLayer = L.geoJSON(GEO, {
      style: () => ({ weight: 1, color: dark ? "#191919" : "#ffffff", fillOpacity: 0.85, fillColor: MID }),
      onEachFeature: (f, layer) => {
        const z = f.properties.zone;
        zoneShapes[z] = layer;
        labelPts[z] = L.latLng(f.properties.label[0], f.properties.label[1]);
        layer.on("click", () => select({ kind: "zone", key: z }));
        layer.on("mouseover", () => layer.setStyle({ weight: 2.5 }));
        layer.on("mouseout", () => layer.setStyle({ weight: isSel("zone", z) ? 2.5 : 1 }));
      },
    }).addTo(map);
    map.fitBounds(zoneLayer.getBounds(), { padding: [10, 10] });
    labelLayer = L.layerGroup().addTo(map);
    flowLayer = L.layerGroup().addTo(map);
    map.on("zoomend", () => requestAnimationFrame(declutter));
    let rt; map.on("resize", () => { clearTimeout(rt); rt = setTimeout(() => renderFlows(currentRange()), 150); });
    map.on("click", (e) => { if (e.originalEvent.target.id === "map" || e.originalEvent.target.classList.contains("leaflet-container")) select(null); });
  }
  const isSel = (kind, key) => state.sel && state.sel.kind === kind && state.sel.key === key;

  function renderZones(r) {
    const aggs = {};
    for (const z of Object.keys(DATA.zones)) { const a = agg(DATA.zones[z], r.i0, r.i1); if (a) aggs[z] = a; }
    const max = niceMax(Math.max(...Object.values(aggs).map((a) => Math.abs(val(a)))));
    labelLayer.clearLayers();
    for (const [z, layer] of Object.entries(zoneShapes)) {
      const a = aggs[z];
      const t = a ? val(a) / max : 0;
      const fill = a ? divergingColor(t) : "#cccccc";
      layer.setStyle({ fillColor: fill, weight: isSel("zone", z) ? 2.5 : 1, color: isSel("zone", z) ? css("--text") : (dark ? "#191919" : "#ffffff") });
      layer.unbindTooltip();
      if (a) layer.bindTooltip(`<b>${NAMES[z] || z}</b><br>${a.mean >= 0 ? "Net export" : "Net import"} ${fmtVal(a, false)}`, { sticky: true });
      const light = Math.abs(t) > 0.6;
      L.marker(labelPts[z], {
        pane: "labels", interactive: false,
        icon: L.divIcon({ className: "", iconSize: [0, 0],
          html: `<div class="zone-label${light ? " light" : ""}">${short(z)}<br><span class="val">${a ? fmtVal(a) : "n/a"}</span></div>` }),
      }).addTo(labelLayer);
    }
    renderLegend(max);
    return aggs;
  }

  function renderLegend(max) {
    const stops = [...IMP_ARM].reverse().concat(EXP_ARM.slice(1));
    const unit = state.unit === "mw" ? (v) => fmtPower(v) : (v) => fmtEnergy(v);
    $("#legend").innerHTML = `
      <div>${state.unit === "mw" ? "Average net position" : "Net energy over the period"}</div>
      <div class="bar" style="background:linear-gradient(90deg,${stops.join(",")})"></div>
      <div class="ticks"><span>${unit(-max)}</span><span>0</span><span>${unit(max)}</span></div>
      <div class="ends"><span>◀ net import</span><span>net export ▶</span></div>
      <div class="hint"></div>`;
  }

  function borderZones(key) { return key.split(">"); }
  function borderAnchor(key) {
    const [a, b] = borderZones(key);
    const an = ANCHORS[`${a}>${b}`] || ANCHORS[`${b}>${a}`];
    if (an) return L.latLng(an.pt[0], an.pt[1]);
    const A = labelPts[a], B = labelPts[b];
    return L.latLng((A.lat + B.lat) / 2, (A.lng + B.lng) / 2);
  }

  function renderFlows(r) {
    flowLayer.clearLayers();
    const aggs = {};
    for (const k of Object.keys(DATA.borders)) { const a = agg(DATA.borders[k], r.i0, r.i1); if (a) aggs[k] = a; }
    const max = Math.max(1, ...Object.values(aggs).map((a) => Math.abs(val(a))));
    const ink = css("--arrow"), halo = css("--halo");
    for (const [k, a] of Object.entries(aggs)) {
      const [za, zb] = borderZones(k);
      if (!labelPts[za] || !labelPts[zb]) continue;
      const v = val(a);
      const p1 = map.project(labelPts[za], 6), p2 = map.project(labelPts[zb], 6);
      let ang = Math.atan2(p2.y - p1.y, p2.x - p1.x) * 180 / Math.PI;
      if (v < 0) ang += 180;
      const sc = Math.max(0.55, Math.min(1, map.getSize().x / 950)); // smaller arrows on small maps
      const w = (1.5 + 7.5 * Math.sqrt(Math.abs(v) / max)) * sc;
      const L2 = 15 * sc, hl = (6 + w) * (0.6 + 0.4 * sc), hw = (4 + w) * (0.6 + 0.4 * sc);
      const sel = isSel("border", k);
      const shaft = `M ${-L2} 0 L ${L2 - hl + 1} 0`;
      const head = `M ${L2} 0 L ${L2 - hl} ${-hw} L ${L2 - hl} ${hw} Z`;
      const svg = `<svg width="80" height="80" viewBox="-40 -40 80 80"><g transform="rotate(${ang.toFixed(1)})">
          <path d="${shaft}" stroke="${halo}" stroke-width="${w + 4}" stroke-linecap="round" fill="none"/>
          <path d="${head}" fill="${halo}" stroke="${halo}" stroke-width="4" stroke-linejoin="round"/>
          <path d="${shaft}" stroke="${sel ? css("--accent") : ink}" stroke-width="${w}" stroke-linecap="round" fill="none"/>
          <path d="${head}" fill="${sel ? css("--accent") : ink}"/>
          <circle class="hit" r="${L2 + 4}" fill="transparent"/></g></svg>`;
      const [from, to] = a.mean >= 0 ? [za, zb] : [zb, za];
      const m = L.marker(borderAnchor(k), {
        pane: "flows",
        icon: L.divIcon({ className: "flow", html: svg, iconSize: [80, 80], iconAnchor: [40, 40] }),
        keyboard: false,
      }).addTo(flowLayer);
      m.bindTooltip(`<b>${short(from)} → ${short(to)}</b><br>${fmtVal(a, false)} on average<br>this direction ${pct(a.mean >= 0 ? a.pos : a.neg)} of the time`, { direction: "top", offset: [0, -14] });
      m.on("click", (e) => { L.DomEvent.stopPropagation(e); select({ kind: "border", key: k }); });
      if (state.showBorders) {
        L.marker(borderAnchor(k), {
          pane: "flows", interactive: false,
          icon: L.divIcon({ className: "", iconSize: [0, 0], iconAnchor: [0, -14],
            html: `<div class="flow-label" data-mag="${Math.abs(v)}">${fmtVal(a, false)}</div>` }),
        }).addTo(flowLayer);
      }
    }
    requestAnimationFrame(declutter);
    return aggs;
  }

  // Move border value labels around their arrow so they don't cover zone labels, arrows or
  // each other; hide the ones that don't fit (they stay available in tooltips and the table).
  function declutter() {
    const R = (e, pad = 1) => { const r = e.getBoundingClientRect(); return { l: r.left - pad, t: r.top - pad, r: r.right + pad, b: r.bottom + pad }; };
    const hit = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
    const arrowBoxes = (k) => [...document.querySelectorAll(".flow .hit")].map((c) => { const r = R(c, 0); return { l: r.l + k, t: r.t + k, r: r.r - k, b: r.b - k }; });
    const placed = arrowBoxes(4);
    // zone labels first: nudge them off the arrows if needed (always shown)
    const zoneOffsets = [[0, 0]];
    for (const rad of [20, 30, 42]) for (let k = 0; k < 8; k++) {
      const t = (k / 8) * 2 * Math.PI; zoneOffsets.push([Math.round(Math.cos(t) * rad * 1.4), Math.round(Math.sin(t) * rad)]);
    }
    document.querySelectorAll(".zone-label").forEach((el) => {
      let best = null;
      for (const [dx, dy] of zoneOffsets) {
        el.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
        const r = R(el);
        if (!placed.some((p) => hit(p, r))) { best = r; break; }
      }
      if (!best) { el.style.transform = "translate(-50%, -50%)"; best = R(el); }
      placed.push(best);
    });
    // border labels may sit a little closer to arrows than zone labels do
    placed.splice(0, document.querySelectorAll(".flow .hit").length, ...arrowBoxes(9));
    const labels = [...document.querySelectorAll(".flow-label")].sort((a, b) => b.dataset.mag - a.dataset.mag);
    // candidate positions: just below the arrow, then rings of growing radius around it
    const offsets = [[0, 0], [0, -40]];
    for (const rad of [30, 42, 56, 70]) for (let k = 0; k < 12; k++) {
      const t = (k / 12) * 2 * Math.PI; offsets.push([Math.round(Math.cos(t) * rad * 1.25), Math.round(Math.sin(t) * rad) - 20]);
    }
    let hidden = 0;
    for (const el of labels) {
      el.style.visibility = "visible";
      let ok = false;
      for (const [dx, dy] of offsets) {
        el.style.transform = `translate(calc(-50% + ${dx}px), ${dy}px)`;
        const r = R(el, 2);
        if (!placed.some((p) => hit(p, r))) { placed.push(r); ok = true; break; }
      }
      if (!ok) { el.style.visibility = "hidden"; hidden++; }
    }
    const hint = $("#legend .hint");
    if (hint) hint.textContent = hidden ? `${hidden} border value${hidden > 1 ? "s" : ""} hidden – zoom in or see the table` : "";
  }

  // ---------- detail panel & chart ----------
  function select(sel) { state.sel = sel; render(); }

  function renderDetail(r) {
    const box = $("#detail");
    if (!state.sel) {
      box.innerHTML = HOWTO; $("#chart-card").hidden = true; return;
    }
    const { kind, key } = state.sel;
    const series = kind === "zone" ? DATA.zones[key] : DATA.borders[key];
    const a = series && agg(series, r.i0, r.i1);
    if (!a) { box.innerHTML = `<button class="back">← How to read</button><p>No data for this selection in the period.</p>`; bindBack(); $("#chart-card").hidden = true; return; }
    if (kind === "zone") {
      const exp = a.mean >= 0;
      box.innerHTML = `<button class="back">← How to read</button>
        <h2>${NAMES[key] || key} (${short(key)})</h2>
        <div class="big-dir">${exp ? "Net exporter" : "Net importer"} on average · ${r.label.toLowerCase() === "custom" ? "custom period" : r.label}</div>
        <div class="stats">
          <div class="stat"><div class="k">Average net position</div><div class="v">${fmtPower(a.mean)}</div></div>
          <div class="stat"><div class="k">Net energy</div><div class="v">${fmtEnergy(a.energy)}</div></div>
          <div class="stat"><div class="k">Time exporting / importing</div><div class="v small">${pct(a.pos)} / ${pct(a.neg)}</div></div>
          <div class="stat"><div class="k">Range of MTU values</div><div class="v small">${fmtPower(a.lo)} … ${fmtPower(a.hi)}</div></div>
        </div>`;
    } else {
      const [za, zb] = borderZones(key);
      const fwd = a.mean >= 0;
      const [from, to] = fwd ? [za, zb] : [zb, za];
      const peakF = Math.max(0, a.hi), peakB = Math.max(0, -a.lo);
      box.innerHTML = `<button class="back">← How to read</button>
        <h2>${short(za)} ⇄ ${short(zb)} border</h2>
        <div class="big-dir">Mostly ${NAMES[from] || from} → ${NAMES[to] || to} · ${r.label.toLowerCase() === "custom" ? "custom period" : r.label}</div>
        <div class="stats">
          <div class="stat"><div class="k">Average net exchange ${short(from)} → ${short(to)}</div><div class="v">${fmtPower(Math.abs(a.mean), false)}</div></div>
          <div class="stat"><div class="k">Net energy ${short(from)} → ${short(to)}</div><div class="v">${fmtEnergy(Math.abs(a.energy), false)}</div></div>
          <div class="stat"><div class="k">Share of time ${short(za)} → ${short(zb)} / ${short(zb)} → ${short(za)}</div><div class="v small">${pct(a.pos)} / ${pct(a.neg)}</div></div>
          <div class="stat"><div class="k">Peak MTU ${short(za)} → ${short(zb)} / ${short(zb)} → ${short(za)}</div><div class="v small">${fmtPower(peakF, false)} / ${fmtPower(peakB, false)}</div></div>
        </div>`;
    }
    bindBack();
    renderChart(r, kind, key, series);
  }
  function bindBack() { const b = $("#detail .back"); if (b) b.addEventListener("click", () => select(null)); }

  function renderChart(r, kind, key, series) {
    const weekly = r.ndays > 400;
    const labels = [], vals = [];
    const step = weekly ? 7 : 1;
    for (let i = r.i0; i <= r.i1; i += step) {
      const a = agg(series, i, Math.min(r.i1, i + step - 1));
      labels.push(DATA.days[i]); vals.push(a ? Math.round(a.mean) : null);
    }
    const [za, zb] = kind === "border" ? borderZones(key) : [key, ""];
    $("#chart-title").textContent = kind === "zone"
      ? `${weekly ? "Weekly" : "Daily"} average net position, MW (positive = export)`
      : `${weekly ? "Weekly" : "Daily"} average exchange, MW (positive = ${short(za)} → ${short(zb)})`;
    $("#chart-card").hidden = false;
    const color = css("--exp"), grid = css("--border"), text = css("--text-2");
    const cfg = {
      type: "line",
      data: { labels, datasets: [{ data: vals, borderColor: color, borderWidth: 2, pointRadius: 0, pointHoverRadius: 4,
        spanGaps: false, tension: 0.15, fill: { target: { value: 0 }, above: color + "22", below: css("--imp") + "22" } }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: { legend: { display: false },
          tooltip: { callbacks: { title: (it) => (weekly ? "Week of " : "") + fmtDate(it[0].label), label: (it) => fmtPower(it.parsed.y) } } },
        scales: {
          x: { ticks: { color: text, maxTicksLimit: 6, callback: function (v) { return fmtDate(this.getLabelForValue(v)); } }, grid: { display: false } },
          y: { ticks: { color: text, callback: (v) => fmtInt(v) }, grid: { color: (c) => (c.tick.value === 0 ? text : grid) } },
        },
      },
    };
    if (chart) chart.destroy();
    chart = new Chart($("#chart"), cfg);
  }

  // ---------- table ----------
  function renderTable(r) {
    const tab = state.tab;
    const rows = [];
    if (tab === "zones") {
      for (const z of Object.keys(DATA.zones)) {
        const a = agg(DATA.zones[z], r.i0, r.i1); if (!a) continue;
        rows.push({ key: z, kind: "zone", name: short(z), v: val(a), a, share: a.mean >= 0 ? a.pos : a.neg, dir: a.mean >= 0 ? "export" : "import" });
      }
    } else {
      for (const k of Object.keys(DATA.borders)) {
        const a = agg(DATA.borders[k], r.i0, r.i1); if (!a) continue;
        const [za, zb] = borderZones(k);
        const [f, t] = a.mean >= 0 ? [za, zb] : [zb, za];
        rows.push({ key: k, kind: "border", name: `${short(f)} → ${short(t)}`, v: Math.abs(val(a)), a, share: a.mean >= 0 ? a.pos : a.neg });
      }
    }
    const { sortKey, sortDir } = state;
    rows.sort((x, y) => {
      const g = { name: (o) => o.name, v: (o) => o.v, abs: (o) => Math.abs(o.v), share: (o) => o.share }[sortKey];
      const A = g(x), B = g(y);
      return (A > B ? 1 : A < B ? -1 : 0) * sortDir;
    });
    const unitH = state.unit === "mw" ? "Avg" : "Energy";
    const head = tab === "zones"
      ? `<tr><th data-k="name">Zone</th><th data-k="v">${unitH}</th><th data-k="share">Time in that direction</th></tr>`
      : `<tr><th data-k="name">Prevailing direction</th><th data-k="v">${unitH}</th><th data-k="share">Time in that direction</th></tr>`;
    const body = rows.map((o) => `<tr data-key="${o.key}" data-kind="${o.kind}" class="${isSel(o.kind, o.key) ? "sel" : ""}">
        <td>${o.name}${o.dir ? ` <span style="color:var(--text-2)">${o.dir}</span>` : ""}</td>
        <td>${tab === "zones" ? fmtVal(o.a) : fmtVal(o.a, false).replace("−", "")}</td><td>${pct(o.share)}</td></tr>`).join("");
    const t = $("#table");
    t.innerHTML = `<thead>${head}</thead><tbody>${body}</tbody>`;
    t.querySelectorAll("th").forEach((th) => th.addEventListener("click", () => {
      const k = th.dataset.k; state.sortDir = state.sortKey === k ? -state.sortDir : (k === "name" ? 1 : -1); state.sortKey = k; renderTable(r);
    }));
    t.querySelectorAll("tbody tr").forEach((tr) => tr.addEventListener("click", () => select({ kind: tr.dataset.kind, key: tr.dataset.key })));
  }

  // ---------- main ----------
  let HOWTO = "";
  function render() {
    const r = currentRange();
    syncControls(r);
    renderZones(r);
    renderFlows(r);
    renderDetail(r);
    renderTable(r);
    writeHash();
    if (NPF.onRender) NPF.onRender(r);
  }
  // Small API shared with domains.js
  const NPF = window.NPF = {
    names: NAMES, short, fmtPower, fmtDate, css,
    data: () => DATA,
    range: () => currentRange(),
    hashExtra: null, onRender: null,
    invalidateMap: () => map && map.invalidateSize(),
  };

  async function init() {
    HOWTO = $("#detail").innerHTML;
    const get = (u) => fetch(u, { cache: "no-cache" }).then((x) => { if (!x.ok) throw new Error(u + " " + x.status); return x.json(); });
    try {
      [DATA, GEO, ANCHORS, CONTEXT] = await Promise.all([get("data/daily.json"), get("data/core_zones.geojson"),
        get("data/border_anchors.json"), CARTO_KEY ? null : get("data/context.geojson").catch(() => null)]);
    } catch (e) {
      $("#range-label").textContent = "Could not load data (" + e.message + "). Has the GitHub Action run yet?";
      return;
    }
    readHash();
    if (state.sel && !(state.sel.kind === "zone" ? DATA.zones : DATA.borders)[state.sel.key]) state.sel = null;
    if (window.innerWidth < 600 && !location.hash.includes("p=")) { state.showBorders = false; $("#show-borders").checked = false; }
    $("#generated").textContent = `Last update ${DATA.generated.replace("T", " ").replace("Z", " UTC")}.`;
    buildControls();
    buildMap();
    if (NPF.init) NPF.init();
    render();
  }
  NPF.writeHash = () => writeHash();
  init();
})();
