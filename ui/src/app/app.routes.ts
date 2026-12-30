import { Routes, UrlMatchResult, UrlMatcher, UrlSegment } from '@angular/router';

function optionalParamMatcher(prefix: string, paramName: string): UrlMatcher {
  return (segments: UrlSegment[]): UrlMatchResult | null => {
    if (segments.length === 1 && segments[0].path === prefix) {
      return { consumed: segments, posParams: {} };
    }
    if (segments.length === 2 && segments[0].path === prefix) {
      return { consumed: segments, posParams: { [paramName]: segments[1] } };
    }
    return null;
  };
}

export function gradingNotesMatcher(segments: UrlSegment[]): UrlMatchResult | null {
  if (segments.length === 2 && segments[0].path === 'grading' && segments[1].path === 'notes') {
    return { consumed: segments, posParams: {} };
  }
  if (segments.length === 3 && segments[0].path === 'grading' && segments[1].path === 'notes') {
    return { consumed: segments, posParams: { slug: segments[2] } };
  }
  return null;
}

const canDeactivateGrading = (c: { canDeactivate?: () => boolean }) => c?.canDeactivate?.() ?? true;

export const routes: Routes = [
  { path: '', redirectTo: 'desk', pathMatch: 'full' },
  { path: 'desk', loadComponent: () => import('./features/desk/desk.component').then((m) => m.DeskComponent) },
  { path: 'check', loadComponent: () => import('./features/check/check.component').then((m) => m.CheckComponent) },
  { path: 'reading-list', loadComponent: () => import('./features/papers/reading-list.component').then((m) => m.ReadingListComponent) },
  { matcher: optionalParamMatcher('sources', 'slug'), loadComponent: () => import('./features/papers/papers.component').then((m) => m.PapersComponent) },
  { path: 'papers', redirectTo: 'sources', pathMatch: 'full' },
  { path: 'papers/:slug', redirectTo: 'sources/:slug', pathMatch: 'full' },
  { matcher: optionalParamMatcher('collections', 'id'), loadComponent: () => import('./features/collections/collections.component').then((m) => m.CollectionsComponent) },
  { path: 'coding', loadComponent: () => import('./features/coding/coding.component').then((m) => m.CodingComponent) },
  { path: 'coding/:slug', loadComponent: () => import('./features/coding/coding.component').then((m) => m.CodingComponent) },
  { path: 'notes', data: { initialView: 'note' }, loadComponent: () => import('./features/synth/synth.component').then((m) => m.SynthComponent) },
  { path: 'notes/:slug', data: { initialView: 'note' }, loadComponent: () => import('./features/synth/synth.component').then((m) => m.SynthComponent) },
  { path: 'synth', data: { initialView: 'chat' }, loadComponent: () => import('./features/synth/synth.component').then((m) => m.SynthComponent) },
  { path: 'synth/:id', data: { initialView: 'chat' }, loadComponent: () => import('./features/synth/synth.component').then((m) => m.SynthComponent) },
  { path: 'reviews', loadComponent: () => import('./features/reviews/reviews.component').then((m) => m.ReviewsComponent) },
  { path: 'reviews/:slug', loadComponent: () => import('./features/reviews/reviews.component').then((m) => m.ReviewsComponent) },
  { path: 'knowledge', loadComponent: () => import('./features/knowledge/knowledge.component').then((m) => m.KnowledgeComponent) },
  { path: 'knowledge/:tab', loadComponent: () => import('./features/knowledge/knowledge.component').then((m) => m.KnowledgeComponent) },
  {
    path: 'grading',
    loadComponent: () => import('./features/grading/grading.component').then((m) => m.GradingComponent),
    canDeactivate: [canDeactivateGrading],
  },
  {
    path: 'grading/rubrics',
    loadComponent: () => import('./features/grading/grading.component').then((m) => m.GradingComponent),
    canDeactivate: [canDeactivateGrading],
  },
  {
    matcher: gradingNotesMatcher,
    loadComponent: () => import('./features/grading/grading-notes.component').then((m) => m.GradingNotesComponent),
    canDeactivate: [canDeactivateGrading],
  },
  {
    path: 'grading/:slug',
    loadComponent: () => import('./features/grading/grading.component').then((m) => m.GradingComponent),
    canDeactivate: [canDeactivateGrading],
  },
  { path: '**', redirectTo: 'desk' },
];
