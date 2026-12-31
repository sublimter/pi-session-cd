# pi-cd

Add `/cd` to the [pi coding agent](https://github.com/earendil-works/pi). Switch working directories within the same pi process while keeping the session ID, file, name, and history. Pi reloads its tools and project context for the destination. When you start pi there later, you can resume the same session.

## Installation

Switching directories within the same session supports pi `1.12.0` and requires Node.js `22.19.0` or later. Run `pi --version` to check your pi version.

```bash
pi install git:github.com/sublimter/pi-extension-cd
```

Start pi or run `/reload` in an open session. If the source is already in `~/.pi/agent/extensions/pi-cd/`, pi discovers it automatically at startup or on `/reload`.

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

After `/cd` succeeds, the extension records the session file for the destination directory. Quit pi, then run `pi` from that directory to resume the same session automatically. `pi -c` also checks the record if pi's built-in continue command finds no session.

Explicit session flags take precedence. Use `/new` to start a separate conversation. Automatic resume requires interactive mode and a valid saved session.

## Compatibility

- The `--no-session` flag disables directory switching and automatic resume. Switching requires the agent to be idle with an empty message queue.
- The session file stays at its original path. Use `pi --session <session-file>` to resume it explicitly.
- Use one pi process per session file. Quit the first process before starting pi in the destination directory.
- Check compatibility before upgrading pi. See the [implementation and verification notes (Chinese)](docs/design.md) for details on switching, storage, and testing.

## Local development

```bash
git clone https://github.com/sublimter/pi-extension-cd.git
cd pi-extension-cd
npm install --no-package-lock
npm run check
npm test
pi -e .
```

Licensed under [Apache 2.0](LICENSE).
