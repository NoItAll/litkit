import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { EventsService } from '../core/events.service';
import { FocusTrapDirective } from '../core/focus-trap';
import { shortModelName } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';
import { ModelPickerComponent } from './model-picker.component';
import { SettingsClaimTypesComponent } from './settings-claim-types.component';
import { SettingsEmbeddingsComponent } from './settings-embeddings.component';
import { SettingsSearchComponent } from './settings-search.component';

@Component({
  selector: 'lk-settings-drawer',
  standalone: true,
  imports: [
    FocusTrapDirective,
    ModelPickerComponent,
    SettingsClaimTypesComponent,
    SettingsEmbeddingsComponent,
    SettingsSearchComponent,
  ],
  template: `
    @if (ws.settingsOpen()) {
      <div class="drawer-backdrop" (click)="closeDrawer()">
        <aside
          class="drawer"
          role="dialog"
          aria-modal="true"
          aria-label="Settings"
          lkFocusTrap
          [trapEscape]="true"
          (escapeClose)="closeDrawer()"
          (click)="$event.stopPropagation()"
        >
          <header class="drawer-head">
            <h2>Settings</h2>
            <button type="button" class="ghost sm" data-autofocus (click)="closeDrawer()" aria-label="Close drawer">✕</button>
          </header>

          <div class="drawer-body">
            <div class="status-box row between">
              <div>
                <h3>OpenCode Agent</h3>
                <div class="muted">
                  @if (ws.online()) {
                    Connected · v{{ ws.agentVersion() }} · {{ ws.models().length }} {{ ws.models().length === 1 ? 'model' : 'models' }}
                  } @else {
                    Offline — start with <code class="mono">bin/litkit-sbx serve</code>
                  }
                </div>
                @if (!ws.online() && ws.agentError()) {
                  <div class="agent-error">{{ ws.agentError() }}</div>
                }
              </div>
              <div class="row">
                <button
                  type="button"
                  class="ghost sm"
                  [disabled]="ws.refreshingAgent()"
                  (click)="ws.refreshAgent()"
                  title="Reload available LLMs from OpenCode"
                >
                  {{ ws.refreshingAgent() ? 'Refreshing…' : 'Refresh' }}
                </button>
                <span class="status-pill" [class.online]="ws.online()">{{ ws.online() ? 'Online' : 'Offline' }}</span>
              </div>
            </div>

            @if (ws.settings(); as cfg) {
              <div class="field-group">
                <div class="field-block">
                  <label class="field-row">
                    <span>Primary LLM</span>
                    <lk-model-picker
                      [model]="String(cfg['default_model'] || '')"
                      [placeholder]="primaryPlaceholder()"
                      ariaLabel="Primary LLM"
                      [syncRev]="modelSyncRev()"
                      (modelChange)="savePatch({ default_model: $event })"
                    />
                  </label>
                  @if (ws.isModelUnavailable(String(cfg['default_model'] || ''))) {
                    <p class="unavailable-hint">
                      <span class="unavailable-badge">(unavailable)</span> Configured model <code class="mono">{{ String(cfg['default_model']) }}</code> is not in OpenCode’s available models list.
                    </p>
                  }
                  <p class="field-hint muted">
                    Used for chat, synthesis, analysis, dendrogram suggestions, and automated verification / spot-checks (/verify, post-read checks). Leave unset to use OpenCode’s own default.
                  </p>
                </div>

                <div class="field-block">
                  <label class="field-row">
                    <span>Secondary LLM</span>
                    <lk-model-picker
                      [model]="ws.smallModel()"
                      placeholder="Use Primary LLM"
                      ariaLabel="Secondary LLM"
                      [syncRev]="modelSyncRev()"
                      (modelChange)="savePatch({ small_model: $event })"
                    />
                  </label>
                  @if (ws.isModelUnavailable(ws.smallModel())) {
                    <p class="unavailable-hint">
                      <span class="unavailable-badge">(unavailable)</span> Configured model <code class="mono">{{ ws.smallModel() }}</code> is not in OpenCode’s available models list.
                    </p>
                  }
                  <p class="field-hint muted">
                    Secondary LLM for all /read extractions (both search and full mode, including --for and critique), manuscript checks (/verify --manuscript unless Verifier override is set), review Fill cells, blind second-reader &amp; Compare blind, full-source chat briefs (also configurable per chat), abstract screening, inbox, auto-naming, and PDF figure image descriptions (unless overridden below). Claim/note verification uses the Primary LLM unless overridden below. On single-GPU Ollama setups, leave unset to avoid model swapping.
                  </p>
                </div>

                <details class="adv-models">
                  <summary class="muted">Model overrides (verification &amp; image descriptions)</summary>
                  <div class="adv-models-body">
                    <div class="field-block">
                      <label class="field-row">
                        <span>Verifier model</span>
                        <lk-model-picker
                          [model]="String(cfg['verifier_model'] || '')"
                          placeholder="Use Primary LLM"
                          ariaLabel="Verifier model"
                          [syncRev]="modelSyncRev()"
                          (modelChange)="savePatch({ verifier_model: $event })"
                        />
                      </label>
                      @if (ws.isModelUnavailable(String(cfg['verifier_model'] || ''))) {
                        <p class="unavailable-hint"><span class="unavailable-badge">(unavailable)</span> Not in available models.</p>
                      }
                    </div>
                    <div class="field-block">
                      <label class="field-row">
                        <span>Second-reader model</span>
                        <lk-model-picker
                          [model]="String(cfg['second_reader_model'] || '')"
                          placeholder="Use Secondary LLM"
                          ariaLabel="Second-reader model"
                          [syncRev]="modelSyncRev()"
                          (modelChange)="savePatch({ second_reader_model: $event })"
                        />
                      </label>
                      @if (ws.isModelUnavailable(String(cfg['second_reader_model'] || ''))) {
                        <p class="unavailable-hint"><span class="unavailable-badge">(unavailable)</span> Not in available models.</p>
                      }
                    </div>
                    <div class="field-block">
                      <label class="field-row">
                        <span>Image description LLM</span>
                        <lk-model-picker
                          [model]="String(cfg['vision_model'] || '')"
                          placeholder="Use Primary LLM"
                          ariaLabel="Image description LLM"
                          [syncRev]="modelSyncRev()"
                          (modelChange)="savePatch({ vision_model: $event })"
                        />
                      </label>
                      @if (ws.isModelUnavailable(String(cfg['vision_model'] || ''))) {
                        <p class="unavailable-hint"><span class="unavailable-badge">(unavailable)</span> Not in available models.</p>
                      }
                      <p class="field-hint muted">
                        Optional LLM override for describing extracted PDF figure images. By default, figure images are sent to your configured LLM (Primary LLM, or Secondary LLM if unset, remote or local Ollama via OpenCode). Descriptions are leads only and never quotable evidence.
                      </p>
                    </div>
                  </div>
                </details>
              </div>

              <div class="field-group">
                <label class="check-row">
                  <input
                    type="checkbox"
                    [checked]="Boolean(cfg['auto_name_on_upload'])"
                    (change)="saveBoolSetting('auto_name_on_upload', $event)"
                  />
                  <span>Auto-name uploaded papers automatically</span>
                </label>
                <label class="check-row">
                  <input
                    type="checkbox"
                    [checked]="Boolean(cfg['auto_name_inspect_more'])"
                    (change)="saveBoolSetting('auto_name_inspect_more', $event)"
                  />
                  <span>Allow auto-name to inspect more pages if page 1 lacks metadata</span>
                </label>
                <label class="check-row">
                  <input
                    type="checkbox"
                    [checked]="Boolean(cfg['describe_figures_on_upload'])"
                    (change)="saveBoolSetting('describe_figures_on_upload', $event)"
                  />
                  <span>Describe PDF figure images automatically on upload</span>
                </label>
                <label class="check-row">
                  <input
                    type="checkbox"
                    [checked]="Boolean(cfg['extract_on_add'])"
                    (change)="saveBoolSetting('extract_on_add', $event)"
                  />
                  <span>Extract claims automatically when adding a source (one source at a time)</span>
                </label>
                <label class="check-row">
                  <input
                    type="checkbox"
                    [checked]="Boolean(cfg['verify_after_read'])"
                    (change)="saveBoolSetting('verify_after_read', $event)"
                  />
                  <span>Check new claims automatically after reading (uses Primary LLM / verifier override)</span>
                </label>
                <label class="field-row">
                  <span>Upcoming TODO deadlines on Desk (days)</span>
                  <input
                    type="number"
                    class="days-input"
                    min="0"
                    max="365"
                    aria-label="Upcoming TODO deadlines window in days"
                    [value]="Number(cfg['todo_upcoming_days'] ?? 4)"
                    (change)="saveIntSetting('todo_upcoming_days', $event, 0, 365, 4)"
                  />
                </label>
              </div>

              <lk-settings-claim-types />
              <lk-settings-embeddings [cfg]="cfg" [semanticWeight]="effectiveSemanticWeight(cfg)" />
              <lk-settings-search [cfg]="cfg" (semanticWeightChange)="semanticWeightPreview.set($event)" />

              <a href="/api/export/workspace" download="litkit-workspace.zip">Export workspace (.zip)</a>
            }
          </div>
        </aside>
      </div>
    }
  `,
  styles: [`
    .drawer-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(16, 16, 20, 0.36);
      display: flex;
      justify-content: flex-end;
      z-index: 80;
    }
    .drawer {
      width: min(460px, 100vw);
      height: 100%;
      background: var(--surface);
      border-left: 1px solid var(--border);
      box-shadow: var(--shadow-md);
      display: flex;
      flex-direction: column;
    }
    .drawer-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.9rem 1.15rem;
      border-bottom: 1px solid var(--border);
    }
    .drawer-head h2 { margin: 0; }
    .drawer-body {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 1rem 1.15rem 2rem;
    }
    .agent-error {
      margin-top: 0.25rem;
      font-size: 0.78rem;
      color: var(--danger-fg);
      overflow-wrap: anywhere;
    }
    .unavailable-hint {
      margin: 0.15rem 0 0;
      font-size: 0.76rem;
      color: var(--warn-fg);
    }
    .status-box {
      padding: 0.75rem 0.9rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      margin-bottom: 1rem;
    }
    .status-box h3 { margin-bottom: 0.2rem; }
    .status-pill {
      padding: 0.14rem 0.55rem;
      border-radius: 999px;
      font-size: 0.76rem;
      font-weight: 600;
      background: var(--warn-bg);
      color: var(--warn-fg);
    }
    .status-pill.online { background: var(--ok-bg); color: var(--ok-fg); }
    .field-group {
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
      padding: 0.85rem 0;
      border-top: 1px solid var(--border);
    }
    .field-block {
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
    }
    .field-hint {
      margin: 0;
      font-size: 0.77rem;
      line-height: 1.4;
    }
    .adv-models {
      margin-top: 0.25rem;
      padding-top: 0.45rem;
      border-top: 1px dashed var(--border);
    }
    .adv-models summary {
      cursor: pointer;
      font-size: 0.8rem;
      font-weight: 550;
    }
    .adv-models-body {
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
      margin-top: 0.55rem;
    }
    .field-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      font-size: 0.88rem;
    }
    .check-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.88rem;
      cursor: pointer;
    }
    .days-input {
      width: 72px;
      min-height: 30px;
      text-align: right;
    }
  `],
})
export class SettingsDrawerComponent {
  readonly ws = inject(WorkspaceStateService);
  private readonly events = inject(EventsService);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly Number = Number;

  readonly modelSyncRev = signal(0);
  readonly semanticWeightPreview = signal<number | null>(null);

  readonly primaryPlaceholder = computed(() => {
    const ocDef = this.ws.opencodeDefaultModel();
    if (!ocDef) return 'OpenCode default';
    return `OpenCode default (${shortModelName(ocDef)})`;
  });

  constructor() {
    effect(() => {
      const open = this.ws.settingsOpen();
      this.events.jobsRevision();
      this.events.revision();
      if (!open) {
        this.semanticWeightPreview.set(null);
        return;
      }
      untracked(() => {
        void this.ws.refreshAgent();
      });
    });
  }

  closeDrawer(): void {
    this.ws.closeSettings();
  }

  effectiveSemanticWeight(cfg: Record<string, unknown>): number {
    const prev = this.semanticWeightPreview();
    if (prev !== null) return prev;
    const raw = Number(cfg['search_semantic_weight'] ?? 0.5);
    return Number.isFinite(raw) ? raw : 0.5;
  }

  async saveBoolSetting(key: string, ev: Event): Promise<void> {
    const el = ev.target as HTMLInputElement;
    const ok = await this.savePatch({ [key]: el.checked });
    if (!ok) {
      el.checked = Boolean(this.ws.settings()?.[key]);
    }
  }

  async saveIntSetting(key: string, ev: Event, min: number, max: number, fallback: number): Promise<void> {
    const el = ev.target as HTMLInputElement;
    const parsed = Number.parseInt(el.value, 10);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      el.value = String(this.ws.settings()?.[key] ?? fallback);
      return;
    }
    const ok = await this.savePatch({ [key]: parsed });
    if (!ok) {
      el.value = String(this.ws.settings()?.[key] ?? fallback);
    }
  }

  async savePatch(patch: Record<string, unknown>): Promise<boolean> {
    const ok = await this.ws.updateSettings(patch);
    if (!ok) {
      this.modelSyncRev.update((v) => v + 1);
    }
    return ok;
  }
}
