"use client";

/**
 * PersonalOverview.tsx - Account identity and verified platform participation.
 * @package @vxture/console
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-11
 */
import { useLocale, useTranslations } from "next-intl";
import {
  Card,
  CardContent,
  Icon,
  StatusBadge,
  UserAvatar,
  PhoneNumber,
  type IconName,
  buttonVariants,
} from "@vxture/design-system";
import { formatPhoneForDisplay } from "@vxture/core-utils/phone";
import type { ConsoleUser } from "@/entities/console";
import { accountCenterUrl } from "@/lib/account-center";
import { formatPrincipalNo, validatePrincipalNo } from "@/lib/principal-no";
import { PageSection } from "@/layout/shell";

// ===== Personal identity =====
/**
 * Display shared identity without duplicating account editing in the console.
 * @param props - Current authenticated account.
 * @returns Identity summary with an account-center entry.
 */
export function PersonalOverview({ user }: { user: ConsoleUser | null }) {
  const t = useTranslations("membershipsPage.personal");
  const locale = useLocale();
  const name = user?.displayName || user?.name || user?.username || "—";
  const userNo = user?.userNo;
  const publicNumber =
    userNo && !validatePrincipalNo(userNo, "user")
      ? formatPrincipalNo(userNo, "user")
      : null;
  return (
    <Card className="@container">
      <CardContent className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-lg gap-y-sm">
        <UserAvatar
          src={user?.picture ?? null}
          alt={name}
          className="row-span-2 size-media-md"
        />
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-md">
          <strong className="min-w-0 break-words text-heading-2 text-foreground">
            {name}
          </strong>
          <a
            href={accountCenterUrl(locale)}
            target="_blank"
            rel="noreferrer"
            className={buttonVariants({ variant: "outline", size: "md" })}
          >
            {t("manageAccount")}
            <Icon name="arrow-right" size="xs" aria-hidden />
          </a>
        </div>
        <div className="col-start-2 flex min-w-0 flex-col gap-xs text-body-small text-muted-foreground">
          {publicNumber ? (
            <span className="break-words tabular-nums">
              {t("userNo", { number: publicNumber })}
            </span>
          ) : null}
          <div className="flex min-w-0 flex-wrap items-center gap-x-md gap-y-xs">
            <span>{t("accountLabel")}</span>
            {user?.username ? (
              <span className="break-all">{user.username}</span>
            ) : null}
            {user?.phone ? (
              <PhoneNumber {...formatPhoneForDisplay(user.phone)} />
            ) : null}
            {user?.email ? (
              <span className="break-all">{user.email}</span>
            ) : null}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

// ===== Platform growth =====
const PLANNED_ITEMS: readonly {
  key: "level" | "points" | "rewards";
  icon: IconName;
}[] = [
  { key: "level", icon: "star" },
  { key: "points", icon: "coins" },
  { key: "rewards", icon: "gift" },
];

/**
 * Render only achievements supported by real membership data.
 * @param props - Whether memberships loaded and contain an active relationship.
 * @returns Compact growth overview with explicit planned states.
 */
export function PersonalGrowth({
  membershipState,
}: {
  membershipState: "loading" | "failed" | "member" | "empty";
}) {
  const t = useTranslations("membershipsPage.growth");
  return (
    <PageSection title={t("title")} description={t("description")} icon="medal">
      <div className="grid min-w-0 grid-cols-1 gap-md sm:grid-cols-2 xl:grid-cols-4">
        {PLANNED_ITEMS.map(({ key, icon }) => (
          <Card key={key} className="min-w-0">
            <CardContent className="flex flex-col gap-sm">
              <div className="flex items-center gap-sm">
                <Icon name={icon} size="sm" aria-hidden />
                <span className="flex-1 text-label">{t(`${key}.title`)}</span>
                <StatusBadge tone="neutral">{t("planned")}</StatusBadge>
              </div>
              <p className="text-body-small text-muted-foreground">
                {t(`${key}.description`)}
              </p>
            </CardContent>
          </Card>
        ))}
        <Card className="min-w-0">
          <CardContent className="flex flex-col gap-sm">
            <span className="text-label">{t("badges.title")}</span>
            {membershipState === "member" ? (
              <StatusBadge tone="brand" icon="medal">
                {t("badges.member")}
              </StatusBadge>
            ) : (
              <span className="text-body-small text-muted-foreground">
                {t(`badges.${membershipState}`)}
              </span>
            )}
            <p className="text-body-small text-muted-foreground">
              {t("badges.description")}
            </p>
          </CardContent>
        </Card>
      </div>
    </PageSection>
  );
}
