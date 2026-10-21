/* Test-only independent Linux connect errno, captured before any close/runtime
 * translation. Fixed Unix/nonblocking operation, no model or process creation. */
/* Linux x64/glibc test surface. Like the product binding, this does not require
 * distribution development headers in Bun's bundled TinyCC environment. */
static long call3(long number, long a, long b, long c) {
  long answer;
  __asm__ volatile("syscall" : "=a"(answer) : "a"(number), "D"(a), "S"(b), "d"(c) : "rcx", "r11", "memory");
  return answer;
}
int cp093_connect_errno(const char *path) {
  struct { unsigned short family; char path[108]; } address = {0};
  unsigned int length = 0;
  while (path[length] && length < 108) length++;
  if (length > 107) return -22;
  address.family = 1;
  for (unsigned int i = 0; i <= length; i++) address.path[i] = path[i];
  int fd = (int)call3(41, 1, 1 | 0x800 | 0x80000, 0);
  if (fd < 0) return fd;
  int result = (int)call3(42, fd, (long)&address, 2 + length + 1);
  call3(3, fd, 0, 0);
  return result;
}
