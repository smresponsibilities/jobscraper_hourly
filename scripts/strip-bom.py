# scripts/strip-bom.py
# PASS-3: strips UTF-8 BOMs that PowerShell-writing agents leave on JSON files
# (candidate.json, state files) - JSON.parse/JSON.load choke on them.
import sys
for p in sys.argv[1:]:
    raw = open(p, 'rb').read()
    if raw.startswith(b'\xef\xbb\xbf'):
        import json
        json.loads(raw.decode('utf-8-sig'))
        open(p, 'wb').write(raw[3:])
        print('BOM stripped:', p)
    else:
        print('no BOM:', p)