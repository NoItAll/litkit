import { type CustomClaimType, formatClaimTypeSlug } from './ui-utils';

/** Shape of `GET /api/comparisons/{rq}` and the words a comparison is described with. */
export type CompareType = string;
export type CellValue = 'yes' | 'partly' | 'no' | 'not_addressed';

export interface CellEvidence {
  id: string;
  kind: string;
  claim_type?: string;
  text: string;
  page?: number | null;
  tested?: boolean;
  withdrawn?: boolean;
  source_slug?: string | null;
  /** Methods only: the value reported, and the conditions it was measured under. */
  result: string;
  metric: string;
  dataset: string;
  setting: string;
}

export interface CompareCell {
  value: CellValue;
  note: string;
  owner: string;
  origin_actor: string;
  origin_model: string | null;
  check_state: string;
  check_note: string;
  basis: '' | 'stated' | 'tested';
  by: '' | 'authors' | 'others' | 'both';
  evidence: CellEvidence[];
}

export interface Candidate {
  id: string;
  ref: string;
  type: CompareType;
  name: string;
  owner: string;
  withdrawn: boolean;
  source_slug: string | null;
  source_ids: string[];
  aims: { id: string; question: string }[];
  critiques: { id: string; note: string }[];
  cells: Record<string, CompareCell>;
}

export interface Capability {
  id: string;
  name: string;
  description: string;
  essential: boolean;
  owner: string;
  /** Results in this column were measured under different conditions. */
  mixed_conditions: boolean;
}

export interface CompareTable {
  type: CompareType;
  candidates: Candidate[];
  capabilities: Capability[];
  suggested: { name: string; description: string }[];
}

export interface Comparison {
  rq_id: string;
  tables: CompareTable[];
  untyped: { id: string; ref: string; name: string }[];
}

export const TYPE_LABELS: Record<string, string> = { explanation: 'Explanations', process: 'Processes', method: 'Methods' };

/** Human-readable table header for a comparison type (`method`, `explanation`, `process`, or `custom:<slug>`). */
export function compareTypeLabel(type: string, customTypes?: ReadonlyArray<CustomClaimType>): string {
  if (type in TYPE_LABELS) return TYPE_LABELS[type];
  if (type.startsWith('custom:')) {
    const slug = type.slice(7);
    return formatClaimTypeSlug(slug, customTypes) || slug;
  }
  return formatClaimTypeSlug(type, customTypes) || type;
}

export const VALUE_LABELS: Record<CellValue, string> = { yes: 'Yes', partly: 'Partly', no: 'No', not_addressed: 'Not addressed' };
const BY = { '': '', authors: ' by the authors', others: ' by others', both: ' by the authors and others' };

/** How well a cell is backed, in words (same wording as `basis_text` in the export). */
export function basisText(cell: CompareCell): string {
  if (!cell.basis) return cell.value === 'not_addressed' && cell.evidence.length === 0 ? '' : 'no evidence left';
  return cell.basis + BY[cell.by];
}

/** Reported value with its conditions, e.g. `88 · F1 · SQuAD`. */
export function resultText(e: CellEvidence): string {
  return e.result ? [e.result, e.metric, e.dataset, e.setting].filter(Boolean).join(' · ') : '';
}

export interface Contrast {
  /** Show only cells approved with ✓. */
  checkedOnly: boolean;
  /** Hide capabilities on which all candidates shown have the same value. */
  differences: boolean;
  /** Candidate ids to put side by side; all when fewer than two. */
  picked: ReadonlySet<string>;
}

/** The part of a table to show. Rejected cells never count as filled. */
export function contrast(table: CompareTable, view: Contrast): { candidates: Candidate[]; capabilities: Capability[]; agreed: number } {
  const chosen = table.candidates.filter((c) => view.picked.has(c.id));
  const candidates = chosen.length > 1 ? chosen : table.candidates;
  const same = (cap: Capability): boolean => {
    const values = candidates.map((c) => counted(c.cells[cap.id], view.checkedOnly)?.value);
    return candidates.length > 1 && values[0] !== undefined && values.every((v) => v === values[0]);
  };
  const agreed = table.capabilities.filter(same).length;
  return { candidates, capabilities: view.differences ? table.capabilities.filter((c) => !same(c)) : table.capabilities, agreed };
}

/** A cell that counts under the current view, or undefined. */
export function counted(cell: CompareCell | undefined, checkedOnly: boolean): CompareCell | undefined {
  if (!cell || (checkedOnly ? cell.check_state !== 'checked' : cell.check_state === 'rejected')) return undefined;
  return cell;
}

export interface Remaining {
  meets: Candidate[];
  /** Nothing speaks against it, but at least one essential is only partly met, not addressed or not looked at. */
  open: { candidate: Candidate; missing: string[] }[];
  out: { candidate: Candidate; missing: string[] }[];
}

/** Which candidates remain once the essential capabilities are required; null when none is marked essential. */
export function remaining(table: CompareTable, checkedOnly: boolean): Remaining | null {
  const essential = table.capabilities.filter((c) => c.essential);
  if (essential.length === 0) return null;
  const result: Remaining = { meets: [], open: [], out: [] };
  for (const candidate of table.candidates) {
    const value = (c: Capability) => counted(candidate.cells[c.id], checkedOnly)?.value;
    const failed = essential.filter((c) => value(c) === 'no');
    const unsure = essential.filter((c) => value(c) !== 'yes');
    if (failed.length > 0) result.out.push({ candidate, missing: failed.map((c) => c.name) });
    else if (unsure.length > 0) result.open.push({ candidate, missing: unsure.map((c) => c.name) });
    else result.meets.push(candidate);
  }
  return result;
}
