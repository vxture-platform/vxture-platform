#!/usr/bin/env node
/**
 * Check the prebuilt partition horizon on both installation paths.
 * @package vxture-platform
 * @layer Infrastructure
 * @category guardrail
 * @author AI-Generated
 * @date 2026-12-31
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const DDL = join(ROOT, "deploy/database/ddl/96_partitions.sql");
const MIG_DIR = join(ROOT, "deploy/database/migrations");
const WARN_DAYS = 90;
const PARENTS = [
  "metering.usage_events",
  "metering.usage_event_pools",
  "metering.token_usage_events",
  "support.audit_logs",
];

function declaredParents(sql) {
  const parts =
    sql.match(/\bparts\s+text\[\]\s*:=\s*array\[([^\]]+)\]/i)?.[1] ?? "";
  return new Set(
    [...parts.matchAll(/'([a-z_]+\.[a-z_]+)'/gi)].map((match) => match[1]),
  );
}

function migratedParents(sql) {
  const parents = declaredParents(sql);
  for (const match of sql.matchAll(
    /partition\s+of\s+([a-z_]+\.[a-z_]+)\s+for\s+values/gi,
  )) {
    parents.add(match[1]);
  }
  return parents;
}

/** 剥掉 `--` 行注释（SQL 只有这一种会出现在本文件与迁移里；这两份都不用块注释）。 */
export function stripSqlComments(sql) {
  return sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

const COVER_RE = /cover_until\s+date\s*:=\s*date\s*'(\d{4}-\d{2}-\d{2})'/i;
const LOOP_RE = /WHILE\s+mn\s*<\s*cover_until\s+LOOP/i;
const FIXED_COUNT_RE = /FOR\s+i\s+IN\s+0\s*\.\./i;

/** 从活代码里取 cover_until；读不到回 null。 */
export function coverUntilIn(sql) {
  const m = stripSqlComments(sql).match(COVER_RE);
  return m ? m[1] : null;
}

/**
 * 核心判据，纯函数：输入 DDL 文本、迁移 {name→文本}、今天；输出 failures 与摘要。
 * 拆成纯函数是为了 --self-test 能用合成文本喂反例，而不是靠临时改真文件再还原。
 */
export function evaluate({ ddlSrc, migrations, today }) {
  const failures = [];
  const live = stripSqlComments(ddlSrc);
  const declared = coverUntilIn(ddlSrc);

  // ── ① DDL：字面量 + 真的读它的循环 ───────────────────────────────────────
  if (!declared) {
    failures.push(
      `① 在 deploy/database/ddl/96_partitions.sql 的**活代码**里找不到 cover_until 的日期字面量 —— ` +
        `这道门因此量不到任何东西。要么是那一行被改了写法（同步改本守卫的正则），` +
        `要么被注释掉 / DO 块被挪走了，要么窗口机制被换掉了（那就重写这道门，别删了它）`,
    );
  } else {
    if (!LOOP_RE.test(live)) {
      failures.push(
        `① DDL 里有 cover_until = ${declared}，但活代码里**没有** \`WHILE mn < cover_until LOOP\` ` +
          `这一行 —— 那个日期没人读，窗口实际由别的东西决定。要么循环被改了形状（同步改本守卫），` +
          `要么它被注释掉了`,
      );
    }
    if (FIXED_COUNT_RE.test(live)) {
      failures.push(
        `① DDL 活代码里出现了 \`FOR i IN 0..\` 的定数写法 —— 那是 2026-10-03 之前「起点 + 个数」的形状，` +
          `个数与 cover_until 分两处写，漏改一处窗口就静默变短。只能用 while 铺到 cover_until`,
      );
    }
  }

  // Later migrations can supersede the initial month range for each parent.
  const parents = declaredParents(live);
  const migrationsByParent = new Map();
  for (const [name, source] of Object.entries(migrations).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!name.endsWith(".sql")) continue;
    const sql = stripSqlComments(source);
    const until = coverUntilIn(sql);
    if (!until || !LOOP_RE.test(sql) || FIXED_COUNT_RE.test(sql)) continue;
    for (const parent of migratedParents(sql)) {
      migrationsByParent.set(parent, { name, until });
    }
  }

  for (const parent of PARENTS) {
    if (!parents.has(parent)) {
      failures.push(`① 新库分区声明缺少 ${parent}。`);
    }
    if (declared) {
      const upgrade = migrationsByParent.get(parent);
      if (upgrade?.until !== declared) {
        failures.push(
          `② ${parent} 的升级窗口为 ${upgrade?.until ?? "未登记"}，新库窗口为 ${declared}。请用增量迁移对齐。`,
        );
      }
    }
  }

  // ── ③ 还剩多少天 ─────────────────────────────────────────────────────────────
  let days = null;
  if (declared) {
    const until = new Date(`${declared}T00:00:00Z`);
    const t0 = new Date(today.toISOString().slice(0, 10) + "T00:00:00Z");
    days = Math.round((until - t0) / 86_400_000);
    if (days < WARN_DAYS) {
      failures.push(
        `③ 分区窗口只剩 ${days} 天（< ${WARN_DAYS}），到 ${declared} 之后写入会静默落进 *_default 分区：\n` +
          `     写入进入 DEFAULT 分区。现有告警可发现积压，新增重叠月份前须先处理其中的记录。\n` +
          `     处置（两步，缺一步只有新库受益）：\n` +
          `       1. 把 deploy/database/ddl/96_partitions.sql 的 cover_until 往后推（惯例：再推一年）\n` +
          `       2. 另写一份 migrations/<日期>-extend-partition-window.sql 声明同一个日期，给存量库补子表\n` +
          `     注意本门读不到生产库实际铺到哪个月 —— 跑完迁移看它审计段打出的每张表上界`,
      );
    }
  }
  return { failures, declared, migrationsByParent, days };
}

// ── --self-test：合成文本把每条反例喂进去，必须各自红；正例必须绿 ───────────────
function selfTest() {
  const ddl = `DO $$ DECLARE
  parts text[] := ARRAY[${PARENTS.map((parent) => `'${parent}'`).join(", ")}];
  cover_until date := date '2028-02-01';
BEGIN
  WHILE mn < cover_until LOOP
    mn := mn + interval '1 month';
  END LOOP;
END $$;`;
  const token = "metering.token_usage_events";
  const upgrade = ddl.replace(`, '${token}'`, "");
  const tokenUpgrade = ddl
    .replace(
      /parts[^\n]+/,
      "child text; -- PARTITION OF metering.usage_events FOR VALUES",
    )
    .replace(
      "mn := mn",
      "EXECUTE 'CREATE TABLE metering.%I PARTITION OF metering.token_usage_events FOR VALUES FROM (%L) TO (%L)';\n    mn := mn",
    );
  const migrations = {
    "2026-10-03-extend.sql": upgrade,
    "2026-10-04-token.sql": tokenUpgrade,
  };
  const today = new Date("2026-10-04T00:00:00Z");
  const cases = [
    { name: "当前四表分别有有效升级来源", ddl, migrations, expectRed: null },
    {
      name: "DDL 整段被注释",
      ddl: ddl
        .split("\n")
        .map((line) => "-- " + line)
        .join("\n"),
      migrations,
      expectRed: "①",
    },
    {
      name: "DDL 改为固定月数",
      ddl: ddl.replace("WHILE mn < cover_until LOOP", "FOR i IN 0..6 LOOP"),
      migrations,
      expectRed: "①",
    },
    {
      name: "DDL 的循环被注释",
      ddl: ddl.replace(
        "WHILE mn < cover_until LOOP",
        "-- WHILE mn < cover_until LOOP",
      ),
      migrations,
      expectRed: "①",
    },
    { name: "任何表都没有有效升级定义", ddl, migrations: {}, expectRed: "②" },
    {
      name: "Token 升级日期仍停在旧窗口",
      ddl,
      migrations: {
        ...migrations,
        "2026-10-04-token.sql": tokenUpgrade.replace(
          "2028-02-01",
          "2027-02-01",
        ),
      },
      expectRed: "②",
    },
    { name: "新库漏掉 Token 表", ddl: upgrade, migrations, expectRed: "①" },
    {
      name: "Token 升级循环被注释",
      ddl,
      migrations: {
        ...migrations,
        "2026-10-04-token.sql": tokenUpgrade.replace(
          "WHILE mn < cover_until LOOP",
          "-- WHILE mn < cover_until LOOP",
        ),
      },
      expectRed: "②",
    },
    {
      name: "后续迁移覆盖为更短的 Token 窗口",
      ddl,
      migrations: {
        ...migrations,
        "2027-01-01-token.sql": tokenUpgrade.replace(
          "2028-02-01",
          "2027-02-01",
        ),
      },
      expectRed: "②",
    },
    {
      name: "两种安装路径均接近截止日期",
      ddl: ddl.replace("2028-02-01", "2026-11-01"),
      migrations: Object.fromEntries(
        Object.entries(migrations).map(([name, sql]) => [
          name,
          sql.replace("2028-02-01", "2026-11-01"),
        ]),
      ),
      expectRed: "③",
    },
  ];
  let bad = 0;
  for (const c of cases) {
    const r = evaluate({ ddlSrc: c.ddl, migrations: c.migrations, today });
    const red = r.failures.map((f) => f.trim()[0]);
    const ok =
      c.expectRed === null ? red.length === 0 : red.includes(c.expectRed);
    console.log(
      `  ${ok ? "✓" : "✗"} ${c.name}${ok ? "" : `  —— 实际：${red.join("") || "绿"}`}`,
    );
    if (!ok) bad += 1;
  }
  if (bad) {
    console.log(
      `\n✗ 自检 ${bad} 条不符 —— 守卫的判据与它自己声称拦得住的反例对不上，先修守卫`,
    );
    process.exit(1);
  }
  console.log(`✓ 自检 ${cases.length}/${cases.length}`);
}

// ── 入口 ──────────────────────────────────────────────────────────────────────
console.log("══ 分区预建窗口（check-partition-window）══");
if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const migrations = {};
  for (const f of readdirSync(MIG_DIR)) {
    if (f.endsWith(".sql"))
      migrations[f] = readFileSync(join(MIG_DIR, f), "utf8");
  }
  const r = evaluate({
    ddlSrc: readFileSync(DDL, "utf8"),
    migrations,
    today: new Date(),
  });
  if (r.declared) {
    console.log(`  · 声明覆盖到 ${r.declared}，距今 ${r.days} 天`);
    for (const parent of PARENTS) {
      const upgrade = r.migrationsByParent.get(parent);
      console.log(
        `  · ${parent} · ${upgrade?.until ?? "未登记"} · ${upgrade?.name ?? "无有效迁移"}`,
      );
    }
  }
  if (r.failures.length) {
    console.log(`\n✗ ${r.failures.length} 处违规：`);
    for (const f of r.failures) console.log(`  ${f}`);
    process.exit(1);
  }
  console.log("✓ 窗口充足，DDL 的循环真的读 cover_until，且迁移声明一致");
}
