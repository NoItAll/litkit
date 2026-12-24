import { Component, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { ToastService } from '../../core/toast.service';
import { extractError } from '../../core/ui-utils';

interface Paper { id: string; slug: string; title: string }
interface Work { title: string; authors: string[]; year: number | null; doi: string; entry: string; cited_by: Paper[] }
interface ReadingList { works: Work[]; total: number; papers: number; unread: Paper[] }

/** Works the library's papers cite but that are not in it. Read from the papers themselves; nothing is looked up online. */
@Component({
  selector: 'lk-reading-list',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="page-wrap stack">
      <header class="row between">
        <div>
          <h1>What to read next</h1>
          <p class="muted mb-0">Works your papers cite that you do not have, most cited first. Taken from their reference lists; litkit does not search or download anything.</p>
        </div>
        <a class="btn sm" routerLink="/sources">Back to Sources</a>
      </header>
      @if (collections().length > 0) {
        <label class="row">Cited by papers in
          <select [ngModel]="collection()" (ngModelChange)="collection.set($event)">
            <option value="">all collections</option>
            @for (c of collections(); track String(c['id'])) { <option [value]="String(c['id'])">{{ c['path'] || c['name'] }}</option> }
          </select>
        </label>
      }
      @if (error()) {
        <div class="alert row between" role="alert">
          <span>{{ error() }}</span>
          <button type="button" class="sm" (click)="retry()">Retry</button>
        </div>
      }
      @if (list(); as l) {
        @if (l.works.length === 0) {
          <p class="muted">{{ l.papers === 0 ? 'No papers yet.' : 'Nothing missing was found in the reference lists.' }}</p>
        }
        <ol class="stack">
          @for (w of l.works; track w.entry) {
            <li class="card work">
              <strong>{{ w.title || w.entry }}</strong>
              <span class="muted">{{ w.authors.join('; ') }}@if (w.year) { ({{ w.year }}) }@if (w.doi) { · DOI {{ w.doi }} }</span>
              <span>Cited by {{ w.cited_by.length === 1 ? '1 paper' : w.cited_by.length + ' papers' }}:
                @for (p of w.cited_by; track p.id; let last = $last) { <a [routerLink]="['/sources', p.slug]">{{ p.title || p.slug }}</a>{{ last ? '' : ', ' }} }
              </span>
              <span class="row"><button type="button" class="ghost sm" [title]="w.entry" (click)="copy(w)">Copy reference</button></span>
            </li>
          }
        </ol>
        @if (l.total > l.works.length) { <p class="muted">The first {{ l.works.length }} of {{ l.total }}.</p> }
        @if (l.unread.length > 0) {
          <details>
            <summary>No reference list found in {{ l.unread.length }} of {{ l.papers }} {{ l.papers === 1 ? 'paper' : 'papers' }}</summary>
            <ul>@for (p of l.unread; track p.id) { <li><a [routerLink]="['/sources', p.slug]">{{ p.title || p.slug }}</a></li> }</ul>
          </details>
        }
        <p class="muted">References whose title or DOI could not be read are left out, so the counts can be too low. A work leaves this list once you add the paper.</p>
      } @else if (!error()) { <p class="muted">Reading the reference lists…</p> }
    </div>
  `,
  styles: [`
    ol { list-style: none; margin: 0; padding: 0; }
    .work { display: grid; gap: 0.25rem; padding: 0.7rem 0.9rem; }
  `],
})
export class ReadingListComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  readonly String = String;
  readonly collections = signal<Record<string, unknown>[]>([]);
  readonly collection = signal('');
  readonly list = signal<ReadingList | null>(null);
  readonly error = signal('');

  constructor() {
    void this.api.client.GET('/api/collections').then((r) => { if (r.data) this.collections.set(r.data as Record<string, unknown>[]); });
    effect(() => void this.load(this.collection()));
  }

  private async load(collection: string): Promise<void> {
    this.error.set('');
    this.list.set(null);
    try {
      const res = await this.api.client.GET('/api/reading-list', { params: { query: { collection } } });
      if (collection !== this.collection()) return;
      if (res.error || !res.data) {
        this.list.set(null);
        this.error.set(extractError(res.error, 'Could not read the reference lists'));
        return;
      }
      this.error.set('');
      this.list.set(res.data as unknown as ReadingList);
    } catch (err) {
      if (collection !== this.collection()) return;
      this.list.set(null);
      this.error.set(extractError(err, 'Could not read the reference lists'));
    }
  }

  retry(): void {
    void this.load(this.collection());
  }

  async copy(w: Work): Promise<void> {
    try {
      await navigator.clipboard.writeText(w.entry);
      this.toast.show('Reference copied', 'success');
    } catch {
      this.toast.show(w.entry, 'info');
    }
  }
}
