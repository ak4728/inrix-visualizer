const Core = window.TMCCore;
const CHUNK_BYTES = 8 * 1024 * 1024;
const PALETTE = ["#4fc3d7", "#ff9f43", "#b47cff", "#55bd86", "#ef7d9f"];

const state = {
  store: null,
  routes: [],        // corridors paired by name: one entry per road, one corridor per direction
  corridors: [],     // every corridor, plus a catch-all for TMCs without identification
  allDates: [],
  mode: "corridor",  // "corridor" or "segment"
  panes: [],         // one per chart on screen
  shared: null,      // settings common to all panes for the current filters
  overlayOff: false,
  loading: false,
  pending: { data: [], meta: null }
};

const $ = selector => document.querySelector(selector);
const els = {
  uploadPanel: $("#uploadPanel"), workspace: $("#workspace"), fileInput: $("#fileInput"), dropZone: $("#dropZone"),
  fileName: $("#fileName"), uploadError: $("#uploadError"), progress: $("#progress"), progressBar: $("#progressBar"),
  progressText: $("#progressText"), resetButton: $("#resetButton"), slotData: $("#slotData"), slotMeta: $("#slotMeta"),
  tabs: $("#tabs"), roadSelect: $("#roadSelect"), segmentControl: $("#segmentControl"), segmentSelect: $("#segmentSelect"),
  metricSelect: $("#metricSelect"), dayTypeSelect: $("#dayTypeSelect"), startDate: $("#startDate"), endDate: $("#endDate"),
  stepSelect: $("#stepSelect"), overlayDate: $("#overlayDate"),
  recordCount: $("#recordCount"), dayCount: $("#dayCount"), tmcCount: $("#tmcCount"),
  filterDescription: $("#filterDescription"), panes: $("#panes"),
  sampleButton: $("#sampleButton"), clusterCount: $("#clusterCount"), clusterGrid: $("#clusterGrid")
};

/* ---------- upload ---------- */

els.fileInput.addEventListener("change", event => {
  if (event.target.files.length) addFiles([...event.target.files]);
});
["dragenter", "dragover"].forEach(type => els.dropZone.addEventListener(type, event => {
  event.preventDefault();
  els.dropZone.classList.add("dragging");
}));
["dragleave", "drop"].forEach(type => els.dropZone.addEventListener(type, event => {
  event.preventDefault();
  els.dropZone.classList.remove("dragging");
}));
els.dropZone.addEventListener("drop", event => {
  if (event.dataTransfer.files.length) addFiles([...event.dataTransfer.files]);
});

// The two files can be chosen together or one after the other. Loading starts once the
// data file is here and, if it names TMCs, the identification file is too.
async function addFiles(files) {
  if (state.loading) return;
  els.uploadError.textContent = "";
  const data = [];
  const unknown = [];
  for (const file of files) {
    if (file.name.toLowerCase().endsWith(".json")) { data.push({ file, json: true, needsMeta: false }); continue; }
    const firstLine = (await file.slice(0, 65536).text()).split("\n")[0];
    const { kind, hasTmc } = Core.sniff(firstLine);
    if (kind === "meta") state.pending.meta = file;
    else if (kind === "data") data.push({ file, json: false, needsMeta: hasTmc });
    else unknown.push(file);
  }
  if (data.length) state.pending.data = data;
  els.fileInput.value = "";

  const pending = state.pending;
  if (!pending.data.length && !pending.meta && unknown.length) {
    pending.data = [{ file: unknown[0], json: false, needsMeta: false }]; // let the importer explain what is missing
  }
  const waitingForMeta = pending.data.some(item => item.needsMeta) && !pending.meta;
  showSlots(waitingForMeta);
  if (!pending.data.length) { els.fileName.textContent = "now add the data file"; return; }
  if (waitingForMeta) { els.fileName.textContent = "now add TMC_Identification.csv"; return; }
  await loadPending();
}

// Synthetic data for a fictional road, so the tool can be tried without an INRIX export.
const SAMPLE_OVERLAY = "2026-10-08"; // a day with a made-up northbound incident

els.sampleButton.addEventListener("click", loadSample);

async function loadSample() {
  if (state.loading) return;
  els.uploadError.textContent = "";
  els.sampleButton.disabled = true;
  try {
    const [data, meta] = await Promise.all([
      fetchSample("sample/Sample-Pkwy.csv.gz", "Sample-Pkwy.csv"),
      fetchSample("sample/TMC_Identification.csv", "TMC_Identification.csv")
    ]);
    state.pending = { data: [{ file: data, json: false, needsMeta: true }], meta };
    showSlots(false);
    await loadPending();
    if (!els.workspace.hidden) {
      els.overlayDate.value = SAMPLE_OVERLAY;
      els.overlayDate.dispatchEvent(new Event("change"));
    }
  } catch (error) {
    els.uploadError.textContent = "Could not load the sample data. Check your connection and try again.";
  } finally {
    els.sampleButton.disabled = false;
  }
}

async function fetchSample(url, name) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  let blob = await response.blob();
  // Some servers unzip .gz files in transit, so check the gzip signature rather than the name.
  const [a, b] = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (a === 0x1f && b === 0x8b) blob = await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).blob();
  return new File([blob], name, { type: "text/csv" });
}

function showSlots(metaNeeded) {
  const { data, meta } = state.pending;
  const set = (slot, name, needed) => {
    slot.classList.toggle("ready", Boolean(name));
    slot.classList.toggle("needed", !name && needed);
    slot.querySelector("span").textContent = name || (needed ? "Required: add this file" : "Not selected");
  };
  set(els.slotData, data.map(item => item.file.name).join(", "), Boolean(meta) && !data.length);
  set(els.slotMeta, meta && meta.name, Boolean(metaNeeded));
}

async function loadPending() {
  const { data, meta } = state.pending;
  state.loading = true;
  els.fileName.textContent = "reading…";
  els.dropZone.classList.add("busy");
  els.fileInput.disabled = true;
  showProgress(0, "Reading…");
  try {
    const store = Core.createStore();
    if (meta) Core.parseMeta(await meta.text(), store.meta);
    const totalBytes = data.reduce((sum, item) => sum + item.file.size, 0) || 1;
    let doneBytes = 0;
    for (const { file, json } of data) {
      if (json) Core.ingestJson(store, JSON.parse(await file.text()));
      else await streamCsv(file, store, bytes => showProgress((doneBytes + bytes) / totalBytes, `${store.rows.toLocaleString()} rows read`));
      doneBytes += file.size;
    }
    if (!store.rows) throw new Error("No usable rows found. The file needs a date or timestamp and a numeric travel time or speed.");
    if (meta && ![...store.tmcs.keys()].some(code => store.meta.has(code))) {
      throw new Error("None of the TMC codes in the data file appear in the identification file. Check that the two files come from the same download.");
    }
    state.store = store;
    initializeWorkspace();
  } catch (error) {
    els.uploadError.textContent = error.message || "Could not read this file.";
    clearPending();
  } finally {
    state.loading = false;
    els.progress.hidden = true;
    els.dropZone.classList.remove("busy");
    els.fileInput.disabled = false;
  }
}

function clearPending() {
  state.pending = { data: [], meta: null };
  els.fileName.textContent = "or drop files here";
  showSlots(false);
}

// Reads the file in slices so a multi-gigabyte export never has to fit in memory at once.
async function streamCsv(file, store, onBytes) {
  const ingest = Core.createIngest(store);
  const decoder = new TextDecoder("utf-8");
  for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
    const buffer = await file.slice(offset, offset + CHUNK_BYTES).arrayBuffer();
    ingest.push(decoder.decode(buffer, { stream: true }));
    onBytes(Math.min(offset + CHUNK_BYTES, file.size));
    await new Promise(resolve => setTimeout(resolve)); // let the progress bar repaint
  }
  ingest.push(decoder.decode());
  ingest.end();
}

function showProgress(fraction, text) {
  els.progress.hidden = false;
  els.progressBar.style.width = `${Math.round(fraction * 100)}%`;
  els.progressText.textContent = `${Math.round(fraction * 100)}% · ${text}`;
}

/* ---------- workspace ---------- */

els.resetButton.addEventListener("click", resetApp);
els.tabs.addEventListener("click", event => {
  const button = event.target.closest("button[data-mode]");
  if (button && button.dataset.mode !== state.mode) setMode(button.dataset.mode);
});
els.roadSelect.addEventListener("change", () => { fillSegments(); applyFilters(); });
[els.segmentSelect, els.metricSelect, els.dayTypeSelect, els.startDate, els.endDate, els.stepSelect]
  .forEach(control => control.addEventListener("change", applyFilters));
els.overlayDate.addEventListener("change", () => {
  state.overlayOff = els.overlayDate.value === ""; // remember a deliberate "None"
  renderCharts();
  renderClusters();
});
els.clusterCount.addEventListener("change", () => { computeClusters(); renderCharts(); renderClusters(); });

function initializeWorkspace() {
  const store = state.store;
  const built = Core.buildCorridors(store);
  state.routes = built.routes;
  state.corridors = built.corridors.slice();
  if (built.loose.length) {
    state.corridors.push({ label: built.corridors.length ? "TMCs without identification" : "Uploaded data", tmcs: built.loose, loose: true });
  }
  state.allDates = [...store.dates].sort();
  state.overlayOff = false;

  const minStep = Core.dataStep(store);
  const steps = Core.STEPS.filter(step => step >= minStep);
  els.stepSelect.innerHTML = steps.map(step => `<option value="${step}">${step === 60 ? "1 hour" : step + " min"}</option>`).join("");
  els.stepSelect.value = String(Math.max(15, minStep));

  const first = state.allDates[0], last = state.allDates.at(-1);
  [els.startDate, els.endDate].forEach(input => { input.min = first; input.max = last; });
  els.startDate.value = first;
  els.endDate.value = last;
  els.dayTypeSelect.value = "all";
  els.metricSelect.value = "tt";
  els.overlayDate.innerHTML = "";

  els.recordCount.textContent = store.rows.toLocaleString();
  els.tmcCount.textContent = store.tmcs.size.toLocaleString();
  els.uploadPanel.hidden = true;
  els.workspace.hidden = false;
  els.resetButton.hidden = false;

  // Corridors need the identification file; without it there is only the segment view.
  els.tabs.hidden = !state.routes.length;
  setMode(state.routes.length ? "corridor" : "segment");
}

function setMode(mode) {
  state.mode = mode;
  els.tabs.querySelectorAll("button").forEach(button => {
    const active = button.dataset.mode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", active);
  });
  const options = mode === "corridor"
    ? state.routes.map(route => route.name)
    : state.corridors.map(corridor => corridor.label);
  els.roadSelect.innerHTML = options.map((label, index) => `<option value="${index}">${escapeHtml(label)}</option>`).join("");
  els.segmentControl.hidden = mode === "corridor";
  fillSegments();
  applyFilters();
}

function fillSegments() {
  if (state.mode !== "segment") return;
  const corridor = state.corridors[+els.roadSelect.value];
  els.segmentSelect.innerHTML = corridor.tmcs.map(tmc => {
    const miles = tmc.miles > 0 ? ` · ${tmc.miles.toFixed(2)} mi` : "";
    return `<option value="${escapeHtml(tmc.code)}">${escapeHtml(tmc.label + miles)}</option>`;
  }).join("");
}

// What goes on screen: one pane per direction of the chosen corridor, or one pane for a single TMC.
function paneDefinitions() {
  if (state.mode === "corridor") {
    const route = state.routes[+els.roadSelect.value];
    return route.corridors.map(corridor => ({
      eyebrow: corridor.direction.toUpperCase() || "CORRIDOR",
      title: corridor.label,
      sub: `${corridor.from} → ${corridor.to} · ${corridor.tmcs.length} TMCs · ${corridor.miles.toFixed(2)} mi`,
      segments: corridor.tmcs
    }));
  }
  const corridor = state.corridors[+els.roadSelect.value];
  const tmc = corridor.tmcs.find(item => item.code === els.segmentSelect.value) || corridor.tmcs[0];
  return [{
    eyebrow: corridor.loose ? "SEGMENT" : corridor.label.toUpperCase(),
    title: tmc.label,
    sub: tmc.miles > 0 ? `${tmc.miles.toFixed(2)} mi` : "",
    segments: [tmc]
  }];
}

function applyFilters() {
  if (!state.store) return;
  const definitions = paneDefinitions();

  // Only offer the measures every pane can actually produce.
  const available = { tt: true, speed: true };
  definitions.forEach(definition => {
    const can = Core.metricsAvailable(state.store, definition.segments);
    available.tt = available.tt && can.tt;
    available.speed = available.speed && can.speed;
  });
  [...els.metricSelect.options].forEach(option => { option.disabled = !available[option.value]; });
  if (!available[els.metricSelect.value]) els.metricSelect.value = available.tt ? "tt" : "speed";
  const metric = els.metricSelect.value;

  const dayType = els.dayTypeSelect.value;
  const start = els.startDate.value || state.allDates[0];
  const end = els.endDate.value || state.allDates.at(-1);
  const candidates = state.allDates.filter(date => {
    if (date < start || date > end) return false;
    const day = new Date(date + "T12:00:00").getDay();
    const weekend = day === 0 || day === 6;
    return dayType === "all" || (dayType === "weekend") === weekend;
  });

  const step = +els.stepSelect.value;
  state.shared = {
    step, metric,
    labels: Array.from({ length: 1440 / step }, (_, bin) => Core.binLabel(bin, step)),
    unit: metric === "tt" ? "min" : "mph",
    digits: metric === "tt" ? 2 : 1,
    axisTitle: metric === "tt" ? "Travel time (min)" : "Speed (mph)"
  };

  destroyCharts();
  state.panes = definitions.map(definition => {
    const dates = [], profiles = [];
    Core.dailyProfiles(state.store, definition.segments, candidates, step, metric).forEach((profile, index) => {
      if (profile) { dates.push(candidates[index]); profiles.push(profile); }
    });
    return { ...definition, dates, profiles, stats: Core.summarize(profiles), chart: null, clusterChart: null };
  });

  const shown = candidates.filter(date => state.panes.some(pane => pane.dates.includes(date)));
  const previous = els.overlayDate.value;
  els.overlayDate.innerHTML = '<option value="">None</option>' +
    shown.map(date => `<option value="${date}">${formatDate(date, true)}</option>`).join("");
  if (shown.includes(previous) || (state.overlayOff && previous === "")) els.overlayDate.value = previous;
  else els.overlayDate.value = shown.at(-1) || "";

  els.dayCount.textContent = shown.length.toLocaleString();
  const dayLabel = dayType === "all" ? "All days" : dayType === "weekday" ? "Weekdays" : "Weekends";
  els.filterDescription.textContent = shown.length
    ? `${dayLabel} · ${formatDate(shown[0])} – ${formatDate(shown.at(-1))}`
    : `${dayLabel} · no dates in range`;

  els.panes.classList.toggle("two", state.panes.length === 2);
  els.panes.innerHTML = state.panes.map(pane => `
    <article class="panel chart-card">
      <div class="chart-heading">
        <div>
          <p class="eyebrow">${escapeHtml(pane.eyebrow)}</p>
          <h2>${escapeHtml(pane.title)} · ${metric === "tt" ? "travel time" : "speed"}</h2>
          <p class="chart-sub">${escapeHtml(pane.sub)}</p>
        </div>
        <div class="day-cluster" hidden></div>
      </div>
      <div class="chart-wrap">
        <canvas></canvas>
        <p class="chart-empty" hidden>No data matches these filters.</p>
      </div>
    </article>`).join("");
  [...els.panes.children].forEach((card, index) => {
    state.panes[index].canvas = card.querySelector("canvas");
    state.panes[index].emptyEl = card.querySelector(".chart-empty");
    state.panes[index].dayEl = card.querySelector(".day-cluster");
  });

  computeClusters();
  renderCharts();
  renderClusters();
}

function formatDate(date, withWeekday) {
  const options = { month: "short", day: "numeric", year: "numeric" };
  if (withWeekday) options.weekday = "short";
  return new Date(date + "T12:00:00").toLocaleDateString("en-US", options);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char]));
}

/* ---------- charts ---------- */

function destroyCharts() {
  state.panes.forEach(pane => {
    if (pane.chart) pane.chart.destroy();
    if (pane.clusterChart) pane.clusterChart.destroy();
    pane.chart = pane.clusterChart = null;
  });
}

function overlayValues(pane) {
  const index = pane.dates.indexOf(els.overlayDate.value);
  return index >= 0 ? Array.from(pane.profiles[index], value => (value === value ? value : null)) : [];
}

// Both directions of a corridor share one vertical scale so they can be compared by eye.
function sharedRange(seriesPerPane) {
  let low = Infinity, high = -Infinity;
  seriesPerPane.flat(2).forEach(value => {
    if (value == null) return;
    if (value < low) low = value;
    if (value > high) high = value;
  });
  if (low > high) return {};
  return { min: low, max: high };
}

function renderCharts() {
  const overlay = els.overlayDate.value;
  const overlays = state.panes.map(overlayValues);
  const range = sharedRange(state.panes.map((pane, index) => [pane.stats.p10, pane.stats.p90, pane.stats.mean, overlays[index]]));
  const line = (label, data, color, extra) => ({
    label, data, borderColor: color, backgroundColor: color, borderWidth: 2, pointRadius: 0, tension: .25, ...extra
  });

  state.panes.forEach((pane, index) => {
    if (pane.chart) { pane.chart.destroy(); pane.chart = null; }
    showDayCluster(pane, overlay);
    const empty = !pane.dates.length;
    pane.emptyEl.hidden = !empty;
    pane.canvas.hidden = empty;
    if (empty) return;
    pane.chart = new Chart(pane.canvas, {
      type: "line",
      data: {
        labels: state.shared.labels,
        datasets: [
          line("Average", pane.stats.mean, "#ff9f43"),
          line("10th percentile", pane.stats.p10, "rgba(79,195,215,.65)", { backgroundColor: "rgba(79,195,215,.14)", borderWidth: 1, fill: "+1" }),
          line("90th percentile", pane.stats.p90, "rgba(79,195,215,.65)", { borderWidth: 1 }),
          line(overlay ? formatDate(overlay) : "Selected day", overlays[index], "#b47cff")
        ]
      },
      options: chartOptions(false, range)
    });
  });
}

function chartOptions(showLegend, range) {
  const shared = state.shared;
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { display: showLegend, labels: { boxWidth: 10, color: "#9aa1ac", font: { size: 11 } } },
      tooltip: {
        filter: item => item.parsed.y != null,
        callbacks: { label: context => `${context.dataset.label}: ${context.parsed.y.toFixed(shared.digits)} ${shared.unit}` }
      }
    },
    scales: {
      x: { ticks: { color: "#9aa1ac", maxTicksLimit: 13, maxRotation: 0, autoSkipPadding: 14 }, grid: { color: "rgba(255,255,255,.05)" } },
      y: {
        beginAtZero: false, suggestedMin: range.min, suggestedMax: range.max,
        ticks: { color: "#9aa1ac" },
        grid: { color: "rgba(255,255,255,.07)" },
        title: { display: true, text: shared.axisTitle, color: "#9aa1ac" }
      }
    }
  };
}

/* ---------- clustering ---------- */

// Clustering always follows the current filters, so the selected day's cluster is known
// as soon as a day is picked. Each pane is clustered on its own, since the two directions
// of a corridor have different patterns.
function computeClusters() {
  state.panes.forEach(pane => { pane.clusters = Core.clusterDays(pane.profiles, pane.dates, +els.clusterCount.value); });
}

// The selected day's cluster, shown beside the chart title.
function showDayCluster(pane, overlay) {
  const el = pane.dayEl;
  el.hidden = !overlay || !pane.dates.includes(overlay);
  if (el.hidden) return;
  const cluster = pane.clusters.ok ? pane.clusters.labels.get(overlay) : undefined;
  const pill = cluster !== undefined
    ? `<span class="cluster-pill" style="background:${PALETTE[cluster]}">Cluster ${cluster + 1}</span>`
    : `<span class="cluster-pill none">Not clustered</span>`;
  const note = cluster !== undefined
    ? `avg ${pane.clusters.levels[cluster].toFixed(state.shared.digits)} ${state.shared.unit} · ${pane.clusters.members[cluster].length} days in this cluster`
    : pane.clusters.ok ? "too many gaps that day" : "not enough dates";
  const holiday = Core.holidayName(overlay);
  el.innerHTML = `<small>${formatDate(overlay, true)}${holiday ? " · " + escapeHtml(holiday) : ""}</small>${pill}<small>${note}</small>`;
}

function renderClusters() {
  state.panes.forEach(pane => { if (pane.clusterChart) { pane.clusterChart.destroy(); pane.clusterChart = null; } });
  els.clusterGrid.classList.toggle("two", state.panes.length === 2);

  const shared = state.shared;
  const overlay = els.overlayDate.value;
  const results = state.panes.map(pane => pane.clusters);

  els.clusterGrid.innerHTML = state.panes.map((pane, paneIndex) => {
    const result = results[paneIndex];
    const heading = `<h3>${escapeHtml(pane.title)}</h3>`;
    if (!result.ok) {
      return `<div class="cluster-block">${heading}<div class="cluster-empty">K-means needs at least two dates with a nearly complete day of data. Widen the filters.</div></div>`;
    }
    const cluster = result.labels.get(overlay);
    const assigned = cluster !== undefined;
    const assignment = assigned ? formatDate(overlay, true)
      : !overlay ? "No date selected" : `${formatDate(overlay, true)}: too many gaps to cluster`;
    const items = result.members.map((members, index) => {
      const mix = Core.dayMix(members);
      const share = count => `${count} (${mix.total ? Math.round(100 * count / mix.total) : 0}%)`;
      const holidayList = mix.holidays.map(holiday =>
        `${escapeHtml(holiday.name)}, ${formatDate(holiday.date, true)}`).join("<br>");
      return `<div class="cluster-item${index === cluster ? " active" : ""}" style="border-left:3px solid ${PALETTE[index]}">
        <strong>Cluster ${index + 1}</strong>
        <span>${mix.total} day${mix.total === 1 ? "" : "s"} · avg ${result.levels[index].toFixed(shared.digits)} ${shared.unit}</span>
        <dl class="cluster-mix">
          <div><dt>Weekdays</dt><dd>${share(mix.weekdays)}</dd></div>
          <div><dt>Weekend days</dt><dd>${share(mix.weekends)}</dd></div>
          <div><dt>Holidays</dt><dd>${share(mix.holidays.length)}</dd></div>
        </dl>
        ${holidayList ? `<details class="cluster-holidays"><summary>Show holidays</summary><p>${holidayList}</p></details>` : ""}
      </div>`;
    }).join("");
    const note = result.excluded
      ? `<p class="cluster-note">${result.excluded} date${result.excluded === 1 ? "" : "s"} left out for missing data.</p>` : "";
    return `<div class="cluster-block">${heading}
      <div class="cluster-top">
        <div class="cluster-assignment">
          <span class="cluster-badge" style="background:${assigned ? PALETTE[cluster] : "#3a404a"}">${assigned ? "Cluster " + (cluster + 1) : "—"}</span>
          <div><small>Selected date</small><strong>${escapeHtml(assignment)}</strong></div>
        </div>
        <div class="cluster-list">${items}${note}</div>
      </div>
      <div class="mini-chart"><canvas></canvas></div>
    </div>`;
  }).join("");

  const range = sharedRange(results.map(result => (result.ok ? result.centroids : [])));
  [...els.clusterGrid.children].forEach((block, paneIndex) => {
    const result = results[paneIndex];
    if (!result.ok) return;
    state.panes[paneIndex].clusterChart = new Chart(block.querySelector("canvas"), {
      type: "line",
      data: {
        labels: shared.labels,
        datasets: result.centroids.map((centroid, index) => ({
          label: `Cluster ${index + 1}`, data: centroid, borderColor: PALETTE[index], backgroundColor: PALETTE[index],
          borderWidth: 1.8, pointRadius: 0, tension: .25
        }))
      },
      options: chartOptions(true, range)
    });
  });
}

function resetApp() {
  destroyCharts();
  Object.assign(state, { store: null, routes: [], corridors: [], allDates: [], panes: [], shared: null, overlayOff: false });
  els.panes.innerHTML = "";
  els.clusterGrid.innerHTML = "";
  els.uploadError.textContent = "";
  clearPending();
  els.uploadPanel.hidden = false;
  els.workspace.hidden = true;
  els.resetButton.hidden = true;
}
