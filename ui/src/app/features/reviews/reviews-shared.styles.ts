/**
 * Shared CSS utility rules reused across ReviewsComponent and its cohesive child components.
 */
export const REVIEWS_SHARED_STYLES = `
  .quiet-card { background: var(--surface); }
  .mb-0 { margin-bottom: 0; }
  .mb-xs { margin-bottom: 0.35rem; }
  .mb-sm { margin-bottom: 0.65rem; }
  .mt-xs { margin-top: 0.45rem; }
  .mt-sm { margin-top: 0.75rem; }
  .ml-xs { margin-left: 0.45rem; }
  .end { justify-content: flex-end; }
  .nowrap { flex-wrap: nowrap; }
  .form-grid { display: flex; gap: 0.75rem; flex-wrap: wrap; }
  .field { display: flex; flex-direction: column; gap: 0.25rem; }
  .label { font-size: 0.78rem; font-weight: 600; color: var(--muted); }
  .small-h { font-size: 0.84rem; }
  .check-opt { font-size: 0.86rem; cursor: pointer; }
  .sub-meta { font-size: 0.78rem; margin-top: 0.15rem; }
  .active-toggle { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
  .scope-pills { gap: 0.3rem; }
  .col-actions { width: 1%; white-space: nowrap; text-align: right; }
  .col-screen { width: 1%; white-space: nowrap; }
  .clean-list { margin: 0.25rem 0 0; padding-left: 1.15rem; }
  .clean-list li { margin-bottom: 0.2rem; }
  .prose-sm { font-family: var(--font-read); font-size: 0.93rem; line-height: 1.55; }
  .critique { margin: 0; padding-left: 0.65rem; border-left: 2px solid var(--warn-fg); }
  .critique-field {
    padding: 0.5rem 0.65rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }
  .critique-explain { margin: 0.25rem 0 0 1.4rem; line-height: 1.45; }
  .icon-close-btn {
    flex: 0 0 auto;
    min-width: 26px;
    min-height: 26px;
    padding: 0.1rem 0.35rem;
    font-size: 0.92rem;
    line-height: 1;
  }
  .tiny-txt { font-size: 0.78rem; }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
`;
