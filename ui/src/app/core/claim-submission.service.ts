import { Injectable, inject } from '@angular/core';
import { ApiService } from './api.service';
import {
  SAVED_PASSAGE_LABELS,
  type SourceClaimKind,
  isLabeledPassageKind,
} from './extraction-types';
import { ToastService } from './toast.service';
import { type CustomClaimType, extractError, kindLabel } from './ui-utils';

export interface VerifiedQuoteRequest {
  source_id: string;
  text: string;
  locator_type?: 'page' | 'line';
  page?: number | null;
  lines?: number[] | null;
  speaker?: string;
  locator?: string;
  label?: string;
  note?: string;
  allowUnverifiedFallback?: boolean;
  fallbackError?: string;
}

export interface VerifiedQuoteResult {
  ok: boolean;
  quoteId?: string;
  quote?: Record<string, unknown>;
  unverifiedFallback: boolean;
  error?: string;
}

export interface GroundedQuoteInput {
  quoteId?: string;
  text?: string;
  locatorType?: 'page' | 'line';
  page?: number | null;
  lines?: number[] | null;
  speaker?: string;
  locator?: string;
}

export interface GroundedEntryRequest {
  sourceId: string;
  kind: SourceClaimKind;
  statement: string;
  text?: string;
  quoteId?: string;
  /** Optional list of backing quotations (used for findings/cited/questions supporting multiple quotes). */
  quotes?: GroundedQuoteInput[];
  locatorType?: 'page' | 'line';
  page?: number | null;
  lines?: number[] | null;
  speaker?: string;
  locator?: string;
  profileField?: string;
  paperRqIds?: string[];
  customTypes?: ReadonlyArray<CustomClaimType>;
  silentToast?: boolean;
}

export interface GroundedEntryResult {
  ok: boolean;
  quoteId?: string;
  quoteIds?: string[];
  item?: Record<string, unknown>;
  unverifiedFallback: boolean;
  targetTab: 'claims' | 'profile';
  error?: string;
}

@Injectable({ providedIn: 'root' })
export class ClaimSubmissionService {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  async createVerifiedQuote(req: VerifiedQuoteRequest): Promise<VerifiedQuoteResult> {
    const cleanText = (req.text ?? '').trim();
    if (!cleanText) {
      return { ok: false, unverifiedFallback: false, error: 'Quote passage is required' };
    }
    let locator = (req.locator ?? '').trim();
    if (!locator) {
      if (req.page) {
        locator = `p. ${req.page}`;
      } else if (req.lines && req.lines.length > 0) {
        locator =
          req.lines.length > 1 && req.lines[0] !== req.lines[1]
            ? `l. ${req.lines[0]}–${req.lines[1]}`
            : `l. ${req.lines[0]}`;
      }
    }
    const body = {
      source_id: req.source_id,
      text: cleanText,
      locator_type: req.locator_type ?? (req.lines && req.lines.length > 0 && !req.page ? 'line' : 'page'),
      page: req.page ?? null,
      lines: req.lines ?? null,
      speaker: req.speaker ?? '',
      locator,
      label: req.label ?? '',
      note: req.note ?? '',
    };

    let unverifiedFallback = false;
    let res = await this.api.client.POST('/api/quotes', {
      body: { ...body, verify_verbatim: true },
    });
    if (res.error && res.response.status === 400 && req.allowUnverifiedFallback !== false) {
      unverifiedFallback = true;
      res = await this.api.client.POST('/api/quotes', {
        body: { ...body, verify_verbatim: false },
      });
    }
    if (res.error || !res.data) {
      return {
        ok: false,
        unverifiedFallback,
        error: extractError(res.error, req.fallbackError ?? 'Could not create backing quote'),
      };
    }
    const quote = res.data as Record<string, unknown>;
    return {
      ok: true,
      quoteId: String(quote['id'] ?? ''),
      quote,
      unverifiedFallback,
    };
  }

  async submitGroundedEntry(req: GroundedEntryRequest): Promise<GroundedEntryResult> {
    const isCritique = req.kind === 'critique';
    const isLabeledPassage = isLabeledPassageKind(req.kind);
    const isQuoteOnly = isCritique || isLabeledPassage;
    const stmt = (req.statement ?? '').trim();
    const showToast = (msg: string, kind: 'info' | 'success' | 'error') => {
      if (!req.silentToast) this.toast.show(msg, kind);
    };

    let unverifiedFallback = false;
    const resolvedQuoteIds: string[] = [];
    const quoteInputs: GroundedQuoteInput[] =
      req.quotes && req.quotes.length > 0
        ? req.quotes
        : [
            {
              quoteId: req.quoteId,
              text: req.text,
              locatorType: req.locatorType,
              page: req.page,
              lines: req.lines,
              speaker: req.speaker,
              locator: req.locator,
            },
          ];

    const entriesToProcess = isQuoteOnly || req.kind === 'method' || req.kind === 'paper_rq' || req.kind === 'profile'
      ? quoteInputs.slice(0, 1)
      : quoteInputs;

    for (const qi of entriesToProcess) {
      if (qi.quoteId && !isQuoteOnly) {
        if (!resolvedQuoteIds.includes(qi.quoteId)) resolvedQuoteIds.push(qi.quoteId);
        continue;
      }
      const qRes = await this.createVerifiedQuote({
        source_id: req.sourceId,
        text: qi.text ?? '',
        locator_type: qi.locatorType,
        page: qi.page,
        lines: qi.lines,
        speaker: qi.speaker,
        locator: qi.locator,
        label: isQuoteOnly ? req.kind : '',
        note: isQuoteOnly ? stmt : '',
        allowUnverifiedFallback: !isCritique,
        fallbackError: isCritique
          ? 'Could not save critique (passage must match source verbatim)'
          : 'Could not create backing quote',
      });
      if (qRes.unverifiedFallback) unverifiedFallback = true;
      if (!qRes.ok || !qRes.quoteId) {
        const msg =
          qRes.error ||
          (isCritique
            ? 'Could not save critique (passage must match source verbatim)'
            : 'Could not create backing quote');
        showToast(msg, 'error');
        return { ok: false, unverifiedFallback, targetTab: 'claims', error: msg };
      }
      if (!resolvedQuoteIds.includes(qRes.quoteId)) resolvedQuoteIds.push(qRes.quoteId);
      if (isQuoteOnly) {
        const savedLabel = SAVED_PASSAGE_LABELS[req.kind] ?? req.kind;
        showToast(
          unverifiedFallback ? `${savedLabel} saved (exact verbatim verification failed)` : `${savedLabel} saved`,
          unverifiedFallback ? 'info' : 'success',
        );
        return { ok: true, quoteId: qRes.quoteId, quoteIds: [qRes.quoteId], item: qRes.quote, unverifiedFallback, targetTab: 'claims' };
      }
    }

    const quoteId = resolvedQuoteIds[0] ?? '';
    if (!quoteId) {
      const msg = 'At least one backing quote is required';
      showToast(msg, 'error');
      return { ok: false, unverifiedFallback, targetTab: 'claims', error: msg };
    }

    if (req.kind === 'method') {
      const mRes = await this.api.client.POST('/api/methods', {
        body: { source_id: req.sourceId, quote_id: quoteId, name: stmt },
      });
      if (mRes.error) {
        const msg = extractError(mRes.error, 'Could not save the method');
        showToast(msg, 'error');
        return { ok: false, quoteId, unverifiedFallback, targetTab: 'claims', error: msg };
      }
      showToast(
        unverifiedFallback ? 'Method saved (exact verbatim verification failed)' : 'Method saved',
        unverifiedFallback ? 'info' : 'success',
      );
      return {
        ok: true,
        quoteId,
        item: (mRes.data as Record<string, unknown> | undefined) ?? undefined,
        unverifiedFallback,
        targetTab: 'claims',
      };
    }

    if (req.kind === 'paper_rq') {
      const pRes = await this.api.client.POST('/api/sources/{ref}/paper-questions', {
        params: { path: { ref: req.sourceId } },
        body: { question: stmt, quote_id: quoteId },
      });
      if (pRes.error) {
        const msg = extractError(pRes.error, 'Could not save the paper aim');
        showToast(msg, 'error');
        return { ok: false, quoteId, unverifiedFallback, targetTab: 'claims', error: msg };
      }
      showToast(
        unverifiedFallback ? 'Paper aim saved (exact verbatim verification failed)' : 'Paper aim saved',
        unverifiedFallback ? 'info' : 'success',
      );
      return {
        ok: true,
        quoteId,
        item: (pRes.data as Record<string, unknown> | undefined) ?? undefined,
        unverifiedFallback,
        targetTab: 'claims',
      };
    }

    if (req.kind === 'profile') {
      const field = req.profileField || 'population';
      const profRes = await this.api.client.PUT('/api/sources/{ref}/profile/{field}', {
        params: { path: { ref: req.sourceId, field } },
        body: { value: stmt, quote_id: quoteId },
      });
      if (profRes.error) {
        const msg = extractError(profRes.error, 'Could not save PICOTS Profile');
        showToast(msg, 'error');
        return { ok: false, quoteId, unverifiedFallback, targetTab: 'profile', error: msg };
      }
      showToast(
        unverifiedFallback ? 'PICOTS Profile saved (exact verbatim verification failed)' : 'PICOTS Profile saved',
        unverifiedFallback ? 'info' : 'success',
      );
      return {
        ok: true,
        quoteId,
        item: (profRes.data as Record<string, unknown> | undefined) ?? undefined,
        unverifiedFallback,
        targetTab: 'profile',
      };
    }

    const isCustom = req.kind.startsWith('custom:');
    const validAimIds = (req.kind === 'finding' || isCustom) ? (req.paperRqIds ?? []) : [];
    const itemBody = isCustom
      ? {
          kind: 'finding' as const,
          claim_type: req.kind.slice(7),
          statement: stmt,
          source_id: req.sourceId,
          quote_ids: resolvedQuoteIds,
          ...(validAimIds.length > 0 ? { paper_rq_ids: validAimIds } : {}),
        }
      : {
          kind: req.kind as 'finding' | 'cited' | 'question',
          statement: stmt,
          source_id: req.sourceId,
          quote_ids: resolvedQuoteIds,
          ...(validAimIds.length > 0 ? { paper_rq_ids: validAimIds } : {}),
        };
    const iRes = await this.api.client.POST('/api/knowledge/items', { body: itemBody });
    if (iRes.error) {
      const msg = extractError(iRes.error, 'Could not create claim');
      showToast(msg, 'error');
      return { ok: false, quoteId, quoteIds: resolvedQuoteIds, unverifiedFallback, targetTab: 'claims', error: msg };
    }
    const createdLabel = kindLabel(itemBody as unknown as Record<string, unknown>, req.customTypes);
    const qNoun = resolvedQuoteIds.length === 1 ? 'verbatim quote' : `${resolvedQuoteIds.length} verbatim quotes`;
    showToast(
      unverifiedFallback
        ? `Created ${createdLabel} (exact verbatim verification failed)`
        : `Created ${createdLabel} grounded in ${qNoun}`,
      unverifiedFallback ? 'info' : 'success',
    );
    return {
      ok: true,
      quoteId,
      quoteIds: resolvedQuoteIds,
      item: (iRes.data as Record<string, unknown> | undefined) ?? undefined,
      unverifiedFallback,
      targetTab: 'claims',
    };
  }
}
