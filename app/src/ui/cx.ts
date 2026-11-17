/** 拼类名：去掉假值后用空格连起来（套件和页面都用它）。 */
export function cx(...parts: Array<string | false | null | undefined | 0>): string {
  return parts.filter(Boolean).join(" ");
}
