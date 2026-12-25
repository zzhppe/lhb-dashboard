#!/usr/bin/env python3
"""Fetch one trading day's 龙虎榜 (LHB) data from Eastmoney datacenter API
and write it to data/<YYYY-MM-DD>.json for the LHB dashboard.

Sources (verified 2026-12-25):
  - Summary per board:  RPT_DAILYBILLBOARD_DETAILSNEW
    columns include SECURITY_CODE, SECURITY_NAME_ABBR, CLOSE_PRICE,
    CHANGE_RATE, BILLBOARD_BUY_AMT/SELL_AMT/NET_AMT (in 元）, EXPLANATION
    (real 上榜原因， e.g. 日涨幅偏离值达7% / 连续三个交易日内涨幅偏离值累计达到20%),
    TURNOVERRATE. EXPLAIN is junk flavour text, do NOT use it.
  - Buy seats:  RPT_BILLBOARD_DAILYDETAILSBUY  (top-5 buy seats per board)
  - Sell seats: RPT_BILLBOARD_DAILYDETAILSSELL (top-5 sell seats per board)
    Both carry EXPLANATION per row, so boards are reconstructed by
    (code, reason). A seat row carries both BUY and SELL amounts; the same
    seat appears in both tables with identical amounts -> dedupe by
    (code, reason, seat).

Amounts are converted 元 -> 万元， rounded to 2dp.

Usage:
  python3 fetch_lhb.py 2026-12-24            # fetch one date
  python3 fetch_lhb.py --missing             # fetch recent trading days not yet in data/
Exit codes: 0 ok, 2 no data for that date (holiday / not yet published).
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request

BASE = "https://datacenter-web.eastmoney.com/api/data/v1/get"
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36"}
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "data")

# Key seats the user watches (match by substring on the full营业部 name)
KEY_SEATS = [
    ("彩田路", "华泰彩田路"),
    ("安贞门", "国泰海通安贞门"),
    ("江苏路", "章盟主（江苏路）"),
    ("上海分公司", "国泰海通上海分公司"),
    ("松江中山东路", "国泰海通松江中山东路"),
    ("深股通专用", "深股通专用"),
    ("机构专用", "机构专用"),
    ("浙江互联网", "国信浙江互联网分公司"),
]
WATCHLIST = ["002242", "002086", "002368", "002017"]


def em_get(report, columns, date):
    params = {
        "reportName": report,
        "columns": ",".join(columns),
        "filter": f"(TRADE_DATE='{date}')",
        "pageNumber": 1,
        "pageSize": 500,
        "source": "WEB",
        "client": "WEB",
    }
    url = BASE + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if not payload.get("success"):
        raise RuntimeError(f"{report} failed: {payload.get('message')}")
    return payload["result"]["data"]


def wan(yuan):
    return round(yuan / 10000.0, 2)


def clean_reason(text):
    """'日涨幅偏离值达7%的前5只证券' -> '日涨幅偏离值达7%'"""
    t = (text or "").strip()
    for suf in ("的前5只证券", "的证券", "的前5只"):
        if t.endswith(suf):
            t = t[: -len(suf)]
    return t


def is_3day(reason):
    return "连续三个交易日" in reason or "连续三日" in reason


def fetch_day(date):
    summary_cols = [
        "SECURITY_CODE", "SECURITY_NAME_ABBR", "CLOSE_PRICE", "CHANGE_RATE",
        "BILLBOARD_BUY_AMT", "BILLBOARD_SELL_AMT", "BILLBOARD_NET_AMT",
        "EXPLANATION", "TURNOVERRATE",
    ]
    seat_cols = ["SECURITY_CODE", "EXPLANATION", "OPERATEDEPT_NAME", "BUY", "SELL", "NET"]

    summary = em_get("RPT_DAILYBILLBOARD_DETAILSNEW", summary_cols, date)
    time.sleep(1.2)
    buy_rows = em_get("RPT_BILLBOARD_DAILYDETAILSBUY", seat_cols, date)
    time.sleep(1.2)
    sell_rows = em_get("RPT_BILLBOARD_DAILYDETAILSSELL", seat_cols, date)

    if not summary:
        return None

    # Group buy/sell seat rows by (code, reason)
    def group(rows):
        out = {}
        for r in rows:
            key = (r["SECURITY_CODE"], clean_reason(r["EXPLANATION"]))
            out.setdefault(key, {})[r["OPERATEDEPT_NAME"]] = {
                "seat": r["OPERATEDEPT_NAME"],
                "buy": wan(r["BUY"] or 0),
                "sell": wan(r["SELL"] or 0),
                "net": wan(r["NET"] or 0),
            }
        return out

    buys = group(buy_rows)
    sells = group(sell_rows)

    stocks = {}
    for row in summary:
        code = row["SECURITY_CODE"]
        reason = clean_reason(row["EXPLANATION"])
        board = {
            "reason": reason,
            "is3Day": is_3day(reason),
            "buyTotal": wan(row["BILLBOARD_BUY_AMT"] or 0),
            "sellTotal": wan(row["BILLBOARD_SELL_AMT"] or 0),
            "net": wan(row["BILLBOARD_NET_AMT"] or 0),
            "buy": sorted(
                buys.get((code, reason), {}).values(),
                key=lambda x: -x["buy"],
            )[:5],
            "sell": sorted(
                sells.get((code, reason), {}).values(),
                key=lambda x: -x["sell"],
            )[:5],
        }
        entry = stocks.setdefault(code, {
            "code": code,
            "name": row["SECURITY_NAME_ABBR"],
            "close": row["CLOSE_PRICE"],
            "change": round(row["CHANGE_RATE"], 2),
            "turnover": round(row["TURNOVERRATE"], 2) if row.get("TURNOVERRATE") is not None else None,
            "boards": [],
        })
        if all(b["reason"] != reason for b in entry["boards"]):
            entry["boards"].append(board)

    return {
        "date": date,
        "updated": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime()),
        "totalStocks": len(stocks),
        "stocks": sorted(stocks.values(), key=lambda s: s["code"]),
    }


def key_seat_label(seat_name):
    for needle, label in KEY_SEATS:
        if needle in seat_name:
            if needle == "上海分公司" and "国泰海通" not in seat_name:
                continue
            if needle == "江苏路" and "国泰海通" not in seat_name:
                continue
            return label
    return None


def check_key_hits(day):
    """Return list of (seat_label, seat_name, code, name, buy, sell, net, direction)."""
    hits = []
    for st in day["stocks"]:
        if st["code"] not in WATCHLIST:
            continue
        for board in st["boards"]:
            # NB: several distinct seats can share one name (e.g. two 机构专用
            # seats on the same stock), so dedupe by the full row, not by name.
            seen_rows = set()
            for side in ("buy", "sell"):
                for row in board[side]:
                    key = (row["seat"], row["buy"], row["sell"], row["net"])
                    if key in seen_rows:
                        continue
                    seen_rows.add(key)
                    label = key_seat_label(row["seat"])
                    if not label:
                        continue
                    direction = []
                    if row["buy"] > 0:
                        direction.append(f"买入 {row['buy']:,.2f} 万")
                    if row["sell"] > 0:
                        direction.append(f"卖出 {row['sell']:,.2f} 万")
                    hits.append((label, row["seat"], st["code"], st["name"],
                                 board["reason"], row["buy"], row["sell"],
                                 row["net"], "、".join(direction)))
    return hits


def save_day(day):
    os.makedirs(DATA_DIR, exist_ok=True)
    path = os.path.join(DATA_DIR, f"{day['date']}.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(day, f, ensure_ascii=False, indent=1)
    # Refresh manifest, keep last 5 trading days
    dates = sorted(
        fn[:-5] for fn in os.listdir(DATA_DIR)
        if fn.endswith(".json") and fn != "manifest.json"
    )
    keep = dates[-5:]
    for fn in os.listdir(DATA_DIR):
        if fn.endswith(".json") and fn != "manifest.json" and fn[:-5] not in keep:
            os.remove(os.path.join(DATA_DIR, fn))
    with open(os.path.join(DATA_DIR, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump({"dates": list(reversed(keep)),
                   "updated": day["updated"]}, f, ensure_ascii=False, indent=1)
    return path, keep


def main():
    if len(sys.argv) < 2:
        print("usage: fetch_lhb.py YYYY-MM-DD | --missing")
        return 2
    if sys.argv[1] == "--missing":
        import datetime
        today = datetime.date.today()
        fetched = []
        d = today
        # walk back up to 10 calendar days, fetch trading days we lack
        for _ in range(10):
            ds = d.isoformat()
            path = os.path.join(DATA_DIR, f"{ds}.json")
            if not os.path.exists(path) and d.weekday() < 5:
                try:
                    day = fetch_day(ds)
                except Exception as e:  # noqa: BLE001 - report and continue
                    print(f"{ds}: fetch failed: {e}")
                    d -= datetime.timedelta(days=1)
                    continue
                if day:
                    save_day(day)
                    fetched.append(ds)
                    print(f"{ds}: {day['totalStocks']} stocks")
                    hits = check_key_hits(day)
                    for h in hits:
                        print(f"  KEY-HIT {h[0]} {h[2]}{h[3]} [{h[4]}] {h[8]}（净 {h[7]:,.2f} 万）")
                else:
                    print(f"{ds}: no data (holiday / not published yet)")
            d -= datetime.timedelta(days=1)
            if len(fetched) >= 2:
                break
        return 0

    date = sys.argv[1]
    try:
        day = fetch_day(date)
    except Exception as e:  # noqa: BLE001
        print(f"{date}: fetch failed: {e}")
        return 2
    if not day:
        print(f"{date}: no data (holiday / not published yet)")
        return 2
    path, keep = save_day(day)
    print(f"{date}: {day['totalStocks']} stocks -> {path}; keeping {keep}")
    hits = check_key_hits(day)
    if hits:
        print("KEY-SEAT x WATCHLIST HITS:")
        for h in hits:
            print(f"  {h[0]} {h[2]}{h[3]} [{h[4]}] {h[8]}（净 {h[7]:,.2f} 万）")
    else:
        print("KEY-SEAT x WATCHLIST HITS: none")
    return 0


if __name__ == "__main__":
    sys.exit(main())
