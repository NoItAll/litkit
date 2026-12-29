import { EffectRef, Injectable, Injector, OnDestroy, effect, inject, signal, untracked } from '@angular/core';
import { Subject } from 'rxjs';
import { ApiService } from './api.service';

export interface WorkspaceEvent {
  t: string;
  rev_id?: number;
  tables?: string[];
  chat_id?: string;
  job_id?: string;
  online?: boolean;
  event?: Record<string, unknown>;
}

export interface AgentStreamEvent {
  online: boolean;
}

export interface ChatStreamEvent {
  chat_id: string;
  event: Record<string, unknown>;
  seq: number;
}

export interface JobStreamEvent {
  job_id: string;
  event: Record<string, unknown>;
  seq: number;
}

export interface EventsTableSource {
  revision(): number;
  tablesSince(prevRev: number): string[] | null;
  watchTables?: EventsService['watchTables'];
}

export interface EventsJobSource {
  lastJobEvent(): JobStreamEvent | null;
  watchJobEvents?: EventsService['watchJobEvents'];
}

/**
 * Signal-native helper that works with both real `EventsService` instances and minimal test mocks.
 */
export function watchEventsTables(
  events: EventsTableSource,
  tables: ReadonlySet<string> | ((tables: string[]) => boolean),
  onRefresh: () => void,
  opts?: { loadImmediately?: boolean; injector?: Injector },
): EffectRef {
  if (typeof events.watchTables === 'function') {
    return events.watchTables(tables, onRefresh, opts);
  }
  const matcher = typeof tables === 'function' ? tables : (ts: string[]) => ts.some((t) => tables.has(t));
  let lastRev = untracked(() => events.revision());
  let initialized = false;
  return effect(
    () => {
      const rev = events.revision();
      if (!initialized) {
        initialized = true;
        if (opts?.loadImmediately) {
          lastRev = rev;
          untracked(() => onRefresh());
          return;
        }
        if (rev === lastRev) return;
      }
      if (rev === lastRev) return;
      const prevRev = lastRev;
      lastRev = rev;
      untracked(() => {
        const changed = events.tablesSince(prevRev);
        if (changed === null || changed.length === 0 || matcher(changed)) {
          onRefresh();
        }
      });
    },
    opts?.injector ? { injector: opts.injector } : undefined,
  );
}

/**
 * Signal-native helper for `job_event` stream payloads that works with both real `EventsService` and mocks.
 */
export function watchEventsJobEvents(
  events: EventsJobSource,
  onEvent: (ev: JobStreamEvent) => void,
  opts?: { injector?: Injector },
): EffectRef {
  if (typeof events.watchJobEvents === 'function') {
    return events.watchJobEvents(onEvent, opts);
  }
  let lastSeq = untracked(() => events.lastJobEvent()?.seq ?? 0);
  return effect(
    () => {
      const ev = events.lastJobEvent();
      if (!ev || ev.seq === lastSeq) return;
      lastSeq = ev.seq;
      untracked(() => onEvent(ev));
    },
    opts?.injector ? { injector: opts.injector } : undefined,
  );
}

const CONNECTION_LOST_DELAY_MS = 4000;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30_000;

@Injectable({ providedIn: 'root' })
export class EventsService implements OnDestroy {
  private readonly api = inject(ApiService);

  readonly connected = signal(false);
  readonly connectionLost = signal(false);
  readonly reconnectRevision = signal(0);
  readonly revision = signal(0);
  readonly inboxRevision = signal(0);
  readonly jobsRevision = signal(0);
  readonly lastTables = signal<string[]>([]);
  readonly lastJobEvent = signal<JobStreamEvent | null>(null);
  readonly chatEvents$ = new Subject<ChatStreamEvent>();
  readonly jobEvents$ = new Subject<JobStreamEvent>();
  readonly agentEvents$ = new Subject<AgentStreamEvent>();

  private es: EventSource | null = null;
  private hasOpenedOnce = false;
  private wasHidden = false;
  private probingAuth = false;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private chatSeq = 0;
  private jobSeq = 0;
  private readonly revHistory: Array<{ rev: number; tables: string[] | null }> = [];
  private readonly onVisibilityChange = (): void => this.handleVisibilityChange();

  /**
   * Tables touched strictly after `prevRev` up to the current revision.
   * Returns `null` when a wildcard refresh (reconnect, resync, settings, inbox, or history overflow) occurred.
   */
  tablesSince(prevRev: number): string[] | null {
    const cur = this.revision();
    if (cur <= prevRev) return [];
    if (this.revHistory.length === 0 || this.revHistory[0].rev > prevRev + 1) {
      return null;
    }
    const merged = new Set<string>();
    for (const entry of this.revHistory) {
      if (entry.rev <= prevRev) continue;
      if (entry.tables === null) return null;
      for (const t of entry.tables) merged.add(t);
    }
    return Array.from(merged);
  }

  /**
   * Signal-native helper that invokes `onRefresh` whenever any watched table changes
   * (or on a wildcard reconnect/resync). Must be called in an injection context unless `opts.injector` is provided.
   */
  watchTables(
    tables: ReadonlySet<string> | ((tables: string[]) => boolean),
    onRefresh: () => void,
    opts?: { loadImmediately?: boolean; injector?: Injector },
  ): EffectRef {
    const matcher = typeof tables === 'function' ? tables : (ts: string[]) => ts.some((t) => tables.has(t));
    let lastRev = untracked(() => this.revision());
    let initialized = false;
    return effect(
      () => {
        const rev = this.revision();
        if (!initialized) {
          initialized = true;
          if (opts?.loadImmediately) {
            lastRev = rev;
            untracked(() => onRefresh());
            return;
          }
          if (rev === lastRev) return;
        }
        if (rev === lastRev) return;
        const prevRev = lastRev;
        lastRev = rev;
        untracked(() => {
          const changed = this.tablesSince(prevRev);
          if (changed === null || changed.length === 0 || matcher(changed)) {
            onRefresh();
          }
        });
      },
      opts?.injector ? { injector: opts.injector } : undefined,
    );
  }

  /**
   * Signal-native helper that invokes `onEvent` for each new `job_event` stream payload.
   * Must be called in an injection context unless `opts.injector` is provided.
   */
  watchJobEvents(
    onEvent: (ev: JobStreamEvent) => void,
    opts?: { injector?: Injector },
  ): EffectRef {
    let lastSeq = untracked(() => this.lastJobEvent()?.seq ?? 0);
    return effect(
      () => {
        const ev = this.lastJobEvent();
        if (!ev || ev.seq === lastSeq) return;
        lastSeq = ev.seq;
        untracked(() => onEvent(ev));
      },
      opts?.injector ? { injector: opts.injector } : undefined,
    );
  }

  private bumpRevision(tables: string[] | null): void {
    const nextRev = this.revision() + 1;
    this.lastTables.set(tables ? [...tables] : []);
    this.revHistory.push({ rev: nextRev, tables: tables && tables.length > 0 ? [...tables] : null });
    if (this.revHistory.length > 128) {
      this.revHistory.splice(0, this.revHistory.length - 128);
    }
    this.revision.set(nextRev);
  }

  constructor() {
    this.wasHidden = this.isDocumentHidden();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof EventSource !== 'undefined' && !this.isDocumentHidden()) {
      this.connect();
    }
  }

  reconnect(): void {
    this.clearDisconnectTimer();
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.connectionLost.set(false);
    if (this.api.signedOut() || this.isDocumentHidden() || typeof EventSource === 'undefined') return;
    this.connect();
  }

  private isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && Boolean(document.hidden);
  }

  private handleVisibilityChange(): void {
    if (this.isDocumentHidden()) {
      this.wasHidden = true;
      this.disconnect();
      return;
    }
    if (this.api.signedOut()) return;
    if (!this.es && typeof EventSource !== 'undefined') {
      this.connect();
    }
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer !== null) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.isDocumentHidden() || this.api.signedOut()) return;
    const step = Math.min(this.reconnectAttempt, 5);
    const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * Math.pow(2, step));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.isDocumentHidden() || this.api.signedOut() || typeof EventSource === 'undefined') return;
      this.connect();
    }, delay);
  }

  private scheduleConnectionLost(): void {
    if (this.disconnectTimer !== null || this.isDocumentHidden() || this.api.signedOut()) return;
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      if (!this.connected() && !this.api.signedOut() && !this.isDocumentHidden()) {
        this.connectionLost.set(true);
      }
    }, CONNECTION_LOST_DELAY_MS);
  }

  private disconnect(): void {
    this.clearDisconnectTimer();
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    this.connected.set(false);
    this.connectionLost.set(false);
  }

  private async probeSessionAfterError(): Promise<void> {
    if (this.api.signedOut()) {
      this.disconnect();
      return;
    }
    if (this.probingAuth) return;
    this.probingAuth = true;
    try {
      await this.api.client.GET('/api/settings');
    } catch {
      // Network error (server down) — connectionLost timer handles the banner
    } finally {
      this.probingAuth = false;
    }
    if (this.api.signedOut()) {
      this.disconnect();
    }
  }

  private connect(): void {
    if (this.api.signedOut()) return;
    this.clearReconnectTimer();
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    const es = new EventSource('/api/events');
    this.es = es;
    es.onopen = () => {
      if (this.es !== es) return;
      const wasDown = !this.connected();
      this.clearDisconnectTimer();
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      this.connected.set(true);
      this.connectionLost.set(false);
      if ((this.hasOpenedOnce || this.wasHidden) && wasDown) {
        this.reconnectRevision.update((v) => v + 1);
        this.bumpRevision(null);
        this.inboxRevision.update((v) => v + 1);
        this.jobsRevision.update((v) => v + 1);
      }
      this.hasOpenedOnce = true;
      this.wasHidden = false;
    };
    es.onerror = () => {
      if (this.es !== es) return;
      if (this.api.signedOut()) {
        this.disconnect();
        return;
      }
      this.connected.set(false);
      if (this.isDocumentHidden()) return;
      this.scheduleConnectionLost();
      const closedState =
        typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number' ? EventSource.CLOSED : 2;
      if (es.readyState === closedState) {
        this.scheduleReconnect();
      }
      void this.probeSessionAfterError();
    };
    es.onmessage = (ev) => {
      if (this.es !== es) return;
      try {
        const msg = JSON.parse(ev.data) as WorkspaceEvent;
        switch (msg.t) {
          case 'connected':
            this.clearDisconnectTimer();
            this.clearReconnectTimer();
            this.reconnectAttempt = 0;
            this.connected.set(true);
            this.connectionLost.set(false);
            break;
          case 'agent':
            this.agentEvents$.next({ online: Boolean(msg.online) });
            break;
          case 'change':
            this.bumpRevision(msg.tables && msg.tables.length > 0 ? msg.tables : null);
            break;
          case 'inbox':
            this.inboxRevision.update((v) => v + 1);
            this.bumpRevision(null);
            break;
          case 'job':
            this.jobsRevision.update((v) => v + 1);
            break;
          case 'job_event':
            if (msg.job_id && msg.event) {
              this.jobSeq += 1;
              const payload: JobStreamEvent = { job_id: msg.job_id, event: msg.event, seq: this.jobSeq };
              this.lastJobEvent.set(payload);
              this.jobEvents$.next(payload);
              const et = String(msg.event['t'] ?? '');
              if (et === 'permission' || et === 'question') {
                this.jobsRevision.update((v) => v + 1);
              }
            }
            break;
          case 'chat_event':
            if (msg.chat_id && msg.event) {
              this.chatSeq += 1;
              const payload: ChatStreamEvent = { chat_id: msg.chat_id, event: msg.event, seq: this.chatSeq };
              this.chatEvents$.next(payload);
              const et = String(msg.event['t'] ?? '');
              if (et === 'permission' || et === 'question') {
                this.jobsRevision.update((v) => v + 1);
              }
            }
            break;
          case 'permission-done':
          case 'question-done':
          case 'settings':
            this.jobsRevision.update((v) => v + 1);
            this.bumpRevision(null);
            break;
          case 'resync':
            this.bumpRevision(msg.tables && msg.tables.length > 0 ? msg.tables : null);
            this.inboxRevision.update((v) => v + 1);
            this.jobsRevision.update((v) => v + 1);
            break;
          default:
            break;
        }
      } catch {
        // Ignore malformed pings
      }
    };
  }

  ngOnDestroy(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.disconnect();
    this.chatEvents$.complete();
    this.jobEvents$.complete();
    this.agentEvents$.complete();
  }
}
