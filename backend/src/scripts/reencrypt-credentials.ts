// Re-encrypts stored service credentials under the current CREDENTIAL_KEY.
//
// Run it by hand after CREDENTIAL_KEY was set or rotated, in the running image:
//   docker compose -f docker-compose.prod.yml exec backend \
//     node dist/scripts/reencrypt-credentials.js [--dry-run]
//
// Every value is decrypted. One that is not a v2 value under the current key is
// written back under it: legacy values, and v2 values under an older key that
// is still listed in CREDENTIAL_KEYS_OLD. A value that does not decrypt, under
// any key, is counted as unreadable and left alone. Nothing here runs at
// startup or in a deploy. The output is counts only: never a token, a key, a
// key id or a row id.
//
// Exit codes: 0 done, 1 a row could not be read or the database failed,
// 2 not run (CREDENTIAL_KEY missing, or an unknown argument).
import { prisma } from "../lib/prisma.js";
import { decrypt, encrypt, hasCredentialKey, isUnderCurrentKey } from "../lib/crypto.js";

const PAGE_SIZE = 100;

export interface ReencryptCounts {
  total: number;
  alreadyCurrent: number;
  updated: number;
  wouldUpdate: number;
  skippedChanged: number;
  unreadable: number;
}

export async function reencryptAll(dryRun: boolean): Promise<ReencryptCounts> {
  const counts: ReencryptCounts = {
    total: 0,
    alreadyCurrent: 0,
    updated: 0,
    wouldUpdate: 0,
    skippedChanged: 0,
    unreadable: 0,
  };

  // Pages are cut by value (`id > lastId`), not by a cursor row: a row deleted
  // while the script runs must not end the run early, which a cursor on a
  // vanished row would do. The filter and the sort use the same column.
  let lastId: string | undefined;
  for (;;) {
    const rows = await prisma.serviceCredential.findMany({
      select: { id: true, token: true, updatedAt: true },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
      ...(lastId === undefined ? {} : { where: { id: { gt: lastId } } }),
    });
    if (rows.length === 0) break;

    for (const row of rows) {
      counts.total++;

      // Every row is read, the ones under the current key too: a value that
      // carries the current key id but does not decrypt is damaged, and
      // counting it as current would hide it.
      let plaintext: string;
      try {
        plaintext = await decrypt(row.token);
      } catch {
        counts.unreadable++;
        continue;
      }

      if (isUnderCurrentKey(row.token)) {
        counts.alreadyCurrent++;
        continue;
      }

      if (dryRun) {
        counts.wouldUpdate++;
        continue;
      }

      const next = await encrypt(plaintext);
      // The write only lands while the row still holds the value that was read,
      // so a credential a user saved meanwhile is never overwritten with the
      // older one. The old updatedAt is passed on because Prisma would stamp
      // the re-encryption as an edit of the user.
      const written = await prisma.serviceCredential.updateMany({
        where: { id: row.id, token: row.token },
        data: { token: next, updatedAt: row.updatedAt },
      });
      if (written.count === 1) counts.updated++;
      else counts.skippedChanged++;
    }

    lastId = rows[rows.length - 1]!.id;
  }

  return counts;
}

export async function main(argv: string[], print: (line: string) => void): Promise<number> {
  const flags = new Set(argv);
  flags.delete("--dry-run");
  if (flags.size > 0) {
    print("usage: reencrypt-credentials [--dry-run]");
    return 2;
  }
  if (!hasCredentialKey()) {
    print("CREDENTIAL_KEY is not set: nothing to re-encrypt under. Set it and run again.");
    return 2;
  }

  const dryRun = argv.includes("--dry-run");
  try {
    const counts = await reencryptAll(dryRun);
    print(
      [
        `mode=${dryRun ? "dry-run" : "write"}`,
        `total=${counts.total}`,
        `already_current=${counts.alreadyCurrent}`,
        dryRun ? `would_update=${counts.wouldUpdate}` : `updated=${counts.updated}`,
        `skipped_changed=${counts.skippedChanged}`,
        `unreadable=${counts.unreadable}`,
      ].join(" "),
    );
    return counts.unreadable > 0 ? 1 : 0;
  } catch {
    // A database error can carry connection details: print a fixed line.
    print("database error: run stopped, rerun to continue");
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

// Runs only when started as a script, not when a test imports it.
// The backend compiles to CommonJS, where require.main is the entry module;
// under a test runner that loads ES modules `require` does not exist.
if (typeof require !== "undefined" && require.main === module) {
  main(process.argv.slice(2), (line) => console.log(line)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
