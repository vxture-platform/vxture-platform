import { ConflictException, Inject, Injectable } from "@nestjs/common";
import type { Pool } from "pg";
import { toE164 } from "@vxture/core-utils";
import { ACCOUNT_PG_POOL } from "../tokens";
import { ACCOUNT_DELETION_RETENTION_DAYS } from "../types/account.types";
import type {
  AvatarRecord,
  BackfillProfileInput,
  BindIdentityInput,
  AuthSessionRecord,
  CreateUserRecord,
  IdentityRecord,
  LastLoginRecord,
  LoginHistoryEntry,
  SetAvatarInput,
  SignInDeviceHistory,
  AdminStatusChange,
  UpdateProfileInput,
  UserCredentialRecord,
  UserReadRepository,
  CustomerSecurityMutation,
  CustomerDeletionTransactionResult,
  CustomerSecuritySnapshot,
  UserView,
} from "../types/account.types";

interface UserRow {
  id: string;
  account: string;
  email: string | null;
  email_verified_at: string | null;
  phone: string;
  phone_verified_at: string | null;
  name: string | null;
  status: string;
  avatar_hash: string | null;
  bio: string | null;
  gender: string | null;
  timezone: string | null;
  language: string | null;
  account_changed_at: string | null;
  account_login_disabled: boolean | null;
  email_login_disabled: boolean | null;
  user_no: string | null;
  created_at: string | null;
  has_password: boolean | null;
  deletion_requested_at?: string | null;
}

/**
 * 读路径放行的状态:active 之外还有 deleting(自助删除的 30 天保留期,050-account §7)。
 * 保留期内用户仍能登录——登录后由 console 提示「撤销删除并重新启用」;disabled /
 * pending 照旧隐身。三条读谓词共用这一句,别各写各的。
 */
const READABLE_STATUS_SQL = `u.status in ('active', 'deleting')`;

/**
 * UserView 的列清单与三张表的连接,一处定义。
 *
 * 抽出来是因为 2026-09-29 起有**两个**读谓词共用它:面向客户的 `getUserById`
 * (按 READABLE_STATUS_SQL 过滤) 与面向运营的 `findUserForAdmin`(不过滤状态)。
 * 各抄一份列清单的后果不是报错,而是某天只给一边加了新字段——而那一边正好不是
 * 你在看的那一边。这里拼进模板串的是**静态片段**,没有任何值走字符串拼接。
 */
const USER_VIEW_SELECT_SQL = `select u.id, u.account, u.email, u.email_verified_at::text as email_verified_at,
              u.phone, u.phone_verified_at::text as phone_verified_at,
              p.display_name as name, u.status, p.avatar_hash, p.bio, p.gender, p.timezone, p.language,
              u.account_changed_at::text as account_changed_at,
              u.account_login_disabled, u.email_login_disabled,
              u.user_no::text as user_no, u.created_at::text as created_at,
              (c.password_hash is not null) as has_password,
              u.deletion_requested_at::text as deletion_requested_at
         from account.users u
         left join account.user_profiles p on p.user_id = u.id
         left join credential.user_credentials c on c.user_id = u.id`;

interface UserCredentialRow {
  id: string;
  account: string;
  email: string | null;
  email_verified_at: string | null;
  phone_verified_at: string | null;
  phone: string;
  name: string | null;
  status: string;
  avatar_hash: string | null;
  account_login_disabled: boolean | null;
  email_login_disabled: boolean | null;
  password_hash: string | null;
}

/**
 * Raw-SQL repository for identity-core users over the new `identity` schema
 * (users / identities / user_credential). Mirrors the @vxture/service-iam
 * pg-repository convention (pg.Pool, no Prisma).
 */
@Injectable()
export class PgUserRepository implements UserReadRepository {
  constructor(@Inject(ACCOUNT_PG_POOL) private readonly pool: Pool) {}

  /** Include inactive accounts because their names remain reserved. */
  async isAccountAvailable(
    account: string,
    excludeUserId: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      "select 1 from account.users where lower(account) = lower($1) and id <> $2 limit 1",
      [account, excludeUserId],
    );
    return result.rows.length === 0;
  }

  async createUser(record: CreateUserRecord): Promise<UserView> {
    const id = crypto.randomUUID();
    const phone = toE164(record.phone) ?? record.phone.trim();
    const email = record.email ? record.email.toLowerCase().trim() : null;
    const emailVerified = Boolean(email) && record.emailVerified;
    let account = record.account?.trim() || "";

    const client = await this.pool.connect();
    try {
      await client.query("begin");
      // Allocate the stable public user number first so it seeds the default
      // username (`_{user_no}`) when the caller supplied none.
      // 取号走 account.alloc_user_no()(§11 v4「三号解耦」:10 位 = 类别位 1 +
      // 随机 8 + Luhn,查重重试在函数里;见 ddl/00_schemas.sql、95_triggers.sql)。
      // 三个主体号互不推导,租户号 / 空间号各有自己的分配器。
      const seq = await client.query<{ user_no: string }>(
        `select account.alloc_user_no() as user_no`,
      );
      const userNo = seq.rows[0]?.user_no;
      if (!userNo) throw new Error("failed to allocate user_no");
      if (!account) account = `_${userNo}`;
      // phone is a mandatory verified anchor → phone_verified_at is always set.
      // (Registration verifies the phone before creating the user.)
      // email_verified_at is set only when the email is asserted verified.
      await client.query(
        `insert into account.users
           (id, user_no, account, email, email_verified_at, phone, phone_verified_at,
            status, created_at, updated_at)
         values ($1, $2, $3, $4, case when $6 then now() else null end,
                 $5, now(), 'active', now(), now())`,
        [id, userNo, account, email, phone, emailVerified],
      );
      // Display/localization fields live on the 1:1 user_profile table (§4.1.2);
      // the core auth row (users) never carries them.
      await client.query(
        `insert into account.user_profiles (user_id, display_name, created_at, updated_at)
         values ($1, $2, now(), now())`,
        [id, record.name ?? null],
      );
      if (record.passwordHash) {
        await client.query(
          `insert into credential.user_credentials (user_id, password_hash, created_at, updated_at)
           values ($1, $2, now(), now())`,
          [id, record.passwordHash],
        );
      }
      // Growth baseline (loyalty.user_points): every user carries a zero-balance
      // row from birth (user-onboarding checklist item 4; fix 2026-07-06 — the
      // row was previously only seeded for the sample user, never at runtime).
      await client.query(
        `insert into loyalty.user_points (user_id, total_points, updated_at)
         values ($1, 0, now()) on conflict (user_id) do nothing`,
        [id],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      if (isUniqueViolation(error)) {
        throw new ConflictException("account, email or phone already in use");
      }
      throw error;
    } finally {
      client.release();
    }

    return {
      id,
      account,
      email,
      phone,
      name: record.name ?? null,
      status: "active",
      avatarHash: null,
    };
  }

  /** Idempotent growth-baseline heal (user-onboarding checklist item 10). */
  async ensureUserPoints(userId: string): Promise<void> {
    await this.pool.query(
      `insert into loyalty.user_points (user_id, total_points, updated_at)
       values ($1, 0, now()) on conflict (user_id) do nothing`,
      [userId],
    );
  }

  async getUserById(userId: string): Promise<UserView | null> {
    const result = await this.pool.query<UserRow>(
      `${USER_VIEW_SELECT_SQL}
        where u.id = $1 and u.deleted_at is null and ${READABLE_STATUS_SQL}
        limit 1`,
      [userId],
    );
    return mapUser(result.rows[0]);
  }

  /**
   * 运营视角的读：**不按状态过滤**（2026-09-29）。
   *
   * 为什么必须另有这一条：`getUserById` 的读谓词是 `status in ('active','deleting')`，
   * 于是「把账号置为 disabled 之后回读它」恒为 null。三条运营处置全被这一点噎住：
   *   · `adminSetAccountStatus(userId,'disabled')` 写成功之后回读拿到 null，
   *     `adminDisableAccount` 据此抛 404 —— 账号**已经**被禁用、会话却还没吊，
   *     而运营那边读到的是「账号不存在」。
   *   · `adminForceLogout` 先 `getUserById` 当存在性门，所以已锁定的账号根本强制不了下线。
   * 这不是通知这一批引入的，是这一批第一次需要它成立（没有它，
   * `security.account_locked` 那条通知的写入方永远走不到）。
   *
   * 仍然过滤 `deleted_at is null`：清扫过的账号对运营也不该再出现。realm 隔离不变——
   * 只读 `account.users`，运营 id 照旧落空回 null。
   */
  async findUserForAdmin(userId: string): Promise<UserView | null> {
    const result = await this.pool.query<UserRow>(
      `${USER_VIEW_SELECT_SQL}
        where u.id = $1 and u.deleted_at is null
        limit 1`,
      [userId],
    );
    return mapUser(result.rows[0]);
  }

  async findUserByIdentifier(
    identifier: string,
  ): Promise<UserCredentialRecord | null> {
    const raw = identifier.trim();
    // Phone may be presented in different formats; match canonical E.164 too.
    const e164 = toE164(raw);
    const result = await this.pool.query<UserCredentialRow>(
      `select u.id, u.account, u.email, u.email_verified_at::text as email_verified_at, u.phone_verified_at::text as phone_verified_at, u.phone, p.display_name as name, u.status, p.avatar_hash, u.account_login_disabled, u.email_login_disabled, c.password_hash
         from account.users u
         left join credential.user_credentials c on c.user_id = u.id
         left join account.user_profiles p on p.user_id = u.id
        where u.deleted_at is null and ${READABLE_STATUS_SQL}
          and (
            lower(u.account) = lower($1)
            or lower(coalesce(u.email, '')) = lower($1)
            or u.phone = $1
            or u.phone = $2
          )
        limit 1`,
      [raw, e164 ?? raw],
    );
    return mapCredential(result.rows[0]);
  }

  /**
   * 按**平台用户号**找人（owner 2026-09-09，按 ID 邀请用）。
   *
   * ── 为什么不塞进 findUserByIdentifier ──
   * 那一个是**登录凭据查询**（account / email / phone 三选一命中即认人）。把
   * `user_no` 加进去等于让用户号变成第四种登录标识——而它是**可视码、会被公开**
   * （邀请时要报给别人），公开的东西不能当登录标识用。
   *
   * 返回的字段刻意窄：只够确认「这个号对应哪个账号、是谁」，不带凭据、不带联系方式。
   * 邀请方输入一个号就能读到对方邮箱手机号，那是另一种泄露。
   */
  /**
   * 按用户号查人。**联系方式一并取出,但调用方必须遮蔽后再对外**——
   * 这是个用户枚举面(号是 10 位可视码,认识规则就能穷举),裸给邮箱手机号等于
   * 让任何一个能邀请成员的人把通讯录刷出来。遮蔽在 BFF 做(与成员目录同一套)。
   */
  async findUserByUserNo(userNo: string): Promise<{
    id: string;
    userNo: string;
    name: string | null;
    account: string | null;
    email: string | null;
    phone: string | null;
  } | null> {
    const raw = userNo.trim();
    if (!/^\d{1,20}$/.test(raw)) return null;
    const result = await this.pool.query<{
      id: string;
      user_no: string;
      name: string | null;
      account: string | null;
      email: string | null;
      phone: string | null;
    }>(
      `select u.id, u.user_no::text as user_no, p.display_name as name,
              u.account, u.email, u.phone
         from account.users u
         left join account.user_profiles p on p.user_id = u.id
        where u.deleted_at is null and ${READABLE_STATUS_SQL}
          and u.user_no::text = $1
        limit 1`,
      [raw],
    );
    const row = result.rows[0];
    return row
      ? {
          id: row.id,
          userNo: row.user_no,
          name: row.name,
          account: row.account,
          email: row.email,
          phone: row.phone,
        }
      : null;
  }

  async findCredentialById(
    userId: string,
  ): Promise<UserCredentialRecord | null> {
    const result = await this.pool.query<UserCredentialRow>(
      `select u.id, u.account, u.email, u.email_verified_at::text as email_verified_at, u.phone_verified_at::text as phone_verified_at, u.phone, p.display_name as name, u.status, p.avatar_hash, u.account_login_disabled, u.email_login_disabled, c.password_hash
         from account.users u
         left join credential.user_credentials c on c.user_id = u.id
         left join account.user_profiles p on p.user_id = u.id
        where u.id = $1 and u.deleted_at is null and ${READABLE_STATUS_SQL}
        limit 1`,
      [userId],
    );
    return mapCredential(result.rows[0]);
  }

  /** Apply a proof-bound mutation under an account row lock, including durable logout. */
  async applySelfSecurity(
    userId: string,
    mutation: CustomerSecurityMutation,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query<{
        phone: string;
        email: string | null;
        account: string;
        phone_verified: boolean;
        email_verified: boolean;
        account_login_disabled: boolean;
        email_login_disabled: boolean;
        password_hash: string | null;
        account_changed_at: Date | null;
        mfa_version: string | null;
      }>(
        `select u.phone, u.email, u.account, u.phone_verified_at is not null as phone_verified,
          u.email_verified_at is not null as email_verified, u.account_login_disabled, u.email_login_disabled,
          c.password_hash, u.account_changed_at,
          (select version::text from credential.user_mfas where user_id=u.id and totp_enabled=true) as mfa_version
        from account.users u left join credential.user_credentials c on c.user_id = u.id
        where u.id = $1 and u.status = 'active' and u.deleted_at is null and ($2::text is null or exists (select 1 from session.auth_sessions s where s.sid=$2 and s.user_id=u.id and s.realm='customer' and s.status='active' and s.expires_at>now())) for update of u`,
        [userId, mutation.snapshot.sessionId ?? null],
      );
      const row = result.rows[0];
      const expected = mutation.snapshot;
      if (
        !row ||
        (expected.mfaVersion !== undefined &&
          row.mfa_version !== expected.mfaVersion) ||
        row.phone !== expected.phone ||
        row.email !== expected.email ||
        row.account !== expected.account ||
        row.phone_verified !== expected.phoneVerified ||
        row.email_verified !== expected.emailVerified ||
        Boolean(row.account_login_disabled) !== expected.accountLoginDisabled ||
        Boolean(row.email_login_disabled) !==
          Boolean(expected.emailLoginDisabled) ||
        Boolean(row.password_hash) !== expected.hasPassword ||
        row.password_hash !== mutation.expectedPasswordHash
      ) {
        throw new ConflictException("security_proof_stale");
      }
      const { operation, target } = mutation;
      if (operation === "phone-change") {
        await client.query(
          "update account.users set phone=$2, phone_verified_at=now(), updated_at=now() where id=$1",
          [userId, toE164(target) ?? target],
        );
      } else if (operation === "email-change") {
        await client.query(
          "update account.users set email=$2, email_verified_at=now(), updated_at=now() where id=$1",
          [userId, target],
        );
      } else if (operation === "phone-verify" || operation === "email-verify") {
        const column =
          operation === "phone-verify"
            ? "phone_verified_at"
            : "email_verified_at";
        await client.query(
          `update account.users set ${column}=coalesce(${column},now()), updated_at=now() where id=$1`,
          [userId],
        );
      } else if (operation === "password") {
        if (!mutation.passwordHash)
          throw new ConflictException("password_required");
        const credential = await client.query(
          `insert into credential.user_credentials (user_id,password_hash,password_changed_at,created_at,updated_at)
          values ($1,$2,now(),now(),now()) on conflict (user_id) do update set password_hash=$2,password_changed_at=now(),updated_at=now()
          where credential.user_credentials.password_hash is not distinct from $3 returning user_id`,
          [userId, mutation.passwordHash, mutation.expectedPasswordHash],
        );
        if (credential.rowCount !== 1)
          throw new ConflictException("security_proof_stale");
      } else if (operation === "email-login") {
        if (!["true", "false"].includes(target) || !row.phone_verified)
          throw new ConflictException("verified_phone_required");
        if (target === "true" && !row.email_verified)
          throw new ConflictException("verified_email_required");
        await client.query(
          "update account.users set email_login_disabled=$2,updated_at=now() where id=$1",
          [userId, target === "false"],
        );
      } else if (operation === "username") {
        if (
          row.account_changed_at &&
          Date.now() - new Date(row.account_changed_at).getTime() <
            30 * 86400000
        )
          throw new ConflictException("username_change_cooldown");
        await client.query(
          "update account.users set account=$2, account_changed_at=now(), updated_at=now() where id=$1",
          [userId, target],
        );
      } else if (
        operation === "identity-unlink" ||
        operation === "account-login"
      ) {
        const identities = await client.query<{
          provider: string;
          provider_subject: string;
        }>(
          "select provider, provider_subject from identity.identities where user_id=$1 for update",
          [userId],
        );
        const remaining = identities.rows.filter(
          (item) => operation !== "identity-unlink" || item.provider !== target,
        );
        const passwordAvailable =
          Boolean(row.password_hash) &&
          (operation === "account-login"
            ? target === "true"
            : !row.account_login_disabled);
        if (
          !row.phone_verified &&
          !(row.email_verified && !row.email_login_disabled) &&
          !passwordAvailable &&
          !remaining.length
        )
          throw new ConflictException("cannot_remove_last_login_method");
        if (operation === "identity-unlink") {
          const subjects = identities.rows
            .filter((item) => item.provider === target)
            .map((item) => item.provider_subject)
            // Match the proof issuer's UTF-16 order independently of locale.
            .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
          if (
            JSON.stringify(subjects) !==
            JSON.stringify(expected.identitySubjects ?? [])
          )
            throw new ConflictException("security_proof_stale");
          if (!identities.rows.some((item) => item.provider === target))
            throw new ConflictException("identity_not_bound");
          await client.query(
            "delete from identity.identities where user_id=$1 and provider=$2",
            [userId, target],
          );
        } else {
          if (target === "true" && !row.password_hash)
            throw new ConflictException("password_required");
          await client.query(
            "update account.users set account_login_disabled=$2, updated_at=now() where id=$1",
            [userId, target === "false"],
          );
        }
      } else throw new ConflictException("invalid_security_operation");
      if (operation !== "username") {
        await client.query(
          "update session.auth_sessions set status='revoked',revoked_at=now() where user_id=$1 and realm='customer' and status='active'",
          [userId],
        );
        await client.query(
          "update session.refresh_tokens set status='revoked' where user_id=$1 and status='active'",
          [userId],
        );
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      if (isUniqueViolation(error))
        throw new ConflictException("security_target_in_use");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update a customer credential and revoke its login state in one transaction.
   * @param userId - Customer account owning the credential.
   * @param passwordHash - Argon2id password hash.
   * @param revokeSessions - False only for first-time password setup.
   * @returns When the credential and any required revocations are committed.
   * @throws {Error} When any write fails; all writes are rolled back.
   */
  async setPassword(
    userId: string,
    passwordHash: string,
    revokeSessions = true,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const updated = await client.query(
        `insert into credential.user_credentials (user_id, password_hash, password_changed_at, created_at, updated_at)
       values ($1, $2, now(), now(), now())
       on conflict (user_id) do update set
         password_hash = excluded.password_hash,
         password_changed_at = now(),
         updated_at = now()
       where $3::boolean or credential.user_credentials.password_hash is null
       returning user_id`,
        [userId, passwordHash, revokeSessions],
      );
      if (updated.rowCount !== 1)
        throw new ConflictException("password_already_set");
      if (revokeSessions) {
        await client.query(
          `update session.auth_sessions set status = 'revoked', revoked_at = now()
            where user_id = $1 and realm = 'customer' and status = 'active'`,
          [userId],
        );
        await client.query(
          `update session.refresh_tokens set status = 'revoked'
            where user_id = $1 and status = 'active'`,
          [userId],
        );
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async updateProfile(
    userId: string,
    input: UpdateProfileInput,
  ): Promise<UserView | null> {
    const email = input.email != null ? input.email.toLowerCase().trim() : null;
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      // email stays on the core auth table.
      await client.query(
        `update account.users
            set email_verified_at = case
                  when $2::text is not null and email is distinct from $2 then null
                  else email_verified_at end,
                email = coalesce($2, email), updated_at = now()
          where id = $1 and deleted_at is null`,
        [userId, email],
      );
      // display/localization fields live on user_profile (1:1); upsert so a caller
      // that never triggered profile creation still gets a row. coalesce keeps the
      // current value when the param is null (leave-unchanged sentinel).
      // gender 与 timezone 是三态:null = 不改;'' = 清成 NULL(未设定);其它 = 设值。
      // timezone 的 '' 必须真清掉——用量 day 档按它切桶,coalesce 会让「未设置」永远
      // 回不到默认 UTC(存过一次就再也清不掉;2026-10-04 审查实测)。
      await client.query(
        `insert into account.user_profiles
           (user_id, display_name, bio, gender, timezone, language, created_at, updated_at)
         values ($1, $2, $3, nullif($4, ''), nullif($5, ''), $6, now(), now())
         on conflict (user_id) do update set
           display_name = coalesce(excluded.display_name, account.user_profiles.display_name),
           bio          = coalesce(excluded.bio, account.user_profiles.bio),
           gender       = case when $4::text is null then account.user_profiles.gender else nullif($4::text, '') end,
           timezone     = case when $5::text is null then account.user_profiles.timezone else nullif($5::text, '') end,
           language     = coalesce(excluded.language, account.user_profiles.language),
           updated_at   = now()`,
        [
          userId,
          input.name ?? null,
          input.bio ?? null,
          input.gender ?? null,
          input.timezone ?? null,
          input.language ?? null,
        ],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      if (isUniqueViolation(error)) {
        throw new ConflictException("email already in use");
      }
      throw error;
    } finally {
      client.release();
    }
    return this.getUserById(userId);
  }

  async backfillProfile(
    userId: string,
    input: BackfillProfileInput,
  ): Promise<void> {
    const email = input.email ? input.email.toLowerCase().trim() : null;
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      // fill blanks only, never overwrite. email_verified_at is set only when we
      // are actually filling the email now AND it's asserted verified.
      await client.query(
        `update account.users
            set email = coalesce(email, $2),
                email_verified_at = case
                  when email is null and $2 is not null and $3 then now()
                  else email_verified_at end,
                updated_at = now()
          where id = $1 and deleted_at is null`,
        [userId, email, input.emailVerified ?? false],
      );
      // display_name fill-blank on user_profile (keep existing when present).
      await client.query(
        `insert into account.user_profiles (user_id, display_name, created_at, updated_at)
         values ($1, $2, now(), now())
         on conflict (user_id) do update set
           display_name = coalesce(account.user_profiles.display_name, excluded.display_name),
           updated_at = now()`,
        [userId, input.name ?? null],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      // A colliding email must not break login (§6): skip the backfill silently.
      if (isUniqueViolation(error)) return;
      throw error;
    } finally {
      client.release();
    }
  }

  async bindIdentity(input: BindIdentityInput): Promise<boolean> {
    const metadata = input.metadata ? JSON.stringify(input.metadata) : null;
    try {
      const result = await this.pool.query(
        `insert into identity.identities
           (user_id, provider, provider_subject, metadata, created_at, updated_at)
         values ($1, $2, $3, $4, now(), now())
         on conflict (provider, provider_subject) do nothing`,
        [
          input.userId,
          input.provider.trim(),
          input.providerSubject.trim(),
          metadata,
        ],
      );
      /* 0 行 = 这个 (provider, subject) 早就绑过了，本趟什么都没改（社交登录每次都会
         走到这里）。调用方据此不发通知——「你绑定了新的第三方账号」一天发五遍是错的。 */
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException("identity already bound");
      }
      throw error;
    }
  }

  async removeIdentity(userId: string, provider: string): Promise<boolean> {
    const result = await this.pool.query(
      `delete from identity.identities
        where user_id = $1 and provider = $2`,
      [userId, provider.trim()],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async findUserByProviderSubject(
    provider: string,
    providerSubject: string,
  ): Promise<UserView | null> {
    const result = await this.pool.query<{ user_id: string }>(
      `select user_id from identity.identities
        where provider = $1 and provider_subject = $2
        limit 1`,
      [provider.trim(), providerSubject.trim()],
    );
    const userId = result.rows[0]?.user_id;
    return userId ? this.getUserById(userId) : null;
  }

  async getAvatar(userId: string): Promise<AvatarRecord | null> {
    const result = await this.pool.query<{
      data: Buffer;
      content_type: string;
      hash: string;
    }>(
      `select data, content_type, hash from account.user_avatars
        where user_id = $1 limit 1`,
      [userId],
    );
    const row = result.rows[0];
    return row
      ? { data: row.data, contentType: row.content_type, hash: row.hash }
      : null;
  }

  async setAvatar(userId: string, input: SetAvatarInput): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        `insert into account.user_avatars (user_id, data, content_type, hash, source, updated_at)
         values ($1, $2, $3, $4, $5, now())
         on conflict (user_id) do update set
           data = excluded.data,
           content_type = excluded.content_type,
           hash = excluded.hash,
           source = excluded.source,
           updated_at = now()`,
        [userId, input.data, input.contentType, input.hash, input.source],
      );
      await client.query(
        `insert into account.user_profiles (user_id, avatar_hash, created_at, updated_at)
         values ($1, $2, now(), now())
         on conflict (user_id) do update set
           avatar_hash = excluded.avatar_hash, updated_at = now()`,
        [userId, input.hash],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async isProfileCompleted(userId: string): Promise<boolean> {
    const res = await this.pool.query<{ done: boolean }>(
      `select profile_completed_at is not null as done
         from account.users
        where id = $1 and deleted_at is null`,
      [userId],
    );
    // 查不到这个人（已删 / 不存在）按「已完成」处理：这条判据只用来决定要不要把人
    // 引去补齐页，对一个不存在的用户把他引去补齐没有意义，登录本身会在别处失败。
    return res.rows[0]?.done ?? true;
  }

  async markProfileCompleted(userId: string): Promise<void> {
    // coalesce 而不是直接赋值：补齐只发生一次，重复提交不该改写首次完成时刻。
    await this.pool.query(
      `update account.users
          set profile_completed_at = coalesce(profile_completed_at, now()),
              updated_at = now()
        where id = $1 and deleted_at is null`,
      [userId],
    );
  }

  async changeAccount(
    userId: string,
    newAccount: string,
  ): Promise<UserView | null> {
    const account = newAccount.trim();
    try {
      await this.pool.query(
        `update account.users
            set account = $2, account_changed_at = now(), updated_at = now()
          where id = $1 and deleted_at is null and status = 'active'`,
        [userId, account],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException("username already in use");
      }
      throw error;
    }
    return this.getUserById(userId);
  }

  async changePhone(
    userId: string,
    newPhone: string,
  ): Promise<UserView | null> {
    const phone = toE164(newPhone) ?? newPhone.trim();
    try {
      await this.pool.query(
        `update account.users
            set phone = $2, phone_verified_at = now(), updated_at = now()
          where id = $1 and deleted_at is null and status = 'active'`,
        [userId, phone],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException("phone already in use");
      }
      throw error;
    }
    return this.getUserById(userId);
  }

  async changeEmail(
    userId: string,
    newEmail: string,
  ): Promise<UserView | null> {
    const email = newEmail.toLowerCase().trim();
    try {
      await this.pool.query(
        `update account.users
            set email = $2, email_verified_at = now(), updated_at = now()
          where id = $1 and deleted_at is null and status = 'active'`,
        [userId, email],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException("email already in use");
      }
      throw error;
    }
    return this.getUserById(userId);
  }

  async markEmailVerified(
    userId: string,
    expectedEmail: string,
  ): Promise<UserView | null> {
    const result = await this.pool.query(
      `update account.users
          set email_verified_at = coalesce(email_verified_at, now()), updated_at = now()
        where id = $1 and email = $2 and deleted_at is null and status in ('active', 'deleting')`,
      [userId, expectedEmail.trim().toLowerCase()],
    );
    if (!result.rowCount) return null;
    const user = await this.getUserById(userId);
    return user?.email === expectedEmail.trim().toLowerCase() ? user : null;
  }

  async markPhoneVerified(userId: string): Promise<UserView | null> {
    await this.pool.query(
      `update account.users
          set phone_verified_at = now(), updated_at = now()
        where id = $1 and deleted_at is null and status = 'active'`,
      [userId],
    );
    return this.getUserById(userId);
  }

  async setAccountLoginDisabled(
    userId: string,
    disabled: boolean,
  ): Promise<UserView | null> {
    await this.pool.query(
      `update account.users
          set account_login_disabled = $2, updated_at = now()
        where id = $1 and deleted_at is null and status = 'active'`,
      [userId, disabled],
    );
    return this.getUserById(userId);
  }

  async deleteAvatar(userId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        `delete from account.user_avatars where user_id = $1`,
        [userId],
      );
      await client.query(
        `update account.user_profiles set avatar_hash = null, updated_at = now()
          where user_id = $1`,
        [userId],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async listIdentitiesByUser(userId: string): Promise<IdentityRecord[]> {
    const result = await this.pool.query<{
      provider: string;
      provider_subject: string;
      created_at: string;
    }>(
      `select provider, provider_subject, created_at::text as created_at
         from identity.identities
        where user_id = $1
        order by created_at asc`,
      [userId],
    );
    return result.rows.map((r) => ({
      provider: r.provider,
      providerSubject: r.provider_subject,
      connectedAt: r.created_at,
    }));
  }

  async getLastLogin(userId: string): Promise<LastLoginRecord | null> {
    const result = await this.pool.query<{
      created_at: string;
      ip_address: string;
      user_agent: string | null;
      country_code: string | null;
    }>(
      `select created_at::text as created_at, ip_address, user_agent, country_code
         from session.login_attempts
        where user_id = $1 and result = 'success'
        order by created_at desc
        limit 1`,
      [userId],
    );
    const row = result.rows[0];
    return row
      ? {
          loginAt: row.created_at,
          ipAddress: row.ip_address,
          userAgent: row.user_agent,
          countryCode: row.country_code,
        }
      : null;
  }

  async listLoginHistory(
    userId: string,
    limit: number,
  ): Promise<LoginHistoryEntry[]> {
    const cap = Math.min(Math.max(limit, 1), 100);
    const result = await this.pool.query<{
      created_at: string;
      ip_address: string;
      user_agent: string | null;
      country_code: string | null;
      auth_method: string;
      result: string;
    }>(
      `select created_at::text as created_at, ip_address, user_agent,
              country_code, auth_method, result
         from session.login_attempts
        where user_id = $1
          and created_at > now() - interval '30 days'
        order by created_at desc
        limit $2`,
      [userId, cap],
    );
    return result.rows.map((r) => ({
      loginAt: r.created_at,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      countryCode: r.country_code,
      authMethod: r.auth_method,
      result: r.result,
    }));
  }

  /**
   * 回看窗口内**成功**登录过的设备史（未见过的设备提醒）。
   *
   * 两件事一趟问完：按 user_agent 分组 + 每组行数 —— 组数就是「见过哪些设备」，行数之和
   * 就是「之前成功登录过几次」。分两趟查会让「第一次登录」这个判据与设备集合各看一个
   * 时点，中间又来一次登录就两头对不上。
   *
   * 天数走 `make_interval(days => $2::int)` 而不是拼 `$2 || ' days'`：值一律绑定，
   * 别让一个数字走字符串拼接这条路（lint:anchor-writes 的那条纪律对所有 SQL 成立，
   * 不只对写路径）。
   */
  async listRecentSignInDevices(
    userId: string,
    withinDays: number,
  ): Promise<SignInDeviceHistory> {
    const days = Math.min(Math.max(Math.trunc(withinDays), 1), 3650);
    const result = await this.pool.query<{
      user_agent: string | null;
      hits: number;
    }>(
      `select user_agent, count(*)::int as hits
         from session.login_attempts
        where user_id = $1
          and result = 'success'
          and created_at > now() - make_interval(days => $2::int)
        group by user_agent`,
      [userId, days],
    );
    let priorSuccesses = 0;
    const userAgents: (string | null)[] = [];
    for (const row of result.rows) {
      priorSuccesses += row.hits;
      userAgents.push(row.user_agent);
    }
    return { priorSuccesses, userAgents };
  }

  /**
   * 个人租户 id。`type = 'personal'` 上有部分唯一索引（一个账号至多一个），所以
   * `limit 1` 只是防御性的，不是在挑一行。过滤 `deleted_at is null`：软删掉的个人租户
   * 不能再当收件箱的归属，否则一条外键还在、界面却查不到那个租户。
   */
  async findPersonalTenantId(userId: string): Promise<string | null> {
    const result = await this.pool.query<{ id: string }>(
      `select id
         from tenancy.tenants
        where owner_user_id = $1 and type = 'personal' and deleted_at is null
        limit 1`,
      [userId],
    );
    return result.rows[0]?.id ?? null;
  }

  async listSessions(userId: string): Promise<AuthSessionRecord[]> {
    const result = await this.pool.query<{
      sid: string;
      auth_method: string;
      ip_address: string | null;
      user_agent: string | null;
      last_active_at: string;
      created_at: string;
      expires_at: string;
    }>(
      `select sid, auth_method, ip_address, user_agent,
              last_active_at::text as last_active_at,
              created_at::text as created_at,
              expires_at::text as expires_at
         from session.auth_sessions
        where user_id = $1 and realm = 'customer'
          and status = 'active' and expires_at > now()
        order by last_active_at desc`,
      [userId],
    );
    return result.rows.map((r) => ({
      sid: r.sid,
      authMethod: r.auth_method,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      lastActiveAt: r.last_active_at,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    }));
  }

  async revokeSession(userId: string, sid: string): Promise<boolean> {
    const result = await this.pool.query(
      `update session.auth_sessions
          set status = 'revoked', revoked_at = now()
        where sid = $1 and user_id = $2 and status = 'active'`,
      [sid, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async adminSetAccountStatus(
    userId: string,
    status: "active" | "disabled",
  ): Promise<AdminStatusChange | null> {
    /* `status <> $2` 把「这一趟改了什么吗」变成 rowCount 能回答的问题:重复锁定
       (运营双击、admin 重放) 于是 changed=false,调用方据此不发第二条通知——
       而通知的去重键带时刻,不靠它挡不住重复。端点仍然幂等:回读照样给视图。 */
    const result = await this.pool.query(
      `update account.users
          set status = $2, updated_at = now()
        where id = $1 and deleted_at is null and status <> $2`,
      [userId, status],
    );
    /* 回读走 findUserForAdmin 而不是 getUserById:置为 disabled 之后后者恒为 null
       (读谓词只放行 active / deleting),于是整条处置在写成功之后抛 404。 */
    const user = await this.findUserForAdmin(userId);
    return user ? { user, changed: (result.rowCount ?? 0) > 0 } : null;
  }

  async revokeAllSessions(userId: string): Promise<number> {
    const result = await this.pool.query(
      `update session.auth_sessions
          set status = 'revoked', revoked_at = now()
        where user_id = $1 and realm = 'customer' and status = 'active'`,
      [userId],
    );
    return result.rowCount ?? 0;
  }

  async revokeAllRefreshTokens(userId: string): Promise<number> {
    const result = await this.pool.query(
      `update session.refresh_tokens
          set status = 'revoked'
        where user_id = $1 and status = 'active'`,
      [userId],
    );
    return result.rowCount ?? 0;
  }

  async removeAllIdentities(userId: string): Promise<number> {
    const result = await this.pool.query(
      `delete from identity.identities where user_id = $1`,
      [userId],
    );
    return result.rowCount ?? 0;
  }

  // ============================================================================
  // Customer lifecycle: all identity cleanup commits with the state transition
  // ============================================================================

  /**
   * Commit retention and identity cleanup under the account row lock.
   * @param userId - Customer account identifier.
   * @returns Committed cleanup counts, or null when ineligible.
   * @throws {Error} When any database operation fails; all writes roll back.
   */
  async requestDeletion(
    userId: string,
    snapshot?: CustomerSecuritySnapshot,
  ): Promise<CustomerDeletionTransactionResult | null> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const marked = await client.query<{ deletion_requested_at: string }>(
        `update account.users
            set status = 'deleting', deletion_requested_at = clock_timestamp(), updated_at = now()
          where id = $1 and deleted_at is null and status = 'active'
            and ($2::jsonb is null or jsonb_build_object(
              'phone', phone, 'email', email, 'account', account,
              'phoneVerified', phone_verified_at is not null,
              'emailVerified', email_verified_at is not null,
              'accountLoginDisabled', account_login_disabled,
              'hasPassword', exists(select 1 from credential.user_credentials c where c.user_id=account.users.id)
            ) = $2::jsonb)
          returning deletion_requested_at::text`,
        [userId, snapshot ? JSON.stringify(snapshot) : null],
      );
      const row = marked.rows[0];
      if (!row) {
        await client.query("rollback");
        return null;
      }
      const sessions = await client.query(
        `update session.auth_sessions set status = 'revoked', revoked_at = now()
          where user_id = $1 and realm = 'customer' and status = 'active' returning sid`,
        [userId],
      );
      await client.query(
        `update session.refresh_tokens set status = 'revoked'
          where user_id = $1 and status = 'active'`,
        [userId],
      );
      const identities = await client.query(
        `delete from identity.identities where user_id = $1`,
        [userId],
      );
      await client.query(
        `insert into account.lifecycle_operations (user_id, deletion_requested_at, payload)
         values ($1, $2::timestamptz, $3::jsonb)`,
        [
          userId,
          row.deletion_requested_at,
          JSON.stringify({
            sessions: sessions.rows.map((s: { sid: string }) => ({
              sid: s.sid,
              clients: null,
            })),
          }),
        ],
      );
      await client.query("commit");
      return {
        deletionRequestedAt: row.deletion_requested_at,
        revokedSessions: sessions.rowCount ?? 0,
        unboundIdentities: identities.rowCount ?? 0,
      };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async cancelDeletion(
    userId: string,
    expectedRequestedAt?: string,
  ): Promise<UserView | null> {
    const result = await this.pool.query(
      `with restored as (
         update account.users
            set status = 'active', deletion_requested_at = null, updated_at = now()
          where id = $1 and deleted_at is null and status = 'deleting'
            and deletion_requested_at is not null
            and deletion_requested_at + $2 * interval '24 hours' > clock_timestamp()
            and ($3::timestamptz is null or deletion_requested_at=$3::timestamptz)
          returning id
       ), cancelled as (
         update account.lifecycle_operations set status='cancelled', updated_at=now()
          where user_id in (select id from restored) and status in ('pending','completed','purge_ready')
          returning id
       ) select id from restored`,
      [userId, ACCOUNT_DELETION_RETENTION_DAYS, expectedRequestedAt ?? null],
    );
    if ((result.rowCount ?? 0) === 0) return null;
    return this.getUserById(userId);
  }

  async listDeletionDue(
    retentionDays: number,
    limit: number,
  ): Promise<string[]> {
    const result = await this.pool.query<{ id: string }>(
      `select id
         from account.users
        where status = 'deleting' and deleted_at is null
          and deletion_requested_at is not null
          and deletion_requested_at + $1 * interval '24 hours' <= clock_timestamp()
        order by deletion_requested_at asc
        limit $2`,
      [retentionDays, Math.min(Math.max(limit, 1), 500)],
    );
    return result.rows.map((r) => r.id);
  }

  /**
   * 清扫 = 脱敏 + 软删,不物理删主体行:user_no 永不回收(050-account §1),订单 /
   * 账单 / 审计里的裸 user_id 还要能解引用到"一个已删除的用户"。三个唯一标识改成
   * 不可能再被人占用的形状(account 走 deleted_<user_no>,phone 走 deleted:<id 前缀>,
   * email 置空),展示资料清空,凭据 / 三方绑定 / 头像整行删掉。
   */
  async purgeUser(userId: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const marked = await client.query(
        `update account.users
            set account = 'deleted_' || user_no::text,
                email = null,
                phone = 'deleted:' || left(id::text, 24),
                account_login_disabled = true,
                deleted_at = now(),
                updated_at = now()
          where id = $1 and status = 'deleting' and deleted_at is null
            and deletion_requested_at is not null
            and deletion_requested_at + $2 * interval '24 hours' <= clock_timestamp()
            and exists (select 1 from account.lifecycle_operations l
              where l.user_id=account.users.id
                and l.deletion_requested_at=account.users.deletion_requested_at
                and l.status='purge_ready' and l.updated_at>clock_timestamp()-interval '60 seconds')
          returning id`,
        [userId, ACCOUNT_DELETION_RETENTION_DAYS],
      );
      if ((marked.rowCount ?? 0) === 0) {
        await client.query("rollback");
        return false;
      }
      await client.query(
        `update account.user_profiles
            set display_name = null, avatar_url = null, avatar_hash = null,
                gender = null, birthday = null, bio = null, updated_at = now()
          where user_id = $1`,
        [userId],
      );
      await client.query(
        `delete from account.user_avatars where user_id = $1`,
        [userId],
      );
      await client.query(
        `delete from credential.user_credentials where user_id = $1`,
        [userId],
      );
      await client.query(`delete from identity.identities where user_id = $1`, [
        userId,
      ]);
      await client.query(
        `update session.auth_sessions
            set status = 'revoked', revoked_at = now()
          where user_id = $1 and realm = 'customer' and status = 'active'`,
        [userId],
      );
      await client.query(
        `update session.refresh_tokens set status = 'revoked'
          where user_id = $1 and status = 'active'`,
        [userId],
      );
      await client.query("commit");
      return true;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapUser(row?: UserRow): UserView | null {
  if (!row) return null;
  const view: UserView = {
    id: row.id,
    account: row.account,
    email: row.email,
    emailVerified: row.email_verified_at != null,
    phone: row.phone,
    phoneVerified: row.phone_verified_at != null,
    accountLoginDisabled: row.account_login_disabled ?? false,
    emailLoginDisabled: row.email_login_disabled ?? false,
    name: row.name,
    status: row.status,
    avatarHash: row.avatar_hash,
    bio: row.bio,
    gender:
      row.gender === "male" || row.gender === "female" ? row.gender : null,
    timezone: row.timezone,
    language: row.language,
    accountChangedAt: row.account_changed_at,
  };
  if (row.user_no != null) view.userNo = row.user_no;
  if (row.created_at != null) view.createdAt = row.created_at;
  view.hasPassword = row.has_password ?? false;
  view.deletionRequestedAt = row.deletion_requested_at ?? null;
  return view;
}

function mapCredential(row?: UserCredentialRow): UserCredentialRecord | null {
  if (!row) return null;
  return {
    id: row.id,
    account: row.account,
    email: row.email,
    emailVerified: row.email_verified_at != null,
    phone: row.phone,
    phoneVerified: row.phone_verified_at != null,
    name: row.name,
    status: row.status,
    avatarHash: row.avatar_hash,
    accountLoginDisabled: row.account_login_disabled ?? false,
    emailLoginDisabled: row.email_login_disabled ?? false,
    passwordHash: row.password_hash,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: string }).code === "23505"
  );
}
