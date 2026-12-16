# TMC Travel Time Visualizer

Static browser app for exploring TMC travel-time data (INRIX exports or any similar CSV/JSON) and grouping days into typical patterns with K-means. Everything runs in the browser: files are read locally and never uploaded.

## Run locally

```powershell
python -m http.server 8000
```

Open `http://localhost:8000`. To host it, copy `index.html`, `styles.css`, `core.js`, `app.js` and the `sample/` folder to any static web host.

`sample/` holds synthetic data for a fictional road, used by the **Load sample data** button. It contains no INRIX data.

## Loading data

Choose or drop the data file and `TMC_Identification.csv`, together or one after the other. Both come in the INRIX download. The identification file is required for any data file that names its TMCs: it supplies the road, direction, order, length and coordinates of each TMC, which is how the app builds corridors.

The app opens on the **Corridors** tab: pick a corridor and each direction is charted separately, side by side, on the same scale. The **Segments** tab shows one TMC at a time.

A corridor is built by grouping TMCs by road and direction, then joining groups that meet end to end. That is why Kalamath St, US-85 and Santa Fe Dr come out as one Santa Fe Dr corridor per direction rather than three separate roads.

Large files are fine. A 1.2 GB, 18-million-row, one-minute export loads in about 7 seconds, because rows are folded into 5-minute bins as they are read rather than kept in memory.

### Recognized columns

Headers are matched ignoring case and punctuation.

| Field | Headers |
| --- | --- |
| Timestamp or date | `measurement_tstamp`, `timestamp`, `datetime`, `date`, `measurement_date`, `day` |
| Time, if separate | `time`, `time_of_day`, `interval_start`, `interval`, `hour` |
| Travel time, minutes | `travel_time_minutes`, `travel_time`, `tt`, `value` |
| Travel time, seconds | `travel_time_seconds` (converted to minutes) |
| Speed | `speed`, `average_speed` |
| Location (optional) | `tmc_code`, `tmc`, `tmc_id`, `xd_id`, `segment_id`, `segment`, `roadway` |
| Direction (optional) | `direction`, `dir`, `travel_direction` |

Dates may be `2025-12-01` or `12/1/2025`; times may be 24-hour or AM/PM. A file needs a date and at least one of travel time or speed.

JSON is accepted as an array of row objects, an object containing such an array, or the reference format with `time_intervals` and `daily_data`.

## Tests

```powershell
node --test tests/core.test.js
node tests/load-real.js "INRIX Data/<export>.csv" "INRIX Data/TMC_Identification.csv"
```

The second command streams a real export through the same code the browser uses and prints corridor statistics.
