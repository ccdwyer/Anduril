"""A-10 seam driver, stages 2 and 3: runs the pinned verifier's own `main(argv, sandbox=...)` entry point with a
dev-mode Sandbox whose home is a disposable directory owned by the current user.

It edits no verifier source. It supplies the one argument the CLI cannot: the Sandbox home, which the CLI fixes
at the dedicated agent user's home.

Usage: python3 seam_run.py <verifier source> <agent home> <verify CLI arguments...>
"""
import sys

src, home = sys.argv[1], sys.argv[2]
sys.path.insert(0, src)
sys.dont_write_bytecode = True
from factory.sandbox import Sandbox  # noqa: E402
from factory.workers import verify  # noqa: E402

sys.exit(verify.main(sys.argv[3:], sandbox=Sandbox(dev_mode=True, home=home)))
