import { Component, inject, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-paper-profile-tab',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    @let sel = source();
    <div class="panel-scroll">
      @if (store.studyOf(sel); as st) {
        <section class="study-profile">
          <div class="row between">
            <h3>Study: {{ st['name'] }}</h3>
            @if (store.editingStudy() !== st['id']) {
              <button type="button" class="ghost sm" (click)="store.startEditStudy(st)">Edit study</button>
            }
          </div>
          <p class="muted cov-note">Describes the whole study, for all its interviews ({{ st['source_count'] }}).</p>
          @if (store.editingStudy() === st['id']) {
            <form class="stack-xs" (ngSubmit)="store.saveStudy(st)">
              @for (f of store.picotsFields; track f.key) {
                <label class="study-field">
                  <span class="picots-lbl">{{ f.label }}</span>
                  <input type="text" [(ngModel)]="store.studyDraft[f.key]" [name]="'study-' + f.key" />
                </label>
              }
              <div class="row">
                <button type="submit" class="primary sm">Save study</button>
                <button type="button" class="ghost sm" (click)="store.editingStudy.set('')">Cancel</button>
              </div>
            </form>
          } @else {
            @for (f of store.picotsFields; track f.key) {
              @if (store.studyProfile(st)[f.key]; as val) {
                <div class="picots-val"><strong class="picots-lbl">{{ f.label }}:</strong> {{ val }}</div>
              }
            }
          }
        </section>
      }

      <h3>{{ store.studyOf(sel) ? 'This interview only' : 'PICOTS Study Profile' }}</h3>
      <div class="picots-list">
        @for (f of store.picotsFields; track f.key) {
          <div class="picots-row">
            <div class="row between">
              <strong class="picots-lbl">{{ f.label }}</strong>
              @if (store.profileField(sel, f.key); as pf) {
                <div class="row">
                  <lk-owner-badge
                    [owner]="String(pf['owner'] || 'agent')"
                    [originActor]="pf['origin_actor'] ? String(pf['origin_actor']) : null"
                    [originModel]="pf['origin_model'] ? String(pf['origin_model']) : null"
                  />
                  <lk-check-badge [state]="String(pf['check_state'] || 'unchecked')" />
                </div>
              }
            </div>

            @if (store.editingProfileField() === f.key) {
              <form class="row picots-edit" (ngSubmit)="store.saveProfileField(sel, f.key)">
                <input type="text" [(ngModel)]="store.editingProfileVal" name="profVal" class="grow" [placeholder]="'Enter ' + f.label.toLowerCase() + '…'" />
                <button type="submit" class="primary sm">Save</button>
                <button type="button" class="ghost sm" (click)="store.editingProfileField.set('')">Cancel</button>
              </form>
            } @else {
              <div class="picots-val">
                @if (store.profileField(sel, f.key); as pf) {
                  <span>{{ pf['value'] || '—' }}</span>
                } @else {
                  <span class="muted">Not extracted</span>
                }
              </div>
              @if (store.profileField(sel, f.key)) {
                @if (store.profileFieldQuote(sel, f.key); as pq) {
                  <button type="button" class="claim-quote" title="Show in the text" (click)="store.jumpToQuote(sel, pq)">
                    “{{ store.truncate(String(pq['text'] || ''), 160) }}”
                    @if (store.quoteLocLabel(pq); as qLoc) { <span class="mono muted"> · {{ qLoc }}</span> }
                  </button>
                } @else {
                  <span class="muted tiny-hint">No backing passage recorded</span>
                }
              }
              <div class="row picots-actions">
                <button type="button" class="ghost sm" (click)="store.startEditProfile(sel, f.key)">Edit</button>
                @if (store.profileField(sel, f.key); as pf) {
                  @if (pf['owner'] !== 'human') {
                    <button type="button" class="sm primary" (click)="store.approveProfileField(sel, f.key)">✓ Approve</button>
                  }
                  <button type="button" class="ghost sm" (click)="store.startRejectProfile(f.key)">✗ Reject</button>
                }
              </div>
            }

            @if (store.rejectingProfileField() === f.key) {
              <form class="row picots-edit" (ngSubmit)="store.confirmRejectProfile(sel, f.key)">
                <input type="text" [(ngModel)]="store.rejectProfileReason" name="rejProf" class="grow" placeholder="Rejection reason…" />
                <button type="submit" class="danger sm" [disabled]="!store.rejectProfileReason.trim()">Reject</button>
                <button type="button" class="ghost sm" (click)="store.rejectingProfileField.set('')">Cancel</button>
              </form>
            }
          </div>
        }
      </div>

      <div class="sub-section">
        <h3>My RQ Coverage</h3>
        @if (store.rqCoverage(sel).length === 0) {
          <p class="muted">No RQ coverage links recorded for this source.</p>
        } @else {
          <div class="stack-xs">
            @for (cov of store.rqCoverage(sel); track String(cov['rq_id'])) {
              <div class="cov-row">
                <div class="row between">
                  <button type="button" class="link-btn" [title]="String(cov['rq_id'])" (click)="store.citeModal.openItem(String(cov['rq_id']))">{{ cov['question'] }}</button>
                  <div class="row nowrap">
                    <span class="chip">{{ String(cov['coverage']).replace('_', ' ') }}</span>
                    <lk-owner-badge
                      [owner]="String(cov['owner'] || 'agent')"
                      [originActor]="cov['origin_actor'] ? String(cov['origin_actor']) : null"
                      [originModel]="cov['origin_model'] ? String(cov['origin_model']) : null"
                    />
                    <lk-check-badge [state]="String(cov['check_state'] || 'unchecked')" />
                  </div>
                </div>
                @if (cov['note']) { <div class="muted cov-note">{{ cov['note'] }}</div> }
                @if (cov['check_state'] === 'rejected') { <div class="muted cov-note">Rejected, counts as not read: {{ cov['check_note'] }}</div> }
                <div class="row claim-actions">
                  @if (cov['check_state'] !== 'checked') {
                    <button type="button" class="sm" (click)="store.checkCoverage(sel, String(cov['rq_id']), 'accept')">✓ Approve</button>
                  }
                  @if (cov['check_state'] !== 'rejected') {
                    <button type="button" class="ghost sm" (click)="store.rejectingCoverage.set(String(cov['rq_id'])); store.rejectCoverageReason = ''">✗ Reject</button>
                  }
                </div>
                @if (store.rejectingCoverage() === String(cov['rq_id'])) {
                  <form class="row picots-edit" (ngSubmit)="store.checkCoverage(sel, String(cov['rq_id']), 'reject')">
                    <input type="text" [(ngModel)]="store.rejectCoverageReason" name="rejCov" class="grow" placeholder="Rejection reason…" />
                    <button type="submit" class="danger sm" [disabled]="!store.rejectCoverageReason.trim()">Reject</button>
                    <button type="button" class="ghost sm" (click)="store.rejectingCoverage.set('')">Cancel</button>
                  </form>
                }
              </div>
            }
          </div>
        }
      </div>

      @if (store.sourceVisualizations().length > 0) {
        <div class="sub-section">
          <h3>Figures ({{ store.sourceVisualizations().length }})</h3>
          <div class="stack-xs">
            @for (vz of store.sourceVisualizations(); track String(vz['id'])) {
              <div class="cov-row row between">
                <button type="button" class="link-btn" (click)="store.citeModal.openViz(String(vz['slug']))">
                  {{ vz['title'] || vz['slug'] }}
                </button>
                <button
                  type="button"
                  class="ghost sm"
                  (click)="store.refineFigureInReaderChat(String(vz['slug']), sel)"
                  title="Link this figure to Reader chat to refine or expand it"
                >
                  Refine in chat
                </button>
              </div>
            }
          </div>
        </div>
      }

      @if (store.summaries(sel).length > 0) {
        <div class="sub-section">
          <h3>Summaries <span class="muted">(leads only, not evidence)</span></h3>
          <div class="stack-xs">
            @for (sm of store.summaries(sel); track String(sm['focus_slug'])) {
              <div class="cov-row">
                <div class="row between">
                  <strong>{{ sm['focus'] }}</strong>
                  <lk-owner-badge
                    [owner]="String(sm['owner'] || 'agent')"
                    [originActor]="sm['origin_actor'] ? String(sm['origin_actor']) : null"
                    [originModel]="sm['origin_model'] ? String(sm['origin_model']) : null"
                  />
                </div>
                <div class="cov-note">{{ sm['summary'] }}</div>
              </div>
            }
          </div>
        </div>
      }
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .study-profile { margin-bottom: 1rem; padding-bottom: 0.85rem; border-bottom: 1px solid var(--border); }
    .study-field { display: flex; flex-direction: column; gap: 0.15rem; }
    .picots-list { display: flex; flex-direction: column; }
    .picots-row { padding: 0.65rem 0; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.35rem; }
    .picots-row:first-child { border-top: 0; padding-top: 0.15rem; }
    .picots-lbl { font-size: 0.84rem; }
    .picots-val { font-size: 0.88rem; line-height: 1.45; }
    .picots-actions { gap: 0.3rem; }
    .picots-edit { gap: 0.35rem; margin-top: 0.2rem; }
    .sub-section { margin-top: 1.15rem; padding-top: 0.85rem; border-top: 1px solid var(--border); }
    .cov-row { padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .cov-note { font-size: 0.8rem; margin-top: 0.2rem; }
    .claim-actions { gap: 0.3rem; }
    .claim-quote {
      display: block;
      width: 100%;
      padding: 0.35rem 0.55rem;
      border: 0;
      border-left: 2px solid var(--border-strong);
      border-radius: 0 4px 4px 0;
      background: var(--surface-2);
      font-family: var(--font-read);
      font-size: 0.82rem;
      font-weight: 400;
      text-align: left;
      white-space: normal;
    }
    .tiny-hint { font-size: 0.75rem; }
  `],
})
export class PaperProfileTabComponent {
  readonly store = inject(PapersStore);
  readonly source = input.required<Record<string, unknown>>();
  readonly String = String;
}
