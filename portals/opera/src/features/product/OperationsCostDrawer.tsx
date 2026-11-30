"use client";
/**
 * Explicit cost-account, subject and quota commands in one independent drawer.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-29
 */
import { useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import {
  Button,
  Drawer,
  Input,
  NativeSelect,
  Textarea,
} from "@vxture/design-system";
import { OperaApiError } from "@/lib/api";
import { isStepUpCancelled, useStepUp } from "@/features/stepup/StepUpProvider";
import { FormField } from "./DetailForm";
import {
  operationsCostApi,
  type CostAccountView,
  type CostEnvironment,
  type CostQuotaConfig,
  type CostQuotaView,
  type CostSubjectView,
} from "./operations-cost.api";

interface Props {
  productId: string;
  productName: string;
  environment: CostEnvironment;
  subject: CostSubjectView;
  accounts: CostAccountView[];
  mode: "subject" | "account" | CostQuotaView;
  onClose: () => void;
  onSaved: () => void;
}

// ============================================================================
// Each submission retains its identity across step-up and uncertain retries.
// ============================================================================
/** @param props Loaded configuration and selected command. @returns Independent configuration form. */
export function OperationsCostDrawer({
  productId,
  productName,
  environment,
  subject,
  accounts,
  mode,
  onClose,
  onSaved,
}: Props) {
  const t = useTranslations("operationsCost");
  const quota = typeof mode === "object" ? mode : null;
  const [enabled, setEnabled] = useState(subject.enabled);
  const [accountId, setAccountId] = useState(
    subject.pending_account_binding?.account_id ??
      subject.account_binding?.account_id ??
      "",
  );
  const [accountType, setAccountType] = useState<"platform" | "partner">(
    "platform",
  );
  const [name, setName] = useState("");
  const [reference, setReference] = useState("");
  const [limit, setLimit] = useState(quota?.configuration?.limit ?? "");
  const [period, setPeriod] = useState<CostQuotaConfig["period"]>(
    quota?.kind === "gauge"
      ? "none"
      : (quota?.configuration?.period ?? "month"),
  );
  const scheduledTime =
    mode === "subject"
      ? subject.pending_account_binding?.effective_from
      : quota?.pending?.effective_from;
  const [scheduled, setScheduled] = useState(!!scheduledTime);
  const [utcTime, setUtcTime] = useState(
    scheduledTime ? new Date(scheduledTime).toISOString().slice(0, 23) : "",
  );
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const command = useRef<{ identity: string; key: string } | null>(null);
  const { runWithStepUp } = useStepUp();
  const title =
    mode === "account"
      ? t("createAccount")
      : mode === "subject"
        ? t("configureSubject")
        : t(quota?.kind === "gauge" ? "configureCapacity" : "configureQuota");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    const parsedTime = scheduled ? new Date(`${utcTime}Z`) : null;
    if (scheduled && (!utcTime || !Number.isFinite(parsedTime!.getTime()))) {
      setError(t("invalidEffectiveTime"));
      return;
    }
    const effective = parsedTime ? parsedTime.toISOString() : "immediate";
    setBusy(true);
    setError("");
    const body =
      mode === "account"
        ? {
            account_type: accountType,
            display_name: name.trim(),
            external_reference: reference.trim() || null,
            reason: reason.trim(),
          }
        : mode === "subject"
          ? {
              enabled,
              account_id: accountId,
              account_effective_from: effective.trim(),
              reason: reason.trim(),
            }
          : {
              limit: limit.trim(),
              period: quota?.kind === "gauge" ? "none" : period,
              effective_from: effective.trim(),
              reason: reason.trim(),
            };
    const revision =
      mode === "account"
        ? "0"
        : mode === "subject"
          ? subject.revision
          : quota!.revision;
    const identity = JSON.stringify({ body, revision });
    if (command.current?.identity !== identity)
      command.current = { identity, key: crypto.randomUUID() };
    const headers = {
      "If-Match": `"${revision}"`,
      "Idempotency-Key": command.current.key,
    };
    try {
      await runWithStepUp(async () => {
        if (mode === "account")
          await operationsCostApi.createAccount(body, headers);
        else if (mode === "subject")
          await operationsCostApi.putSubject(
            productId,
            environment,
            body,
            headers,
          );
        else
          await operationsCostApi.putQuota(
            productId,
            environment,
            quota!.metric,
            body,
            headers,
          );
      });
      onSaved();
    } catch (cause) {
      if (!isStepUpCancelled(cause)) {
        const code = cause instanceof OperaApiError ? cause.code : undefined;
        if (code === "OPS_REVISION_MISMATCH") {
          setConflict(true);
          setError(t("revisionConflict"));
        } else if (code === "OPS_SUBJECT_NOT_READY")
          setError(t("ownerRequired"));
        else if (code === "OPS_EFFECTIVE_TIME_INVALID")
          setError(t("invalidEffectiveTime"));
        else if (
          code === "OPS_REQUEST_INVALID" ||
          code === "OPS_METRIC_INVALID"
        )
          setError(t("invalidInput"));
        else if (code === "OPS_IDEMPOTENCY_CONFLICT")
          setError(t("commandConflict"));
        else setError(t("saveFailed"));
      }
    } finally {
      setBusy(false);
    }
  }

  // ==========================================================================
  // Configuration stays out of the read-only management page.
  // ==========================================================================
  return (
    <Drawer
      open
      width="lg"
      className="max-w-full"
      closeLabel={t("close")}
      title={title}
      footer={
        <>
          <Button
            type="submit"
            form="operations-cost-form"
            disabled={
              busy ||
              conflict ||
              !reason.trim() ||
              (mode === "subject" && !accountId)
            }
          >
            {busy ? t("saving") : t("save")}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onClose}
          >
            {t("close")}
          </Button>
        </>
      }
      description={`${productName} · ${environment}${quota ? ` · ${quota.metric}` : ""}`}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        id="operations-cost-form"
        onSubmit={(event) => void submit(event)}
        className="flex min-w-0 flex-col gap-md"
      >
        <p className="text-body-small text-muted-foreground">
          {t(
            quota?.kind === "gauge"
              ? "capacityConfigurationHint"
              : subject.execution_available
                ? "executionAvailable"
                : "executionUnavailable",
          )}
        </p>
        {mode === "account" ? (
          <>
            <p>{t("accountHint")}</p>
            <FormField id="cost-account-type" label={t("accountType")} required>
              <NativeSelect
                id="cost-account-type"
                value={accountType}
                disabled={busy}
                onChange={(event) =>
                  setAccountType(event.target.value as "platform" | "partner")
                }
              >
                <option value="platform">{t("platformAccount")}</option>
                <option value="partner">{t("partnerAccount")}</option>
              </NativeSelect>
            </FormField>
            <FormField id="cost-account-name" label={t("accountName")} required>
              <Input
                id="cost-account-name"
                value={name}
                maxLength={128}
                required
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </FormField>
            <FormField id="cost-reference" label={t("externalReference")}>
              <Input
                id="cost-reference"
                value={reference}
                maxLength={128}
                disabled={busy}
                onChange={(event) => setReference(event.target.value)}
              />
            </FormField>
          </>
        ) : mode === "subject" ? (
          <>
            <FormField id="cost-enabled" label={t("subjectState")}>
              <NativeSelect
                id="cost-enabled"
                value={enabled ? "on" : "off"}
                disabled={busy}
                onChange={(event) => setEnabled(event.target.value === "on")}
              >
                <option value="off">{t("disabled")}</option>
                <option value="on">{t("enabled")}</option>
              </NativeSelect>
            </FormField>
            <p className="text-body-small text-muted-foreground">
              {t("ownerHint")}
            </p>
            <FormField id="cost-account" label={t("account")} required>
              <NativeSelect
                id="cost-account"
                value={accountId}
                required
                disabled={busy}
                onChange={(event) => setAccountId(event.target.value)}
              >
                <option value="">{t("selectAccount")}</option>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.display_name} ·{" "}
                    {t(
                      account.account_type === "platform"
                        ? "platformAccount"
                        : "partnerAccount",
                    )}
                  </option>
                ))}
              </NativeSelect>
            </FormField>
            {!accounts.length ? <p>{t("accountFirst")}</p> : null}
            <p className="text-body-small text-muted-foreground">
              {t("bindingHint")}
            </p>
          </>
        ) : (
          <>
            <FormField
              id="cost-limit"
              label={t(
                quota?.kind === "gauge" ? "capacityInputLabel" : "quotaLimit",
              )}
              required
            >
              <Input
                id="cost-limit"
                value={limit}
                inputMode={quota?.kind === "gauge" ? "numeric" : "decimal"}
                required
                disabled={busy}
                maxLength={32}
                onChange={(event) => setLimit(event.target.value)}
              />
            </FormField>
            <p className="text-body-small text-muted-foreground">
              {quota?.metric === "ai.credit"
                ? t("creditPrecision")
                : t("integerPrecision")}
            </p>
            <FormField id="cost-period" label={t("period")}>
              <NativeSelect
                id="cost-period"
                value={period}
                disabled={busy || quota?.kind === "gauge"}
                onChange={(event) =>
                  setPeriod(event.target.value as CostQuotaConfig["period"])
                }
              >
                <option value="none">
                  {t(
                    quota?.kind === "gauge" ? "capacityPeriod" : "periods.none",
                  )}
                </option>
                {quota?.kind !== "gauge" ? (
                  <>
                    <option value="day">{t("periods.day")}</option>
                    <option value="month">{t("periods.month")}</option>
                  </>
                ) : null}
              </NativeSelect>
            </FormField>
            <p className="text-body-small text-muted-foreground">
              {t(quota?.kind === "gauge" ? "capacityHint" : "periodHint")}
            </p>
          </>
        )}
        {mode !== "account" ? (
          <>
            <FormField id="cost-effective" label={t("effectiveTime")} required>
              <NativeSelect
                id="cost-effective"
                value={scheduled ? "scheduled" : "immediate"}
                disabled={busy}
                onChange={(event) =>
                  setScheduled(event.target.value === "scheduled")
                }
              >
                <option value="immediate">{t("immediate")}</option>
                <option value="scheduled">{t("scheduled")}</option>
              </NativeSelect>
            </FormField>
            {scheduled ? (
              <FormField id="cost-utc-time" label={t("utcTime")} required>
                <Input
                  id="cost-utc-time"
                  className="min-w-0"
                  type="datetime-local"
                  step="0.001"
                  value={utcTime}
                  required
                  disabled={busy}
                  onChange={(event) => setUtcTime(event.target.value)}
                />
              </FormField>
            ) : null}
            <p className="text-body-small text-muted-foreground">
              {t(
                quota?.kind === "gauge"
                  ? "capacityEffectiveHint"
                  : "effectiveHint",
              )}
            </p>
          </>
        ) : null}
        <FormField id="cost-reason" label={t("reason")} required>
          <Textarea
            id="cost-reason"
            value={reason}
            required
            maxLength={500}
            rows={3}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
          />
        </FormField>
        {error ? <p role="alert">{error}</p> : null}
      </form>
    </Drawer>
  );
}
