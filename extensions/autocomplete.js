import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function cdCommands(pi) {
  const ownPath = realpathSync(fileURLToPath(new URL("./cd.js", import.meta.url)));
  return pi.getCommands().filter((item) => item.source === "extension" && /^cd(?::\d+)?$/.test(item.name) &&
    item.sourceInfo?.path && existsSync(item.sourceInfo.path) && realpathSync(item.sourceInfo.path) === ownPath);
}

export function quotedCdCompletion(base, names, complete) {
  function argumentPrefix(before) {
    const text = before.trimStart();
    const separator = text.indexOf(" ");
    return separator > 1 && text[0] === "/" && names.has(text.slice(1, separator))
      ? text.slice(separator + 1) : undefined;
  }
  const provider = {
    triggerCharacters: base.triggerCharacters,
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const prefix = argumentPrefix(lines[cursorLine].slice(0, cursorCol));
      if (prefix === undefined) return base.getSuggestions(lines, cursorLine, cursorCol, options);
      const items = await complete(prefix);
      return items?.length ? { items, prefix } : null;
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const before = lines[cursorLine].slice(0, cursorCol);
      const prefixQuote = prefix.trimStart()[0];
      const quote = item.value.trimStart()[0];
      if (argumentPrefix(before) === undefined || (quote !== "'" && quote !== '"') || !item.value.endsWith(quote)) {
        return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      }
      const after = lines[cursorLine].slice(cursorCol);
      let input = lines;
      // The base provider does not handle single quotes or leading argument whitespace.
      const oldQuote = prefixQuote === "'" || prefixQuote === '"' ? prefixQuote : quote;
      if (after.startsWith(oldQuote)) {
        input = lines.slice();
        input[cursorLine] = before + after.slice(1);
      }
      const result = base.applyCompletion(input, cursorLine, cursorCol, item, prefix);
      if (result.lines[result.cursorLine][result.cursorCol - 1] === quote) result.cursorCol--;
      return result;
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      const before = lines[cursorLine].slice(0, cursorCol);
      return argumentPrefix(before) !== undefined || !base.shouldTriggerFileCompletion ||
        base.shouldTriggerFileCompletion(lines, cursorLine, cursorCol);
    },
  };
  return provider;
}
