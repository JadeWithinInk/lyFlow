/** 给人看的错误文本：Error 取 message，别的（第三方抛出的字符串等）原样转成字符串。 */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
