# pi-session-cd

**Continue the same pi session across repositories with the destination's tools and project context.**

Use `/cd` to switch working directories within the running [pi coding agent](https://github.com/earendil-works/pi) process. The session keeps its ID, file, name, and conversation history. Pi loads the destination's project instructions (`AGENTS.md`), skills, and extensions.

## Cross-repository integration

![Keep the same pi session while switching repositories and reloading the destination's tools and project context.](https://raw.githubusercontent.com/sublimter/pi-session-cd/main/docs/images/cross-repository-integration.svg)

Replace `<downstream-repository-path>` with the path to the downstream checkout.

```text
/cd "<downstream-repository-path>"
```

See [when pi resumes the session automatically](#resuming-after-a-restart).

## Installation

Switching directories within the same session supports pi `1.12.0` and requires Node.js `22.19.0` or later. Run `pi --version` to check your pi version. Choose one installation method, then start pi or run `/reload` in an open session.

### Install from npm

Install the latest release of [pi-session-cd](https://www.npmjs.com/package/pi-session-cd).

```bash
pi install npm:pi-session-cd
```

To pin a release, replace `<version>` in `pi install npm:pi-session-cd@<version>` with a [published version](https://www.npmjs.com/package/pi-session-cd?activeTab=versions).

### Install from GitHub

```bash
pi install git:github.com/sublimter/pi-session-cd
```

### Load a local copy

Place the package directory under `~/.pi/agent/extensions/`, which is pi's default user extensions directory. If you already have a copy there, update it in place and start pi or run `/reload`.

## Usage

Enter any of these commands in pi.

```text
/cd
/cd ../other-project
/cd ~/projects/demo
/cd "/path/with spaces"
/cd '../My Project'
```

Run `/cd` without arguments to see the current working directory. Type `/cd ~/m` to bring up directory suggestions. Use the arrow keys to select a directory, press `Tab` to complete the path, then press `Enter` to switch.

Matching is case-insensitive and accepts nonconsecutive characters. Completion searches the parent directory of the last path segment. Start that segment with `.` to include matching hidden directories. Run `!pwd` to verify the shell's working directory.

## Resuming after a restart

The extension records the session file for a directory after a successful `/cd` and when you quit an interactive session that has been saved. A plain `pi` launch in that directory checks the record when pi starts with an empty interactive session. Typing during startup cancels a pending automatic resume.

`pi -c` prefers a saved session for the current directory. If you move session X from A to B, its file stays in A's storage directory. When pi selects X on startup in A, the extension looks for the most recent session that still belongs to A. If none exists, it checks A's saved record and otherwise starts a fresh session. In B, `pi` can resume X while `pi -c` can open an older local session Y. Explicit choices such as `--session` and `--resume` take priority.

`/new` starts a separate conversation in the current pi process. If you quit before pi saves that conversation, the previous record may still be used on the next launch.

Moving session X again from B to C updates the working directory in its session file. The record for B then stops matching X. Automatic resume also requires the recorded session storage directory to match your current settings.

## Compatibility

- The `--no-session` flag disables directory switching and automatic resume. Switching requires the agent to be idle with an empty message queue.
- The session file stays at its original path. Use `pi --session <session-file>` to resume it explicitly, including after a fatal switch error if the directory rollback succeeded.
- Cancelling a switch keeps the current session open. A fatal error during the switch can cause pi to exit.
- Use one pi process per session file. Quit the first process before starting pi in the destination directory. If `/cd` detects conflicting history, it stops before overwriting the file. Preserve a copy of the file before investigating the conflict.
- Check compatibility before upgrading pi. See the [implementation and verification notes (Chinese)](https://github.com/sublimter/pi-session-cd/blob/main/docs/design.md) for details on switching, storage, and testing.

## Local development

```bash
git clone https://github.com/sublimter/pi-session-cd.git
cd pi-session-cd
npm install --no-package-lock
npm run check
npm test
pi -e .
```

Licensed under [Apache 2.0](https://github.com/sublimter/pi-session-cd/blob/main/LICENSE).
