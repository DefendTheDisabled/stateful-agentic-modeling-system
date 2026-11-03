/* CP-stm-093 B: fixed x86-64 LP64 development ABI, compiled by Bun's TinyCC.
 * No generic syscall, arbitrary prctl, loader or fork symbol is exported.
 * CP-stm-121's bounded exec operation is exported ONLY by the shim binding.
 * Header-free so the development binding needs neither a compiler executable nor
 * a host -dev/header package. Publication still requires the Node-API backend.
 */
#if !defined(__x86_64__) || defined(__ILP32__)
#error "SAMS Linux custody is qualified only for the x86-64 LP64 ABI"
#endif

/* Internal only. Raw kernel returns capture negative errno in the operation
 * itself; no libc/errno TLS or runtime linker/compiler packages are required.
 * This function is static and is NOT in the JavaScript symbol table.
 */
static long kernel_call(long nr, long a, long b, long c, long d, long e, long f) {
    register long r10 __asm__("r10") = d;
    register long r8 __asm__("r8") = e;
    register long r9 __asm__("r9") = f;
    long result;
    __asm__ volatile("syscall" : "=a"(result)
        : "a"(nr), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9)
        : "rcx", "r11", "memory");
    return result;
}
static int fd_flags(int fd) { return (int)kernel_call(72, fd, 1, 0, 0, 0, 0); }
static int parent_pid(void) { return (int)kernel_call(110, 0, 0, 0, 0, 0, 0); }
struct sams_pollfd { int fd; short events; short revents; };
struct sams_rlimit { unsigned long soft; unsigned long hard; };
struct sams_filter { unsigned short code; unsigned char jt, jf; unsigned int k; };
struct sams_program { unsigned short length; struct sams_filter *instructions; };

int sams_fd_cloexec(int fd) {
    int flags = fd_flags(fd);
    if (flags < 0) return flags;
    int result = (int)kernel_call(72, fd, 2, flags | 1, 0, 0, 0);
    if (result < 0) return result;
    flags = fd_flags(fd);
    if (flags < 0) return flags;
    return (flags & 1) ? 1 : -5; /* EIO: setter/readback disagreement */
}
int sams_fd_flags(int fd) {
    return fd_flags(fd);
}
int sams_fd_close(int fd) {
    /* Never retry close(EINTR): Linux has already released the descriptor. */
    return (int)kernel_call(3, fd, 0, 0, 0, 0, 0);
}
/* Host-only binding (ffi-linux-launch.ts); NOT in the worker's symbol table.
 * Pack the two nonnegative descriptors into one 64-bit result, avoiding any
 * JS-callable raw pointer/syscall interface. Negative values are kernel errno. */
long sams_launch_pipe(void) {
    int ends[2];
    long result = kernel_call(293, (long)ends, 0x80000, 0, 0, 0, 0); /* pipe2(O_CLOEXEC) */
    if (result < 0) return result;
    int reader = fd_flags(ends[0]), writer = fd_flags(ends[1]);
    if (reader < 0 || writer < 0 || !(reader & 1) || !(writer & 1)) {
        sams_fd_close(ends[0]); sams_fd_close(ends[1]);
        return reader < 0 ? reader : writer < 0 ? writer : -5;
    }
    return (long)(((unsigned long)(unsigned int)ends[1] << 32) | (unsigned int)ends[0]);
}
/* Dedicated supervisor prelude only. A live founder may stall before C by design.
 * Read and close this inherited FD in one synchronous native operation: Bun's
 * stdin and ReadStream wrappers both retained FD0 after iterator return in 1.3.14.
 * Never call this blocking operation in an OpenCode client or model worker. */
int sams_consume_launch_input(void) {
    unsigned char bytes[2];
    long result;
    do { result = kernel_call(0, 0, (long)bytes, 2, 0, 0, 0); } while (result == -4);
    int closed = sams_fd_close(0);
    return result == 1 && bytes[0] == 'C' && (closed == 0 || closed == -4) ? 1 : 0;
}
int sams_lock_try(int fd) {
    return (int)kernel_call(73, fd, 2 | 4, 0, 0, 0, 0); /* LOCK_EX | LOCK_NB */
}
int sams_lock_release(int fd) {
    return (int)kernel_call(73, fd, 8, 0, 0, 0, 0); /* LOCK_UN */
}
long sams_filesystem_type(int fd) {
    /* x86-64 kernel statfs is 120 bytes. Only the first long (f_type) is read.
     * Oversized aligned storage avoids exposing any libc struct to JavaScript. */
    long storage[32];
    long result = kernel_call(138, fd, (long)storage, 0, 0, 0, 0);
    if (result < 0) return result;
    return storage[0];
}
int sams_pidfd_open(int pid) {
    int fd = (int)kernel_call(434, pid, 0, 0, 0, 0, 0);
    if (fd < 0) return fd;
    /* pidfd_open promises CLOEXEC; independently verify, don't repair a failure. */
    int flags = fd_flags(fd);
    if (flags < 0 || !(flags & 1)) {
        int error = flags < 0 ? flags : -5;
        sams_fd_close(fd);
        return error;
    }
    return fd;
}
int sams_pidfd_exited(int fd) {
    if (fd < 0) return -9;
    struct sams_pollfd entry = { fd, 1, 0 }; /* POLLIN */
    int result = (int)kernel_call(7, (long)&entry, 1, 0, 0, 0, 0);
    if (result < 0) return result;
    if (!result) return 0;
    if (entry.revents & (8 | 32)) return -5; /* POLLERR | POLLNVAL != death */
    return (entry.revents & 1) ? 1 : -5;
}
int sams_pidfd_kill(int fd) {
    return (int)kernel_call(424, fd, 9, 0, 0, 0, 0);
}
int sams_parent_pid(void) { return parent_pid(); }
int sams_parent_death_signal(void) {
    int signal = 0;
    int result = (int)kernel_call(157, 2, (long)&signal, 0, 0, 0, 0);
    return result < 0 ? result : signal;
}
int sams_arm_parent_death(int expected_parent) {
    if (parent_pid() != expected_parent) return -3;
    int result = (int)kernel_call(157, 1, 9, 0, 0, 0, 0);
    if (result < 0) return result;
    int signal = sams_parent_death_signal();
    if (signal != 9) return signal < 0 ? signal : -5;
    return parent_pid() == expected_parent ? 0 : -3;
}
int sams_core_hard_available(void) {
    struct sams_rlimit limit;
    int result = (int)kernel_call(97, 4, (long)&limit, 0, 0, 0, 0);
    if (result < 0) return result;
    return limit.hard >= 1 ? 1 : 0;
}
int sams_core_is_one(void) {
    struct sams_rlimit limit;
    int result = (int)kernel_call(97, 4, (long)&limit, 0, 0, 0, 0);
    if (result < 0) return result;
    return limit.soft == 1 && limit.hard == 1 ? 1 : 0;
}
int sams_establish_core_one(void) {
    struct sams_rlimit limit = { 1, 1 };
    int changed = (int)kernel_call(160, 4, (long)&limit, 0, 0, 0, 0);
    if (changed < 0) return changed;
    int result = sams_core_is_one();
    return result == 1 ? 0 : result < 0 ? result : -5;
}
int sams_no_new_privileges(void) {
    return (int)kernel_call(157, 39, 0, 0, 0, 0, 0);
}
int sams_set_no_new_privileges(void) {
    int result = (int)kernel_call(157, 38, 1, 0, 0, 0, 0);
    if (result < 0) return result;
    return sams_no_new_privileges() == 1 ? 0 : -5;
}
int sams_seccomp_capability(void) {
    unsigned int action = 0x7fff0000; /* SECCOMP_RET_ALLOW */
    return (int)kernel_call(317, 2, 0, (long)&action, 0, 0, 0);
}

#define LOAD(offset) { 0x20, 0, 0, offset }
#define EQ(value, yes, no) { 0x15, yes, no, value }
#define BITS(value, yes, no) { 0x45, yes, no, value }
#define RETURN(value) { 0x06, 0, 0, value }
#define ALLOW 0x7fff0000
#define DENY 0x00050001 /* ERRNO(EPERM) */
#ifdef SAMS_FILTER_TEST_TRAP
#define PROCESS_DENY 0x00030000 /* test-only TRAP/SIGSYS, never product build */
#else
#define PROCESS_DENY DENY
#endif

int sams_install_worker_filter(void) {
    /* A fixed, reviewable classic BPF program over seccomp_data (x86-64).
     * clone3 -> ENOSYS enables libc's inspectable clone fallback. This is not
     * a general sandbox: allow threads/ordinary syscalls; freeze two guards.
     */
    static struct sams_filter filter[] = {
        LOAD(4), EQ(0xc000003e, 1, 0), RETURN(0x80000000), /* wrong audit ABI */
        LOAD(0), BITS(0x40000000, 0, 1), RETURN(DENY), /* x32 ABI */
        EQ(435, 0, 1), RETURN(0x00050026), /* clone3: ENOSYS=38 */
        EQ(57, 0, 1), RETURN(PROCESS_DENY), /* fork */
        EQ(58, 0, 1), RETURN(PROCESS_DENY), /* vfork */
        EQ(59, 0, 1), RETURN(PROCESS_DENY), /* execve */
        EQ(322, 0, 1), RETURN(PROCESS_DENY), /* execveat */
        EQ(56, 0, 4), LOAD(16), BITS(0x10000, 1, 0),
        RETURN(PROCESS_DENY), RETURN(ALLOW), /* clone: CLONE_THREAD only */

        EQ(157, 0, 8), LOAD(16), EQ(1, 0, 5), /* prctl(PR_SET_PDEATHSIG) */
        LOAD(24), EQ(9, 0, 2), LOAD(28), EQ(0, 1, 0), RETURN(DENY), RETURN(ALLOW),

        EQ(160, 0, 4), LOAD(16), EQ(4, 0, 1), RETURN(DENY), RETURN(ALLOW),
        /* setrlimit(CORE) denied, all other resource limits unchanged. */
        EQ(302, 0, 8), LOAD(24), EQ(4, 0, 5), /* prlimit64 resource */
        LOAD(32), EQ(0, 0, 2), LOAD(36), EQ(0, 1, 0), RETURN(DENY), RETURN(ALLOW),
        /* CORE with null new_limit is a read and remains allowed. */
        RETURN(ALLOW)
    };
    struct sams_program program = {
        sizeof(filter) / sizeof(filter[0]), filter
    };
    long result = kernel_call(317, 1, 1, (long)&program, 0, 0, 0); /* SET_MODE_FILTER, TSYNC */
    if (result < 0) return (int)result;
    /* Positive returns identify an unsynchronizable TID, not success. */
    return result == 0 ? 0 : -16;
}

/* CP-stm-121: the text-holding but model-free llama worker must spawn its shim.
 * Keep the ABI checks and the two immutable guards; omit ONLY process closure. */
int sams_install_worker_freeze_filter(void) {
    static struct sams_filter filter[] = {
        LOAD(4), EQ(0xc000003e, 1, 0), RETURN(0x80000000),
        LOAD(0), BITS(0x40000000, 0, 1), RETURN(DENY),
        EQ(157, 0, 8), LOAD(16), EQ(1, 0, 5),
        LOAD(24), EQ(9, 0, 2), LOAD(28), EQ(0, 1, 0), RETURN(DENY), RETURN(ALLOW),
        EQ(160, 0, 4), LOAD(16), EQ(4, 0, 1), RETURN(DENY), RETURN(ALLOW),
        EQ(302, 0, 8), LOAD(24), EQ(4, 0, 5),
        LOAD(32), EQ(0, 0, 2), LOAD(36), EQ(0, 1, 0), RETURN(DENY), RETURN(ALLOW),
        RETURN(ALLOW)
    };
    struct sams_program program = { sizeof(filter) / sizeof(filter[0]), filter };
    long result = kernel_call(317, 1, 1, (long)&program, 0, 0, 0);
    return result < 0 ? (int)result : result == 0 ? 0 : -16;
}

/* Shim-only: B's process-closure filter with execve(59) allowed. The same PID
 * replaces itself; every guard survives an ordinary, non-credential exec. */
int sams_install_server_filter(void) {
    static struct sams_filter filter[] = {
        LOAD(4), EQ(0xc000003e, 1, 0), RETURN(0x80000000),
        LOAD(0), BITS(0x40000000, 0, 1), RETURN(DENY),
        EQ(435, 0, 1), RETURN(0x00050026),
        EQ(57, 0, 1), RETURN(PROCESS_DENY),
        EQ(58, 0, 1), RETURN(PROCESS_DENY),
        EQ(322, 0, 1), RETURN(PROCESS_DENY),
        EQ(56, 0, 4), LOAD(16), BITS(0x10000, 1, 0),
        RETURN(PROCESS_DENY), RETURN(ALLOW),
        EQ(157, 0, 8), LOAD(16), EQ(1, 0, 5),
        LOAD(24), EQ(9, 0, 2), LOAD(28), EQ(0, 1, 0), RETURN(DENY), RETURN(ALLOW),
        EQ(160, 0, 4), LOAD(16), EQ(4, 0, 1), RETURN(DENY), RETURN(ALLOW),
        EQ(302, 0, 8), LOAD(24), EQ(4, 0, 5),
        LOAD(32), EQ(0, 0, 2), LOAD(36), EQ(0, 1, 0), RETURN(DENY), RETURN(ALLOW),
        RETURN(ALLOW)
    };
    struct sams_program program = { sizeof(filter) / sizeof(filter[0]), filter };
    long result = kernel_call(317, 1, 1, (long)&program, 0, 0, 0);
    return result < 0 ? (int)result : result == 0 ? 0 : -16;
}

#define SAMS_EXEC_CAP 16384U
#define SAMS_ARG_CAP 64U
#define SAMS_ENV_CAP 32U
static int ordinary_exec_target(const unsigned char *path) {
    /* Kernel x86-64 stat ABI: st_mode is the uint32 at offset 24 (LP64 only).
     * Follow SONAME/installation links, as the artifact verifier does. */
    unsigned long storage[32];
    long result = kernel_call(4, (long)path, (long)storage, 0, 0, 0, 0);
    if (result < 0) return (int)result;
    unsigned int mode = *(unsigned int *)((unsigned char *)storage + 24);
    if ((mode & 0170000) != 0100000 || (mode & 06000)) return -1;
    unsigned char capability[256];
    result = kernel_call(191, (long)path, (long)"security.capability", (long)capability, sizeof(capability), 0, 0);
    /* ENODATA is affirmative absence. Any attribute, including an empty one,
     * or an inability to inspect it refuses; NNP alone is not the PDEATH proof. */
    return result == -61 ? 0 : result < 0 ? (int)result : -1;
}
int sams_exec_block(const unsigned char *block, unsigned int length) {
    /* path\0arg...\0\0KEY=value...\0\0; an empty env is exactly \0\0.
     * No empty argv elements. Validate the EXACT end before even checking target
     * metadata. Static storage owns every string/pointer through execve. */
    static unsigned char bytes[SAMS_EXEC_CAP];
    static const unsigned char *argv[SAMS_ARG_CAP + 1], *envp[SAMS_ENV_CAP + 1];
    unsigned int pos = 0, argc = 0, envc = 0, i;
    if (length > SAMS_EXEC_CAP) return -7;
    if (!block || length < 5) return -22;
    for (i = 0; i < length; i++) bytes[i] = block[i];
    if (bytes[0] != '/') return -22;
    for (;;) {
        if (pos >= length) return -22;
        if (!bytes[pos]) { if (!argc) return -22; pos++; break; }
        if (argc == SAMS_ARG_CAP) return -7;
        argv[argc++] = bytes + pos;
        while (pos < length && bytes[pos]) pos++;
        if (pos == length) return -22;
        pos++;
    }
    argv[argc] = 0;
    if (pos >= length) return -22;
    if (!bytes[pos]) {
        if (length - pos != 2 || bytes[pos + 1]) return -22;
        pos += 2;
    } else {
        for (;;) {
            if (pos >= length) return -22;
            if (!bytes[pos]) { pos++; break; }
            if (envc == SAMS_ENV_CAP) return -7;
            envp[envc++] = bytes + pos;
            unsigned int start = pos, equal = 0;
            while (pos < length && bytes[pos]) { if (bytes[pos] == '=' && pos > start) equal = 1; pos++; }
            if (pos == length || !equal) return -22;
            pos++;
        }
    }
    envp[envc] = 0;
    if (pos != length) return -22;
    int ordinary = ordinary_exec_target(argv[0]);
    if (ordinary != 0) return -4096; /* closed target-metadata refusal, not a launch/driver incident */
    return (int)kernel_call(59, (long)argv[0], (long)argv, (long)envp, 0, 0, 0);
}
