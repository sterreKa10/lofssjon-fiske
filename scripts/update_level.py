"""Hämtar Lofssjöns nivå från VattenData och sparar vattenstand.json bredvid appen."""
import json, os, sys, urllib.request, datetime
URL = 'https://www.vattendata.se/info/Lofssjon_MOH.txt'
DG, SG = 594.25, 587.68
req = urllib.request.Request(URL, headers={'User-Agent': 'Mozilla/5.0 (privat fiskeapp; dagligt nivåvärde)'})
text = urllib.request.urlopen(req, timeout=30).read().decode('utf-8', 'replace')
new = {}
for line in text.splitlines():
    p = line.strip().split(';')
    if len(p) == 2:
        try:
            datetime.date.fromisoformat(p[0]); new[p[0]] = round(float(p[1].replace(',', '.')), 3)
        except ValueError:
            pass
if not new:
    sys.exit('Inga värden i filen')
path = 'vattenstand.json'
old = json.load(open(path)) if os.path.exists(path) else {}
data = {**old.get('data', {}), **new}
out = {'source': 'VattenData (vattendata.se), Lofssjön', 'dg': DG, 'sg': SG, 'data': dict(sorted(data.items()))}
if out != {k: old.get(k) for k in out}:
    out['updated'] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='minutes')
    json.dump(out, open(path, 'w'), ensure_ascii=False, indent=0)
    print('uppdaterad', max(data))
else:
    print('oförändrad')
