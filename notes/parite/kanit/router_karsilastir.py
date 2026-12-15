#!/usr/bin/env python3
"""Compares routers on router-referans.jsonl: agreement with the hand-written reference label, latency p50/p95.

  (c) rule baseline: length and keywords, frozen below before the first run (not tuned on the results)
  (a') a small local LLM classifier on Ollama (default qwen2.5:0.5b), asked with keysmith's own
       CLASSIFIER_SYSTEM_PROMPT and max 8 tokens, temperature 0 - the same request keysmith's virtual model
       sends its classifier. It stands in for the Gemma router, whose model file and launchd plist are
       not readable from this run (see the report). Local, no API key, no quota.

Run: python3 router_karsilastir.py router-referans.jsonl [--ollama MODEL] > router-sonuc.json
"""
import json
import re
import sys
import time
import urllib.request

# src/virtual-models.js CLASSIFIER_SYSTEM_PROMPT, copied as text
CLASSIFIER = "Classify the complexity of the user request. Reply with one word only: simple, medium, or complex."
LABELS = ("simple", "medium", "complex")

COMPLEX_WORDS = re.compile(
    r"design|architect|lock-free|concurren|race|lock\b|security|migrat|distributed|refactor|protocol|"
    r"stream|retry|scale|across|every\b", re.I)
TASK_WORDS = re.compile(
    r"implement|write a|function|query|sql|code|review|debug|fix|test|feat|diagnos|compare|explain how|plan", re.I)


def rule_baseline(prompt):
    if len(prompt) > 400 or COMPLEX_WORDS.search(prompt):
        return "complex"
    if len(prompt) < 80 and not TASK_WORDS.search(prompt):
        return "simple"
    return "medium"


def ollama_label(model, prompt, timeout=30):
    body = json.dumps({
        "model": model, "stream": False,
        "options": {"temperature": 0, "num_predict": 8},
        "messages": [{"role": "system", "content": CLASSIFIER}, {"role": "user", "content": prompt}],
    }).encode()
    req = urllib.request.Request("http://127.0.0.1:11434/api/chat", data=body,
                                 headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        text = json.load(r)["message"]["content"]
    m = re.search(r"\b(simple|medium|complex)\b", text.lower())
    return (m.group(1), True) if m else ("medium", False)  # keysmith labels a failed answer medium


def pct(xs, p):
    xs = sorted(xs)
    if not xs:
        return None
    k = max(0, min(len(xs) - 1, round(p / 100 * len(xs) + 0.5) - 1))
    return xs[k]


def score(rows, key):
    agree = sum(1 for r in rows if r[key] == r["ref"])
    conf = {a: {b: 0 for b in LABELS} for a in LABELS}
    for r in rows:
        conf[r["ref"]][r[key]] += 1
    return {"n": len(rows), "agree": agree, "share": round(agree / len(rows), 3), "confusion_ref_to_pred": conf}


def main():
    path = sys.argv[1]
    model = sys.argv[sys.argv.index("--ollama") + 1] if "--ollama" in sys.argv else None
    rows = [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]
    lat_rule, lat_llm, parse_fail, errors = [], [], 0, 0
    if model:
        ollama_label(model, "warm up")  # load the model; not timed
    for r in rows:
        t = time.perf_counter()
        r["rule"] = rule_baseline(r["prompt"])
        lat_rule.append((time.perf_counter() - t) * 1000)
        if model:
            t = time.perf_counter()
            try:
                r["llm"], ok = ollama_label(model, r["prompt"])
                parse_fail += 0 if ok else 1
            except Exception as e:  # an error is counted, never scored as a label
                r["llm"], errors = "error", errors + 1
                r["llm_error"] = type(e).__name__
            lat_llm.append((time.perf_counter() - t) * 1000)
    out = {"n": len(rows), "rule": score(rows, "rule"),
           "rule_ms": {"p50": round(pct(lat_rule, 50), 4), "p95": round(pct(lat_rule, 95), 4)}}
    if model:
        scored = [r for r in rows if r["llm"] != "error"]
        out["llm_model"] = model
        out["llm"] = score(scored, "llm") if scored else None
        out["llm_errors"] = errors
        out["llm_unparsed_answers_scored_medium"] = parse_fail
        out["llm_ms"] = {"p50": round(pct(lat_llm, 50), 1), "p95": round(pct(lat_llm, 95), 1)}
    by_src = {}
    for r in rows:
        s = by_src.setdefault(r["src"], {"n": 0, "rule": 0, "llm": 0})
        s["n"] += 1
        s["rule"] += r["rule"] == r["ref"]
        s["llm"] += r.get("llm") == r["ref"]
    out["by_source"] = by_src
    out["rows"] = [{k: r[k] for k in ("id", "ref", "rule", "llm") if k in r} for r in rows]
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
