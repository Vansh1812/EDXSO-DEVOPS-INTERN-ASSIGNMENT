#!/usr/bin/env python3
"""Controlled local scraping / rate-limit verification script (Task 6).

Uses Python standard library only (urllib) to send a safe burst of requests
against our own local edge endpoint and summarize HTTP status code counts.
"""

import argparse
from collections import Counter
import urllib.error
import urllib.request


def run_scrape_test(url: str, count: int, user_agent: str) -> None:
    counts: Counter[str] = Counter()

    for _ in range(count):
        req = urllib.request.Request(
            url,
            method="GET",
            headers={"User-Agent": user_agent},
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                counts[str(resp.status)] += 1
        except urllib.error.HTTPError as err:
            counts[str(err.code)] += 1
        except urllib.error.URLError as err:
            counts[f"ERR:{err.reason}"] += 1

    print(f"Target URL : {url}")
    print(f"User-Agent : {user_agent}")
    print(f"Total Sent : {count}")
    print("Status Code Counts:")
    for code, total in sorted(counts.items()):
        label = ""
        if code == "429":
            label = " (Too Many Requests - NGINX rate limit triggered)"
        elif code == "403":
            label = " (Forbidden)"
        elif code == "401":
            label = " (Unauthorized - auth enforced)"
        elif code == "200":
            label = " (OK)"
        print(f"  {code}: {total}{label}")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Controlled local burst test for NGINX rate limiting"
    )
    parser.add_argument(
        "--url",
        default="http://localhost:8080/api/jobs",
        help="Local target URL (default: http://localhost:8080/api/jobs)",
    )
    parser.add_argument(
        "--count",
        type=int,
        default=100,
        help="Number of rapid requests to send (default: 100)",
    )
    parser.add_argument(
        "--user-agent",
        default="EDXSO-Security-ScrapeTest/1.0 (+controlled-local-test)",
        help="Custom bot User-Agent header",
    )
    args = parser.parse_args()
    run_scrape_test(args.url, args.count, args.user_agent)


if __name__ == "__main__":
    main()
