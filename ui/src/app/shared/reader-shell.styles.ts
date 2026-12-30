/**
 * Shared split-pane reader shell & upload dropzone CSS for Papers and Grading workbenches.
 * Imported into component `styles: [READER_SHELL_STYLES, ...]` so both workbenches stay visually consistent.
 */
export const READER_SHELL_STYLES = `
  .upload-strip {
    padding: 0.7rem 0.95rem;
    border: 1.5px dashed var(--border-strong);
    background: var(--surface);
    transition: border-color 140ms ease, background-color 140ms ease;
  }
  .upload-strip.drag-over {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .upload-main { gap: 0.7rem; flex-wrap: wrap; }
  .upload-lead { gap: 0.6rem; min-width: 220px; }
  .file-pick-btn { cursor: pointer; }
  .file-pick-btn.disabled { opacity: 0.55; pointer-events: none; }
  .drop-hint { font-size: 0.84rem; }

  .reader-shell {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }
  .reader-toolbar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.4rem 0.8rem;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .tb-left, .tb-right {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
  }
  .tb-left { flex: 1 1 auto; }
  .tb-right { flex: 0 0 auto; }

  .reader-body {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    overflow: hidden;
  }
  .reader-body.split-dragging {
    user-select: none;
    cursor: col-resize;
  }
  .reader-left {
    position: relative;
    flex: 0 0 var(--reader-left-pct, 60%);
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
    background: var(--bg);
  }
  .reader-left.full-width { flex: 1 1 100%; }
  .reader-right {
    flex: 1 1 0%;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--surface);
    overflow: hidden;
  }

  .panel-head {
    flex: 0 0 auto;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
    padding: 0 0.4rem 0 0;
    gap: 0.25rem;
    flex-wrap: nowrap;
  }
  .panel-head > :not(.panel-tabs) {
    flex: 0 0 auto;
    padding-top: 0.2rem;
  }
  .panel-tabs {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    padding: 0 0.35rem;
    gap: 0 2px;
  }
  .panel-tabs button {
    border: 0;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    background: transparent;
    color: var(--muted);
    min-height: 32px;
    padding: 0.28rem 0.42rem;
    font-size: 0.78rem;
    font-weight: 550;
    white-space: nowrap;
    flex: 0 0 auto;
  }
  .panel-tabs button:hover { color: var(--text); }
  .panel-tabs button.active {
    color: var(--accent);
    border-bottom-color: var(--accent);
  }
  @media (max-width: 1180px) {
    .panel-tabs button { padding: 0.26rem 0.36rem; font-size: 0.75rem; }
  }
`;
