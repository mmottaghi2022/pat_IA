# Disaster recovery assessment

| Requirement | Status | Evidence |
|---|---|---|
| PostgreSQL physical backup | **NOT IMPLEMENTED** | no `pg_basebackup`/`pg_basebackup`-equivalent in any script |
| PostgreSQL logical backup | **NOT IMPLEMENTED** | no `pg_dump` anywhere in the repository |
| WAL archiving | **NOT IMPLEMENTED** | live `archive_mode = off`, `archive_command = (disabled)` |
| Point-in-time recovery | **NOT IMPLEMENTED** | follows from WAL archiving being off |
| Encryption (at rest / in transit) | **NOT IMPLEMENTED** | no `ssl=require` in any DSN; no encrypted volume/pgcrypto-for-data usage (pgcrypto is used only for `gen_random_uuid`) |
| Backup retention | **NOT IMPLEMENTED** | document retention exists (`documents/retention.js`, `retention_policies`, `legal_hold`), backups have no policy |
| Backup integrity checks | **NOT IMPLEMENTED** | no checksum, no restore-verify |
| Independent backup destination | **NOT IMPLEMENTED** | no destination configured or referenced |
| Document object backup | **NOT IMPLEMENTED** | `var/documents` (3.0 MB) is hashed into SQLite but never copied |
| Backup metadata / manifests | **NOT IMPLEMENTED** | no manifest table or file |
| Restoration testing | **NOT IMPLEMENTED** | no restore path at all |
| RTO / RPO measurement | **NOT IMPLEMENTED** | no measurement exists; RPO is currently "whatever is on disk, if the disk survives" |
| Coverage of every authoritative store | **NO** | PostgreSQL (`ledger`, `core`) and SQLite (`pat.db`) are both uncovered; the filesystem store is uncovered |
| Backup credentials independent of application credentials | **NO** | one DSN per service (`DATABASE_URL`, `PAT_PG_DSN`); the proposed `pat_app` role does not exist yet in production, and no separate backup role exists |

## What would be lost, today, by a failure

| Failure | Consequence |
|---|---|
| `pat.db` deleted | documents inbound + Xdoc catalogue + procedures/workflows + mail archive + agent traces + sessions: **gone**. Documents' original files survive on disk but nothing links them to a case. |
| PostgreSQL data directory lost | ledger (24 accounts / 13 events / 26 entries live) + stock + parties/items: **gone**. |
| Disk lost | both of the above. |
| Corruption discovered after a week | unrecoverable: no WAL archive, so no point before the corruption. |
| Ransomware / accidental `DELETE` | the ledger's immutability triggers do not prevent `DROP TABLE` by a superuser; the live cluster runs as a superuser (`mehdimottaghi` on `:5432`; `pat` on throwaway clusters), so the triggers are not a defence. |

## Minimum viable recovery posture (recommendation, not authorised work)

1. **`archive_mode = on`** with a `restore_command`-capable archive; without WAL, no restore point exists
   between file copies.
2. **`pg_dump -Fc` nightly + retain 30 days**, restored weekly into a throwaway cluster by a script that
   asserts `ledger.verify_chain()` on the restored copy. A backup that has never been restored is a hope.
3. **`pat.db` snapshot with integrity check** (`PRAGMA integrity_check`) taken with the SQLite backup API
   (not a file copy while WAL is active).
4. **`var/documents` rsync + hash manifest**, cross-checked against `documents.sha256`.
5. **A separate backup credential and destination**, not the application DSN.
6. **A manifest row per backup** (store, taken_at, checksum, size, restore-tested_at) — the smallest thing
   that makes a restore auditable.

None of this exists; all of it is small compared with what is being protected.
