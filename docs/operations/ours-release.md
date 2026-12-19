# Release the command-line app

Only the owner decides when to publish. A normal push, a pull request and a manual run with the default options cannot publish. The workflow creates no desktop installers or registry packages.

## First release

1. Open **Actions** on GitHub. Select **Anduril checks** and find the push to `main` you want to release. Wait for a green result and note the commit ID.
2. Select **Anduril CLI release** and click **Run workflow**. Choose `main`. Enter a stable version such as `0.1.18` without the leading `v`. It must be higher than all four source versions, all previous releases and existing version tags. If the first job rejects it, use the suggested number. Daily upstream updates can raise the source versions.
3. **Leave Publish unchecked** and click **Run workflow**. Wait for all five builds and the assembly job to finish. A skipped publish job is expected. Open the run summary and download **verified-release**. Unzip it to find five archives and `SHA256SUMS`. These are run artifacts. Nobody can install them through the public installer yet.
4. Confirm the run used the commit you chose. Check each platform’s build log for the archive inspection and mirror tests. To check the downloaded files yourself, open a terminal in the unzipped directory and run `shasum -a 256 -c SHA256SUMS` on macOS or `sha256sum -c SHA256SUMS` on Linux. Expect five OK results.
5. **This step authorizes public release.** When ready, confirm `main` still points to the tested commit. Start a new run on `main` with the same version, check **Publish publicly after all checks pass**, then click **Run workflow**. The run builds and tests fresh archives. Its publish job checks those same files again, requires successful **Anduril checks** for that exact push to `main`, creates the tag and publishes a GitHub release automatically. There is no further confirmation. If `main` changed, repeat the build-only run first.
6. Open **Releases**. Verify that the new version is marked latest and has all five archives and the checksum file. Follow the [install guide](../user/install.md) from a clean account and run `anduril --version`.

Each runner builds the same checkout twice, once at the server manifest version and once at the requested version. The installer downloads from a temporary local mirror. The tests check broken downloads, start the server, update it, reopen saved data and uninstall. This does not cover every historical database. A source checkout remains a Git checkout. Updating can download a separate runtime, but it does not edit the source tree. The updater checks database compatibility before switching an installed launcher.

## What people may see

- **Apple Silicon** uses an ad hoc signature without Apple notarization. The curl installer ran without a prompt in local testing. A browser may quarantine a downloaded archive and macOS may block launch because it cannot verify the developer. Use the documented installer. Intel Macs need the [source instructions](../user/install.md#build-from-source).
- **Windows x64 and ARM64** use unsigned executables. Windows may show an unknown publisher or SmartScreen warning, and managed devices may block execution. Follow the device administrator’s policy.
- **Linux x64 and ARM64** use unsigned archives for glibc systems. Checksums detect corruption. They do not authenticate the publisher independently of GitHub.

Linux and Windows installation and update remain unproven until their jobs succeed. The automated checks do not exercise browser quarantine, desktop installation or system security prompts.

## Withdraw a bad release

1. Stop recommending the affected version. In **Releases**, open it, choose **Delete** and confirm the release deletion. Keep the tag so nobody can reuse the number. If repository policy prevents deletion, mark the release as affected where permitted and publish a higher corrected version immediately.
2. Verify which version GitHub now offers as latest. If this was the first release, direct users to the source instructions until the fix is available. If a failed publish left a draft, remove the draft and keep the tag.
3. Tell existing users which version is affected. Removing a release does not uninstall it. Preserve their data and avoid forcing a downgrade across database migrations. Fix the problem on `main` and repeat the steps above with a higher version. Never replace files under an existing version.
