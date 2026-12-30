import { Injectable, signal } from '@angular/core';

export type NoteScope = 'research' | 'grading';

export type CiteModalState =
  | { kind: 'source'; sourceRef: string; page?: number; quote?: string; blockId?: string }
  | { kind: 'item'; itemId: string }
  | { kind: 'quote'; quoteId: string }
  | { kind: 'note'; noteRef: string; scope?: NoteScope }
  | { kind: 'collection'; collectionRef: string }
  | { kind: 'review'; reviewRef: string }
  | { kind: 'viz'; vizRef: string }
  /** `map:<item or source>` or `compare:<rq>`. */
  | { kind: 'figure'; target: string }
  | { kind: 'resolve'; target: string; scope?: NoteScope };

@Injectable({ providedIn: 'root' })
export class CiteModalService {
  readonly state = signal<CiteModalState | null>(null);
  readonly history = signal<CiteModalState[]>([]);

  private push(next: CiteModalState): void {
    const cur = this.state();
    if (cur) {
      this.history.update((h) => [...h.slice(-19), cur]);
    }
    this.state.set(next);
  }

  openSource(sourceRef: string, opts?: { page?: number; quote?: string; blockId?: string }): void {
    this.push({
      kind: 'source',
      sourceRef,
      page: opts?.page,
      quote: opts?.quote,
      blockId: opts?.blockId,
    });
  }

  openItem(itemId: string): void {
    const clean = itemId.trim();
    if (!clean) return;
    if (/^q-/i.test(clean)) {
      this.openQuote(clean);
      return;
    }
    this.push({ kind: 'item', itemId: clean });
  }

  openQuote(quoteId: string): void {
    const clean = quoteId.trim();
    if (!clean) return;
    this.push({ kind: 'quote', quoteId: clean });
  }

  openNote(noteRef: string, opts?: { scope?: NoteScope }): void {
    const clean = noteRef.trim();
    if (!clean) return;
    this.push({ kind: 'note', noteRef: clean, ...(opts?.scope ? { scope: opts.scope } : {}) });
  }

  openCollection(collectionRef: string): void {
    const clean = collectionRef.trim();
    if (!clean) return;
    this.push({ kind: 'collection', collectionRef: clean });
  }

  openReview(reviewRef: string): void {
    const clean = reviewRef.trim();
    if (!clean) return;
    this.push({ kind: 'review', reviewRef: clean });
  }

  openViz(vizRef: string): void {
    const clean = vizRef.trim();
    if (!clean) return;
    this.push({ kind: 'viz', vizRef: clean });
  }

  /** Open a citation chip clicked inside a visualization (supports text-only dossier sources in grading viz). */
  openVizRecord(target: string, isGrading: boolean): void {
    const clean = target.trim();
    if (!clean) return;
    if (
      isGrading &&
      !clean.includes(':') &&
      !clean.includes('#') &&
      !/^notes\//i.test(clean) &&
      !/^(?:q|fn|fa|sf|mo|rq)-[a-z0-9_-]+$/i.test(clean)
    ) {
      this.openSource(clean);
      return;
    }
    this.openTarget(clean);
  }

  openTarget(target: string, opts?: { scope?: NoteScope }): void {
    const clean = target.trim();
    if (!clean) return;
    const scope = opts?.scope;

    const noteMatch = clean.match(/^(?:notes\/|note:)(.+)$/i);
    if (noteMatch) {
      const slug = noteMatch[1].split('#', 1)[0].trim();
      if (slug) this.openNote(slug, scope ? { scope } : undefined);
      return;
    }

    if (scope === 'grading') {
      this.push({ kind: 'resolve', target: clean, scope: 'grading' });
      return;
    }

    const colMatch = clean.match(/^(?:col|collection):(.+)$/i);
    if (colMatch) {
      this.openCollection(colMatch[1].trim());
      return;
    }

    const revMatch = clean.match(/^(?:rev|review):(.+)$/i);
    if (revMatch) {
      this.openReview(revMatch[1].trim());
      return;
    }

    const vizMatch = clean.match(/^(?:viz|visualization):(.+)$/i);
    if (vizMatch) {
      this.openViz(vizMatch[1].trim());
      return;
    }

    if (/^(?:map|compare):/i.test(clean)) {
      this.push({ kind: 'figure', target: clean });
      return;
    }

    if (/^q-/i.test(clean)) {
      this.openQuote(clean);
      return;
    }

    if (/^(fn|fa|sf|mo|rq)-[a-z0-9_-]+$/i.test(clean)) {
      this.openItem(clean);
      return;
    }

    // Source with explicit page/block anchor -> direct source popup; bare slug -> resolve across sources & notes
    if (clean.includes('#')) {
      const [refPart, anchorPart] = clean.split('#', 2);
      let page: number | undefined;
      let blockId: string | undefined;
      if (anchorPart) {
        const pm = anchorPart.match(/^p(\d+)$/i);
        if (pm) {
          page = Number(pm[1]);
        } else if (anchorPart.startsWith('^')) {
          blockId = anchorPart.slice(1);
        } else {
          blockId = anchorPart;
        }
      }
      this.openSource(refPart, { page, blockId });
      return;
    }

    this.push({ kind: 'resolve', target: clean });
  }

  back(): void {
    const hist = this.history();
    if (hist.length === 0) return;
    const prev = hist[hist.length - 1];
    this.history.set(hist.slice(0, -1));
    this.state.set(prev);
  }

  close(): void {
    this.state.set(null);
    this.history.set([]);
  }
}
