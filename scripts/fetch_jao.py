"""Incrementally download Core day-ahead net positions and scheduled exchanges from JAO.

Raw responses are stored unchanged (one gzipped CSV per month and dataset) in
data/raw/<dataset>/YYYY-MM.csv.gz so the aggregation step can be re-run at any time
without hitting JAO again.

Usage:
    python scripts/fetch_jao.py                 # continue from the last stored MTU
    python scripts/fetch_jao.py --start 2024-01-01 --end 2024-02-01
    python scripts/fetch_jao.py --time-budget 30   # stop after ~30 minutes (progress is kept)
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

import pandas as pd
from jao import JaoPublicationToolClient
from jao.exceptions import NoMatchingDataError

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
TZ = "Europe/Amsterdam"
# Core flow-based market coupling went live for delivery day 9 June 2022.
GO_LIVE = pd.Timestamp("2022-06-09", tz=TZ)
DATASETS = {
    "netpos": "query_net_position_fromto",
    "exchanges": "query_scheduled_exchange",
}
OVERLAP_DAYS = 3  # re-download the last few days to pick up late corrections
CHUNK_DAYS = 14   # one save every two weeks of data


def month_file(dataset: str, month: str) -> Path:
    return RAW / dataset / f"{month}.csv.gz"


def last_stored_mtu(dataset: str) -> pd.Timestamp | None:
    files = sorted((RAW / dataset).glob("*.csv.gz"))
    if not files:
        return None
    df = pd.read_csv(files[-1], usecols=["dateTimeUtc"])
    if df.empty:
        return None
    return pd.to_datetime(df["dateTimeUtc"], utc=True).max().tz_convert(TZ)


def save(dataset: str, records: list[dict]) -> int:
    """Merge new records into the monthly files; newer rows win on the same MTU."""
    if not records:
        return 0
    new = pd.DataFrame(records).drop(columns=["id"], errors="ignore")
    new["dateTimeUtc"] = pd.to_datetime(new["dateTimeUtc"], utc=True)
    new["_month"] = new["dateTimeUtc"].dt.tz_convert(TZ).dt.strftime("%Y-%m")
    for month, part in new.groupby("_month"):
        part = part.drop(columns="_month")
        path = month_file(dataset, month)
        if path.exists():
            old = pd.read_csv(path)
            old["dateTimeUtc"] = pd.to_datetime(old["dateTimeUtc"], utc=True)
            part = pd.concat([old, part], ignore_index=True)
        part = (part.drop_duplicates("dateTimeUtc", keep="last")
                    .sort_values("dateTimeUtc"))
        part["dateTimeUtc"] = part["dateTimeUtc"].dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        path.parent.mkdir(parents=True, exist_ok=True)
        part.to_csv(path, index=False, compression="gzip")
    return len(new)


def fetch(client: JaoPublicationToolClient, dataset: str, d_from: pd.Timestamp,
          d_to: pd.Timestamp) -> list[dict]:
    method = getattr(client, DATASETS[dataset])
    for attempt in range(4):
        try:
            return method(d_from=d_from, d_to=d_to)
        except NoMatchingDataError:
            return []
        except Exception as exc:  # network hiccups, 5xx, ...
            wait = 30 * (attempt + 1)
            print(f"  {dataset} {d_from:%Y-%m-%d}: {exc!r}, retrying in {wait}s", flush=True)
            time.sleep(wait)
    raise RuntimeError(f"giving up on {dataset} {d_from} - {d_to}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", help="first delivery day (YYYY-MM-DD), default: continue")
    ap.add_argument("--end", help="last delivery day (YYYY-MM-DD), default: tomorrow")
    ap.add_argument("--time-budget", type=float, default=300,
                    help="stop starting new chunks after this many minutes")
    args = ap.parse_args()

    t0 = time.time()
    client = JaoPublicationToolClient()
    today = pd.Timestamp.now(tz=TZ).normalize()
    end = pd.Timestamp(args.end, tz=TZ) if args.end else today + pd.Timedelta(days=1)
    end = end.replace(hour=23, minute=59)

    for dataset in DATASETS:
        if args.start:
            start = pd.Timestamp(args.start, tz=TZ)
        else:
            last = last_stored_mtu(dataset)
            start = GO_LIVE if last is None else max(
                GO_LIVE, last.normalize() - pd.Timedelta(days=OVERLAP_DAYS))
        print(f"{dataset}: {start:%Y-%m-%d} -> {end:%Y-%m-%d}", flush=True)
        cur = start
        while cur <= end:
            if (time.time() - t0) / 60 > args.time_budget:
                print("time budget reached, stopping; next run continues from here")
                return 0
            chunk_end = min(end, (cur + pd.Timedelta(days=CHUNK_DAYS - 1)).replace(hour=23, minute=59))
            n = save(dataset, fetch(client, dataset, cur, chunk_end))
            print(f"  {cur:%Y-%m-%d}..{chunk_end:%Y-%m-%d}: {n} rows", flush=True)
            cur = (chunk_end + pd.Timedelta(minutes=1)).normalize()
    return 0


if __name__ == "__main__":
    sys.exit(main())
