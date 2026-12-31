import { readFileSync } from "node:fs";
import { VERSION } from "@earendil-works/pi-coding-agent";

const { peerDependencies } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const supportedPi = peerDependencies["@earendil-works/pi-coding-agent"];

export function prepareReload(ctx, source, file, operation, flush) {
  if (VERSION !== supportedPi) {
    throw new Error(`Same-session /cd requires pi ${supportedPi} (running ${VERSION}).`);
  }
  const Manager = source.constructor;
  const originalOpen = Manager.open;
  const wrapped = new Map();
  let active = true;

  function restore() {
    active = false;
    if (Manager.open === open) Manager.open = originalOpen;
    for (const [target, { getCwd, descriptor }] of wrapped) {
      if (target.getCwd !== getCwd) continue;
      if (descriptor) Object.defineProperty(target, "getCwd", descriptor);
      else delete target.getCwd;
    }
    wrapped.clear();
  }

  function open(sessionPath, sessionDir, cwdOverride) {
    const target = originalOpen.call(this, sessionPath, sessionDir, cwdOverride);
    if (!active || sessionPath !== file || cwdOverride !== undefined) return target;
    const originalGetCwd = target.getCwd;
    function getCwd() {
      if (active && operation.shutdownStarted) {
        // pi 1.12 reads cwd again for its runtime factory, after disposing the old context.
        let retired = false;
        try { ctx.isIdle(); } catch (error) {
          if (!error.message?.startsWith("This extension ctx is stale")) throw error;
          retired = true;
        }
        if (retired) {
          const targets = [...wrapped.keys()];
          restore();
          flush();
          for (const opened of targets) opened.setSessionFile(file);
          operation.reloaded = true;
        }
      }
      return originalGetCwd.call(this);
    }
    wrapped.set(target, { getCwd, descriptor: Object.getOwnPropertyDescriptor(target, "getCwd") });
    target.getCwd = getCwd;
    return target;
  }

  Manager.open = open;
  return restore;
}
