import { Component, ElementRef, HostListener, afterRenderEffect, inject, viewChild } from '@angular/core';
import { DossiersListComponent } from './dossiers-list.component';
import { GradingStore } from './grading.store';
import { GradingWorkbenchComponent } from './grading-workbench.component';
import { RubricsManagerComponent } from './rubrics-manager.component';

export * from './grading-helpers';

@Component({
  selector: 'lk-grading',
  standalone: true,
  providers: [GradingStore],
  imports: [RubricsManagerComponent, DossiersListComponent, GradingWorkbenchComponent],
  template: `
    @if (store.isRubricsRoute()) {
      <lk-rubrics-manager />
    } @else if (!store.activeSlug()) {
      <lk-dossiers-list />
    } @else {
      <lk-grading-workbench />
    }
  `,
  styles: [`:host { display: block; height: 100%; }`],
})
export class GradingComponent {
  readonly store = inject(GradingStore, { optional: true }) ?? new GradingStore();
  private readonly rubricsView = viewChild(RubricsManagerComponent);
  private readonly workbenchView = viewChild(GradingWorkbenchComponent);
  readonly reviewNoteTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('reviewNoteTextarea');

  // Forwarded signals & state used by existing callers and unit tests
  readonly ws = this.store.ws;
  readonly cite = this.store.cite;
  readonly docChat = this.store.docChat;

  readonly isRubricsRoute = this.store.isRubricsRoute;
  readonly activeSlug = this.store.activeSlug;
  readonly dossiers = this.store.dossiers;
  readonly rubrics = this.store.rubrics;
  readonly dossierData = this.store.dossierData;
  readonly citationsData = this.store.citationsData;
  readonly rubricMarks = this.store.rubricMarks;
  readonly activeDocId = this.store.activeDocId;
  readonly viewerRemountTick = this.store.viewerRemountTick;
  readonly viewerPage = this.store.viewerPage;
  readonly panelOpen = this.store.panelOpen;
  readonly tab = this.store.tab;
  readonly metaDirty = this.store.metaDirty;
  readonly gradeDirty = this.store.gradeDirty;
  readonly editingRubricId = this.store.editingRubricId;
  readonly editingRubricUsageCount = this.store.editingRubricUsageCount;
  readonly selectedRubricId = this.store.selectedRubricId;
  readonly commentFormOpen = this.store.commentFormOpen;
  private readonly savingCriteria = this.store.savingCriteria;

  get metaTitle(): string { return this.store.metaTitle; }
  set metaTitle(v: string) { this.store.metaTitle = v; }
  get metaPageOffsetActive(): boolean { return this.store.metaPageOffsetActive; }
  set metaPageOffsetActive(v: boolean) { this.store.metaPageOffsetActive = v; }
  get metaPdfAnchor(): number { return this.store.metaPdfAnchor; }
  set metaPdfAnchor(v: number) { this.store.metaPdfAnchor = v; }
  get metaRefAnchor(): number { return this.store.metaRefAnchor; }
  set metaRefAnchor(v: number) { this.store.metaRefAnchor = v; }
  get overallGradeDraft(): string { return this.store.overallGradeDraft; }
  set overallGradeDraft(v: string) { this.store.overallGradeDraft = v; }
  get rbTitle(): string { return this.store.rbTitle; }
  set rbTitle(v: string) { this.store.rbTitle = v; }
  get rbScaleText(): string { return this.store.rbScaleText; }
  set rbScaleText(v: string) { this.store.rbScaleText = v; }
  get rbCriteriaRows() { return this.store.rbCriteriaRows; }
  set rbCriteriaRows(v) { this.store.rbCriteriaRows = v; }
  get inlineRbTitle(): string { return this.store.inlineRbTitle; }
  set inlineRbTitle(v: string) { this.store.inlineRbTitle = v; }
  get inlineRbScale(): string { return this.store.inlineRbScale; }
  set inlineRbScale(v: string) { this.store.inlineRbScale = v; }
  get inlineRbRows() { return this.store.inlineRbRows; }
  set inlineRbRows(v) { this.store.inlineRbRows = v; }
  get newCommentCategory() { return this.store.newCommentCategory; }
  set newCommentCategory(v) { this.store.newCommentCategory = v; }
  get newCommentText(): string { return this.store.newCommentText; }
  set newCommentText(v: string) { this.store.newCommentText = v; }
  get newCommentQuote(): string { return this.store.newCommentQuote; }
  set newCommentQuote(v: string) { this.store.newCommentQuote = v; }
  get newCommentPage(): number | null { return this.store.newCommentPage; }
  set newCommentPage(v: number | null) { this.store.newCommentPage = v; }
  get newCommentSourceId(): string { return this.store.newCommentSourceId; }
  set newCommentSourceId(v: string) { this.store.newCommentSourceId = v; }

  constructor() {
    this.store.bindDomHooks({
      scrollRubricForm: () => this.rubricsView()?.scrollFormIntoView(),
      getViewerCurrentLineHint: () => this.workbenchView()?.sourceViewer()?.currentLineHint() ?? null,
      resolveViewerVisualLine: (page, rects, quote) =>
        this.workbenchView()?.sourceViewer()?.resolveVisualLine(page, rects, quote) ?? null,
    });

    // Preserves direct host reviewNoteTextarea focus hook for unit tests
    let lastFocusTick = 0;
    afterRenderEffect(() => {
      const tick = this.store.reviewNoteFocusTick();
      const open = this.store.commentFormOpen();
      const ta = this.reviewNoteTextarea()?.nativeElement;
      if (tick > 0 && tick !== lastFocusTick && open && ta) {
        lastFocusTick = tick;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    });
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(ev: BeforeUnloadEvent): void {
    if (!this.store.hasUnsavedChanges()) return;
    ev.preventDefault();
    ev.returnValue = '';
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    this.store.closeMenus();
  }

  @HostListener('document:keydown.escape', ['$event'])
  onDocumentEscape(ev?: Event): void {
    this.store.handleEscape(ev);
  }

  canDeactivate(): boolean { return this.store.canDeactivate(); }
  setActiveTab(next: Parameters<GradingStore['setActiveTab']>[0]): void { this.store.setActiveTab(next); }
  markMetaDirty(): void { this.store.markMetaDirty(); }
  markGradeDirty(): void { this.store.markGradeDirty(); }
  saveDossierMeta(): Promise<void> { return this.store.saveDossierMeta(); }
  saveOverallGrade(): Promise<void> { return this.store.saveOverallGrade(); }
  editRubric(rb: Record<string, unknown>): void { this.store.editRubric(rb); }
  cancelRubricForm(): void { this.store.cancelRubricForm(); }
  saveRubric(confirmedInUse = false, forceCopySlug = ''): Promise<void> { return this.store.saveRubric(confirmedInUse, forceCopySlug); }
  createAndBindInlineRubric(): Promise<void> { return this.store.createAndBindInlineRubric(); }
  selectRubric(rubricId: string): Promise<void> { return this.store.selectRubric(rubricId); }
  setMarkDraft(criterionKey: string, val: string): void { this.store.setMarkDraft(criterionKey, val); }
  setMarkCommentDraft(criterionKey: string, val: string): void { this.store.setMarkCommentDraft(criterionKey, val); }
  markDraft(criterionKey: string): string { return this.store.markDraft(criterionKey); }
  markCommentDraft(criterionKey: string): string { return this.store.markCommentDraft(criterionKey); }
  criterionStatus(criterionKey: string) { return this.store.criterionStatus(criterionKey); }
  saveRubricMark(criterionKey: string, silent = false): Promise<void> { return this.store.saveRubricMark(criterionKey, silent); }
  private performUploadBody(file: File): Promise<void> { return this.store.performUploadBody(file); }
  onUploadAttachments(ev: Event): Promise<void> { return this.store.onUploadAttachments(ev); }
  uploadMissingPapersBatch(files: File[]): Promise<void> { return this.store.uploadMissingPapersBatch(files); }
  openReviewNoteFromChat(text: string): void { this.store.openReviewNoteFromChat(text); }
  submitHumanComment(): Promise<void> { return this.store.submitHumanComment(); }
}
