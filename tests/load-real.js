// Usage: node tests/load-real.js <data.csv> [TMC_Identification.csv]
// Streams a real export through the same core the browser uses and prints a summary.
const fs = require("fs");
const C = require("../core.js");

const [dataPath, metaPath] = process.argv.slice(2);
if (!dataPath) { console.error("usage: node tests/load-real.js <data.csv> [TMC_Identification.csv]"); process.exit(1); }

(async () => {
  const store = C.createStore();
  if (metaPath) C.parseMeta(fs.readFileSync(metaPath, "utf8"), store.meta);
  const ingest = C.createIngest(store);
  const started = Date.now();
  for await (const chunk of fs.createReadStream(dataPath, { encoding: "utf8", highWaterMark: 8 << 20 })) ingest.push(chunk);
  ingest.end();
  const seconds = (Date.now() - started) / 1000;
  const dates = [...store.dates].sort();
  console.log(`rows ${store.rows.toLocaleString()} skipped ${store.skipped.toLocaleString()} in ${seconds.toFixed(1)}s`);
  console.log(`tmcs ${store.tmcs.size} dates ${dates.length} (${dates[0]} .. ${dates.at(-1)}) step ${C.dataStep(store)} min`);
  console.log(`heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB, arrays ${(process.memoryUsage().arrayBuffers / 1e6).toFixed(0)} MB`);

  for (const corridor of C.buildCorridors(store).corridors) {
    const segments = corridor.tmcs;
    const profiles = C.dailyProfiles(store, segments, dates, 15, "tt");
    const stats = C.summarize(profiles);
    const speed = C.summarize(C.dailyProfiles(store, segments, dates, 15, "speed"));
    const at = hour => `${stats.p10[hour * 4]?.toFixed(2)}/${stats.mean[hour * 4]?.toFixed(2)}/${stats.p90[hour * 4]?.toFixed(2)} min, ${speed.mean[hour * 4]?.toFixed(0)} mph`;
    console.log(`\n${corridor.label}: ${corridor.from} -> ${corridor.to}, ${corridor.tmcs.length} TMCs, ${corridor.miles.toFixed(2)} mi, ${stats.days} days`);
    console.log(`  3 AM  p10/mean/p90 ${at(3)}`);
    console.log(`  8 AM  p10/mean/p90 ${at(8)}`);
    console.log(`  5 PM  p10/mean/p90 ${at(17)}`);
    const clusters = C.clusterDays(profiles, dates, 3);
    if (clusters.ok) {
      clusters.members.forEach((members, c) => {
        const mix = C.dayMix(members);
        console.log(`  cluster ${c + 1}: ${mix.total} days, avg ${clusters.levels[c].toFixed(2)} min, weekends ${mix.weekends} (${Math.round(100 * mix.weekends / mix.total)}%), holidays ${mix.holidays.length}: ${mix.holidays.map(h => h.name + " " + h.date).join("; ")}`);
      });
      console.log(`  excluded for gaps: ${clusters.excluded}`);
    } else console.log("  clustering not possible", clusters);
  }
})().catch(error => { console.error(error); process.exit(1); });
