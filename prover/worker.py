"""Proof worker. Runs on a rented GPU box and holds no secrets: it knows public programs, public
inputs and one throwaway token that the service made up for this box. Proofs are checked by the
service and by both contracts, so a broken or hostile box can only waste time.

  GET  /health                 -> state of the box
  PUT  /programs/<name>        -> upload a guest program
  POST /jobs?program=<name>    -> body = guest input, returns {id}
  GET  /jobs/<id>              -> status
  GET  /jobs/<id>/proof        -> {programVK, publicValues, proofBytes, ...}
"""
import hashlib, hmac, json, os, queue, re, subprocess, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DIR = os.environ.get("WORK_DIR", "/work")
TOKEN = os.environ["WORKER_TOKEN"]
CMD = os.environ.get("PROVE_CMD", "cargo-zisk-dev")  # tests point this at a stub
STARTED = time.time()
jobs, todo, lock = {}, queue.Queue(), threading.Lock()
os.makedirs(DIR, exist_ok=True)

def ready():
    try:
        return open(os.path.join(DIR, "stage")).read().strip()
    except OSError:
        return "starting"

def run(job):
    base = os.path.join(DIR, job["id"])
    log = open(base + ".log", "wb")
    t = time.time()
    def sh(*args):
        r = subprocess.run([CMD, *args], stdout=log, stderr=log, timeout=int(os.environ.get("JOB_TIMEOUT", "1800")))
        if r.returncode != 0:
            raise RuntimeError(f"{args[0]} exited with {r.returncode}")
    try:
        job["status"] = "proving"
        sh("prove", "-e", os.path.join(DIR, job["program"] + ".elf"), "-i", base + ".in", *(["--gpu"] if os.environ.get("PROVE_GPU", "1") == "1" else []), "--pilfflonk", "-o", base + ".proof")
        sh("export-solidity-calldata", "-p", base + ".proof", "-o", base + ".json")
        job.update(status="done", seconds=round(time.time() - t, 1))
    except Exception as e:  # reported to the service, which decides what to do
        job.update(status="failed", error=str(e)[:300], seconds=round(time.time() - t, 1))
    finally:
        log.close()
        for ext in (".in", ".proof"):
            try:
                os.remove(base + ext)
            except OSError:
                pass

def loop():
    while True:
        job = todo.get()
        while ready() != "ready":
            time.sleep(1)
        run(job)

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a):
        pass
    def reply(self, code, body):
        b = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def ok(self):
        if hmac.compare_digest(self.headers.get("authorization", ""), "Bearer " + TOKEN):
            return True
        self.close_connection = True
        self.reply(401, {"error": "unauthorized"})
        return False
    def body(self, path):
        n = int(self.headers.get("content-length", "0"))
        if n <= 0 or n > 1 << 30:
            raise ValueError("bad length")
        h = hashlib.sha256()
        with open(path, "wb") as f:
            while n:
                c = self.rfile.read(min(n, 1 << 20))
                if not c:
                    raise ValueError("short body")
                h.update(c); f.write(c); n -= len(c)
        return h.hexdigest()
    def do_GET(self):
        if not self.ok():
            return
        p = urlparse(self.path).path
        if p == "/health":
            gpu = subprocess.run(["sh", "-c", "nvidia-smi --query-gpu=name,memory.used,memory.total,utilization.gpu --format=csv,noheader 2>/dev/null"], capture_output=True, text=True).stdout.strip()
            tail = ""
            try:
                tail = open(os.path.join(DIR, "setup.log"), errors="replace").read()[-600:]
            except OSError:
                pass
            return self.reply(200, {"stage": ready(), "uptime": int(time.time() - STARTED), "gpu": gpu, "queue": todo.qsize(), "programs": sorted(f[:-4] for f in os.listdir(DIR) if f.endswith(".elf")), "log": tail})
        m = re.fullmatch(r"/jobs/([0-9a-f]{16})(/proof|/log)?", p)
        if m and m[1] in jobs:
            if not m[2]:
                return self.reply(200, jobs[m[1]])
            f = os.path.join(DIR, m[1] + (".json" if m[2] == "/proof" else ".log"))
            if os.path.exists(f):
                d = open(f, "rb").read()
                return self.reply(200, d if m[2] == "/proof" else {"log": d[-20000:].decode(errors="replace")})
        self.reply(404, {"error": "not found"})
    def do_PUT(self):
        if not self.ok():
            return
        m = re.fullmatch(r"/programs/([a-z0-9-]{1,40})", urlparse(self.path).path)
        if not m:
            return self.reply(404, {"error": "not found"})
        tmp = os.path.join(DIR, m[1] + ".upload")
        digest = self.body(tmp)
        os.replace(tmp, os.path.join(DIR, m[1] + ".elf"))
        self.reply(200, {"sha256": digest})
    def do_POST(self):
        if not self.ok():
            return
        u = urlparse(self.path)
        prog = parse_qs(u.query).get("program", [""])[0]
        if u.path != "/jobs" or not re.fullmatch(r"[a-z0-9-]{1,40}", prog) or not os.path.exists(os.path.join(DIR, prog + ".elf")):
            return self.reply(404, {"error": "unknown program"})
        i = os.urandom(8).hex()
        digest = self.body(os.path.join(DIR, i + ".in"))
        with lock:
            jobs[i] = {"id": i, "program": prog, "status": "queued", "inputSha256": digest, "at": int(time.time())}
        todo.put(jobs[i])
        self.reply(200, jobs[i])

if __name__ == "__main__":
    threading.Thread(target=loop, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("WORKER_PORT", "8000"))), Handler).serve_forever()
