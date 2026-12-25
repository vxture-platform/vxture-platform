/**
 * Persists and delivers committed customer notification mirrors.
 * @package @vxture/service-notification
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-12-25
 */
import type { Pool, PoolClient } from "pg";
import {
  OPERATOR_MIRROR_PLANES,
  OPERATOR_MIRROR_REFERENCE_TYPE,
  type OperatorMirrorNotice,
} from "./operator-mirror";

// --- Inbox and append -------------------------------------------------------

/** Pair the first inbox insert with its mirror snapshot in one SQL statement. */
export function inboxWithOperatorMirrorSql(insertInbox: string): string {
  return `with inbox as (${insertInbox}),
    enqueued as (
      insert into support.operator_mirror_outbox
        (reference_id, severity, title, body, link, expires_at)
      select $9, $10, $11, $12, $13, $14 from inbox
      where not exists (
        select 1 from support.inbox_messages
         where tenant_id = $1 and template_code = $3
           and reference_type = $7 and reference_id = $8
      )
      on conflict do nothing
    )
    select id from inbox`;
}

// --- Delivery --------------------------------------------------------------

type NoticeSnapshot = Pick<
  OperatorMirrorNotice,
  "severity" | "title" | "body" | "link"
> & {
  reference_id: string;
  expires_at: Date | null;
  attempt_count: number;
};

export class OperatorMirrorOutboxRepository {
  constructor(private readonly pool: Pool) {}

  /** Keep the claim, Notice insert and acknowledgement in one database transaction. */
  async deliverNext(
    writeNotice: (
      notice: OperatorMirrorNotice,
      client: PoolClient,
    ) => Promise<unknown>,
  ): Promise<"empty" | "delivered" | "retry"> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const {
        rows: [snapshot],
      } = await client.query<NoticeSnapshot>(
        `select reference_id, severity, title, body, link, expires_at, attempt_count
           from support.operator_mirror_outbox
          where completed_at is null and available_at <= clock_timestamp()
          order by available_at, reference_id
          limit 1 for update skip locked`,
      );
      if (!snapshot) {
        await client.query("commit");
        return "empty";
      }

      await client.query("savepoint write_operator_notice");
      try {
        await writeNotice(
          {
            targetPlanes: OPERATOR_MIRROR_PLANES,
            referenceType: OPERATOR_MIRROR_REFERENCE_TYPE,
            referenceId: snapshot.reference_id,
            severity: snapshot.severity,
            title: snapshot.title,
            body: snapshot.body,
            link: snapshot.link,
            expiresAt: snapshot.expires_at,
          },
          client,
        );
      } catch {
        await client.query("rollback to savepoint write_operator_notice");
        const delaySeconds = 30 * 2 ** Math.min(snapshot.attempt_count, 5);
        await client.query(
          `update support.operator_mirror_outbox
              set available_at = clock_timestamp() + make_interval(secs => $2),
                  attempt_count = attempt_count + 1
            where reference_id = $1`,
          [snapshot.reference_id, delaySeconds],
        );
        await client.query("commit");
        return "retry";
      }

      await client.query(
        `update support.operator_mirror_outbox set completed_at = clock_timestamp()
          where reference_id = $1`,
        [snapshot.reference_id],
      );
      await client.query("commit");
      return "delivered";
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
