import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { installAutoResume } from "./auto-resume.js";
import { cdCommands, quotedCdCompletion } from "./autocomplete.js";
import { prepareReload } from "./session-reload.js";
import { writeAtomically } from "./storage.js";

function normalizeSeparators(path) {
  return sep === "/" ? path : path.replaceAll(sep, "/");
}

function writeSession(file, header, entries) {
  writeAtomically(file, (fd) => {
    writeFileSync(fd, `${JSON.stringify(header)}\n`);
    for (const entry of entries) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
  });
}

function preserveBranch(header, entries, leaf) {
  if ((entries.at(-1)?.id ?? null) === leaf) return entries;
  const snapshot = SessionManager.inMemory(header.cwd, undefined, [header, ...entries]);
  if (leaf) snapshot.branch(leaf);
  else snapshot.resetLeaf();
  snapshot.appendCustomEntry("pi-cd", { cwd: header.cwd });
  return snapshot.getEntries();
}

function saveLatestSession(file, manager, header, preparedMarker, initial = false) {
  let entries = manager.getEntries();
  if (existsSync(file)) {
    const [storedHeader, ...stored] = readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map(JSON.parse);
    if (storedHeader?.type !== "session" || storedHeader.id !== header.id ||
      (initial && JSON.stringify(storedHeader) !== JSON.stringify(manager.getHeader()))) {
      throw new Error("Refusing to overwrite a different or invalid session.");
    }
    if (initial) {
      // Session entries are append-only. A detached reader may have appended more entries.
      const byId = new Map(stored.map((entry) => [entry.id, entry]));
      if (byId.size !== stored.length || stored.some((entry) => !entry.id || entry.type === "session") ||
        entries.some((entry) => JSON.stringify(byId.get(entry.id)) !== JSON.stringify(entry))) {
        throw new Error("Refusing to overwrite conflicting session history.");
      }
    }
    const latest = stored.filter((entry) => entry.id !== preparedMarker?.id);
    if (preparedMarker) {
      for (const entry of latest) {
        if (entry.parentId === preparedMarker.id) entry.parentId = preparedMarker.parentId;
      }
    }
    const ids = new Set(latest.map((entry) => entry.id));
    for (const entry of entries) {
      if (!ids.has(entry.id)) latest.push(entry);
    }
    entries = latest;
  }
  const selected = preserveBranch(header, entries, manager.getLeafId());
  writeSession(file, header, selected);
  return selected === entries ? undefined : selected.at(-1);
}

export default function (pi) {
  // Local and package installs share the runtime event bus, even across separate module copies.
  const channel = "pi-session-cd:registered";
  let registered = false;
  pi.events.emit(channel, () => { registered = true; });
  if (registered) return;
  const unsubscribe = pi.events.on(channel, (acknowledge) => acknowledge());
  pi.on("session_shutdown", unsubscribe);
  const autoResume = installAutoResume(pi);
  let transition;
  pi.on("session_shutdown", () => { if (transition) transition.shutdownStarted = true; });
  let completionCwd;
  pi.on("session_start", (_event, ctx) => {
    completionCwd = ctx.cwd;
    if (ctx.mode === "tui") {
      const names = new Set(cdCommands(pi).map((item) => item.name));
      ctx.ui.addAutocompleteProvider((base) => quotedCdCompletion(base, names, completeDirectories));
    }
  });

  async function completeDirectories(prefix) {
    if (!completionCwd) return null;
    const normalized = prefix.trimStart();
    const leading = prefix.slice(0, prefix.length - normalized.length);
    const quote = normalized[0] === '"' || normalized[0] === "'" ? normalized[0] : "";
    let raw = quote ? normalized.slice(1) : normalized;
    if (quote && raw.endsWith(quote)) raw = raw.slice(0, -1);
    raw = normalizeSeparators(raw);
    if (raw === "~") raw = "~/";
    const slash = raw.lastIndexOf("/");
    const parent = raw.slice(0, slash + 1);
    const query = raw.slice(slash + 1);
    const expanded = parent.startsWith("~/") ? `${homedir()}${parent.slice(1)}` : parent;
    const directory = resolve(completionCwd, expanded);
    try {
      const entries = (await readdir(directory, { withFileTypes: true })).filter((entry) =>
        (entry.isDirectory() || entry.isSymbolicLink()) &&
        (!entry.name.startsWith(".") || query.startsWith(".")),
      );
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const items = [];
      for (const entry of fuzzyFilter(entries, query, (entry) => entry.name)) {
        if (entry.isSymbolicLink()) {
          try {
            if (!(await stat(join(directory, entry.name))).isDirectory()) continue;
          } catch { continue; }
        }
        const path = `${parent}${entry.name}/`;
        const wrapper = quote || (/\s/.test(path) ? '"' : "");
        items.push({ value: `${leading}${wrapper}${path}${wrapper}`, label: `${entry.name}/` });
      }
      return items.length ? items : null;
    } catch { return null; }
  }

  pi.registerCommand("cd", {
    description: "Switch working directory without creating a new session",
    getArgumentCompletions: completeDirectories,
    handler: async (args, ctx) => {
      if (await autoResume.restore(args, ctx)) return;
      let target = args.trim();
      if (!target) {
        ctx.ui.notify(`Working directory: ${ctx.cwd}\nUsage: /cd <path>`, "info");
        return;
      }
      if (transition || !ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("/cd: Wait for the agent and queued messages to finish first.", "warning");
        return;
      }

      let cwd;
      try {
        const quote = target[0];
        if (quote === '"' || quote === "'") {
          if (target.length < 2 || !target.endsWith(quote)) {
            throw new Error("Unclosed path quote.");
          }
          target = target.slice(1, -1);
        }
        if (!target) throw new Error("Directory path is empty.");
        target = normalizeSeparators(target);
        if (target === "~" || target.startsWith("~/")) {
          target = `${homedir()}${target.slice(1)}`;
        }
        cwd = realpathSync(resolve(ctx.cwd, target));
        if (!statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
      } catch (error) {
        ctx.ui.notify(`/cd: ${error.message}`, "error");
        return;
      }
      if (cwd === resolve(ctx.cwd)) {
        ctx.ui.notify(`Working directory: ${cwd}`, "info");
        return;
      }

      const sourceFile = ctx.sessionManager.getSessionFile();
      if (!sourceFile) {
        ctx.ui.notify("/cd: Cannot switch an unsaved (--no-session) session without persisting it.", "error");
        return;
      }

      const manager = ctx.sessionManager;
      const originalHeader = { ...manager.getHeader() };
      const header = { ...originalHeader, cwd };
      const saved = existsSync(sourceFile);
      const operation = { shutdownStarted: false, reloaded: false };
      let restoreOpen;
      let preparedMarker;
      try {
        restoreOpen = prepareReload(ctx, manager, sourceFile, operation, () => {
          if (!statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
          preparedMarker = saveLatestSession(sourceFile, manager, header, preparedMarker);
        });
        preparedMarker = saveLatestSession(sourceFile, manager, header, undefined, true);
      } catch (error) {
        restoreOpen?.();
        ctx.ui.notify(`/cd: ${error.message}`, "error");
        return;
      }

      function rollback() {
        if (!saved && !operation.shutdownStarted && !manager.getEntries().some((entry) =>
          entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"))) {
          rmSync(sourceFile, { force: true });
        } else {
          saveLatestSession(sourceFile, manager, originalHeader, preparedMarker);
        }
      }

      transition = operation;
      let result;
      let applied = false;
      function rollbackOnExit() {
        if (applied) return;
        try { rollback(); } catch (error) {
          writeSync(2, `/cd: Session rollback failed: ${error.message}\n`);
        }
      }
      // The TUI may exit on a fatal replacement error without rejecting switchSession().
      process.once("exit", rollbackOnExit);
      try {
        result = await ctx.switchSession(sourceFile, {
          withSession: async (next) => {
            if (!operation.reloaded) throw new Error("pi did not complete the same-session reload.");
            applied = true;
            autoResume.remember(next);
            next.ui.notify(`Working directory: ${next.cwd}`, "info");
          },
        });
        if (!result.cancelled && !applied) throw new Error("pi did not bind the reloaded session.");
      } catch (error) {
        if (!applied) {
          try { rollback(); } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], `/cd failed; session rollback also failed: ${rollbackError.message}`);
          }
        }
        throw error;
      } finally {
        process.off("exit", rollbackOnExit);
        restoreOpen();
        transition = undefined;
      }
      if (result.cancelled) {
        rollback();
        ctx.ui.notify("/cd: Directory switch cancelled.", "info");
      }
    },
  });
}
