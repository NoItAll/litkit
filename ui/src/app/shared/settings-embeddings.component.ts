import { Component, ElementRef, afterRenderEffect, computed, inject, input, signal, viewChild } from '@angular/core';
import { ApiService } from '../core/api.service';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { type EmbeddingModelOption, WorkspaceStateService } from '../core/workspace-state.service';

@Component({
  selector: 'lk-settings-embeddings',
  standalone: true,
  template: `
    @let c = cfg();
    <div class="field-group">
      <div class="row between">
        <h3>Embedding Model</h3>
        <div class="row">
          <button
            type="button"
            class="ghost sm"
            [disabled]="ws.refreshingEmbeddings()"
            (click)="ws.refreshEmbeddings()"
            title="Reload available embedding models"
          >
            {{ ws.refreshingEmbeddings() ? 'Refreshing…' : 'Refresh' }}
          </button>
          @if (ws.embeddingStatus(); as emb) {
            <span class="status-pill" [class.online]="emb.ok">{{ emb.ok ? 'Ollama' : 'Offline' }}</span>
          }
        </div>
      </div>

      <div class="field-block">
        <label class="field-row">
          <span>Model</span>
          <select
            #embedModelSelect
            class="model-select"
            aria-label="Embedding model"
            (change)="saveTextSetting('embed_model', $event, true)"
          >
            <option value="" [selected]="String(c['embed_model'] || '') === ''">{{ embedDefaultLabel() }}</option>
            @if (likelyEmbedModels().length > 0) {
              <optgroup label="Embedding models">
                @for (m of likelyEmbedModels(); track m.id) {
                  <option [value]="m.id" [selected]="String(c['embed_model'] || '') === m.id">{{ embedOptionLabel(m) }}</option>
                }
              </optgroup>
            }
            @if (otherEmbedModels().length > 0) {
              <optgroup label="Other local models">
                @for (m of otherEmbedModels(); track m.id) {
                  <option [value]="m.id" [selected]="String(c['embed_model'] || '') === m.id">{{ embedOptionLabel(m) }}</option>
                }
              </optgroup>
            }
            @if (String(c['embed_model'] || '') && !hasEmbedModel(String(c['embed_model'] || ''))) {
              <option [value]="String(c['embed_model'] || '')" [selected]="true">
                {{ String(c['embed_model'] || '') }}@if (ws.embeddingStatus()?.ok) { (unavailable) }
              </option>
            }
          </select>
        </label>
        @if (ws.embeddingStatus()?.ok && String(c['embed_model'] || '') && !hasEmbedModel(String(c['embed_model'] || ''))) {
          <p class="unavailable-hint">
            <span class="unavailable-badge">(unavailable)</span> Embedding model <code class="mono">{{ String(c['embed_model']) }}</code> is not available in Ollama.
          </p>
        }
        @if (ws.embeddingStatus(); as emb) {
          @if (!emb.ok) {
            <p class="field-hint muted">
              Ollama unreachable on the host — start Ollama to list models or embed.
              Active: <code class="mono">{{ emb.active_model }}</code>
            </p>
          } @else if (emb.total_units === 0) {
            <p class="field-hint muted">
              Active: <code class="mono">{{ emb.active_model }}</code> · No search units yet.
            </p>
          } @else if (emb.indexed_units < emb.total_units && semanticWeight() > 0) {
            <div class="callout-warn">
              <div class="callout-text">
                <strong>Index out of date</strong>
                <span>{{ emb.indexed_units }} / {{ emb.total_units }} units indexed for <code class="mono">{{ emb.active_model }}</code>. Rebuild to use semantic search with this model.</span>
              </div>
              <button type="button" class="primary sm" [disabled]="rebuildingIndex()" (click)="rebuildSearchIndex()">
                {{ rebuildingIndex() ? 'Rebuilding…' : 'Rebuild Index' }}
              </button>
            </div>
          } @else {
            <div class="row between index-ok-row">
              <span class="field-hint muted">
                Active: <code class="mono">{{ emb.active_model }}</code> · {{ emb.indexed_units }} / {{ emb.total_units }} indexed
              </span>
              <button type="button" class="ghost sm" [disabled]="rebuildingIndex() || !emb.ok" (click)="rebuildSearchIndex()">
                {{ rebuildingIndex() ? 'Rebuilding…' : 'Rebuild' }}
              </button>
            </div>
          }
        } @else {
          <div class="row between">
            <span class="field-hint muted">Recompute embeddings for the active model.</span>
            <button type="button" class="ghost sm" [disabled]="rebuildingIndex()" (click)="rebuildSearchIndex()">
              {{ rebuildingIndex() ? 'Rebuilding…' : 'Rebuild Index' }}
            </button>
          </div>
        }
      </div>

      <details class="adv-models">
        <summary class="muted">Custom model &amp; prefixes</summary>
        <div class="adv-models-body">
          <div class="field-block">
            <label class="field-row">
              <span>Custom model</span>
              <input
                type="text"
                class="compact-input"
                placeholder="e.g. nomic-embed-text:latest"
                [value]="String(c['embed_model'] || '')"
                (change)="saveTextSetting('embed_model', $event, true)"
              />
            </label>
            <p class="field-hint muted">Enter any local model name (leave empty for environment default). Press Enter or blur to save.</p>
          </div>
          <label class="field-row">
            <span>Query prefix</span>
            <input
              type="text"
              class="compact-input"
              placeholder="Auto (model / env default)"
              [value]="String(c['embed_query_prefix'] || '')"
              (change)="saveTextSetting('embed_query_prefix', $event, false)"
            />
          </label>
          <label class="field-row">
            <span>Document prefix</span>
            <input
              type="text"
              class="compact-input"
              placeholder="Auto (env default)"
              [value]="String(c['embed_doc_prefix'] || '')"
              (change)="saveTextSetting('embed_doc_prefix', $event, false)"
            />
          </label>
        </div>
      </details>
    </div>
  `,
  styles: [`
    .field-group { display: flex; flex-direction: column; gap: 0.65rem; padding: 0.85rem 0; border-top: 1px solid var(--border); }
    .field-block { display: flex; flex-direction: column; gap: 0.2rem; }
    .field-row { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; font-size: 0.88rem; }
    .field-hint { margin: 0; font-size: 0.77rem; line-height: 1.4; }
    .status-pill { padding: 0.14rem 0.55rem; border-radius: 999px; font-size: 0.76rem; font-weight: 600; background: var(--warn-bg); color: var(--warn-fg); }
    .status-pill.online { background: var(--ok-bg); color: var(--ok-fg); }
    .model-select { min-height: 30px; max-width: 240px; font-size: 0.8rem; padding: 0 0.5rem; text-overflow: ellipsis; }
    .compact-input { width: 210px; min-height: 28px; font-size: 0.8rem; padding: 0.2rem 0.45rem; }
    .unavailable-hint { margin: 0.15rem 0 0; font-size: 0.76rem; color: var(--warn-fg); }
    .callout-warn { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; margin-top: 0.35rem; padding: 0.6rem 0.75rem; border: 1px solid var(--warn-fg); border-radius: var(--radius-sm); background: var(--warn-bg); color: var(--warn-fg); font-size: 0.8rem; line-height: 1.35; }
    .callout-text { display: flex; flex-direction: column; gap: 0.15rem; }
    .index-ok-row { margin-top: 0.2rem; }
    .adv-models { margin-top: 0.25rem; padding-top: 0.45rem; border-top: 1px dashed var(--border); }
    .adv-models summary { cursor: pointer; font-size: 0.8rem; font-weight: 550; }
    .adv-models-body { display: flex; flex-direction: column; gap: 0.55rem; margin-top: 0.55rem; }
  `],
})
export class SettingsEmbeddingsComponent {
  readonly ws = inject(WorkspaceStateService);
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  readonly String = String;

  readonly cfg = input.required<Record<string, unknown>>();
  readonly semanticWeight = input<number>(0.5);

  readonly rebuildingIndex = signal(false);
  private readonly embedModelSelect = viewChild<ElementRef<HTMLSelectElement>>('embedModelSelect');

  readonly likelyEmbedModels = computed<EmbeddingModelOption[]>(() =>
    (this.ws.embeddingStatus()?.models ?? []).filter((m) => m.likely_embedding),
  );

  readonly otherEmbedModels = computed<EmbeddingModelOption[]>(() =>
    (this.ws.embeddingStatus()?.models ?? []).filter((m) => !m.likely_embedding),
  );

  readonly embedDefaultLabel = computed(() => {
    const def = this.ws.embeddingStatus()?.default_model;
    return def ? `Default (${def})` : 'Environment default';
  });

  constructor() {
    afterRenderEffect(() => {
      const cfg = this.cfg();
      this.ws.embeddingStatus();
      const embEl = this.embedModelSelect()?.nativeElement;
      if (embEl && cfg) {
        const want = String(cfg['embed_model'] || '');
        if (embEl.value !== want) embEl.value = want;
      }
    });
  }

  embedOptionLabel(m: EmbeddingModelOption): string {
    return m.parameter_size ? `${m.name} (${m.parameter_size})` : m.name;
  }

  hasEmbedModel(id: string): boolean {
    return (this.ws.embeddingStatus()?.models ?? []).some((m) => m.id === id);
  }

  async saveTextSetting(key: string, ev: Event, trim: boolean): Promise<void> {
    const el = ev.target as HTMLInputElement | HTMLSelectElement;
    const val = trim ? el.value.trim() : el.value;
    const ok = await this.ws.updateSettings({ [key]: val });
    if (!ok) {
      el.value = String(this.ws.settings()?.[key] ?? '');
    } else if (trim) {
      el.value = val;
    }
  }

  async rebuildSearchIndex(): Promise<void> {
    this.rebuildingIndex.set(true);
    try {
      const res = await this.api.client.POST('/api/search/index');
      if (!res.response.ok) {
        this.toast.show(extractError(res.error, `Index rebuild failed (${res.response.status})`), 'error');
      } else {
        const d = (res.data as Record<string, unknown> | undefined) ?? {};
        const emb = Number(d['embedded'] ?? 0);
        const cached = Number(d['cached'] ?? 0);
        const model = String(d['model'] ?? '');
        this.toast.show(
          model ? `Indexed ${emb + cached} units (${emb} new) with ${model}` : 'Search index rebuilt',
          'success',
        );
        await this.ws.refreshEmbeddings();
      }
    } catch (e) {
      this.toast.show(extractError(e, 'Index rebuild failed'), 'error');
    } finally {
      this.rebuildingIndex.set(false);
    }
  }
}
