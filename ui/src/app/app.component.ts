import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { ApiService } from './core/api.service';
import { EventsService } from './core/events.service';
import { GlobalSearchService } from './core/global-search.service';
import { ThemeService } from './core/theme.service';
import { ToastService } from './core/toast.service';
import { WorkspaceStateService } from './core/workspace-state.service';
import { CiteModalComponent } from './shared/cite-modal.component';
import { GlobalSearchModalComponent } from './shared/global-search-modal.component';
import { SettingsDrawerComponent } from './shared/settings-drawer.component';

const RAIL_STORAGE_KEY = 'litkit-rail-collapsed';
type AppMode = 'research' | 'grading';

function readRailCollapsed(): boolean {
  try {
    return localStorage.getItem(RAIL_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, CiteModalComponent, GlobalSearchModalComponent, SettingsDrawerComponent],
  template: `
    @if (api.signedOut()) {
      <main class="signed-out-page" role="alert">
        <section class="signed-out-card">
          <div class="signed-out-brand">litkit</div>
          <h1>This tab is signed out</h1>
          <p class="signed-out-copy">
            This tab belongs to an earlier start of litkit, or was opened without a session link.
            <strong>Your library is safe and unchanged.</strong>
          </p>
          <p class="signed-out-copy">
            Open the link printed by <code class="mono">bin/litkit-docker</code>, or run
            <code class="mono">bin/litkit-docker open</code> in your terminal to print and open it.
          </p>
          @if (api.signedOutMessage()) {
            <p class="signed-out-detail muted">{{ api.signedOutMessage() }}</p>
          }
          <div class="signed-out-actions">
            <button type="button" class="primary" (click)="reloadPage()">Reload page</button>
          </div>
        </section>
      </main>
    } @else {
    <div class="app-shell" [class.collapsed]="collapsed()">
      <aside class="rail" aria-label="Primary navigation">
        <div class="rail-head">
          @if (!collapsed()) {
            <a [routerLink]="mode() === 'grading' ? '/grading' : '/desk'" class="brand">litkit</a>
          }
          <button
            type="button"
            class="rail-toggle"
            (click)="toggleRail()"
            [attr.aria-label]="collapsed() ? 'Expand sidebar' : 'Collapse sidebar'"
            [title]="collapsed() ? 'Expand sidebar' : 'Collapse sidebar'"
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
              @if (collapsed()) {
                <path d="M6 3l5 5-5 5" />
              } @else {
                <path d="M10 3L5 8l5 5" />
              }
            </svg>
          </button>
        </div>

        <div class="mode-switch-wrap">
          @if (!collapsed()) {
            <div class="mode-switch" role="tablist" aria-label="Workspace mode">
              <button
                type="button"
                role="tab"
                [class.active]="mode() === 'research'"
                [attr.aria-selected]="mode() === 'research'"
                (click)="setMode('research')"
              >
                Research
              </button>
              <button
                type="button"
                role="tab"
                [class.active]="mode() === 'grading'"
                [attr.aria-selected]="mode() === 'grading'"
                (click)="setMode('grading')"
              >
                Grading
              </button>
            </div>
          } @else {
            <button
              type="button"
              class="rail-btn mode-mini-btn"
              [class.grading-active]="mode() === 'grading'"
              (click)="setMode(mode() === 'grading' ? 'research' : 'grading')"
              [attr.aria-label]="mode() === 'grading' ? 'Grading mode (click for Research)' : 'Research mode (click for Grading)'"
              [title]="mode() === 'grading' ? 'Grading mode — isolated from Research library (click for Research)' : 'Research mode (click for Grading)'"
            >
              <span class="mono">{{ mode() === 'grading' ? 'G' : 'R' }}</span>
            </button>
          }
        </div>

        <nav class="rail-nav">
          @if (mode() === 'research') {
            <a routerLink="/desk" routerLinkActive="active" title="Desk" [attr.aria-label]="collapsed() ? 'Desk' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="2.5" width="5" height="5" rx="1" />
                <rect x="9" y="2.5" width="5" height="3.5" rx="1" />
                <rect x="9" y="8.5" width="5" height="5" rx="1" />
                <rect x="2" y="10" width="5" height="3.5" rx="1" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Desk</span>
                @if (deskBadgeCount() > 0) { <span class="nav-badge">{{ deskBadgeCount() }}</span> }
              }
            </a>

            <a routerLink="/sources" routerLinkActive="active" title="Sources" [attr.aria-label]="collapsed() ? 'Sources' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" />
                <path d="M9.5 2.5V6H13" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Sources</span>
                @if (sourcesCount() > 0) { <span class="nav-badge">{{ sourcesCount() }}</span> }
              }
            </a>

            <a routerLink="/collections" routerLinkActive="active" title="Collections" [attr.aria-label]="collapsed() ? 'Collections' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2 4a1 1 0 0 1 1-1h3.5l1.3 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4z" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Collections</span>
                @if (collectionsCount() > 0) { <span class="nav-badge">{{ collectionsCount() }}</span> }
              }
            </a>

            <a routerLink="/coding" routerLinkActive="active" title="Coding" [attr.aria-label]="collapsed() ? 'Coding' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2.5 3.5h5M5 3.5v9M5 8h4.5M5 12.5h4.5" />
                <rect x="9.5" y="6.5" width="4" height="3" rx="0.8" />
                <rect x="9.5" y="11" width="4" height="3" rx="0.8" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Coding</span>
                @if (codebooksCount() > 0) { <span class="nav-badge">{{ codebooksCount() }}</span> }
              }
            </a>

            <a routerLink="/synth" [class.active]="isSynthRoute()" title="Synth &amp; Notes" [attr.aria-label]="collapsed() ? 'Synth & Notes' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H6l-3.5 2v-9.5a1 1 0 0 1 1-1z" />
                <path d="M5.5 6.5h5M5.5 9h3" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Synth &amp; Notes</span>
              }
            </a>

            <a routerLink="/reviews" routerLinkActive="active" title="Reviews" [attr.aria-label]="collapsed() ? 'Reviews' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="2.5" width="12" height="11" rx="1" />
                <path d="M2 6h12M6.5 6v7.5" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Reviews</span>
                @if (reviewsCount() > 0) { <span class="nav-badge">{{ reviewsCount() }}</span> }
              }
            </a>

            <a routerLink="/knowledge" routerLinkActive="active" title="Knowledge" [attr.aria-label]="collapsed() ? 'Knowledge' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="4" cy="4.5" r="2" />
                <circle cx="12" cy="4.5" r="2" />
                <circle cx="8" cy="12" r="2" />
                <path d="M5.8 5.4L7 10.2M10.2 5.4L9 10.2" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Knowledge</span>
                @if (itemsCount() > 0) { <span class="nav-badge">{{ itemsCount() }}</span> }
              }
            </a>
          } @else {
            <a routerLink="/grading" routerLinkActive="active" [routerLinkActiveOptions]="{ exact: true }" title="Dossiers" [attr.aria-label]="collapsed() ? 'Dossiers' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 2.5h7l3 3v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" />
                <path d="M5 8.5l2 2 4-4" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Dossiers</span>
                @if (manuscriptsCount() > 0) { <span class="nav-badge">{{ manuscriptsCount() }}</span> }
              }
            </a>

            <a routerLink="/grading/rubrics" routerLinkActive="active" title="Rubrics" [attr.aria-label]="collapsed() ? 'Rubrics' : null">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2.5" y="2.5" width="11" height="11" rx="1" />
                <path d="M5 6h6M5 9h6M5 11.5h3.5" />
              </svg>
              @if (!collapsed()) {
                <span class="nav-label">Rubrics</span>
              }
            </a>
          }
        </nav>

        <div class="rail-foot">
          <button
            type="button"
            class="rail-btn"
            (click)="globalSearch.open()"
            [attr.aria-label]="collapsed() ? 'Search across library (' + searchEverywhereShortcut + ')' : null"
            [title]="'Search across library (' + searchEverywhereShortcut + ')'"
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
              <circle cx="7" cy="7" r="4.5" />
              <path d="M10.5 10.5L14 14" />
            </svg>
            @if (!collapsed()) {
              <span class="rail-btn-label">Search</span>
              <span class="rail-kbd mono">{{ searchShortcutBadge }}</span>
            }
          </button>

          <button
            type="button"
            class="rail-btn rail-status rail-status-btn"
            (click)="ws.openSettings('settings')"
            [attr.aria-label]="ws.online() ? 'Agent online — open Settings & Jobs' : 'Agent offline — open Settings & Jobs'"
            [title]="agentStatusTitle()"
          >
            <span class="agent-dot" [class.online]="ws.online()" aria-hidden="true"></span>
            @if (!collapsed()) {
              <span class="status-text">{{ ws.online() ? 'Agent online' : 'Agent offline' }}</span>
            }
          </button>

          <button
            type="button"
            class="rail-btn settings-jobs-btn"
            (click)="openSettingsOrJobs()"
            [attr.aria-label]="collapsed() ? settingsBtnLabel() : null"
            [title]="settingsBtnLabel()"
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6.6 1.8h2.8l.4 1.6c.4.1.8.3 1.2.6l1.5-.6 1.4 2.4-1.2 1.1c.1.4.1.8 0 1.2l1.2 1.1-1.4 2.4-1.5-.6c-.4.3-.8.5-1.2.6l-.4 1.6H6.6l-.4-1.6c-.4-.1-.8-.3-1.2-.6l-1.5.6-1.4-2.4 1.2-1.1a4.7 4.7 0 0 1 0-1.2L2.1 5.8l1.4-2.4 1.5.6c.4-.3.8-.5 1.2-.6l.4-1.6z" />
              <circle cx="8" cy="8" r="2.1" />
            </svg>
            @if (!collapsed()) {
              <span class="rail-btn-label">Settings &amp; Jobs</span>
            }
            @if (ws.runningJobCount() > 0) {
              <span class="job-pill running" [attr.aria-label]="ws.runningJobCount() + ' running'">
                <span class="job-spinner" aria-hidden="true"></span>
                <span>{{ ws.runningJobCount() }}</span>
              </span>
            } @else if (ws.unseenFailedCount() > 0) {
              <span class="job-pill failed" [attr.aria-label]="ws.unseenFailedCount() + ' failed'">! {{ ws.unseenFailedCount() }}</span>
            }
          </button>

          <button type="button" class="rail-btn" (click)="theme.cycle()" [attr.aria-label]="collapsed() ? 'Theme: ' + theme.label() : null" [title]="'Theme: ' + theme.label()">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              @if (theme.mode() === 'dark') {
                <path d="M12.5 9.8A5 5 0 1 1 6.2 3.5a4 4 0 0 0 6.3 6.3z" />
              } @else if (theme.mode() === 'light') {
                <circle cx="8" cy="8" r="2.8" />
                <path d="M8 2v1.5M8 12.5V14M2 8h1.5M12.5 8H14M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1" />
              } @else {
                <circle cx="8" cy="8" r="5.5" />
                <path d="M8 2.5v11" />
              }
            </svg>
            @if (!collapsed()) { <span>Theme: {{ theme.label() }}</span> }
          </button>
        </div>
      </aside>

      <div class="shell-body">
        @if (events.connectionLost()) {
          <div class="conn-strip" role="alert">
            <span>Connection to litdesk lost. Reconnecting automatically…</span>
            <button type="button" class="ghost sm" (click)="events.reconnect()">Retry</button>
          </div>
        }
        @if (hasPendingInput()) {
          <div class="waiting-strip" role="status">
            <span>Agent waiting for input ({{ pendingInputCount() }})</span>
            <a routerLink="/desk" class="waiting-link">Go to Desk →</a>
          </div>
        }
        <main class="shell-main">
          <router-outlet />
        </main>
      </div>
    </div>

    <lk-cite-modal />
    <lk-global-search-modal />
    <lk-settings-drawer />
    }

    @if (toast.toasts().length > 0) {
      <div class="toast-stack" aria-live="polite">
        @for (t of toast.toasts(); track t.id) {
          <button
            type="button"
            class="toast"
            [attr.data-kind]="t.kind"
            (click)="toast.dismiss(t.id)"
            title="Dismiss notification"
          >{{ t.message }}</button>
        }
      </div>
    }
  `,
  styles: [`
    .signed-out-page {
      height: 100vh;
      overflow-y: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2rem;
      background: var(--bg);
      color: var(--text);
    }
    .signed-out-card {
      max-width: 500px;
      width: 100%;
      padding: 2rem 2.15rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      display: flex;
      flex-direction: column;
      gap: 0.85rem;
    }
    .signed-out-brand {
      font-family: var(--font-read);
      font-size: 1.05rem;
      font-weight: 700;
      color: var(--muted);
      letter-spacing: -0.02em;
    }
    .signed-out-card h1 {
      margin: 0;
      font-family: var(--font-read);
      font-size: 1.45rem;
      line-height: 1.25;
    }
    .signed-out-copy {
      margin: 0;
      font-size: 0.94rem;
      line-height: 1.55;
      color: var(--text);
    }
    .signed-out-detail {
      margin: 0;
      font-size: 0.82rem;
    }
    .signed-out-actions {
      display: flex;
      gap: 0.5rem;
      padding-top: 0.35rem;
    }
    .conn-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.42rem 1.15rem;
      background: var(--danger-bg);
      color: var(--danger-fg);
      border-bottom: 1px solid var(--border);
      font-size: 0.84rem;
      font-weight: 550;
      gap: 0.75rem;
    }
    .app-shell {
      position: relative;
      display: grid;
      grid-template-columns: 220px minmax(0, 1fr);
      height: 100vh;
      overflow: hidden;
      transition: grid-template-columns 150ms ease;
    }
    .app-shell.collapsed {
      grid-template-columns: 58px minmax(0, 1fr);
    }
    .rail {
      background: var(--rail-bg);
      color: var(--rail-text);
      border-right: 1px solid var(--rail-border, transparent);
      display: flex;
      flex-direction: column;
      height: 100vh;
      padding: 0.75rem 0.6rem;
      user-select: none;
      overflow: hidden;
    }
    .rail-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.25rem 0.35rem 0.55rem;
      min-height: 36px;
    }
    .collapsed .rail-head { justify-content: center; padding-left: 0; padding-right: 0; }
    .brand {
      color: var(--rail-active-text, var(--rail-text));
      font-family: var(--font-read);
      font-size: 1.2rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      text-decoration: none;
    }
    .brand:hover { text-decoration: none; opacity: 0.88; }
    .rail-toggle {
      min-height: 28px;
      width: 28px;
      padding: 0;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--rail-muted);
    }
    .rail-toggle:hover { background: var(--rail-hover); color: var(--rail-text); }

    .mode-switch-wrap {
      padding: 0 0.15rem 0.65rem;
      margin-bottom: 0.55rem;
      border-bottom: 1px solid var(--rail-divider, rgba(255, 255, 255, 0.08));
    }
    .mode-switch {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 2px;
      padding: 2px;
      border-radius: var(--radius-sm);
      background: var(--rail-subtle-bg, rgba(255, 255, 255, 0.06));
    }
    .mode-switch button {
      min-height: 26px;
      padding: 0.2rem 0.4rem;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--rail-muted);
      font-size: 0.78rem;
      font-weight: 550;
    }
    .mode-switch button:hover { color: var(--rail-text); background: var(--rail-hover); }
    .mode-switch button.active {
      background: var(--rail-active);
      color: var(--rail-active-text, var(--rail-text));
    }

    .rail-nav {
      display: flex;
      flex-direction: column;
      gap: 2px;
      flex: 1 1 auto;
    }
    .rail-nav a {
      display: flex;
      align-items: center;
      gap: 0.65rem;
      padding: 0.5rem 0.65rem;
      border-radius: var(--radius-sm);
      color: var(--rail-text);
      font-size: 0.88rem;
      font-weight: 500;
      text-decoration: none;
      transition: background-color 110ms ease, color 110ms ease;
    }
    .collapsed .rail-nav a { justify-content: center; padding: 0.55rem 0; }
    .rail-nav a:hover { background: var(--rail-hover); text-decoration: none; }
    .rail-nav a.active { background: var(--rail-active); color: var(--rail-active-text, var(--rail-text)); font-weight: 600; }
    .nav-label { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .nav-badge {
      font-family: var(--font-mono);
      font-size: 0.7rem;
      padding: 0.05rem 0.4rem;
      border-radius: 999px;
      background: var(--rail-subtle-bg, var(--rail-hover));
      color: var(--rail-muted);
    }
    .rail-nav a:hover .nav-badge { color: var(--rail-text); }
    .rail-nav a.active .nav-badge { background: var(--rail-subtle-bg, rgba(255, 255, 255, 0.14)); color: var(--rail-active-text, var(--rail-text)); }
    .rail-kbd {
      margin-left: auto;
      font-size: 0.66rem;
      padding: 0.05rem 0.34rem;
      border-radius: 4px;
      background: var(--rail-subtle-bg, rgba(255, 255, 255, 0.08));
      color: var(--rail-muted);
    }
    .rail-btn:hover .rail-kbd { color: var(--rail-text); }
    .rail-foot {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding-top: 0.65rem;
      border-top: 1px solid var(--rail-divider, rgba(255, 255, 255, 0.08));
    }
    .rail-status-btn {
      font-size: 0.78rem;
      min-height: 28px;
      padding: 0.3rem 0.65rem;
    }
    .agent-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--warn-fg);
      flex: 0 0 auto;
    }
    .agent-dot.online { background: var(--ok-fg); }
    .rail-btn {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 0.6rem;
      width: 100%;
      min-height: 32px;
      padding: 0.4rem 0.65rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--rail-muted);
      font-size: 0.82rem;
      font-weight: 500;
    }
    .collapsed .rail-btn { justify-content: center; padding: 0.45rem 0; }
    .rail-btn:hover { background: var(--rail-hover); color: var(--rail-text); }
    .rail-btn.mode-mini-btn { justify-content: center; font-weight: 700; color: var(--rail-active-text, var(--rail-text)); background: var(--rail-active); }
    .rail-btn.mode-mini-btn:hover { background: var(--rail-hover); color: var(--rail-active-text, var(--rail-text)); }
    .rail-btn.mode-mini-btn.grading-active { background: var(--accent); color: var(--accent-ink); }
    .rail-btn.mode-mini-btn.grading-active:hover { background: var(--accent-hover); color: var(--accent-ink); }
    .rail-btn-label { flex: 1 1 auto; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .job-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      padding: 0.06rem 0.4rem;
      border-radius: 999px;
      font-family: var(--font-mono);
      font-size: 0.7rem;
      font-weight: 650;
      flex: 0 0 auto;
    }
    .job-pill.running {
      background: var(--rail-active);
      color: var(--rail-active-text, var(--rail-text));
    }
    .job-pill.failed {
      background: var(--danger);
      color: var(--accent-ink);
    }
    .collapsed .job-pill {
      position: absolute;
      top: 2px;
      right: 4px;
      padding: 0 0.28rem;
      font-size: 0.64rem;
    }
    .job-spinner {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      border: 1.5px solid var(--rail-divider, rgba(255, 255, 255, 0.35));
      border-top-color: var(--rail-active-text, var(--rail-text));
      animation: lk-rail-spin 0.85s linear infinite;
    }
    @keyframes lk-rail-spin {
      to { transform: rotate(360deg); }
    }
    .shell-body {
      display: flex;
      flex-direction: column;
      min-width: 0;
      height: 100vh;
      overflow: hidden;
    }
    .waiting-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.45rem 1.25rem;
      background: var(--warn-bg);
      color: var(--warn-fg);
      border-bottom: 1px solid var(--border);
      font-size: 0.84rem;
      font-weight: 550;
    }
    .waiting-link {
      color: var(--warn-fg);
      font-weight: 650;
      text-decoration: underline;
    }
    .shell-main {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      background: var(--bg);
    }
    .toast-stack {
      position: fixed;
      left: 50%;
      transform: translateX(-50%);
      bottom: 1.15rem;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.45rem;
      z-index: 120;
      pointer-events: none;
    }
    .toast {
      pointer-events: auto;
      padding: 0.55rem 0.9rem;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      box-shadow: var(--shadow-md);
      font-size: 0.84rem;
      font-weight: 400;
      text-align: left;
      white-space: normal;
      min-height: 0;
      cursor: pointer;
      max-width: 340px;
    }
    .toast[data-kind='success'] { border-color: var(--ok-fg); background: var(--ok-bg); color: var(--ok-fg); }
    .toast[data-kind='error'] { border-color: var(--danger); background: var(--danger-bg); color: var(--danger-fg); }
  `],
})
export class AppComponent {
  private readonly router = inject(Router);
  readonly api = inject(ApiService);
  readonly events = inject(EventsService);
  readonly globalSearch = inject(GlobalSearchService);
  readonly ws = inject(WorkspaceStateService);
  readonly theme = inject(ThemeService);
  readonly toast = inject(ToastService);

  readonly isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
  readonly searchShortcutBadge = this.isMac ? '⌘⇧F' : 'Ctrl+⇧F';
  readonly searchEverywhereShortcut = this.isMac ? '⌘⇧F' : 'Ctrl+Shift+F';
  readonly collapsed = signal<boolean>(readRailCollapsed());
  readonly currentUrl = signal<string>(this.router.url);
  readonly mode = signal<AppMode>(this.router.url.startsWith('/grading') ? 'grading' : 'research');
  readonly isSynthRoute = computed(() => {
    const u = this.currentUrl();
    return u === '/synth' || u.startsWith('/synth/') || u.startsWith('/synth?') || u === '/notes' || u.startsWith('/notes/') || u.startsWith('/notes?');
  });

  readonly openProposalsCount = computed(() => Number(this.ws.summary()?.['open_proposals'] ?? 0));
  readonly toCheckCount = computed(() => Number(this.ws.summary()?.['to_check'] ?? 0));
  readonly deskBadgeCount = computed(() => this.openProposalsCount() + this.toCheckCount());
  readonly sourcesCount = computed(() => Number(this.ws.summary()?.['sources'] ?? 0));
  readonly collectionsCount = computed(() => Number(this.ws.summary()?.['collections'] ?? 0));
  readonly codebooksCount = computed(() => Number(this.ws.summary()?.['codebooks'] ?? 0));
  readonly manuscriptsCount = computed(() => Number(this.ws.summary()?.['manuscripts'] ?? 0));
  readonly itemsCount = computed(() => Number(this.ws.summary()?.['items'] ?? 0));
  readonly reviewsCount = computed(() => Number(this.ws.summary()?.['reviews'] ?? 0));
  readonly pendingInputCount = computed(() => this.ws.permissions().length + this.ws.questions().length);
  readonly hasPendingInput = computed(() => this.pendingInputCount() > 0);
  readonly agentStatusTitle = computed(() => {
    if (this.ws.online()) return 'OpenCode connected';
    const err = this.ws.agentError();
    return err ? `OpenCode offline: ${err}` : 'OpenCode offline';
  });
  readonly settingsBtnLabel = computed(() => {
    const running = this.ws.runningJobCount();
    const failed = this.ws.unseenFailedCount();
    if (running > 0) return `Settings & Jobs (${running} running)`;
    if (failed > 0) return `Settings & Jobs (${failed} failed)`;
    return 'Settings & Jobs';
  });

  openSettingsOrJobs(): void {
    if (this.ws.runningJobCount() > 0 || this.ws.unseenFailedCount() > 0) {
      this.ws.openSettings('jobs');
    } else {
      this.ws.openSettings();
    }
  }

  constructor() {
    this.router.events
      .pipe(
        filter((ev): ev is NavigationEnd => ev instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe((ev) => {
        this.currentUrl.set(ev.urlAfterRedirects);
        const next: AppMode = ev.urlAfterRedirects.startsWith('/grading') ? 'grading' : 'research';
        if (this.mode() !== next) this.mode.set(next);
      });
  }

  setMode(next: AppMode): void {
    this.mode.set(next);
    if (next === 'grading' && !this.router.url.startsWith('/grading')) {
      void this.router.navigate(['/grading']);
    } else if (next === 'research' && this.router.url.startsWith('/grading')) {
      void this.router.navigate(['/desk']);
    }
  }

  reloadPage(): void {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  }

  toggleRail(): void {
    const next = !this.collapsed();
    this.collapsed.set(next);
    try {
      localStorage.setItem(RAIL_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }
}
