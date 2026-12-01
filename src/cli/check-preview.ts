import { fileURLToPath } from "node:url";

/** Format one bash/zsh preview command without changing the caller's working directory. */
export function formatCheckPreview(cwd: string, options: readonly string[]): string | undefined {
  const cli = fileURLToPath(new URL("./main.js", import.meta.url));
  const argv = [process.execPath, cli, "check", ...options, "--plan"];
  const parts = [cwd, ...argv];
  if (parts.some(part => /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(part))) return undefined;
  const quote = (part: string): string => /^[a-zA-Z0-9_./:=+-]+$/u.test(part)
    ? part
    : "'" + part.replaceAll("'", "'\\''") + "'";
  return "(cd " + quote(cwd) + " && " + argv.map(quote).join(" ") + ")";
}
