# Core day-ahead net positions & exchanges map

An interactive map of the **Core capacity calculation region** showing, for any period since
flow-based market coupling went live (delivery day 9 June 2022):

- **Zones** coloured by their average day-ahead **net position** (blue = net export, red = net import)
- **Arrows** on every Core border for the average net **scheduled exchange**, from the exporting to the importing zone
- A detail panel with averages, net energy, share of time in each direction, MTU extremes and a daily/weekly chart
- A sortable table of all zones and borders

Periods: all time, last 30 / 90 days, last 12 months, any calendar year, any month, or a custom date
range. The selected period, unit and selection are kept in the URL, so views can be shared as links.

Data comes from the [JAO Publication Tool](https://publicationtool.jao.eu/core/) (Core endpoints
`netPos` and `scheduledExchanges`). These are **market results** of day-ahead coupling,
not measured physical flows.

## How it works

```
GitHub Action (twice daily)
  scripts/fetch_jao.py    -> data/raw/{netpos,exchanges}/YYYY-MM.csv.gz   raw JAO data, per month
  scripts/build_daily.py  -> docs/data/daily.json                         daily sums per zone & border
GitHub Pages serves docs/  (index.html + app.js aggregate any period in the browser)
```

- The fetcher continues from the last stored day and re-downloads the last 3 days to pick up corrections.
- Both 60-minute MTUs (before October 2025) and 15-minute MTUs are handled: every value is weighted by its MTU length,
  so averages are in MW and energies in MWh/TWh.
- The ALEGrO virtual hubs (ALBE, ALDE) are folded into BE and DE-LU, so the BE–DE border shows the ALEGrO exchange.

## Setup

1. Push this repository to GitHub.
2. **Settings → Actions → General → Workflow permissions**: choose *Read and write permissions*.
3. **Actions → Update JAO data → Run workflow** (leave the fields empty). The first run downloads the full
   history since June 2022. It stops itself after ~5 hours if needed; just run it again to continue.
4. **Settings → Pages**: *Deploy from a branch*, branch `main`, folder `/docs`.
5. Open `https://<your-user>.github.io/<repo>/`.

After that the workflow runs on its own at 13:17 and 19:17 CET.

### Running locally

```bash
pip install -r requirements.txt
python scripts/fetch_jao.py --start 2025-01-01   # or no arguments for the full history
python scripts/build_daily.py
python -m http.server -d docs 8000                 # open http://localhost:8000
```

If `build_daily.py` prints "exchange columns not recognised as a Core border", JAO has changed a column name:
add the new spelling to `ALIASES` in `scripts/build_daily.py`.

## Files

| Path | What it is |
|---|---|
| `docs/index.html`, `docs/app.js`, `docs/style.css` | The map page (Leaflet + Chart.js from cdnjs) |
| `docs/data/core_zones.geojson` | Simplified Core bidding zone shapes (Natural Earth 1:50m, DE+LU merged) |
| `docs/data/border_anchors.json` | Where each border arrow is drawn |
| `docs/data/daily.json` | Generated: daily aggregates used by the page |
| `data/raw/` | Generated: raw JAO data, one gzipped CSV per month |

Map tiles © OpenStreetMap contributors © CARTO. Boundaries: Natural Earth (public domain).
