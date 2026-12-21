# Restore Anduril on another computer

## Save two things before you move

1. **Your factory.** Open **Settings → Maintenance → Backups** and choose **Back up now**. Wait for **Last successful backup** and check the date. Choose **Copy file path** to find the `.tar.gz` file on the computer running the server. Copy the file itself to a private external drive. **Back up every day** saves copies on that same computer. If you lose it, you lose those copies too.
2. **Your project folders.** Save each folder separately, including its hidden `.git` folder. If you plan to download the code again, first push all your commits and save any unfinished edits. Otherwise the new computer may be missing work.

The backup includes projects, requests, decisions, chats, available attachments and proof from builds. Anyone with the file can read private messages, code snippets and stored Factory secrets. It leaves out project repositories, provider sign-ins, remote links and chat secrets.

From the Anduril source folder, `node apps/server/dist/bin.mjs factory backup` creates a backup and prints its path. If you start the server with `--base-dir`, add the same option and folder to the backup command. It saves under `backups` inside the Anduril data folder. Settings saves beside that folder, usually in `.anduril-backups`.

**If Anduril warns about a separate job queue, stop here.** Save that queue separately. Anduril can’t yet start that backup on another computer.

## Open your history on the new computer

1. Follow [Build from source](./install.md#build-from-source) through **Install and build**. Stop before starting the server. Keep the terminal open in the Anduril source folder.
2. Copy a backup you trust to the new computer. Leave it compressed. Run this command with the full path to your file and a new, empty data folder outside your projects. Keep the quotes. Use the same data folder in every step.

   ```sh
   node apps/server/dist/bin.mjs factory restore --from "/path/to/backup.tar.gz" --into "/path/to/Restored"
   ```

   Your history is now offline. Keep the original backup.

3. Shut down the old server and every old builder. Make sure they can’t restart and do the same work twice. Only then run this command and type `yes` when asked.

   ```sh
   node apps/server/dist/bin.mjs factory recover --base-dir "/path/to/Restored"
   ```

4. When you see **History is ready**, start the server. Use this command every time you start it so you open the restored factory.

   ```sh
   node apps/server/dist/bin.mjs serve --base-dir "/path/to/Restored" --web-checks
   ```

   Open the new **Pairing URL** privately in your browser. Keep the terminal open. The server can run checks, but each project’s builds are still off.

## Get each project ready

1. Open **Settings → Providers** and sign in again on the new server. Reconnect any services you use. Only display preferences carry over from Settings.
2. Choose **Open Factory workspace** and select the project. On the **Board**, choose **Become the first owner of this project** if prompted. This gives you administrator access to the server. For later projects, choose **Become owner of this project** if asked.
3. Put your saved project folder on the new computer or download a fresh copy from Git. Open **Project setup → Change project folder**. Select the top-level project folder and choose **Use folder**. If asked, open a chat for the project first.
4. If Anduril says a commit is missing or the repository is different, check the folder and get the missing work first. Choose **Use this folder anyway** only if you’re sure you want future builds to start from that copy. It won’t bring back missing code.
5. Check the folder and base branch, then choose **Use this repository**. Follow **Computer setup** to finish any missing checks.
6. If you use other computers for Codex builds, open **Connections → Workers**. Follow **Set up another computer** if shown. Choose **Add builder and copy command** (open **Set up a builder** first if it is closed). Run the new command on the builder computer and follow the [builder sign-in steps](../factory/distributed-checks.md#optional-codex-builders). Choose the builder when it’s ready.
7. Review the model and costs, then turn on the **Build switch** in **Project setup**. Repeat for each project. Check **Backups** on the new server and turn daily backups back on if you want them.

## Check work that was in progress

Anduril won’t resume running builds. Check what finished on the old computer before trying again. Builds that were waiting for approval stay in **Review** on the Board. You can read the old result, but you can’t approve it for delivery. Open the card to see your options. **Build again** starts a new paid build from the reconnected folder. It needs fresh checks and approval.
