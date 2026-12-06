#!/usr/bin/env python3
"""Fetch the piccon.app profiles your Picture Control Atlas card plan still needs.

Usage:
  1. On the Atlas, click "Download card (.zip)" and unzip it.
  2. pip install playwright        (one time; uses your installed Google Chrome)
  3. python3 get_piccon.py path/to/the/unzipped/folder

It reads CARD-PLAN.txt, opens each piccon.app recipe in Chrome, clicks its
"Download profile" button, and saves the file into NIKON/CUSTOMPC/ under the
slot name from your plan. It only fetches your picks, one at a time with a
pause between them, and stops if piccon.app refuses a page.

piccon.app is a free project by Neil Tesaluna (https://piccon.app/credits).
If it's useful to you, consider supporting it: https://ko-fi.com/yukibend
"""
import re
import sys
import time
from pathlib import Path

LINE = re.compile(r"^(PICCON\d\d\.NCP)\s+C-\d+\s+(.+?)\s+\(get from (https://piccon\.app/recipes/[\w-]+) and save it under this name\)\s*$")
PAUSE_SECONDS = 4


def main() -> int:
    folder = Path(sys.argv[1] if len(sys.argv) > 1 else ".").expanduser().resolve()
    plan = folder / "CARD-PLAN.txt"
    if not plan.exists():
        print(f"No CARD-PLAN.txt in {folder}. Unzip the card first and pass that folder.")
        return 1
    out_dir = folder / "NIKON" / "CUSTOMPC"
    out_dir.mkdir(parents=True, exist_ok=True)

    todo = []
    for line in plan.read_text(encoding="utf-8").splitlines():
        m = LINE.match(line.strip())
        if m:
            name, title, url = m.groups()
            if (out_dir / name).exists():
                print(f"  {name}  {title}: already there, skipping")
            else:
                todo.append((name, title, url))
    if not todo:
        print("Nothing to fetch: every profile on the card is already in NIKON/CUSTOMPC.")
        return 0

    try:
        from playwright.sync_api import sync_playwright, TimeoutError as PWTimeout
    except ImportError:
        print("Playwright isn't installed. Run:  pip install playwright")
        return 1

    print(f"Fetching {len(todo)} profile(s) from piccon.app…")
    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(channel="chrome", headless=True)
        except Exception:
            print("Couldn't start Google Chrome. Install Chrome, or run:  python3 -m playwright install chromium")
            browser = p.chromium.launch(headless=True)
        page = browser.new_context(accept_downloads=True).new_page()
        got = 0
        for i, (name, title, url) in enumerate(todo):
            if i:
                time.sleep(PAUSE_SECONDS)
            try:
                resp = page.goto(url, wait_until="domcontentloaded", timeout=30000)
                if resp is None or resp.status >= 400:
                    print(f"  {name}  {title}: piccon.app answered {resp.status if resp else 'nothing'}. Stopping.")
                    break
                button = page.get_by_role("button", name="Download profile")
                button.wait_for(timeout=15000)
                with page.expect_download(timeout=15000) as dl:
                    button.click()
                tmp = Path(dl.value.path())
                data = tmp.read_bytes()
                if not data.startswith(b"NCP\0"):
                    print(f"  {name}  {title}: the download wasn't a Picture Control file. Stopping.")
                    break
                (out_dir / name).write_bytes(data)
                got += 1
                print(f"  {name}  {title}: saved")
            except PWTimeout:
                print(f"  {name}  {title}: the page didn't offer a download in time. Stopping.")
                break
        browser.close()

    missing = [t for t in todo[got:]]
    print(f"\nDone: {got} of {len(todo)} saved to {out_dir}")
    if missing:
        print("Still missing (download these by hand from piccon.app):")
        for name, title, url in missing:
            print(f"  {name}  {title}  {url}")
        return 1
    print("Copy the NIKON folder to the root of your card.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
