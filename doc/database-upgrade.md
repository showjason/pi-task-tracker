# Database upgrade and recovery

## Upgrade from version 2 to version 3

The extension upgrades a version 2 database automatically when Pi starts. It
creates the FTS5 search index and keeps the existing tasks and session bindings.
Before migration, it writes a database snapshot next to the database, named
`tracker.db.v2-backup-<timestamp>-<pid>`.

The default database path is `~/.pi/agent/tracker/tracker.db`. If
`PI_CODING_AGENT_DIR` is set, the default is
`$PI_CODING_AGENT_DIR/tracker/tracker.db`. If `TRACKER_HOME` is set, the
database is `$TRACKER_HOME/tracker.db`.

The migration runs in a transaction. If it fails, the transaction rolls back
and the database remains at version 2. Keep the backup until you have verified
the upgrade.

**Older versions of the extension cannot open a version 3 database.** Update
each installation that uses the database before starting a new Pi session.
Then search for a known task to verify the upgrade.

## Restore the version 2 backup

Restoring the backup discards writes made after the snapshot. The snapshot is
created before the migration acquires its write lock, so it may also omit
writes made immediately before the migration. Preserve the current database if
you may need those writes.

1. Close every Pi session using the database.
2. Move the current `tracker.db`, `tracker.db-wal`, and `tracker.db-shm`, if
   present, together to a separate directory for safekeeping.
3. Copy the version 2 backup to the original database path as `tracker.db`.
4. Install the older extension version and start Pi.

The extension does not remove backup files automatically. Remove a backup only
when you no longer need it.
