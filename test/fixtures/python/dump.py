"""Writes the state Python gkeepapi dumps after loading a sync response. Several
responses, the parts of a truncated sync, are loaded in the order given.

    python3 -I dump.py <gkeepapi>/src ../keep-00.json > ../keep-00.python-dump.json
"""
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import _gkeepapi

gkeepapi = _gkeepapi.load(sys.argv[1])

keep = gkeepapi.Keep()
for path in sys.argv[2:]:
    with open(path) as fh:
        changes = json.load(fh)
    if "userInfo" in changes:
        keep._parseUserInfo(changes["userInfo"])
    if "nodes" in changes:
        keep._parseNodes(changes["nodes"])
    keep._keep_version = changes["toVersion"]
json.dump(keep.dump(), sys.stdout, indent=1, sort_keys=True)
