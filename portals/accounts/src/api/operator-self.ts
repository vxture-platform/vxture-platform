/**
 * operator-self.ts — operator self-service account (accounts → IdP, Phase B).
 * @package @vxture/accounts
 *
 * Reads the authenticated operator's own account and drives the email-change
 * ceremony. Same-origin with the OIDC API on the accounts surface, so the operator
 * central session cookie (vx_sid_op) is included; unauthenticated → 401 "请先登录".
 * Mirrors operator-webauthn.ts (same base, credentials:"include", 401 handling).
 */
import { accountsFetch } from "@/lib/http";
import { apiMessage } from "@/lib/api-message";
import { AccountSessionError } from "@/lib/account-session";
const OIDC_API_BASE =
  process.env.NEXT_PUBLIC_OIDC_API_BASE ?? "http://localhost:3081";

/** The authenticated operator's own account view (no secret material). */
export interface OperatorSelf {
  username: string;
  displayName: string;
  avatarPath: string | null;
  email: string | null;
  emailVerified: boolean;
  phone: string | null;
  phoneVerified: boolean;
  role: string;
  mfaTotpEnabled: boolean;
}

/** A 401 from these endpoints means "no operator session" — callers show a login prompt. */
export class OperatorUnauthenticatedError extends AccountSessionError {
  constructor() {
    super("workforce", "operator_unauthenticated");
    this.name = "OperatorUnauthenticatedError";
  }
}

/** Read the authenticated operator's own account. 401 → OperatorUnauthenticatedError. */
export async function fetchOperatorSelf(
  signal?: AbortSignal,
): Promise<OperatorSelf> {
  let res: Response;
  try {
    res = await accountsFetch(`${OIDC_API_BASE}/oidc/operator/self`, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new Error(apiMessage("error_36"));
  }
  if (!res.ok) {
    if (res.status === 401) throw new OperatorUnauthenticatedError();
    throw new Error(apiMessage("error_37"));
  }
  return (await res.json()) as OperatorSelf;
}

export function operatorAvatarSrc(path: string | null): string | undefined {
  return path ? OIDC_API_BASE + path : undefined;
}

export async function saveOperatorAvatar(image: Blob | null): Promise<void> {
  const response = await accountsFetch(
    `${OIDC_API_BASE}/oidc/operator/self/avatar`,
    {
      method: image ? "PUT" : "DELETE",
      ...(image ? { body: image } : {}),
      credentials: "include",
    },
  );
  if (response.status === 401) throw new OperatorUnauthenticatedError();
  if (!response.ok) throw new Error(apiMessage("error_37"));
}

/** Email change step 1: send a 6-digit code to the new address. Returns the masked target. */
export async function startOperatorEmailChange(
  newEmail: string,
  proofToken?: string,
): Promise<{ sentTo: string }> {
  let res: Response;
  try {
    res = await accountsFetch(
      `${OIDC_API_BASE}/oidc/operator/self/email/start`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ newEmail, proofToken }),
      },
    );
  } catch {
    throw new Error(apiMessage("error_36"));
  }
  if (!res.ok) {
    if (res.status === 401) throw new OperatorUnauthenticatedError();
    if (res.status === 400) throw new Error(apiMessage("error_38"));
    throw new Error(apiMessage("error_39"));
  }
  return (await res.json()) as { sentTo: string };
}

/** Email change step 2: submit the code from the new address. Returns the new email. */
export async function verifyOperatorEmailChange(
  code: string,
  newEmail: string,
  proofToken?: string,
): Promise<{ email: string }> {
  let res: Response;
  try {
    res = await accountsFetch(
      `${OIDC_API_BASE}/oidc/operator/self/email/verify`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ code, newEmail, proofToken }),
      },
    );
  } catch {
    throw new Error(apiMessage("error_36"));
  }
  if (!res.ok) {
    if (res.status === 401) throw new OperatorUnauthenticatedError();
    if (res.status === 409) throw new Error(apiMessage("error_40"));
    if (res.status === 400) throw new Error(apiMessage("error_41"));
    throw new Error(apiMessage("error_42"));
  }
  return (await res.json()) as { email: string };
}

/** Phone change step 1: send an SMS code to the new number. Returns the masked target. */
export async function startOperatorPhoneChange(
  newPhone: string,
  proofToken?: string,
): Promise<{ sentTo: string }> {
  let res: Response;
  try {
    res = await accountsFetch(
      `${OIDC_API_BASE}/oidc/operator/self/phone/start`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ newPhone, proofToken }),
      },
    );
  } catch {
    throw new Error(apiMessage("error_36"));
  }
  if (!res.ok) {
    if (res.status === 401) throw new OperatorUnauthenticatedError();
    if (res.status === 400) throw new Error(apiMessage("error_43"));
    throw new Error(apiMessage("error_39"));
  }
  return (await res.json()) as { sentTo: string };
}

/** Phone change step 2: submit the code sent to the new number. Returns the new phone. */
export async function verifyOperatorPhoneChange(
  newPhone: string,
  code: string,
  proofToken?: string,
): Promise<{ phone: string }> {
  let res: Response;
  try {
    res = await accountsFetch(
      `${OIDC_API_BASE}/oidc/operator/self/phone/verify`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ newPhone, code, proofToken }),
      },
    );
  } catch {
    throw new Error(apiMessage("error_36"));
  }
  if (!res.ok) {
    if (res.status === 401) throw new OperatorUnauthenticatedError();
    if (res.status === 409) throw new Error(apiMessage("error_44"));
    if (res.status === 400) throw new Error(apiMessage("error_41"));
    throw new Error(apiMessage("error_42"));
  }
  return (await res.json()) as { phone: string };
}

/** Change password: verify current, set new (min 12). Other sessions are revoked. */
export async function changeOperatorPassword(
  currentPassword: string,
  newPassword: string,
  proofToken: string,
): Promise<void> {
  let res: Response;
  try {
    res = await accountsFetch(`${OIDC_API_BASE}/oidc/operator/self/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ currentPassword, newPassword, proofToken }),
    });
  } catch {
    throw new Error(apiMessage("error_36"));
  }
  if (!res.ok) {
    if (res.status === 401) throw new OperatorUnauthenticatedError();
    if (res.status === 400) {
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      const m = data.message ?? "";
      if (m.includes("invalid_current_password"))
        throw new Error(apiMessage("error_45"));
      if (m.includes("weak_password")) throw new Error(apiMessage("error_46"));
      throw new Error(apiMessage("error_47"));
    }
    throw new Error(apiMessage("error_48"));
  }
}

/** TOTP (re-)enroll step 1: stage a new secret. Returns base32 secret + otpauth URI (QR). */
export async function startOperatorMfaTotp(
  currentPassword: string,
  currentCode: string,
): Promise<{
  secret: string;
  otpauthUri: string;
  enrollmentToken: string;
}> {
  let res: Response;
  try {
    res = await accountsFetch(
      `${OIDC_API_BASE}/oidc/operator/self/mfa/totp/start`,
      {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword, currentCode }),
      },
    );
  } catch {
    throw new Error(apiMessage("error_36"));
  }
  if (!res.ok) {
    if (res.status === 401) throw new OperatorUnauthenticatedError();
    if (res.status === 429) throw new Error(apiMessage("error_49"));
    if (res.status === 400) {
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (data.message === "invalid_current_password")
        throw new Error(apiMessage("error_45"));
      if (data.message === "invalid_current_mfa_code")
        throw new Error(apiMessage("error_50"));
      if (data.message === "webauthn_required")
        throw new Error(apiMessage("error_51"));
    }
    throw new Error(apiMessage("error_52"));
  }
  return (await res.json()) as {
    secret: string;
    otpauthUri: string;
    enrollmentToken: string;
  };
}

/** TOTP (re-)enroll step 2: confirm the code → enable + one-time recovery codes. */
export async function confirmOperatorMfaTotp(
  code: string,
  enrollmentToken: string,
): Promise<{ recoveryCodes: string[] }> {
  let res: Response;
  try {
    res = await accountsFetch(
      `${OIDC_API_BASE}/oidc/operator/self/mfa/totp/confirm`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ code, enrollmentToken }),
      },
    );
  } catch {
    throw new Error(apiMessage("error_36"));
  }
  if (!res.ok) {
    if (res.status === 401) throw new OperatorUnauthenticatedError();
    if (res.status === 400) throw new Error(apiMessage("error_41"));
    throw new Error(apiMessage("error_53"));
  }
  return (await res.json()) as { recoveryCodes: string[] };
}
