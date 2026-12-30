/**
 * Runtime-configured Aliyun Captcha 2.0 and bounded one-time proof lifecycle.
 * @package @vxture/accounts
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-07
 */
"use client";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Banner, Button } from "@vxture/design-system";

type Realm = "customer" | "workforce";
type Config =
  | { enabled: false }
  | { enabled: true; sceneId: string; prefix: string; region: "cn" | "sgp" };
type Failure = "unavailable" | "network" | "expired" | "incomplete";
type Status = "loading" | "challenge" | "verified" | "disabled" | "error";
interface CaptchaInstance {
  destroyCaptcha: () => void;
  config?: { CaptchaType?: string };
  startTracelessVerification?: () => void | Promise<void>;
}
interface CaptchaOptions {
  SceneId: string;
  prefix: string;
  region: "cn" | "sgp";
  mode: "embed" | "popup";
  element: string;
  button: string;
  language: "cn" | "en";
  captchaVerifyCallback: (
    param: string,
  ) => Promise<{ captchaResult: boolean; bizResult: boolean }>;
  onBizResultCallback: (result: boolean) => void;
  getInstance: (instance: CaptchaInstance | undefined) => void;
  onClose?: () => void;
  onError?: () => void;
}
declare global {
  interface Window {
    initAliyunCaptcha?: (options: CaptchaOptions) => void;
  }
}

// ============================================================================
// Shared SDK loading (failed loads can be retried)
// ============================================================================

const API_BASE =
  process.env.NEXT_PUBLIC_OIDC_API_BASE ?? "http://localhost:3081";
let sdkPromise: Promise<void> | undefined;
function loadSdk(): Promise<void> {
  if (window.initAliyunCaptcha) return Promise.resolve();
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src =
      "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js";
    script.async = true;
    const timer = setTimeout(() => {
      script.remove();
      sdkPromise = undefined;
      reject(new Error("timeout"));
    }, 12000);
    script.onload = () => {
      clearTimeout(timer);
      if (window.initAliyunCaptcha) resolve();
      else {
        sdkPromise = undefined;
        script.remove();
        reject(new Error("sdk_unavailable"));
      }
    };
    script.onerror = () => {
      clearTimeout(timer);
      sdkPromise = undefined;
      script.remove();
      reject(new Error("script_unavailable"));
    };
    document.head.appendChild(script);
  });
  return sdkPromise;
}

/**
 * Own the proof separately from credentials so every failed POST spends its proof.
 * @param realm - Page's server-validated identity domain.
 * @param onDemand - Open the provider challenge from the send or sign-in action.
 * @returns Current proof, readiness, reset and the verification component.
 */
export function useHumanCaptcha(realm: Realm, onDemand = false) {
  const locale = useLocale();
  const scope = `${realm}:${locale}`;
  const previousScope = useRef(scope);
  const [token, setToken] = useState("");
  const proofRef = useRef("");
  const [status, setStatus] = useState<Status>("loading");
  const [generation, setGeneration] = useState(0);
  const [verifying, setVerifying] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const generationRef = useRef(0);
  const trigger = useRef<(() => void) | null>(null);
  const pending = useRef<{
    resolve: (proof: string | null) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const settle = useCallback((proof: string | null) => {
    const request = pending.current;
    if (!request) return;
    pending.current = null;
    clearTimeout(request.timer);
    setVerifying(false);
    request.resolve(proof);
  }, []);
  const reset = useCallback(() => {
    settle(null);
    proofRef.current = "";
    setToken("");
    setStatus("loading");
    setTimedOut(false);
    generationRef.current += 1;
    trigger.current = null;
    setGeneration(generationRef.current);
  }, [settle]);
  useEffect(() => {
    if (previousScope.current !== scope) {
      previousScope.current = scope;
      reset();
    }
  }, [scope, reset]);
  const update = useCallback(
    (next: Status, proof = "") => {
      // Ignore callbacks from a cancelled or timed-out challenge immediately.
      if (generation !== generationRef.current) return;
      setStatus(next);
      setToken(proof);
      proofRef.current = proof;
      if (next === "verified" && pending.current) {
        // A proof belongs to one waiting action, never to a later second POST.
        proofRef.current = "";
        setToken("");
        setStatus("loading");
        settle(proof);
      }
      if (next === "disabled") settle("");
      if (next === "error") settle(null);
    },
    [settle, generation],
  );
  const registerTrigger = useCallback((start: (() => void) | null) => {
    trigger.current = start;
  }, []);
  const cancel = useCallback(() => {
    if (pending.current) reset();
  }, [reset]);
  useEffect(
    () => () => {
      const request = pending.current;
      if (request) {
        clearTimeout(request.timer);
        pending.current = null;
        request.resolve(null);
      }
    },
    [],
  );
  const verify = (): Promise<string | null> => {
    if (pending.current) return Promise.resolve(null);
    if (status === "disabled") return Promise.resolve("");
    if (status === "verified") {
      const proof = proofRef.current;
      proofRef.current = "";
      setToken("");
      setStatus("loading");
      return Promise.resolve(proof || null);
    }
    if (status !== "challenge" || !trigger.current)
      return Promise.resolve(null);
    setTimedOut(false);
    setVerifying(true);
    return new Promise((resolve) => {
      pending.current = {
        resolve,
        timer: setTimeout(() => {
          reset();
          setTimedOut(true);
        }, 120000),
      };
      trigger.current?.();
    });
  };
  return {
    token,
    verify,
    verifying,
    available:
      status === "challenge" || status === "verified" || status === "disabled",
    ready: status === "verified" || status === "disabled",
    reset,
    node: (
      <HumanCaptcha
        key={`${realm}-${generation}`}
        realm={realm}
        language={locale === "en-US" ? "en" : "cn"}
        onStatus={update}
        onRetry={reset}
        onDemand={onDemand}
        timedOut={timedOut}
        onTrigger={registerTrigger}
        onCancel={cancel}
      />
    ),
  };
}

// ============================================================================
// Widget lifecycle
// ============================================================================

function HumanCaptcha({
  realm,
  language,
  onStatus,
  onRetry,
  onDemand,
  timedOut,
  onTrigger,
  onCancel,
}: {
  realm: Realm;
  language: "cn" | "en";
  onStatus: (status: Status, token?: string) => void;
  onRetry: () => void;
  onDemand: boolean;
  timedOut: boolean;
  onTrigger: (start: (() => void) | null) => void;
  onCancel: () => void;
}) {
  const formText = useTranslations("accountsForms");

  const id = `captcha-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [status, setStatus] = useState<Status>("loading");
  const [failure, setFailure] = useState<Failure>("unavailable");
  const container = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let cancelled = false;
    let completed = false;
    let failed = false;
    let popupClosed = false;
    let retryableRejection = false;
    let verification:
      | Promise<{ captchaResult: boolean; bizResult: boolean }>
      | undefined;
    let verificationParam: string | undefined;
    let instance: CaptchaInstance | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let initialization: ReturnType<typeof setTimeout> | undefined;
    const host = container.current;
    const update = (next: Status, proof = "") => {
      if (!cancelled) {
        setStatus(next);
        onStatus(next, proof);
      }
    };
    const fail = (reason: Failure) => {
      failed = true;
      if (!cancelled) setFailure(reason);
      update("error");
    };
    const init = async () => {
      try {
        const response = await fetch(
          `${API_BASE}/auth/captcha/config?realm=${realm}`,
          { cache: "no-store", signal: AbortSignal.timeout(10000) },
        );
        if (!response.ok) throw new Error("config_unavailable");
        const config = (await response.json()) as Config;
        if (config.enabled === false) {
          update("disabled");
          return;
        }
        if (
          config.enabled !== true ||
          !config.sceneId ||
          !config.prefix ||
          !["cn", "sgp"].includes(config.region)
        )
          throw new Error("invalid_config");
        await loadSdk();
        if (cancelled) return;
        initialization = setTimeout(() => fail("unavailable"), 15000);
        window.initAliyunCaptcha!({
          SceneId: config.sceneId,
          prefix: config.prefix,
          region: config.region,
          mode: onDemand ? "popup" : "embed",
          element: `#${id}`,
          button: `#${id}-button`,
          language,
          onClose: () => {
            popupClosed = true;
            // Closing animations can precede the server's verification response.
            if (!cancelled && !completed && !verification) onCancel();
          },
          onError: () => {
            if (!completed) fail("unavailable");
          },
          getInstance: (value) => {
            if (!value) {
              instance = undefined;
              return;
            }
            if (cancelled) value.destroyCaptcha();
            else {
              clearTimeout(initialization);
              instance = value;
              if (onDemand && value.config?.CaptchaType === "TRACELESS") {
                // A traceless scene has no popup to open until verification starts.
                const start = value.startTracelessVerification?.bind(value);
                if (!start) {
                  fail("unavailable");
                  return;
                }
                onTrigger(async () => {
                  try {
                    await start();
                  } catch {
                    if (!completed) fail("unavailable");
                  }
                });
              } else {
                onTrigger(() => button.current?.click());
              }
              update("challenge");
            }
          },
          captchaVerifyCallback: (param) => {
            const rejected = { captchaResult: false, bizResult: false };
            if (cancelled) return Promise.resolve(rejected);
            if (completed)
              return Promise.resolve({ captchaResult: true, bizResult: true });
            // A proof ceremony is single-use on the server; do not POST it twice.
            if (verification)
              return verificationParam === param
                ? verification
                : Promise.resolve(rejected);
            retryableRejection = false;
            verificationParam = param;
            verification = (async () => {
              try {
                const verified = await fetch(
                  `${API_BASE}/auth/captcha/verify`,
                  {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ realm, captchaVerifyParam: param }),
                    signal: AbortSignal.timeout(10000),
                  },
                );
                if (cancelled) return rejected;
                if (verified.status === 401) {
                  // The SDK can offer another challenge in the same popup. Keep
                  // the original sign-in waiting, bounded by the hook's timeout.
                  retryableRejection = true;
                  update("challenge");
                  return rejected;
                }
                if (!verified.ok) {
                  fail("unavailable");
                  return rejected;
                }
                const proof = (await verified.json()) as {
                  token?: string;
                  expiresIn?: number;
                };
                if (
                  typeof proof.token !== "string" ||
                  !/^[0-9a-f-]{36}$/.test(proof.token) ||
                  proof.expiresIn !== 120
                ) {
                  fail("unavailable");
                  return rejected;
                }
                if (cancelled) return rejected;
                completed = true;
                update("verified", proof.token);
                clearTimeout(expiry);
                expiry = setTimeout(() => fail("expired"), 110000);
                return { captchaResult: true, bizResult: true };
              } catch {
                fail("network");
                return rejected;
              } finally {
                verification = undefined;
                verificationParam = undefined;
                if (popupClosed && !cancelled && !completed) onCancel();
              }
            })();
            return verification;
          },
          onBizResultCallback: (result) => {
            if (!result && !completed && !failed && !retryableRejection)
              fail("incomplete");
          },
        });
      } catch {
        fail("unavailable");
      }
    };
    void init();
    return () => {
      cancelled = true;
      clearTimeout(expiry);
      clearTimeout(initialization);
      instance?.destroyCaptcha();
      onTrigger(null);
      host?.replaceChildren();
    };
  }, [realm, language, id, onStatus, onDemand, onTrigger, onCancel]);
  const showFailure = status === "error" || timedOut;
  const failureReason = status === "error" ? failure : "expired";
  return (
    <div
      className="accounts-captcha"
      data-testid="human-captcha"
      data-state={showFailure ? "error" : status}
      data-trigger={onDemand ? "action" : "standalone"}
    >
      <div id={id} ref={container} />
      <Button
        id={`${id}-button`}
        ref={button}
        type="button"
        variant="ghost"
        className={
          status === "challenge" && !onDemand
            ? "text-body-small text-primary"
            : "hidden"
        }
      >
        {formText("complete_human_verification")}
      </Button>
      {showFailure ? (
        <Banner
          className="accounts-recovery-feedback"
          tone={failureReason === "network" ? "danger" : "warning"}
          title={formText(`captcha_${failureReason}_title`)}
          description={formText(`captcha_${failureReason}_detail`)}
          action={
            <Button
              type="button"
              variant="outline"
              size="action"
              onClick={onRetry}
            >
              {formText("retry_human_verification")}
            </Button>
          }
        />
      ) : (
        <p role="status" className="sr-only">
          {status === "loading"
            ? formText("loading_human_verification")
            : status === "verified"
              ? formText("human_verification_complete")
              : ""}
        </p>
      )}
    </div>
  );
}
