#!/usr/bin/env python3
"""Dump Vashon Island G&CC roster (Men's + Women's) to CSV.

Usage:
  GHIN_JWT=eyJ... python3 dump_vashon_roster.py [outfile.csv]

Get a fresh JWT by running printJwt() in your Apps Script project, or capture
from ghin.com DevTools (an Authorization: Bearer eyJ... header on any
api2.ghin.com request).
"""
import csv, json, os, sys, time, urllib.parse, urllib.request

JWT = os.environ.get('GHIN_JWT')
if not JWT:
    sys.exit('Set GHIN_JWT env var to a per-user JWT (eyJ...)')

CLUBS = [
    (16087, "Vashon Island G&CC - Men's Club"),
    (16507, "Vashon Island G&CC - Women's Club"),
]
HEADERS = {
    'Authorization': f'Bearer {JWT}',
    'Origin': 'https://www.ghin.com',
    'Referer': 'https://www.ghin.com/',
    'User-Agent': 'Mozilla/5.0',
}
FIELDS = [
    'club_id', 'club_name', 'ghin', 'first_name', 'last_name', 'gender',
    'status', 'handicap_index', 'low_hi', 'rev_date', 'membership_code',
    'is_home_club', 'date_added_to_club', 'email',
]

def fetch_page(club_id, page, per_page=100):
    qs = urllib.parse.urlencode({'source': 'GHINcom', 'page': page, 'per_page': per_page})
    url = f'https://api2.ghin.com/api/v1/clubs/{club_id}/golfers.json?{qs}'
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=30) as r:
        body = json.load(r)
        total_pages = int(r.headers.get('total-pages', '1'))
        total_count = int(r.headers.get('total-count', '0'))
    return body.get('golfers', []), total_pages, total_count

def main():
    out = sys.argv[1] if len(sys.argv) > 1 else 'vashon_roster.csv'
    rows = []
    for club_id, club_name in CLUBS:
        page = 1
        while True:
            golfers, total_pages, total = fetch_page(club_id, page)
            print(f'{club_name}: page {page}/{total_pages} — {len(golfers)} rows (total {total})', file=sys.stderr)
            for g in golfers:
                # club roster endpoint returns GHIN as `id`, not `ghin`
                row = {k: g.get(k) for k in FIELDS}
                row['ghin'] = g.get('id')
                rows.append(row)
            if page >= total_pages:
                break
            page += 1
            time.sleep(0.3)
    with open(out, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(rows)
    print(f'Wrote {len(rows)} rows to {out}', file=sys.stderr)

if __name__ == '__main__':
    main()
