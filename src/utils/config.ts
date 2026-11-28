import { version } from "../../package.json"

// 插件常量(GEYI-328)。标识类常量与 package.json 的 config 保持一致;硬编码在 src
// 单文件,避免打包侧占位符替换的复杂性(这些值稳定,rarely 改)。
//
// 版本号是唯一的例外,必须**派生**而不是手抄(GEYI-424):它此前手写成 "0.9.0" 且
// 自建仓起就没跟过 package.json,于是插件列表显示 manifest 里的真实版本、而设置页
// 「关于」与 UA/X-Geyi-Client 恒为 0.9.0 —— 发多少次新包都不会变,用户报「装完版本号
// 没变」。派生之后 package.json 成为唯一源,漂移在构造上不可能发生。
// (tsconfig 已开 resolveJsonModule;esbuild 会把 package.json 的其余字段树摇掉,
//  产物里只剩 `var version = "x.y.z"`,不会把整个 package.json 打进 xpi。)
export const config = {
  addonID: "geyi-zotero-translator@geyi.net",
  addonRef: "geyi",
  addonInstance: "GeyiTranslator",
  addonName: "Geyi Translator",
  version,
  userAgent: `GeyiZoteroPlugin/${version}`,
  prefsPrefix: "extensions.zotero.geyi",

  // 网页端根域(下载页/控制台/授权同意页)。
  webBase: "https://www.geyi.net",
  // GEYI-1291: the plugin talks to a single API origin, www.geyi.net, the same
  // origin as the web pages and the public developer docs (www.geyi.net/v1).
  // Its load balancer routes /api/v1/* (browser sign-in, key revocation,
  // telemetry) and /v1/* (open API) to the backend. These bases must stay on
  // the backend routes: anything else under www.geyi.net is the SPA, whose
  // HTML fallback would fail JSON parsing and surface as a sign-in failure.
  authApiBase: "https://www.geyi.net/api/v1",
  // /v1 调用兜底基址(正常由 poll 回传 api_base_url;手动登录时用此)。
  defaultApiBase: "https://www.geyi.net/v1",
  // API hosts of earlier plugin versions that no longer serve the API. A
  // stored or issued API base on one of them is moved to defaultApiBase, so a
  // user who signed in with 0.11.2 or earlier keeps the key after updating.
  retiredApiHosts: ["translator-backend-78085454326.asia-southeast1.run.app"],
  // 前端同意页(插件在系统浏览器打开的落点由后端 start 返回,这里仅作兜底展示)。
  authorizePage: "https://www.geyi.net/plugin/authorize",
  // 浏览器把 Key 回写的本机回调路径(与 GEYI-327 前端约定一致)。
  loopbackPath: "/geyi/auth-callback",
} as const
