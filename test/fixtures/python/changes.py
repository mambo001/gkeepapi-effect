"""Edits the notes of a sync response with Python gkeepapi, and writes the
request it then sends to the server, and the state it dumps afterwards.

    python3 -I changes.py <gkeepapi>/src ../keep-00.json > ../keep-00.python-changes.json

The edits are the ones "sends the same changes as Python gkeepapi does" in
test/Keep.test.ts makes. Keep the two in step.
"""
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import _gkeepapi

gkeepapi = _gkeepapi.load(sys.argv[1])
node = gkeepapi.node

with open(sys.argv[2]) as fh:
    responses = [json.load(fh), {"toVersion": "v-next", "nodes": [], "truncated": False}]
requests = []


def send(**kwargs):
    requests.append(kwargs["json"])
    return responses[len(requests) - 1]


keep = gkeepapi.Keep()
keep._keep_api.send = send
keep.sync()

everything = keep.all()
notes = [n for n in everything if isinstance(n, node.Note)]
lists = [n for n in everything if isinstance(n, node.List)]
long_lists = [n for n in lists if len(n.items) >= 3]
labelled = [n for n in everything if len(n.labels) > 0][0]
shared = [n for n in everything if len(n.collaborators) > 0][0]
categorized = [n for n in everything if n.annotations.category is not None][0]
linked = [n for n in everything if n.annotations.links][0]
trashed = list(keep.find(trashed=True))
xxx, yyy, zzz = keep.findLabel("xxx"), keep.findLabel("yyy"), keep.findLabel("zzz")
counts = {
    "notes": len(notes),
    "lists": len(lists),
    "longLists": len(long_lists),
    "trashed": len(trashed),
}

# Notes.
n0, n1, n2, n3 = notes[0], notes[1], notes[2], notes[3]
n0.title = "Changed title"
n0.text = "Changed text"
n1.color = node.ColorValue.Red
n1.pinned = True
n1.archived = True
n2.trash()
n3.delete()
trashed[0].untrash()

# Lists.
l0, l1, l2 = long_lists[0], long_lists[1], long_lists[2]
items = l0.items
items[0].checked = True
items[1].text = "edited"
items[2].delete()
l0.add("new item", False, 12345)
l0.add("at the top", True, node.NewListItemPlacementValue.Top)
l0.add("at the bottom", False, node.NewListItemPlacementValue.Bottom)
items = l1.items
items[0].indent(items[1])
items = l2.items
items[0].indent(items[1])
items[0].indent(items[2])
items[0].dedent(items[1])
items[2].checked = True
items[2].checked = False
l1.settings.checked_listitems_policy = node.CheckedListItemsPolicyValue.Default
l1.title = "Renamed list"

# Labels.
n0.labels.add(xxx)
labelled.labels.remove(zzz)
fresh = keep.createLabel("fresh")
n2.labels.add(fresh)
# keep.deleteLabel(yyy.id), without marking the notes that do not have the
# label as changed. gkeepapi does mark them, and so sends every note again.
# The port deliberately does not.
yyy.delete()
for n in everything:
    if n.labels.get(yyy.id) is not None:
        n.labels.remove(yyy)
xxx.name = "renamed"

# Collaborators.
n1.collaborators.add("new@example.com")
shared.collaborators.remove("other@example.com")

# Annotations.
categorized.annotations.category = node.CategoryValue.Books
linked.annotations.links[0].title = "New link title"

# New nodes.
created = keep.createNote("Brand new", "body")
created.color = node.ColorValue.Teal
groceries = keep.createList("Groceries", [("milk", False), ("eggs", True)])
groceries.items[0].indent(groceries.items[1])

keep.sync()
json.dump(
    {"counts": counts, "request": requests[1], "dump": keep.dump()},
    sys.stdout,
    indent=1,
    sort_keys=True,
)
