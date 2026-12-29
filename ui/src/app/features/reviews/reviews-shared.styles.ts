/**
 * Shared CSS rules reused across ReviewsComponent and its cohesive child components.
 * Global utilities (.mb-sm, .nowrap, .field, .label, .sub-meta) live in styles.css.
 */
export const REVIEWS_SHARED_STYLES = `
  .quiet-card { background: var(--surface); }
  .form-grid { display: flex; gap: 0.75rem; flex-wrap: wrap; }
  .small-h { font-size: 0.84rem; }
  .check-opt { font-size: 0.86rem; cursor: pointer; }
  .active-toggle { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
  .scope-pills { gap: 0.3rem; }
  .col-screen { width: 1%; white-space: nowrap; }
  .clean-list { margin: 0.25rem 0 0; padding-left: 1.15rem; }
  .clean-list li { margin-bottom: 0.2rem; }
  .prose-sm { font-family: var(--font-read); font-size: 0.93rem; line-height: 1.55; }
  .critique-field { padding: 0.5rem 0.65rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
  .critique-explain { margin: 0.25rem 0 0 1.4rem; line-height: 1.45; }
  .tiny-txt { font-size: 0.78rem; }
`;
