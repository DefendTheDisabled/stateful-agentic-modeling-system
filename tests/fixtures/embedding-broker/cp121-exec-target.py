# Public generated-data fixture; no model, request text, GPU or external dumps.
import ctypes, errno, json, os, subprocess, sys, threading, time
libc = ctypes.CDLL(None, use_errno=True)
def call(nr, *args):
    ctypes.set_errno(0)
    result = libc.syscall(ctypes.c_long(nr), *[ctypes.c_long(x) for x in args])
    return [result, ctypes.get_errno()]
def status(pid):
    result = []
    for tid in os.listdir('/proc/%s/task' % pid):
        with open('/proc/%s/task/%s/status' % (pid, tid)) as f:
            rows = dict(line.split(':', 1) for line in f if ':' in line)
        result.append([int(rows[k].strip()) for k in ['NoNewPrivs', 'Seccomp', 'Seccomp_filters']])
    return result
release = threading.Event()
threads = [threading.Thread(target=release.wait) for _ in range(4)]
for t in threads: t.start()
core = (ctypes.c_ulong * 2)()
getcore = call(97, 4, ctypes.addressof(core))
zero = (ctypes.c_ulong * 2)(0, 1)
out = {'pid': os.getpid(), 'parent': os.getppid(), 'threads': status(os.getpid()), 'core': list(core), 'getcore': getcore,
       'setcore': call(160, 4, ctypes.addressof(zero)), 'prlimit': call(302, 0, 4, ctypes.addressof(zero), 0),
       'readlimit': call(302, 0, 4, 0, ctypes.addressof(core)), 'pdeath_change': call(157, 1, 0), 'clone3': call(435, 0, 0)}
signal = ctypes.c_int()
out['pdeath_get'] = call(157, 2, ctypes.addressof(signal)); out['pdeath'] = signal.value
for name, action in [('fork', lambda: os.fork()), ('subprocess', lambda: subprocess.run(['/usr/bin/true']).returncode)]:
    try:
        value = action()
        if name == 'fork':
            if value == 0: os._exit(0)
            os.waitpid(value, 0)
        out[name] = 0
    except OSError as e: out[name] = e.errno
print(json.dumps(out), flush=True)
if len(sys.argv) > 1 and sys.argv[1] == 'hold': time.sleep(30)
release.set()
for t in threads: t.join()
