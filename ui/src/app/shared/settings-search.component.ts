import { Component, inject, input, output, signal } from '@angular/core';
import { WorkspaceStateService } from '../core/workspace-state.service';

@Component({
  selector: 'lk-settings-search',
  standalone: true,
  template: `
    @let c = cfg();
    <div class="field-group">
      <div class="row between">
        <h3>Search Settings</h3>
        <button
          type="button"
          class="ghost sm"
          [disabled]="isSearchDefaults(c)"
          (click)="resetSearchDefaults()"
        >
          Reset defaults
        </button>
      </div>

      <div class="field-block">
        <div class="field-row">
          <span>Semantic / Lexical balance</span>
          <span class="mono small-val">{{ semanticBalanceLabel(c) }}</span>
        </div>
        <div class="seg preset-seg" role="group" aria-label="Search balance presets">
          <button type="button" [class.active]="semanticWeightDisplay(c) === 0" (click)="setSemanticPreset(0)">Lexical</button>
          <button type="button" [class.active]="semanticWeightDisplay(c) === 0.5" (click)="setSemanticPreset(0.5)">Balanced</button>
          <button type="button" [class.active]="semanticWeightDisplay(c) === 1" (click)="setSemanticPreset(1)">Semantic</button>
        </div>
        <input
          type="range"
          class="range-input"
          min="0"
          max="1"
          step="0.05"
          aria-label="Semantic weight"
          [value]="semanticWeightDisplay(c)"
          (input)="onSemanticSliderInput($event)"
          (change)="onSemanticSliderCommit($event)"
        />
        <p class="field-hint muted">Fine-tune weighting between keyword matches (0%) and semantic similarity (100%).</p>
      </div>

      <div class="field-block">
        <label class="field-row">
          <span>Default result limit</span>
          <input
            type="number"
            class="num-input"
            min="1"
            max="200"
            step="1"
            [value]="Number(c['search_default_limit'] ?? 10)"
            (change)="saveNumericSetting('search_default_limit', $event, 1, 200, 10, true)"
          />
        </label>
        <p class="field-hint muted">Max hits returned when a search does not pass an explicit limit (1–200).</p>
      </div>

      <div class="field-block">
        <label class="check-row">
          <input
            type="checkbox"
            [checked]="c['search_context_paragraphs'] !== false"
            (change)="saveBoolSetting('search_context_paragraphs', $event)"
          />
          <span>Include surrounding paragraphs in search results</span>
        </label>
        <p class="field-hint muted">Return the preceding and following paragraph alongside matched passages in workspace and agent search.</p>
      </div>

      <details class="adv-models">
        <summary class="muted">Advanced search tuning</summary>
        <div class="adv-models-body tuning-block" [class.is-dimmed]="semanticWeightDisplay(c) <= 0">
          @if (semanticWeightDisplay(c) <= 0) {
            <p class="field-hint muted">Hybrid &amp; semantic parameters below apply when semantic weight is above 0%.</p>
          }

          <div class="field-block">
            <label class="field-row">
              <span>RRF constant (k)</span>
              <input
                type="number"
                class="num-input"
                min="1"
                max="1000"
                step="1"
                [disabled]="semanticWeightDisplay(c) <= 0"
                [value]="Number(c['search_rrf_k'] ?? 60)"
                (change)="saveNumericSetting('search_rrf_k', $event, 1, 1000, 60, true)"
              />
            </label>
            <p class="field-hint muted">Smoothing constant in Reciprocal Rank Fusion; lower values emphasize top ranks more sharply.</p>
          </div>

          <div class="field-block">
            <label class="field-row">
              <span>Candidate pool size</span>
              <input
                type="number"
                class="num-input"
                min="20"
                max="2000"
                step="10"
                [disabled]="semanticWeightDisplay(c) <= 0"
                [value]="Number(c['search_candidate_pool'] ?? 100)"
                (change)="saveNumericSetting('search_candidate_pool', $event, 20, 2000, 100, true)"
              />
            </label>
            <p class="field-hint muted">Minimum candidates pulled from each retriever before rank fusion (20–2000).</p>
          </div>

          <div class="field-block">
            <label class="field-row">
              <span>Inline auto-embed cap</span>
              <input
                type="number"
                class="num-input"
                min="0"
                max="256"
                step="1"
                [disabled]="semanticWeightDisplay(c) <= 0"
                [value]="Number(c['search_auto_embed_max'] ?? 32)"
                (change)="saveNumericSetting('search_auto_embed_max', $event, 0, 256, 32, true)"
              />
            </label>
            <p class="field-hint muted">Max unindexed units embedded on the fly during live search (0 disables inline embedding).</p>
          </div>

          <div class="field-block">
            <label class="check-row">
              <input
                type="checkbox"
                [disabled]="semanticWeightDisplay(c) <= 0"
                [checked]="Boolean(c['search_score_floor'])"
                (change)="saveBoolSetting('search_score_floor', $event)"
              />
              <span>Filter low-similarity hits (cosine floor)</span>
            </label>
            <p class="field-hint muted">Drop semantic candidates below the minimum cosine or too far below the top hit.</p>
          </div>

          @if (Boolean(c['search_score_floor'])) {
            <div class="sub-fields">
              <div class="field-block">
                <label class="field-row">
                  <span>Min cosine similarity</span>
                  <input
                    type="number"
                    class="num-input"
                    min="0"
                    max="1"
                    step="0.05"
                    [disabled]="semanticWeightDisplay(c) <= 0"
                    [value]="Number(c['search_min_cosine'] ?? 0.2)"
                    (change)="saveNumericSetting('search_min_cosine', $event, 0, 1, 0.2, false)"
                  />
                </label>
                <p class="field-hint muted">Absolute cosine similarity floor (0.0–1.0).</p>
              </div>
              <div class="field-block">
                <label class="field-row">
                  <span>Max drop from top hit</span>
                  <input
                    type="number"
                    class="num-input"
                    min="0"
                    max="1"
                    step="0.05"
                    [disabled]="semanticWeightDisplay(c) <= 0"
                    [value]="Number(c['search_near_margin'] ?? 0.15)"
                    (change)="saveNumericSetting('search_near_margin', $event, 0, 1, 0.15, false)"
                  />
                </label>
                <p class="field-hint muted">Max cosine gap below the top hit’s score (0.0–1.0).</p>
              </div>
            </div>
          }
        </div>
      </details>
    </div>
  `,
  styles: [`
    .field-group { display: flex; flex-direction: column; gap: 0.65rem; padding: 0.85rem 0; border-top: 1px solid var(--border); }
    .field-block { display: flex; flex-direction: column; gap: 0.2rem; }
    .field-row { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; font-size: 0.88rem; }
    .check-row { display: flex; align-items: center; gap: 0.5rem; font-size: 0.88rem; cursor: pointer; }
    .field-hint { margin: 0; font-size: 0.77rem; line-height: 1.4; }
    .num-input { width: 96px; min-height: 28px; font-size: 0.82rem; padding: 0.2rem 0.45rem; text-align: right; }
    .range-input { width: 100%; margin: 0.15rem 0; }
    .small-val { font-size: 0.78rem; color: var(--muted); }
    .preset-seg { margin: 0.2rem 0 0.15rem; align-self: flex-start; }
    .adv-models { margin-top: 0.25rem; padding-top: 0.45rem; border-top: 1px dashed var(--border); }
    .adv-models summary { cursor: pointer; font-size: 0.8rem; font-weight: 550; }
    .adv-models-body { display: flex; flex-direction: column; gap: 0.55rem; margin-top: 0.55rem; }
    .tuning-block { display: flex; flex-direction: column; gap: 0.65rem; transition: opacity 120ms ease; }
    .tuning-block.is-dimmed { opacity: 0.55; }
    .sub-fields { display: flex; flex-direction: column; gap: 0.5rem; padding-left: 0.85rem; border-left: 2px solid var(--border); }
  `],
})
export class SettingsSearchComponent {
  private readonly ws = inject(WorkspaceStateService);
  readonly Boolean = Boolean;
  readonly Number = Number;

  readonly cfg = input.required<Record<string, unknown>>();
  readonly semanticWeightChange = output<number | null>();

  private readonly semanticPreview = signal<number | null>(null);

  isSearchDefaults(cfg: Record<string, unknown>): boolean {
    return (
      Number(cfg['search_semantic_weight'] ?? 0.5) === 0.5 &&
      Number(cfg['search_rrf_k'] ?? 60) === 60 &&
      Number(cfg['search_candidate_pool'] ?? 100) === 100 &&
      Number(cfg['search_default_limit'] ?? 10) === 10 &&
      (cfg['search_context_paragraphs'] ?? true) === true &&
      Boolean(cfg['search_score_floor']) === false &&
      Number(cfg['search_min_cosine'] ?? 0.2) === 0.2 &&
      Number(cfg['search_near_margin'] ?? 0.15) === 0.15 &&
      Number(cfg['search_auto_embed_max'] ?? 32) === 32
    );
  }

  semanticWeightDisplay(cfg: Record<string, unknown>): number {
    const preview = this.semanticPreview();
    if (preview !== null) return preview;
    const raw = Number(cfg['search_semantic_weight'] ?? 0.5);
    return Number.isFinite(raw) ? raw : 0.5;
  }

  semanticBalanceLabel(cfg: Record<string, unknown>): string {
    const w = this.semanticWeightDisplay(cfg);
    const semPct = Math.round(w * 100);
    if (semPct <= 0) return 'Lexical only (BM25)';
    if (semPct >= 100) return 'Semantic only';
    return `${semPct}% Semantic / ${100 - semPct}% Lexical`;
  }

  async setSemanticPreset(val: number): Promise<void> {
    this.semanticPreview.set(val);
    this.semanticWeightChange.emit(val);
    try {
      await this.ws.updateSettings({ search_semantic_weight: val });
    } finally {
      this.semanticPreview.set(null);
      this.semanticWeightChange.emit(null);
    }
  }

  onSemanticSliderInput(ev: Event): void {
    const v = Number((ev.target as HTMLInputElement).value);
    if (Number.isFinite(v)) {
      this.semanticPreview.set(v);
      this.semanticWeightChange.emit(v);
    }
  }

  async onSemanticSliderCommit(ev: Event): Promise<void> {
    const v = Number((ev.target as HTMLInputElement).value);
    if (!Number.isFinite(v)) {
      this.semanticPreview.set(null);
      this.semanticWeightChange.emit(null);
      return;
    }
    const clamped = Math.min(1, Math.max(0, Math.round(v * 100) / 100));
    this.semanticPreview.set(clamped);
    this.semanticWeightChange.emit(clamped);
    try {
      await this.ws.updateSettings({ search_semantic_weight: clamped });
    } finally {
      this.semanticPreview.set(null);
      this.semanticWeightChange.emit(null);
    }
  }

  async saveBoolSetting(key: string, ev: Event): Promise<void> {
    const el = ev.target as HTMLInputElement;
    const ok = await this.ws.updateSettings({ [key]: el.checked });
    if (!ok) {
      const stored = this.ws.settings()?.[key];
      const fallback = key === 'search_context_paragraphs' ? true : false;
      el.checked = stored === undefined ? fallback : Boolean(stored);
    }
  }

  async saveNumericSetting(
    key: string,
    ev: Event,
    min: number,
    max: number,
    fallback: number,
    integer: boolean,
  ): Promise<void> {
    const el = ev.target as HTMLInputElement;
    const raw = el.value.trim();
    const saved = String(this.ws.settings()?.[key] ?? fallback);
    if (!raw) {
      el.value = saved;
      return;
    }
    const parsed = integer ? Math.round(Number(raw)) : Number(raw);
    if (!Number.isFinite(parsed)) {
      el.value = saved;
      return;
    }
    const bounded = Math.min(max, Math.max(min, parsed));
    const clamped = integer ? bounded : Math.round(bounded * 10000) / 10000;
    el.value = String(clamped);
    const ok = await this.ws.updateSettings({ [key]: clamped });
    if (!ok) el.value = saved;
  }

  async resetSearchDefaults(): Promise<void> {
    this.semanticPreview.set(0.5);
    this.semanticWeightChange.emit(0.5);
    try {
      await this.ws.updateSettings({
        search_semantic_weight: 0.5,
        search_rrf_k: 60,
        search_candidate_pool: 100,
        search_default_limit: 10,
        search_context_paragraphs: true,
        search_score_floor: false,
        search_min_cosine: 0.2,
        search_near_margin: 0.15,
        search_auto_embed_max: 32,
      });
    } finally {
      this.semanticPreview.set(null);
      this.semanticWeightChange.emit(null);
    }
  }
}
