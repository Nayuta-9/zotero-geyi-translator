import { config } from "./config"

/**
 * 为插件网络请求附加稳定客户端身份。CookieSandbox 设置真实 User-Agent；
 * X-Geyi-Client 是网关/代理剥离 UA 时的等价兜底标记。
 *
 * Zotero 10 removed `Zotero.CookieSandbox` (GEYI-1291). Without a sandbox the
 * User-Agent goes out as a plain request header instead, which Gecko lets
 * privileged XHR set.
 */
export function withPluginIdentity(
  url: string,
  options: Record<string, any> = {},
): Record<string, any> {
  let cookieSandbox: unknown
  try {
    cookieSandbox = new (Zotero as any).CookieSandbox(null, url, "", config.userAgent)
  } catch {
    /* Zotero 10 没有 CookieSandbox;某些旧构建不允许无 browser 的 CookieSandbox。 */
  }
  return {
    ...options,
    headers: {
      ...(cookieSandbox ? {} : { "User-Agent": config.userAgent }),
      "X-Geyi-Client": config.userAgent,
      ...(options.headers || {}),
    },
    ...(cookieSandbox ? { cookieSandbox } : {}),
  }
}
