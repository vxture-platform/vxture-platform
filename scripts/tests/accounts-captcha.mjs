/**
 * Isolated Chromium regressions for Accounts captcha and login orchestration.
 * @package @vxture/platform-tests
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const esbuild = require(
  require.resolve("esbuild", { paths: [resolve("bff/auth-bff")] }),
);
const playwright = process.env.P7_PLAYWRIGHT_MODULE
  ? await import(pathToFileURL(resolve(process.env.P7_PLAYWRIGHT_MODULE)).href)
  : await import("playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// ============================================================================
// Mock only network and presentation dependencies; exercise real React sources.
// ============================================================================
const modules = {
  "next-intl": `const t=(key)=>key; export const useTranslations=()=>t; export const useLocale=()=>"en-US";`,
  "@vxture/design-system": `import React from 'react'; export const Banner=({title,action})=><div>{title}{action}</div>; export function Button({children,variant,size,...props}) { return <button {...props}>{children}</button>; }`,
  "@vxture/platform-browser": `export const rememberRpOrigin=()=>{}; export const resolveRealmReturnOrigin=()=>null; export const resolveReturnUrl=(x)=>x;`,
  "./auth/AuthLogin": `import React from 'react'; export const AuthLoginTemplate=({children})=><div>{children}</div>; export const AuthTabs=({onChange})=><button type="button" data-mode="login" onClick={()=>onChange('login')}>password</button>; export const AuthPhoneLoginPanel=({tabs,verification})=><div>{tabs}{verification}</div>; export function AuthPasswordLoginPanel(p){return <form onSubmit={p.onSubmit}>{p.tabs}<input name="identifier" value={p.identifier} onChange={e=>p.onChangeIdentifier(e.target.value)}/><input name="password" value={p.password} onChange={e=>p.onChangePassword(e.target.value)}/><input type="checkbox" checked={p.agreementChecked} onChange={e=>p.onAgreementChange(e.target.checked)}/>{p.verification}<div role="alert">{p.errors.form}</div><button type="submit" disabled={p.loading||p.primaryDisabled}>sign in</button></form>;}`,
  "./AuthChrome": `import React from 'react'; export const ACCOUNTS_AUTH_VISUAL={}; export const AccountsAuthHeader=()=>null; export const AccountsAuthFooter=()=>null; export const AccountsNotice=({title})=><div>{title}</div>;`,
  "@/api/oidc": `export class SessionExpiredError extends Error {}; export const resumeOidcLogin=async()=>null; export const completeOidcLogin=(input)=>window.p7Login(input); export const completeOidcLoginWithEmail=()=>{}; export const completeOidcLoginWithPhone=()=>{}; export const sendEmailCode=()=>{}; export const sendPhoneCode=()=>{};`,
  "@/api/customer-self": `export const accountsRequest=async()=>({});`,
  "./CustomerMfaPanel": `import React from 'react'; export const CustomerMfaChallenge=()=> <div>Customer MFA continuation</div>;`,
  "./OperatorMfaFlow": `import React from 'react'; export const OperatorMfaFlow=()=> <div>MFA continuation</div>;`,
  "./SocialLoginButtons": `export const SocialLoginButtons=()=>null;`,
};
const bundle = await esbuild.build({
  stdin: {
    contents: `import {runCaptchaTests} from './portals/accounts/src/components/HumanCaptcha.browser'; import {runLoginTests} from './portals/accounts/src/components/OidcLoginForm.browser'; globalThis.IS_REACT_ACT_ENVIRONMENT=true; (async()=>{try{const results=[...await runCaptchaTests(),...await runLoginTests()];window.p7Results={passed:results.length,results};}catch(e){window.p7Results={error:e.stack};}})();`,
    resolveDir: root,
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "iife",
  jsx: "automatic",
  platform: "browser",
  define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  plugins: [
    {
      name: "isolated-boundaries",
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) =>
          args.path in modules
            ? { path: args.path, namespace: "fixture" }
            : undefined,
        );
        build.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({
          contents: modules[args.path],
          loader: "jsx",
          resolveDir: resolve(root, "portals/accounts"),
        }));
      },
    },
  ],
});

// ============================================================================
// Ephemeral loopback fixture; no artifacts, SDK downloads or production traffic.
// ============================================================================
const server = createServer((req, res) => {
  res.setHeader(
    "Content-Type",
    req.url === "/fixture.js" ? "text/javascript" : "text/html",
  );
  res.end(
    req.url === "/fixture.js"
      ? bundle.outputFiles[0].contents
      : '<!doctype html><html><body><script src="/fixture.js"></script></body></html>',
  );
});
let browser;
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  browser = await playwright.chromium.launch({
    headless: true,
    channel: "chrome",
  });
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => window.p7Results, { timeout: 30000 });
  const result = await page.evaluate(() => window.p7Results);
  console.log(JSON.stringify(result, null, 2));
  if (result.error) process.exitCode = 1;
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
