import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { installAutoResume } from "../extensions/auto-resume.js";

const commandFile = fileURLToPath(new URL("../extensions/cd.js", import.meta.url));

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-cd-resume-test-")));
  const agent = join(root, "agent");
  const cwd = join(root, "project");
  const sessions = join(root, "sessions");
  for (const path of [agent, cwd, sessions]) mkdirSync(path);
  const env = process.env.PI_CODING_AGENT_DIR;
  const argv = process.argv;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.argv = ["node", "pi"];
  const saved = SessionManager.create(cwd, sessions);
  saved.appendSessionInfo("Keep saved name");
  saved.appendMessage({ role: "user", content: [{ type: "text", text: "Saved conversation" }], timestamp: Date.now() });
  const handlers = new Map();
  const notices = [];
  const requests = [];
  const terminalInputs = new Set();
  const providers = [];
  let auto;
  let ctx;
  let resolve;
  let reject;
  const completed = new Promise((yes, no) => { resolve = yes; reject = no; });
  const pi = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => { const index = list.indexOf(handler); if (index >= 0) list.splice(index, 1); };
    },
    getCommands: () => [{ name: "cd", source: "extension", sourceInfo: { path: commandFile } }],
    sendUserMessage(text, options) {
      requests.push({ text, options });
      void auto.restore("", ctx).then(resolve, reject);
    },
  };
  async function emit(event, context) {
    for (const handler of handlers.get(event.type) ?? []) await handler(event, context);
  }
  function context(manager) {
    return {
      mode: "tui", cwd: manager.getCwd(), sessionManager: manager,
      isIdle: () => true, hasPendingMessages: () => false,
      ui: {
        notify: (text, level) => notices.push({ text, level }), getEditorText: () => "",
        onTerminalInput: (handler) => { terminalInputs.add(handler); return () => terminalInputs.delete(handler); },
        addAutocompleteProvider: (provider) => {
          providers.push(provider);
          for (const factory of providers) factory({});
        },
      },
      newSession: async () => {
        ctx = context(SessionManager.create(cwd));
        return { cancelled: false };
      },
      switchSession: async (file, options) => {
        const next = SessionManager.open(file, ctx.sessionManager.getCustomSessionDir());
        await emit({ type: "session_shutdown", reason: "resume" }, ctx);
        ctx = context(next);
        await options.withSession(ctx);
        return { cancelled: false };
      },
    };
  }
  function fresh() { ctx = context(SessionManager.create(cwd, sessions)); }
  fresh();
  auto = installAutoResume(pi);
  t.after(async () => {
    await emit({ type: "session_shutdown", reason: "quit" }, ctx);
    process.argv = argv;
    if (env === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = env;
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root, agent, cwd, sessions, saved, pi, notices, requests, completed, context, fresh,
    get ctx() { return ctx; }, set ctx(value) { ctx = value; },
    remember: (manager = saved) => auto.remember(context(manager)),
    restore: (args) => auto.restore(args, ctx),
    input: (data) => { for (const handler of terminalInputs) handler(data); },
    start: async (reason = "startup") => {
      await emit({ type: "session_start", reason }, ctx);
      await emit({ type: "resources_discover", cwd: ctx.cwd, reason: reason === "reload" ? "reload" : "startup" }, ctx);
      for (const provider of providers) provider({});
    },
    shutdown: (reason = "quit") => emit({ type: "session_shutdown", reason }, ctx),
    reinstall: () => { handlers.clear(); auto = installAutoResume(pi); },
    record: () => {
      const directory = join(agent, "pi-cd", "last-session");
      return join(directory, readdirSync(directory)[0]);
    },
  };
}

async function staysFresh(f, reason) {
  const id = f.ctx.sessionManager.getSessionId();
  await f.start(reason);
  await tick();
  assert.equal(f.ctx.sessionManager.getSessionId(), id);
  assert.deepEqual(f.requests, []);
}

test("bare startup restores the same file, ID, name and conversation without making another transcript", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.remember();
  assert.equal(statSync(f.record()).mode & 0o777, 0o600);
  assert.equal(readFileSync(f.record(), "utf8").includes("Saved conversation"), false);
  await f.start();
  assert.deepEqual(f.requests, []);
  await f.completed;
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
  assert.equal(f.ctx.sessionManager.getSessionFile(), f.saved.getSessionFile());
  assert.equal(f.ctx.sessionManager.getSessionName(), "Keep saved name");
  assert.deepEqual(f.ctx.sessionManager.getEntries(), f.saved.getEntries());
  assert.deepEqual(readdirSync(f.sessions), [f.saved.getSessionFile().split("/").at(-1)]);
  assert.deepEqual(f.requests, [{ text: "/cd", options: { expandPromptTemplates: true } }]);
});

test("restores a history larger than the header reader's buffer without waiting for the full stream", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.saved.appendMessage({ role: "user", content: [{ type: "text", text: "saved history ".repeat(2000) }], timestamp: Date.now() });
  f.remember();
  await f.start();
  await f.completed;
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
  assert.deepEqual(f.ctx.sessionManager.getEntries(), f.saved.getEntries());
});

test("shutdown records an already active session for the next process", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.ctx = f.context(f.saved);
  await f.shutdown();
  f.fresh();
  f.reinstall();
  await f.start();
  await f.completed;
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
});

test("explicit session-selection flags always take precedence", async (t) => {
  const f = fixture(t);
  f.remember();
  for (const args of [
    ["--session", f.saved.getSessionFile()], [`--session=${f.saved.getSessionFile()}`],
    ["--session-id", f.saved.getSessionId()], ["--resume"], ["-r"],
    ["--fork", f.saved.getSessionFile()], ["--no-session"], ["--name", "New session"], ["-n", "New session"],
  ]) {
    process.argv = ["node", "pi", ...args];
    await staysFresh(f);
  }
});

for (const flag of ["-c", "--continue"]) {
  test(`${flag} uses the recorded file when native continue cannot see the old storage group`, { timeout: 2000 }, async (t) => {
    const f = fixture(t);
    const old = join(f.root, "old");
    mkdirSync(old);
    const source = SessionManager.create(old);
    source.appendMessage({ role: "user", content: [{ type: "text", text: "Continue the moved session" }], timestamp: Date.now() });
    const file = source.getSessionFile();
    const [header, ...entries] = readFileSync(file, "utf8").split("\n");
    writeFileSync(file, `${JSON.stringify({ ...JSON.parse(header), cwd: f.cwd })}\n${entries.join("\n")}`);
    f.remember(SessionManager.open(file));
    f.ctx = f.context(SessionManager.continueRecent(f.cwd));
    assert.equal(existsSync(f.ctx.sessionManager.getSessionFile()), false);
    process.argv = ["node", "pi", flag];
    await f.start();
    await f.completed;
    assert.equal(f.ctx.sessionManager.getSessionFile(), file);
    assert.equal(f.ctx.sessionManager.getSessionId(), source.getSessionId());
    assert.deepEqual(f.ctx.sessionManager.getEntries(), source.getEntries());
  });
}

test("an existing native continue selection is not replaced or reloaded", async (t) => {
  const f = fixture(t);
  f.remember();
  f.ctx = f.context(SessionManager.continueRecent(f.cwd, f.sessions));
  process.argv = ["node", "pi", "-c"];
  await staysFresh(f);
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
  assert.deepEqual(f.ctx.sessionManager.getEntries(), f.saved.getEntries());
});

for (const local of [true, false]) {
  test(`native -c skips a migrated session with local history: ${local}`, async (t) => {
    const f = fixture(t);
    const moved = SessionManager.create(f.cwd);
    moved.appendMessage({ role: "user", content: "moved", timestamp: Date.now() });
    const file = moved.getSessionFile();
    const [header, ...rows] = readFileSync(file, "utf8").split("\n");
    const data = [JSON.stringify({ ...JSON.parse(header), cwd: f.root }), ...rows].join("\n");
    writeFileSync(file, data);
    f.ctx = f.context(SessionManager.continueRecent(f.cwd));
    assert.equal(f.ctx.sessionManager.getSessionId(), moved.getSessionId());
    const previous = SessionManager.create(f.cwd);
    if (local) previous.appendMessage({ role: "user", content: "local", timestamp: Date.now() });
    process.argv = ["node", "pi", "-c"];
    await f.start();
    await f.completed;
    assert.notEqual(f.ctx.sessionManager.getSessionId(), moved.getSessionId());
    if (local) assert.equal(f.ctx.sessionManager.getSessionId(), previous.getSessionId());
    else assert.deepEqual(f.ctx.sessionManager.getEntries(), []);
    assert.equal(readFileSync(file, "utf8"), data);
  });
}

test("automatic resume waits for all asynchronous discovery handlers", async (t) => {
  const f = fixture(t);
  f.remember();
  const add = f.ctx.ui.addAutocompleteProvider;
  let early;
  f.pi.on("resources_discover", async (_event, ctx) => {
    ctx.ui.addAutocompleteProvider((base) => base);
    await tick();
    early = f.requests.length;
  });
  await f.start();
  assert.equal(early, 0);
  assert.equal(f.ctx.ui.addAutocompleteProvider, add);
  await f.completed;
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
});

test("normal later startup metadata does not cancel restoration", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.remember();
  f.pi.on("session_start", (event, ctx) => {
    if (event.reason === "startup") {
      ctx.sessionManager.appendCustomEntry("bootstrap", { ready: true });
      ctx.sessionManager.appendSessionInfo("Automatic bootstrap name");
    }
  });
  await f.start();
  await f.completed;
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
  assert.equal(f.ctx.sessionManager.getSessionName(), "Keep saved name");
});

test("restoration waits until async later session_start handlers complete", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.remember();
  let initialized = false;
  f.pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup") return;
    await tick();
    assert.deepEqual(f.requests, []);
    ctx.sessionManager.appendCustomEntry("async-bootstrap", { ready: true });
    initialized = true;
  });
  await f.start();
  assert.equal(initialized, true);
  await f.completed;
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
});

test("automatic startup custom messages do not count as a user conversation", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.remember();
  f.pi.on("session_start", (_event, ctx) => ctx.sessionManager.appendMessage({
    role: "custom", customType: "bootstrap", content: "Startup context", display: false, timestamp: Date.now(),
  }));
  await f.start();
  await f.completed;
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
  assert.deepEqual(f.ctx.sessionManager.getEntries(), f.saved.getEntries());
});

test("terminal protocol replies and Kitty key releases do not interrupt automatic restore", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.remember();
  await f.start();
  f.input("\x1b[1;1R");
  f.input("\x1b[4;800;1200t");
  f.input("\x1b[97;1:3u");
  await f.completed;
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
});

test("a user key during header loading cancels automatic restore", async (t) => {
  const f = fixture(t);
  f.remember();
  const id = f.ctx.sessionManager.getSessionId();
  const started = f.start();
  f.input("x");
  await started;
  await tick();
  assert.deepEqual(f.requests, []);
  assert.equal(f.ctx.sessionManager.getSessionId(), id);
});

test("pending editor text is never overwritten by deferred restoration", async (t) => {
  const f = fixture(t);
  f.remember();
  await f.start();
  f.ctx.ui.getEditorText = () => "User is typing";
  await tick();
  assert.deepEqual(f.requests, []);
  assert.equal(f.ctx.ui.getEditorText(), "User is typing");
});

test("does not restore after /new, reload, fork or manual resume", async (t) => {
  const f = fixture(t);
  f.remember();
  for (const reason of ["new", "reload", "fork", "resume"]) await staysFresh(f, reason);
});

test("non-interactive and --no-session contexts do not auto-restore", async (t) => {
  const f = fixture(t);
  f.remember();
  for (const mode of ["print", "rpc", "json"]) {
    f.ctx.mode = mode;
    await staysFresh(f);
  }
  f.ctx = f.context(SessionManager.inMemory(f.cwd));
  await staysFresh(f);
});

test("does not replace a session that already contains history", async (t) => {
  const f = fixture(t);
  f.remember();
  f.ctx = f.context(SessionManager.open(f.saved.getSessionFile(), f.sessions));
  await staysFresh(f);
  assert.deepEqual(f.ctx.sessionManager.getEntries(), f.saved.getEntries());
});

test("does not restore when a user prompt or pending messages have started", async (t) => {
  const f = fixture(t);
  f.remember();
  f.ctx.isIdle = () => false;
  await staysFresh(f);
  f.ctx.isIdle = () => true;
  f.ctx.hasPendingMessages = () => true;
  await staysFresh(f);
});

test("ignores missing, corrupted, replaced and wrong-directory session files", async (t) => {
  const f = fixture(t);
  f.remember();
  const file = f.saved.getSessionFile();
  const original = readFileSync(file, "utf8");
  const [line, ...entries] = original.split("\n");
  const header = JSON.parse(line);
  for (const replacement of [
    "not JSON\n", `${JSON.stringify({ ...header, id: "replaced-id" })}\n${entries.join("\n")}`,
    `${JSON.stringify({ ...header, cwd: f.root })}\n${entries.join("\n")}`,
  ]) {
    writeFileSync(file, replacement);
    await staysFresh(f);
  }
  rmSync(file);
  await staysFresh(f);
  assert.equal(f.notices.every((notice) => notice.level === "warning"), true);
  assert.equal(existsSync(file), false);
});

test("reports a corrupted pointer without overwriting it or opening any session", async (t) => {
  const f = fixture(t);
  f.remember();
  writeFileSync(f.record(), "invalid pointer");
  await staysFresh(f);
  assert.equal(readFileSync(f.record(), "utf8"), "invalid pointer");
  assert.match(f.notices.at(-1).text, /Automatic resume skipped/);
});

test("does not mix directories or custom session-storage scopes", async (t) => {
  const f = fixture(t);
  f.remember();
  const other = join(f.root, "other");
  mkdirSync(other);
  f.ctx = f.context(SessionManager.create(other, f.sessions));
  await staysFresh(f);
  assert.equal(f.ctx.cwd, other);
  f.ctx = f.context(SessionManager.create(f.cwd, other));
  await staysFresh(f);
});

test("a cancelled automatic resume does not create a file or retry in a loop", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.remember();
  const id = f.ctx.sessionManager.getSessionId();
  const original = readFileSync(f.saved.getSessionFile(), "utf8");
  f.ctx.switchSession = async () => ({ cancelled: true });
  await f.start();
  await f.completed;
  await tick();
  assert.equal(f.ctx.sessionManager.getSessionId(), id);
  assert.equal(f.requests.length, 1);
  assert.match(f.notices.at(-1).text, /cancelled/);
  assert.equal(readFileSync(f.saved.getSessionFile(), "utf8"), original);
  assert.deepEqual(readdirSync(f.sessions), [f.saved.getSessionFile().split("/").at(-1)]);
});

test("shutdown cancels a scheduled restore before it can act on a stale context", async (t) => {
  const f = fixture(t);
  f.remember();
  await f.start();
  await f.shutdown();
  await tick();
  assert.deepEqual(f.requests, []);
});

test("a user name change before deferred dispatch is not overwritten by restoration", async (t) => {
  const f = fixture(t);
  f.remember();
  const id = f.ctx.sessionManager.getSessionId();
  await f.start();
  f.input("/name User chose this name");
  f.ctx.sessionManager.appendSessionInfo("User chose this name");
  await tick();
  assert.deepEqual(f.requests, []);
  assert.equal(f.ctx.sessionManager.getSessionId(), id);
  assert.equal(f.ctx.sessionManager.getSessionName(), "User chose this name");
});

test("a manual /cd request supersedes a scheduled automatic restore", async (t) => {
  const f = fixture(t);
  f.remember();
  await f.start();
  assert.equal(await f.restore("../other-project"), false);
  await tick();
  assert.deepEqual(f.requests, []);
});

test("uses its own qualified /cd command when another extension has the same name", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  f.remember();
  const other = join(f.root, "other.js");
  writeFileSync(other, "export default () => {};");
  f.pi.getCommands = () => [
    { name: "cd:1", source: "extension", sourceInfo: { path: other } },
    { name: "cd:2", source: "extension", sourceInfo: { path: commandFile } },
  ];
  await f.start();
  await f.completed;
  assert.equal(f.requests[0].text, "/cd:2");
  assert.equal(f.ctx.sessionManager.getSessionId(), f.saved.getSessionId());
});

test("never dispatches another extension's /cd as an automatic restore", async (t) => {
  const f = fixture(t);
  f.remember();
  f.pi.getCommands = () => [];
  await staysFresh(f);
  assert.match(f.notices.at(-1).text, /Cannot find this extension's \/cd command/);
});
