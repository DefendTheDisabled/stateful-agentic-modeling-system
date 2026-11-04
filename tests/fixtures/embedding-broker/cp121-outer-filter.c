/* Test-only x86-64 outer ALLOW filter. It freezes nothing and creates no process. */
struct filter { unsigned short code; unsigned char jt, jf; unsigned int k; };
struct program { unsigned short len; const struct filter *filter; };
static long call(long nr, long a, long b, long c) {
    register long r10 __asm__("r10") = 0, r8 __asm__("r8") = 0, r9 __asm__("r9") = 0;
    long result;
    __asm__ volatile("syscall" : "=a"(result) : "a"(nr), "D"(a), "S"(b), "d"(c),
        "r"(r10), "r"(r8), "r"(r9) : "rcx", "r11", "memory");
    return result;
}
int install_outer(void) {
    static const struct filter allow[] = { { 0x06, 0, 0, 0x7fff0000U } };
    struct program p = { 1, allow };
    long nnp = call(157, 38, 1, 0);
    return nnp ? (int)nnp : (int)call(317, 1, 1, (long)&p);
}
