/*
 * Data core for the TMC Travel Time Visualizer.
 * No DOM access here, so the same code runs in the browser and in Node (see tests/).
 *
 * Rows are never kept in memory. Each row is folded into 5-minute bins per TMC per
 * day, which is what lets a multi-gigabyte, 1-minute INRIX export load in a browser tab.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TMCCore = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const BIN_MIN = 5;
  const BINS = 1440 / BIN_MIN;
  const STEPS = [5, 15, 30, 60];
  const MIN_COVERAGE = 0.8;

  /* ---------- store ---------- */

  function createStore() {
    return {
      tmcs: new Map(),            // tmc -> Map(date -> day bins)
      dates: new Set(),
      meta: new Map(),            // tmc -> { road, direction, intersection, miles, order, start, end }
      rows: 0,
      skipped: 0,
      hasTT: false,
      hasSpeed: false,
      occupied: new Uint8Array(BINS)
    };
  }

  function newDay() {
    return {
      tt: new Float32Array(BINS), nT: new Uint16Array(BINS),
      sp: new Float32Array(BINS), nS: new Uint16Array(BINS)
    };
  }

  // Forces a fresh flat string so a Map key never pins a multi-megabyte chunk in memory.
  function copyString(value) {
    return Array.from(value).join("");
  }

  function createAdder(store) {
    let lastTmc = null, days = null, lastDate = null, day = null;
    return function add(tmc, date, minute, tt, sp) {
      const okT = tt > 0 && tt < Infinity;
      const okS = sp >= 0 && sp < Infinity;
      if (!okT && !okS) { store.skipped++; return; }
      if (tmc !== lastTmc) {
        days = store.tmcs.get(tmc);
        if (!days) { tmc = copyString(tmc); days = new Map(); store.tmcs.set(tmc, days); }
        lastTmc = tmc;
        lastDate = null;
      }
      if (date !== lastDate) {
        day = days.get(date);
        if (!day) { date = copyString(date); store.dates.add(date); day = newDay(); days.set(date, day); }
        lastDate = date;
      }
      const bin = (minute / BIN_MIN) | 0;
      if (okT) { day.tt[bin] += tt; day.nT[bin]++; store.hasTT = true; }
      if (okS) { day.sp[bin] += sp; day.nS[bin]++; store.hasSpeed = true; }
      store.occupied[bin] = 1;
      store.rows++;
    };
  }

  /* ---------- date / time parsing ---------- */

  // parseStamp writes its result here instead of allocating an object per row.
  let pDate = "";
  let pMin = -1;

  function pad2(value) { return value < 10 ? "0" + value : "" + value; }

  function parseStamp(text) {
    const n = text.length;
    // Fast path: 2025-12-01, 2025-12-01 00:05:00, 2025-12-01T00:05:00
    if (n >= 10 && text.charCodeAt(4) === 45 && text.charCodeAt(7) === 45) {
      const first = text.charCodeAt(0);
      if (first < 48 || first > 57) return false;
      pDate = n === 10 ? text : text.slice(0, 10);
      pMin = -1;
      if (n >= 16 && text.charCodeAt(13) === 58) {
        const hour = (text.charCodeAt(11) - 48) * 10 + text.charCodeAt(12) - 48;
        const minute = (text.charCodeAt(14) - 48) * 10 + text.charCodeAt(15) - 48;
        if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) pMin = hour * 60 + minute;
      }
      return true;
    }
    return parseStampSlow(text.trim());
  }

  function parseStampSlow(text) {
    const us = text.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})(?:[ T]+(.+))?$/);
    if (us) {
      const month = +us[1], dayOfMonth = +us[2];
      const year = us[3].length <= 2 ? 2000 + +us[3] : +us[3];
      if (month < 1 || month > 12 || dayOfMonth < 1 || dayOfMonth > 31) return false;
      pDate = year + "-" + pad2(month) + "-" + pad2(dayOfMonth);
      pMin = us[4] ? parseClock(us[4], false) : -1;
      return true;
    }
    if (!/[a-z]/i.test(text)) return false;
    const stamp = new Date(text);
    if (Number.isNaN(stamp.getTime())) return false;
    pDate = stamp.getFullYear() + "-" + pad2(stamp.getMonth() + 1) + "-" + pad2(stamp.getDate());
    pMin = /\d:\d\d/.test(text) ? stamp.getHours() * 60 + stamp.getMinutes() : -1;
    return true;
  }

  // Returns minutes after midnight, or -1 when the text is not a time of day.
  function parseClock(text, isHour) {
    text = String(text).trim();
    const match = text.match(/^(\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?\s*(am|pm)?$/i);
    if (match && (match[2] !== undefined || match[3])) {
      let hour = +match[1];
      const minute = match[2] === undefined ? 0 : +match[2];
      if (match[3]) {
        const pm = match[3].toLowerCase() === "pm";
        if (pm && hour !== 12) hour += 12;
        if (!pm && hour === 12) hour = 0;
      }
      return hour < 24 && minute < 60 ? hour * 60 + minute : -1;
    }
    if (/^\d+(\.\d+)?$/.test(text)) {
      const minutes = Math.round(isHour ? +text * 60 : +text);
      return minutes >= 0 && minutes < 1440 ? minutes : -1;
    }
    return -1;
  }

  /* ---------- CSV parsing ---------- */

  function norm(name) {
    return String(name).toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function splitLine(line, delim) {
    if (line.indexOf('"') < 0) return line.split(delim);
    const out = [];
    let field = "", quoted = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quoted) {
        if (char === '"') {
          if (line[i + 1] === '"') { field += '"'; i++; } else quoted = false;
        } else field += char;
      } else if (char === '"') quoted = true;
      else if (char === delim) { out.push(field); field = ""; }
      else field += char;
    }
    out.push(field);
    return out;
  }

  function detectDelimiter(headerLine) {
    let best = ",", bestCount = 0;
    for (const delim of [",", "\t", ";", "|"]) {
      const count = headerLine.split(delim).length;
      if (count > bestCount) { best = delim; bestCount = count; }
    }
    return best;
  }

  function detectColumns(fields) {
    const names = fields.map(norm);
    const find = candidates => {
      for (const candidate of candidates) {
        const index = names.indexOf(candidate);
        if (index >= 0) return index;
      }
      return -1;
    };
    const stamp = find(["measurementtstamp", "measurementtimestamp", "timestamp", "datetime", "tstamp",
      "datetimestamp", "localtimestamp", "measurementdate", "date", "day"]);
    const time = find(["time", "timeofday", "intervalstart", "interval", "starttime", "hour"]);
    let tt = find(["traveltimeminutes", "traveltimeinminutes", "traveltimemin", "traveltimemins", "traveltime", "tt"]);
    let ttFactor = 1;
    if (tt < 0) {
      tt = find(["traveltimeseconds", "traveltimeinseconds", "traveltimesec", "traveltimesecs"]);
      if (tt >= 0) ttFactor = 1 / 60;
    }
    const speed = find(["speed", "averagespeed", "avgspeed", "speedmph"]);
    if (tt < 0 && speed < 0) tt = find(["value"]);
    return {
      stamp, time, timeIsHour: time >= 0 && names[time] === "hour",
      tt, ttFactor, speed,
      tmc: find(["tmccode", "tmc", "tmcid", "xdsegid", "xdid", "segmentid", "segment", "roadway", "location"]),
      dir: find(["direction", "dir", "traveldirection", "travelleddirection", "traveleddirection"])
    };
  }

  function isMetaColumns(fields) {
    const names = fields.map(norm);
    const cols = detectColumns(fields);
    return names.includes("tmc") && cols.tt < 0 && cols.speed < 0 &&
      (names.includes("miles") || names.includes("road") || names.includes("intersection"));
  }

  function isDataColumns(cols) {
    return cols.stamp >= 0 && (cols.tt >= 0 || cols.speed >= 0);
  }

  // kind: "meta" for a TMC_Identification file, "data" for measurements, otherwise "unknown".
  // hasTmc: the data names its TMCs, so the identification file is needed to build corridors.
  function sniff(headerLine) {
    headerLine = headerLine.replace(/^\uFEFF/, "").replace(/\r$/, "");
    const fields = splitLine(headerLine, detectDelimiter(headerLine));
    if (isMetaColumns(fields)) return { kind: "meta", hasTmc: false };
    const cols = detectColumns(fields);
    return { kind: isDataColumns(cols) ? "data" : "unknown", hasTmc: cols.tmc >= 0 };
  }

  function columnError(fields) {
    return new Error("Could not find a date/timestamp column together with a travel-time or speed column. " +
      "Columns found: " + fields.join(", "));
  }

  function makeRowHandler(cols, store, add) {
    const { stamp, time, timeIsHour, tt, ttFactor, speed, tmc, dir } = cols;
    return function row(fields) {
      const stampText = fields[stamp];
      if (stampText === undefined || !parseStamp(stampText)) { store.skipped++; return; }
      const date = pDate;
      let minute = pMin;
      if (time >= 0 && time !== stamp && fields[time] !== undefined) {
        const clock = parseClock(fields[time], timeIsHour);
        if (clock >= 0) minute = clock;
      }
      if (minute < 0) minute = 0;
      let label = tmc >= 0 ? fields[tmc] : "All data";
      if (label === undefined || label === "") label = "Unknown";
      if (dir >= 0 && fields[dir]) label += " · " + fields[dir];
      add(label, date, minute,
        tt >= 0 ? parseFloat(fields[tt]) * ttFactor : NaN,
        speed >= 0 ? parseFloat(fields[speed]) : NaN);
    };
  }

  // Streaming CSV reader: push() decoded text chunks of any size, then end().
  function createIngest(store) {
    const add = createAdder(store);
    let carry = "", delim = ",", handler = null;

    function processLine(line) {
      if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
      if (!line) return;
      if (!handler) {
        line = line.replace(/^\uFEFF/, "");
        delim = detectDelimiter(line);
        const fields = splitLine(line, delim);
        const cols = detectColumns(fields);
        if (!isDataColumns(cols)) throw columnError(fields);
        handler = makeRowHandler(cols, store, add);
        return;
      }
      handler(line.indexOf('"') < 0 ? line.split(delim) : splitLine(line, delim));
    }

    return {
      push(text) {
        const data = carry ? carry + text : text;
        const last = data.lastIndexOf("\n");
        if (last < 0) { carry = data; return; }
        carry = data.slice(last + 1);
        const lines = data.slice(0, last).split("\n");
        for (let i = 0; i < lines.length; i++) processLine(lines[i]);
      },
      end() {
        if (carry) processLine(carry);
        carry = "";
        if (!handler) throw new Error("The file is empty.");
      }
    };
  }

  function titleCase(text) {
    return String(text).toLowerCase().replace(/(^|[\s_-])([a-z])/g, (_, gap, letter) => (gap ? " " : "") + letter.toUpperCase());
  }

  function ingestJson(store, raw) {
    const add = createAdder(store);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if (Array.isArray(raw.daily_data)) {
        // Reference format: { time_intervals: [...], daily_data: [{ date, northbound: [...], southbound: [...] }] }
        const intervals = Array.isArray(raw.time_intervals) ? raw.time_intervals : null;
        raw.daily_data.forEach(dayRow => {
          if (!dayRow || !parseStamp(String(dayRow.date))) return;
          const date = pDate;
          Object.keys(dayRow).forEach(key => {
            const values = dayRow[key];
            if (!Array.isArray(values)) return;
            const label = titleCase(key);
            values.forEach((value, index) => {
              if (value === null || value === "") return;
              let minute = intervals ? parseClock(intervals[index], false) : -1;
              if (minute < 0) minute = (index * 15) % 1440;
              add(label, date, minute, Number(value), NaN);
            });
          });
        });
        return;
      }
      raw = Object.values(raw).find(Array.isArray) || [];
    }
    if (!Array.isArray(raw) || !raw.length) return;
    const keys = Object.keys(raw[0]);
    const cols = detectColumns(keys);
    if (!isDataColumns(cols)) throw columnError(keys);
    const handler = makeRowHandler(cols, store, add);
    raw.forEach(row => {
      if (row && typeof row === "object") handler(keys.map(key => row[key] == null ? "" : String(row[key])));
    });
  }

  // Reads an INRIX TMC_Identification file. A TMC can be listed once per active period;
  // the currently active row (no end date) wins.
  function parseMeta(text, into) {
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
    if (!lines.length) return into;
    const delim = detectDelimiter(lines[0]);
    const names = splitLine(lines[0], delim).map(norm);
    const col = name => names.indexOf(name);
    const iTmc = col("tmc"), iRoad = col("road"), iDir = col("direction"), iInt = col("intersection"),
      iMiles = col("miles"), iOrder = col("roadorder"), iEnd = col("activeenddate"),
      iLat0 = col("startlatitude"), iLon0 = col("startlongitude"), iLat1 = col("endlatitude"), iLon1 = col("endlongitude");
    const num = (fields, index) => (index >= 0 ? parseFloat(fields[index]) : NaN);
    for (let i = 1; i < lines.length; i++) {
      const fields = splitLine(lines[i], delim);
      const tmc = (fields[iTmc] || "").trim();
      if (!tmc) continue;
      const end = iEnd >= 0 ? (fields[iEnd] || "").trim().toLowerCase() : "";
      const current = end === "" || end === "null";
      if (into.has(tmc) && !current) continue;
      into.set(tmc, {
        road: iRoad >= 0 ? (fields[iRoad] || "").trim() : "",
        direction: iDir >= 0 ? (fields[iDir] || "").trim() : "",
        intersection: iInt >= 0 ? (fields[iInt] || "").trim() : "",
        miles: num(fields, iMiles),
        order: num(fields, iOrder),
        start: [num(fields, iLat0), num(fields, iLon0)],
        end: [num(fields, iLat1), num(fields, iLon1)]
      });
    }
    return into;
  }

  /* ---------- selection ---------- */

  // "SANTA FE DR" -> "Santa Fe Dr"; route numbers such as I-25 and US-85 are left alone.
  function pretty(text) {
    return String(text).split(/([\s\/()]+)/).map(part =>
      /[\d-]/.test(part) || part.length < 2 || !/[A-Za-z]/.test(part) ? part : part[0].toUpperCase() + part.slice(1).toLowerCase()
    ).join("");
  }

  function metersApart(a, b) {
    if (!(a[0] === a[0] && a[1] === a[1] && b[0] === b[0] && b[1] === b[1])) return Infinity;
    const north = (a[0] - b[0]) * 111320;
    const east = (a[1] - b[1]) * 111320 * Math.cos(a[0] * Math.PI / 180);
    return Math.sqrt(north * north + east * east);
  }

  // Builds corridors from the identification file for the TMCs that have data.
  //
  // TMCs are first grouped by road and direction and put in road order. Groups are then
  // joined end to end wherever one stops exactly where another in the same direction
  // starts, because a real corridor often changes name along the way (Kalamath St runs
  // into US-85, which is Santa Fe Dr). Corridors that share a name are the two directions
  // of one route.
  //
  // Returns { routes: [{ name, corridors }], corridors, loose } where loose holds TMCs
  // that have data but no identification row.
  function buildCorridors(store) {
    const groups = new Map();
    const loose = [];
    [...store.tmcs.keys()].sort().forEach(code => {
      const meta = store.meta.get(code);
      if (!meta || !meta.road) { loose.push({ code, miles: NaN, label: code }); return; }
      const key = meta.road + "|" + meta.direction;
      if (!groups.has(key)) groups.set(key, { road: meta.road, direction: meta.direction, tmcs: [] });
      groups.get(key).tmcs.push({
        code, miles: meta.miles, order: meta.order, road: meta.road, start: meta.start, end: meta.end,
        intersection: pretty(meta.intersection || code),
        label: pretty(meta.intersection || code) + " (" + code + ")"
      });
    });
    const list = [...groups.values()];
    list.forEach(group => group.tmcs.sort((a, b) => (a.order - b.order) || a.code.localeCompare(b.code)));

    // Join groups that meet end to start. Ambiguous joins (forks, merges) are left alone.
    const JOIN_METERS = 60;
    const after = list.map(a => list.filter(b => b !== a && b.direction === a.direction &&
      metersApart(a.tmcs.at(-1).end, b.tmcs[0].start) < JOIN_METERS));
    const before = list.map(b => list.filter(a => after[list.indexOf(a)].includes(b)));
    const next = new Map();
    list.forEach((group, index) => {
      if (after[index].length === 1 && before[list.indexOf(after[index][0])].length === 1) next.set(group, after[index][0]);
    });
    const joined = new Set(next.values());
    const seen = new Set();
    const chains = [];
    const walk = first => {
      const chain = [];
      for (let group = first; group && !seen.has(group); group = next.get(group)) { seen.add(group); chain.push(group); }
      if (chain.length) chains.push(chain);
    };
    list.filter(group => !joined.has(group)).forEach(walk);
    list.forEach(walk); // anything left is a loop

    // Another name for a road, taken from intersections written like "US-85/SANTA FE DR/EXIT 207".
    const roadNames = new Set([...store.meta.values()].map(meta => meta.road).filter(Boolean));
    const aliasOf = road => {
      for (const meta of store.meta.values()) {
        const parts = (meta.intersection || "").split("/").map(part => part.trim());
        if (!parts.includes(road)) continue;
        const alias = parts.find(part => part !== road && roadNames.has(part));
        if (alias) return alias;
      }
      return null;
    };

    const corridors = chains.map(chain => {
      const tmcs = chain.flatMap(group => group.tmcs);
      const milesByRoad = new Map();
      tmcs.forEach(tmc => milesByRoad.set(tmc.road, (milesByRoad.get(tmc.road) || 0) + (tmc.miles || 0)));
      const roads = [...milesByRoad.keys()].sort((a, b) => milesByRoad.get(b) - milesByRoad.get(a));
      const alias = aliasOf(roads[0]);
      const name = alias ? pretty(alias) + " (" + roads[0] + ")" : roads.map(pretty).join(" / ");
      const miles = tmcs.reduce((sum, tmc) => sum + tmc.miles, 0);
      const direction = titleCase(chain[0].direction);
      return {
        name, direction, label: (name + " " + direction).trim(), tmcs, miles,
        from: tmcs[0].intersection, to: tmcs.at(-1).intersection,
        total: miles > 0
      };
    }).sort((a, b) => a.label.localeCompare(b.label));

    const byName = new Map();
    corridors.forEach(corridor => {
      if (!byName.has(corridor.name)) byName.set(corridor.name, { name: corridor.name, corridors: [] });
      byName.get(corridor.name).corridors.push(corridor);
    });
    return { routes: [...byName.values()], corridors, loose };
  }

  // Smallest display interval the data supports, e.g. 60 for hourly uploads.
  function dataStep(store) {
    let step = STEPS[0];
    for (const candidate of STEPS) {
      const every = candidate / BIN_MIN;
      let aligned = true;
      for (let bin = 0; bin < BINS; bin++) if (store.occupied[bin] && bin % every) { aligned = false; break; }
      if (aligned) step = candidate;
    }
    return step;
  }

  function metricsAvailable(store, segments) {
    const hasMiles = segments.every(segment => segment.miles > 0);
    return {
      tt: store.hasTT || (store.hasSpeed && hasMiles),
      speed: segments.length === 1 ? (store.hasSpeed || (store.hasTT && hasMiles)) : hasMiles && (store.hasTT || store.hasSpeed)
    };
  }

  /* ---------- profiles ---------- */

  // One Float64Array per date (null when the selection has no data that day), NaN for gaps.
  // segments: [{ code, miles }]. One segment gives that TMC's own values. Several are
  // treated as a corridor: travel times are summed and speed is distance over time.
  function dailyProfiles(store, segments, dates, stepMin, metric) {
    const every = stepMin / BIN_MIN;
    const size = BINS / every;
    const single = segments.length === 1;
    const dayMaps = segments.map(segment => store.tmcs.get(segment.code));
    const totalMiles = segments.reduce((sum, segment) => sum + segment.miles, 0);
    const milesKnown = totalMiles > 0;

    return dates.map(date => {
      const days = dayMaps.map(map => map && map.get(date));
      if (!days.some(Boolean)) return null;
      const out = new Float64Array(size).fill(NaN);
      let any = false;
      for (let bin = 0; bin < size; bin++) {
        const from = bin * every, to = from + every;
        let value = NaN;
        if (single) {
          value = segmentValue(days[0], from, to, metric, segments[0].miles);
        } else {
          let minutes = 0, covered = 0, present = 0;
          for (let s = 0; s < days.length; s++) {
            const tt = segmentValue(days[s], from, to, "tt", segments[s].miles);
            if (tt === tt) { minutes += tt; covered += segments[s].miles; present++; }
          }
          if (present === days.length) value = minutes;
          else if (present && milesKnown && covered / totalMiles >= MIN_COVERAGE) value = minutes * totalMiles / covered;
          if (metric === "speed") value = milesKnown && value > 0 ? totalMiles / value * 60 : NaN;
        }
        if (value === value) { out[bin] = value; any = true; }
      }
      return any ? out : null;
    });
  }

  function segmentValue(day, from, to, metric, miles) {
    if (!day) return NaN;
    let sumT = 0, nT = 0, sumS = 0, nS = 0;
    for (let bin = from; bin < to; bin++) {
      sumT += day.tt[bin]; nT += day.nT[bin];
      sumS += day.sp[bin]; nS += day.nS[bin];
    }
    if (metric === "tt") {
      if (nT) return sumT / nT;
      return nS && miles > 0 && sumS > 0 ? miles / (sumS / nS) * 60 : NaN;
    }
    if (nS) return sumS / nS;
    return nT && miles > 0 ? miles / (sumT / nT) * 60 : NaN;
  }

  function percentile(sorted, fraction) {
    const index = (sorted.length - 1) * fraction;
    const low = Math.floor(index), high = Math.ceil(index);
    return low === high ? sorted[low] : sorted[low] + (sorted[high] - sorted[low]) * (index - low);
  }

  // Mean and 10th/90th percentile across days for each time bin (null where no day has data).
  function summarize(profiles) {
    const valid = profiles.filter(Boolean);
    const size = valid.length ? valid[0].length : 0;
    const mean = new Array(size).fill(null), p10 = new Array(size).fill(null), p90 = new Array(size).fill(null);
    for (let bin = 0; bin < size; bin++) {
      const values = [];
      for (const profile of valid) if (profile[bin] === profile[bin]) values.push(profile[bin]);
      if (!values.length) continue;
      values.sort((a, b) => a - b);
      mean[bin] = values.reduce((sum, value) => sum + value, 0) / values.length;
      p10[bin] = percentile(values, 0.1);
      p90[bin] = percentile(values, 0.9);
    }
    return { mean, p10, p90, days: valid.length };
  }

  function binLabel(bin, stepMin) {
    const minutes = bin * stepMin;
    const hour = Math.floor(minutes / 60);
    return (hour % 12 || 12) + ":" + pad2(minutes % 60) + (hour >= 12 ? " PM" : " AM");
  }

  /* ---------- calendar ---------- */

  // US federal holidays. When one falls on a weekend, the weekday it is observed on counts too.
  const holidayCache = new Map();

  function holidaysForYear(year) {
    if (holidayCache.has(year)) return holidayCache.get(year);
    const map = new Map();
    const iso = date => date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
    const fixed = (month, day, name) => {
      const date = new Date(year, month - 1, day);
      map.set(iso(date), name);
      const weekday = date.getDay();
      if (weekday === 6) map.set(iso(new Date(year, month - 1, day - 1)), name + " (observed)");
      if (weekday === 0) map.set(iso(new Date(year, month - 1, day + 1)), name + " (observed)");
    };
    // nth = 1..4 for the nth such weekday of the month, -1 for the last
    const floating = (month, weekday, nth, name) => {
      let date;
      if (nth > 0) {
        const first = new Date(year, month - 1, 1);
        date = new Date(year, month - 1, 1 + ((weekday - first.getDay() + 7) % 7) + (nth - 1) * 7);
      } else {
        const last = new Date(year, month, 0);
        date = new Date(year, month - 1, last.getDate() - ((last.getDay() - weekday + 7) % 7));
      }
      map.set(iso(date), name);
    };
    fixed(1, 1, "New Year's Day");
    floating(1, 1, 3, "Martin Luther King Jr. Day");
    floating(2, 1, 3, "Presidents' Day");
    floating(5, 1, -1, "Memorial Day");
    fixed(6, 19, "Juneteenth");
    fixed(7, 4, "Independence Day");
    floating(9, 1, 1, "Labor Day");
    floating(10, 1, 2, "Columbus Day");
    fixed(11, 11, "Veterans Day");
    floating(11, 4, 4, "Thanksgiving");
    fixed(12, 25, "Christmas Day");
    holidayCache.set(year, map);
    return map;
  }

  // Name of the US federal holiday on this date ("2026-07-03" -> "Independence Day (observed)"), or null.
  function holidayName(date) {
    const year = +date.slice(0, 4);
    // New Year's Day on a Saturday is observed on Dec 31 of the year before.
    return holidaysForYear(year).get(date) || holidaysForYear(year + 1).get(date) || null;
  }

  function isWeekend(date) {
    const day = new Date(date + "T12:00:00").getDay();
    return day === 0 || day === 6;
  }

  // Counts for a list of dates: weekdays, weekends, and the holidays among them.
  function dayMix(dates) {
    const holidays = [];
    let weekends = 0;
    dates.forEach(date => {
      if (isWeekend(date)) weekends++;
      const name = holidayName(date);
      if (name) holidays.push({ date, name });
    });
    return { total: dates.length, weekends, weekdays: dates.length - weekends, holidays };
  }

  /* ---------- k-means ---------- */

  function mulberry32(seed) {
    return function () {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function distance2(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d; }
    return sum;
  }

  function nearest(vector, centroids) {
    let best = 0, bestDistance = Infinity;
    for (let c = 0; c < centroids.length; c++) {
      const d = distance2(vector, centroids[c]);
      if (d < bestDistance) { bestDistance = d; best = c; }
    }
    return best;
  }

  function kMeansOnce(vectors, k, random, iterations) {
    const dims = vectors[0].length;
    // k-means++ seeding
    const centroids = [Array.from(vectors[Math.floor(random() * vectors.length)])];
    const nearestD = vectors.map(vector => distance2(vector, centroids[0]));
    while (centroids.length < k) {
      const total = nearestD.reduce((sum, d) => sum + d, 0);
      let pick = 0;
      if (total > 0) {
        let target = random() * total;
        for (pick = 0; pick < nearestD.length - 1; pick++) { target -= nearestD[pick]; if (target <= 0) break; }
      } else pick = Math.floor(random() * vectors.length);
      const centroid = Array.from(vectors[pick]);
      centroids.push(centroid);
      vectors.forEach((vector, i) => { nearestD[i] = Math.min(nearestD[i], distance2(vector, centroid)); });
    }

    let labels = new Array(vectors.length).fill(-1);
    for (let iteration = 0; iteration < iterations; iteration++) {
      const next = vectors.map(vector => nearest(vector, centroids));
      const changed = next.some((label, i) => label !== labels[i]);
      labels = next;
      if (!changed) break;
      const sums = centroids.map(() => new Float64Array(dims));
      const counts = new Array(k).fill(0);
      vectors.forEach((vector, i) => {
        const sum = sums[labels[i]];
        counts[labels[i]]++;
        for (let d = 0; d < dims; d++) sum[d] += vector[d];
      });
      for (let c = 0; c < k; c++) {
        if (counts[c]) { centroids[c] = Array.from(sums[c], value => value / counts[c]); continue; }
        // Empty cluster: restart it on the point that fits its own cluster worst.
        let far = 0, farDistance = -1;
        vectors.forEach((vector, i) => {
          const d = distance2(vector, centroids[labels[i]]);
          if (d > farDistance) { farDistance = d; far = i; }
        });
        centroids[c] = Array.from(vectors[far]);
      }
    }
    const inertia = vectors.reduce((sum, vector, i) => sum + distance2(vector, centroids[labels[i]]), 0);
    return { labels, centroids, inertia };
  }

  // Clusters daily profiles in their own units (minutes or mph), so the days separate by
  // how congested they were. Days with too many gaps are left out; small gaps are filled
  // with that time bin's average. Seeded, so the same data always gives the same clusters,
  // numbered from the lowest average to the highest.
  function clusterDays(profiles, dates, k) {
    const size = (profiles.find(Boolean) || []).length;
    const bins = [];
    for (let bin = 0; bin < size; bin++) {
      if (profiles.some(profile => profile && profile[bin] === profile[bin])) bins.push(bin);
    }
    const used = [];
    profiles.forEach((profile, index) => {
      if (!profile || !bins.length) return;
      let filled = 0;
      for (const bin of bins) if (profile[bin] === profile[bin]) filled++;
      if (filled / bins.length >= MIN_COVERAGE) used.push(index);
    });
    const excluded = profiles.filter(Boolean).length - used.length;
    if (used.length < 2) return { ok: false, excluded, usable: used.length };

    const binMeans = bins.map(bin => {
      let sum = 0, count = 0;
      for (const index of used) { const value = profiles[index][bin]; if (value === value) { sum += value; count++; } }
      return count ? sum / count : 0;
    });
    const vectors = used.map(index => bins.map((bin, d) => {
      const value = profiles[index][bin];
      return value === value ? value : binMeans[d];
    }));

    k = Math.max(1, Math.min(k, used.length));
    const random = mulberry32(20240229);
    let best = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const result = kMeansOnce(vectors, k, random, 100);
      if (!best || result.inertia < best.inertia - 1e-9) best = result;
    }

    const level = best.centroids.map(centroid => centroid.reduce((sum, value) => sum + value, 0) / centroid.length);
    const order = level.map((_, c) => c).sort((a, b) => level[a] - level[b]);
    const rank = new Array(k);
    order.forEach((oldIndex, newIndex) => { rank[oldIndex] = newIndex; });

    const labels = new Map();
    const members = order.map(() => []);
    used.forEach((profileIndex, i) => {
      const cluster = rank[best.labels[i]];
      labels.set(dates[profileIndex], cluster);
      members[cluster].push(dates[profileIndex]);
    });
    const centroids = order.map(oldIndex => {
      const full = new Array(size).fill(null);
      bins.forEach((bin, d) => { full[bin] = best.centroids[oldIndex][d]; });
      return full;
    });
    return { ok: true, k, labels, members, centroids, levels: order.map(oldIndex => level[oldIndex]), excluded, inertia: best.inertia };
  }

  return {
    BIN_MIN, BINS, STEPS,
    createStore, createIngest, ingestJson, parseMeta, sniff,
    buildCorridors, dataStep, metricsAvailable,
    dailyProfiles, summarize, binLabel, clusterDays, titleCase, pretty,
    holidayName, isWeekend, dayMix,
    _test: { parseStamp, parseClock, detectColumns, splitLine, result: () => ({ date: pDate, minute: pMin }) }
  };
});
