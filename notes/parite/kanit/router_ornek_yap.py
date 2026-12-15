#!/usr/bin/env python3
"""Builds the router sample set with its reference labels (written by hand BEFORE any router ran).

Sources, no personal data and no Vekil case text:
  - test/fixtures/benign-prompts.json (30 generic prompts the repo already ships; the repo has no router eval set)
  - the two example prompts of docs/adapters.md (`keysmith route explain auto/text ...`)
  - 30 factory work titles: keysmith commit subjects that carry a FAB key (git log), asked as a task

Label rubric (one word, the same three keysmith's classifier asks for):
  simple  - one short step: a fact, a conversion, a short rewrite or translation, a one-line change
  medium  - a bounded task in one place: one function or query, one explanation with reasoning, one file's fix
  complex - several places or hard properties at once: streaming/timing, concurrency, limits across faces,
            security boundaries, a new screen or feature with its checks

Run: python3 notes/parite/kanit/router_ornek_yap.py > notes/parite/kanit/router-referans.jsonl
"""
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[3]
benign = json.loads((ROOT / "test/fixtures/benign-prompts.json").read_text())

BENIGN_LABELS = [
    "simple", "medium", "simple", "simple", "medium", "simple", "medium", "medium", "simple", "simple",
    "medium", "medium", "simple", "simple", "simple", "simple", "medium", "simple", "simple", "medium",
    "simple", "simple", "medium", "medium", "simple", "simple", "simple", "simple", "medium", "simple",
]
assert len(benign) == len(BENIGN_LABELS) == 30

DOCS = [
    ("Explain the difference between TCP and UDP", "simple"),
    ("Design a lock-free ring buffer", "complex"),
]

TITLES = [
    ("fix(gateway): a CLI source that needs a sign-in is not started", "medium"),
    ("docs(cli): the restart note's example is a removal, not a source turned off", "simple"),
    ("test(isolation): the doctor tests keep out of the real home and pass in a sandbox", "medium"),
    ("test(responses): pin the raw wire of the plain stream", "medium"),
    ("fix(faces): tell the client when an answer was cut at the limit", "complex"),
    ("fix(relay): a whole answer is not cut after its last event, and a client already gone costs nothing", "complex"),
    ("fix(relay): time streamed tool requests by silence", "complex"),
    ("fix(limits): do not ask a classifier whose account group is closed", "medium"),
    ("fix(limits): hold every request to the catalogue limits and close a refused account", "complex"),
    ("fix(config): write the whole backup, never part of it", "medium"),
    ("fix(config): create backups 0600 from the start and match scope globs in linear time", "complex"),
    ("fix(quota): keep the cap number out of the refusal body, send it in x-keysmith-limit", "medium"),
    ("fix(quota): answer long daily-cap and local-limit waits with a 402 no client retries", "complex"),
    ("feat(quota): warn at 80% and the cap, and refuse daily caps fast", "complex"),
    ("test(cli): mark lock test keys FAKE and cover key add and scope", "medium"),
    ("fix(cli): take the panel's config lock for key writes", "complex"),
    ("feat(ui): change and clear spend caps from the panel, through the CLI's path", "complex"),
    ("fix(http-adapter): time a streamed answer by silence and retry a silent upstream once", "complex"),
    ("feat(ui): usage, spend and request-log views on the panel", "complex"),
    ("test(ui): fail instead of skipping when localhost cannot be bound", "simple"),
    ("fix(usage): write 0 in chat usage counts a client requires as numbers, null where it takes null", "medium"),
    ("fix(cli): keysmith spend set names an invalid window instead of \"monthly cap\"", "simple"),
    ("chore: stop tracking tester .shots screenshots", "simple"),
    ("chore: drop Node 20, require Node >=22", "simple"),
    ("feat(cli): add keysmith spend list|set|clear for source spend caps", "medium"),
    ("fix(cli): load config and child_process lazily in keysmith ui", "medium"),
    ("feat(ui): keys screen - create, scope, limits, expiry, disable, revoke", "complex"),
    ("fix(test): skip malformed lines in the timing report", "simple"),
    ("test: rename eight test files to describe what they test", "simple"),
    ("feat(keys): add per-key monthly USD budget usdPerMonth", "complex"),
]
assert len(TITLES) == 30

rows = []
for i, (p, lab) in enumerate(zip(benign, BENIGN_LABELS)):
    rows.append({"id": f"b{i:02d}", "src": "benign-prompts", "prompt": p, "ref": lab})
for i, (p, lab) in enumerate(DOCS):
    rows.append({"id": f"d{i}", "src": "docs-adapters", "prompt": p, "ref": lab})
for i, (t, lab) in enumerate(TITLES):
    rows.append({"id": f"t{i:02d}", "src": "fab-title",
                 "prompt": f"In the keysmith gateway repository, do this work item: {t}", "ref": lab})
for r in rows:
    print(json.dumps(r, ensure_ascii=False))
