import { Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { VizViewComponent } from '../../shared/viz-view.component';
import { SynthStore } from './synth.store';

@Component({
  selector: 'lk-synth-figure-pane',
  standalone: true,
  imports: [FormsModule, ExportMenuComponent, VizViewComponent],
  template: `
    <div class="figure-pane">
      @if (store.activeViz(); as vz) {
        <header class="figure-pane-head">
          <div class="row figure-title-wrap">
            <h2 class="mb-0">{{ vz.title }}</h2>
            <span class="chip">{{ vz.kind }}</span>
            <span class="chip">{{ vz.owner === 'human' ? 'Human' : 'AI' }}</span>
          </div>
          <div class="row figure-actions">
            @if (store.activeChat()) {
              <button type="button" class="sm" (click)="store.attachRefToCurrentChat('viz:' + vz.slug)" title="Link this figure to chat to refine or expand it">
                + Link to chat
              </button>
            }
            @if (vz.owner !== 'human') {
              <button type="button" class="ghost sm" [disabled]="store.vizMutating()" (click)="store.approveActiveViz(vz.slug)" title="Approve & lock ownership so future agent edits require 1-click Apply">
                ✓ Approve
              </button>
            }
            <button type="button" class="ghost sm" (click)="store.copyVizLink(vz.slug)" title="Copy [[viz:slug]] for pasting into a note">Copy link</button>
            <button type="button" class="ghost sm" (click)="store.vizRenameTitle = vz.title; store.vizAction.set('rename')">Rename</button>
            <button type="button" class="ghost sm" (click)="store.vizAction.set('delete')">Delete…</button>
            @if (vz.id) {
              <lk-export-menu kind="viz" [entityId]="vz.id" [includeSvg]="true" [includeZip]="true" [compact]="true" />
            }
            <button type="button" class="ghost sm" (click)="store.closeFigurePane()" title="Back to Note editor">Close</button>
          </div>
        </header>

        @if (store.vizAction() === 'rename') {
          <form class="figure-inline-bar row" (ngSubmit)="store.renameActiveViz(vz)">
            <input type="text" class="grow" name="synthVizTitle" [(ngModel)]="store.vizRenameTitle" aria-label="New figure title" required />
            <button type="button" class="ghost sm" (click)="store.vizAction.set('')">Cancel</button>
            <button type="submit" class="primary sm" [disabled]="store.vizMutating() || !store.vizRenameTitle.trim()">Save</button>
          </form>
        } @else if (store.vizAction() === 'delete') {
          <div class="figure-inline-bar row between">
            <span>Delete “{{ vz.title }}”? Notes referencing it will no longer render it.</span>
            <span class="row">
              <button type="button" class="ghost sm" (click)="store.vizAction.set('')">Cancel</button>
              <button type="button" class="danger sm" [disabled]="store.vizMutating()" (click)="store.deleteActiveViz(vz)">Delete</button>
            </span>
          </div>
        }

        <div class="figure-pane-body">
          <lk-viz-view [panels]="vz.panels" [vizTitle]="vz.title" [sourceRefs]="store.sourceRefSet()" (openRecord)="store.openVizRecord($event)" />
        </div>
      } @else if (store.vizLoading()) {
        <div class="synth-empty"><p class="muted">Loading figure…</p></div>
      } @else {
        <div class="synth-empty">
          <div class="synth-empty-inner">
            <h2>Figure not found</h2>
            <p class="muted">Select a figure from the sidebar or type <code class="mono">/viz</code> in chat (visualizer subagent).</p>
            <button type="button" class="ghost sm" (click)="store.closeFigurePane()">Back to Notes</button>
          </div>
        </div>
      }
    </div>
  `,
  styles: [`
    :host { display: block; height: 100%; min-height: 0; }
    .figure-pane {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      background: var(--surface);
    }
    .figure-pane-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.5rem;
      padding: 0.65rem 0.9rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .figure-title-wrap { gap: 0.45rem; flex-wrap: wrap; }
    .figure-title-wrap h2 { font-size: 1rem; margin: 0; }
    .figure-actions { gap: 0.3rem; flex-wrap: wrap; }
    .figure-inline-bar {
      padding: 0.5rem 0.9rem;
      gap: 0.45rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 0.84rem;
    }
    .figure-pane-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 0.85rem 0.95rem;
    }
    .synth-empty {
      flex: 1 1 auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2rem;
    }
    .synth-empty-inner {
      max-width: 460px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
    }
  `],
})
export class SynthFigurePaneComponent {
  readonly store = inject(SynthStore);
}
