"use client";

/**
 * Optional environment/surface connections and isolated configuration delivery.
 * @package @vxture/opera
 * @layer Presentation
 * @category Features - Product
 * @author AI-Generated
 * @date 2026-11-29
 */

import { useEffect, useState } from "react";
import {
  Button,
  DetailList,
  DetailRow,
  Drawer,
  SectionHeader,
  StatusBadge,
  Textarea,
  useToast,
} from "@vxture/design-system";
import { useLocale, useTranslations } from "next-intl";
import { formatDateTime } from "@vxture-platform/shared";
import { api } from "@/lib/api";
import { useStepUp, isStepUpCancelled } from "@/features/stepup/StepUpProvider";
import { LoginClientsSection } from "./LoginClientsSection";
import {
  CHANNEL_LABEL,
  RELEASE_CHANNELS,
  type ClientRecord,
  type ClientDraft,
  draftFromClient,
  newClientDraft,
  clientInputFrom,
} from "./onboarding-model";
import { buildOperationsConfig } from "./operations-config";
import { connectionLogin, type ClientLoginEvidence } from "./connection-checks";

// ============================================================================
// Types
// ============================================================================

interface Props {
  productId: string;
  productCode: string;
  clients: readonly ClientRecord[];
  productName: string;
  canManage: boolean;
  onSaved: () => Promise<void>;
  onToggleState: (clientId: string, next: "active" | "inactive") => void;
  busyClientId: string | null;
}

// ============================================================================
// Component
// ============================================================================

/**
 * Show optional connections and current evidence without granting product access.
 * @param props - Registered product and its clients.
 * @returns Connection summaries and a configuration delivery drawer.
 */
export function ProductConnections({
  productId,
  productCode,
  clients,
  productName,
  canManage,
  onSaved,
  onToggleState,
  busyClientId,
}: Props) {
  const t = useTranslations("productWorkspace");
  const locale = useLocale();
  const { toast } = useToast();
  const { runWithStepUp } = useStepUp();
  const [drafts, setDrafts] = useState<ClientDraft[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [issued, setIssued] = useState<string | null>(null);
  const [selected, setSelected] = useState<ClientRecord | null>(null);
  const [evidence, setEvidence] = useState<ClientLoginEvidence[] | null>(null);
  const [error, setError] = useState(false);
  const [issuer, setIssuer] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setEvidence(null);
    setIssuer(null);
    setError(false);
    void api
      .get<{
        clientLogins?: ClientLoginEvidence[];
        issuer?: string;
      }>(`/api/products/${productId}/integration-signals`)
      .then(
        (result) => {
          if (current) {
            setEvidence(result.clientLogins ?? []);
            setIssuer(result.issuer ?? null);
          }
        },
        () => {
          if (current) setError(true);
        },
      );
    return () => {
      current = false;
    };
  }, [productId, revision, clients]);

  const configs = selected
    ? buildOperationsConfig(productCode, productId, selected)
    : null;
  const protocol = selected
    ? JSON.stringify(
        {
          product_id: productId,
          issuer: issuer ?? "__VERIFY_ISSUER__",
          environment: selected.releaseChannel,
          realm: selected.realm ?? "customer",
          client_id: selected.clientId,
          ...(selected.tokenEndpointAuthMethod === "none"
            ? {}
            : { client_secret: "__SET_CLIENT_SECRET__" }),
          token_endpoint_auth_method: selected.tokenEndpointAuthMethod,
          redirect_uris: selected.redirectUris,
          post_logout_redirect_uris: selected.postLogoutRedirectUris,
          backchannel_logout_uri: selected.backChannelLogoutUri,
          scopes: selected.allowedScopes,
          pkce_required: selected.pkceRequired,
        },
        null,
        2,
      )
    : "";

  function copy(value: string) {
    void navigator.clipboard.writeText(value).then(
      () => toast({ tone: "success", title: t("operationsConfigCopied") }),
      () => toast({ tone: "danger", title: t("operationsConfigCopyFailed") }),
    );
  }

  async function saveConnection() {
    if (!drafts?.length || saving) return;
    setSaving(true);
    try {
      const result = await runWithStepUp(() =>
        api.put<{
          clients: ClientRecord[];
          issuedSecrets: { clientId: string; clientSecret: string }[];
        }>(`/api/products/${productId}/onboarding`, {
          clients: drafts.map(clientInputFrom),
        }),
      );
      const secret = result.issuedSecrets[0];
      const client = secret
        ? result.clients.find((item) => item.clientId === secret.clientId)
        : null;
      if (secret && client) {
        const dotenv = buildOperationsConfig(
          productCode,
          productId,
          client,
          secret.clientSecret,
        );
        setIssued(
          dotenv?.join("\n") ??
            JSON.stringify(
              {
                client_id: client.clientId,
                client_secret: secret.clientSecret,
                product_id: productId,
              },
              null,
              2,
            ),
        );
      } else {
        setDrafts(null);
      }
      await onSaved();
      setRevision((value) => value + 1);
      toast({ tone: "success", title: t("connectionSaved") });
    } catch (error) {
      if (!isStepUpCancelled(error))
        toast({
          tone: "danger",
          title: t("connectionSaveFailed"),
          description:
            error instanceof Error ? error.message : t("connectionSaveFailed"),
        });
    } finally {
      setSaving(false);
    }
  }

  function summary(client: ClientRecord) {
    const login = connectionLogin(client, evidence ?? []);
    const configured = client.redirectUris.length > 0;
    return (
      <div
        key={client.clientId}
        className="flex min-w-0 flex-col gap-sm rounded-md border border-border p-md"
      >
        <SectionHeader
          level={3}
          title={`${CHANNEL_LABEL[client.releaseChannel]} · ${t(client.realm === "workforce" ? "operationsSurface" : "customerSurface")}`}
        />
        <p className="break-all font-mono text-code">{client.clientId}</p>
        <div className="flex flex-wrap gap-sm">
          <StatusBadge tone={client.state === "active" ? "success" : "neutral"}>
            {t(
              client.state === "active"
                ? "connectionActive"
                : "connectionInactive",
            )}
          </StatusBadge>
          <StatusBadge tone={configured ? "success" : "warning"}>
            {t(configured ? "connectionConfigured" : "connectionIncomplete")}
          </StatusBadge>
        </div>
        <p className="text-body-small">
          {error
            ? t("connectionEvidenceError")
            : evidence === null
              ? t("connectionEvidenceLoading")
              : login
                ? t("connectionLoginObserved", {
                    at: formatDateTime(new Date(login), locale),
                  })
                : t("connectionLoginPending")}
        </p>
        <div className="mt-auto flex flex-wrap gap-sm pt-sm">
          {canManage ? (
            <Button
              type="button"
              onClick={() => setDrafts([draftFromClient(client)])}
            >
              {t("configureConnection")}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            onClick={() => setSelected(client)}
          >
            {t("connectionDelivery")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-md">
      <p className="text-body-small text-muted-foreground">
        {t("connectionsHint")}
      </p>
      <p className="text-body-small text-muted-foreground">
        {t("connectionAcceptanceHint")}
      </p>
      <Button
        type="button"
        variant="outline"
        className="self-start"
        onClick={() => setRevision((value) => value + 1)}
      >
        {t("refreshConnectionEvidence")}
      </Button>
      <div className="grid min-w-0 gap-md md:grid-cols-2">
        {RELEASE_CHANNELS.flatMap((channel) =>
          (["customer", "workforce"] as const).map((realm) => {
            const matching = clients.filter(
              (client) =>
                client.releaseChannel === channel &&
                (client.realm ?? "customer") === realm,
            );
            return matching.length ? (
              matching.map(summary)
            ) : (
              <div
                key={`${channel}:${realm}`}
                className="rounded-md border border-border p-md"
              >
                <SectionHeader
                  level={3}
                  title={`${CHANNEL_LABEL[channel]} · ${t(realm === "workforce" ? "operationsSurface" : "customerSurface")}`}
                />
                <p className="mt-sm text-body-small text-muted-foreground">
                  {t("connectionOptional")}
                </p>
                {canManage ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="mt-sm"
                    onClick={() =>
                      setDrafts([
                        newClientDraft(
                          channel,
                          productCode,
                          productName,
                          realm,
                        ),
                      ])
                    }
                  >
                    {t("addConnection")}
                  </Button>
                ) : null}
              </div>
            );
          }),
        )}
      </div>
      {clients
        .filter((client) => client.releaseChannel === "canary")
        .map(summary)}
      <Drawer
        open={drafts !== null}
        onClose={() => {
          if (!saving) {
            setDrafts(null);
            setIssued(null);
          }
        }}
        width="lg"
        className="max-w-full"
        title={t("configureConnection")}
        description={productCode}
        footer={
          drafts && !issued ? (
            <Button
              type="submit"
              form="product-connection-form"
              disabled={saving || drafts.length !== 1}
              className="w-full"
            >
              {t("saveConnection")}
            </Button>
          ) : undefined
        }
      >
        {issued ? (
          <div className="flex flex-col gap-md">
            <p>{t("connectionSecretOnce")}</p>
            <Textarea
              readOnly
              rows={6}
              value={issued}
              aria-label={t("connectionSecretOnce")}
              className="min-w-0 font-mono text-code"
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => copy(issued)}
            >
              {t("copyConnectionConfiguration")}
            </Button>
            <Button
              type="button"
              onClick={() => {
                setIssued(null);
                setDrafts(null);
              }}
            >
              {t("connectionSecretSaved")}
            </Button>
          </div>
        ) : drafts ? (
          <form
            id="product-connection-form"
            className="flex min-w-0 flex-col gap-md"
            onSubmit={(event) => {
              event.preventDefault();
              void saveConnection();
            }}
          >
            <LoginClientsSection
              drafts={drafts}
              onChange={setDrafts}
              errors={{}}
              canManage={canManage && !saving}
              productCode={productCode}
              productName={productName}
              edgeDomain=""
              allowAdd={false}
              onToggleState={onToggleState}
              {...(busyClientId ? { busyClientId } : {})}
            />
          </form>
        ) : null}
      </Drawer>
      <Drawer
        open={selected !== null}
        onClose={() => setSelected(null)}
        width="lg"
        className="max-w-full"
        title={t("connectionDelivery")}
        description={
          selected
            ? `${selected.clientId} · ${CHANNEL_LABEL[selected.releaseChannel]}`
            : ""
        }
      >
        {selected ? (
          <div className="flex flex-col gap-lg">
            <SectionHeader level={3} title={t("connectionInstructions")} />
            <DetailList>
              <DetailRow label={t("productCode")}>{productCode}</DetailRow>
              <DetailRow label="product_id">
                <span className="break-all">{productId}</span>
              </DetailRow>
              <DetailRow label={t("realm")}>
                {selected.realm ?? "customer"} · {selected.releaseChannel}
              </DetailRow>
            </DetailList>
            {configs ? (
              <>
                <SectionHeader level={3} title={t("operationsConfigTitle")} />
                <p className="text-body-small text-muted-foreground">
                  {t("operationsConfigHint")}
                </p>
                <Textarea
                  readOnly
                  rows={4}
                  aria-label={t("operationsConfigTitle")}
                  value={configs.join("\n")}
                  className="min-w-0 font-mono text-code"
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => copy(configs.join("\n"))}
                >
                  {t("copyOperationsConfig")}
                </Button>
              </>
            ) : (
              <p className="text-body-small text-muted-foreground">
                {t("customerConfigMappingHint")}
              </p>
            )}
            <details className="min-w-0 rounded-md border border-border p-md">
              <summary className="cursor-pointer text-body-small font-medium">
                {t("connectionInstructions")}
              </summary>
              <div className="mt-md flex min-w-0 flex-col gap-md">
                <p className="text-body-small text-muted-foreground">
                  {t("connectionProtocolHint")}
                </p>
                <Textarea
                  readOnly
                  rows={12}
                  aria-label={t("connectionInstructions")}
                  value={protocol}
                  className="min-w-0 font-mono text-code"
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => copy(protocol)}
                >
                  {t("copyConnectionInstructions")}
                </Button>
              </div>
            </details>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
