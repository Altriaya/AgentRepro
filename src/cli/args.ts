import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type { SummaryLanguage } from "../reporting/summary.js";
import { usageError, type HelpTopic } from "./help.js";

export const helpOptions = { help: { type: "boolean", short: "h" }, lang: { type: "string" } } as const;

export function helpLanguage(value: string | undefined, topic: HelpTopic): SummaryLanguage {
  if (value === undefined || value === "en") return "en";
  if (value === "zh-CN") return value;
  throw usageError(topic, "en", "--lang expects en or zh-CN.", "--lang 接受 en 或 zh-CN。");
}

export function parseCliArgs<const Options extends ParseArgsOptionsConfig>(
  args: readonly string[], options: Options, topicFor: (positionals: readonly string[]) => HelpTopic,
) {
  const config = { args, options, allowPositionals: true } as const;
  try {
    return parseArgs(config);
  } catch {
    // Use the failed parse only for navigation. Keep raw option values and errors out of the message.
    const declaredOptions: ParseArgsOptionsConfig = options;
    const { tokens, values, positionals } = parseArgs({ ...config, options: declaredOptions, strict: false, tokens: true });
    const topic = topicFor(positionals);
    const language = values.lang === "zh-CN" ? "zh-CN" : "en";
    for (const token of tokens) {
      if (token.kind !== "option" || !Object.hasOwn(declaredOptions, token.name)) continue;
      const flag = `--${token.name}`;
      const type = declaredOptions[token.name]?.type;
      if (type === "string" && (token.value === undefined || (!token.inlineValue && /^-./su.test(token.value)))) {
        throw usageError(topic, language, `Provide a value for ${flag}.`, `请为 ${flag} 提供一个值。`);
      }
      if (type === "boolean" && token.value !== undefined) {
        throw usageError(topic, language, `Use ${flag} by itself.`, `${flag} 是开关，请单独使用。`);
      }
    }
    throw usageError(topic, language, "Unrecognized command-line option.", "发现无法识别的命令选项。");
  }
}
