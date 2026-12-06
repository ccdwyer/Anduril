"""Exit 0 only if a path is neither ~/.t3, inside it, nor holding it. Any error exits non-zero.

The path must be absolute plain ASCII. Names are compared caseless and in one Unicode form (for
the ~/.t3 side), which also covers paths that do not exist yet. Existing paths are then compared by filesystem identity, which catches every other alias
(symlinks, case, Unicode form). Run with `python3 -I`.
"""

import os
import re
import sys
import unicodedata

arg = sys.argv[1]
# Plain ASCII only: T3 trims and re-decodes paths (a trailing U+FEFF, invalid UTF-8), so any other
# character could make it open a different path than the one checked here.
if not re.fullmatch(r"/[A-Za-z0-9._/-]+", arg):
    sys.exit(1)
# Callers create the path as given, so `..` could pass through ~/.t3 before leaving it.
if ".." in arg.split("/"):
    sys.exit(1)


def name_key(path):
    nfd = unicodedata.normalize
    return nfd("NFD", nfd("NFD", path + "/").casefold())


def identity(path):
    try:
        st = os.stat(path)
    except FileNotFoundError:
        return None
    return (st.st_dev, st.st_ino)


def self_and_ancestors(path):
    while True:
        yield path
        parent = os.path.dirname(path)
        if parent == path:
            return
        path = parent


t3 = os.path.realpath(os.path.expanduser("~/.t3"))
path = os.path.realpath(arg)

# Both ways: a path inside ~/.t3, or one that holds it (or what a ~/.t3 link points to).
if name_key(path).startswith(name_key(t3)) or name_key(t3).startswith(name_key(path)):
    sys.exit(1)
t3_id = identity(t3)
# Inside: ~/.t3 is the path or one of its existing ancestors.
if t3_id is not None and t3_id in map(identity, self_and_ancestors(path)):
    sys.exit(1)
# Holding: the path is ~/.t3's target or one of that target's existing ancestors.
path_id = identity(path)
if path_id is not None and path_id in map(identity, self_and_ancestors(t3)):
    sys.exit(1)
sys.exit(0)
