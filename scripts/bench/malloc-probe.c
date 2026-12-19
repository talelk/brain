/*
 * The C library's own counters of a process, for scripts/bench/resident.ts only (docs/architecture.md section 11): loaded with LD_PRELOAD
 * beside the Governor, it writes one line every BRAIN_PROBE_SECONDS (60) to BRAIN_PROBE_FILE: the time, the bytes the pools took from the
 * system (`arena`), the bytes in use in them (`used`), the freed bytes they hold (`free`), what the top of the pool could give back
 * (`top`) and the bytes of large blocks mapped on their own (`mapped`). With BRAIN_PROBE_TRIM set it asks the C library to give the freed
 * pages back (`malloc_trim(0)`) after each line, which is how giving them back is measured without shipping anything. Never in a product.
 * Only the Governor's bundle writes; the runner, given the same environment, does nothing.
 * Built by the harness: cc -shared -fPIC -O2 -o malloc-probe.so malloc-probe.c -lpthread
 */
#define _GNU_SOURCE
#include <malloc.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static void *watch(void *unused) {
  (void)unused;
  const char *path = getenv("BRAIN_PROBE_FILE");
  const char *every = getenv("BRAIN_PROBE_SECONDS");
  const int trim = getenv("BRAIN_PROBE_TRIM") != NULL;
  unsigned seconds = every ? (unsigned)atoi(every) : 60;
  if (!path || seconds == 0) return NULL;
  for (;;) {
    sleep(seconds);
    struct mallinfo2 info = mallinfo2();
    FILE *out = fopen(path, "a");
    if (!out) continue;
    fprintf(out, "{\"pid\":%d,\"at\":%ld,\"arena\":%zu,\"used\":%zu,\"free\":%zu,\"top\":%zu,\"mapped\":%zu,\"chunks\":%zu", (int)getpid(), (long)time(NULL), info.arena, info.uordblks, info.fordblks, info.keepcost, info.hblkhd, info.ordblks);
    if (trim) {
      malloc_trim(0);
      struct mallinfo2 after = mallinfo2();
      fprintf(out, ",\"trimmedFree\":%zu", after.fordblks);
    }
    fprintf(out, "}\n");
    fclose(out);
  }
  return NULL;
}

/* Whether this process is the Governor's bundle (the runner is given the same environment by the harness). */
static int governor(void) {
  char line[4096];
  FILE *in = fopen("/proc/self/cmdline", "r");
  if (!in) return 0;
  size_t n = fread(line, 1, sizeof line - 1, in);
  fclose(in);
  for (size_t at = 0; at < n; at++) if (line[at] == 0) line[at] = ' ';
  line[n] = 0;
  return strstr(line, "governor/dist/main.mjs") != NULL;
}

__attribute__((constructor)) static void start(void) {
  /* Only the Governor's own process: a child it starts has no use for the counters and must not append to the file. */
  unsetenv("LD_PRELOAD");
  if (!governor()) return;
  pthread_t thread;
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_create(&thread, &attr, watch, NULL);
  pthread_attr_destroy(&attr);
}
