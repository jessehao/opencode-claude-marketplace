import json
import sys

msgs = json.load(sys.stdin)["data"]
for m in msgs:
    if m.get("type") != "assistant":
        continue
    for c in m.get("content", []):
        if c["type"] == "tool":
            st = c.get("state", {})
            print(f"   tool {c.get('name')} -> {st.get('status')}")
            if c.get("name") == "skill":
                text = "".join(p.get("text", "") for p in st.get("content", []))
                for line in text.splitlines():
                    if "Base directory" in line or "note.md" in line:
                        print(f"      {line}")
            if c.get("name") == "read":
                print(f"      input: {json.dumps(st.get('input'))}")
            if c.get("name") == "execute":
                code = st.get("input", {}).get("code", "")
                for line in code.splitlines():
                    if "tools[" in line or "return" in line:
                        print(f"      {line.strip()}")
        elif c["type"] == "text" and c.get("text", "").strip():
            print(f"   final answer: {c['text']!r}")
