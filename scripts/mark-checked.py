#!/usr/bin/env python3
"""Records a manual news check: sets the "Checked <date>" badge, the "Last checked" line and the
   tracked-checked meta of the given articles in every language, then redraws the journal cards.
   Changes no other text: what a check finds is agreed with the site owner first.
       python3 scripts/mark-checked.py 2026-12-28 <slug> [<slug> ...]
"""
import os, re, subprocess, sys
from sitelib import LANGS, human_date

if len(sys.argv) < 3 or not re.fullmatch(r'\d{4}-\d\d-\d\d', sys.argv[1]):
    raise SystemExit(__doc__)
day, slugs = sys.argv[1], sys.argv[2:]
for slug in slugs:
    n = 0
    for code, folder, *_ in LANGS:
        f = os.path.join(folder, 'blog', slug + '.html')
        if not os.path.exists(f): continue
        s = open(f, encoding='utf-8').read()
        if 'name="tracked-checked"' not in s:
            raise SystemExit('%s is not a tracked article' % f)
        s = re.sub(r'(<meta name="tracked-checked" content=")[^"]*', lambda m: m.group(1) + day, s)
        s = re.sub(r'(<span class="checked">)[^<]*', lambda m: m.group(1) + human_date(day, code), s)
        open(f, 'w', encoding='utf-8').write(s); n += 1
    if not n: raise SystemExit('no article called ' + slug)
    print('  %s: %s in %d language(s)' % (slug, day, n))
for script in ('paginate-blog.py', 'sync-header.py'):
    subprocess.run([sys.executable, os.path.join('scripts', script)], check=True, stdout=subprocess.DEVNULL)
