import { DestroyRef, Injectable, computed, effect, inject, signal } from '@angular/core';
import { ApiService } from './api.service';
import { EventsService } from './events.service';
import { extractError } from './ui-utils';

export interface UnsavedNoteDraft {
  slug: string;
  title: string;
  body_md: string;
  baseHash: string;
  error: string;
  updatedAt: number;
  retryCount: number;
  seq: number;
  scope?: 'research' | 'grading';
  conflict?: boolean;
  deletedElsewhere?: boolean;
}

export interface NoteSaveOptions {
  title: string;
  body_md: string;
  expectedHash?: string;
  force?: boolean;
  scope?: 'research' | 'grading';
  includeInEvidence?: boolean;
  scheduleRetry?: boolean;
  fromRetry?: boolean;
}

export interface NoteSaveResult {
  ok: boolean;
  saved: Record<string, unknown> | null;
  error?: string;
  conflict?: boolean;
  deletedElsewhere?: boolean;
}

export function retryBackoffMs(retryCount: number): number {
  const step = Math.max(0, Math.min(retryCount, 4));
  return Math.min(30_000, 2_000 * Math.pow(2, step));
}

@Injectable({ providedIn: 'root' })
export class UnsavedNotesService {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly draftsMap = signal<Map<string, UnsavedNoteDraft>>(new Map());
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Map<string, Promise<NoteSaveResult>>();
  private readonly inFlightSnapshot = new Map<string, NoteSaveOptions>();
  private readonly pendingFollowUp = new Map<string, NoteSaveOptions>();
  private readonly pendingFollowUpPromise = new Map<string, Promise<NoteSaveResult>>();
  private readonly knownHashes = new Map<string, string>();
  private readonly draftSeq = new Map<string, number>();

  private nextSeq(slug: string): number {
    const next = (this.draftSeq.get(slug) ?? 0) + 1;
    this.draftSeq.set(slug, next);
    return next;
  }

  readonly drafts = this.draftsMap.asReadonly();
  readonly pendingCount = computed(() => this.draftsMap().size);
  readonly lastSavedNote = signal<Record<string, unknown> | null>(null);

  private readonly onOnline = (): void => {
    void this.retryAllNow();
  };

  constructor() {
    effect(() => {
      const rev = this.events.reconnectRevision();
      if (rev > 0) {
        void this.retryAllNow();
      }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', this.onOnline);
    }

    this.destroyRef.onDestroy(() => {
      for (const timer of this.retryTimers.values()) {
        clearTimeout(timer);
      }
      this.retryTimers.clear();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', this.onOnline);
      }
    });
  }

  get(slug: string): UnsavedNoteDraft | undefined {
    return this.draftsMap().get(slug);
  }

  has(slug: string): boolean {
    return this.draftsMap().has(slug);
  }

  isSaving(slug: string): boolean {
    return Boolean(slug) && (this.inFlight.has(slug) || this.pendingFollowUp.has(slug));
  }

  getInFlightDraft(slug: string): { title: string; body_md: string; baseHash: string } | null {
    if (!slug) return null;
    const snap = this.pendingFollowUp.get(slug) ?? this.inFlightSnapshot.get(slug);
    if (!snap) return null;
    return {
      title: snap.title,
      body_md: snap.body_md,
      baseHash: snap.expectedHash ?? this.knownHashes.get(slug) ?? '',
    };
  }

  waitForSave(slug: string): Promise<NoteSaveResult | null> {
    if (!slug) return Promise.resolve(null);
    return this.pendingFollowUpPromise.get(slug) ?? this.inFlight.get(slug) ?? Promise.resolve(null);
  }

  getKnownHash(slug: string): string {
    return slug ? (this.knownHashes.get(slug) ?? '') : '';
  }

  recordKnownHash(slug: string, hash: string): void {
    if (slug && hash) this.knownHashes.set(slug, hash);
  }

  cancelPendingFollowUp(slug: string): void {
    if (!slug) return;
    this.pendingFollowUp.delete(slug);
  }

  setDraft(
    slug: string,
    draft: {
      title: string;
      body_md: string;
      baseHash: string;
      error: string;
      scope?: 'research' | 'grading';
      conflict?: boolean;
      deletedElsewhere?: boolean;
    },
    opts?: { scheduleRetry?: boolean; retryCount?: number },
  ): void {
    if (!slug) return;
    const prev = this.draftsMap().get(slug);
    const contentChanged =
      !prev || prev.title !== draft.title || prev.body_md !== draft.body_md;
    const retryCount =
      opts?.retryCount !== undefined ? opts.retryCount : contentChanged ? 0 : prev.retryCount;
    const seq = this.nextSeq(slug);

    const nextDraft: UnsavedNoteDraft = {
      slug,
      title: draft.title,
      body_md: draft.body_md,
      baseHash: draft.baseHash,
      error: draft.error,
      updatedAt: Date.now(),
      retryCount,
      seq,
      scope: draft.scope ?? prev?.scope,
      conflict: Boolean(draft.conflict),
      deletedElsewhere: Boolean(draft.deletedElsewhere),
    };

    this.draftsMap.update((map) => {
      const next = new Map(map);
      next.set(slug, nextDraft);
      return next;
    });

    this.cancelRetryTimer(slug);
    const shouldSchedule =
      opts?.scheduleRetry !== false && !nextDraft.conflict && !nextDraft.deletedElsewhere;
    if (shouldSchedule) {
      this.scheduleRetry(slug, retryCount);
    }
  }

  clearDraft(slug: string): void {
    this.cancelRetryTimer(slug);
    if (!this.draftsMap().has(slug)) return;
    this.draftsMap.update((map) => {
      const next = new Map(map);
      next.delete(slug);
      return next;
    });
  }

  cancelRetryTimer(slug: string): void {
    const existing = this.retryTimers.get(slug);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.retryTimers.delete(slug);
    }
  }

  private scheduleRetry(slug: string, retryCount: number): void {
    this.cancelRetryTimer(slug);
    if (this.api.signedOut()) return;
    const delay = retryBackoffMs(retryCount);
    const timer = setTimeout(() => {
      this.retryTimers.delete(slug);
      void this.retrySlug(slug);
    }, delay);
    this.retryTimers.set(slug, timer);
  }

  async retryAllNow(): Promise<void> {
    if (this.api.signedOut()) return;
    const slugs = Array.from(this.draftsMap().values())
      .filter((d) => !d.conflict && !d.deletedElsewhere)
      .map((d) => d.slug);
    if (slugs.length === 0) return;
    await Promise.all(slugs.map((slug) => this.retrySlug(slug)));
  }

  private sameSavePayload(a: NoteSaveOptions, b: NoteSaveOptions): boolean {
    return (
      a.title === b.title &&
      a.body_md === b.body_md &&
      a.scope === b.scope &&
      a.includeInEvidence === b.includeInEvidence &&
      (!b.force || Boolean(a.force))
    );
  }

  saveNote(slug: string, opts: NoteSaveOptions): Promise<NoteSaveResult> {
    if (!slug) {
      return Promise.resolve({ ok: false, saved: null, error: 'Missing note slug' });
    }
    this.cancelRetryTimer(slug);
    const saveSeq = this.nextSeq(slug);

    const active = this.inFlight.get(slug);
    if (active) {
      const queued = this.pendingFollowUp.get(slug);
      const curSnap = this.inFlightSnapshot.get(slug);
      if (!queued && curSnap && this.sameSavePayload(curSnap, opts)) {
        return active;
      }
      if (queued && this.sameSavePayload(queued, opts)) {
        return this.pendingFollowUpPromise.get(slug) ?? active;
      }
      this.pendingFollowUp.set(slug, opts);
      const existingFollowUp = this.pendingFollowUpPromise.get(slug);
      if (existingFollowUp) {
        return existingFollowUp;
      }
      const followUp = (async (): Promise<NoteSaveResult> => {
        const prev = await active;
        const nextOpts = this.pendingFollowUp.get(slug);
        this.pendingFollowUp.delete(slug);
        this.pendingFollowUpPromise.delete(slug);
        if (!nextOpts) return prev;
        if (!nextOpts.force && (prev.conflict || prev.deletedElsewhere)) {
          this.setDraft(
            slug,
            {
              title: nextOpts.title,
              body_md: nextOpts.body_md,
              baseHash: nextOpts.expectedHash ?? this.knownHashes.get(slug) ?? '',
              error: prev.error ?? 'Note conflict',
              scope: nextOpts.scope,
              conflict: prev.conflict,
              deletedElsewhere: prev.deletedElsewhere,
            },
            { scheduleRetry: false },
          );
          return prev;
        }
        const nextHash = nextOpts.force
          ? undefined
          : prev.ok && prev.saved?.['body_hash']
            ? String(prev.saved['body_hash'])
            : (this.knownHashes.get(slug) || nextOpts.expectedHash);
        if (
          prev.ok &&
          prev.saved &&
          !nextOpts.force &&
          nextOpts.includeInEvidence === undefined &&
          String(prev.saved['body_md'] ?? '') === nextOpts.body_md &&
          (!nextOpts.title.trim() || String(prev.saved['title'] ?? '') === nextOpts.title.trim())
        ) {
          return prev;
        }
        return this.saveNote(slug, { ...nextOpts, expectedHash: nextHash });
      })();
      this.pendingFollowUpPromise.set(slug, followUp);
      return followUp;
    }

    const promise = this.executeSave(slug, opts, saveSeq);
    this.inFlight.set(slug, promise);
    this.inFlightSnapshot.set(slug, opts);
    void promise.finally(() => {
      if (this.inFlight.get(slug) === promise) {
        this.inFlight.delete(slug);
        this.inFlightSnapshot.delete(slug);
      }
    });
    return promise;
  }

  private recordFailureDraft(
    slug: string,
    opts: NoteSaveOptions,
    expectedHash: string | undefined,
    error: string,
    failure: { conflict?: boolean; deletedElsewhere?: boolean; allowRetry: boolean; incrementRetry?: boolean },
  ): void {
    const canRetry = failure.allowRetry && !this.api.signedOut();
    if (opts.fromRetry) {
      const cur = this.draftsMap().get(slug);
      if (!cur) return;
      this.setDraft(
        slug,
        {
          title: cur.title,
          body_md: cur.body_md,
          baseHash: cur.baseHash,
          error,
          scope: cur.scope ?? opts.scope,
          conflict: failure.conflict,
          deletedElsewhere: failure.deletedElsewhere,
        },
        {
          scheduleRetry: canRetry,
          retryCount: failure.incrementRetry && canRetry ? cur.retryCount + 1 : cur.retryCount,
        },
      );
      return;
    }
    this.setDraft(
      slug,
      {
        title: opts.title,
        body_md: opts.body_md,
        baseHash: expectedHash ?? '',
        error,
        scope: opts.scope,
        conflict: failure.conflict,
        deletedElsewhere: failure.deletedElsewhere,
      },
      { scheduleRetry: canRetry && opts.scheduleRetry !== false },
    );
  }

  private async executeSave(slug: string, opts: NoteSaveOptions, startSeq = this.nextSeq(slug)): Promise<NoteSaveResult> {
    const expectedHash = opts.force ? undefined : (opts.expectedHash || undefined);
    try {
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: {
          title: opts.title.trim(),
          body_md: opts.body_md,
          ...(opts.scope ? { scope: opts.scope } : {}),
          ...(opts.includeInEvidence !== undefined ? { include_in_evidence: opts.includeInEvidence } : {}),
          ...(expectedHash ? { expected_hash: expectedHash } : {}),
        },
      });
      if (res.error) {
        const errObj = res.error as Record<string, unknown>;
        const status = res.response.status;
        const msg = extractError(res.error, 'Failed to save note');
        const isConflict = status === 409 || errObj['conflict'] === true;
        if (isConflict) {
          const deleted = /no longer exists/i.test(msg);
          this.recordFailureDraft(slug, opts, expectedHash, msg, {
            conflict: !deleted,
            deletedElsewhere: deleted,
            allowRetry: false,
          });
          return { ok: false, saved: null, error: msg, conflict: !deleted, deletedElsewhere: deleted };
        }
        this.recordFailureDraft(slug, opts, expectedHash, msg, {
          allowRetry: status !== 401,
          incrementRetry: true,
        });
        return { ok: false, saved: null, error: msg };
      }

      const saved = (res.data as Record<string, unknown> | undefined) ?? null;
      const nextHash = String(saved?.['body_hash'] ?? '');
      if (nextHash) {
        this.knownHashes.set(slug, nextHash);
      }
      const cur = this.draftsMap().get(slug);
      const stillMatches =
        !cur || (cur.title === opts.title && cur.body_md === opts.body_md);

      if (!cur || cur.seq <= startSeq || stillMatches) {
        this.clearDraft(slug);
      } else {
        this.setDraft(
          slug,
          {
            title: cur.title,
            body_md: cur.body_md,
            baseHash: nextHash || cur.baseHash,
            error: cur.error,
            scope: cur.scope,
            conflict: cur.conflict,
            deletedElsewhere: cur.deletedElsewhere,
          },
          { scheduleRetry: !this.pendingFollowUp.has(slug), retryCount: 0 },
        );
      }
      if (saved) {
        this.lastSavedNote.set(saved);
      }
      return { ok: true, saved };
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message : 'Network error while saving note';
      this.recordFailureDraft(slug, opts, expectedHash, msg, {
        allowRetry: true,
        incrementRetry: true,
      });
      return { ok: false, saved: null, error: msg };
    }
  }

  async retrySlug(slug: string): Promise<boolean> {
    if (!slug || this.api.signedOut() || this.isSaving(slug)) return false;
    const snap = this.draftsMap().get(slug);
    if (!snap || snap.conflict || snap.deletedElsewhere) return false;
    const res = await this.saveNote(slug, {
      title: snap.title,
      body_md: snap.body_md,
      expectedHash: snap.baseHash || undefined,
      scope: snap.scope,
      scheduleRetry: true,
      fromRetry: true,
    });
    return res.ok;
  }
}
