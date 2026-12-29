import { Component, HostListener, inject, viewChild } from '@angular/core';
import { PaperReaderComponent } from './paper-reader.component';
import { PapersLibraryComponent } from './papers-library.component';
import { PapersStore } from './papers.store';

export * from './papers-helpers';

@Component({
  selector: 'lk-papers',
  standalone: true,
  providers: [PapersStore],
  imports: [PapersLibraryComponent, PaperReaderComponent],
  template: `
    @if (!store.activeSlug()) {
      <lk-papers-library />
    } @else {
      <lk-paper-reader />
    }
  `,
  styles: [`:host { display: block; height: 100%; }`],
})
export class PapersComponent {
  readonly store = inject(PapersStore, { optional: true }) ?? new PapersStore();
  private readonly libraryView = viewChild(PapersLibraryComponent);
  private readonly readerView = viewChild(PaperReaderComponent);

  // Forwarded signals & state used by existing callers and unit tests
  readonly ws = this.store.ws;
  readonly citeModal = this.store.citeModal;
  readonly check = this.store.check;
  readonly docChat = this.store.docChat;
  readonly picotsFields = this.store.picotsFields;

  readonly activeSlug = this.store.activeSlug;
  readonly sources = this.store.sources;
  readonly loadingSources = this.store.loadingSources;
  readonly libraryError = this.store.libraryError;
  readonly inbox = this.store.inbox;
  readonly allCollections = this.store.allCollections;
  readonly allStudies = this.store.allStudies;
  readonly codebooks = this.store.codebooks;
  readonly searchQuery = this.store.searchQuery;
  readonly kindFilter = this.store.kindFilter;
  readonly activeCollections = this.store.activeCollections;
  readonly colMatchMode = this.store.colMatchMode;
  readonly searchMode = this.store.searchMode;
  readonly filtersOpen = this.store.filtersOpen;
  readonly sortBy = this.store.sortBy;
  readonly activeVenues = this.store.activeVenues;
  readonly yearMin = this.store.yearMin;
  readonly yearMax = this.store.yearMax;
  readonly authorFilter = this.store.authorFilter;
  readonly typeFilter = this.store.typeFilter;
  readonly metadataOwnerFilter = this.store.metadataOwnerFilter;
  readonly unassignedOnly = this.store.unassignedOnly;
  readonly selectedIds = this.store.selectedIds;
  readonly addColError = this.store.addColError;
  readonly filteredSources = this.store.filteredSources;
  readonly visibleSelectedIds = this.store.visibleSelectedIds;
  readonly hiddenSelectedCount = this.store.hiddenSelectedCount;
  readonly sourceTypeSelectValue = this.store.sourceTypeSelectValue;
  readonly activeFilterCount = this.store.activeFilterCount;

  readonly selected = this.store.selected;
  readonly selectedDetail = this.store.selectedDetail;
  readonly page = this.store.page;
  readonly viewerJump = this.store.viewerJump;
  readonly claimDraft = this.store.claimDraft;
  readonly claimDiscardConfirm = this.store.claimDiscardConfirm;
  readonly codeDraft = this.store.codeDraft;
  readonly panelOpen = this.store.panelOpen;
  readonly readerTab = this.store.readerTab;
  readonly drawer = this.store.drawer;
  readonly metaError = this.store.metaError;
  readonly sourceClaims = this.store.sourceClaims;
  readonly sourceQuotes = this.store.sourceQuotes;
  readonly sourceMethods = this.store.sourceMethods;
  readonly sourceCodes = this.store.sourceCodes;
  readonly annotations = this.store.annotations;

  readonly extractOpen = this.store.extractOpen;
  readonly extractFor = this.store.extractFor;
  readonly extractOnly = this.store.extractOnly;
  readonly extractMode = this.store.extractMode;
  readonly extractModel = this.store.extractModel;
  readonly extractAddingCustomType = this.store.extractAddingCustomType;
  readonly extractCustomTypeErr = this.store.extractCustomTypeErr;
  readonly addingCustomType = this.store.addingCustomType;
  readonly customTypeErr = this.store.customTypeErr;

  get newColName(): string { return this.store.newColName; }
  set newColName(v: string) { this.store.newColName = v; }
  get newColDesc(): string { return this.store.newColDesc; }
  set newColDesc(v: string) { this.store.newColDesc = v; }
  get metaTitle(): string { return this.store.metaTitle; }
  set metaTitle(v: string) { this.store.metaTitle = v; }
  get metaAuthors(): string { return this.store.metaAuthors; }
  set metaAuthors(v: string) { this.store.metaAuthors = v; }
  get metaYear(): string { return this.store.metaYear; }
  set metaYear(v: string) { this.store.metaYear = v; }
  get metaVenue(): string { return this.store.metaVenue; }
  set metaVenue(v: string) { this.store.metaVenue = v; }
  get metaDoi(): string { return this.store.metaDoi; }
  set metaDoi(v: string) { this.store.metaDoi = v; }
  get metaSlug(): string { return this.store.metaSlug; }
  set metaSlug(v: string) { this.store.metaSlug = v; }
  get metaPageOffsetActive(): boolean { return this.store.metaPageOffsetActive; }
  set metaPageOffsetActive(v: boolean) { this.store.metaPageOffsetActive = v; }
  get metaPdfAnchor(): number { return this.store.metaPdfAnchor; }
  set metaPdfAnchor(v: number) { this.store.metaPdfAnchor = v; }
  get metaRefAnchor(): number { return this.store.metaRefAnchor; }
  set metaRefAnchor(v: number) { this.store.metaRefAnchor = v; }
  get newCustomTypeName(): string { return this.store.newCustomTypeName; }
  set newCustomTypeName(v: string) { this.store.newCustomTypeName = v; }
  get newCustomTypeDesc(): string { return this.store.newCustomTypeDesc; }
  set newCustomTypeDesc(v: string) { this.store.newCustomTypeDesc = v; }
  get extractNewCustomTypeName(): string { return this.store.extractNewCustomTypeName; }
  set extractNewCustomTypeName(v: string) { this.store.extractNewCustomTypeName = v; }
  get extractNewCustomTypeDesc(): string { return this.store.extractNewCustomTypeDesc; }
  set extractNewCustomTypeDesc(v: string) { this.store.extractNewCustomTypeDesc = v; }

  // Internal lifecycle bridges for existing unit tests
  get loadedSourceId(): string { return this.store.loadedSourceId; }
  set loadedSourceId(v: string) { this.store.loadedSourceId = v; }
  get inboxLoadedOnce(): boolean { return this.store.inboxLoadedOnce; }
  set inboxLoadedOnce(v: boolean) { this.store.inboxLoadedOnce = v; }
  get readerPanelSeq(): number { return this.store.readerPanelSeq; }

  constructor() {
    this.store.bindHost({
      loadLibrary: (includeInbox) => this.loadLibrary(includeInbox),
      refreshReaderPanels: (sourceId) => this.refreshReaderPanels(sourceId),
      loadReaderSource: (src) => this.loadReaderSource(src),
      focusAddColName: () => this.libraryView()?.focusAddColName(),
      focusCodeFilter: () => this.readerView()?.focusCodeFilter(),
      focusNewAim: () => this.readerView()?.focusNewAim(),
    });
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    this.store.closeAllMenus();
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(ev: Event): void {
    this.store.handleEscape(ev);
  }

  @HostListener('window:resize')
  onViewportChange(): void {
    if (this.store.rowMenuId()) this.store.rowMenuId.set('');
    if (this.store.addColOpen()) this.store.addColOpen.set(false);
    if (this.store.bulkColOpen()) this.store.bulkColOpen.set(false);
  }

  // Forwarded methods
  loadLibrary(includeInbox = true): Promise<void> { return this.store.loadLibrary(includeInbox); }
  refreshReaderPanels(sourceId: string): Promise<void> { return this.store.refreshReaderPanels(sourceId); }
  private loadReaderSource(src: Record<string, unknown>): Promise<void> { return this.store.loadReaderSource(src); }
  createCollection(): Promise<void> { return this.store.createCollection(); }
  saveMetadata(sel: Record<string, unknown>): Promise<void> { return this.store.saveMetadata(sel); }
  autoNameSource(src: Record<string, unknown>, inspectMore?: boolean): Promise<void> { return this.store.autoNameSource(src, inspectMore); }
  onSourceTypeFilterChange(val: string): void { this.store.onSourceTypeFilterChange(val); }
  clearAllFilters(): void { this.store.clearAllFilters(); }
  runBulkSuggestCollections(): Promise<void> { return this.store.runBulkSuggestCollections(); }

  onViewerCreateClaim(ev: Parameters<PapersStore['onViewerCreateClaim']>[0], sel: Record<string, unknown>): void {
    this.store.onViewerCreateClaim(ev, sel);
  }
  openClaimDraftFromChat(text: string, sel: Record<string, unknown>): void {
    this.store.openClaimDraftFromChat(text, sel);
  }
  setClaimDraftStatement(s: string): void { this.store.setClaimDraftStatement(s); }
  setClaimDraftKind(k: Parameters<PapersStore['setClaimDraftKind']>[0]): void { this.store.setClaimDraftKind(k); }
  setClaimDraftProfileField(f: string): void { this.store.setClaimDraftProfileField(f); }
  setClaimDraftText(t: string): void { this.store.setClaimDraftText(t); }
  toggleClaimDraftAim(id: string, checked: boolean): void { this.store.toggleClaimDraftAim(id, checked); }
  claimDraftActionLabel(k: Parameters<PapersStore['claimDraftActionLabel']>[0]): string { return this.store.claimDraftActionLabel(k); }
  claimHint(k: Parameters<PapersStore['claimHint']>[0]): string { return this.store.claimHint(k); }
  claimKindOptions(sel: Record<string, unknown>) { return this.store.claimKindOptions(sel); }
  submitClaimDraft(sel: Record<string, unknown>): Promise<void> { return this.store.submitClaimDraft(sel); }

  extractTargets(sel: Record<string, unknown>) { return this.store.extractTargets(sel); }
  extractKeys(sel: Record<string, unknown>): string[] { return this.store.extractKeys(sel); }
  extractModelPlaceholder(sel?: Record<string, unknown>): string { return this.store.extractModelPlaceholder(sel); }
  toggleExtractAddCustomType(): void { this.store.toggleExtractAddCustomType(); }
  saveExtractInlineCustomType(): Promise<void> { return this.store.saveExtractInlineCustomType(); }
  startExtractFor(): void { this.store.startExtractFor(); }
  closeExtractMenu(): void { this.store.closeExtractMenu(); }
  private extractDefaults(): string[] { return this.store.extractDefaults(); }
}
