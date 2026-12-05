"""A-10 seam driver, stages 4 and 5: as seam_run.py, and the verifier's own `Deps.make_api` seam replaced by a
no-network stub whose `mint` returns a fixed placeholder user. With A10_STUB_FIXTURE=1 the `Deps.run_fixture` seam
is replaced too, because even the built-in `none` fixture signs in through the dev API.

It exists only to observe what the pinned verifier does after the dev-backend step, on an app that has no backend
and no login. It edits no verifier source, and the stub sends nothing anywhere.

Usage: python3 seam_run_stub_user.py <verifier source> <agent home> <verify CLI arguments...>
"""
import os
import sys
from dataclasses import dataclass

src, home = sys.argv[1], sys.argv[2]
sys.path.insert(0, src)
sys.dont_write_bytecode = True
from factory.sandbox import Sandbox  # noqa: E402
from factory.workers import verify  # noqa: E402


@dataclass
class StubUser:
    username: str = "a10-fixture-user"
    account: str = "free"


class StubApi:
    def mint(self, account):
        return StubUser(account=account)

    def __getattr__(self, name):
        raise RuntimeError(f"A-10 stub dev API: the verifier called {name!r}")


deps = verify.Deps(make_api=lambda board_raw, env: StubApi())
if os.environ.get("A10_STUB_FIXTURE") == "1":
    deps.run_fixture = lambda *args, **kwargs: None
sys.exit(verify.main(sys.argv[3:], sandbox=Sandbox(dev_mode=True, home=home), deps=deps))
