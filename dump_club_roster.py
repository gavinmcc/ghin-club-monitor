#!/usr/bin/env python3
"""Dump one or more GHIN club rosters to CSV.

Usage:
  GHIN_JWT=eyJ... python3 dump_club_roster.py [CLUB_ID ...] [-o outfile.csv]

With no club IDs, dumps Vashon Island G&CC (Men's 16087 + Women's 16507).
To find a club's ID, look in ghin.com DevTools → Network for a request to
api2.ghin.com/api/v1/clubs/<id>/... while viewing the club.

Get a fresh JWT from ghin.com DevTools: log in, then copy the
Authorization: Bearer eyJ... header from any api2.ghin.com request.
"""
import argparse, csv, json, os, sys, time, urllib.parse, urllib.request

# Vashon Island G&CC Men's + Women's clubs.
DEFAULT_CLUB_IDS = [16087, 16507]
HEADERS = {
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
    ap = argparse.ArgumentParser(description='Dump GHIN club rosters to CSV.')
    ap.add_argument('club_ids', metavar='CLUB_ID', type=int, nargs='*',
                    help=f'GHIN club ID(s) (default: {" ".join(map(str, DEFAULT_CLUB_IDS))}, Vashon Island G&CC)')
    ap.add_argument('-o', '--out', default='club_roster.csv', help='output CSV (default: club_roster.csv)')
    args = ap.parse_args()

    jwt = os.environ.get('GHIN_JWT')
    if not jwt:
        sys.exit('Set GHIN_JWT env var to a per-user JWT (eyJ...)')
    HEADERS['Authorization'] = f'Bearer {jwt}'

    out = args.out
    rows = []
    for club_id in args.club_ids or DEFAULT_CLUB_IDS:
        page = 1
        while True:
            golfers, total_pages, total = fetch_page(club_id, page)
            print(f'Club {club_id}: page {page}/{total_pages} — {len(golfers)} rows (total {total})', file=sys.stderr)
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
