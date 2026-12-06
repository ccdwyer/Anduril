// B1-4 CPU helper (macOS only). Read-only: for each pid argument it prints one line,
//   <pid> <start_abstime> <self_ns> <children_ns>
// where self is the process's own user+system CPU and children is the CPU of every child it has
// reaped, both from proc_pid_rusage(RUSAGE_INFO_V2). A pid it cannot read prints "<pid> -".
// Any malformed argument exits 2 before printing anything.
#include <errno.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach_time.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

static int parse_pid(const char *text, int *out) {
  char *end;
  errno = 0;
  long value = strtol(text, &end, 10);
  if (errno != 0 || end == text || *end != '\0' || value <= 0 || value > INT_MAX) return 0;
  *out = (int)value;
  return 1;
}

int main(int argc, char **argv) {
  mach_timebase_info_data_t timebase;
  if (mach_timebase_info(&timebase) != KERN_SUCCESS || timebase.denom == 0) return 2;
  for (int i = 1; i < argc; i++) {
    int pid;
    if (!parse_pid(argv[i], &pid)) return 2;
  }
  for (int i = 1; i < argc; i++) {
    int pid;
    parse_pid(argv[i], &pid);
    struct rusage_info_v2 info;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)&info) != 0) {
      printf("%d -\n", pid);
      continue;
    }
    // CPU times are in Mach absolute time units, which are not nanoseconds on Apple silicon.
    unsigned long long self = (unsigned long long)((__uint128_t)(info.ri_user_time + info.ri_system_time) *
                                                   timebase.numer / timebase.denom);
    unsigned long long children =
        (unsigned long long)((__uint128_t)(info.ri_child_user_time + info.ri_child_system_time) *
                             timebase.numer / timebase.denom);
    printf("%d %llu %llu %llu\n", pid, (unsigned long long)info.ri_proc_start_abstime, self, children);
  }
  return fflush(stdout) == 0 ? 0 : 1;
}
