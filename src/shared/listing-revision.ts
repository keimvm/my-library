/**
 * Revise the console snapshot in the same D1 transaction as the write. This also
 * covers moves and state changes, which deliberately leave updated_at untouched.
 * Keep this separate from the guarded statements so their change counts stay exact.
 */
export function writeListingBatch(db: D1Database, statements: D1PreparedStatement[]) {
  return db.batch([...statements, db.prepare('UPDATE listing_revision SET revision = revision + 1 WHERE id = 1')]);
}

export function listingRevision(db: D1Database) {
  return db.prepare('SELECT revision FROM listing_revision WHERE id = 1');
}
