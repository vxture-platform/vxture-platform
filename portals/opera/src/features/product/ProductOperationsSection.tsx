"use client";

/**
 * Product operations personnel configuration and explicit owner recovery.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-29
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Button,
  Drawer,
  Input,
  NativeSelect,
  Textarea,
} from "@vxture/design-system";
import { api, OperaApiError } from "@/lib/api";
import { isStepUpCancelled, useStepUp } from "@/features/stepup/StepUpProvider";
import { FormField } from "./DetailForm";
import { useOperatorSession } from "@/features/session/SessionProvider";

// ============================================================================
// Transport projections; business roles remain owned by the product.
// ============================================================================
interface Member {
  subject: string;
  display_name: string | null;
  role: "owner" | "member";
  effective: boolean;
}
interface View {
  revision: string;
  enabled: boolean;
  owner_missing: boolean;
  owner_count: number;
  items: Member[];
}
const ERROR_KEYS = {
  OPERATIONS_LAST_OWNER: "lastOwner",
  OPERATIONS_OWNER_REQUIRED: "ownerRequired",
  OPERATIONS_REVISION_CONFLICT: "revisionConflict",
  OPERATIONS_RECOVERY_DENIED: "recoveryDenied",
  OPERATIONS_EMPLOYEE_NOT_ACTIVE: "employeeNotActive",
} as const;

/** @param props Product identity and governance capability. @returns Independent personnel management drawer. */
export function ProductOperationsDrawer({
  productId,
  productName,
  productCode,
  canManage,
  onClose,
}: {
  productId: string;
  productName: string;
  productCode: string;
  canManage: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("productOperations");
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [target, setTarget] = useState<{
    subject: string;
    display_name: string | null;
  } | null>(null);
  const [role, setRole] = useState<"owner" | "member">("owner");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const { runWithStepUp } = useStepUp();
  const { operator } = useOperatorSession();
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setView(await api.get<View>(`/api/products/${productId}/operations`));
      setError("");
    } catch {
      setError(t("readFailed"));
    } finally {
      setLoading(false);
    }
  }, [productId, t]);
  useEffect(() => {
    void reload();
  }, [reload]);

  async function resolve() {
    setBusy(true);
    setError("");
    setTarget(null);
    try {
      const result = await api.post<{
        items: { subject: string; display_name: string | null }[];
      }>("/api/workforce/resolve", { identifier });
      setTarget(result.items[0] ?? null);
      if (!result.items.length) setError(t("employeeNotFound"));
    } catch {
      setError(t("employeeLookupFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function mutate(action: string, fields: Record<string, unknown>) {
    if (!view || !reason.trim()) {
      setError(t("reasonRequired"));
      return;
    }
    setBusy(true);
    setError("");
    const headers = {
      "If-Match": `"${view.revision}"`,
      "Idempotency-Key": crypto.randomUUID(),
    };
    const body = { ...fields, reason: reason.trim() };
    try {
      const result = await runWithStepUp(() =>
        api.postWithHeaders<View>(
          `/api/products/${productId}/operations/${action}`,
          body,
          headers,
        ),
      );
      setView(result);
      setReason("");
    } catch (cause) {
      if (!isStepUpCancelled(cause))
        setError(
          cause instanceof OperaApiError
            ? cause.code && cause.code in ERROR_KEYS
              ? t(ERROR_KEYS[cause.code as keyof typeof ERROR_KEYS])
              : t("actionReloadFailed")
            : t("actionFailed"),
        );
    } finally {
      setBusy(false);
    }
  }

  // ==========================================================================
  // Personnel management has its own drawer and explicit read/edit modes.
  // ==========================================================================
  return (
    <Drawer
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      width="lg"
      title={t("managePersonnel")}
      description={`${productName} · ${productCode}`}
    >
      <div className="flex flex-col gap-md">
        <p className="text-body-small text-muted-foreground">
          {t("description")}
        </p>
        <div className="flex items-center justify-between gap-sm">
          <p className="text-body-small text-muted-foreground">
            {editing ? t("editingHint") : t("viewingHint")}
          </p>
          {canManage && view && !editing ? (
            <Button
              type="button"
              onClick={() => setEditing(true)}
              disabled={loading}
            >
              {t("editConfiguration")}
            </Button>
          ) : editing ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setReason("");
                setIdentifier("");
                setTarget(null);
                setError("");
              }}
            >
              {t("finishEditing")}
            </Button>
          ) : null}
        </div>
        {error ? <p role="alert">{error}</p> : null}
        {loading ? <p role="status">{t("loading")}</p> : null}
        <Button
          type="button"
          variant="outline"
          disabled={busy || loading}
          className="self-start"
          onClick={() => void reload()}
        >
          {t("reload")}
        </Button>
        {view ? (
          <>
            <p>
              {t("status", {
                status: view.enabled ? t("enabled") : t("disabled"),
                count: view.owner_count,
              })}
            </p>
            {view.owner_count < 2 ? (
              <p className="text-body-small text-muted-foreground">
                {view.owner_missing ? t("ownerMissing") : t("recommendOwners")}
              </p>
            ) : null}
            {view.items.length ? (
              <ul className="flex flex-col gap-sm">
                {view.items.map((member) => (
                  <li
                    key={member.subject}
                    className="flex flex-wrap items-center gap-sm"
                  >
                    <span>
                      {member.display_name ?? t("unnamed")} · {member.role} ·{" "}
                      {member.effective
                        ? t("effective")
                        : t("employeeDisabled")}
                    </span>
                    <span className="text-body-small text-muted-foreground">
                      {member.subject}
                    </span>
                    {canManage && editing ? (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy || !reason.trim()}
                        onClick={() =>
                          void mutate("revoke", { subject: member.subject })
                        }
                      >
                        {t("revoke")}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p>{t("empty")}</p>
            )}
            {canManage && editing ? (
              <>
                <FormField id="operations-reason" label={t("reason")} required>
                  <Textarea
                    id="operations-reason"
                    value={reason}
                    maxLength={500}
                    rows={2}
                    onChange={(event) => setReason(event.target.value)}
                    disabled={busy}
                  />
                </FormField>
                <FormField
                  id="operations-employee"
                  label={t("employeeAccount")}
                >
                  <Input
                    id="operations-employee"
                    value={identifier}
                    disabled={busy}
                    onChange={(event) => {
                      setIdentifier(event.target.value);
                      setTarget(null);
                    }}
                  />
                </FormField>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || !identifier.trim()}
                  className="self-start"
                  onClick={() => void resolve()}
                >
                  {t("lookup")}
                </Button>
                {target ? (
                  <p>
                    {t("selectedEmployee", {
                      name: target.display_name ?? t("unnamed"),
                      identifier,
                    })}
                  </p>
                ) : null}
                <FormField id="operations-role" label={t("operationsRole")}>
                  <NativeSelect
                    id="operations-role"
                    value={role}
                    disabled={busy}
                    onChange={(event) =>
                      setRole(event.target.value as "owner" | "member")
                    }
                  >
                    <option value="owner">owner</option>
                    <option value="member">member</option>
                  </NativeSelect>
                </FormField>
                <div className="flex flex-wrap gap-sm">
                  <Button
                    type="button"
                    disabled={busy || !target || !reason.trim()}
                    onClick={() =>
                      target &&
                      void mutate("grant", { subject: target.subject, role })
                    }
                  >
                    {t("grant")}
                  </Button>
                  {view.items.some(
                    (member) =>
                      member.subject === operator?.sub &&
                      member.role === "owner" &&
                      member.effective,
                  ) ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={
                        busy ||
                        !target ||
                        target.subject === operator?.sub ||
                        !reason.trim()
                      }
                      onClick={() =>
                        target &&
                        void mutate("transfer", {
                          subject: target.subject,
                          previous_owner_role: "member",
                        })
                      }
                    >
                      {t("transfer")}
                    </Button>
                  ) : null}
                  {view.owner_missing ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy || !target || !reason.trim()}
                      onClick={() =>
                        target &&
                        void mutate("recover", { subject: target.subject })
                      }
                    >
                      {t("recover")}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy || !reason.trim()}
                    onClick={() =>
                      void mutate("configure", { enabled: !view.enabled })
                    }
                  >
                    {view.enabled ? t("disable") : t("enable")}
                  </Button>
                </div>
              </>
            ) : null}
          </>
        ) : null}
      </div>
    </Drawer>
  );
}

/** @param props Product identity. @returns Read-only personnel and access summary. */
export function ProductOperationsSummary({ productId }: { productId: string }) {
  const t = useTranslations("productOperations");
  const [view, setView] = useState<View | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void api.get<View>(`/api/products/${productId}/operations`).then(
      (result) => {
        if (active) {
          setView(result);
          setFailed(false);
        }
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [productId]);
  if (failed) return <p role="alert">{t("readFailed")}</p>;
  if (!view) return <p role="status">{t("loading")}</p>;
  return (
    <div className="flex flex-col gap-sm">
      <p>
        {t("status", {
          status: view.enabled ? t("enabled") : t("disabled"),
          count: view.owner_count,
        })}
      </p>
      {view.owner_missing ? <p>{t("ownerMissing")}</p> : null}
      {view.items.length ? (
        <ul>
          {view.items.map((member) => (
            <li key={member.subject}>
              {member.display_name ?? t("unnamed")} · {member.role} ·{" "}
              {member.effective ? t("effective") : t("employeeDisabled")}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("empty")}</p>
      )}
    </div>
  );
}
