import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createEventBus,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import cd from "../extensions/cd.js";

async function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-cd-test-")));
  const old = join(root, "old");
  const target = join(root, "new");
  const spaced = join(root, "新目录 space");
  const sessions = join(root, "sessions");
  for (const dir of [old, target, spaced, sessions]) mkdirSync(dir);
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    rmSync(root, { recursive: true, force: true });
  });
  const notices = [];
  const handlers = new Map();
  const providers = [];
  const inputs = new Set();
  let command;
  const pi = {
    events: createEventBus(),
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => { const index = list.indexOf(handler); if (index >= 0) list.splice(index, 1); };
    },
    registerCommand(_name, options) { command = options; },
    getCommands: () => [{ name: "cd", source: "extension", sourceInfo: {
      path: fileURLToPath(new URL("../extensions/cd.js", import.meta.url)),
    } }],
    sendUserMessage() { throw new Error("Unexpected auto-resume in a directory unit test"); },
  };
  async function emit(event, context) {
    for (const handler of handlers.get(event.type) ?? []) await handler(event, context);
  }
  let ctx = {
    mode: "print", cwd: old,
    sessionManager: SessionManager.create(old, sessions),
    isIdle: () => true, hasPendingMessages: () => false,
    ui: {
      notify: (text, level) => notices.push({ text, level }), getEditorText: () => "",
      addAutocompleteProvider: (factory) => providers.push(factory),
      onTerminalInput: (handler) => { inputs.add(handler); return () => inputs.delete(handler); },
    },
    switchSession: async (file, options) => {
      const previous = ctx;
      const manager = SessionManager.open(file, previous.sessionManager.getCustomSessionDir());
      await emit({ type: "session_shutdown", reason: "resume" }, previous);
      previous.isIdle = () => { throw new Error("This extension ctx is stale after session replacement"); };
      handlers.clear();
      providers.length = 0;
      cd(pi);
      ctx = { ...ctx, cwd: manager.getCwd(), sessionManager: manager, isIdle: () => true };
      await start("resume");
      await options.withSession(ctx);
      return { cancelled: false };
    },
  };
  async function start(reason = "startup") {
    await emit({ type: "session_start", reason }, ctx);
    await emit({ type: "resources_discover", reason: reason === "reload" ? "reload" : "startup", cwd: ctx.cwd }, ctx);
  }
  cd(pi);
  await start();
  return {
    root, old, target, spaced, sessions, notices, pi, start, emit,
    decorate: (base) => providers.reduce((provider, factory) => factory(provider), base),
    get command() { return command; }, get ctx() { return ctx; },
  };
}

function useHome(t, home) {
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
}

test("completes ~/m with directory candidates like the command menu", async (t) => {
  const f = await workspace(t);
  useHome(t, f.root);
  for (const name of ["mobile-device-local-ios18", "Movies", "Music", ".music"]) mkdirSync(join(f.root, name));
  writeFileSync(join(f.root, "music.txt"), "not a directory");
  const items = await f.command.getArgumentCompletions("~/m");
  assert.deepEqual(items.map((item) => item.value), [
    "~/mobile-device-local-ios18/", "~/Movies/", "~/Music/",
  ]);
  assert.deepEqual(items.map((item) => item.label), ["mobile-device-local-ios18/", "Movies/", "Music/"]);
});

test("matches nonconsecutive letters and ranks a close match first", async (t) => {
  const f = await workspace(t);
  mkdirSync(join(f.old, "mobile-device-local-ios18"));
  mkdirSync(join(f.old, "mdl18-short"));
  const items = await f.command.getArgumentCompletions("mdl18");
  assert.deepEqual(items.map((item) => item.value), ["mdl18-short/", "mobile-device-local-ios18/"]);
});

for (const [label, input, expected] of [
  ["relative", () => "../n", () => "../new/"],
  ["absolute", (f) => `${f.root}/n`, (f) => `${f.root}/new/`],
  ["home root", () => "~", () => "~/new/"],
  ["parent contents", () => "../", () => "../new/"],
]) {
  test(`completes ${label} directory paths`, async (t) => {
    const f = await workspace(t);
    useHome(t, f.root);
    const items = await f.command.getArgumentCompletions(input(f));
    assert.ok(items.some((item) => item.value === expected(f)));
  });
}

test("matches case-insensitively while preserving the directory name", async (t) => {
  const f = await workspace(t);
  mkdirSync(join(f.old, "Movies"));
  const items = await f.command.getArgumentCompletions("mV");
  assert.deepEqual(items, [{ value: "Movies/", label: "Movies/" }]);
});

for (const quote of ["", '"', "'"]) {
  test(`completes a spaced Unicode directory with ${quote || "automatic"} quotes`, async (t) => {
    const f = await workspace(t);
    const items = await f.command.getArgumentCompletions(`${quote}../新sp`);
    const wrapper = quote || '"';
    assert.deepEqual(items, [{ value: `${wrapper}../新目录 space/${wrapper}`, label: "新目录 space/" }]);
    await f.command.handler(items[0].value, f.ctx);
    assert.equal(f.ctx.cwd, f.spaced);
  });
}

test("shows only symlinks to directories, not broken links or links to files", async (t) => {
  const f = await workspace(t);
  writeFileSync(join(f.old, "file.txt"), "not a directory");
  symlinkSync(f.target, join(f.old, "link-dir"), "dir");
  symlinkSync(join(f.old, "file.txt"), join(f.old, "link-file"));
  symlinkSync(join(f.old, "missing"), join(f.old, "link-broken"));
  assert.deepEqual(await f.command.getArgumentCompletions("link"), [{ value: "link-dir/", label: "link-dir/" }]);
});

test("shows hidden directories only for an explicit dot prefix", async (t) => {
  const f = await workspace(t);
  mkdirSync(join(f.old, ".config"));
  assert.equal(await f.command.getArgumentCompletions("conf"), null);
  assert.deepEqual(await f.command.getArgumentCompletions(".co"), [{ value: ".config/", label: ".config/" }]);
});

test("returns no menu for missing parents or unmatched directory names", async (t) => {
  const f = await workspace(t);
  assert.equal(await f.command.getArgumentCompletions("missing/"), null);
  assert.equal(await f.command.getArgumentCompletions("zz-no-match"), null);
  assert.equal(f.ctx.cwd, f.old);
  assert.deepEqual(f.notices, []);
});

test("completes from the current directory after a session replacement", async (t) => {
  const f = await workspace(t);
  mkdirSync(join(f.old, "old-only"));
  mkdirSync(join(f.target, "new-only"));
  await f.command.handler(f.target, f.ctx);
  assert.deepEqual(await f.command.getArgumentCompletions("new"), [{ value: "new-only/", label: "new-only/" }]);
  assert.equal(await f.command.getArgumentCompletions("old"), null);
});

test("pi's autocomplete provider inserts a selected directory without duplicating quotes", async (t) => {
  const f = await workspace(t);
  f.ctx.mode = "tui";
  await f.start();
  const provider = f.decorate(new CombinedAutocompleteProvider([{ name: "cd", ...f.command }], f.old));
  const input = '/cd "../新sp"';
  const cursor = input.length - 1;
  const suggestions = await provider.getSuggestions([input], 0, cursor, {});
  const selected = suggestions.items.find((item) => item.label === "新目录 space/");
  assert.ok(selected);
  const inserted = provider.applyCompletion([input], 0, cursor, selected, suggestions.prefix);
  assert.deepEqual(inserted.lines, ['/cd "../新目录 space/"']);
  assert.equal(inserted.cursorCol, inserted.lines[0].length - 1);
});

for (const closed of [true, false]) {
  test(`single-quote completion ${closed ? "replaces an existing quote" : "creates a quote"} and keeps the cursor inside`, async (t) => {
    const f = await workspace(t);
    f.ctx.mode = "tui";
    await f.start();
    const provider = f.decorate(new CombinedAutocompleteProvider([{ name: "cd", ...f.command }], f.old));
    const input = `/cd '../新sp${closed ? "'" : ""}`;
    const cursor = input.length - (closed ? 1 : 0);
    const suggestions = await provider.getSuggestions([input], 0, cursor, { signal: new AbortController().signal });
    const selected = suggestions.items.find((item) => item.label === "新目录 space/");
    const inserted = provider.applyCompletion([input], 0, cursor, selected, suggestions.prefix);
    assert.deepEqual(inserted.lines, ["/cd '../新目录 space/'"]);
    assert.equal(inserted.cursorCol, inserted.lines[0].length - 1);
    await f.command.handler(inserted.lines[0].slice(4), f.ctx);
    assert.equal(f.ctx.cwd, f.spaced);
  });
}

test("single-quoted completion can continue into a nested spaced directory", async (t) => {
  const f = await workspace(t);
  mkdirSync(join(f.spaced, "Next Folder"));
  f.ctx.mode = "tui";
  await f.start();
  const provider = f.decorate(new CombinedAutocompleteProvider([{ name: "cd", ...f.command }], f.old));
  const input = "/cd '../新sp'";
  const suggestions = await provider.getSuggestions([input], 0, input.length - 1, { signal: new AbortController().signal });
  const first = provider.applyCompletion([input], 0, input.length - 1, suggestions.items[0], suggestions.prefix);
  const text = first.lines[0].slice(0, first.cursorCol) + "Ne" + first.lines[0].slice(first.cursorCol);
  const cursor = first.cursorCol + 2;
  const nested = await provider.getSuggestions([text], 0, cursor, { signal: new AbortController().signal });
  const second = provider.applyCompletion([text], 0, cursor, nested.items[0], nested.prefix);
  assert.deepEqual(second.lines, ["/cd '../新目录 space/Next Folder/'"]);
  await f.command.handler(second.lines[0].slice(4), f.ctx);
  assert.equal(f.ctx.cwd, join(f.spaced, "Next Folder"));
});

test("Tab can complete a simple single-quoted relative directory", async (t) => {
  const f = await workspace(t);
  const folder = join(f.old, "My Folder");
  mkdirSync(folder);
  f.ctx.mode = "tui";
  await f.start();
  const provider = f.decorate(new CombinedAutocompleteProvider([{ name: "cd", ...f.command }], f.old));
  const input = "/cd 'My";
  let result = input;
  if (provider.shouldTriggerFileCompletion([input], 0, input.length)) {
    const suggestions = await provider.getSuggestions([input], 0, input.length, {
      force: true, signal: new AbortController().signal,
    });
    result = provider.applyCompletion([input], 0, input.length, suggestions.items[0], suggestions.prefix).lines[0];
  }
  assert.equal(result, "/cd 'My Folder/'");
  await f.command.handler(result.slice(4), f.ctx);
  assert.equal(f.ctx.cwd, folder);
});

test("forced /cd completion selects directories instead of matching files and quotes spaced names", async (t) => {
  const f = await workspace(t);
  mkdirSync(join(f.old, "My Folder"));
  writeFileSync(join(f.old, "My File.txt"), "not a directory");
  f.ctx.mode = "tui";
  await f.start();
  const provider = f.decorate(new CombinedAutocompleteProvider([{ name: "cd", ...f.command }], f.old));
  const input = "/cd My";
  const suggestions = await provider.getSuggestions([input], 0, input.length, {
    force: true, signal: new AbortController().signal,
  });
  assert.deepEqual(suggestions.items.map((item) => item.label), ["My Folder/"]);
  const result = provider.applyCompletion([input], 0, input.length, suggestions.items[0], suggestions.prefix);
  assert.deepEqual(result.lines, ['/cd "My Folder/"']);
  assert.equal(result.cursorCol, result.lines[0].length - 1);
  await f.command.handler(result.lines[0].slice(4), f.ctx);
  assert.equal(f.ctx.cwd, join(f.old, "My Folder"));
});

for (const quote of ["'", '"']) {
  test(`leading argument spaces do not duplicate ${quote} quotes`, async (t) => {
    const f = await workspace(t);
    f.ctx.mode = "tui";
    await f.start();
    const provider = f.decorate(new CombinedAutocompleteProvider([{ name: "cd", ...f.command }], f.old));
    const input = `/cd  ${quote}../新sp${quote}`;
    const cursor = input.length - 1;
    const suggestions = await provider.getSuggestions([input], 0, cursor, { signal: new AbortController().signal });
    const result = provider.applyCompletion([input], 0, cursor, suggestions.items[0], suggestions.prefix);
    assert.deepEqual(result.lines, [`/cd  ${quote}../新目录 space/${quote}`]);
    assert.equal(result.cursorCol, result.lines[0].length - 1);
    await f.command.handler(result.lines[0].slice(4), f.ctx);
    assert.equal(f.ctx.cwd, f.spaced);
  });
}

for (const [label, input, destination] of [
  ["absolute", (f) => f.target, "target"],
  ["relative", () => "../new", "target"],
  ["unquoted spaces", () => "../新目录 space", "spaced"],
  ["double quotes", () => '"../新目录 space"', "spaced"],
  ["single quotes", () => "'../新目录 space'", "spaced"],
]) {
  test(`switches ${label} paths, including before the first message`, async (t) => {
    const f = await workspace(t);
    const source = f.ctx.sessionManager;
    await f.command.handler(input(f), f.ctx);
    assert.equal(f.ctx.cwd, f[destination]);
    assert.equal(f.ctx.sessionManager.getHeader().cwd, f[destination]);
    assert.equal(f.ctx.sessionManager.getSessionId(), source.getSessionId());
    assert.equal(f.ctx.sessionManager.getSessionFile(), source.getSessionFile());
    assert.deepEqual(readdirSync(f.sessions), [source.getSessionFile().split("/").at(-1)]);
    assert.equal(statSync(f.ctx.sessionManager.getSessionFile()).mode & 0o777, 0o600);
    assert.match(f.notices.at(-1).text, new RegExp(f[destination]));
  });
}

test("shows the current directory without changing it when no path is given", async (t) => {
  const f = await workspace(t);
  await f.command.handler("  ", f.ctx);
  assert.equal(f.ctx.cwd, f.old);
  assert.match(f.notices.at(-1).text, /Usage: \/cd <path>/);
  assert.ok(f.notices.at(-1).text.includes(f.old));
  assert.deepEqual(readdirSync(f.sessions), []);
});

test("does not replace a session for the same directory", async (t) => {
  const f = await workspace(t);
  const id = f.ctx.sessionManager.getSessionId();
  await f.command.handler(".", f.ctx);
  assert.equal(f.ctx.sessionManager.getSessionId(), id);
  assert.deepEqual(readdirSync(f.sessions), []);
});

test("expands ~ and ~/ paths", async (t) => {
  const f = await workspace(t);
  await f.command.handler("~", f.ctx);
  assert.equal(f.ctx.cwd, realpathSync(homedir()));
  const home = process.env.HOME;
  process.env.HOME = f.root;
  try {
    await f.command.handler("~/new", f.ctx);
    assert.equal(f.ctx.cwd, f.target);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
});

test("uses the physical directory when given a symlink", async (t) => {
  const f = await workspace(t);
  symlinkSync(f.target, join(f.old, "link"), "dir");
  await f.command.handler("link", f.ctx);
  assert.equal(f.ctx.cwd, f.target);
});

for (const [label, input] of [
  ["missing directory", "missing"],
  ["regular file", "file.txt"],
  ["unclosed quote", '"../new'],
  ["empty quoted path", '""'],
]) {
  test(`rejects a ${label} without touching the original session`, async (t) => {
    const f = await workspace(t);
    writeFileSync(join(f.old, "file.txt"), "not a directory");
    const id = f.ctx.sessionManager.getSessionId();
    await f.command.handler(input, f.ctx);
    assert.equal(f.ctx.cwd, f.old);
    assert.equal(f.ctx.sessionManager.getSessionId(), id);
    assert.equal(f.notices.at(-1).level, "error");
    assert.deepEqual(readdirSync(f.sessions), []);
  });
}

for (const state of ["streaming", "queued"]) {
  test(`refuses to move while messages are ${state}`, async (t) => {
    const f = await workspace(t);
    f.ctx.isIdle = () => state !== "streaming";
    f.ctx.hasPendingMessages = () => state === "queued";
    await f.command.handler(f.target, f.ctx);
    assert.equal(f.ctx.cwd, f.old);
    assert.equal(f.notices.at(-1).level, "warning");
    assert.deepEqual(readdirSync(f.sessions), []);
  });
}

test("keeps the same file, name, full history and active branch", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  source.appendSessionInfo("Keep this name");
  const message = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  const first = source.appendMessage(message("Keep the first message"));
  source.appendMessage(message("Abandoned branch"));
  source.branch(first);
  source.appendMessage(message("Keep the active branch"));
  const branch = source.getBranch();
  const entries = source.getEntries();
  const sourceFile = source.getSessionFile();
  const [header, ...history] = readFileSync(sourceFile, "utf8").split("\n");
  await f.command.handler(f.target, f.ctx);
  assert.equal(f.ctx.sessionManager.getSessionId(), source.getSessionId());
  assert.equal(f.ctx.sessionManager.getSessionFile(), sourceFile);
  assert.equal(f.ctx.sessionManager.getSessionName(), "Keep this name");
  assert.deepEqual(f.ctx.sessionManager.getEntries(), entries);
  assert.deepEqual(f.ctx.sessionManager.getBranch(), branch);
  assert.equal(f.ctx.sessionManager.getLeafId(), source.getLeafId());
  const [updatedHeader, ...updatedHistory] = readFileSync(sourceFile, "utf8").split("\n");
  assert.deepEqual(JSON.parse(updatedHeader), { ...JSON.parse(header), cwd: f.target });
  assert.deepEqual(updatedHistory, history);
});

test("keeps a nonlatest selected branch without discarding other branches", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  const message = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  const root = source.appendMessage(message("Common history"));
  const selected = source.appendMessage(message("Selected history"));
  source.branch(root);
  source.appendMessage(message("Other branch"));
  source.branch(selected);
  const entries = source.getEntries();
  const branch = source.getBranch();
  await f.command.handler(f.target, f.ctx);
  assert.deepEqual(f.ctx.sessionManager.getEntries().slice(0, entries.length), entries);
  assert.deepEqual(f.ctx.sessionManager.getBranch().slice(0, -1), branch);
  assert.equal(f.ctx.sessionManager.getLeafEntry().parentId, selected);
  assert.equal(f.ctx.sessionManager.getLeafEntry().type, "custom");
  assert.equal(f.ctx.sessionManager.getSessionId(), source.getSessionId());
  assert.equal(f.ctx.sessionManager.getSessionFile(), source.getSessionFile());
});

test("preserves an empty selected branch and all abandoned history", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  source.appendMessage({ role: "user", content: [{ type: "text", text: "Abandoned history" }], timestamp: Date.now() });
  const entries = source.getEntries();
  source.resetLeaf();
  await f.command.handler(f.target, f.ctx);
  assert.deepEqual(f.ctx.sessionManager.getEntries().slice(0, entries.length), entries);
  assert.equal(f.ctx.sessionManager.getLeafEntry().parentId, null);
  assert.equal(f.ctx.sessionManager.getBranch().some((entry) => entry.type === "message"), false);
  assert.equal(f.ctx.sessionManager.getSessionId(), source.getSessionId());
});

test("keeps the original session file when using default storage", async (t) => {
  const f = await workspace(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(f.root, "agent");
  try {
    f.ctx.sessionManager = SessionManager.create(f.old);
    const file = f.ctx.sessionManager.getSessionFile();
    const id = f.ctx.sessionManager.getSessionId();
    await f.command.handler(f.target, f.ctx);
    assert.equal(f.ctx.cwd, f.target);
    assert.equal(f.ctx.sessionManager.getSessionDir(), SessionManager.create(f.target).getSessionDir());
    assert.equal(f.ctx.sessionManager.getSessionFile(), file);
    assert.equal(f.ctx.sessionManager.getSessionId(), id);
    assert.deepEqual(readdirSync(dirname(file)), [file.split("/").at(-1)]);
    assert.deepEqual(readdirSync(f.sessions), []);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("does not persist a --no-session conversation", async (t) => {
  const f = await workspace(t);
  f.ctx.sessionManager = SessionManager.inMemory(f.old);
  await f.command.handler(f.target, f.ctx);
  assert.equal(f.ctx.cwd, f.old);
  assert.equal(f.ctx.sessionManager.getSessionFile(), undefined);
  assert.match(f.notices.at(-1).text, /--no-session/);
  assert.deepEqual(readdirSync(f.sessions), []);
});

test("restores the original file and identity when the switch is cancelled", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  source.appendMessage({ role: "user", content: [{ type: "text", text: "Keep me" }], timestamp: Date.now() });
  const original = readFileSync(source.getSessionFile(), "utf8");
  f.ctx.switchSession = async () => ({ cancelled: true });
  await f.command.handler(f.target, f.ctx);
  assert.equal(f.ctx.cwd, f.old);
  assert.match(f.notices.at(-1).text, /cancelled/);
  assert.equal(readFileSync(source.getSessionFile(), "utf8"), original);
  assert.deepEqual(readdirSync(f.sessions), [source.getSessionFile().split("/").at(-1)]);
});

test("cancels a fresh session without leaving a file or breaking its first save", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  f.ctx.switchSession = async () => ({ cancelled: true });
  await f.command.handler(f.target, f.ctx);
  assert.equal(f.ctx.cwd, f.old);
  assert.equal(f.ctx.sessionManager.getSessionId(), source.getSessionId());
  assert.deepEqual(readdirSync(f.sessions), []);
  source.appendMessage({ role: "user", content: [{ type: "text", text: "First saved message" }], timestamp: Date.now() });
  assert.equal(SessionManager.open(source.getSessionFile()).getSessionId(), source.getSessionId());
});

test("restores the old directory without discarding entries added by cancellation hooks", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  source.appendMessage({ role: "user", content: [{ type: "text", text: "Keep me" }], timestamp: Date.now() });
  f.ctx.switchSession = async () => {
    source.appendCustomEntry("cancel-hook", { keep: true });
    return { cancelled: true };
  };
  await f.command.handler(f.target, f.ctx);
  const reopened = SessionManager.open(source.getSessionFile());
  assert.equal(reopened.getCwd(), f.old);
  assert.equal(reopened.getSessionId(), source.getSessionId());
  assert.deepEqual(reopened.getEntries(), source.getEntries());
});

test("a failed switch before shutdown restores the file and keeps added hook entries", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  source.appendMessage({ role: "user", content: [{ type: "text", text: "Keep original" }], timestamp: Date.now() });
  const failure = new Error("switch failed before shutdown");
  f.ctx.switchSession = async () => {
    source.appendCustomEntry("before-switch", { keep: true });
    throw failure;
  };
  await assert.rejects(f.command.handler(f.target, f.ctx), (error) => error === failure);
  const restored = SessionManager.open(source.getSessionFile());
  assert.equal(restored.getCwd(), f.old);
  assert.equal(restored.getSessionId(), source.getSessionId());
  assert.deepEqual(restored.getEntries(), source.getEntries());
});

test("a failed fresh switch before shutdown leaves no file and can still save its first message", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  f.ctx.switchSession = async () => { throw new Error("fresh switch failed"); };
  await assert.rejects(f.command.handler(f.target, f.ctx), /fresh switch failed/);
  assert.deepEqual(readdirSync(f.sessions), []);
  source.appendMessage({ role: "user", content: [{ type: "text", text: "First message" }], timestamp: Date.now() });
  assert.equal(SessionManager.open(source.getSessionFile()).getSessionId(), source.getSessionId());
});

for (const saved of [true, false]) {
  test(`a failed ${saved ? "saved" : "fresh"} switch after shutdown retains all late state`, async (t) => {
    const f = await workspace(t);
    const source = f.ctx.sessionManager;
    if (saved) source.appendMessage({ role: "user", content: [{ type: "text", text: "Keep history" }], timestamp: Date.now() });
    f.pi.on("session_shutdown", () => source.appendCustomEntry("shutdown-state", { keep: true }));
    f.ctx.switchSession = async (file) => {
      const loaded = SessionManager.open(file);
      await f.emit({ type: "session_shutdown", reason: "resume" }, f.ctx);
      loaded.appendCustomEntry("new-startup-state", { alsoKeep: true });
      throw new Error("runtime creation failed");
    };
    await assert.rejects(f.command.handler(f.target, f.ctx), /runtime creation failed/);
    const restored = SessionManager.open(source.getSessionFile());
    assert.equal(restored.getCwd(), f.old);
    assert.equal(restored.getSessionId(), source.getSessionId());
    for (const entry of source.getEntries()) assert.deepEqual(restored.getEntry(entry.id), entry);
    assert.ok(restored.getEntries().some((entry) => entry.customType === "new-startup-state"));
    assert.ok(restored.getBranch().some((entry) => entry.customType === "shutdown-state"));
    assert.deepEqual(readdirSync(f.sessions), [source.getSessionFile().split("/").at(-1)]);
  });
}

test("failed nonlatest-branch switching removes only its temporary marker and keeps the selected history", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  const message = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  const common = source.appendMessage(message("Common"));
  const selected = source.appendMessage(message("Selected"));
  source.branch(common);
  source.appendMessage(message("Other"));
  source.branch(selected);
  f.ctx.switchSession = async (file) => {
    const loaded = SessionManager.open(file);
    await f.emit({ type: "session_shutdown", reason: "resume" }, f.ctx);
    loaded.appendCustomEntry("new-startup-state", { keep: true });
    throw new Error("runtime creation failed");
  };
  await assert.rejects(f.command.handler(f.target, f.ctx), /runtime creation failed/);
  const restored = SessionManager.open(source.getSessionFile());
  assert.equal(restored.getCwd(), f.old);
  assert.deepEqual(restored.getBranch().filter((entry) => entry.type === "message"), source.getBranch());
  assert.ok(restored.getEntries().some((entry) => entry.customType === "new-startup-state"));
  for (const entry of restored.getEntries().filter((entry) => entry.customType === "pi-cd")) {
    assert.equal(entry.data.cwd, f.old);
  }
});

test("duplicate installs leave one usable /cd command", async (t) => {
  const f = await workspace(t);
  const first = f.command;
  cd(f.pi);
  assert.equal(f.command, first);
  await first.handler(f.target, f.ctx);
  assert.equal(f.ctx.cwd, f.target);
  await f.command.handler(f.old, f.ctx);
  assert.equal(f.ctx.cwd, f.old);
});

test("the first write preserves independent appends without selecting their branch", async (t) => {
  const f = await workspace(t);
  const manager = f.ctx.sessionManager;
  manager.appendMessage({ role: "user", content: "original", timestamp: Date.now() });
  const other = SessionManager.open(manager.getSessionFile());
  const id = other.appendCustomEntry("independent", { keep: true });
  await f.command.handler(f.target, f.ctx);
  assert.equal(f.ctx.cwd, f.target);
  assert.equal(f.ctx.sessionManager.getEntry(id).data.keep, true);
  assert.ok(!f.ctx.sessionManager.getBranch().some((entry) => entry.id === id));
});

test("refuses replaced, truncated, conflicting and malformed session data before switching", async (t) => {
  const f = await workspace(t);
  const manager = f.ctx.sessionManager;
  manager.appendMessage({ role: "user", content: "original", timestamp: Date.now() });
  const file = manager.getSessionFile();
  const original = readFileSync(file, "utf8");
  for (const data of [original.replace(manager.getSessionId(), "another"), original.split("\n")[0] + "\n",
    original.replace("original", "changed"), original + "broken\n"]) {
    writeFileSync(file, data);
    await f.command.handler(f.target, f.ctx);
    assert.equal(f.ctx.cwd, f.old);
    assert.equal(f.notices.at(-1).level, "error");
    assert.equal(readFileSync(file, "utf8"), data);
  }
});

test("does not overwrite an invalid existing session path", async (t) => {
  const f = await workspace(t);
  const file = f.ctx.sessionManager.getSessionFile();
  mkdirSync(file);
  await f.command.handler(f.target, f.ctx);
  assert.equal(f.ctx.cwd, f.old);
  assert.equal(f.notices.at(-1).level, "error");
  assert.equal(statSync(file).isDirectory(), true);
  assert.deepEqual(readdirSync(f.sessions), [file.split("/").at(-1)]);
});

test("reports session storage errors without changing directories", async (t) => {
  const f = await workspace(t);
  const blocked = join(f.root, "blocked");
  writeFileSync(blocked, "not a directory");
  f.ctx.sessionManager = SessionManager.create(f.old, blocked);
  await f.command.handler(f.target, f.ctx);
  assert.equal(f.ctx.cwd, f.old);
  assert.equal(f.notices.at(-1).level, "error");
  assert.equal(readFileSync(blocked, "utf8"), "not a directory");
});

test("native runtime failure after real shutdown hooks rolls the same file back with the saved state", async (t) => {
  const f = await workspace(t);
  const source = f.ctx.sessionManager;
  source.appendMessage({ role: "user", content: [{ type: "text", text: "Keep native history" }], timestamp: Date.now() });
  const hook = join(f.root, "shutdown-save.js");
  writeFileSync(hook, 'export default function(pi) { pi.on("session_shutdown", () => pi.appendEntry("native-shutdown-state", { keep: true })); }');
  const offline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  let runtime;
  let retired = false;
  try {
    const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      if (cwd === f.target) { retired = true; throw new Error("injected native runtime creation failure"); }
      const services = await createAgentSessionServices({
        cwd, agentDir, settingsManager: SettingsManager.inMemory(),
        resourceLoaderOptions: {
          noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
          additionalExtensionPaths: [fileURLToPath(new URL("../extensions/cd.js", import.meta.url)), hook],
        },
      });
      const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
      return { ...result, services, diagnostics: services.diagnostics };
    };
    runtime = await createAgentSessionRuntime(factory, { cwd: f.old, agentDir: join(f.root, "agent"), sessionManager: source });
    const bind = (session) => session.bindExtensions({
      mode: "print", uiContext: f.ctx.ui,
      commandContextActions: { switchSession: (file, options) => runtime.switchSession(file, options) },
    });
    runtime.setRebindSession(bind);
    await bind(runtime.session);
    const registered = runtime.session.extensionRunner.getCommand("cd");
    assert.ok(registered);
    const originalOpen = source.constructor.open;
    await assert.rejects(registered.handler(f.target, runtime.session.createReplacedSessionContext()), /injected native runtime creation failure/);
    assert.equal(source.constructor.open, originalOpen);
    const restored = SessionManager.open(source.getSessionFile());
    assert.equal(restored.getSessionId(), source.getSessionId());
    assert.equal(restored.getCwd(), f.old);
    assert.deepEqual(restored.getEntries(), source.getEntries());
    assert.ok(restored.getEntries().some((entry) => entry.customType === "native-shutdown-state"));
  } finally {
    if (runtime && !retired) await runtime.dispose();
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  }
});

test("repeated native replacement preserves shutdown state before binding new tools, rules and extensions", async (t) => {
  const f = await workspace(t);
  writeFileSync(join(f.old, "AGENTS.md"), "OLD_PROJECT_RULE\n");
  writeFileSync(join(f.target, "AGENTS.md"), "NEW_PROJECT_RULE\n");
  writeFileSync(join(f.old, "proof.txt"), "original\n");
  const extensionFile = fileURLToPath(new URL("../extensions/cd.js", import.meta.url));
  const hook = join(f.root, "lifecycle-state.js");
  writeFileSync(hook, `export default function(pi) {
    pi.on("session_before_switch", (event, ctx) => {
      const reader = ctx.sessionManager.constructor.open(event.targetSessionFile);
      reader.getCwd();
      reader.appendCustomEntry("before-switch-state", { keep: true });
    });
    pi.on("session_shutdown", async (event) => {
      if (event.reason !== "resume") return;
      await new Promise(resolve => setImmediate(resolve));
      pi.appendEntry("late-shutdown-state", { keep: true });
    });
    pi.on("session_start", (event, ctx) => {
      if (event.reason !== "resume") return;
      const count = ctx.sessionManager.getEntries().filter(entry => entry.customType === "late-shutdown-state").length;
      pi.appendEntry("seen-on-start", { count });
    });
  }`);
  const offline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  let runtime;
  try {
    const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager: SettingsManager.inMemory(),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          additionalExtensionPaths: [extensionFile, hook],
        },
      });
      const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
      return { ...result, services, diagnostics: services.diagnostics };
    };
    runtime = await createAgentSessionRuntime(factory, {
      cwd: f.old,
      agentDir: join(f.root, "agent"),
      sessionManager: f.ctx.sessionManager,
    });
    assert.match(runtime.session.systemPrompt, /OLD_PROJECT_RULE/);
    const source = runtime.session.sessionManager;
    source.appendSessionInfo("Same native session");
    source.appendMessage({ role: "user", content: [{ type: "text", text: "Keep native history" }], timestamp: Date.now() });
    const entries = source.getEntries();
    const bind = (session) => session.bindExtensions({
      mode: "print", uiContext: f.ctx.ui,
      commandContextActions: { switchSession: (file, options) => runtime.switchSession(file, options) },
    });
    runtime.setRebindSession(bind);
    await bind(runtime.session);
    const originalOpen = source.constructor.open;
    const switchTo = async (directory) => {
      const session = runtime.session;
      await session.extensionRunner.getCommand("cd").handler(directory, session.createReplacedSessionContext());
      assert.equal(source.constructor.open, originalOpen);
      assert.equal(Object.hasOwn(runtime.session.sessionManager, "getCwd"), false);
    };
    await switchTo(f.target);
    assert.equal(runtime.cwd, f.target);
    assert.equal(runtime.session.sessionManager.getSessionId(), source.getSessionId());
    assert.equal(runtime.session.sessionManager.getSessionFile(), source.getSessionFile());
    assert.equal(runtime.session.sessionManager.getSessionName(), "Same native session");
    for (const entry of entries) assert.deepEqual(runtime.session.sessionManager.getEntry(entry.id), entry);
    assert.match(runtime.session.systemPrompt, /NEW_PROJECT_RULE/);
    assert.doesNotMatch(runtime.session.systemPrompt, /OLD_PROJECT_RULE/);
    const execute = async (name, args) => {
      const tool = runtime.session.agent.state.tools.find((item) => item.name === name);
      const result = await tool.execute(`proof-${name}`, args, new AbortController().signal);
      return result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
    };
    await execute("write", { path: "proof.txt", content: "target-only\n" });
    assert.equal(readFileSync(join(f.target, "proof.txt"), "utf8"), "target-only\n");
    assert.match(await execute("read", { path: "proof.txt" }), /target-only/);
    await execute("edit", {
      path: "proof.txt",
      edits: [{ oldText: "target-only", newText: "edited-target" }],
    });
    assert.equal(readFileSync(join(f.target, "proof.txt"), "utf8"), "edited-target\n");
    assert.ok((await execute("bash", { command: "pwd" })).includes(f.target));
    assert.equal(readFileSync(join(f.old, "proof.txt"), "utf8"), "original\n");
    await switchTo(f.spaced);
    assert.ok((await execute("bash", { command: "pwd" })).includes(f.spaced));
    const final = runtime.session.sessionManager;
    assert.equal(final.getSessionId(), source.getSessionId());
    assert.equal(final.getSessionFile(), source.getSessionFile());
    for (const entry of entries) assert.deepEqual(final.getEntry(entry.id), entry);
    for (const type of ["late-shutdown-state", "before-switch-state"]) {
      assert.equal(final.getEntries().filter((entry) => entry.customType === type).length, 2);
    }
    assert.deepEqual(final.getEntries().filter((entry) => entry.customType === "seen-on-start")
      .map((entry) => entry.data.count), [1, 2]);
    assert.deepEqual(SessionManager.open(final.getSessionFile()).getEntries(), final.getEntries());
  } finally {
    if (runtime) await runtime.dispose();
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  }
});
