import * as fs from 'fs';
import { emitEvent, toVaultPath } from './hooks.js';

export interface InboxConsumer {
  /** Marks inbox files as processed; deletes them now, or later on commit() when deferred. */
  consume(files: string[]): void;
  /** Deletes every deferred file. Call only once the run has fully succeeded. */
  commit(): void;
  /** Files waiting for commit(); they stay in the inbox if the run fails. */
  pending(): string[];
}

/**
 * Decides when processed inbox notes are deleted.
 *
 * When a run can still be rolled back (sync on its own branch), the wiki pages built from a note
 * disappear with the aborted branch. Deleting the note before the run has fully succeeded would then
 * lose it for good, so deletion is deferred until commit(). Without a rollback, the pages stay
 * whatever happens later, and notes are deleted right away as before (no reprocessing next run).
 */
export function createInboxConsumer(options: { deferUntilCommit: boolean }): InboxConsumer {
  const pending: string[] = [];

  const unlinkAll = (files: string[]) => {
    const consumed: string[] = [];
    for (const file of files) {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        consumed.push(toVaultPath(file));
      }
    }
    if (consumed.length > 0) {
      emitEvent('inbox.consumed', { files: consumed });
    }
  };

  return {
    consume(files) {
      const present = files.filter(Boolean);
      if (options.deferUntilCommit) {
        pending.push(...present);
      } else {
        unlinkAll(present);
      }
    },
    commit() {
      unlinkAll(pending.splice(0));
    },
    pending() {
      return [...pending];
    },
  };
}
