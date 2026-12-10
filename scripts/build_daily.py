"""Turn the raw JAO files into one compact daily file for the map (docs/data/daily.json).

For every Core bidding zone (net position) and every Core border (net scheduled exchange,
positive = first zone exports to second zone) and every delivery day it stores:
    s  energy sum in MWh (value x MTU length)      -> average MW = s / d
    d  hours with data
    p  hours with a positive value (exporting / flow in the border's direction)
    n  hours with a negative value (importing / flow against the border's direction)
    lo, hi  lowest and highest MTU value in MW
Works for 60-minute MTUs (before Oct 2025) and 15-minute MTUs (after) alike.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
OUT = ROOT / "docs" / "data" / "daily.json"
TZ = "Europe/Amsterdam"

CORE_ZONES = ["AT", "BE", "CZ", "DE_LU", "FR", "HR", "HU", "NL", "PL", "RO", "SI", "SK"]
# Names as JAO may write them -> zone used on the map. The ALEGrO virtual hubs
# (ALBE, ALDE) are folded into Belgium and Germany, so BE->ALBE->ALDE->DE becomes BE-DE.
ALIASES = {"DE": "DE_LU", "DE_LU": "DE_LU", "DELU": "DE_LU", "LU": "DE_LU",
           "ALBE": "BE", "ALDE": "DE_LU"}
KNOWN = set(CORE_ZONES) | set(ALIASES)
META_COLS = {"id", "dateTimeUtc", "lastModifiedOn", "mtu"}


def norm_zone(z: str) -> str | None:
    z = z.upper()
    z = ALIASES.get(z, z)
    return z if z in CORE_ZONES else None


def parse_border(col: str) -> tuple[str, str] | None:
    """'border_AT_CZ', 'AT_CZ', 'AT>CZ', 'border_DE_LU_FR' ... -> ('AT', 'CZ')"""
    name = re.sub(r"^(border|scheduledExchange|exchange)_?", "", col, flags=re.I)
    tokens = [t for t in re.split(r"[_>\-]", name) if t]
    zones, i = [], 0
    while i < len(tokens):
        two = "_".join(tokens[i:i + 2]).upper()
        if i + 1 < len(tokens) and two in KNOWN:
            zones.append(two); i += 2
        elif tokens[i].upper() in KNOWN:
            zones.append(tokens[i].upper()); i += 1
        else:
            return None
    if len(zones) != 2:
        return None
    a, b = norm_zone(zones[0]), norm_zone(zones[1])
    if a is None or b is None or a == b:
        return None
    return a, b


def load(dataset: str) -> pd.DataFrame:
    files = sorted((RAW / dataset).glob("*.csv.gz"))
    if not files:
        return pd.DataFrame()
    df = pd.concat([pd.read_csv(f) for f in files], ignore_index=True)
    df["dateTimeUtc"] = pd.to_datetime(df["dateTimeUtc"], utc=True)
    df = df.drop_duplicates("dateTimeUtc", keep="last").set_index("dateTimeUtc").sort_index()
    return df.drop(columns=[c for c in df.columns if c in META_COLS], errors="ignore")


# Net position columns that belong to a Core zone. Virtual hubs (ALEGrO's ALBE/ALDE and the
# hubs for exchanges with neighbouring regions, e.g. hub_DE_NO2_BigHub) are left out: JAO's
# hub_<zone> value already includes the zone's exchanges through them.
NP_DIRECT = {z: z for z in CORE_ZONES} | {"DE": "DE_LU", "DELU": "DE_LU"}


def zone_series(df: pd.DataFrame) -> pd.DataFrame:
    out = {}
    for col in df.columns:
        if not col.lower().startswith("hub_"):
            continue
        z = NP_DIRECT.get(col[4:].upper())
        if z is None:
            continue
        v = pd.to_numeric(df[col], errors="coerce")
        out[z] = out[z].fillna(v) if z in out else v
    return pd.DataFrame(out)


def border_series(df: pd.DataFrame) -> tuple[pd.DataFrame, list[str]]:
    directed: dict[tuple[str, str], pd.Series] = {}
    skipped = []
    for col in df.columns:
        pair = parse_border(col)
        if pair is None:
            skipped.append(col)
            continue
        v = pd.to_numeric(df[col], errors="coerce")
        directed[pair] = directed[pair].add(v, fill_value=0) if pair in directed else v
    out = {}
    for a, b in sorted({tuple(sorted(p)) for p in directed}):
        ab, ba = directed.get((a, b)), directed.get((b, a))
        if ab is not None and ba is not None:
            both = pd.concat([ab, ba], axis=1).dropna()
            # if JAO already gives signed values (AT_CZ == -CZ_AT), don't count twice
            if len(both) and (both.iloc[:, 0] + both.iloc[:, 1]).abs().max() < 1:
                net = ab
            else:
                net = ab.sub(ba, fill_value=0)
        else:
            net = ab if ab is not None else -ba
        out[f"{a}>{b}"] = net
    return pd.DataFrame(out), skipped


def mtu_hours(index: pd.DatetimeIndex) -> pd.Series:
    """Length of every MTU in hours, inferred from the spacing of timestamps."""
    t = pd.Series(index, index=index)
    step = (t.shift(-1) - t).dt.total_seconds() / 3600
    step = step.where(step.isin([0.25, 0.5, 1.0]))
    return step.bfill().ffill().fillna(1.0)


def daily(df: pd.DataFrame, days: pd.DatetimeIndex) -> dict:
    if df.empty:
        return {}
    hrs = mtu_hours(df.index)
    local_day = df.index.tz_convert(TZ).normalize()
    result = {}
    for col in df.columns:
        v = df[col]
        ok = v.notna()
        frame = pd.DataFrame({"v": v[ok], "h": hrs[ok], "day": local_day[ok.values]})
        if frame.empty:
            continue
        frame["e"] = frame["v"] * frame["h"]
        frame["pos"] = np.where(frame["v"] > 0, frame["h"], 0.0)
        frame["neg"] = np.where(frame["v"] < 0, frame["h"], 0.0)
        g = frame.groupby("day").agg(s=("e", "sum"), d=("h", "sum"), p=("pos", "sum"), n=("neg", "sum"),
                                       lo=("v", "min"), hi=("v", "max")).reindex(days)
        result[col] = {
            "s": [None if pd.isna(x) else int(round(x)) for x in g["s"]],
            "d": [None if pd.isna(x) else round(float(x), 2) for x in g["d"]],
            "p": [None if pd.isna(x) else round(float(x), 2) for x in g["p"]],
            "n": [None if pd.isna(x) else round(float(x), 2) for x in g["n"]],
            "lo": [None if pd.isna(x) else int(round(x)) for x in g["lo"]],
            "hi": [None if pd.isna(x) else int(round(x)) for x in g["hi"]],
        }
    return result


def write_hourly(zones: pd.DataFrame, days: pd.DatetimeIndex) -> None:
    """Hourly average net position per zone for the 2D scatter (15-min MTUs averaged to hours)."""
    hourly = zones.resample("h").mean()
    start = hourly.index[0]
    # index of the first hour of every delivery day in `days`, so the page can cut any period
    day_start = [int((d.tz_convert("UTC") - start) / pd.Timedelta(hours=1)) for d in days]
    payload = {
        "start": start.strftime("%Y-%m-%dT%H:%MZ"),
        "dayStart": day_start,
        "zones": {z: [None if pd.isna(v) else int(round(v)) for v in hourly[z]] for z in hourly.columns},
    }
    path = OUT.parent / "np_hourly.json"
    path.write_text(json.dumps(payload, separators=(",", ":")))
    print(f"wrote {path.relative_to(ROOT)}: {len(hourly)} hours, {path.stat().st_size/1e6:.2f} MB")


def main() -> None:
    np_raw, ex_raw = load("netpos"), load("exchanges")
    if np_raw.empty and ex_raw.empty:
        raise SystemExit("no raw data yet - run scripts/fetch_jao.py first")
    zones = zone_series(np_raw) if not np_raw.empty else pd.DataFrame()
    borders, skipped = border_series(ex_raw) if not ex_raw.empty else (pd.DataFrame(), [])
    if skipped:
        print(f"ignored {len(skipped)} exchange columns that are not Core-internal borders "
              "(exchanges with neighbouring regions, e.g. FR_ES, DE_NO2_BIGHUB_VH):")
        print("  " + ", ".join(skipped))

    idx = [x.index for x in (zones, borders) if not x.empty]
    first = min(i.min() for i in idx).tz_convert(TZ).normalize()
    last = max(i.max() for i in idx).tz_convert(TZ).normalize()
    days = pd.date_range(first, last, freq="D", tz=TZ)

    payload = {
        "generated": pd.Timestamp.now(tz="UTC").strftime("%Y-%m-%dT%H:%MZ"),
        "source": "JAO Publication Tool, Core day-ahead (netPos, scheduledExchanges)",
        "days": [d.strftime("%Y-%m-%d") for d in days],
        "lastMtu": max(i.max() for i in idx).strftime("%Y-%m-%dT%H:%MZ"),
        "zones": daily(zones, days),
        "borders": daily(borders, days),
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(payload, separators=(",", ":")))
    if not zones.empty:
        write_hourly(zones, days)
    print(f"wrote {OUT.relative_to(ROOT)}: {len(days)} days, {len(payload['zones'])} zones, "
          f"{len(payload['borders'])} borders, {OUT.stat().st_size/1e6:.2f} MB")


if __name__ == "__main__":
    main()
