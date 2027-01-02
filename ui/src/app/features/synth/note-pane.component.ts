import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import { FocusTrapDirective } from '../../core/focus-trap';
import { NoteFolderNode } from '../../core/note-tree';
import { replaceTodoFenceInMarkdown } from '../../core/todo-block';
import { ToastService } from '../../core/toast.service';
import { extractError, slugify } from '../../core/ui-utils';
import { UnsavedNotesService } from '../../core/unsaved-notes.service';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { NoteEditorComponent } from '../../shared/note-editor.component';
import { NoteVersionsPanelComponent } from '../../shared/note-versions-panel.component';
import { SafeMarkdownComponent } from '../../shared/safe-markdown.component';
import { NoteHeaderBarComponent } from './note-header-bar.component';
import {
  type MarkReceipt,
  NoteMarksPanelComponent,
  extractMarkReceipts,
  formatMarkEvidenceSummary,
  formatMarkLabel,
  isClaimExtractable,
  markStatus,
} from './note-marks-panel.component';

export type EditorView = 'live' | 'split' | 'source' | 'preview';

export function resolveNoteEditorMode(view: EditorView): 'live' | 'source' {
  return view === 'live' ? 'live' : 'source';
}

interface OutgoingNoteLink {
  target: string;
  kind: string;
  id: string;
  ref: string;
  label: string;
}

interface NoteBacklink {
  id: string;
  slug: string;
  title: string;
  updated_at: string;
}

export interface NoteDevilEvent {
  slug: string;
  statement: string;
  linkedSourceIds: string[];
  projectId: string;
}

@Component({
  selector: 'lk-note-pane',
  standalone: true,
  imports: [
    FormsModule,
    SafeMarkdownComponent,
    NoteEditorComponent,
    NoteVersionsPanelComponent,
    FocusTrapDirective,
    NoteHeaderBarComponent,
    NoteMarksPanelComponent,
  ],
  template: `
    <div class="note-pane-root" [class.compact-mode]="compact()">
      @if (activeNote() || noteDeletedElsewhere()) {
        <lk-note-header-bar
          [compact]="compact()"
          [scope]="scope()"
          [activeNote]="activeNote()"
          [noteSlug]="noteSlug()"
          [editTitle]="editTitle()"
          [approvingNote]="approvingNote()"
          [includeInEvidence]="includeInEvidence()"
          [togglingEvidence]="togglingEvidence()"
          [noteDeletedElsewhere]="noteDeletedElsewhere()"
          [saveConflict]="saveConflict()"
          [saveError]="saveError()"
          [saving]="saving()"
          [dirty]="dirty()"
          [folders]="folders()"
          [projects]="projects()"
          [editorView]="editorView()"
          [saveVersionOpen]="saveVersionOpen()"
          [newVersionName]="newVersionName"
          [newVersionDesc]="newVersionDesc"
          [savingVersion]="savingVersion()"
          [versionCount]="activeVersionCount()"
          [pointChecking]="pointChecking()"
          [online]="ws.online()"
          [overflowOpen]="overflowOpen()"
          [exportUrl]="noteExportUrl()"
          [confirmDeleteNote]="confirmDeleteNote()"
          [deletingNote]="deletingNote()"
          (titleChange)="onTitleChange($event)"
          (titleFocus)="onTitleFocus()"
          (titleBlur)="onTitleBlur()"
          (editorKeydown)="onEditorKeydown($event)"
          (approveNote)="approveActiveNote()"
          (toggleEvidence)="toggleIncludeInEvidence($event)"
          (retrySave)="saveNow({ silent: false })"
          (assignNoteFolder)="assignNoteFolder($event.folderId, $event.selectEl)"
          (assignNoteProject)="assignNoteProject($event.projectId, $event.selectEl)"
          (editorViewChange)="editorView.set($event)"
          (toggleSaveVersion)="toggleSaveVersion($event)"
          (closeSaveVersion)="closeSaveVersion()"
          (newVersionNameChange)="newVersionName = $event"
          (newVersionDescChange)="newVersionDesc = $event"
          (submitSaveVersion)="submitSaveVersion()"
          (openVersions)="openVersionsPanel()"
          (runPointCheck)="runPointCheck()"
          (toggleOverflow)="toggleOverflow($event)"
          (closeOverflow)="closeOverflow()"
          (copyMarkdown)="copyNoteMarkdown()"
          (confirmDeleteChange)="confirmDeleteNote.set($event)"
          (deleteNote)="deleteActiveNote()"
        />

        @if (noteDeletedElsewhere()) {
          <div class="note-status-banner deleted-banner" role="alert">
            <div class="banner-text">
              <strong>This note was deleted elsewhere.</strong>
              <span>Your local text is still preserved here — restore it to save again or close it.</span>
            </div>
            <div class="banner-actions">
              <button type="button" class="primary sm" [disabled]="saving()" (click)="restoreDeletedNote()">
                Restore it
              </button>
              <button type="button" class="ghost sm" (click)="closeDeletedNote()">Close</button>
            </div>
          </div>
        } @else if (saveConflict()) {
          <div class="note-status-banner conflict-banner" role="alert">
            <div class="banner-text">
              <strong>This note was modified in another window.</strong>
              <span>Choose whether to keep your version, load the newer server version, or keep both.</span>
            </div>
            <div class="banner-actions">
              <button type="button" class="primary sm" [disabled]="resolvingConflict()" (click)="resolveConflictKeepMine()">
                Keep mine
              </button>
              <button type="button" class="sm" [disabled]="resolvingConflict()" (click)="resolveConflictUseTheirs()">
                Use theirs
              </button>
              <button type="button" class="sm" [disabled]="resolvingConflict()" (click)="resolveConflictKeepBoth()">
                Keep both
              </button>
            </div>
          </div>
        }

        @if (outgoingLinks().length > 0 || backlinks().length > 0) {
          <div class="linked-strip" aria-label="Note references and backlinks">
            @if (outgoingLinks().length > 0) {
              <span class="linked-label">References</span>
              <div class="linked-chips">
                @for (lnk of outgoingLinks(); track lnk.target) {
                  <button
                    type="button"
                    class="paper-chip ref-link-chip"
                    (click)="citeModal.openTarget(lnk.target, { scope: scope() })"
                    [title]="lnk.kind + ': ' + lnk.label"
                  >
                    <span class="chip-kind-dot" [attr.data-kind]="lnk.kind"></span>
                    <span class="paper-chip-title">{{ lnk.label }}</span>
                  </button>
                }
              </div>
            }
            @if (backlinks().length > 0) {
              <span class="linked-label backlinks-lbl">Backlinks</span>
              <div class="linked-chips">
                @for (bl of backlinks(); track bl.id) {
                  <button
                    type="button"
                    class="paper-chip ref-link-chip"
                    (click)="citeModal.openNote(bl.slug, { scope: scope() })"
                    [title]="'Referenced by note: ' + bl.title"
                  >
                    <span class="chip-kind-dot" data-kind="note"></span>
                    <span class="paper-chip-title">{{ bl.title }}</span>
                  </button>
                }
              </div>
            }
          </div>
        }

        <div class="canvas-scroll">
          <div
            class="editor-stage"
            [class.split-mode]="editorView() === 'split'"
            [class.preview-mode]="editorView() === 'preview'"
          >
            <div class="pane edit-pane" [class.pane-hidden]="editorView() === 'preview'">
              <lk-note-editor
                [docKey]="noteSlug()"
                [value]="editBody()"
                [mode]="resolveEditorMode(editorView())"
                [scope]="scope()"
                [notes]="notes()"
                [folders]="folders()"
                [beforeTodoToggle]="beforeTodoToggleBound"
                [afterTodoToggle]="afterTodoToggleBound"
                (valueChange)="onBodyChange($event)"
                (blurSave)="flushAutoSave()"
                (manualSave)="saveNow({ silent: false })"
              />
            </div>

            @if (editorView() === 'preview' || editorView() === 'split') {
              <div class="pane preview-pane">
                <article class="preview-reading prose">
                  @if (editBody().trim()) {
                    <lk-safe-markdown
                      [markdown]="editBody()"
                      [drawings]="true"
                      [noteScope]="scope()"
                      [beforeTodoToggle]="beforeTodoToggleBound"
                      [afterTodoToggle]="afterTodoToggleBound"
                      (todoBlockChange)="onTodoBlockChange($event)"
                    />
                  } @else if (editorView() === 'split') {
                    <p class="muted">Nothing written yet. Start typing in the Markdown source pane.</p>
                  } @else {
                    <p class="muted">Nothing written yet. Switch to Live or Source to start drafting.</p>
                  }
                </article>
              </div>
            }
          </div>

          @if (activeMarks().length > 0) {
            <lk-note-marks-panel
              [marks]="activeMarks()"
              [markCounts]="markCounts()"
              [collapsed]="marksCollapsed()"
              [activeMarkForm]="activeMarkForm()"
              [markFormStatement]="markFormStatement"
              [markFormContext]="markFormContext"
              [markFormBusy]="markFormBusy()"
              [createdFromMark]="createdFromMark()"
              (toggleCollapsed)="marksCollapsed.set(!marksCollapsed())"
              (openReceipt)="openReceipt($event)"
              (openExtractForm)="openExtractForm($event.index, $event.mark)"
              (openQuestionForm)="openQuestionForm($event.index, $event.mark)"
              (openDevilsAdvocate)="openDevilsAdvocate($event)"
              (closeMarkForm)="closeMarkForm()"
              (markFormStatementChange)="markFormStatement = $event"
              (markFormContextChange)="markFormContext = $event"
              (submitExtractedClaim)="submitExtractedClaim($event.index, $event.mark)"
              (submitProposedQuestion)="submitProposedQuestion($event)"
            />
          }
        </div>
      } @else {
        <div class="empty-canvas">
          <div class="empty-editorial">
            @if (notesLoadError()) {
              <h1>Could not load notes</h1>
              <p class="prose muted">{{ notesLoadError() }}</p>
              <button type="button" class="primary" (click)="retryLoadNotes.emit()">Retry</button>
            } @else {
              @if (missingNoteSlug()) {
                <h1>Note not found</h1>
                <p class="prose muted">
                  The note <code class="mono">{{ missingNoteSlug() }}</code> no longer exists or could not be found.
                </p>
                <div class="row empty-actions">
                  @if (notes().length > 0) {
                    <button type="button" class="primary" (click)="openAvailableNote.emit()">Open notes</button>
                  }
                  <button type="button" (click)="creatingNote.set(true)">+ Create a new note</button>
                </div>
              } @else if (activeProjectId() && notes().length > 0) {
                <h1>No notes in this project yet</h1>
                <p class="prose muted">
                  Create a note in this project, or switch back to all workspace notes.
                </p>
                @if (!creatingNote()) {
                  <div class="row empty-actions">
                    <button type="button" class="primary" (click)="creatingNote.set(true)">
                      + Create note in project
                    </button>
                    <button type="button" (click)="showAllNotes.emit()">Show all notes</button>
                  </div>
                }
              } @else if (scope() === 'grading') {
                <h1>Your grading notes</h1>
                <p class="prose muted">
                  Write Markdown notes for grading, rubrics, and cohort feedback, link other grading notes with
                  <code class="mono">[[notes/slug]]</code>, track TODOs, and save named versions. Grading notes stay
                  strictly isolated from your Research library.
                </p>
                @if (!creatingNote()) {
                  <button type="button" class="primary" (click)="creatingNote.set(true)">
                    + Create your first note
                  </button>
                }
              } @else {
                <h1>Your research notes</h1>
                <p class="prose muted">
                  Write Markdown thought files, connect sources with <code class="mono">[[slug]]</code> wikilinks,
                  point-check claims against your library, and spar directly beside your notes in Synth. Personal
                  notes are always yours — never treated as evidence.
                </p>
                @if (!creatingNote()) {
                  <button type="button" class="primary" (click)="creatingNote.set(true)">
                    + Create your first note
                  </button>
                }
              }

              @if (creatingNote()) {
                <form
                  class="empty-create-form"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="creatingNote.set(false)"
                  (ngSubmit)="createFirstNote()"
                >
                  <input
                    type="text"
                    [(ngModel)]="firstNoteTitle"
                    name="firstNoteTitle"
                    placeholder="Give your note a title…"
                    class="grow"
                    data-autofocus
                  />
                  <button type="submit" class="primary" [disabled]="!firstNoteTitle.trim() || creatingBusy()">
                    {{ creatingBusy() ? 'Creating…' : 'Create' }}
                  </button>
                </form>
              }
            }
          </div>
        </div>
      }
    </div>

    @if (versionsOpen() && noteSlug()) {
      <lk-note-versions-panel
        [noteSlug]="noteSlug()"
        [noteTitle]="editTitle()"
        [currentBody]="editBody()"
        [scope]="scope()"
        (closed)="versionsOpen.set(false)"
        (versionsChanged)="activeVersionCountOverride.set($event)"
        (restored)="onVersionRestored($event)"
      />
    }
  `,
  styles: [`
    :host { display: flex; flex-direction: column; height: 100%; min-width: 0; min-height: 0; }
    .note-pane-root {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      background: var(--bg);
    }
    .note-status-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      flex-wrap: wrap;
      padding: 0.55rem 1.05rem;
      border-bottom: 1px solid var(--border);
      font-size: 0.82rem;
    }
    .conflict-banner { background: var(--warn-bg); color: var(--warn-fg); }
    .deleted-banner { background: var(--danger-bg); color: var(--danger-fg); }
    .banner-text { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.4rem; }
    .banner-actions { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }

    .linked-strip {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      padding: 0.38rem 1.05rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .linked-label {
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .backlinks-lbl { margin-left: 0.4rem; }
    .linked-chips { display: flex; flex-wrap: wrap; gap: 0.32rem; }
    .paper-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      padding: 0.1rem 0.5rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.76rem;
      max-width: 240px;
      min-height: 24px;
      cursor: pointer;
    }
    .paper-chip:hover { border-color: var(--accent); color: var(--accent); }
    .paper-chip-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chip-kind-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex: 0 0 auto; }
    .chip-kind-dot[data-kind='source'] { background: var(--accent); }
    .chip-kind-dot[data-kind='note'] { background: var(--ok-fg); }
    .chip-kind-dot[data-kind='item'], .chip-kind-dot[data-kind='quote'] { background: var(--stale-fg); }
    .chip-kind-dot[data-kind='collection'], .chip-kind-dot[data-kind='review'], .chip-kind-dot[data-kind='viz'], .chip-kind-dot[data-kind='map'], .chip-kind-dot[data-kind='compare'] { background: var(--warn-fg); }

    .canvas-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }
    .editor-stage {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      min-height: 360px;
      width: 100%;
    }
    .editor-stage.preview-mode,
    .editor-stage.split-mode { flex: 1 0 auto; }
    .editor-stage.split-mode { display: grid; grid-template-columns: 1fr 1fr; align-items: stretch; }
    .pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; width: 100%; }
    .pane.pane-hidden { display: none; }
    .edit-pane { background: var(--surface); flex: 1 1 auto; }
    .split-mode .edit-pane { border-right: 1px solid var(--border); }
    .preview-pane { background: var(--bg); flex: 1 1 auto; padding: 1.25rem 1.75rem 2.25rem; }
    .split-mode .preview-pane { padding: 1.15rem 1.45rem 1.75rem; }
    .preview-reading { width: 100%; max-width: none; margin: 0; }

    .empty-actions { gap: 0.5rem; flex-wrap: wrap; justify-content: center; }
    .empty-canvas { flex: 1 1 auto; display: flex; align-items: center; justify-content: center; padding: 2rem; }
    .empty-editorial {
      max-width: 460px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
    }
    .empty-editorial h1 { font-family: var(--font-read); font-size: 1.55rem; margin: 0; }
    .empty-create-form { display: flex; gap: 0.5rem; width: 100%; margin-top: 0.35rem; }
  `],
})
export class NotePaneComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly unsaved = inject(UnsavedNotesService);
  private readonly claimSubmission = inject(ClaimSubmissionService, { optional: true }) ?? new ClaimSubmissionService();
  readonly ws = inject(WorkspaceStateService);
  readonly citeModal = inject(CiteModalService);
  private readonly el = inject(ElementRef<HTMLElement>);

  readonly noteSlug = input<string>('');
  readonly scope = input<'research' | 'grading'>('research');
  readonly notes = input<Record<string, unknown>[]>([]);
  readonly folders = input<NoteFolderNode[]>([]);
  readonly projects = input<Record<string, unknown>[]>([]);
  readonly activeProjectId = input<string>('');
  readonly compact = input<boolean>(false);
  readonly notesLoadError = input<string>('');
  readonly missingNoteSlug = input<string>('');

  readonly devilAdvocate = output<NoteDevilEvent>();
  readonly noteSaving = output<boolean>();
  readonly noteSaved = output<Record<string, unknown> | undefined>();
  readonly noteDeleted = output<string>();
  readonly noteCreated = output<{ slug: string; title: string }>();
  readonly noteCopyCreated = output<Record<string, unknown>>();
  readonly noteClosed = output<void>();
  readonly retryLoadNotes = output<void>();
  readonly showAllNotes = output<void>();
  readonly openAvailableNote = output<void>();

  readonly String = String;
  readonly resolveEditorMode = resolveNoteEditorMode;
  readonly editorView = signal<EditorView>('live');
  readonly linkedSources = signal<Record<string, unknown>[]>([]);
  readonly outgoingLinks = signal<OutgoingNoteLink[]>([]);
  readonly backlinks = signal<NoteBacklink[]>([]);

  readonly editTitle = signal('');
  readonly editBody = signal('');
  readonly dirty = signal(false);
  readonly saving = signal(false);
  readonly saveError = signal(false);
  readonly saveErrorMessage = signal('');
  readonly saveConflict = signal(false);
  readonly resolvingConflict = signal(false);
  readonly noteDeletedElsewhere = signal(false);
  readonly marksCollapsed = signal(false);
  readonly pointChecking = signal(false);
  readonly overflowOpen = signal(false);
  readonly confirmDeleteNote = signal(false);
  readonly deletingNote = signal(false);
  readonly approvingNote = signal(false);

  readonly creatingNote = signal(false);
  readonly creatingBusy = signal(false);
  firstNoteTitle = '';

  readonly saveVersionOpen = signal(false);
  readonly savingVersion = signal(false);
  readonly versionsOpen = signal(false);
  readonly activeVersionCountOverride = signal<number | null>(null);
  readonly includeInEvidenceOverride = signal<boolean | null>(null);
  readonly togglingEvidence = signal(false);
  private readonly newVersionNameSig = signal('');
  private readonly newVersionDescSig = signal('');
  get newVersionName(): string { return this.newVersionNameSig(); }
  set newVersionName(v: string) { this.newVersionNameSig.set(v); }
  get newVersionDesc(): string { return this.newVersionDescSig(); }
  set newVersionDesc(v: string) { this.newVersionDescSig.set(v); }

  readonly activeMarkForm = signal<{ index: number; mode: 'claim' | 'question' } | null>(null);
  markFormStatement = '';
  markFormContext = '';
  readonly markFormBusy = signal(false);
  readonly createdFromMark = signal<Record<number, string>>({});

  private autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSaveOps = 0;
  private activeSavePromise: Promise<void> | null = null;
  private currentSaveJob: {
    slug: string;
    title: string;
    body: string;
    opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean };
  } | null = null;
  private readonly deletingSlugs = new Set<string>();
  private readonly queuedSaves = new Map<
    string,
    { slug: string; title: string; body: string; opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean } }
  >();
  private loadedSlug = '';
  private loadedBodyHash = '';
  private readonly slugHashes = new Map<string, string>();
  private titleFocused = false;
  private reloadSeq = 0;
  private lastKnownServerTitle = '';
  private lastKnownServerBody = '';
  private lastKnownIncludeInEvidence = false;
  private staleEchoRef: Record<string, unknown> | null = null;

  readonly activeNote = computed<Record<string, unknown> | null>(() => {
    const slug = this.noteSlug();
    if (!slug) return null;
    return this.notes().find((n) => String(n['slug']) === slug) ?? null;
  });

  readonly activeVersionCount = computed<number>(() => {
    const override = this.activeVersionCountOverride();
    if (override !== null) return override;
    return Number(this.activeNote()?.['version_count'] ?? 0);
  });

  readonly includeInEvidence = computed<boolean>(() => {
    const override = this.includeInEvidenceOverride();
    if (override !== null) return override;
    return Boolean(this.activeNote()?.['include_in_evidence']);
  });

  readonly activeMarks = computed<Record<string, unknown>[]>(() => {
    const note = this.activeNote();
    return (note?.['marks'] as Record<string, unknown>[] | undefined) ?? [];
  });

  readonly markCounts = computed<Array<{ status: string; count: number }>>(() => {
    const order = ['supported', 'implied', 'partly', 'not_found', 'contradicted', 'stale'];
    const map = new Map<string, number>();
    for (const mk of this.activeMarks()) {
      const st = this.markStatus(mk);
      map.set(st, (map.get(st) ?? 0) + 1);
    }
    const out: Array<{ status: string; count: number }> = [];
    for (const st of order) {
      const c = map.get(st);
      if (c) out.push({ status: st, count: c });
    }
    for (const [st, c] of map.entries()) {
      if (!order.includes(st)) out.push({ status: st, count: c });
    }
    return out;
  });

  private lastEmittedSavedRef: Record<string, unknown> | null = null;

  constructor() {
    effect(() => {
      const slug = this.noteSlug();
      const match = this.activeNote();
      if (!slug) {
        ++this.reloadSeq;
        if (this.autoSaveTimer) {
          clearTimeout(this.autoSaveTimer);
          this.autoSaveTimer = null;
        }
        const wasDirty = untracked(() => this.dirty());
        const wasDeleted = untracked(() => this.noteDeletedElsewhere());
        const wasConflict = untracked(() => this.saveConflict());
        if (wasDirty && this.loadedSlug && !this.deletingSlugs.has(this.loadedSlug) && !wasDeleted && !wasConflict) {
          const titleSnap = untracked(() => this.editTitle());
          const bodySnap = untracked(() => this.editBody());
          void this.saveSlug(this.loadedSlug, titleSnap, bodySnap, { silent: true });
        }
        this.dirty.set(false);
        this.saveError.set(false);
        this.saveErrorMessage.set('');
        this.saveConflict.set(false);
        this.noteDeletedElsewhere.set(false);
        this.includeInEvidenceOverride.set(null);
        this.loadedSlug = '';
        this.loadedBodyHash = '';
        this.lastKnownServerTitle = '';
        this.lastKnownServerBody = '';
        this.lastKnownIncludeInEvidence = false;
        this.staleEchoRef = null;
        this.editTitle.set('');
        this.editBody.set('');
        this.linkedSources.set([]);
        this.outgoingLinks.set([]);
        this.backlinks.set([]);
        return;
      }
      if (slug !== this.loadedSlug) {
        ++this.reloadSeq;
        if (this.autoSaveTimer) {
          clearTimeout(this.autoSaveTimer);
          this.autoSaveTimer = null;
        }
        const wasDirty = untracked(() => this.dirty());
        const wasDeleted = untracked(() => this.noteDeletedElsewhere());
        const wasConflict = untracked(() => this.saveConflict());
        if (wasDirty && this.loadedSlug && !this.deletingSlugs.has(this.loadedSlug) && !wasDeleted && !wasConflict) {
          const titleSnap = untracked(() => this.editTitle());
          const bodySnap = untracked(() => this.editBody());
          void this.saveSlug(this.loadedSlug, titleSnap, bodySnap, { silent: true });
        }
        this.activeVersionCountOverride.set(null);
        this.includeInEvidenceOverride.set(null);
        this.saveError.set(false);
        this.saveErrorMessage.set('');
        this.saveConflict.set(false);
        this.noteDeletedElsewhere.set(false);
        this.closeOverflow();
        this.versionsOpen.set(false);
        this.saveVersionOpen.set(false);
        this.newVersionName = '';
        this.newVersionDesc = '';
        this.closeMarkForm();
        this.createdFromMark.set({});
        this.staleEchoRef = null;

        const queued = this.queuedSaves.get(slug);
        const inFlightDraft = this.unsaved.getInFlightDraft(slug);
        const pending = untracked(() => this.unsaved.get(slug));
        if (queued) {
          const serverTitle = match ? String(match['title'] ?? slug) : queued.title;
          const serverBody = match ? String(match['body_md'] ?? '') : '';
          const baseHash =
            this.slugHashes.get(slug) || this.unsaved.getKnownHash(slug) || String(match?.['body_hash'] ?? '');
          this.lastKnownServerTitle = serverTitle;
          this.lastKnownServerBody = serverBody;
          this.loadedBodyHash = baseHash;
          this.slugHashes.set(slug, baseHash);
          this.editTitle.set(queued.title);
          this.editBody.set(queued.body);
          this.dirty.set(true);
          this.saving.set(true);
          this.loadedSlug = slug;
          if (match) void this.loadLinkedSources(slug);
        } else if (inFlightDraft) {
          const serverTitle = match ? String(match['title'] ?? slug) : inFlightDraft.title;
          const serverBody = match ? String(match['body_md'] ?? '') : '';
          const baseHash =
            inFlightDraft.baseHash || this.unsaved.getKnownHash(slug) || String(match?.['body_hash'] ?? '');
          this.lastKnownServerTitle = serverTitle;
          this.lastKnownServerBody = serverBody;
          this.loadedBodyHash = baseHash;
          this.slugHashes.set(slug, baseHash);
          this.editTitle.set(inFlightDraft.title);
          this.editBody.set(inFlightDraft.body_md);
          this.dirty.set(true);
          this.saving.set(true);
          this.loadedSlug = slug;
          void this.attachToInFlightSave(slug, inFlightDraft.title, inFlightDraft.body_md);
          if (match) void this.loadLinkedSources(slug);
        } else if (pending) {
          const serverTitle = match ? String(match['title'] ?? slug) : pending.title;
          const serverBody = match ? String(match['body_md'] ?? '') : '';
          const baseHash = pending.baseHash || String(match?.['body_hash'] ?? '');
          this.lastKnownServerTitle = serverTitle;
          this.lastKnownServerBody = serverBody;
          this.loadedBodyHash = baseHash;
          this.slugHashes.set(slug, baseHash);
          this.editTitle.set(pending.title);
          this.editBody.set(pending.body_md);
          this.dirty.set(true);
          this.loadedSlug = slug;
          if (pending.deletedElsewhere) {
            this.noteDeletedElsewhere.set(true);
          } else if (pending.conflict) {
            this.saveConflict.set(true);
          } else {
            this.saveError.set(true);
            this.saveErrorMessage.set(pending.error || 'Previous save failed');
            void this.unsaved.retrySlug(slug);
          }
          if (match) void this.loadLinkedSources(slug);
        } else if (match) {
          const nextTitle = String(match['title'] ?? slug);
          const nextBody = String(match['body_md'] ?? '');
          const nextHash = String(match['body_hash'] ?? '');
          this.lastKnownServerTitle = nextTitle;
          this.lastKnownServerBody = nextBody;
          this.lastKnownIncludeInEvidence = Boolean(match['include_in_evidence']);
          this.loadedBodyHash = nextHash;
          this.slugHashes.set(slug, nextHash);
          if (nextHash) this.unsaved.recordKnownHash(slug, nextHash);
          this.editTitle.set(nextTitle);
          this.editBody.set(nextBody);
          this.dirty.set(false);
          this.loadedSlug = slug;
          void this.loadLinkedSources(slug);
        } else {
          this.lastKnownServerTitle = '';
          this.lastKnownServerBody = '';
          this.loadedBodyHash = '';
          this.dirty.set(false);
          this.loadedSlug = '';
        }
      } else if (!match && this.loadedSlug === slug && !this.deletingSlugs.has(slug)) {
        if (this.autoSaveTimer) {
          clearTimeout(this.autoSaveTimer);
          this.autoSaveTimer = null;
        }
        this.noteDeletedElsewhere.set(true);
      } else if (match) {
        if (untracked(() => this.noteDeletedElsewhere())) {
          this.noteDeletedElsewhere.set(false);
        }
        if (!untracked(() => this.togglingEvidence())) {
          this.includeInEvidenceOverride.set(null);
          this.lastKnownIncludeInEvidence = Boolean(match['include_in_evidence']);
        }
        if (
          match !== this.staleEchoRef &&
          !untracked(() => this.dirty()) &&
          !untracked(() => this.saving()) &&
          !untracked(() => this.saveConflict()) &&
          !this.queuedSaves.has(slug) &&
          !this.unsaved.isSaving(slug)
        ) {
          this.staleEchoRef = null;
          const nextTitle = String(match['title'] ?? slug);
          const nextBody = String(match['body_md'] ?? '');
          const nextHash = String(match['body_hash'] ?? '');
          if (!this.titleFocused && nextTitle !== untracked(() => this.editTitle())) {
            this.editTitle.set(nextTitle);
            this.lastKnownServerTitle = nextTitle;
          }
          if (nextBody !== untracked(() => this.editBody())) {
            this.editBody.set(nextBody);
            this.lastKnownServerBody = nextBody;
          }
          if (nextHash) {
            this.loadedBodyHash = nextHash;
            this.slugHashes.set(slug, nextHash);
            this.unsaved.recordKnownHash(slug, nextHash);
          }
        }
      }
    });

    effect(() => {
      const saved = this.unsaved.lastSavedNote();
      if (!saved) return;
      const slug = String(saved['slug'] ?? '');
      if (!slug) return;
      const newHash = String(saved['body_hash'] ?? '');
      if (newHash) this.slugHashes.set(slug, newHash);
      if (slug !== untracked(() => this.noteSlug())) return;
      const savedTitle = String(saved['title'] ?? slug);
      const savedBody = String(saved['body_md'] ?? '');
      ++this.reloadSeq;
      if (newHash) this.loadedBodyHash = newHash;
      this.staleEchoRef = untracked(() => this.activeNote());
      this.lastKnownServerTitle = savedTitle;
      this.lastKnownServerBody = savedBody;
      this.saveError.set(false);
      this.saveErrorMessage.set('');
      this.saveConflict.set(false);
      this.noteDeletedElsewhere.set(false);
      if (
        untracked(() => this.editTitle()) === savedTitle &&
        untracked(() => this.editBody()) === savedBody &&
        !untracked(() => this.unsaved.has(slug))
      ) {
        this.dirty.set(false);
      }
      if (saved !== this.lastEmittedSavedRef) {
        this.lastEmittedSavedRef = saved;
        this.noteSaved.emit(saved);
        void this.loadLinkedSources(slug);
      }
    });
  }

  ngOnDestroy(): void {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    if (
      this.dirty() &&
      this.loadedSlug &&
      !this.deletingSlugs.has(this.loadedSlug) &&
      !this.noteDeletedElsewhere() &&
      !this.saveConflict()
    ) {
      const titleSnap = this.editTitle();
      const bodySnap = this.editBody();
      void this.saveSlug(this.loadedSlug, titleSnap, bodySnap, { silent: true });
    }
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent): void {
    const hasDirtyCurrent = this.dirty() && Boolean(this.loadedSlug);
    if (hasDirtyCurrent || this.unsaved.pendingCount() > 0) {
      event.preventDefault();
    }
    if (hasDirtyCurrent && !this.noteDeletedElsewhere() && !this.saveConflict()) {
      void this.saveSlug(this.loadedSlug, this.editTitle(), this.editBody(), { silent: true });
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(ev: Event): void {
    if (this.overflowOpen() && !this.el.nativeElement.querySelector('.overflow-wrap')?.contains(ev.target as Node)) {
      this.closeOverflow();
    }
    if (this.saveVersionOpen() && !this.el.nativeElement.querySelector('.ver-pop-wrap')?.contains(ev.target as Node)) {
      this.closeSaveVersion();
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.overflowOpen()) this.closeOverflow();
    if (this.saveVersionOpen()) this.closeSaveVersion();
    if (this.activeMarkForm()) this.closeMarkForm();
  }

  async reloadFromServer(slugOverride?: string, opts?: { force?: boolean }): Promise<Record<string, unknown> | null> {
    const slug = slugOverride || this.noteSlug();
    if (!slug) return null;
    const seq = ++this.reloadSeq;
    try {
      const res = await this.api.client.GET('/api/notes/{ref}', {
        params: { path: { ref: slug }, query: { scope: this.scope() } },
      });
      if (seq !== this.reloadSeq) return null;
      if (this.noteSlug() !== slug) return null;
      if (!opts?.force && (this.dirty() || this.saving() || this.saveConflict() || this.queuedSaves.has(slug) || this.unsaved.isSaving(slug))) {
        return null;
      }
      if (res.error) {
        if (res.response.status === 404) {
          this.noteDeletedElsewhere.set(true);
        }
        return null;
      }
      if (res.data) {
        const note = res.data as Record<string, unknown>;
        const nextTitle = String(note['title'] ?? slug);
        const nextBody = String(note['body_md'] ?? '');
        const nextHash = String(note['body_hash'] ?? '');
        this.staleEchoRef = null;
        if (opts?.force || this.loadedSlug !== slug) {
          this.lastKnownServerTitle = nextTitle;
          this.lastKnownServerBody = nextBody;
          this.loadedBodyHash = nextHash;
          this.slugHashes.set(slug, nextHash);
          this.editTitle.set(nextTitle);
          this.editBody.set(nextBody);
          this.loadedSlug = slug;
        } else {
          if (!this.titleFocused) {
            this.editTitle.set(nextTitle);
            this.lastKnownServerTitle = nextTitle;
          }
          this.editBody.set(nextBody);
          this.lastKnownServerBody = nextBody;
          if (nextHash) {
            this.loadedBodyHash = nextHash;
            this.slugHashes.set(slug, nextHash);
            this.unsaved.recordKnownHash(slug, nextHash);
          }
        }
        this.dirty.set(false);
        this.saveConflict.set(false);
        this.saveError.set(false);
        this.saveErrorMessage.set('');
        this.noteDeletedElsewhere.set(false);
        this.includeInEvidenceOverride.set(null);
        this.lastKnownIncludeInEvidence = Boolean(note['include_in_evidence']);
        void this.loadLinkedSources(slug);
        return note;
      }
      return null;
    } catch {
      return null;
    }
  }

  async loadLinkedSources(slug: string): Promise<void> {
    if (!slug) {
      this.linkedSources.set([]);
      this.outgoingLinks.set([]);
      this.backlinks.set([]);
      return;
    }
    try {
      const isGrading = this.scope() === 'grading';
      const [srcRes, lnkRes] = await Promise.all([
        isGrading
          ? Promise.resolve({ data: [] as Record<string, unknown>[] })
          : this.api.client.GET('/api/notes/{ref}/linked-sources', {
              params: { path: { ref: slug } },
            }),
        this.api.client.GET('/api/notes/{ref}/links', {
          params: { path: { ref: slug } },
        }),
      ]);
      if (this.noteSlug() !== slug) return;
      if (srcRes.data) this.linkedSources.set(srcRes.data as Record<string, unknown>[]);
      if (lnkRes.data) {
        const data = lnkRes.data as Record<string, unknown>;
        this.outgoingLinks.set((data['outgoing'] as OutgoingNoteLink[] | undefined) ?? []);
        this.backlinks.set((data['backlinks'] as NoteBacklink[] | undefined) ?? []);
      }
    } catch {
      // Non-fatal metadata load failure
    }
  }

  async createFirstNote(): Promise<void> {
    const title = this.firstNoteTitle.trim();
    if (!title || this.creatingBusy()) return;
    this.creatingBusy.set(true);
    try {
      const slug = slugify(title, 48) || `note-${Date.now()}`;
      const pid = this.scope() === 'grading' ? null : (this.activeProjectId() || null);
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: { title, body_md: '', scope: this.scope(), create_only: true, ...(pid ? { project_id: pid } : {}) },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create note'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      const finalSlug = String(created['slug'] || slug);
      this.firstNoteTitle = '';
      this.creatingNote.set(false);
      this.noteCreated.emit({ slug: finalSlug, title: String(created['title'] || title) });
      this.toast.show(`Created "${title}"`, 'success');
    } catch {
      this.toast.show('Could not create note', 'error');
    } finally {
      this.creatingBusy.set(false);
    }
  }

  private beginSaving(): void {
    if (++this.activeSaveOps === 1) {
      this.noteSaving.emit(true);
    }
  }

  private endSaving(): void {
    if (this.activeSaveOps > 0 && --this.activeSaveOps === 0) {
      this.noteSaving.emit(false);
    }
  }

  private async patchNoteMeta(
    body: { folder_id?: string; clear_folder?: boolean; project_id?: string; clear_project?: boolean },
    fieldKey: 'folder_id' | 'project_id',
    errMsg: string,
    okMsg: string,
    selectEl?: HTMLSelectElement | null,
  ): Promise<void> {
    const slug = this.noteSlug();
    const restoreSelect = (): void => {
      if (selectEl && this.noteSlug() === slug) {
        selectEl.value = String(this.activeNote()?.[fieldKey] || '');
      }
    };
    if (!slug || this.noteDeletedElsewhere() || this.saveConflict()) {
      restoreSelect();
      return;
    }
    this.beginSaving();
    try {
      await this.flushAutoSave();
      if (this.noteSlug() !== slug || this.noteDeletedElsewhere() || this.saveConflict()) {
        restoreSelect();
        return;
      }
      const prePatchHash = this.slugHashes.get(slug) || '';
      const res = await this.api.client.PATCH('/api/notes/{ref}', {
        params: { path: { ref: slug } },
        body,
      });
      if (res.error) {
        if (res.response?.status === 404 && this.noteSlug() === slug) {
          this.noteDeletedElsewhere.set(true);
        }
        restoreSelect();
        this.toast.show(extractError(res.error, errMsg), 'error');
        return;
      }
      const saved = (res.data as Record<string, unknown> | undefined) ?? undefined;
      if (saved) {
        const nextHash = String(saved['body_hash'] ?? '');
        const currentHash = this.slugHashes.get(slug) || '';
        const hashAdvanced = Boolean(currentHash && currentHash !== prePatchHash);
        if (nextHash && !hashAdvanced) {
          this.slugHashes.set(slug, nextHash);
          this.unsaved.recordKnownHash(slug, nextHash);
          if (this.noteSlug() === slug) {
            this.loadedBodyHash = nextHash;
          }
        }
        if (hashAdvanced) {
          const metaDelta: Record<string, unknown> = { slug };
          if (fieldKey === 'folder_id') {
            metaDelta['folder_id'] = saved['folder_id'] ?? null;
            if ('folder_path' in saved) metaDelta['folder_path'] = saved['folder_path'];
          } else {
            metaDelta['project_id'] = saved['project_id'] ?? null;
            if ('project_title' in saved) metaDelta['project_title'] = saved['project_title'];
            if ('project_slug' in saved) metaDelta['project_slug'] = saved['project_slug'];
          }
          if (saved['updated_at'] !== undefined) metaDelta['updated_at'] = saved['updated_at'];
          this.noteSaved.emit(metaDelta);
        } else {
          this.noteSaved.emit(saved);
        }
      } else if (this.noteSlug() === slug) {
        this.noteSaved.emit(undefined);
      }
      this.toast.show(okMsg, 'success');
    } catch {
      restoreSelect();
      this.toast.show(errMsg, 'error');
    } finally {
      this.endSaving();
    }
  }

  assignNoteFolder(folderId: string, selectEl?: HTMLSelectElement | null): Promise<void> {
    return this.patchNoteMeta(
      folderId ? { folder_id: folderId } : { clear_folder: true },
      'folder_id',
      'Could not move note to folder',
      folderId ? 'Moved note to folder' : 'Moved note to root',
      selectEl,
    );
  }

  assignNoteProject(projectId: string, selectEl?: HTMLSelectElement | null): Promise<void> {
    return this.patchNoteMeta(
      projectId ? { project_id: projectId } : { clear_project: true },
      'project_id',
      'Could not update note project',
      projectId ? 'Assigned note to project' : 'Moved note to standalone',
      selectEl,
    );
  }

  async toggleIncludeInEvidence(ev: Event): Promise<void> {
    const inputEl = ev.target as HTMLInputElement | null;
    const nextVal = Boolean(inputEl?.checked);
    const slug = this.noteSlug();
    if (!slug || this.togglingEvidence() || this.noteDeletedElsewhere() || this.saveConflict()) {
      if (inputEl) inputEl.checked = this.includeInEvidence();
      return;
    }
    this.togglingEvidence.set(true);
    this.includeInEvidenceOverride.set(nextVal);
    this.beginSaving();
    try {
      await this.flushAutoSave();
      if (this.noteSlug() !== slug || this.noteDeletedElsewhere() || this.saveConflict()) {
        this.includeInEvidenceOverride.set(null);
        if (inputEl && this.noteSlug() === slug) inputEl.checked = this.includeInEvidence();
        return;
      }
      const prePatchHash = this.slugHashes.get(slug) || '';
      const res = await this.api.client.PATCH('/api/notes/{ref}', {
        params: { path: { ref: slug } },
        body: { include_in_evidence: nextVal },
      });
      if (res.error) {
        const msg = extractError(res.error, 'Could not update evidence setting');
        this.includeInEvidenceOverride.set(null);
        if (this.noteSlug() === slug) {
          if (res.response?.status === 404) {
            this.noteDeletedElsewhere.set(true);
          }
          if (inputEl) inputEl.checked = this.includeInEvidence();
        }
        this.toast.show(msg, 'error');
        return;
      }
      const saved = (res.data as Record<string, unknown> | undefined) ?? undefined;
      const nextHash = String(saved?.['body_hash'] ?? '');
      const currentHash = this.slugHashes.get(slug) || '';
      const hashAdvanced = Boolean(currentHash && currentHash !== prePatchHash);
      if (nextHash && !hashAdvanced) {
        this.slugHashes.set(slug, nextHash);
        this.unsaved.recordKnownHash(slug, nextHash);
        if (this.noteSlug() === slug) {
          this.loadedBodyHash = nextHash;
        }
      }
      const nextInclude = Boolean(saved?.['include_in_evidence'] ?? nextVal);
      if (this.noteSlug() === slug) {
        this.lastKnownIncludeInEvidence = nextInclude;
      }
      if (saved) {
        if (hashAdvanced) {
          this.noteSaved.emit({
            slug,
            include_in_evidence: nextInclude,
            ...(saved['owner'] !== undefined ? { owner: saved['owner'] } : {}),
            ...(saved['approved_at'] !== undefined ? { approved_at: saved['approved_at'] } : {}),
            ...(saved['updated_at'] !== undefined ? { updated_at: saved['updated_at'] } : {}),
          });
        } else {
          this.noteSaved.emit(saved);
        }
      } else if (this.noteSlug() === slug) {
        this.noteSaved.emit(undefined);
      }
      this.includeInEvidenceOverride.set(null);
      this.toast.show(nextVal ? 'Note included in evidence' : 'Note removed from evidence', 'success');
    } catch {
      this.includeInEvidenceOverride.set(null);
      if (inputEl && this.noteSlug() === slug) inputEl.checked = this.includeInEvidence();
      this.toast.show('Could not update evidence setting', 'error');
    } finally {
      this.togglingEvidence.set(false);
      this.endSaving();
    }
  }

  markDirty(): void {
    ++this.reloadSeq;
    this.dirty.set(true);
    this.saveError.set(false);
    if (!this.noteDeletedElsewhere() && !this.saveConflict()) {
      this.scheduleAutoSave();
    }
  }

  onTitleFocus(): void {
    this.titleFocused = true;
  }

  onTitleBlur(): void {
    this.titleFocused = false;
    if (!this.editTitle().trim() && this.loadedSlug) {
      const fallback = this.lastKnownServerTitle || this.loadedSlug;
      this.editTitle.set(fallback);
    }
    void this.flushAutoSave();
  }

  onTitleChange(nextTitle: string): void {
    if (nextTitle === this.editTitle()) return;
    this.editTitle.set(nextTitle);
    this.markDirty();
  }

  onBodyChange(nextBody: string): void {
    if (nextBody === this.editBody()) return;
    this.editBody.set(nextBody);
    this.markDirty();
  }

  onTodoBlockChange(ev: { index: number; config: string }): void {
    const updated = replaceTodoFenceInMarkdown(this.editBody(), ev.index, ev.config);
    if (updated !== null && updated !== this.editBody()) {
      this.onBodyChange(updated);
    }
  }

  readonly beforeTodoToggleBound = async (targetSlug: string): Promise<void> => {
    if (targetSlug && targetSlug === this.noteSlug()) {
      await this.flushAutoSave();
    }
  };

  readonly afterTodoToggleBound = async (targetSlug: string): Promise<void> => {
    if (targetSlug && targetSlug === this.noteSlug()) {
      await this.reloadFromServer(targetSlug);
    }
  };

  private scheduleAutoSave(): void {
    if (this.noteDeletedElsewhere() || this.saveConflict()) return;
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null;
      void this.saveNow({ silent: true });
    }, 450);
  }

  async flushAutoSave(): Promise<void> {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    const targetSlug = this.loadedSlug || this.noteSlug();
    if (this.dirty() && targetSlug && !this.noteDeletedElsewhere() && !this.saveConflict()) {
      await this.saveSlug(targetSlug, this.editTitle(), this.editBody(), { silent: true });
    } else if (this.activeSavePromise) {
      await this.activeSavePromise;
    } else if (targetSlug && this.unsaved.isSaving(targetSlug)) {
      await this.unsaved.waitForSave(targetSlug);
    }
  }

  async openVersionsPanel(): Promise<void> {
    await this.flushAutoSave();
    this.versionsOpen.set(true);
  }

  onEditorKeydown(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      if (!this.noteDeletedElsewhere() && !this.saveConflict()) {
        void this.saveNow({ silent: false });
      }
    }
  }

  async saveNow(opts?: { silent?: boolean; force?: boolean }): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug) return;
    await this.saveSlug(slug, this.editTitle(), this.editBody(), opts);
  }

  private async attachToInFlightSave(slug: string, expectedTitle: string, expectedBody: string): Promise<void> {
    const res = await this.unsaved.waitForSave(slug);
    if (this.noteSlug() !== slug) return;
    if (!this.activeSavePromise && !this.unsaved.isSaving(slug)) {
      this.saving.set(false);
    }
    if (!res) return;
    if (!res.ok) {
      if (res.deletedElsewhere) {
        this.noteDeletedElsewhere.set(true);
        this.saveConflict.set(false);
      } else if (res.conflict) {
        this.saveConflict.set(true);
        this.noteDeletedElsewhere.set(false);
      } else {
        this.saveError.set(true);
        this.saveErrorMessage.set(res.error || 'Failed to save note');
      }
      return;
    }
    const saved = res.saved ?? undefined;
    const newHash = String(saved?.['body_hash'] ?? '');
    ++this.reloadSeq;
    if (newHash) {
      this.loadedBodyHash = newHash;
      this.slugHashes.set(slug, newHash);
    }
    this.staleEchoRef = untracked(() => this.activeNote());
    this.saveError.set(false);
    this.saveErrorMessage.set('');
    this.saveConflict.set(false);
    this.noteDeletedElsewhere.set(false);
    if (this.editTitle() === expectedTitle && this.editBody() === expectedBody && !this.unsaved.has(slug)) {
      this.dirty.set(false);
    }
  }

  private saveSlug(
    slug: string,
    snapshotTitle: string,
    snapshotBody: string,
    opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean },
  ): Promise<void> {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    if (this.deletingSlugs.has(slug)) {
      this.queuedSaves.delete(slug);
      return Promise.resolve();
    }
    if (this.activeSavePromise) {
      const cur = this.currentSaveJob;
      if (
        cur &&
        cur.slug === slug &&
        cur.title === snapshotTitle &&
        cur.body === snapshotBody &&
        !opts?.force &&
        opts?.includeInEvidence === undefined &&
        !this.queuedSaves.has(slug)
      ) {
        return this.activeSavePromise;
      }
      this.queuedSaves.set(slug, { slug, title: snapshotTitle, body: snapshotBody, opts });
      return this.activeSavePromise;
    }
    const run = this.drainSaveLoop(slug, snapshotTitle, snapshotBody, opts);
    this.activeSavePromise = run;
    return run;
  }

  private async drainSaveLoop(
    initialSlug: string,
    initialTitle: string,
    initialBody: string,
    initialOpts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean },
  ): Promise<void> {
    let current: { slug: string; title: string; body: string; opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean } } | null = {
      slug: initialSlug,
      title: initialTitle,
      body: initialBody,
      opts: initialOpts,
    };
    this.saving.set(true);
    this.beginSaving();
    try {
      while (current) {
        const job = current;
        current = null;
        this.currentSaveJob = job;
        if (!this.deletingSlugs.has(job.slug)) {
          await this.performSave(job.slug, job.title, job.body, job.opts);
        }
        const nextEntry = this.queuedSaves.entries().next();
        if (!nextEntry.done) {
          const [nextKey, nextVal] = nextEntry.value;
          this.queuedSaves.delete(nextKey);
          current = nextVal;
        }
      }
    } finally {
      this.currentSaveJob = null;
      this.saving.set(false);
      this.activeSavePromise = null;
      this.endSaving();
    }
  }

  private async performSave(
    slug: string,
    snapshotTitle: string,
    snapshotBody: string,
    opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean },
  ): Promise<void> {
    if (this.deletingSlugs.has(slug)) return;
    this.unsaved.cancelRetryTimer(slug);
    if (this.noteSlug() === slug) {
      this.saveError.set(false);
      this.saveErrorMessage.set('');
    }
    const expectedHash = opts?.force ? undefined : (this.slugHashes.get(slug) || this.unsaved.getKnownHash(slug) || undefined);
    const titlePayload = snapshotTitle.trim();
    const res = await this.unsaved.saveNote(slug, {
      title: snapshotTitle,
      body_md: snapshotBody,
      expectedHash,
      force: opts?.force,
      scope: this.scope(),
      includeInEvidence: this.scope() === 'grading' ? undefined : opts?.includeInEvidence,
    });
    if (this.deletingSlugs.has(slug)) return;
    if (!res.ok) {
      const msg = res.error || 'Failed to save note';
      if (res.conflict || res.deletedElsewhere) {
        const deleted = Boolean(res.deletedElsewhere);
        if (this.noteSlug() === slug) {
          if (deleted) {
            this.noteDeletedElsewhere.set(true);
            this.saveConflict.set(false);
          } else {
            this.saveConflict.set(true);
            this.noteDeletedElsewhere.set(false);
          }
        }
        this.toast.show(
          deleted ? 'This note was deleted elsewhere — restore or close' : 'Note was modified elsewhere — resolve conflict to save',
          'error',
        );
        return;
      }
      if (this.noteSlug() === slug) {
        this.saveError.set(true);
        this.saveErrorMessage.set(msg);
      }
      this.toast.show(msg, 'error');
      return;
    }

    const saved = res.saved ?? undefined;
    const savedTitle = String(saved?.['title'] ?? (titlePayload || this.lastKnownServerTitle || slug));
    const newHash = String(saved?.['body_hash'] ?? '');
    if (newHash) this.slugHashes.set(slug, newHash);
    if (this.loadedSlug === slug) {
      ++this.reloadSeq;
      if (newHash) this.loadedBodyHash = newHash;
      this.staleEchoRef = untracked(() => this.activeNote());
      this.lastKnownServerTitle = savedTitle;
      this.lastKnownServerBody = snapshotBody;
    }
    if (this.noteSlug() === slug) {
      this.saveConflict.set(false);
      this.noteDeletedElsewhere.set(false);
      if (this.editTitle() === snapshotTitle && this.editBody() === snapshotBody) {
        this.dirty.set(false);
      }
    }
    if (!opts?.silent) this.toast.show('Note saved', 'success');
    this.lastEmittedSavedRef = saved ?? null;
    this.noteSaved.emit(saved);
    if (this.noteSlug() === slug) {
      await this.loadLinkedSources(slug);
    }
  }

  async resolveConflictKeepMine(): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug || this.resolvingConflict()) return;
    this.resolvingConflict.set(true);
    try {
      this.saveConflict.set(false);
      await this.saveSlug(slug, this.editTitle(), this.editBody(), { silent: false, force: true });
    } finally {
      this.resolvingConflict.set(false);
    }
  }

  async resolveConflictUseTheirs(): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug || this.resolvingConflict()) return;
    this.resolvingConflict.set(true);
    try {
      const reloaded = await this.reloadFromServer(slug, { force: true });
      if (!reloaded) {
        this.toast.show('Could not load latest version from server — your local draft was kept', 'error');
        return;
      }
      this.unsaved.clearDraft(slug);
      this.saveConflict.set(false);
      this.saveError.set(false);
      this.dirty.set(false);
      this.noteSaved.emit(reloaded);
      this.toast.show('Loaded latest version from server', 'info');
    } finally {
      this.resolvingConflict.set(false);
    }
  }

  async resolveConflictKeepBoth(): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug || this.resolvingConflict()) return;
    this.resolvingConflict.set(true);
    try {
      const baseTitle = this.editTitle().trim() || this.lastKnownServerTitle || slug;
      const copyTitle = `${baseTitle} (copy)`;
      const copySlug = slugify(copyTitle, 48) || `${slug}-copy`;
      const pid = this.scope() === 'grading' ? null : (String(this.activeNote()?.['project_id'] ?? '') || this.activeProjectId() || null);
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug: copySlug } },
        body: {
          title: copyTitle,
          body_md: this.editBody(),
          scope: this.scope(),
          create_only: true,
          ...(pid ? { project_id: pid } : {}),
        },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not save conflict copy'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      this.noteCopyCreated.emit(created);
      this.unsaved.clearDraft(slug);
      this.saveConflict.set(false);
      this.saveError.set(false);
      this.dirty.set(false);
      const reloaded = await this.reloadFromServer(slug, { force: true });
      if (reloaded) this.noteSaved.emit(reloaded);
      this.toast.show(`Saved your copy as "${String(created['title'] || copyTitle)}" and loaded server version`, 'success');
    } catch {
      this.toast.show('Could not save conflict copy', 'error');
    } finally {
      this.resolvingConflict.set(false);
    }
  }

  async restoreDeletedNote(): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug) return;
    this.noteDeletedElsewhere.set(false);
    await this.saveSlug(slug, this.editTitle().trim() || this.lastKnownServerTitle || slug, this.editBody(), {
      silent: false,
      force: true,
      includeInEvidence: this.lastKnownIncludeInEvidence,
    });
  }

  closeDeletedNote(): void {
    const slug = this.loadedSlug || this.noteSlug();
    if (slug) {
      this.unsaved.clearDraft(slug);
      this.queuedSaves.delete(slug);
    }
    this.dirty.set(false);
    this.saveError.set(false);
    this.saveConflict.set(false);
    this.noteDeletedElsewhere.set(false);
    this.loadedSlug = '';
    this.loadedBodyHash = '';
    this.noteClosed.emit();
  }

  toggleSaveVersion(ev: Event): void {
    ev.stopPropagation();
    this.saveVersionOpen.update((v) => !v);
  }

  closeSaveVersion(): void {
    this.saveVersionOpen.set(false);
  }

  async submitSaveVersion(): Promise<void> {
    const slug = this.noteSlug();
    const name = this.newVersionName.trim();
    const desc = this.newVersionDesc.trim();
    if (!slug || (!name && !desc) || this.savingVersion() || this.noteDeletedElsewhere() || this.saveConflict()) return;
    this.savingVersion.set(true);
    this.beginSaving();
    try {
      await this.flushAutoSave();
      if (this.noteSlug() !== slug || this.noteDeletedElsewhere() || this.saveConflict()) return;
      const res = await this.api.client.POST('/api/notes/{ref}/versions', {
        params: { path: { ref: slug } },
        body: { name: name || desc.slice(0, 80), description: desc },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not save version'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      this.saveVersionOpen.set(false);
      this.newVersionName = '';
      this.newVersionDesc = '';
      this.activeVersionCountOverride.set(null);
      this.noteSaved.emit(undefined);
      this.toast.show(`Saved v${created['version_no']} (“${created['name']}”)`, 'success');
    } catch {
      this.toast.show('Could not save version', 'error');
    } finally {
      this.savingVersion.set(false);
      this.endSaving();
    }
  }

  async onVersionRestored(note: Record<string, unknown>): Promise<void> {
    const slug = this.noteSlug();
    const nextTitle = String(note['title'] ?? slug);
    const nextBody = String(note['body_md'] ?? '');
    const nextHash = String(note['body_hash'] ?? '');
    this.staleEchoRef = null;
    this.lastKnownServerTitle = nextTitle;
    this.lastKnownServerBody = nextBody;
    if (nextHash) {
      this.loadedBodyHash = nextHash;
      if (slug) {
        this.slugHashes.set(slug, nextHash);
        this.unsaved.recordKnownHash(slug, nextHash);
      }
    }
    if (slug) this.unsaved.clearDraft(slug);
    this.saveConflict.set(false);
    this.saveError.set(false);
    this.noteDeletedElsewhere.set(false);
    this.editTitle.set(nextTitle);
    this.editBody.set(nextBody);
    this.dirty.set(false);
    this.activeVersionCountOverride.set(null);
    this.includeInEvidenceOverride.set(null);
    this.lastKnownIncludeInEvidence = Boolean(note['include_in_evidence']);
    this.noteSaved.emit(note);
    await this.loadLinkedSources(slug);
  }

  async approveActiveNote(): Promise<void> {
    const slug = this.noteSlug();
    if (!slug || this.approvingNote() || this.noteDeletedElsewhere()) return;
    this.approvingNote.set(true);
    try {
      const res = await this.api.client.POST('/api/notes/{ref}/approve', {
        params: { path: { ref: slug } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not approve note'), 'error');
        return;
      }
      this.toast.show('Note promoted to yours', 'success');
      this.noteSaved.emit((res.data as Record<string, unknown> | undefined) ?? undefined);
    } catch {
      this.toast.show('Could not approve note', 'error');
    } finally {
      this.approvingNote.set(false);
    }
  }

  async runPointCheck(): Promise<void> {
    const slug = this.noteSlug();
    if (!slug || this.pointChecking() || !this.ws.online()) return;
    if (this.dirty()) await this.saveNow({ silent: true });
    this.pointChecking.set(true);
    try {
      const res = await this.api.client.POST('/api/notes/{ref}/point-check', {
        params: { path: { ref: slug } },
        body: { model: this.ws.defaultModel() || null },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Point-check failed to start'), 'error');
        return;
      }
      this.toast.show('Point-check started — marks will appear when complete', 'success');
    } finally {
      this.pointChecking.set(false);
    }
  }

  toggleOverflow(ev: Event): void {
    ev.stopPropagation();
    this.overflowOpen.update((v) => !v);
    if (!this.overflowOpen()) this.confirmDeleteNote.set(false);
  }

  closeOverflow(): void {
    this.overflowOpen.set(false);
    this.confirmDeleteNote.set(false);
  }

  noteExportUrl(): string {
    return `/api/export/note/${encodeURIComponent(this.noteSlug())}?fmt=md`;
  }

  async copyNoteMarkdown(): Promise<void> {
    this.closeOverflow();
    try {
      const text = await this.api.fetchExportText(this.noteExportUrl());
      await this.toast.copy(text, 'Note Markdown copied', { errorMessage: 'Copy failed' });
    } catch (e) {
      this.toast.show(e instanceof Error ? e.message : 'Copy failed', 'error');
    }
  }

  async deleteActiveNote(): Promise<void> {
    const slug = this.noteSlug();
    if (!slug || this.deletingNote()) return;
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    this.queuedSaves.delete(slug);
    this.unsaved.cancelPendingFollowUp(slug);
    this.deletingSlugs.add(slug);
    this.deletingNote.set(true);
    try {
      if (this.activeSavePromise) {
        try {
          await this.activeSavePromise;
        } catch {
          // Ignore prior save errors before deleting
        }
      }
      if (this.unsaved.isSaving(slug)) {
        try {
          await this.unsaved.waitForSave(slug);
        } catch {
          // Ignore prior save errors before deleting
        }
      }
      this.queuedSaves.delete(slug);
      const res = await this.api.client.DELETE('/api/notes/{ref}', {
        params: { path: { ref: slug } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete note'), 'error');
        return;
      }
      this.closeOverflow();
      this.unsaved.clearDraft(slug);
      this.dirty.set(false);
      this.saveError.set(false);
      this.saveConflict.set(false);
      this.noteDeletedElsewhere.set(false);
      this.loadedSlug = '';
      this.loadedBodyHash = '';
      this.toast.show('Note deleted', 'info');
      this.noteDeleted.emit(slug);
    } finally {
      this.deletingSlugs.delete(slug);
      this.deletingNote.set(false);
    }
  }

  // --- Point-check marks helpers (delegated to note-marks-panel.component.ts) ---
  markStatus(mk: Record<string, unknown>): string { return markStatus(mk); }
  formatMarkLabel(status: string): string { return formatMarkLabel(status); }
  isClaimExtractable(status: string): boolean { return isClaimExtractable(status); }
  markReceipts(mk: Record<string, unknown>): MarkReceipt[] { return extractMarkReceipts(mk); }
  markEvidenceSummary(mk: Record<string, unknown>): string { return formatMarkEvidenceSummary(mk); }

  openReceipt(r: MarkReceipt): void {
    if (r.sourceRef && (r.quoteText || r.page) && !/^(fn|fa|sf|mo|rq|q)-/i.test(r.target)) {
      this.citeModal.openSource(r.sourceRef, { page: r.page, quote: r.quoteText });
      return;
    }
    this.citeModal.openTarget(r.target);
  }

  openExtractForm(index: number, mk: Record<string, unknown>): void {
    this.activeMarkForm.set({ index, mode: 'claim' });
    this.markFormStatement = String(mk['text'] ?? '').trim();
    this.markFormContext = `From note [[${this.noteSlug()}]]`;
  }

  openQuestionForm(index: number, mk: Record<string, unknown>): void {
    this.activeMarkForm.set({ index, mode: 'question' });
    this.markFormStatement = String(mk['text'] ?? '').trim();
    this.markFormContext = `From note [[${this.noteSlug()}]]`;
  }

  closeMarkForm(): void {
    this.activeMarkForm.set(null);
    this.markFormStatement = '';
    this.markFormContext = '';
  }

  async submitExtractedClaim(index: number, mk: Record<string, unknown>): Promise<void> {
    const stmt = this.markFormStatement.trim();
    if (!stmt || this.markFormBusy()) return;
    this.markFormBusy.set(true);
    try {
      const receipts = this.markReceipts(mk);
      const quoteIds = new Set<string>(receipts.map((r) => r.quoteId).filter((x): x is string => Boolean(x)));
      const supportIds = Array.from(new Set(receipts.map((r) => r.itemId).filter((x): x is string => Boolean(x))));
      let unverifiedQuotes = 0;
      let failedQuotes = 0;

      for (const r of receipts) {
        if (r.quoteId || !r.sourceRef || !r.quoteText) continue;
        const page = r.page ?? null;
        const qRes = await this.claimSubmission.createVerifiedQuote({
          source_id: r.sourceRef,
          text: r.quoteText,
          locator_type: page ? 'page' : 'line',
          page,
          locator: page ? `p. ${page}` : '',
          label: 'point-check',
        });
        if (qRes.unverifiedFallback) unverifiedQuotes += 1;
        if (qRes.ok && qRes.quoteId) {
          quoteIds.add(qRes.quoteId);
        } else {
          failedQuotes += 1;
        }
      }

      const finalQuoteIds = Array.from(quoteIds);
      const noteId = this.activeNote()?.['id'] ? String(this.activeNote()!['id']) : null;
      const fromText = String(mk['text'] ?? '').trim() || null;
      const pid = String(this.activeNote()?.['project_id'] ?? '') || this.activeProjectId() || null;
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'synthesized',
          statement: stmt,
          quote_ids: finalQuoteIds,
          supports: supportIds,
          scope_text: this.markFormContext.trim(),
          from_note_id: noteId,
          from_text: fromText,
          ...(pid ? { project_id: pid } : {}),
        },
      });
      if (res.error) {
        if (finalQuoteIds.length > 0 || supportIds.length > 0) {
          const retry = await this.api.client.POST('/api/knowledge/items', {
            body: {
              kind: 'synthesized',
              statement: stmt,
              quote_ids: [],
              supports: [],
              scope_text: this.markFormContext.trim(),
              from_note_id: noteId,
              from_text: fromText,
              ...(pid ? { project_id: pid } : {}),
            },
          });
          if (!retry.error && retry.data) {
            const id = String((retry.data as Record<string, unknown>)['id'] ?? '');
            this.createdFromMark.update((m) => ({ ...m, [index]: id }));
            this.toast.show(
              `Created human-owned claim ${id} ✓ (warning: backing evidence could not be linked and was omitted)`,
              'info',
            );
            this.closeMarkForm();
            return;
          }
        }
        this.toast.show(extractError(res.error, 'Could not create claim'), 'error');
        return;
      }
      const id = String((res.data as Record<string, unknown>)['id'] ?? '');
      this.createdFromMark.update((m) => ({ ...m, [index]: id }));
      if (failedQuotes > 0 || unverifiedQuotes > 0) {
        const notes: string[] = [];
        if (unverifiedQuotes > 0) notes.push(`${unverifiedQuotes} unverified verbatim`);
        if (failedQuotes > 0) notes.push(`${failedQuotes} could not be attached`);
        this.toast.show(`Created human-owned claim ${id} ✓ (${notes.join(', ')})`, 'info');
      } else {
        this.toast.show(`Created human-owned claim ${id} ✓`, 'success');
      }
      this.closeMarkForm();
    } catch {
      this.toast.show('Could not create claim', 'error');
    } finally {
      this.markFormBusy.set(false);
    }
  }

  async submitProposedQuestion(index: number): Promise<void> {
    const stmt = this.markFormStatement.trim();
    if (!stmt || this.markFormBusy()) return;
    this.markFormBusy.set(true);
    try {
      const noteId = this.activeNote()?.['id'] ? String(this.activeNote()!['id']) : null;
      const pid = String(this.activeNote()?.['project_id'] ?? '') || this.activeProjectId() || null;
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'question',
          statement: stmt,
          expected_answer: this.markFormContext.trim(),
          quote_ids: [],
          from_note_id: noteId,
          from_text: stmt,
          ...(pid ? { project_id: pid } : {}),
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not create question'), 'error');
        return;
      }
      const id = String((res.data as Record<string, unknown>)['id'] ?? '');
      this.createdFromMark.update((m) => ({ ...m, [index]: id }));
      this.toast.show(`Created research question ${id}`, 'success');
      this.closeMarkForm();
    } finally {
      this.markFormBusy.set(false);
    }
  }

  openDevilsAdvocate(mk: Record<string, unknown>): void {
    const slug = this.noteSlug();
    const stmt = String(mk['text'] ?? '').trim();
    const ids = this.linkedSources().map((s) => String(s['id'] ?? '')).filter(Boolean);
    const pid = String(this.activeNote()?.['project_id'] ?? '');
    this.devilAdvocate.emit({ slug, statement: stmt, linkedSourceIds: ids, projectId: pid });
  }
}
