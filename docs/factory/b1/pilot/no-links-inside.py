"""Exit 0 only if no symlink and no hard-linked non-directory is inside a pilot home. Any error exits non-zero.

One scan of the tree, never retried: a retry could let a later clean scan override a link or an error
seen earlier, or re-check a different directory at the same path (Sol R4 and R5 on 5fe54e8497). Within
the scan, an entry the running server removed between the listing and its own check (a SQLite journal,
a `t3-write-*` temporary file) is skipped: it is no longer inside the home. Every other error, such as
an unreadable directory, fails, so a scan that cannot read the whole tree still refuses the home. The
caller checks the home itself first. Run with `python3 -I`.
"""

import os
import stat
import sys


def scan(directory):
    try:
        entries = list(os.scandir(directory))
    except FileNotFoundError:
        if directory == home:
            raise
        return  # removed after its parent was listed
    for entry in entries:
        try:
            mode = entry.stat(follow_symlinks=False)
        except FileNotFoundError:
            continue  # removed after the listing
        if stat.S_ISLNK(mode.st_mode):
            sys.exit(1)
        if stat.S_ISDIR(mode.st_mode):
            scan(entry.path)
        elif mode.st_nlink > 1:
            sys.exit(1)


home = sys.argv[1]
scan(home)
