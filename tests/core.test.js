// Run with: node --test tests/
const test = require("node:test");
const assert = require("node:assert");
const C = require("../core.js");

function load(csv, meta) {
  const store = C.createStore();
  if (meta) C.parseMeta(meta, store.meta);
  const ingest = C.createIngest(store);
  // feed in awkward pieces to exercise chunk boundaries
  for (let i = 0; i < csv.length; i += 7) ingest.push(csv.slice(i, i + 7));
  ingest.end();
  return store;
}

test("INRIX columns, 1-minute rows fold into bins", () => {
  const store = load("tmc_code,measurement_tstamp,speed,travel_time_minutes\r\n" +
    "A,2025-12-01 08:00:00,60,1.0\r\nA,2025-12-01 08:01:00,30,2.0\r\nA,2025-12-01 08:20:00,60,1.0\r\n");
  assert.equal(store.rows, 3);
  const [p] = C.dailyProfiles(store, [{ code: "A", miles: NaN }], ["2025-12-01"], 15, "tt");
  assert.equal(p[32], 1.5);
  assert.equal(p[33], 1);
  assert.ok(Number.isNaN(p[34]));
  assert.equal(C.dailyProfiles(store, [{ code: "A", miles: NaN }], ["2025-12-01"], 15, "speed")[0][32], 45);
});

test("seconds are converted, US dates and AM/PM parse, bad rows are skipped", () => {
  const store = load("Date,Time,Travel Time Seconds,TMC\n1/2/2024,8:30 PM,120,X\n1/2/2024 9:00,,60,X\nnope,1:00,60,X\n1/3/2024,1:00,,X\n");
  assert.equal(store.rows, 2);
  assert.equal(store.skipped, 2);
  const [p] = C.dailyProfiles(store, [{ code: "X", miles: NaN }], ["2024-01-02"], 60, "tt");
  assert.equal(p[20], 2);
  assert.equal(p[9], 1);
  assert.equal(C.dataStep(store), 30);
});

test("missing columns give a readable error", () => {
  assert.throws(() => load("a,b\n1,2\n"), /Columns found: a, b/);
  assert.equal(C.sniff("tmc,road,direction,miles").kind, "meta");
  assert.deepEqual(C.sniff("tmc_code,measurement_tstamp,speed"), { kind: "data", hasTmc: true });
  assert.deepEqual(C.sniff("date,time,travel_time"), { kind: "data", hasTmc: false });
  assert.equal(C.sniff("hello").kind, "unknown");
});

test("corridor sums travel time in road order and scales over small gaps", () => {
  const meta = "tmc,road,direction,intersection,miles,road_order,active_end_date\n" +
    "B,I-1,NORTHBOUND,\"Second, St\",1,2,null\nA,I-1,NORTHBOUND,First,9,1,null\nA,I-1,NORTHBOUND,Old,5,1,2020-01-01\n";
  const store = load("tmc_code,measurement_tstamp,travel_time_minutes\n" +
    "A,2025-01-01 00:00:00,9\nB,2025-01-01 00:00:00,1\nA,2025-01-01 01:00:00,18\nB,2025-01-01 02:00:00,1\n", meta);
  const { corridors: [corridor] } = C.buildCorridors(store);
  assert.equal(corridor.label, "I-1 Northbound");
  assert.deepEqual(corridor.tmcs.map(t => t.code), ["A", "B"]);
  assert.equal(corridor.miles, 10);
  assert.equal(corridor.tmcs[1].label, "Second, St (B)");
  const [tt] = C.dailyProfiles(store, corridor.tmcs, ["2025-01-01"], 60, "tt");
  assert.equal(tt[0], 10);
  assert.equal(tt[1], 20);               // B missing: 9 of 10 miles covered, scaled up
  assert.ok(Number.isNaN(tt[2]));        // only 1 of 10 miles covered
  assert.equal(C.dailyProfiles(store, corridor.tmcs, ["2025-01-01"], 60, "speed")[0][0], 60);
});

test("roads that meet end to start join into one corridor per direction", () => {
  const head = "tmc,road,direction,intersection,miles,road_order,start_latitude,start_longitude,end_latitude,end_longitude\n";
  const meta = head +
    "K1,KALAMATH ST,SOUTHBOUND,I-25/US-87,0.3,10,39.72,-105.0,39.71,-105.0\n" +
    "U1,US-85,SOUTHBOUND,W FLORIDA AVE,2,144,39.71,-105.0,39.69,-105.0\n" +
    "U2,US-85,NORTHBOUND,I-25/US-87,2,47,39.69,-105.001,39.71,-105.001\n" +
    "S1,SANTA FE DR,NORTHBOUND,W ALAMEDA AVE,0.1,2,39.71,-105.001,39.72,-105.001\n" +
    "I1,I-25,NORTHBOUND,US-85/SANTA FE DR/EXIT 207,1,411,39.70,-104.99,39.71,-104.99\n" +
    "I2,I-25,SOUTHBOUND,US-85/SANTA FE DR/EXIT 207,1,212,39.71,-104.98,39.70,-104.98\n";
  const rows = ["K1", "U1", "U2", "S1", "I1", "I2", "X9"].map(code => code + ",2025-01-01 00:00:00,1\n").join("");
  const { routes, corridors, loose } = C.buildCorridors(load("tmc_code,measurement_tstamp,travel_time_minutes\n" + rows, meta));
  assert.deepEqual(corridors.map(c => c.label), ["I-25 Northbound", "I-25 Southbound", "Santa Fe Dr (US-85) Northbound", "Santa Fe Dr (US-85) Southbound"]);
  assert.deepEqual(routes.map(r => [r.name, r.corridors.length]), [["I-25", 2], ["Santa Fe Dr (US-85)", 2]]);
  assert.deepEqual(corridors[3].tmcs.map(t => t.code), ["K1", "U1"]);
  assert.deepEqual(corridors[2].tmcs.map(t => t.code), ["U2", "S1"]);
  assert.equal(corridors[3].from, "I-25/US-87");
  assert.equal(corridors[3].to, "W Florida Ave");
  assert.deepEqual(loose.map(t => t.code), ["X9"]);
});

test("holidays and weekend counts", () => {
  assert.equal(C.holidayName("2026-11-26"), "Thanksgiving");
  assert.equal(C.holidayName("2026-05-25"), "Memorial Day");
  assert.equal(C.holidayName("2026-01-19"), "Martin Luther King Jr. Day");
  assert.equal(C.holidayName("2026-09-07"), "Labor Day");
  assert.equal(C.holidayName("2026-07-04"), "Independence Day");          // a Saturday
  assert.equal(C.holidayName("2026-07-03"), "Independence Day (observed)");
  assert.equal(C.holidayName("2021-12-31"), "New Year's Day (observed)"); // Jan 1 2022 was a Saturday
  assert.equal(C.holidayName("2026-07-15"), null);
  const mix = C.dayMix(["2026-07-03", "2026-07-04", "2026-07-05", "2026-07-06"]);
  assert.deepEqual([mix.total, mix.weekdays, mix.weekends, mix.holidays.length], [4, 2, 2, 2]);
});

test("reference JSON and row JSON", () => {
  const a = C.createStore();
  C.ingestJson(a, { time_intervals: ["00:00", "00:15"], daily_data: [{ date: "2024-05-01", northbound: [5, 6], southbound: [7, null] }] });
  assert.deepEqual([...a.tmcs.keys()], ["Northbound", "Southbound"]);
  assert.equal(a.rows, 3);
  const b = C.createStore();
  C.ingestJson(b, { rows: [{ timestamp: "2024-05-01T10:00:00", travel_time: 4, tmc: "Z", direction: "NB" }] });
  assert.deepEqual([...b.tmcs.keys()], ["Z · NB"]);
});

test("summary percentiles and deterministic clustering", () => {
  const stats = C.summarize([Float64Array.of(1, NaN), Float64Array.of(3, NaN), null]);
  assert.equal(stats.mean[0], 2);
  assert.equal(stats.p10[0], 1.2);
  assert.equal(stats.mean[1], null);

  const dates = [], profiles = [];
  for (let i = 0; i < 30; i++) {
    dates.push("d" + i);
    const base = i % 3 === 0 ? 20 : 5;
    profiles.push(Float64Array.from({ length: 24 }, (_, h) => base + (h === 5 && i === 4 ? NaN : (i % 5) * 0.1)));
  }
  profiles.push(Float64Array.from({ length: 24 }, (_, h) => (h < 3 ? 5 : NaN))); dates.push("gappy");
  const one = C.clusterDays(profiles, dates, 2), two = C.clusterDays(profiles, dates, 2);
  assert.ok(one.ok);
  assert.equal(one.excluded, 1);
  assert.equal(one.members[0].length, 20);
  assert.equal(one.members[1].length, 10);
  assert.ok(one.levels[0] < one.levels[1]);
  assert.deepEqual(one.members, two.members);
  assert.equal(one.labels.get("gappy"), undefined);
  assert.equal(C.clusterDays(profiles.slice(0, 1), dates.slice(0, 1), 3).ok, false);
});
