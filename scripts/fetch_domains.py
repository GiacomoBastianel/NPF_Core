"""Download the Core day-ahead final flow-based domain for every hour of the last N days.

For each delivery day one file is written: docs/data/domains/YYYY-MM-DD.json with, per hourly MTU,
the non-redundant (presolved) CNECs (RAM, PTDF per hub, name) and the market net positions of that
MTU. Files older than N days are deleted, so the repository stays small.

With 15-minute MTUs only the first quarter-hour of each hour is kept.

Usage:
    python scripts/fetch_domains.py               # last 90 days
    python scripts/fetch_domains.py --days 3      # quick test
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd
from jao import JaoPublicationToolClient
from jao.exceptions import NoMatchingDataError

ROOT = Path(__file__).resolve().parents[1]
RAW_NP = ROOT / "data" / "raw" / "netpos"
OUT = ROOT / "docs" / "data" / "domains"
TZ = "Europe/Amsterdam"

RAM_KEYS = ("ram", "RAM", "remainingAvailableMargin")
NAME_KEYS = ("cneName", "cnecName", "cne_name", "name")


def first(d: dict, keys, default=None):
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
    return default


def cnec_label(rec: dict) -> str:
    tso = rec.get("tso") or rec.get("TSO") or ""
    cne = first(rec, NAME_KEYS, "?")
    cont = rec.get("contName")
    if not cont and isinstance(rec.get("contingencies"), list) and rec["contingencies"]:
        c0 = rec["contingencies"][0]
        cont = c0.get("contName") or c0.get("name") or c0.get("contingencyName")
    direction = rec.get("direction") or ""
    label = f"{tso} · {cne} · {cont or 'N-0'}"
    return f"{label} ({direction})" if direction else label


def load_netpos() -> pd.DataFrame:
    files = sorted(RAW_NP.glob("*.csv.gz"))[-5:]  # the last few months are enough
    df = pd.concat([pd.read_csv(f) for f in files], ignore_index=True)
    df["dateTimeUtc"] = pd.to_datetime(df["dateTimeUtc"], utc=True)
    df = df.drop_duplicates("dateTimeUtc", keep="last").set_index("dateTimeUtc")
    return df[[c for c in df.columns if c.startswith("hub_")]]


def fetch_mtu(client, mtu: pd.Timestamp) -> list[dict]:
    for attempt in range(4):
        try:
            return client.query_final_domain(mtu=mtu, presolved=True)
        except NoMatchingDataError:
            return []
        except Exception as exc:
            wait = 20 * (attempt + 1)
            print(f"  {mtu}: {exc!r}, retrying in {wait}s", flush=True)
            time.sleep(wait)
    return []


def build_mtu(records: list[dict], mtu: pd.Timestamp, netpos: pd.DataFrame, names: list[str],
              name_idx: dict) -> tuple[dict | None, float]:
    recs = [r for r in records if pd.Timestamp(r.get("dateTimeUtc")).tz_convert("UTC") == mtu]
    if not recs:
        return None, float("nan")
    hubs = sorted(k[5:] for k in recs[0] if k.startswith("ptdf_"))
    if mtu not in netpos.index:
        return None, float("nan")
    row = netpos.loc[mtu]
    np_vec = {h: float(row.get(f"hub_{h}", 0.0) or 0.0) for h in hubs}
    rows, worst = [], -np.inf
    for r in recs:
        ram = first(r, RAM_KEYS)
        if ram is None:
            continue
        p = [float(r.get(f"ptdf_{h}") or 0.0) for h in hubs]
        flow = sum(pi * np_vec[h] for pi, h in zip(p, hubs))
        worst = max(worst, flow - float(ram))
        label = cnec_label(r)
        if label not in name_idx:
            name_idx[label] = len(names)
            names.append(label)
        rows.append([round(float(ram), 1)] + [round(x, 5) for x in p] + [name_idx[label]])
    return {"t": mtu.strftime("%Y-%m-%dT%H:%MZ"), "hubs": hubs,
            "np": [round(np_vec[h], 1) for h in hubs], "c": rows}, worst


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=90)
    ap.add_argument("--time-budget", type=float, default=120, help="minutes")
    args = ap.parse_args()
    t0 = time.time()
    OUT.mkdir(parents=True, exist_ok=True)

    client = JaoPublicationToolClient()
    netpos = load_netpos()
    today = pd.Timestamp.now(tz=TZ).normalize()
    days = pd.date_range(today - pd.Timedelta(days=args.days - 1), today + pd.Timedelta(days=1), freq="D")
    keep = {d.strftime("%Y-%m-%d") for d in days}

    # newest first, so a short time budget still gives the most recent days
    for day in reversed(days):
        if (time.time() - t0) / 60 > args.time_budget:
            print("time budget reached; the next run continues")
            break
        key = day.strftime("%Y-%m-%d")
        path = OUT / f"{key}.json"
        hours = pd.date_range(day, day + pd.Timedelta(days=1), freq="h", inclusive="left").tz_convert("UTC")
        existing = json.loads(path.read_text()) if path.exists() else {"day": key, "names": [], "mtus": []}
        have = {m["t"] for m in existing["mtus"]}
        missing = [h for h in hours if h.strftime("%Y-%m-%dT%H:%MZ") not in have]
        if not missing:
            continue
        names, name_idx = existing["names"], {n: i for i, n in enumerate(existing["names"])}
        added, worst_all = 0, []
        for mtu in missing:
            m, worst = build_mtu(fetch_mtu(client, mtu), mtu, netpos, names, name_idx)
            if m is None:
                continue
            existing["mtus"].append(m)
            worst_all.append(worst)
            added += 1
        if added:
            existing["mtus"].sort(key=lambda m: m["t"])
            existing["names"] = names
            path.write_text(json.dumps(existing, separators=(",", ":")))
            ncnec = int(np.mean([len(m["c"]) for m in existing["mtus"]]))
            print(f"{key}: +{added} MTUs ({len(existing['mtus'])} total, ~{ncnec} CNECs each); "
                  f"market point check, max(flow - RAM) = {max(worst_all):.1f} MW", flush=True)

    for f in OUT.glob("*.json"):
        if f.name != "index.json" and f.stem not in keep:
            f.unlink()
    index = []
    for f in sorted(OUT.glob("*.json")):
        if f.name == "index.json":
            continue
        d = json.loads(f.read_text())
        index.append({"day": d["day"], "mtus": [m["t"] for m in d["mtus"]]})
    (OUT / "index.json").write_text(json.dumps({"days": index}, separators=(",", ":")))
    print(f"index: {len(index)} days with domains")
    return 0


if __name__ == "__main__":
    sys.exit(main())
