import { Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { ToastService } from '../../core/toast.service';
import { extractError } from '../../core/ui-utils';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';

type Row = Record<string, unknown>;

/** Techniques, algorithms and AI models the papers apply: one entry each, shared by all papers that use it. */
@Component({
  selector: 'lk-methods',
  standalone: true,
  imports: [FormsModule, CheckBadgeComponent, OwnerBadgeComponent],
  template: `
    <div class="stack">
      <p class="muted mb-0">What papers apply to get a result: techniques, algorithms, AI models. One entry per method, shared by all papers that use it.</p>
      @if (methods().length === 0) {
        <p class="muted">None recorded yet. In a paper, tick “Methods” under Extract, or select a passage and choose “Create claim”, then “Method”.</p>
      } @else {
        <input type="search" [ngModel]="query()" (ngModelChange)="query.set($event)" aria-label="Find a method" placeholder="Find a method…" />
      }
      @for (m of shown(); track String(m['id'])) {
        <article class="card stack method">
          <div class="row between">
            <div class="row">
              <h2 class="mb-0">{{ m['name'] }}</h2>
              @if (names(m).length > 0) { <span class="muted">also {{ names(m).join(', ') }}</span> }
              <lk-owner-badge [owner]="String(m['owner'])" [originActor]="String(m['origin_actor'])" [originModel]="m['origin_model'] ? String(m['origin_model']) : null" />
            </div>
            <div class="row">
              <span class="muted">{{ paperCount(m) }}</span>
              <button type="button" class="ghost sm" (click)="startEdit(m)">Edit</button>
              <button type="button" class="ghost sm" (click)="open.set({ id: String(m['id']), mode: 'merge' }); mergeInto = ''">Merge…</button>
              <button type="button" class="ghost sm" (click)="open.set({ id: String(m['id']), mode: 'delete' })">Delete…</button>
            </div>
          </div>
          @if (m['description']) { <p class="prose mb-0">{{ m['description'] }}</p> }
          @if (m['source_id']) { <p class="muted mb-0">Introduced by {{ sourceTitle(String(m['source_id'])) }}</p> }

          @if (open(); as o) {
            @if (o.id === m['id']) {
              @switch (o.mode) {
                @case ('edit') {
                  <form class="inline-panel stack" (ngSubmit)="saveEdit(o.id)">
                    <label class="field"><span class="label">Name</span><input type="text" name="mname" [(ngModel)]="edit.name" required /></label>
                    <label class="field"><span class="label">Other names, separated by commas</span><input type="text" name="maliases" [(ngModel)]="edit.aliases" /></label>
                    <label class="field"><span class="label">What it is</span><input type="text" name="mdesc" [(ngModel)]="edit.description" /></label>
                    <label class="field">
                      <span class="label">Introduced by</span>
                      <select name="msource" [(ngModel)]="edit.sourceId">
                        <option value="">Not known, or not in your library</option>
                        @for (s of sources(); track String(s['id'])) { <option [value]="String(s['id'])">{{ s['title'] || s['slug'] }}</option> }
                      </select>
                    </label>
                    <div class="row end">
                      <button type="button" class="ghost sm" (click)="open.set(null)">Cancel</button>
                      <button type="submit" class="primary sm" [disabled]="busy() || !edit.name.trim()">Save</button>
                    </div>
                  </form>
                }
                @case ('merge') {
                  <form class="inline-panel stack" (ngSubmit)="merge(o.id)">
                    <label class="field">
                      <span class="label">“{{ m['name'] }}” is the same method as</span>
                      <select name="minto" [(ngModel)]="mergeInto">
                        <option value="" disabled>Choose a method</option>
                        @for (x of methods(); track String(x['id'])) { @if (x['id'] !== m['id']) { <option [value]="String(x['id'])">{{ x['name'] }}</option> } }
                      </select>
                    </label>
                    <p class="muted mb-0">Its passages move there and its name is kept as another name. This cannot be undone.</p>
                    <div class="row end">
                      <button type="button" class="ghost sm" (click)="open.set(null)">Cancel</button>
                      <button type="submit" class="primary sm" [disabled]="busy() || !mergeInto">Merge</button>
                    </div>
                  </form>
                }
                @case ('delete') {
                  <div class="inline-panel row between">
                    <span>Delete “{{ m['name'] }}”? The passages themselves stay. This cannot be undone.</span>
                    <span class="row">
                      <button type="button" class="ghost sm" (click)="open.set(null)">Cancel</button>
                      <button type="button" class="danger sm" [disabled]="busy()" (click)="remove(o.id)">Delete</button>
                    </span>
                  </div>
                }
              }
            }
          }

          @for (p of list(m, 'passages'); track String(p['id'])) {
            <div class="passage">
              <strong>{{ p['source_title'] || p['source_slug'] }}</strong>
              <button type="button" class="link-btn prose" (click)="cite.openQuote(String(p['id']))">“{{ p['text'] }}”</button>
              <div class="row">
                <lk-check-badge [state]="String(p['check_state'])" />
                @if (p['check_state'] !== 'checked') {
                  <button type="button" class="ghost sm" [disabled]="busy()" (click)="approve(String(p['id']))">✓ Approve</button>
                }
                <button type="button" class="ghost sm" [disabled]="busy()" (click)="detach(String(m['id']), String(p['id']))">Does not belong here</button>
              </div>
            </div>
          }
          @for (c of list(m, 'critiques'); track String(c['id'])) {
            <p class="critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
          }
        </article>
      }
      @if (methods().length > 0 && shown().length === 0) { <p class="muted">No method matches.</p> }
    </div>
  `,
  styles: [`
    h2 { font-size: 1.02rem; }
    .method { padding: 0.8rem 1rem; }
    .passage { display: grid; gap: 0.15rem; padding-left: 0.65rem; border-left: 2px solid var(--border); font-size: 0.88rem; }
    .passage .link-btn { text-align: left; font-weight: 400; }
    .field { display: grid; gap: 0.25rem; }
    .end { justify-content: flex-end; }
    .critique { margin: 0; padding-left: 0.65rem; border-left: 2px solid var(--warn-fg); font-size: 0.86rem; }
  `],
})
export class MethodsComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  readonly cite = inject(CiteModalService);

  readonly methods = input.required<Row[]>();
  readonly sources = input.required<Row[]>();
  /** Source ids left by the page's filters, or null when nothing is filtered. */
  readonly scope = input<Set<string> | null>(null);
  readonly changed = output<void>();

  readonly String = String;
  readonly query = signal('');
  readonly busy = signal(false);
  readonly open = signal<{ id: string; mode: 'edit' | 'merge' | 'delete' } | null>(null);
  mergeInto = '';
  edit = { name: '', aliases: '', description: '', sourceId: '' };

  readonly shown = computed(() => {
    const q = this.query().trim().toLowerCase();
    const scope = this.scope();
    return this.methods().filter((m) =>
      (!scope || this.list(m, 'passages').some((p) => scope.has(String(p['source_id'])))) &&
      (!q || [String(m['name']), ...this.names(m), String(m['description'])].some((t) => t.toLowerCase().includes(q))));
  });

  list(row: Row, key: string): Row[] { return (row[key] as Row[] | undefined) ?? []; }
  names(m: Row): string[] { return (m['aliases'] as string[] | undefined) ?? []; }
  sourceTitle(id: string): string { return String(this.sources().find((s) => s['id'] === id)?.['title'] ?? id); }

  paperCount(m: Row): string {
    const n = new Set(this.list(m, 'passages').map((p) => p['source_id'])).size;
    return `${n} paper${n === 1 ? '' : 's'}`;
  }

  startEdit(m: Row): void {
    this.edit = { name: String(m['name']), aliases: this.names(m).join(', '), description: String(m['description'] ?? ''), sourceId: String(m['source_id'] ?? '') };
    this.open.set({ id: String(m['id']), mode: 'edit' });
  }

  saveEdit(id: string): Promise<void> {
    const body = {
      name: this.edit.name.trim(), description: this.edit.description.trim(), source_id: this.edit.sourceId || null,
      aliases: this.edit.aliases.split(',').map((a) => a.trim()).filter(Boolean),
    };
    return this.run(this.api.client.PUT('/api/methods/{method_id}', { params: { path: { method_id: id } }, body }), 'Method updated');
  }

  merge(id: string): Promise<void> {
    return this.run(this.api.client.POST('/api/methods/{method_id}/merge', { params: { path: { method_id: id } }, body: { into: this.mergeInto } }), 'Methods merged');
  }

  remove(id: string): Promise<void> {
    return this.run(this.api.client.DELETE('/api/methods/{method_id}', { params: { path: { method_id: id } } }), 'Method deleted');
  }

  detach(id: string, quoteId: string): Promise<void> {
    return this.run(this.api.client.DELETE('/api/methods/{method_id}/passages/{quote_id}', { params: { path: { method_id: id, quote_id: quoteId } } }), 'Passage detached');
  }

  approve(quoteId: string): Promise<void> {
    return this.run(this.api.client.POST('/api/quotes/{quote_id}/check', { params: { path: { quote_id: quoteId } }, body: { verdict: 'accept', note: '' } }), 'Passage approved');
  }

  private async run(request: Promise<{ error?: unknown }>, successMsg: string): Promise<void> {
    this.busy.set(true);
    try {
      const res = await request;
      if (res.error) { this.toast.show(extractError(res.error, 'Could not save the change'), 'error'); return; }
      this.open.set(null);
      this.toast.show(successMsg, 'success');
      this.changed.emit();
    } finally {
      this.busy.set(false);
    }
  }
}
