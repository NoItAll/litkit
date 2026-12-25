import { Component, ElementRef, HostListener, afterRenderEffect, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { ApiService } from '../core/api.service';
import { EventsService } from '../core/events.service';
import { ToastService } from '../core/toast.service';
import { extractError, shortModelName } from '../core/ui-utils';
import { EmbeddingModelOption, WorkspaceStateService, firstLine } from '../core/workspace-state.service';
import { ModelPickerComponent } from './model-picker.component';
import { SafeMarkdownComponent } from './safe-markdown.component';

export interface UndoableChatSession {
  id: string;
  title: string;
  kind: string;
  sessionIds: string[];
  updatedAt: string;
}

export const JOBS_PAGE_SIZE = 5;
export const CHATS_PAGE_SIZE = 5;

export function toUndoableChatSessions(
  rows: Record<string, unknown>[],
  jobSessionIds: ReadonlySet<string>,
): UndoableChatSession[] {
  const out: UndoableChatSession[] = [];
  for (const ch of rows) {
    const sids = new Set<string>();
    const topSid = String(ch['session_id'] ?? '').trim();
    if (topSid && !jobSessionIds.has(topSid)) sids.add(topSid);
    const msgs = (ch['messages'] as Record<string, unknown>[] | undefined) ?? [];
    for (const m of msgs) {
      const msid = String(m['session_id'] ?? '').trim();
      if (msid && !jobSessionIds.has(msid)) sids.add(msid);
    }
    if (sids.size === 0) continue;
    out.push({
      id: String(ch['id'] ?? ''),
      title: String(ch['title'] || 'Chat session'),
      kind: String(ch['kind'] || 'chat'),
      sessionIds: Array.from(sids),
      updatedAt: String(ch['updated_at'] ?? ''),
    });
  }
  return out;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

@Component({
  selector: 'lk-settings-drawer',
  standalone: true,
  imports: [ModelPickerComponent, SafeMarkdownComponent],
  template: `
    @if (ws.settingsOpen()) {
      <div class="drawer-backdrop" (click)="closeDrawer()">
        <aside
          #drawerEl
          class="drawer"
          role="dialog"
          aria-modal="true"
          aria-label="Settings and Jobs"
          tabindex="-1"
          (click)="$event.stopPropagation()"
          (keydown)="onDrawerKeydown($event)"
        >
          <header class="drawer-head">
            <h2>Settings &amp; Jobs</h2>
            <button #closeBtn type="button" class="ghost sm" (click)="closeDrawer()" aria-label="Close drawer">✕</button>
          </header>

          <div class="drawer-tabs">
            <div class="seg">
              <button type="button" [class.active]="ws.settingsTab() === 'jobs'" (click)="selectTab('jobs')">
                Jobs @if (runningJobs().length > 0) { ({{ runningJobs().length }}) }
              </button>
              <button type="button" [class.active]="ws.settingsTab() === 'settings'" (click)="selectTab('settings')">Settings</button>
            </div>
          </div>

          <div class="drawer-body">
            @if (ws.settingsTab() === 'jobs') {
              @if (runningJobs().length > 0) {
                <h3>Running</h3>
                <div class="stack mb">
                  @for (j of runningJobs(); track j['id']) {
                    <div class="job-card running">
                      <div class="row between">
                        <strong class="mono">/{{ j['cmd'] }} {{ j['args_text'] }}</strong>
                        <button type="button" class="danger sm" (click)="stopJob(String(j['id']))">Stop</button>
                      </div>
                      <div class="muted job-live">{{ liveStatus(String(j['id'])) || 'Running…' }}</div>
                    </div>
                  }
                </div>
              }

              <div class="row between section-head">
                <h3>Recent Jobs</h3>
                @if (jobsCountLabel()) {
                  <span class="muted section-count">{{ jobsCountLabel() }}</span>
                }
              </div>
              @if (visibleRecentJobs().length === 0) {
                <div class="empty mb">No recent background jobs.</div>
              } @else {
                <div class="stack mb-sm">
                  @for (j of visibleRecentJobs(); track j['id']) {
                    <div class="job-card" [class.failed]="j['status'] === 'error'">
                      <div class="row between">
                        <div class="job-title">
                          <span class="mono">/{{ j['cmd'] }}</span>
                          @if (j['args_text']) { <span class="mono muted"> {{ j['args_text'] }}</span> }
                        </div>
                        <div class="row">
                          <span class="chip" [class.chip-danger]="j['status'] === 'error'">{{ j['status'] }}</span>
                          @if (j['session_id']) {
                            <button type="button" class="ghost sm" (click)="undoSession(String(j['session_id']))">Undo</button>
                          }
                        </div>
                      </div>
                      @if (jobMeta(j)) {
                        <div class="muted job-meta">{{ jobMeta(j) }}</div>
                      }
                      @if (j['status'] === 'error' && jobErrorLine(j)) {
                        <div class="job-error" role="alert">{{ jobErrorLine(j) }}</div>
                      }
                      @if (j['output_md']) {
                        <details class="job-output" (toggle)="onJobOutputToggle(String(j['id']), $event)">
                          <summary>Output</summary>
                          @if (isJobOutputExpanded(String(j['id']))) {
                            <div class="prose">
                              <lk-safe-markdown [markdown]="String(j['output_md'])" />
                            </div>
                          }
                        </details>
                      }
                    </div>
                  }
                </div>
                @if (hasMoreRecentJobs() || canCollapseJobs()) {
                  <div class="row pager-row mb">
                    @if (hasMoreRecentJobs()) {
                      <button type="button" class="ghost sm" [disabled]="loadingMoreJobs()" (click)="showMoreJobs()">
                        {{ loadingMoreJobs() ? 'Loading…' : 'Show more jobs' }}
                      </button>
                    }
                    @if (canCollapseJobs()) {
                      <button type="button" class="ghost sm" (click)="showLessJobs()">Show less</button>
                    }
                  </div>
                } @else {
                  <div class="mb"></div>
                }
              }

              @if (visibleChats().length > 0 || hasMoreChats()) {
                <div class="row between section-head">
                  <h3>Chat Sessions</h3>
                  @if (chatsCountLabel()) {
                    <span class="muted section-count">{{ chatsCountLabel() }}</span>
                  }
                </div>
                <p class="field-hint muted mb-sm">Undo workspace changes recorded by chats with “Allow proposals”.</p>
                <div class="stack mb-sm">
                  @for (c of visibleChats(); track c.id) {
                    <div class="chat-session-card">
                      <div class="row between">
                        <div class="job-title">
                          <span>{{ c.title }}</span>
                          <span class="muted"> · {{ c.kind }}</span>
                        </div>
                        <button type="button" class="ghost sm" (click)="undoSession(c.sessionIds)">Undo</button>
                      </div>
                      @if (c.updatedAt) {
                        <div class="muted job-meta">{{ formatTime(c.updatedAt) }}</div>
                      }
                    </div>
                  }
                </div>
                @if (hasMoreChats() || canCollapseChats()) {
                  <div class="row pager-row">
                    @if (hasMoreChats()) {
                      <button type="button" class="ghost sm" [disabled]="loadingMoreChats()" (click)="showMoreChats()">
                        {{ loadingMoreChats() ? 'Loading…' : 'Show more chats' }}
                      </button>
                    }
                    @if (canCollapseChats()) {
                      <button type="button" class="ghost sm" (click)="showLessChats()">Show less</button>
                    }
                  </div>
                }
              }
            }

            @if (ws.settingsTab() === 'settings') {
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
                    (click)="refreshModels()"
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
                      <p class="unavailable-hint"><span class="unavailable-badge">(unavailable)</span> Configured model <code class="mono">{{ String(cfg['default_model']) }}</code> is not in OpenCode’s available models list.</p>
                    }
                    <p class="field-hint muted">Used for chat, synthesis, analysis, review Fill cells, and automated verification / spot-checks (/verify, post-read checks, blind second-reader). Leave unset to use OpenCode’s own default.</p>
                  </div>

                  <div class="field-block">
                    <label class="field-row">
                      <span>Secondary LLM</span>
                      <lk-model-picker
                        [model]="String(cfg['small_model'] || '')"
                        placeholder="Use Primary LLM"
                        ariaLabel="Secondary LLM"
                        [syncRev]="modelSyncRev()"
                        (modelChange)="savePatch({ small_model: $event })"
                      />
                    </label>
                    @if (ws.isModelUnavailable(String(cfg['small_model'] || ''))) {
                      <p class="unavailable-hint"><span class="unavailable-badge">(unavailable)</span> Configured model <code class="mono">{{ String(cfg['small_model']) }}</code> is not in OpenCode’s available models list.</p>
                    }
                    <p class="field-hint muted">Secondary LLM for /read extraction (both search and full mode, except --for and critique), full-source chat briefs (also configurable per chat), abstract screening, inbox, and auto-naming. Automated verification and spot-checks use the Primary LLM unless overridden below. On single-GPU Ollama setups, leave unset to avoid model swapping.</p>
                  </div>

                  <details class="adv-models">
                    <summary class="muted">Verification model overrides (defaults to Primary LLM)</summary>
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
                            placeholder="Use Primary LLM"
                            ariaLabel="Second-reader model"
                            [syncRev]="modelSyncRev()"
                            (modelChange)="savePatch({ second_reader_model: $event })"
                          />
                        </label>
                        @if (ws.isModelUnavailable(String(cfg['second_reader_model'] || ''))) {
                          <p class="unavailable-hint"><span class="unavailable-badge">(unavailable)</span> Not in available models.</p>
                        }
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
                    <span>Extract mode</span>
                    <select
                      #extractModeSelect
                      (change)="saveSelectSetting('extract_mode', $event, 'search')"
                    >
                      <option value="search" [selected]="String(cfg['extract_mode'] || 'search') === 'search'">search (relevant passages, faster)</option>
                      <option value="full" [selected]="String(cfg['extract_mode'] || 'search') === 'full'">full (whole text, slower)</option>
                    </select>
                  </label>
                </div>

                <div class="field-group">
                  <div class="row between">
                    <h3>Embedding Model</h3>
                    <div class="row">
                      <button
                        type="button"
                        class="ghost sm"
                        [disabled]="ws.refreshingEmbeddings()"
                        (click)="refreshEmbeddings()"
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
                        <option value="" [selected]="String(cfg['embed_model'] || '') === ''">{{ embedDefaultLabel() }}</option>
                        @if (likelyEmbedModels().length > 0) {
                          <optgroup label="Embedding models">
                            @for (m of likelyEmbedModels(); track m.id) {
                              <option [value]="m.id" [selected]="String(cfg['embed_model'] || '') === m.id">{{ embedOptionLabel(m) }}</option>
                            }
                          </optgroup>
                        }
                        @if (otherEmbedModels().length > 0) {
                          <optgroup label="Other local models">
                            @for (m of otherEmbedModels(); track m.id) {
                              <option [value]="m.id" [selected]="String(cfg['embed_model'] || '') === m.id">{{ embedOptionLabel(m) }}</option>
                            }
                          </optgroup>
                        }
                        @if (String(cfg['embed_model'] || '') && !hasEmbedModel(String(cfg['embed_model'] || ''))) {
                          <option [value]="String(cfg['embed_model'] || '')" [selected]="true">{{ String(cfg['embed_model'] || '') }}@if (ws.embeddingStatus()?.ok) { (unavailable) }</option>
                        }
                      </select>
                    </label>
                    @if (ws.embeddingStatus()?.ok && String(cfg['embed_model'] || '') && !hasEmbedModel(String(cfg['embed_model'] || ''))) {
                      <p class="unavailable-hint"><span class="unavailable-badge">(unavailable)</span> Embedding model <code class="mono">{{ String(cfg['embed_model']) }}</code> is not available in Ollama.</p>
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
                      } @else if (emb.indexed_units < emb.total_units && semanticWeightDisplay(cfg) > 0) {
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
                            [value]="String(cfg['embed_model'] || '')"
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
                          [value]="String(cfg['embed_query_prefix'] || '')"
                          (change)="saveTextSetting('embed_query_prefix', $event, false)"
                        />
                      </label>
                      <label class="field-row">
                        <span>Document prefix</span>
                        <input
                          type="text"
                          class="compact-input"
                          placeholder="Auto (env default)"
                          [value]="String(cfg['embed_doc_prefix'] || '')"
                          (change)="saveTextSetting('embed_doc_prefix', $event, false)"
                        />
                      </label>
                    </div>
                  </details>
                </div>

                <div class="field-group">
                  <div class="row between">
                    <h3>Search Settings</h3>
                    <button
                      type="button"
                      class="ghost sm"
                      [disabled]="isSearchDefaults(cfg)"
                      (click)="resetSearchDefaults()"
                    >
                      Reset defaults
                    </button>
                  </div>

                  <div class="field-block">
                    <div class="field-row">
                      <span>Semantic / Lexical balance</span>
                      <span class="mono small-val">{{ semanticBalanceLabel(cfg) }}</span>
                    </div>
                    <div class="seg preset-seg" role="group" aria-label="Search balance presets">
                      <button
                        type="button"
                        [class.active]="semanticWeightDisplay(cfg) === 0"
                        (click)="setSemanticPreset(0)"
                      >
                        Lexical
                      </button>
                      <button
                        type="button"
                        [class.active]="semanticWeightDisplay(cfg) === 0.5"
                        (click)="setSemanticPreset(0.5)"
                      >
                        Balanced
                      </button>
                      <button
                        type="button"
                        [class.active]="semanticWeightDisplay(cfg) === 1"
                        (click)="setSemanticPreset(1)"
                      >
                        Semantic
                      </button>
                    </div>
                    <input
                      type="range"
                      class="range-input"
                      min="0"
                      max="1"
                      step="0.05"
                      aria-label="Semantic weight"
                      [value]="semanticWeightDisplay(cfg)"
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
                        [value]="Number(cfg['search_default_limit'] ?? 10)"
                        (change)="saveIntSetting('search_default_limit', $event, 1, 200, 10)"
                      />
                    </label>
                    <p class="field-hint muted">Max hits returned when a search does not pass an explicit limit (1–200).</p>
                  </div>

                  <div class="field-block">
                    <label class="check-row">
                      <input
                        type="checkbox"
                        [checked]="cfg['search_context_paragraphs'] !== false"
                        (change)="saveBoolSetting('search_context_paragraphs', $event)"
                      />
                      <span>Include surrounding paragraphs in search results</span>
                    </label>
                    <p class="field-hint muted">Return the preceding and following paragraph alongside matched passages in workspace and agent search.</p>
                  </div>

                  <details class="adv-models">
                    <summary class="muted">Advanced search tuning</summary>
                    <div class="adv-models-body tuning-block" [class.is-dimmed]="semanticWeightDisplay(cfg) <= 0">
                      @if (semanticWeightDisplay(cfg) <= 0) {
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
                            [disabled]="semanticWeightDisplay(cfg) <= 0"
                            [value]="Number(cfg['search_rrf_k'] ?? 60)"
                            (change)="saveIntSetting('search_rrf_k', $event, 1, 1000, 60)"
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
                            [disabled]="semanticWeightDisplay(cfg) <= 0"
                            [value]="Number(cfg['search_candidate_pool'] ?? 100)"
                            (change)="saveIntSetting('search_candidate_pool', $event, 20, 2000, 100)"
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
                            [disabled]="semanticWeightDisplay(cfg) <= 0"
                            [value]="Number(cfg['search_auto_embed_max'] ?? 32)"
                            (change)="saveIntSetting('search_auto_embed_max', $event, 0, 256, 32)"
                          />
                        </label>
                        <p class="field-hint muted">Max unindexed units embedded on the fly during live search (0 disables inline embedding).</p>
                      </div>

                      <div class="field-block">
                        <label class="check-row">
                          <input
                            type="checkbox"
                            [disabled]="semanticWeightDisplay(cfg) <= 0"
                            [checked]="Boolean(cfg['search_score_floor'])"
                            (change)="saveBoolSetting('search_score_floor', $event)"
                          />
                          <span>Filter low-similarity hits (cosine floor)</span>
                        </label>
                        <p class="field-hint muted">Drop semantic candidates below the minimum cosine or too far below the top hit.</p>
                      </div>

                      @if (Boolean(cfg['search_score_floor'])) {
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
                                [disabled]="semanticWeightDisplay(cfg) <= 0"
                                [value]="Number(cfg['search_min_cosine'] ?? 0.2)"
                                (change)="saveFloatSetting('search_min_cosine', $event, 0, 1, 0.2)"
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
                                [disabled]="semanticWeightDisplay(cfg) <= 0"
                                [value]="Number(cfg['search_near_margin'] ?? 0.15)"
                                (change)="saveFloatSetting('search_near_margin', $event, 0, 1, 0.15)"
                              />
                            </label>
                            <p class="field-hint muted">Max cosine gap below the top hit’s score (0.0–1.0).</p>
                          </div>
                        </div>
                      }
                    </div>
                  </details>
                </div>

                <a href="/api/export/workspace" download="litkit-workspace.zip">Export workspace (.zip)</a>
              }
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
    .drawer-tabs {
      padding: 0.65rem 1.15rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .drawer-body {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 1rem 1.15rem 2rem;
    }
    .mb { margin-bottom: 1.15rem; }
    .mb-sm { margin-bottom: 0.55rem; }
    .section-head { margin-bottom: 0.45rem; }
    .section-head h3 { margin: 0; }
    .section-count { font-size: 0.76rem; }
    .pager-row { gap: 0.4rem; }
    .job-card, .chat-session-card {
      padding: 0.65rem 0.8rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
    }
    .job-card.running { border-color: var(--accent); background: var(--accent-soft); }
    .job-card.failed { border-color: var(--danger); background: var(--danger-bg); }
    .job-title { min-width: 0; overflow-wrap: anywhere; }
    .job-meta { margin-top: 0.2rem; font-size: 0.74rem; }
    .job-error {
      margin-top: 0.35rem;
      font-size: 0.8rem;
      color: var(--danger-fg);
      font-weight: 550;
      overflow-wrap: anywhere;
    }
    .chip-danger {
      border-color: var(--danger);
      background: var(--danger);
      color: #ffffff;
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
    .unavailable-badge {
      display: inline-block;
      padding: 0.04rem 0.36rem;
      border-radius: 4px;
      background: var(--warn-bg);
      color: var(--warn-fg);
      font-weight: 600;
      margin-right: 0.25rem;
    }
    .job-live { margin-top: 0.3rem; font-size: 0.8rem; }
    .job-output { margin-top: 0.45rem; font-size: 0.84rem; }
    .job-output summary { cursor: pointer; color: var(--muted); }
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
    .model-select {
      min-height: 30px;
      max-width: 240px;
      font-size: 0.8rem;
      padding: 0 0.5rem;
      text-overflow: ellipsis;
    }
    .compact-input {
      width: 210px;
      min-height: 28px;
      font-size: 0.8rem;
      padding: 0.2rem 0.45rem;
    }
    .num-input {
      width: 96px;
      min-height: 28px;
      font-size: 0.82rem;
      padding: 0.2rem 0.45rem;
      text-align: right;
    }
    .range-input {
      width: 100%;
      margin: 0.15rem 0;
    }
    .small-val { font-size: 0.78rem; color: var(--muted); }
    .callout-warn {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-top: 0.35rem;
      padding: 0.6rem 0.75rem;
      border: 1px solid var(--warn-fg);
      border-radius: var(--radius-sm);
      background: var(--warn-bg);
      color: var(--warn-fg);
      font-size: 0.8rem;
      line-height: 1.35;
    }
    .callout-text {
      display: flex;
      flex-direction: column;
      gap: 0.15rem;
    }
    .index-ok-row { margin-top: 0.2rem; }
    .preset-seg { margin: 0.2rem 0 0.15rem; align-self: flex-start; }
    .tuning-block {
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
      transition: opacity 120ms ease;
    }
    .tuning-block.is-dimmed { opacity: 0.55; }
    .sub-fields {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      padding-left: 0.85rem;
      border-left: 2px solid var(--border);
    }
  `],
})
export class SettingsDrawerComponent {
  readonly ws = inject(WorkspaceStateService);
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly Number = Number;

  readonly jobs = this.ws.jobs;
  readonly drawerRecentJobs = signal<Record<string, unknown>[]>([]);
  readonly hasMoreJobsOnServer = signal(false);
  readonly jobsVisibleCount = signal(JOBS_PAGE_SIZE);
  readonly loadingMoreJobs = signal(false);
  readonly expandedJobIds = signal<Set<string>>(new Set());
  readonly undoableChats = signal<UndoableChatSession[]>([]);
  readonly hasMoreChatsOnServer = signal(false);
  readonly chatsVisibleCount = signal(CHATS_PAGE_SIZE);
  readonly loadingMoreChats = signal(false);
  readonly rebuildingIndex = signal(false);
  readonly modelSyncRev = signal(0);
  private jobsRawOffset = 0;
  private chatsRawOffset = 0;
  private jobsReqSeq = 0;
  private chatsReqSeq = 0;
  private wasDrawerOpen = false;
  private readonly jobLiveMap = signal<Record<string, string>>({});
  private readonly semanticPreview = signal<number | null>(null);
  private readonly drawerEl = viewChild<ElementRef<HTMLElement>>('drawerEl');
  private readonly closeBtn = viewChild<ElementRef<HTMLButtonElement>>('closeBtn');
  private readonly embedModelSelect = viewChild<ElementRef<HTMLSelectElement>>('embedModelSelect');
  private readonly extractModeSelect = viewChild<ElementRef<HTMLSelectElement>>('extractModeSelect');
  private prevFocused: HTMLElement | null = null;
  private wasOpen = false;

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

  readonly runningJobs = this.ws.runningJobs;
  readonly recentJobs = computed(() => {
    const runningIds = new Set(this.runningJobs().map((j) => String(j['id'] ?? '')));
    return this.drawerRecentJobs().filter((j) => {
      const id = String(j['id'] ?? '');
      return Boolean(id) && !runningIds.has(id);
    });
  });
  readonly visibleRecentJobs = computed(() => this.recentJobs().slice(0, this.jobsVisibleCount()));
  readonly hasMoreRecentJobs = computed(
    () => this.recentJobs().length > this.jobsVisibleCount() || this.hasMoreJobsOnServer(),
  );
  readonly canCollapseJobs = computed(
    () => this.jobsVisibleCount() > JOBS_PAGE_SIZE && this.visibleRecentJobs().length > JOBS_PAGE_SIZE,
  );
  readonly jobsCountLabel = computed(() => {
    const shown = this.visibleRecentJobs().length;
    const loaded = this.recentJobs().length;
    if (loaded === 0) return '';
    if (shown < loaded) {
      return `Showing ${shown} of ${loaded}${this.hasMoreJobsOnServer() ? '+' : ''}`;
    }
    if (this.hasMoreJobsOnServer()) return `Showing ${shown}+`;
    return `${shown}`;
  });

  readonly visibleChats = computed(() => this.undoableChats().slice(0, this.chatsVisibleCount()));
  readonly hasMoreChats = computed(
    () => this.undoableChats().length > this.chatsVisibleCount() || this.hasMoreChatsOnServer(),
  );
  readonly canCollapseChats = computed(
    () => this.chatsVisibleCount() > CHATS_PAGE_SIZE && this.visibleChats().length > CHATS_PAGE_SIZE,
  );
  readonly chatsCountLabel = computed(() => {
    const shown = this.visibleChats().length;
    const loaded = this.undoableChats().length;
    if (loaded === 0) return '';
    if (shown < loaded) {
      return `Showing ${shown} of ${loaded}${this.hasMoreChatsOnServer() ? '+' : ''}`;
    }
    if (this.hasMoreChatsOnServer()) return `Showing ${shown}+`;
    return `${shown}`;
  });

  constructor() {
    afterRenderEffect(() => {
      const open = this.ws.settingsOpen();
      if (open && !this.wasOpen) {
        this.wasOpen = true;
        const target = this.closeBtn()?.nativeElement ?? this.drawerEl()?.nativeElement;
        target?.focus();
      } else if (!open && this.wasOpen) {
        this.wasOpen = false;
        this.restoreFocus();
      }
      const cfg = this.ws.settings();
      this.ws.embeddingStatus();
      const embEl = this.embedModelSelect()?.nativeElement;
      if (embEl && cfg) {
        const want = String(cfg['embed_model'] || '');
        if (embEl.value !== want) embEl.value = want;
      }
      const modeEl = this.extractModeSelect()?.nativeElement;
      if (modeEl && cfg) {
        const wantMode = String(cfg['extract_mode'] || 'search');
        if (modeEl.value !== wantMode) modeEl.value = wantMode;
      }
    });

    effect(() => {
      const open = this.ws.settingsOpen();
      const tab = this.ws.settingsTab();
      this.events.jobsRevision();
      this.events.revision();
      if (open) {
        untracked(() => {
          this.wasDrawerOpen = true;
          if (!this.wasOpen && typeof document !== 'undefined') {
            this.prevFocused =
              this.ws.lastSettingsTrigger ??
              (typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
                ? document.activeElement
                : null);
          }
          void this.ws.refreshAgent();
          if (tab === 'jobs') {
            this.ws.unseenFailedCount.set(0);
            void this.loadJobs();
            void this.loadUndoableChats();
          }
        });
      } else if (this.wasDrawerOpen) {
        untracked(() => {
          this.wasDrawerOpen = false;
          this.resetJobsPagination();
        });
      }
    });

    effect(() => {
      const evWrap = this.events.lastJobEvent();
      if (!evWrap) return;
      const ev = evWrap.event;
      const t = String(ev['t'] ?? '');
      if (t === 'done' || t === 'stopped') {
        this.jobLiveMap.update((m) => {
          if (!(evWrap.job_id in m)) return m;
          const next = { ...m };
          delete next[evWrap.job_id];
          return next;
        });
        return;
      }
      let label = '';
      if (t === 'tool') label = `Running ${String(ev['tool'] ?? 'tool')}…`;
      else if (t === 'delta' || t === 'text') label = 'Writing…';
      else if (t === 'retry') label = `Retrying… ${String(ev['message'] ?? '')}`.trim();
      else if (t === 'warn') label = `⚠ ${String(ev['message'] ?? '')}`;
      else if (t === 'error') label = String(ev['message'] ?? 'Error');
      if (label) {
        this.jobLiveMap.update((m) => {
          const next = { ...m, [evWrap.job_id]: label };
          const keys = Object.keys(next);
          if (keys.length > 50) {
            for (const k of keys.slice(0, keys.length - 50)) {
              delete next[k];
            }
          }
          return next;
        });
      }
    });
  }

  @HostListener('document:keydown.escape')
  onEsc(): void {
    if (!this.ws.settingsOpen()) return;
    if (typeof document !== 'undefined' && document.querySelector('.mmd-fullscreen, .cite-backdrop, .ver-backdrop')) return;
    this.closeDrawer();
  }

  selectTab(tab: 'jobs' | 'settings'): void {
    this.ws.settingsTab.set(tab);
    if (tab === 'jobs') {
      this.ws.unseenFailedCount.set(0);
    }
  }

  closeDrawer(): void {
    this.ws.closeSettings();
  }

  private restoreFocus(): void {
    const prev = this.prevFocused;
    this.prevFocused = null;
    this.ws.lastSettingsTrigger = null;
    if (prev && prev.isConnected) {
      queueMicrotask(() => {
        if (typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"]')) {
          return;
        }
        if (prev.isConnected) prev.focus();
      });
    }
  }

  onDrawerKeydown(ev: KeyboardEvent): void {
    if (ev.key !== 'Tab') return;
    const el = this.drawerEl()?.nativeElement;
    if (!el) return;
    const focusables = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (node) => node.offsetParent !== null,
    );
    if (focusables.length === 0) {
      ev.preventDefault();
      el.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (ev.shiftKey) {
      if (!active || active === first || !el.contains(active)) {
        ev.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !el.contains(active)) {
      ev.preventDefault();
      first.focus();
    }
  }

  liveStatus(jobId: string): string {
    return this.jobLiveMap()[jobId] ?? '';
  }

  jobErrorLine(j: Record<string, unknown>): string {
    return firstLine(j['output_md'] || j['error']) || 'Job failed';
  }

  formatTime(raw: unknown): string {
    const txt = String(raw ?? '').trim();
    if (!txt) return '';
    const d = new Date(txt);
    if (Number.isNaN(d.getTime())) return txt;
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  jobMeta(j: Record<string, unknown>): string {
    const parts: string[] = [];
    const started = this.formatTime(j['started_at']);
    if (started) parts.push(started);
    const model = String(j['model'] ?? '').trim();
    if (model) {
      parts.push(shortModelName(model));
    }
    return parts.join(' · ');
  }

  private resetJobsPagination(): void {
    this.jobsReqSeq++;
    this.chatsReqSeq++;
    this.jobsVisibleCount.set(JOBS_PAGE_SIZE);
    this.chatsVisibleCount.set(CHATS_PAGE_SIZE);
    this.drawerRecentJobs.set([]);
    this.undoableChats.set([]);
    this.expandedJobIds.set(new Set());
    this.hasMoreJobsOnServer.set(false);
    this.hasMoreChatsOnServer.set(false);
    this.loadingMoreJobs.set(false);
    this.loadingMoreChats.set(false);
    this.jobsRawOffset = 0;
    this.chatsRawOffset = 0;
  }

  onJobOutputToggle(jobId: string, ev: Event): void {
    const details = ev.target as HTMLDetailsElement | null;
    const isOpen = Boolean(details?.open);
    this.expandedJobIds.update((prev) => {
      if (isOpen === prev.has(jobId)) return prev;
      const next = new Set(prev);
      if (isOpen) next.add(jobId);
      else next.delete(jobId);
      return next;
    });
  }

  isJobOutputExpanded(jobId: string): boolean {
    return this.expandedJobIds().has(jobId);
  }

  private extractRecentJobPage(
    rows: Record<string, unknown>[],
    target: number,
    fetchLimit: number,
  ): { items: Record<string, unknown>[]; consumed: number; hasMore: boolean } {
    const items: Record<string, unknown>[] = [];
    let consumed = 0;
    let hasExtra = false;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row['status'] === 'running') {
        if (items.length < target) consumed = i + 1;
        continue;
      }
      if (items.length < target) {
        items.push(row);
        consumed = i + 1;
      } else {
        hasExtra = true;
        break;
      }
    }
    const hasMore = hasExtra || rows.length >= fetchLimit;
    return { items, consumed, hasMore };
  }

  async loadJobs(): Promise<void> {
    const seq = ++this.jobsReqSeq;
    this.loadingMoreJobs.set(false);
    const target = Math.min(499, Math.max(JOBS_PAGE_SIZE, this.jobsVisibleCount()));
    const fetchLimit = Math.min(500, this.runningJobs().length + target + 1);
    try {
      const res = await this.api.client.GET('/api/jobs', {
        params: { query: { limit: fetchLimit, offset: 0 } },
      });
      if (seq !== this.jobsReqSeq) return;
      if (res.error || !res.data) {
        this.toast.show('Could not load jobs', 'error');
        return;
      }
      const rows = (res.data as Record<string, unknown>[]) ?? [];
      const page = this.extractRecentJobPage(rows, target, fetchLimit);
      this.jobsRawOffset = page.consumed;
      this.hasMoreJobsOnServer.set(page.hasMore);
      this.drawerRecentJobs.set(page.items);
      const runningIds = new Set(
        rows.filter((j) => j['status'] === 'running').map((j) => String(j['id'] ?? '')),
      );
      this.jobLiveMap.update((m) => {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(m)) {
          if (runningIds.has(k)) next[k] = v;
        }
        return next;
      });
    } catch {
      if (seq === this.jobsReqSeq) this.toast.show('Could not load jobs', 'error');
    }
  }

  async showMoreJobs(): Promise<void> {
    if (this.loadingMoreJobs()) return;
    const nextVisible = this.jobsVisibleCount() + JOBS_PAGE_SIZE;
    if (this.recentJobs().length >= nextVisible) {
      this.jobsVisibleCount.set(nextVisible);
      return;
    }
    if (!this.hasMoreJobsOnServer()) return;
    const seq = ++this.jobsReqSeq;
    this.loadingMoreJobs.set(true);
    try {
      const offset = this.jobsRawOffset;
      const fetchLimit = JOBS_PAGE_SIZE + 1;
      const res = await this.api.client.GET('/api/jobs', {
        params: { query: { limit: fetchLimit, offset } },
      });
      if (seq !== this.jobsReqSeq) return;
      if (res.error || !res.data) {
        this.toast.show('Could not load more jobs', 'error');
        return;
      }
      const rows = (res.data as Record<string, unknown>[]) ?? [];
      const page = this.extractRecentJobPage(rows, JOBS_PAGE_SIZE, fetchLimit);
      this.jobsRawOffset = offset + page.consumed;
      this.hasMoreJobsOnServer.set(page.hasMore);
      if (page.items.length > 0) {
        this.drawerRecentJobs.update((prev) => {
          const seen = new Set(prev.map((j) => String(j['id'] ?? '')));
          const merged = [...prev];
          for (const row of page.items) {
            const id = String(row['id'] ?? '');
            if (id && !seen.has(id)) {
              seen.add(id);
              merged.push(row);
            }
          }
          return merged;
        });
      }
      this.jobsVisibleCount.set(nextVisible);
    } catch {
      if (seq === this.jobsReqSeq) this.toast.show('Could not load more jobs', 'error');
    } finally {
      if (seq === this.jobsReqSeq) this.loadingMoreJobs.set(false);
    }
  }

  showLessJobs(): void {
    this.jobsVisibleCount.set(JOBS_PAGE_SIZE);
  }

  private jobSessionIdSet(): Set<string> {
    const out = new Set<string>();
    for (const j of [...this.jobs(), ...this.drawerRecentJobs()]) {
      const sid = String(j['session_id'] ?? '').trim();
      if (sid) out.add(sid);
    }
    return out;
  }

  async loadUndoableChats(): Promise<void> {
    const seq = ++this.chatsReqSeq;
    this.loadingMoreChats.set(false);
    const target = Math.min(499, Math.max(CHATS_PAGE_SIZE, this.chatsVisibleCount()));
    try {
      const res = await this.api.client.GET('/api/chats', {
        params: { query: { has_session: true, limit: target + 1, offset: 0 } },
      });
      if (seq !== this.chatsReqSeq || res.error || !res.data) return;
      const rows = (res.data as Record<string, unknown>[]) ?? [];
      const hasMore = rows.length > target;
      const pageRows = hasMore ? rows.slice(0, target) : rows;
      this.chatsRawOffset = pageRows.length;
      this.hasMoreChatsOnServer.set(hasMore);
      this.undoableChats.set(toUndoableChatSessions(pageRows, this.jobSessionIdSet()));
    } catch {
      // Ignore transient errors
    }
  }

  async showMoreChats(): Promise<void> {
    if (this.loadingMoreChats()) return;
    const nextVisible = this.chatsVisibleCount() + CHATS_PAGE_SIZE;
    if (this.undoableChats().length >= nextVisible) {
      this.chatsVisibleCount.set(nextVisible);
      return;
    }
    if (!this.hasMoreChatsOnServer()) return;
    const seq = ++this.chatsReqSeq;
    this.loadingMoreChats.set(true);
    try {
      const offset = this.chatsRawOffset;
      const res = await this.api.client.GET('/api/chats', {
        params: { query: { has_session: true, limit: CHATS_PAGE_SIZE + 1, offset } },
      });
      if (seq !== this.chatsReqSeq) return;
      if (res.error || !res.data) {
        this.toast.show('Could not load more chats', 'error');
        return;
      }
      const rows = (res.data as Record<string, unknown>[]) ?? [];
      const hasMore = rows.length > CHATS_PAGE_SIZE;
      const pageRows = hasMore ? rows.slice(0, CHATS_PAGE_SIZE) : rows;
      this.chatsRawOffset = offset + pageRows.length;
      this.hasMoreChatsOnServer.set(hasMore);
      const nextSessions = toUndoableChatSessions(pageRows, this.jobSessionIdSet());
      if (nextSessions.length > 0) {
        this.undoableChats.update((prev) => {
          const seen = new Set(prev.map((c) => c.id));
          const merged = [...prev];
          for (const item of nextSessions) {
            if (item.id && !seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
          return merged;
        });
      }
      this.chatsVisibleCount.set(nextVisible);
    } catch {
      if (seq === this.chatsReqSeq) this.toast.show('Could not load more chats', 'error');
    } finally {
      if (seq === this.chatsReqSeq) this.loadingMoreChats.set(false);
    }
  }

  showLessChats(): void {
    this.chatsVisibleCount.set(CHATS_PAGE_SIZE);
  }

  async stopJob(jobId: string): Promise<void> {
    try {
      const res = await this.api.client.POST('/api/jobs/{job_id}/stop', { params: { path: { job_id: jobId } } });
      if (res.error) {
        this.toast.show(String((res.error as Record<string, unknown>)['error'] ?? 'Could not stop job'), 'error');
        return;
      }
      this.toast.show('Stop requested', 'info');
      await Promise.all([this.ws.refreshJobs(), this.loadJobs()]);
    } catch {
      this.toast.show('Could not stop job', 'error');
    }
  }

  async undoSession(sessionIds: string | string[]): Promise<void> {
    const ids = (Array.isArray(sessionIds) ? sessionIds : [sessionIds]).map((s) => s.trim()).filter(Boolean);
    if (ids.length === 0) return;
    try {
      const res = await this.api.client.POST('/api/undo', { body: { session_ids: ids } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Undo conflict'), 'error');
        return;
      }
      const undone = (res.data?.['undone_revisions'] as unknown[] | undefined)?.length ?? 0;
      if (undone) this.toast.show('Session undone', 'success');
      else this.toast.show('Nothing was undone: no recorded changes for this session', 'info');
      await this.ws.refresh();
    } catch {
      this.toast.show('Undo failed', 'error');
    }
  }

  readonly primaryPlaceholder = computed(() => {
    const ocDef = this.ws.opencodeDefaultModel();
    if (!ocDef) return 'OpenCode default';
    return `OpenCode default (${shortModelName(ocDef)})`;
  });

  async refreshModels(): Promise<void> {
    await this.ws.refreshAgent();
  }

  async refreshEmbeddings(): Promise<void> {
    await this.ws.refreshEmbeddings();
  }

  embedOptionLabel(m: EmbeddingModelOption): string {
    return m.parameter_size ? `${m.name} (${m.parameter_size})` : m.name;
  }

  hasEmbedModel(id: string): boolean {
    return (this.ws.embeddingStatus()?.models ?? []).some((m) => m.id === id);
  }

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
    try {
      await this.savePatch({ search_semantic_weight: val });
    } finally {
      this.semanticPreview.set(null);
    }
  }

  onSemanticSliderInput(ev: Event): void {
    const v = Number((ev.target as HTMLInputElement).value);
    if (Number.isFinite(v)) this.semanticPreview.set(v);
  }

  async onSemanticSliderCommit(ev: Event): Promise<void> {
    const v = Number((ev.target as HTMLInputElement).value);
    if (!Number.isFinite(v)) {
      this.semanticPreview.set(null);
      return;
    }
    const clamped = Math.min(1, Math.max(0, Math.round(v * 100) / 100));
    this.semanticPreview.set(clamped);
    try {
      await this.savePatch({ search_semantic_weight: clamped });
    } finally {
      this.semanticPreview.set(null);
    }
  }

  async saveBoolSetting(key: string, ev: Event): Promise<void> {
    const el = ev.target as HTMLInputElement;
    const ok = await this.savePatch({ [key]: el.checked });
    if (!ok) {
      const stored = this.ws.settings()?.[key];
      const fallback = key === 'search_context_paragraphs' ? true : false;
      el.checked = stored === undefined ? fallback : Boolean(stored);
    }
  }

  async saveSelectSetting(key: string, ev: Event, fallback: string): Promise<void> {
    const el = ev.target as HTMLSelectElement;
    const ok = await this.savePatch({ [key]: el.value });
    if (!ok) {
      el.value = String(this.ws.settings()?.[key] ?? fallback);
    }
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

  async saveIntSetting(key: string, ev: Event, min: number, max: number, fallback: number): Promise<void> {
    const el = ev.target as HTMLInputElement;
    const raw = el.value.trim();
    const saved = String(this.ws.settings()?.[key] ?? fallback);
    if (!raw) {
      el.value = saved;
      return;
    }
    const parsed = Math.round(Number(raw));
    if (!Number.isFinite(parsed)) {
      el.value = saved;
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    el.value = String(clamped);
    const ok = await this.ws.updateSettings({ [key]: clamped });
    if (!ok) el.value = saved;
  }

  async saveFloatSetting(key: string, ev: Event, min: number, max: number, fallback: number): Promise<void> {
    const el = ev.target as HTMLInputElement;
    const raw = el.value.trim();
    const saved = String(this.ws.settings()?.[key] ?? fallback);
    if (!raw) {
      el.value = saved;
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      el.value = saved;
      return;
    }
    const clamped = Math.round(Math.min(max, Math.max(min, parsed)) * 10000) / 10000;
    el.value = String(clamped);
    const ok = await this.ws.updateSettings({ [key]: clamped });
    if (!ok) el.value = saved;
  }

  async resetSearchDefaults(): Promise<void> {
    this.semanticPreview.set(null);
    await this.savePatch({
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
  }

  async savePatch(patch: Record<string, unknown>): Promise<boolean> {
    const ok = await this.ws.updateSettings(patch);
    if (!ok) {
      this.modelSyncRev.update((v) => v + 1);
    }
    return ok;
  }

  async rebuildSearchIndex(): Promise<void> {
    this.rebuildingIndex.set(true);
    try {
      const res = await this.api.client.POST('/api/search/index');
      if (!res.response.ok) {
        const err = (res.error as Record<string, unknown> | undefined)?.['error'];
        this.toast.show(err ? String(err) : `Index rebuild failed (${res.response.status})`, 'error');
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
    } catch {
      this.toast.show('Index rebuild failed', 'error');
    } finally {
      this.rebuildingIndex.set(false);
    }
  }
}
