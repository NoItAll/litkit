import { Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { type ScopeState, hasAnyGradingScope, hasResearchScope } from '../core/chat-scope';
import { FocusTrapDirective } from '../core/focus-trap';

@Component({
  selector: 'lk-chat-scope-bar',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective],
  template: `
    <div class="context-bar" [class.split-stage]="splitStage()">
      <div class="scope-group">
        @if (mode() === 'grading') {
          @if (!hasGrading()) {
            <span class="muted-badge">No sources selected</span>
          } @else {
            @for (msRef of scope().manuscripts; track msRef) {
              <span class="ctx-chip ms-chip">
                <span class="ctx-kind">MS</span>
                <span>{{ manuscriptLabel()(msRef) }}</span>
                <button type="button" class="chip-x" (click)="removeManuscript.emit(msRef)" aria-label="Remove manuscript">×</button>
              </span>
            }
            @if (allResearchActive()) {
              <span class="ctx-chip">
                <span class="ctx-kind">Research</span>
                <span>All research</span>
                <button type="button" class="chip-x" (click)="toggleAllResearch.emit()" aria-label="Remove all research">×</button>
              </span>
            }
            @for (col of scope().collections; track col) {
              <span class="ctx-chip">
                <span class="ctx-kind">Col</span>
                <span>{{ col }}</span>
                <button type="button" class="chip-x" (click)="removeCollection.emit(col)" aria-label="Remove collection">×</button>
              </span>
            }
            @for (srcRef of scope().sources; track srcRef) {
              <span class="ctx-chip">
                <span>{{ sourceLabel()(srcRef) }}</span>
                <button type="button" class="chip-x" (click)="removeSource.emit(srcRef)" aria-label="Remove source">×</button>
              </span>
            }
            @for (clRef of scope().clusters; track clRef) {
              <span class="ctx-chip">
                <span class="ctx-kind">Cluster</span>
                <span>{{ clRef }}</span>
                <button type="button" class="chip-x" (click)="removeCluster.emit(clRef)" aria-label="Remove cluster">×</button>
              </span>
            }
            @for (stRef of scope().studies; track stRef) {
              <span class="ctx-chip">
                <span class="ctx-kind">Study</span>
                <span>{{ stRef }}</span>
                <button type="button" class="chip-x" (click)="removeStudy.emit(stRef)" aria-label="Remove study">×</button>
              </span>
            }
            @if (scope().review) {
              <span class="ctx-chip">
                <span class="ctx-kind">Review</span>
                <span>{{ scope().review }}</span>
                <button type="button" class="chip-x" (click)="clearReview.emit()" aria-label="Remove review">×</button>
              </span>
            }
          }
        } @else {
          @if (!hasResearch()) {
            <span class="muted-badge">All sources</span>
          } @else {
            @for (col of scope().collections; track col) {
              <span class="ctx-chip">
                <span class="ctx-kind">Col</span>
                <span>{{ col }}</span>
                <button type="button" class="chip-x" (click)="removeCollection.emit(col)" aria-label="Remove collection">×</button>
              </span>
            }
            @for (srcRef of scope().sources; track srcRef) {
              <span class="ctx-chip">
                <span>{{ sourceLabel()(srcRef) }}</span>
                <button type="button" class="chip-x" (click)="removeSource.emit(srcRef)" aria-label="Remove source">×</button>
              </span>
            }
            @for (clRef of scope().clusters; track clRef) {
              <span class="ctx-chip">
                <span class="ctx-kind">Cluster</span>
                <span>{{ clRef }}</span>
                <button type="button" class="chip-x" (click)="removeCluster.emit(clRef)" aria-label="Remove cluster">×</button>
              </span>
            }
            @for (cbRef of scope().codebooks; track cbRef) {
              <span class="ctx-chip">
                <span class="ctx-kind">Codebook</span>
                <span>{{ cbRef }}</span>
                <button type="button" class="chip-x" (click)="removeCodebook.emit(cbRef)" aria-label="Remove codebook">×</button>
              </span>
            }
            @for (stRef of scope().studies; track stRef) {
              <span class="ctx-chip">
                <span class="ctx-kind">Study</span>
                <span>{{ stRef }}</span>
                <button type="button" class="chip-x" (click)="removeStudy.emit(stRef)" aria-label="Remove study">×</button>
              </span>
            }
            @if (scope().review) {
              <span class="ctx-chip">
                <span class="ctx-kind">Review</span>
                <span>{{ scope().review }}</span>
                <button type="button" class="chip-x" (click)="clearReview.emit()" aria-label="Remove review">×</button>
              </span>
            }
          }
        }

        <div class="popover-wrap scope-popover-wrap">
          <button type="button" class="pill" [class.active]="scopePopoverOpen()" (click)="toggleScopePopover.emit($event)">
            + Scope
          </button>

          @if (scopePopoverOpen()) {
            <div
              class="popover-panel"
              lkFocusTrap
              [trapEscape]="true"
              (escapeClose)="closeScopePopover.emit()"
              (click)="$event.stopPropagation()"
            >
              <div class="popover-head">
                <input
                  type="search"
                  [ngModel]="scopeSearch()"
                  (ngModelChange)="scopeSearchChange.emit($event)"
                  name="scopeSearch"
                  [placeholder]="mode() === 'grading'
                    ? 'Filter manuscripts, collections, research sources…'
                    : 'Filter collections, sources, clusters, reviews…'"
                  class="popover-search"
                  data-autofocus
                />
                @if (mode() === 'grading') {
                  <button
                    type="button"
                    class="pill pop-head-pill"
                    [class.active]="allResearchActive()"
                    (click)="toggleAllResearch.emit()"
                    title="Include all Research library sources in comparison scope"
                  >
                    All research
                  </button>
                  @if (hasGrading()) {
                    <button type="button" class="ghost sm" (click)="clearAllScope.emit()">Clear</button>
                  }
                } @else if (hasResearch()) {
                  <button type="button" class="ghost sm" (click)="clearAllScope.emit()">All sources</button>
                }
              </div>

              <div class="popover-body">
                @if (mode() === 'grading') {
                  @if (manuscripts().length > 0) {
                    <div class="pop-section">
                      <div class="pop-label">Manuscripts</div>
                      @for (m of manuscripts(); track manuscriptTrackKey(m)) {
                        <button
                          type="button"
                          class="pop-option"
                          [class.selected]="isManuscriptInScope()(m)"
                          (click)="toggleManuscript.emit(m)"
                        >
                          <span class="pop-check">{{ isManuscriptInScope()(m) ? '✓' : '' }}</span>
                          <span class="pop-main">
                            <span class="pop-text">{{ m['title'] || m['slug'] }}</span>
                            @if (manuscriptMeta(m); as sub) {
                              <span class="pop-sub muted">{{ sub }}</span>
                            }
                          </span>
                        </button>
                      }
                    </div>
                  } @else if (!scopeSearch().trim()) {
                    <div class="pop-section">
                      <div class="pop-label">Manuscripts</div>
                      <div class="pop-empty-inline muted">No manuscripts uploaded yet.</div>
                    </div>
                  }
                }

                @if (collections().length > 0) {
                  <div class="pop-section">
                    <div class="pop-label">Collections</div>
                    @for (c of collections(); track c['id']) {
                      <button
                        type="button"
                        class="pop-option"
                        [class.selected]="scope().collections.includes(String(c['name']))"
                        (click)="toggleCollection.emit(String(c['name']))"
                      >
                        <span class="pop-check">{{ scope().collections.includes(String(c['name'])) ? '✓' : '' }}</span>
                        <span class="pop-text">{{ c['path'] || c['name'] }}</span>
                      </button>
                    }
                  </div>
                }

                @if (papers().length > 0) {
                  <div class="pop-section">
                    <div class="pop-label">{{ mode() === 'grading' ? 'Research Sources' : 'Sources' }}</div>
                    @for (p of papers(); track p['id']) {
                      <button
                        type="button"
                        class="pop-option"
                        [class.selected]="isPaperInScope()(p)"
                        (click)="toggleSource.emit(p)"
                      >
                        <span class="pop-check">{{ isPaperInScope()(p) ? '✓' : '' }}</span>
                        <span class="pop-text">{{ p['title'] || p['slug'] }}</span>
                      </button>
                    }
                  </div>
                }

                @if (mode() === 'synth' && codebooks().length > 0) {
                  <div class="pop-section">
                    <div class="pop-label">Codebooks</div>
                    @for (cb of codebooks(); track cb['id']) {
                      <button
                        type="button"
                        class="pop-option"
                        [class.selected]="scope().codebooks.includes(String(cb['slug']))"
                        (click)="toggleCodebook.emit(String(cb['slug']))"
                      >
                        <span class="pop-check">{{ scope().codebooks.includes(String(cb['slug'])) ? '✓' : '' }}</span>
                        <span class="pop-text">{{ cb['title'] || cb['slug'] }}</span>
                      </button>
                    }
                  </div>
                }

                @if (mode() === 'grading' && reviews().length > 0) {
                  <div class="pop-section">
                    <div class="pop-label">Reviews</div>
                    @for (rv of reviews(); track rv['id']) {
                      <button
                        type="button"
                        class="pop-option"
                        [class.selected]="scope().review === String(rv['slug'])"
                        (click)="toggleReview.emit(String(rv['slug']))"
                      >
                        <span class="pop-check">{{ scope().review === String(rv['slug']) ? '✓' : '' }}</span>
                        <span class="pop-text">{{ rv['title'] || rv['slug'] }}</span>
                      </button>
                    }
                  </div>
                }

                @if (studies().length > 0) {
                  <div class="pop-section">
                    <div class="pop-label">Studies</div>
                    @for (st of studies(); track st['id']) {
                      <button
                        type="button"
                        class="pop-option"
                        [class.selected]="scope().studies.includes(String(st['name']))"
                        (click)="toggleStudy.emit(String(st['name']))"
                      >
                        <span class="pop-check">{{ scope().studies.includes(String(st['name'])) ? '✓' : '' }}</span>
                        <span class="pop-text">{{ st['name'] }}</span>
                      </button>
                    }
                  </div>
                }

                @if (clusters().length > 0) {
                  <div class="pop-section">
                    <div class="pop-label">Clusters</div>
                    @for (cl of clusters(); track cl['id']) {
                      <button
                        type="button"
                        class="pop-option"
                        [class.selected]="scope().clusters.includes(String(cl['slug']))"
                        (click)="toggleCluster.emit(String(cl['slug']))"
                      >
                        <span class="pop-check">{{ scope().clusters.includes(String(cl['slug'])) ? '✓' : '' }}</span>
                        <span class="pop-text">{{ cl['title'] || cl['slug'] }}</span>
                      </button>
                    }
                  </div>
                }

                @if (mode() === 'synth' && reviews().length > 0) {
                  <div class="pop-section">
                    <div class="pop-label">Reviews</div>
                    @for (rv of reviews(); track rv['id']) {
                      <button
                        type="button"
                        class="pop-option"
                        [class.selected]="scope().review === String(rv['slug'])"
                        (click)="toggleReview.emit(String(rv['slug']))"
                      >
                        <span class="pop-check">{{ scope().review === String(rv['slug']) ? '✓' : '' }}</span>
                        <span class="pop-text">{{ rv['title'] || rv['slug'] }}</span>
                      </button>
                    }
                  </div>
                }

                @if (!hasAnyScopeOptions()) {
                  <div class="pop-empty muted">No matching items.</div>
                }
              </div>
            </div>
          }
        </div>
      </div>

      <span class="bar-sep" aria-hidden="true"></span>

      <div class="notes-group">
        @if (primaryNote(); as pn) {
          <span class="ctx-chip note-chip">
            <span class="ctx-kind">Note</span>
            <button type="button" class="chip-open-btn" (click)="openNote.emit(String(pn['slug']))" title="Open note beside chat">
              {{ pn['title'] || pn['slug'] }}
            </button>
            <button type="button" class="chip-x" (click)="detachPrimaryNote.emit()" aria-label="Detach note">×</button>
          </span>
        }

        @for (en of extraAttachedNotes(); track en['id']) {
          <span class="ctx-chip note-chip">
            <span class="ctx-kind">Note</span>
            <button type="button" class="chip-open-btn" (click)="openNote.emit(String(en['slug']))" title="Open note beside chat">
              {{ en['title'] || en['slug'] }}
            </button>
            <button
              type="button"
              class="chip-x"
              (click)="detachExtraNote.emit({ id: String(en['id']), slug: String(en['slug']) })"
              aria-label="Detach note"
            >
              ×
            </button>
          </span>
        }

        <div class="popover-wrap note-popover-wrap">
          <button type="button" class="pill" [class.active]="notePopoverOpen()" (click)="toggleNotePopover.emit($event)">
            + Attach Note
          </button>

          @if (notePopoverOpen()) {
            <div
              class="popover-panel"
              lkFocusTrap
              [trapEscape]="true"
              (escapeClose)="closeNotePopover.emit()"
              (click)="$event.stopPropagation()"
            >
              <div class="popover-head">
                <input
                  type="search"
                  [ngModel]="attachNoteSearch()"
                  (ngModelChange)="attachNoteSearchChange.emit($event)"
                  name="attachNoteSearch"
                  [placeholder]="mode() === 'grading' ? 'Search grading notes…' : 'Search personal notes…'"
                  class="popover-search"
                  data-autofocus
                />
              </div>

              <div class="popover-body">
                @if (attachableNotes().length === 0) {
                  <div class="pop-empty muted">
                    {{ mode() === 'grading' ? 'No grading notes found.' : 'No personal notes found.' }}
                  </div>
                } @else {
                  @for (n of attachableNotes(); track n['id']) {
                    <button
                      type="button"
                      class="pop-option"
                      [class.selected]="isNoteAttached()(n)"
                      (click)="toggleNote.emit(n)"
                    >
                      <span class="pop-check">{{ isNoteAttached()(n) ? '✓' : '' }}</span>
                      <span class="pop-text">{{ n['title'] || n['slug'] }}</span>
                    </button>
                  }
                }
              </div>
            </div>
          }
        </div>
      </div>
    </div>
  `,
  styles: [`
    :host { display: block; }
    .context-bar {
      position: relative;
      display: flex;
      align-items: center;
      gap: 0.45rem;
      padding: 0.45rem 0.85rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .scope-group, .notes-group { display: inline-flex; align-items: center; gap: 0.32rem; flex-wrap: wrap; }
    .bar-sep { width: 1px; height: 16px; background: var(--border); margin: 0 0.1rem; }
    .muted-badge {
      display: inline-flex;
      align-items: center;
      padding: 0.12rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .ctx-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.26rem;
      padding: 0.1rem 0.42rem 0.1rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 520;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
      max-width: 210px;
    }
    .ctx-chip > span:not(.ctx-kind) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ms-chip {
      background: var(--ai-bg);
      border-color: var(--border);
      color: var(--ai-fg);
    }
    .ms-chip .ctx-kind { color: var(--ai-fg); opacity: 0.82; }
    .note-chip { background: var(--accent-soft); border-color: var(--border); color: var(--accent); }
    .chip-open-btn {
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: pointer;
    }
    .chip-open-btn:hover { text-decoration: underline; }
    .ctx-kind {
      font-size: 0.67rem;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--muted);
      font-weight: 650;
    }
    .note-chip .ctx-kind { color: var(--accent); opacity: 0.8; }

    .popover-wrap { position: relative; display: inline-block; }
    .popover-panel {
      position: absolute;
      left: 0;
      top: calc(100% + 5px);
      width: 320px;
      max-width: calc(100vw - 2rem);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 60;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .context-bar.split-stage .popover-wrap { position: static; }
    .context-bar.split-stage .popover-panel {
      left: 0.65rem;
      right: 0.65rem;
      top: calc(100% + 4px);
      width: auto;
      max-width: min(340px, calc(100% - 1.3rem));
    }
    .popover-head {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.5rem;
      border-bottom: 1px solid var(--border);
      background: var(--bg);
      flex-wrap: wrap;
    }
    .popover-search { flex: 1 1 130px; min-height: 28px; font-size: 0.82rem; }
    .pop-head-pill { font-size: 0.72rem; padding: 0.08rem 0.42rem; min-height: 24px; white-space: nowrap; }
    .popover-body {
      max-height: 300px;
      overflow-y: auto;
      padding: 0.35rem;
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .pop-section { display: flex; flex-direction: column; gap: 2px; }
    .pop-label {
      font-size: 0.7rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      padding: 0.25rem 0.45rem 0.1rem;
    }
    .pop-option {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 0.45rem;
      width: 100%;
      min-height: 28px;
      padding: 0.25rem 0.5rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      font-size: 0.82rem;
      font-weight: 450;
      text-align: left;
      white-space: normal;
    }
    .pop-option:hover { background: var(--hover); }
    .pop-option.selected { background: var(--accent-soft); color: var(--accent); font-weight: 560; }
    .pop-check { width: 14px; flex: 0 0 14px; font-weight: 700; }
    .pop-main { display: flex; flex-direction: column; min-width: 0; }
    .pop-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pop-sub { font-size: 0.71rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 420; }
    .pop-empty { padding: 0.8rem 0.5rem; text-align: center; font-size: 0.82rem; }
    .pop-empty-inline { padding: 0.28rem 0.5rem 0.35rem; font-size: 0.76rem; }
  `],
})
export class ChatScopeBarComponent {
  readonly String = String;

  readonly mode = input<'synth' | 'grading'>('synth');
  readonly splitStage = input<boolean>(false);
  readonly scope = input.required<ScopeState>();
  readonly scopePopoverOpen = input<boolean>(false);
  readonly notePopoverOpen = input<boolean>(false);
  readonly scopeSearch = input<string>('');
  readonly attachNoteSearch = input<string>('');
  readonly manuscripts = input<Record<string, unknown>[]>([]);
  readonly collections = input<Record<string, unknown>[]>([]);
  readonly papers = input<Record<string, unknown>[]>([]);
  readonly codebooks = input<Record<string, unknown>[]>([]);
  readonly studies = input<Record<string, unknown>[]>([]);
  readonly clusters = input<Record<string, unknown>[]>([]);
  readonly reviews = input<Record<string, unknown>[]>([]);
  readonly primaryNote = input<Record<string, unknown> | null>(null);
  readonly extraAttachedNotes = input<Record<string, unknown>[]>([]);
  readonly attachableNotes = input<Record<string, unknown>[]>([]);
  readonly sourceLabel = input<(ref: string) => string>((ref) => ref);
  readonly manuscriptLabel = input<(ref: string) => string>((ref) => ref);
  readonly isPaperInScope = input<(p: Record<string, unknown>) => boolean>(() => false);
  readonly isManuscriptInScope = input<(m: Record<string, unknown>) => boolean>(() => false);
  readonly isNoteAttached = input<(n: Record<string, unknown>) => boolean>(() => false);

  readonly toggleScopePopover = output<Event>();
  readonly closeScopePopover = output<void>();
  readonly scopeSearchChange = output<string>();
  readonly toggleNotePopover = output<Event>();
  readonly closeNotePopover = output<void>();
  readonly attachNoteSearchChange = output<string>();
  readonly toggleManuscript = output<Record<string, unknown>>();
  readonly removeManuscript = output<string>();
  readonly toggleAllResearch = output<void>();
  readonly clearAllScope = output<void>();
  readonly toggleCollection = output<string>();
  readonly removeCollection = output<string>();
  readonly toggleSource = output<Record<string, unknown>>();
  readonly removeSource = output<string>();
  readonly toggleCodebook = output<string>();
  readonly removeCodebook = output<string>();
  readonly toggleStudy = output<string>();
  readonly removeStudy = output<string>();
  readonly toggleCluster = output<string>();
  readonly removeCluster = output<string>();
  readonly toggleReview = output<string>();
  readonly clearReview = output<void>();
  readonly openNote = output<string>();
  readonly toggleNote = output<Record<string, unknown>>();
  readonly detachPrimaryNote = output<void>();
  readonly detachExtraNote = output<{ id: string; slug: string }>();

  readonly hasResearch = computed(() => hasResearchScope(this.scope()));
  readonly hasGrading = computed(() => hasAnyGradingScope(this.scope()));
  readonly allResearchActive = computed(() => this.scope().search_library && !this.hasResearch());

  readonly hasAnyScopeOptions = computed(() => {
    const isGrading = this.mode() === 'grading';
    if (isGrading && (this.manuscripts().length > 0 || !this.scopeSearch().trim())) return true;
    if (this.collections().length > 0) return true;
    if (this.papers().length > 0) return true;
    if (!isGrading && this.codebooks().length > 0) return true;
    if (this.studies().length > 0) return true;
    if (this.clusters().length > 0) return true;
    if (this.reviews().length > 0) return true;
    return false;
  });

  manuscriptTrackKey(m: Record<string, unknown>): string {
    return String(m['source_id'] || m['id'] || m['slug'] || '');
  }

  manuscriptMeta(m: Record<string, unknown>): string {
    const parts: string[] = [];
    const docType = String(m['doc_type'] ?? '').trim();
    if (docType) parts.push(docType.replace(/_/g, ' '));
    const draft = String(m['draft_label'] ?? '').trim();
    if (draft) parts.push(draft);
    return parts.join(' · ');
  }
}
