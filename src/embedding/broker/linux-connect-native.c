/* Host-only Linux x64 Unix-connect witness. A failed Bun 1.3.14 node:net
 * connect aliases EAGAIN and ECONNREFUSED to ENOENT. Do not authorize M3 from
 * that translated errno. This fixed, nonblocking operation sends no bytes,
 * closes its own CLOEXEC descriptor, and returns the kernel result directly.
 * There is no generic syscall export or worker binding for this operation. */
#if !defined(__x86_64__) || defined(__ILP32__)
#error "Linux connect witness requires the x86-64 LP64 ABI"
#endif
static long call3(long number, long a, long b, long c) {
  long answer;
  __asm__ volatile("syscall" : "=a"(answer) : "a"(number), "D"(a), "S"(b), "d"(c) : "rcx", "r11", "memory");
  return answer;
}
int sams_unix_connect_result(const char *path) {
  struct { unsigned short family; char path[108]; } address = {0};
  unsigned int length = 0;
  while (length < 108 && path[length]) length++;
  if (length > 107) return -22;
  address.family = 1;
  for (unsigned int i = 0; i <= length; i++) address.path[i] = path[i];
  int fd = (int)call3(41, 1, 1 | 0x800 | 0x80000, 0); /* STREAM | NONBLOCK | CLOEXEC */
  if (fd < 0) return fd;
  int result = (int)call3(42, fd, (long)&address, 2 + length + 1);
  call3(3, fd, 0, 0);
  return result;
}
