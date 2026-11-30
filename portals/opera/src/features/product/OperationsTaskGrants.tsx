"use client";
/**
 * Explicit governance view and audited task revocation with no implied ownership.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-30
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Button, Drawer, Textarea } from "@vxture/design-system";
import { useStepUp, isStepUpCancelled } from "@/features/stepup/StepUpProvider";
import {
  operationsCostApi,
  type CostEnvironment,
  type OperationsTaskGrantView,
} from "./operations-cost.api";

// ============================================================================
// Governance revokes; product owners retain the authority to create task grants.
// ============================================================================
/** @param props Product scope and platform governance capability. @returns Bounded task view. */
export function OperationsTaskGrants({
  productId,
  environment,
  canManage,
}: {
  productId: string;
  environment: CostEnvironment;
  canManage: boolean;
}) {
  const t = useTranslations("operationsCost.tasks");
  const [page, setPage] = useState<{
    items: OperationsTaskGrantView[];
    nextCursor: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  const [selected, setSelected] = useState<OperationsTaskGrantView | null>(
    null,
  );
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  async function load(cursor?: string) {
    const request = ++generation.current;
    setBusy(true);
    setError(false);
    try {
      const result = await operationsCostApi.taskGrants(
        productId,
        environment,
        cursor,
      );
      if (request === generation.current) setPage(result);
    } catch {
      if (request === generation.current) {
        setError(true);
        setPage(null);
      }
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }
  return (
    <section className="flex min-w-0 flex-col gap-md" aria-label={t("title")}>
      <h3>{t("title")}</h3>
      <p className="text-body-small text-muted-foreground">{t("hint")}</p>
      <div>
        <Button disabled={busy} onClick={() => void load()}>
          {t(busy ? "loading" : "query")}
        </Button>
      </div>
      {error ? <p role="alert">{t("failed")}</p> : null}
      {page ? (
        <>
          <p role="status">{page.items.length ? t("page") : t("empty")}</p>
          <ul className="flex min-w-0 flex-col gap-md">
            {page.items.map((grant) => (
              <li
                key={grant.id}
                className="min-w-0 break-words rounded-md border p-md"
              >
                <p>
                  {grant.task_type} · {t(grant.kind)}
                </p>
                <p>
                  {t("task")}: {grant.task_id ?? t("productTasks")}
                </p>
                <p>
                  {t("audiences")}: {grant.audiences.join(", ")}
                </p>
                <p>
                  {t("expires")}: {grant.expires_at}
                </p>
                <p>
                  {t("state")}:{" "}
                  {t(
                    grant.revoked
                      ? "revoked"
                      : Date.parse(grant.expires_at) <= Date.now()
                        ? "expired"
                        : "active",
                  )}
                </p>
                {canManage &&
                !grant.revoked &&
                Date.parse(grant.expires_at) > Date.now() ? (
                  <Button variant="outline" onClick={() => setSelected(grant)}>
                    {t("revoke")}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          {page.nextCursor ? (
            <div>
              <Button
                disabled={busy}
                variant="outline"
                onClick={() => void load(page.nextCursor!)}
              >
                {t("next")}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      {selected ? (
        <RevokeDrawer
          key={selected.id}
          {...{ productId, environment, grant: selected }}
          onClose={() => setSelected(null)}
          onSaved={() => {
            setSelected(null);
            void load();
          }}
        />
      ) : null}
    </section>
  );
}

function RevokeDrawer({
  productId,
  environment,
  grant,
  onClose,
  onSaved,
}: {
  productId: string;
  environment: CostEnvironment;
  grant: OperationsTaskGrantView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("operationsCost.tasks");
  const [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  const command = useRef<{ reason: string; key: string } | null>(null);
  const { runWithStepUp } = useStepUp();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmed = reason.trim();
    if (!trimmed) return;
    if (command.current?.reason !== trimmed)
      command.current = { reason: trimmed, key: crypto.randomUUID() };
    setBusy(true);
    setError(false);
    try {
      await runWithStepUp(() =>
        operationsCostApi.revokeTask(
          productId,
          environment,
          grant.id,
          { reason: trimmed },
          {
            "If-Match": `"${grant.revision}"`,
            "Idempotency-Key": command.current!.key,
          },
        ),
      );
      onSaved();
    } catch (cause) {
      if (!isStepUpCancelled(cause)) setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Drawer
      open
      width="lg"
      className="max-w-full"
      title={t("revoke")}
      footer={
        <Button
          type="submit"
          form="operations-task-revoke-form"
          disabled={busy || !reason.trim()}
        >
          {t("revoke")}
        </Button>
      }
      onClose={busy ? () => undefined : onClose}
    >
      <form
        id="operations-task-revoke-form"
        onSubmit={submit}
        className="flex min-w-0 flex-col gap-md"
      >
        <p>
          {grant.task_type} · {grant.id}
        </p>
        <p>{t("revokeHint")}</p>
        <label className="flex flex-col gap-xs">
          {t("reason")}
          <Textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
            maxLength={500}
            disabled={busy}
          />
        </label>
        {error ? <p role="alert">{t("revokeFailed")}</p> : null}
      </form>
    </Drawer>
  );
}
