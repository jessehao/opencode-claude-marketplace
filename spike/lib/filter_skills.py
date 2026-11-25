import json
import sys

skills = json.load(sys.stdin)["data"]
for s in skills:
    if s["id"].startswith("spike"):
        print(f"   id={s['id']!r} name={s['name']!r}")
        print(f"     path={s['path']} content_len={len(s['content'])}")
