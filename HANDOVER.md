# TMC Travel Time Visualizer Handoff

## Overview

A browser-based visualizer for uploaded TMC travel-time data, in the style of the reference Pena Boulevard visualization but for any corridor. It is a static application: no backend, no database, no build step. Uploaded files are read in the browser and never leave the user's machine.

Planned hosting: ak-me.com (Hostinger, static files). Not yet deployed.

## Features

- CSV and JSON upload by file picker or drag-and-drop, several files at once
- Streaming import with a progress bar; a 1.2 GB one-minute INRIX export (18.5 million rows) loads in about 7 seconds
- INRIX column names recognized, plus common variants; seconds converted to minutes
- `TMC_Identification.csv` is required with any data file that names its TMCs; the two files can be added together or one after the other
- Corridors tab (default): pick a corridor and each direction gets its own chart, side by side on a shared scale
- Segments tab: one TMC at a time
- Corridors are built automatically from the identification file (see below)
- Travel time or speed
- All-day, weekday and weekend filters; start and end dates; 5, 15, 30 or 60 minute interval
- Average line, 10th-to-90th percentile band, selected-date overlay
- K-means clustering of daily profiles, 2 to 5 clusters, run separately for each direction and kept up to date automatically; the selected date's cluster is shown beside each chart title
- Each cluster lists its weekdays, weekend days and holidays as counts and percentages, with the holidays named; a selected date that is a holiday is labelled
- Upload-new-data reset

## Files

- `index.html` - layout; loads Chart.js 4.4.7 from jsDelivr (the only external dependency)
- `styles.css` - dark responsive styling
- `core.js` - all data logic, no DOM: parsing, binning, corridor math, statistics, K-means. Runs in the browser and in Node
- `app.js` - UI: upload, controls, charts
- `tests/core.test.js` - unit tests (`node --test tests/core.test.js`)
- `tests/load-real.js` - runs a real export through the core and prints corridor statistics
- `INRIX Data/` - example dataset, git-ignored (too large to commit, and licensed data)

## How the data is handled

Import (`createIngest` in `core.js`): the file is read in 8 MB slices. Each row is added to a 5-minute bin for its TMC and date, keeping only a sum and a count per bin, so memory use depends on TMCs x days, not on rows. The example dataset takes about 80 MB of browser memory. Rows with no parseable date, or with neither a positive travel time nor a speed, are counted as skipped.

Corridors (`buildCorridors`): TMCs with data are grouped by road and direction and sorted by `road_order`. Groups in the same direction are then joined wherever one ends within 60 m of where another starts, because a corridor often changes name along its length. Forks and merges (more than one candidate) are not joined. A joined corridor is named after its longest road, with a second name in front if an intersection label gives one (`US-85/SANTA FE DR/EXIT 207` makes US-85 "Santa Fe Dr (US-85)"). Corridors with the same name are treated as the directions of one route. For the example dataset this gives I-25 Northbound and Southbound, and Santa Fe Dr (US-85) Northbound (US-85 then Santa Fe Dr) and Southbound (Kalamath St then US-85).

Single TMC: the value for an interval is the mean of the rows in it.

Whole corridor: travel time is the sum of the TMC travel times, in `road_order`. Speed is corridor length divided by that travel time. If some TMCs have no data in an interval but at least 80% of the corridor's length does, the total is scaled up by length; below 80% the interval is left empty.

Chart: for each interval, the mean and the 10th and 90th percentiles are taken across the filtered days (one value per day).

K-means (`clusterDays`): each day is a vector of its interval values in real units (minutes or mph), not standardized, so days separate by how congested they were. Days missing more than 20% of intervals are left out and reported; smaller gaps are filled with that interval's average. Seeding is k-means++ with a fixed seed and 8 restarts, so the same data always gives the same result. Clusters are numbered from lowest average to highest. Clustering reruns on every filter change; there is no Run button.

Holidays (`holidayName`): the eleven US federal holidays, computed for any year. When one falls on a weekend, the weekday it is observed on also counts. Other low-traffic days (the day after Thanksgiving, Christmas Eve) and non-US calendars are not included.

## Verified

Against the example dataset, in headless Chrome and in Node:

- Full export plus `TMC_Identification.csv` loads with no skipped rows: 34 TMCs, 378 dates, 4 corridors (2 routes x 2 directions)
- Data file alone waits for the identification file; either order works
- Corridors and Segments tabs, travel time and speed, weekday filter, date range
- Overlay date kept across filter changes
- Empty filter result shows a message instead of a stale chart
- K-means with 2 to 5 clusters; too-few-dates message
- 400 px wide mobile layout
- Reset followed by a second, differently shaped upload
- A file with no TMC column loads without the identification file, in segment view only

Not verified: Firefox and Safari; files larger than 1.2 GB; XD-segment exports.

## Known limitations

- No column-mapping screen: a file whose headers are not recognized is rejected with the list of columns found
- Travel time is assumed to be minutes unless the header says seconds
- Corridor building trusts the identification file: TMCs sharing a road and direction are assumed contiguous, so two separate stretches of the same road would be summed together. Corridor names are derived, not editable
- INRIX `confidence_score` and `cvalue` are ignored; all rows are used
- No export of filtered or clustered results
- Charts depend on the jsDelivr CDN being reachable

## Possible next steps

1. Deploy to ak-me.com
2. Confidence-score filter for INRIX data
3. Day-of-week and holiday filters
4. Export of the chart data and cluster assignments
5. Elbow or silhouette guidance for choosing the cluster count
6. Custom corridors (choose start and end TMC) and editable corridor names
7. Column mapping for unrecognized files
