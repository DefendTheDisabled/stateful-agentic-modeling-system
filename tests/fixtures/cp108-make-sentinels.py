"""CP-108 admission data: eight PUBLIC, synthetic sentinels, never project/user text.

Run only in a granted ISC GPU claim. The frozen G-PAR helper supplies the independent
HTTP/reference path, binary and shape. This creates measurement outputs, not a server
implementation. The model root is read-only. Output is an exclusively created owned run root.
"""
import argparse
import base64
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import subprocess
from datetime import datetime

import numpy as np

HELPER_SHA = "e1c2f401e10f7ab58e9749568e157d3fd34f2176710ffe704104fb275b9ec80d"
QI1 = "Instruct: Given a question about a software project, retrieve the project note that answers it\nQuery:"
SEEDS = [
    ("query", 64, "How does a background work queue give interactive queries priority?"),
    ("query", 256, "Which configuration selects a GPU model without permitting a CPU fallback?"),
    ("query", 1024, "Why must a vector's model identity agree with the model used for the question?"),
    ("query", 2048, "How is a retired background worker restarted without losing its queued work?"),
    ("document", 64, "A software project records decisions with their evidence and uncertainty."),
    ("document", 256, "The database transaction commits a current document and invalidates any vector made from its old content."),
    ("document", 1024, "The worker refuses an input above its token limit rather than shortening the text and mislabelling its vector."),
    ("document", 2048, "An isolated service runs on a loopback listener with a fresh key. Its owner retains the process handle and verifies shutdown."),
]


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(8 << 20), b""):
            h.update(block)
    return h.hexdigest()


def now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--helper", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    helper = Path(args.helper)
    if sha(helper) != HELPER_SHA:
        raise RuntimeError("frozen G-PAR helper changed")
    out = Path(args.out)
    out.mkdir(parents=False, exist_ok=False)
    (out / "OWNERSHIP.json").write_text(json.dumps({"owner": "ses_e6ca8da2effeTgMlNZxcCfLNdo", "purpose": "cp108-public-sentinel-admission", "created": now()}))
    spec = importlib.util.spec_from_file_location("cp108_frozen_grid", helper)
    gg = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gg)
    for p in (gg.MODELS["Q8_0"], gg.BUNDLE / "llama-server.exe", gg.BUNDLE / "llama-server-impl.dll", gg.BUNDLE / "ggml-cuda.dll", gg.BUNDLE / "llama.dll"):
        pins = json.loads((gg.M / "receipt.json").read_text(encoding="utf-8"))["files"]
        pinned = next(row for row in pins if Path(row["path"]).name == p.name)
        if p.stat().st_size != pinned["bytes"] or sha(p) != pinned["sha256"]:
            raise RuntimeError("native pin mismatch")
    meta = {"status": "running", "started_at": now(), "purpose": "public synthetic binding sentinels", "helper_sha256": HELPER_SHA,
            "harness_sha256": sha(Path(__file__)), "unit": 1, "servers": []}
    receipt = out / "receipt.json"
    gg.save(receipt, meta)
    config = out / "empty-config"
    (config / "llama.cpp").mkdir(parents=True)
    server = gg.Server(gg.MODELS["Q8_0"], 1, out, receipt, meta)
    server.env = {key: os.environ[key] for key in ("SystemRoot", "WINDIR", "TEMP", "TMP", "NUMBER_OF_PROCESSORS") if key in os.environ}
    server.env.update({"PROGRAMDATA": str(config), "APPDATA": str(config), "LLAMA_API_KEY": server.key})
    # G-PAR and Gate1 agree on this one-device shape. Add Gate1's explicit split policy,
    # keeping the actual argv in G-PAR's own receipt (the list is shared, not reconstructed).
    original_popen = subprocess.Popen
    def launch(argv, *pos, **kw):
        if Path(argv[0]).name == "llama-server.exe" and "--embeddings" in argv:
            argv.extend(["--split-mode", "none"])
        return original_popen(argv, *pos, **kw)
    gg.subprocess.Popen = launch
    try:
        server.start()
        props = server.call("/props")
        meta["observed"] = {key: props.get(key) for key in ("total_slots", "model_path", "endpoint_slots", "endpoint_metrics", "ui", "build_info")}
        meta["observed"]["slot_context"] = props.get("default_generation_settings", {}).get("n_ctx")
        rows, vectors = [], []
        for kind, length, seed in SEEDS:
            text = ((seed + " ") * math.ceil(length / (len(seed) + 1)))[:length]
            wire = QI1 + text if kind == "query" else text
            tokens = server.call("/tokenize", {"content": wire, "add_special": True})["tokens"]
            if not tokens or tokens[-1] != 151643 or len(tokens) > 4095:
                raise RuntimeError("sentinel tokenizer refused")
            packed, _ = server.embed([wire])
            native = np.frombuffer(packed[0], dtype="<f4").astype(np.float64)
            stored = (native[:1024] / np.linalg.norm(native[:1024])).astype("<f4")
            vectors.append(stored.astype(np.float64))
            encoded = base64.b64encode(stored.tobytes()).decode("ascii")
            rows.append({"kind": kind, "length": length, "seed": seed, "tokens": len(tokens),
                         "vectorBase64": [encoded[i:i+512] for i in range(0, len(encoded), 512)]})
        a = np.stack(vectors)
        positive = np.sum(a * a, axis=1) / np.linalg.norm(a, axis=1)**2
        negative = np.sum(a * np.roll(a, 1, axis=0), axis=1) / np.linalg.norm(a, axis=1) / np.linalg.norm(np.roll(a, 1, axis=0), axis=1)
        meta["controls"] = {"positive_min": float(positive.min()), "shifted_max": float(negative.max()),
                            "pass": bool(positive.min() >= 0.99999 and negative.max() < 0.999)}
        if not meta["controls"]["pass"]:
            raise RuntimeError("sentinel cosine instrument did not discriminate")
        data = out / "sentinels.json"
        data.write_text(json.dumps(rows, indent=2) + "\n", encoding="utf-8")
        meta["sentinels_sha256"] = sha(data)
        meta["status"] = "ok"
    except Exception as error:
        # Only closed exception type. No raw native/HTTP text or generated key in the receipt.
        meta["status"] = "failed"
        meta["failure_class"] = type(error).__name__
        raise
    finally:
        gg.subprocess.Popen = original_popen
        if server.child is not None:
            server.close()
        meta["finished_at"] = now()
        gg.save(receipt, meta)
    print(json.dumps({"status": meta["status"], "out": str(out), "controls": meta.get("controls")}))


if __name__ == "__main__":
    main()
