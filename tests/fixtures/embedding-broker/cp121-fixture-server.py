#!/usr/bin/python3
"""Public-data HTTP stand-in. No model, native CUDA library, or GPU access."""
import json, os, sys, hashlib, signal, time
from http.server import BaseHTTPRequestHandler, HTTPServer

if "--help" in sys.argv:
    print("--model --alias --host --port --embeddings --pooling --embd-normalize --device --gpu-layers --fit --parallel --ctx-size --batch-size --ubatch-size --no-webui --no-slots --threads --threads-http --log-verbosity --split-mode --api-key")
    sys.exit(0)
if "--list-devices" in sys.argv:
    print("CUDA0: public model-free fixture (16000 MiB, 15000 MiB free)")
    sys.exit(0)
def arg(key): return sys.argv[sys.argv.index(key) + 1]
model, alias, port = arg("--model"), arg("--alias"), int(arg("--port"))
with open(os.path.join(os.path.dirname(model), "cp121-sentinels.json")) as f: sentinels = json.load(f)
trap = os.path.join(os.path.dirname(model), "cp121-trap-term")
if os.path.exists(trap):
    with open(trap) as f: root = f.read()
    def term(*_):
        with open(os.path.join(root, "cp121-term-observed"), "w") as f: f.write("SIGTERM")
    signal.signal(signal.SIGTERM, term)
key = os.environ["LLAMA_API_KEY"]
print("common_params_print_info: CUDA0: public fixture (16000 MiB, 15000 MiB free)", flush=True)
print("using device CUDA0; offloaded 1/1 layers to GPU", flush=True)
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def answer(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    def do_GET(self):
        if self.path == "/health": return self.answer(200, {"status": "ok"})
        if self.headers.get("Authorization") != "Bearer " + key: return self.answer(401, {})
        if self.path == "/v1/models": return self.answer(200, {"data": [{"id": alias}]})
        if self.path == "/props": return self.answer(200, {"model_path": model, "total_slots": int(arg("--parallel")),
            "default_generation_settings": {"n_ctx": 4096}, "build_info": "b11811-dfeea520",
            "ui": False, "endpoint_slots": False, "endpoint_metrics": False})
        self.answer(404, {})
    def do_POST(self):
        if self.headers.get("Authorization") != "Bearer " + key: return self.answer(401, {})
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if os.path.exists(trap) and "PUBLIC CP121 TIMEOUT" in str(request): time.sleep(300)
        if self.path == "/tokenize": return self.answer(200, {"tokens": [1, 151643]})
        if self.path != "/v1/embeddings": return self.answer(404, {})
        rows = []
        for i, text in enumerate(request["input"]):
            vector = sentinels.get(text)
            if vector is None:
                vector = [0.0] * 1024
                vector[int.from_bytes(hashlib.sha256(text.encode()).digest()[:2], "little") % 1024] = 1.0
            rows.append({"index": i, "embedding": vector + [0.0] * 3072})
        self.answer(200, {"data": rows})
HTTPServer(("127.0.0.1", port), Handler).serve_forever()
