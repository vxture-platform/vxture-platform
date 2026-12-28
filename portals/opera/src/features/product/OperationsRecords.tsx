"use client";
/**
 * Explicit UTC-range reads of measured quantities and separately confirmed money.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-30
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button, Input, NativeSelect } from "@vxture/design-system";
import { formatDateTime } from "@vxture-platform/shared";
import { OperationsEvidenceDrawer } from "./OperationsEvidenceDrawer";
import {
  buildOperationsRecordsQuery,
  getOperationsRecordGroup,
  getOperationsRecordGroups,
  operationsRecordsError,
  recordFieldLabels,
  type OperationsRecordsError,
  type OperationsRecordsKind,
} from "./operations-records-query";
import {
  operationsCostApi,
  type CostEnvironment,
  type OperationsReportRow,
  type OperationsCostGroupView,
  type OperationsUsageDetailView,
} from "./operations-cost.api";

// ============================================================================
// Page-sized reads prevent browser-side full-history downloads.
// ============================================================================
/** @param props Product/environment scope and known responsibility accounts. @returns Read-only records. */
export function OperationsRecords({
  productId,
  environment,
  accounts,
  canManage,
}: {
  productId: string;
  environment: CostEnvironment;
  accounts: { id: string; display_name: string }[];
  canManage: boolean;
}) {
  const t = useTranslations("operationsCost.records");
  const locale = useLocale();
  const errorId = useId();
  const [kind, setKind] = useState<OperationsRecordsKind>("usage");
  const [from, setFrom] = useState(() =>
    new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10),
  );
  const [to, setTo] = useState(() =>
    new Date(Date.now() + 86400000).toISOString().slice(0, 10),
  );
  const [group, setGroup] = useState("day");
  const groupOptions = getOperationsRecordGroups(kind);
  const selectedGroup = getOperationsRecordGroup(kind, group);
  const [page, setPage] = useState<{
    items: (
      | OperationsReportRow
      | OperationsCostGroupView
      | OperationsUsageDetailView
    )[];
    nextCursor: string | null;
  } | null>(null);
  const [error, setError] = useState<OperationsRecordsError | null>(null);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const [last, setLast] = useState<Record<string, string> | null>(null);
  const [accountId, setAccountId] = useState("");
  const [taskId, setTaskId] = useState("");
  const [provider, setProvider] = useState("");
  const [metric, setMetric] = useState("");
  const [evidence, setEvidence] = useState<OperationsUsageDetailView | null>(
    null,
  );
  useEffect(() => {
    generation.current++;
    setPage(null);
    setLast(null);
    setError(null);
    setBusy(false);
  }, [
    productId,
    environment,
    kind,
    from,
    to,
    group,
    accountId,
    taskId,
    provider,
    metric,
  ]);
  async function load(cursor?: string) {
    const request = ++generation.current;
    setError(null);
    const filters = buildOperationsRecordsQuery(kind, {
      from,
      to,
      group,
      accountId,
      taskId,
      provider,
      metric,
    });
    if ("error" in filters) {
      setError(filters.error);
      setPage(null);
      setLast(null);
      return;
    }
    const query = cursor && last ? { ...last, cursor } : filters.query;
    setBusy(true);
    try {
      const result =
        kind === "details"
          ? await operationsCostApi.usageDetails(productId, environment, query)
          : kind === "accountCosts"
            ? await operationsCostApi.accountCosts(accountId, query)
            : await operationsCostApi.report(
                productId,
                environment,
                kind,
                query,
              );
      if (request !== generation.current) return;
      setLast(filters.query);
      setPage(result);
    } catch (failure) {
      if (request === generation.current) {
        setError(operationsRecordsError(failure, kind));
        setPage(null);
        setLast(null);
      }
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!busy) void load();
  }

  function invalidField(field: keyof typeof recordFieldLabels) {
    return error?.field === field
      ? { "aria-invalid": true, "aria-describedby": errorId }
      : {};
  }

  function errorText(issue: OperationsRecordsError) {
    if (issue.key === "invalidFilter") {
      return t(issue.key, { field: t(recordFieldLabels[issue.field]) });
    }
    if (issue.key === "invalidRange") return t(issue.key, { days: issue.days });
    return t(issue.key);
  }

  return (
    <section className="flex min-w-0 flex-col gap-md" aria-label={t("title")}>
      <h3>{t("title")}</h3>
      <p className="text-body-small text-muted-foreground">{t("hint")}</p>
      <form
        noValidate
        onSubmit={submit}
        className="flex min-w-0 flex-wrap items-end gap-md"
      >
        <label className="flex min-w-0 flex-col gap-xs">
          {t("kind")}
          <NativeSelect
            value={kind}
            disabled={busy}
            onChange={(e) => {
              setKind(e.target.value as OperationsRecordsKind);
            }}
          >
            <option value="usage">{t("usage")}</option>
            <option value="costs">{t("costs")}</option>
            <option value="details">{t("details")}</option>
            <option value="accountCosts">{t("accountCosts")}</option>
          </NativeSelect>
        </label>
        <label className="flex min-w-0 flex-col gap-xs">
          {t("from")}
          <Input
            type="date"
            value={from}
            disabled={busy}
            required
            {...invalidField("from")}
            onChange={(e) => setFrom(e.target.value)}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-xs">
          {t("to")}
          <Input
            type="date"
            value={to}
            disabled={busy}
            required
            {...invalidField("to")}
            onChange={(e) => setTo(e.target.value)}
          />
        </label>
        {selectedGroup !== undefined ? (
          <label className="flex min-w-0 flex-col gap-xs">
            {t("group")}
            <NativeSelect
              value={selectedGroup}
              disabled={busy}
              {...invalidField("group_by")}
              onChange={(e) => setGroup(e.target.value)}
            >
              {groupOptions.map((v) => (
                <option key={v} value={v}>
                  {t(v)}
                </option>
              ))}
            </NativeSelect>
          </label>
        ) : (
          <>
            <label className="flex min-w-0 flex-col gap-xs">
              {t("task")}
              <Input
                value={taskId}
                maxLength={128}
                disabled={busy}
                {...invalidField("task_id")}
                onChange={(e) => setTaskId(e.target.value)}
              />
            </label>
            <label className="flex min-w-0 flex-col gap-xs">
              {t("provider")}
              <NativeSelect
                value={provider}
                disabled={busy}
                {...invalidField("provider")}
                onChange={(e) => setProvider(e.target.value)}
              >
                <option value="">{t("allProviders")}</option>
                <option value="atlas">Atlas</option>
                <option value="runos">Runos</option>
              </NativeSelect>
            </label>
            <label className="flex min-w-0 flex-col gap-xs">
              {t("metric")}
              <Input
                value={metric}
                maxLength={128}
                disabled={busy}
                {...invalidField("metric")}
                onChange={(e) => setMetric(e.target.value)}
              />
            </label>
          </>
        )}
        {kind === "costs" || kind === "accountCosts" ? (
          <label className="flex min-w-0 flex-col gap-xs">
            {t("account")}
            <NativeSelect
              value={accountId}
              disabled={busy}
              required={kind === "accountCosts"}
              {...invalidField("account_id")}
              onChange={(e) => setAccountId(e.target.value)}
            >
              <option value="">
                {t(kind === "accountCosts" ? "selectAccount" : "allAccounts")}
              </option>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.display_name}
                </option>
              ))}
            </NativeSelect>
          </label>
        ) : null}
        <Button type="submit" disabled={busy}>
          {busy ? t("loading") : t("query")}
        </Button>
      </form>
      {error ? (
        <p
          id={errorId}
          role="alert"
          className="text-body-small text-destructive"
        >
          {errorText(error)}
        </p>
      ) : null}
      {page ? (
        <>
          <p role="status">{!page.items.length ? t("empty") : t("pageHint")}</p>
          <ul className="flex min-w-0 flex-col gap-md">
            {page.items.map((row, index) => (
              <li
                key={index}
                className="min-w-0 break-words rounded-md border p-md"
              >
                {"execution_id" in row ? (
                  <>
                    <p>
                      <time dateTime={row.occurred_at}>
                        {formatDateTime(row.occurred_at, locale, "—", {
                          timeZone: "UTC",
                        })}{" "}
                        UTC
                      </time>{" "}
                      · {row.reporter} · {t("attempt")}: {row.attempt_index}
                    </p>
                    <p>
                      {t("task")}: {row.task_id}
                    </p>
                    <p>
                      {t("run")}: {row.run_id}
                    </p>
                    <p>
                      {t("call")}: {row.call_id}
                    </p>
                    <p>
                      {t("execution")}: {row.execution_id}
                    </p>
                    {canManage &&
                    row.source_event_id &&
                    row.provider_request_id ? (
                      <Button
                        variant="outline"
                        onClick={() => setEvidence(row)}
                      >
                        {t("verifyEvidence")}
                      </Button>
                    ) : null}
                    <p>
                      {t("quotaStatus")}: {t(`status.${row.quota_status}`)}
                    </p>
                    <p>
                      {t("costStatus")}: {t(`status.${row.cost_status}`)}
                    </p>
                    {row.measurements.length ? (
                      <ul>
                        {row.measurements.map((m) => (
                          <li key={m.metric}>
                            {m.metric}: {m.amount} {m.unit}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p>{t("noMeasurements")}</p>
                    )}
                  </>
                ) : "key" in row ? (
                  <>
                    <p>{row.key}</p>
                    {row.product_id ? (
                      <p>
                        {t("product")}: {row.product_id} · {row.environment}
                      </p>
                    ) : null}
                    <p>
                      {t("rawQuantity")}:{" "}
                      {row.raw_amount === null
                        ? t("mixedOrUnavailable")
                        : `${row.raw_amount} ${row.unit ?? ""}`}
                    </p>
                    <p>
                      {t("creditsMicro")}: {row.credits_micro}
                    </p>
                    {row.amounts.map((amount, index) => (
                      <div key={index}>
                        <p>
                          {t("confirmed")}:{" "}
                          {amount.confirmed === null
                            ? t("pending")
                            : `${amount.confirmed} ${amount.currency ?? ""}`}
                        </p>
                        {amount.pending_count !== "0" ? (
                          <p>
                            {t("pendingCount", { count: amount.pending_count })}
                          </p>
                        ) : null}
                      </div>
                    ))}
                    <p>
                      {t("snapshot")}:{" "}
                      <time dateTime={row.snapshot_at}>
                        {formatDateTime(row.snapshot_at, locale, "—", {
                          timeZone: "UTC",
                        })}{" "}
                        UTC
                      </time>
                    </p>
                  </>
                ) : (
                  <>
                    <p>
                      {row.bucket} · {row.provider}
                      {row.metric ? ` · ${row.metric}` : ""}
                    </p>
                    <p>
                      {t("account")}:{" "}
                      {accounts.find((a) => a.id === row.account_id)
                        ?.display_name ?? row.account_id}
                    </p>
                    <p>
                      {row.amount === null
                        ? t("pending")
                        : `${row.amount}${row.currency ? ` ${row.currency}` : ""}`}
                    </p>
                    {row.pending_count !== "0" ? (
                      <p>{t("pendingCount", { count: row.pending_count })}</p>
                    ) : null}
                  </>
                )}
              </li>
            ))}
          </ul>
          {page.nextCursor ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void load(page.nextCursor!)}
            >
              {t("next")}
            </Button>
          ) : null}
        </>
      ) : null}
      {evidence ? (
        <OperationsEvidenceDrawer
          key={evidence.reservation_id}
          {...{ productId, environment, record: evidence }}
          onClose={() => setEvidence(null)}
        />
      ) : null}
    </section>
  );
}
