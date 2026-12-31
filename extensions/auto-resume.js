import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { isKeyRelease } from "@earendil-works/pi-tui";
import { cdCommands } from "./autocomplete.js";
import { writeAtomically } from "./storage.js";

const sessionOptions = new Set([
  "--session", "--session-id", "--resume", "-r", "--fork", "--no-session", "--name", "-n",
]);

function recordFile(cwd) {
  const key = createHash("sha256").update(cwd).digest("hex");
  return join(getAgentDir(), "pi-cd", "last-session", `${key}.json`);
}

function isFresh(ctx) {
  const file = ctx.sessionManager.getSessionFile();
  return ctx.mode === "tui" && file && !existsSync(file) && ctx.isIdle() && !ctx.hasPendingMessages() &&
    !ctx.sessionManager.getEntries().some((entry) => entry.type === "message" && entry.message.role !== "custom");
}

async function readHeader(file) {
  const input = createReadStream(file, { encoding: "utf8", highWaterMark: 4096 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) return JSON.parse(line);
    throw new Error("Saved session has no header.");
  } finally {
    lines.close();
    input.destroy();
  }
}

function matchesDirectory(path, cwd) {
  try { return realpathSync(path) === cwd; } catch { return false; }
}

export function installAutoResume(pi) {
  let pending;
  let timer;
  let closed = false;
  let interrupted = false;
  let stopInput;
  let stopDiscovery;

  function canResume(ctx, request) {
    return !closed && !interrupted && ctx.sessionManager.getSessionId() === request.startedId &&
      (request.moved ? ctx.isIdle() && !ctx.hasPendingMessages() : isFresh(ctx));
  }

  function releaseInput() {
    stopInput?.();
    stopInput = undefined;
  }

  function cancel() {
    interrupted = true;
    pending = undefined;
    stopDiscovery?.();
    clearImmediate(timer);
    timer = undefined;
    releaseInput();
  }

  function remember(ctx) {
    if (ctx.mode !== "tui") return;
    const file = ctx.sessionManager.getSessionFile();
    if (!file || !existsSync(file)) return;
    try {
      const cwd = realpathSync(ctx.cwd);
      if (!matchesDirectory(ctx.sessionManager.getHeader()?.cwd, cwd)) return;
      const record = {
        cwd, file, id: ctx.sessionManager.getSessionId(), sessionDir: ctx.sessionManager.getSessionDir(),
      };
      writeAtomically(recordFile(cwd), (fd) => writeFileSync(fd, `${JSON.stringify(record)}\n`));
    } catch (error) {
      ctx.ui.notify(`/cd: Could not save automatic resume: ${error.message}`, "warning");
    }
  }

  pi.on("input", () => { cancel(); return { action: "continue" }; });
  pi.on("user_bash", cancel);

  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup" || ctx.mode !== "tui") return;
    const args = process.argv.slice(2);
    if (args.some((arg) => sessionOptions.has(arg.split("=", 1)[0]))) return;
    const manager = ctx.sessionManager;
    const cwd = realpathSync(ctx.cwd);
    const moved = args.some((arg) => arg === "-c" || arg === "--continue") &&
      manager.usesDefaultSessionDir() && !matchesDirectory(manager.getHeader()?.cwd, cwd);
    if (!moved && !isFresh(ctx)) return;
    const startedId = manager.getSessionId();
    stopInput = ctx.ui.onTerminalInput((data) => {
      // Terminal replies and released keys are not a user's request to interrupt startup.
      const input = data.replace(/\x1b\[(?:\??\d+(?:;\d+)*[Rct]|\?\d+(?:;\d+)*u|\?\d+(?:;\d+)*\$y)/g, "");
      if (input && !isKeyRelease(input)) cancel();
    });
    try {
      if (moved) {
        // Native -c searches the original storage group without checking each header's cwd.
        const sessions = await SessionManager.list(ctx.cwd);
        const local = sessions.find((session) => session.id !== startedId && matchesDirectory(session.cwd, cwd));
        if (closed || interrupted) return;
        pending = { startedId, moved, file: local?.path };
        if (local) return;
      }
      let record;
      try {
        record = JSON.parse(readFileSync(recordFile(cwd), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (!record || record.cwd !== cwd || typeof record.id !== "string" || !record.id ||
        typeof record.file !== "string" || !isAbsolute(record.file) || typeof record.sessionDir !== "string") {
        throw new Error("Invalid saved session pointer.");
      }
      if (record.sessionDir !== ctx.sessionManager.getSessionDir()) return;
      const header = await readHeader(record.file);
      if (header?.type !== "session" || header.id !== record.id || typeof header.cwd !== "string" ||
        realpathSync(header.cwd) !== cwd) throw new Error("Saved session no longer matches this directory.");
      if (closed || interrupted) return;
      pending = { file: record.file, startedId, moved };
    } catch (error) {
      if (!closed) ctx.ui.notify(`/cd: Automatic resume skipped: ${error.message}`, "warning");
    } finally {
      if (!pending) releaseInput();
    }
  });

  pi.on("resources_discover", (event, ctx) => {
    if (event.reason !== "startup" || !pending) return;
    // pi 1.12 rebuilds after bindExtensions(), but also synchronously on each registration.
    // Exclude registrations by later discovery handlers on this runner's shared UI context.
    const ui = ctx.ui;
    const add = ui.addAutocompleteProvider;
    let registering = 0;
    function register(factory) {
      registering++;
      try { return add.call(ui, factory); } finally { registering--; }
    }
    stopDiscovery = () => {
      if (ui.addAutocompleteProvider === register) ui.addAutocompleteProvider = add;
      stopDiscovery = undefined;
    };
    ui.addAutocompleteProvider = register;
    register((base) => {
      if (!registering && stopDiscovery) {
        stopDiscovery();
        schedule(ctx);
      }
      return base;
    });
  });

  function schedule(ctx) {
    if (!pending) return;
    timer = setImmediate(() => {
      timer = undefined;
      if (!pending) return;
      try {
        if (!canResume(ctx, pending) || ctx.ui.getEditorText()) {
          cancel();
          return;
        }
        const command = cdCommands(pi)[0];
        if (!command) throw new Error("Cannot find this extension's /cd command.");
        pi.sendUserMessage(`/${command.name}`, { expandPromptTemplates: true });
      } catch (error) {
        cancel();
        if (!closed) ctx.ui.notify(`/cd: Automatic resume failed: ${error.message}`, "warning");
      }
    });
  }

  pi.on("session_shutdown", (event, ctx) => {
    closed = true;
    cancel();
    if (event.reason !== "resume") remember(ctx);
  });

  return {
    remember,
    async restore(args, ctx) {
      if (args.trim()) { cancel(); return false; }
      if (!pending) return false;
      const record = pending;
      pending = undefined;
      stopDiscovery?.();
      releaseInput();
      if (!canResume(ctx, record)) return false;
      if (!record.file) {
        const result = await ctx.newSession();
        if (result.cancelled) ctx.ui.notify("/cd: The selected session belongs to another directory.", "warning");
        return true;
      }
      const result = await ctx.switchSession(record.file, {
        withSession: async (next) => {
          next.ui.notify(`Restored session in ${next.cwd}`, "info");
        },
      });
      if (result.cancelled) ctx.ui.notify("/cd: Automatic resume cancelled.", "info");
      return true;
    },
  };
}
