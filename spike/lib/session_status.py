import json
import sys

msgs = json.load(sys.stdin)["data"]
status = "pending"
for m in msgs:
    if m.get("type") != "assistant":
        continue
    for c in m.get("content", []):
        # An empty text part appears while the assistant message is still
        # streaming; only non-empty text means the round-trip finished.
        if c.get("type") == "text" and c.get("text", "").strip():
            status = "done"
print(status)
