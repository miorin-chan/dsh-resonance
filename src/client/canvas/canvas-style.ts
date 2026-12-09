export const canvasStyles = `
.dsh-resonance-canvas {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-block-size: 0;
  min-inline-size: 0;
  block-size: 100%;
  overflow: hidden;
  container-type: inline-size;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 1.5;
  isolation: isolate;
  --rc-user-accent: #c47f17;
  --rc-user-ink: #8f5606;
  --rc-user-soft: rgba(245, 178, 24, 0.16);
  --rc-user-mark-bg: rgba(245, 184, 34, 0.30);
  --rc-user-region-bg: rgba(245, 184, 34, 0.13);
  --rc-user-badge-bg: #fef4d6;
  --rc-user-badge-border: rgba(196, 127, 23, 0.48);
  --rc-model-accent: #6d4ae2;
  --rc-model-ink: #5735c6;
  --rc-model-soft: rgba(109, 74, 226, 0.12);
  --rc-model-mark-bg: rgba(124, 92, 246, 0.20);
  --rc-model-region-bg: rgba(124, 92, 246, 0.10);
  --rc-model-badge-bg: #f0ecff;
  --rc-model-badge-border: rgba(109, 74, 226, 0.45);
}

body[data-ds-dark-theme] .dsh-resonance-canvas {
  --rc-user-accent: #eab338;
  --rc-user-ink: #f6ca5c;
  --rc-user-soft: rgba(234, 179, 56, 0.16);
  --rc-user-mark-bg: rgba(234, 179, 56, 0.25);
  --rc-user-region-bg: rgba(234, 179, 56, 0.14);
  --rc-user-badge-bg: #362c17;
  --rc-user-badge-border: rgba(234, 179, 56, 0.50);
  --rc-model-accent: #a78bfa;
  --rc-model-ink: #c4b5fd;
  --rc-model-soft: rgba(167, 139, 250, 0.18);
  --rc-model-mark-bg: rgba(167, 139, 250, 0.24);
  --rc-model-region-bg: rgba(167, 139, 250, 0.14);
  --rc-model-badge-bg: #292241;
  --rc-model-badge-border: rgba(167, 139, 250, 0.50);
}

.dsh-resonance-canvas .rc-viewport {
  position: relative;
  flex: 1 1 auto;
  min-block-size: 0;
  overflow: hidden;
  cursor: grab;
  user-select: none;
}

.dsh-resonance-canvas[data-selecting='true'] .rc-viewport {
  cursor: crosshair;
}

.dsh-resonance-canvas[data-panning='true'] .rc-viewport {
  cursor: grabbing;
}

.dsh-resonance-canvas .rc-grid-backdrop {
  position: absolute;
  inset: -64px;
  pointer-events: none;
  background-image: radial-gradient(circle, var(--dsw-alias-border-l2) 1px, transparent 1px);
  background-position: 64px 64px;
  will-change: transform;
  opacity: 0.35;
}

.dsh-resonance-canvas .rc-world {
  position: absolute;
  inset-block-start: 0;
  inset-inline-start: 0;
  transform-origin: 0 0;
  will-change: transform;
  z-index: 1;
}

.dsh-resonance-canvas .rc-focus-links {
  position: absolute;
  inset-block-start: 0;
  inset-inline-start: 0;
  width: 1px;
  height: 1px;
  overflow: visible;
  pointer-events: none;
}

.dsh-resonance-canvas .rc-edges-layer {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 5;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-border-l2, #8c929c));
  border-color: var(--dsw-alias-state-business-primary, #4d6bfe);
}

.dsh-resonance-canvas .rc-reader-resize-ghost {
  position: absolute;
  display: none;
  box-sizing: border-box;
  border: 2px dashed var(--dsw-alias-state-business-primary);
  border-radius: var(--dsw-radius-md, 10px);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 6%, transparent);
  pointer-events: none;
  z-index: 7;
}

.dsh-resonance-canvas .rc-focus-ray {
  fill: none;
  stroke: var(--rc-model-accent);
  stroke-width: 2px;
  stroke-dasharray: 6 4;
  animation: rc-dash 1.2s linear infinite;
}

@keyframes rc-dash {
  to { stroke-dashoffset: -20; }
}

.dsh-resonance-canvas .rc-model-focus-pill {
  position: absolute;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-inline-size: 300px;
  padding: 5px 12px;
  border: 1px solid var(--rc-model-accent);
  border-radius: 999px;
  background: var(--dsw-alias-card-fill);
  box-shadow: var(--dsw-elevation-panel, 0 4px 14px rgba(0, 0, 0, 0.12));
  font-size: 0.86em;
  z-index: 6;
  pointer-events: none;
  transform: scale(calc(1 / min(1, var(--rc-zoom, 1))));
  transform-origin: left bottom;
}

.dsh-resonance-canvas .rc-focus-label,
.dsh-resonance-canvas .rc-reader-title,
.dsh-resonance-canvas .rc-pdf-outline-item,
.dsh-resonance-canvas .rc-toolbar-paper-name,
.dsh-resonance-canvas .rc-activity-summary,
.dsh-resonance-canvas .rc-index-preview,
.dsh-resonance-canvas .rc-backup-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-resonance-canvas .rc-inline-composer-head,
.dsh-resonance-canvas .rc-activity-bar,
.dsh-resonance-canvas .rc-index-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.dsh-resonance-canvas .rc-pdf-outline-panel,
.dsh-resonance-canvas .rc-pending-deletion,
.dsh-resonance-canvas .rc-delete-confirm,
.dsh-resonance-canvas .rc-conflict-box,
.dsh-resonance-canvas .rc-node-editor,
.dsh-resonance-canvas .rc-inline-composer,
.dsh-resonance-canvas .rc-reply-picker ul,
.dsh-resonance-canvas .rc-toolbar-popover,
.dsh-resonance-canvas .rc-selection-reply-popover,
.dsh-resonance-canvas .rc-activity-body,
.dsh-resonance-canvas .rc-activity-steps,
.dsh-resonance-canvas .rc-index-list,
.dsh-resonance-canvas .rc-index-jump,
.dsh-resonance-canvas .rc-backup-footer {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}

.dsh-resonance-canvas .rc-hud-island,
.dsh-resonance-canvas .rc-toolbar-popover,
.dsh-resonance-canvas .rc-index-panel,
.dsh-resonance-canvas .rc-selection-bar,
.dsh-resonance-canvas .rc-selection-reply-popover,
.dsh-resonance-canvas .rc-activity-drawer,
.dsh-resonance-canvas .rc-banner,
.dsh-resonance-canvas .rc-composer-hint {
  border: 1px solid var(--dsw-alias-border-l2);
  background: color-mix(in srgb, var(--dsw-alias-card-fill) 96%, transparent);
  box-shadow: var(--dsw-elevation-panel, 0 4px 16px rgba(0, 0, 0, 0.14));
}

.dsh-resonance-canvas .rc-reader-frame {
  position: absolute;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-base));
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.12);
  overflow: visible;
  contain: layout style;
  z-index: 2;
  transition: opacity 0.14s ease, border-color 0.14s ease;
}

.dsh-resonance-canvas .rc-reader-frame[data-front='true'] {
  z-index: 3;
}

.dsh-resonance-canvas .rc-reader-frame[data-lineage-active='true'],
.dsh-resonance-canvas .rc-reader-frame[data-source-highlight='true'] {
  border-color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-reader-frame[data-source-highlight='true'] {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, transparent), 0 10px 30px rgba(0, 0, 0, 0.16);
}

.dsh-resonance-canvas .rc-reader-frame[data-source-pulse='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  animation: rc-source-pulse 1s ease-out;
}

.dsh-resonance-canvas .rc-reader-frame[data-dim='true'] {
  opacity: 0.62;
}

.dsh-resonance-canvas .rc-reader-frame[data-missing='true'] {
  border-style: dashed;
}

.dsh-resonance-canvas .rc-missing-badge {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
  font-size: 0.76em;
  font-weight: 600;
  white-space: nowrap;
}

.dsh-resonance-canvas .rc-reader-missing {
  min-block-size: calc(100% - 28px);
  margin: 14px;
  padding: 24px 20px;
  border: 1.5px dashed var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-document-preview, var(--dsw-alias-bg-base));
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  transition: border-color 0.14s ease, background 0.14s ease;
}

.dsh-resonance-canvas .rc-reader-missing[data-drag-over='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-state-business-tertiary);
}

.dsh-resonance-canvas .rc-reader-missing-title {
  color: var(--dsw-alias-label-primary);
  font-size: 0.98em;
}

.dsh-resonance-canvas .rc-reader-missing-hint {
  margin: 0;
  max-inline-size: 360px;
  font-size: 0.88em;
  line-height: 1.45;
}

.dsh-resonance-canvas .rc-reader-missing-meta,
.dsh-resonance-canvas .rc-reader-missing-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
}

.dsh-resonance-canvas .rc-reader-missing-meta {
  gap: 6px 12px;
  font-size: 0.8em;
}

.dsh-resonance-canvas .rc-reader-missing-actions {
  align-items: center;
  gap: 8px;
  margin-block-start: 4px;
}

.dsh-resonance-canvas .rc-reader-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  padding: 7px 10px;
  border-block-end: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-md, 10px) var(--dsw-radius-md, 10px) 0 0;
  background: color-mix(in srgb, var(--dsw-alias-bg-document-preview, var(--dsw-alias-bg-base)) 72%, var(--dsw-alias-card-fill));
  cursor: move;
  user-select: none;
}

.dsh-resonance-canvas .rc-reader-identity {
  display: flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  flex: 1 1 140px;
}

.dsh-resonance-canvas .rc-reader-identity > svg {
  flex-shrink: 0;
}

.dsh-resonance-canvas .rc-reader-grip {
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  opacity: 0.4;
  transition: opacity 0.14s ease;
}

.dsh-resonance-canvas .rc-reader-header:hover .rc-reader-grip {
  opacity: 0.9;
}

.dsh-resonance-canvas .rc-reader-title {
  font-weight: 500;
  font-size: 13px;
}

.dsh-resonance-canvas .rc-reader-size {
  font-size: 0.78em;
  white-space: nowrap;
}

.dsh-resonance-canvas .rc-reader-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  opacity: 0.45;
  transition: opacity 0.14s ease;
}

.dsh-resonance-canvas .rc-reader-frame:hover .rc-reader-actions,
.dsh-resonance-canvas .rc-reader-frame:focus-within .rc-reader-actions {
  opacity: 1;
}

.dsh-resonance-canvas .rc-reader-body {
  position: relative;
  flex: 1 1 auto;
  min-block-size: 0;
  overflow: visible;
  border-radius: 0 0 var(--dsw-radius-md, 10px) var(--dsw-radius-md, 10px);
  user-select: text;
  cursor: auto;
  background: var(--dsw-alias-bg-base);
}

.dsh-resonance-canvas .rc-reader-resize {
  position: absolute;
  inset-block-start: 40px;
  inset-block-end: 0;
  inset-inline-end: -5px;
  width: 10px;
  cursor: ew-resize;
  z-index: 3;
}

.dsh-resonance-canvas .rc-reader-resize::after {
  content: '';
  position: absolute;
  inset-block: 12px;
  inset-inline-start: 4px;
  width: 2px;
  border-radius: 2px;
  background: transparent;
  transition: background 0.14s ease;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-reader-resize:hover::after {
    background: var(--dsw-alias-state-business-primary);
  }
}

.dsh-resonance-canvas .rc-reader-status,
.dsh-resonance-canvas .rc-reader-unsupported {
  padding: 16px;
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-inline-notice {
  margin: 0;
  padding: 6px 10px;
  border-radius: 6px;
  font-size: 0.84em;
  color: var(--dsw-alias-label-secondary);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
}

.dsh-resonance-canvas .rc-text-reader {
  position: relative;
  min-block-size: 100%;
}

.dsh-resonance-canvas .rc-selection-fab {
  position: absolute;
  z-index: 6;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border: 1px solid var(--rc-user-accent);
  border-radius: 999px;
  background: var(--dsw-alias-card-fill);
  color: var(--rc-user-ink);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.16);
  font: inherit;
  font-size: 0.82em;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transform: scale(calc(1 / min(1, var(--rc-zoom, 1))));
  transform-origin: left top;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-selection-fab:hover {
    background: var(--rc-user-soft);
  }
}

.dsh-resonance-canvas .rc-markdown-surface {
  position: relative;
  padding: 14px 16px;
  user-select: text;
}

.dsh-resonance-canvas .rc-markdown-surface-content {
  position: relative;
  z-index: 1;
}

.dsh-resonance-canvas .rc-inline-anchor-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-block-end: 10px;
}

.dsh-resonance-canvas .rc-anchor-chip {
  padding: 2px 7px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 0.8em;
  cursor: pointer;
}

.dsh-resonance-canvas .rc-anchor-chip[data-author='user'] {
  border-color: var(--rc-user-badge-border);
  background: var(--rc-user-badge-bg);
  color: var(--rc-user-ink);
}

.dsh-resonance-canvas .rc-anchor-chip[data-author='model'] {
  border-color: var(--rc-model-badge-border);
  background: var(--rc-model-badge-bg);
  color: var(--rc-model-ink);
}

.dsh-resonance-canvas .rc-anchor-chip[data-active='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-anchor-chip[data-pulse='true'],
.dsh-resonance-canvas .rc-text-mark[data-pulse='true'],
.dsh-resonance-canvas .rc-highlight-rect[data-pulse='true'] {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  animation: rc-source-pulse 1s ease-out;
}

.dsh-resonance-canvas .rc-source-text {
  margin: 0;
  padding: 14px 16px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: inherit;
  user-select: text;
}

.dsh-resonance-canvas .rc-text-mark {
  background: var(--rc-user-mark-bg);
  color: inherit;
  cursor: pointer;
  border-radius: 2px;
}

.dsh-resonance-canvas .rc-text-mark[data-author='user'] {
  background: var(--rc-user-mark-bg);
}

.dsh-resonance-canvas .rc-text-mark[data-author='model'] {
  background: var(--rc-model-mark-bg);
}

.dsh-resonance-canvas .rc-text-mark[data-author-mixed='true'] {
  background: linear-gradient(135deg, var(--rc-user-mark-bg) 50%, var(--rc-model-mark-bg) 50%);
}

.dsh-resonance-canvas .rc-text-mark[data-focused='true'],
.dsh-resonance-canvas .rc-text-mark[data-lineage='true'] {
  outline: 2px solid var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-text-mark[data-selected='true'] {
  outline: 2px solid var(--dsw-alias-border-selected, var(--dsw-alias-state-business-primary));
  background: var(--dsw-alias-bg-multi-select);
}

.dsh-resonance-canvas .rc-text-mark[data-pending-deletion='true'] {
  outline: 1.5px dashed var(--dsw-alias-state-error-primary);
}

.dsh-resonance-canvas .rc-pdf-continuous {
  position: relative;
  width: 100%;
  box-sizing: border-box;
  border-radius: 0 0 var(--dsw-radius-md, 10px) var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-document-preview);
}

.dsh-resonance-canvas .rc-page-jump {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-inline: 4px;
  font-size: 12px;
}

.dsh-resonance-canvas .rc-page-input {
  width: 34px;
  height: 22px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.dsh-resonance-canvas .rc-page-input:focus {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-base);
}

.dsh-resonance-canvas .rc-pdf-search-bar {
  display: flex;
  align-items: center;
  gap: 4px;
}

.dsh-resonance-canvas .rc-pdf-search-input {
  flex: 1 1 auto;
  min-inline-size: 0;
  padding: 5px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 7px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 0.85em;
}

.dsh-resonance-canvas .rc-pdf-search-input:focus,
.dsh-resonance-canvas .rc-index-search:focus {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-search-status {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  padding-inline: 2px;
}

.dsh-resonance-canvas .rc-pdf-outline-panel {
  margin: 0;
  padding: 0;
  list-style: none;
  max-block-size: 220px;
  overflow-y: auto;
  gap: 2px;
}

.dsh-resonance-canvas .rc-pdf-outline-item {
  width: 100%;
  text-align: start;
  padding: 5px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 0.84em;
  cursor: pointer;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-pdf-outline-item:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsh-resonance-canvas .rc-pdf-outline-item:disabled {
  opacity: 0.5;
  cursor: default;
}

.dsh-resonance-canvas .rc-search-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.dsh-resonance-canvas .rc-search-hit {
  position: absolute;
  background: rgba(20, 184, 166, 0.30);
  border-radius: 2px;
}

.dsh-resonance-canvas .rc-search-hit[data-active='true'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 42%, transparent);
  outline: 1.5px solid var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-pdf-page-wrap {
  position: absolute;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  contain: layout style;
}

.dsh-resonance-canvas .rc-pdf-page-label {
  align-self: flex-end;
  height: 16px;
  line-height: 16px;
  padding-inline-end: 2px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  opacity: 0.72;
  font-variant-numeric: tabular-nums;
}

.dsh-resonance-canvas .rc-pdf-surface,
.dsh-resonance-canvas .rc-image-surface {
  position: relative;
  isolation: isolate;
  overflow: visible;
  background: #fff;
  border-radius: 3px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
  direction: ltr;
}

.dsh-resonance-canvas .rc-pdf-surface {
  --rc-user-accent: #c47f17;
  --rc-user-ink: #8f5606;
  --rc-user-soft: rgba(245, 178, 24, 0.16);
  --rc-user-mark-bg: rgba(245, 184, 34, 0.30);
  --rc-user-region-bg: rgba(245, 184, 34, 0.13);
  --rc-user-badge-bg: #fef4d6;
  --rc-user-badge-border: rgba(196, 127, 23, 0.48);
  --rc-model-accent: #6d4ae2;
  --rc-model-ink: #5735c6;
  --rc-model-soft: rgba(109, 74, 226, 0.12);
  --rc-model-mark-bg: rgba(124, 92, 246, 0.20);
  --rc-model-region-bg: rgba(124, 92, 246, 0.10);
  --rc-model-badge-bg: #f0ecff;
  --rc-model-badge-border: rgba(109, 74, 226, 0.45);
}

.dsh-resonance-canvas .rc-pdf-bitmap {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 3px;
}

.dsh-resonance-canvas .rc-pdf-surface[data-lod='skeleton'] {
  background: #fafafa;
}

.dsh-resonance-canvas .rc-pdf-skeleton {
  position: absolute;
  inset: 7% 9%;
  pointer-events: none;
  opacity: 0.45;
  background-image: repeating-linear-gradient(
    to bottom,
    var(--dsw-alias-border-l2) 0,
    var(--dsw-alias-border-l2) 7px,
    transparent 7px,
    transparent 16px
  );
}

.dsh-resonance-canvas .rc-image-reader {
  padding: 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.dsh-resonance-canvas .rc-image-surface {
  width: fit-content;
  max-width: 100%;
  background: transparent;
}

.dsh-resonance-canvas .rc-image-surface img {
  display: block;
  max-width: 100%;
  height: auto;
}

.dsh-resonance-canvas .rc-pdf-text-layer {
  position: absolute;
  inset: 0 auto auto 0;
  overflow: hidden;
  transform-origin: 0 0;
  line-height: 1;
  text-size-adjust: none;
  user-select: text;
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
}

.dsh-resonance-canvas .rc-pdf-text-layer :is(span, br) {
  color: transparent;
  position: absolute;
  white-space: pre;
  cursor: text;
  transform-origin: 0 0;
  user-select: text;
}

.dsh-resonance-canvas .rc-pdf-text-layer > :is(span, br) {
  font-size: calc(var(--text-scale-factor) * var(--font-height, 0px));
  transform: rotate(var(--rotate, 0deg)) scaleX(var(--scale-x, 1)) scale(calc(1 / var(--min-font-size)));
}

.dsh-resonance-canvas .rc-pdf-text-layer ::selection {
  color: transparent;
  background: var(--dsw-alias-bg-document-selection);
}

.dsh-resonance-canvas .rc-highlights-overlay,
.dsh-resonance-canvas .rc-region-capture {
  position: absolute;
  inset: 0;
}

.dsh-resonance-canvas .rc-highlights-overlay {
  pointer-events: none;
  z-index: 3;
}

.dsh-resonance-canvas .rc-highlight-group,
.dsh-resonance-canvas .rc-rendered-mark-group {
  display: contents;
}

.dsh-resonance-canvas .rc-highlight-rect {
  position: absolute;
  padding: 0;
  border: 0;
  border-radius: 2px;
  background: var(--rc-user-mark-bg);
  pointer-events: auto;
  cursor: pointer;
  z-index: 2;
}

.dsh-resonance-canvas .rc-highlight-rect[data-author='user'] {
  background: var(--rc-user-mark-bg);
}

.dsh-resonance-canvas .rc-highlight-rect[data-author='model'] {
  background: var(--rc-model-mark-bg);
}

.dsh-resonance-canvas .rc-highlight-rect[data-region='true'] {
  z-index: 1;
  border: 1.5px solid var(--rc-user-accent);
  background: var(--rc-user-region-bg);
}

.dsh-resonance-canvas .rc-highlight-rect[data-region='true'][data-author='model'] {
  border-color: var(--rc-model-accent);
  background: var(--rc-model-region-bg);
}

.dsh-resonance-canvas .rc-image-surface .rc-highlight-rect[data-region='true'] {
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.72);
}

.dsh-resonance-canvas .rc-highlight-rect[data-focused='true'],
.dsh-resonance-canvas .rc-highlight-rect[data-lineage='true'] {
  z-index: 3;
  outline: 2px solid var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-highlight-rect[data-selected='true'] {
  z-index: 3;
  outline: 2px solid var(--dsw-alias-border-selected, var(--dsw-alias-state-business-primary));
  background: var(--dsw-alias-bg-multi-select);
}

.dsh-resonance-canvas .rc-highlight-rect[data-pending-deletion='true'] {
  z-index: 3;
  outline: 1.5px dashed var(--dsw-alias-state-error-primary);
}

.dsh-resonance-canvas .rc-inplace-badge {
  position: absolute;
  transform: translate(0, calc(-100% - 2px));
  padding: 0 5px;
  border-radius: 4px;
  background: var(--rc-user-badge-bg);
  border: 1px solid var(--rc-user-badge-border);
  color: var(--rc-user-ink);
  font-size: 10px;
  line-height: 15px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.14);
  pointer-events: none;
  z-index: 4;
}

.dsh-resonance-canvas .rc-inplace-badge[data-author='model'] {
  background: var(--rc-model-badge-bg);
  border-color: var(--rc-model-badge-border);
  color: var(--rc-model-ink);
}

.dsh-resonance-canvas .rc-inplace-badge[data-region='true'] {
  transform: translate(4px, 4px);
}

.dsh-resonance-canvas .rc-inplace-badge[data-focused='true'],
.dsh-resonance-canvas .rc-inplace-badge[data-selected='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-state-business-primary);
  color: #ffffff;
}

.dsh-resonance-canvas .rc-inplace-badge[data-pending-deletion='true'] {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
}

.dsh-resonance-canvas .rc-inplace-inline-badge {
  display: inline-block;
  margin-inline-end: 4px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--rc-user-badge-border);
  background: var(--rc-user-badge-bg);
  color: var(--rc-user-ink);
  font-size: 0.75em;
  line-height: 1.3;
  font-weight: 650;
  vertical-align: 1px;
}

.dsh-resonance-canvas .rc-inplace-inline-badge[data-author='model'] {
  border-color: var(--rc-model-badge-border);
  background: var(--rc-model-badge-bg);
  color: var(--rc-model-ink);
}

.dsh-resonance-canvas .rc-inplace-inline-badge[data-focused='true'],
.dsh-resonance-canvas .rc-inplace-inline-badge[data-selected='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-inplace-actions {
  position: absolute;
  transform: translateY(calc(-100% - 6px)) scale(calc(1 / min(1, var(--rc-zoom, 1))));
  transform-origin: left bottom;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px 5px;
  border: 1px solid var(--dsw-alias-state-business-primary);
  border-radius: 9px;
  background: var(--dsw-alias-card-fill);
  box-shadow: var(--dsw-elevation-prominent, 0 6px 18px rgba(0, 0, 0, 0.16));
  pointer-events: auto;
  white-space: nowrap;
  z-index: 8;
}

.dsh-resonance-canvas .rc-inplace-actions[data-author='user'] {
  border-color: var(--rc-user-accent);
}

.dsh-resonance-canvas .rc-inplace-actions[data-author='model'] {
  border-color: var(--rc-model-accent);
}

.dsh-resonance-canvas .rc-region-capture {
  cursor: crosshair;
  touch-action: none;
}

.dsh-resonance-canvas .rc-region-preview {
  position: absolute;
  box-sizing: border-box;
  border: 1.5px solid var(--rc-user-accent);
  background: var(--rc-user-region-bg);
  pointer-events: none;
}

.dsh-resonance-canvas .rc-region-cursor {
  display: none;
  position: absolute;
  width: 9px;
  height: 9px;
  transform: translate(-50%, -50%);
  border: 2px solid var(--rc-user-accent);
  background: var(--rc-user-mark-bg);
  pointer-events: none;
}

.dsh-resonance-canvas .rc-region-capture:focus-visible .rc-region-cursor {
  display: block;
}

.dsh-resonance-canvas .rc-annotation-node {
  position: absolute;
  width: 320px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-card-fill);
  box-shadow: var(--dsw-elevation-panel, 0 2px 10px rgba(0, 0, 0, 0.08));
  z-index: 4;
  cursor: default;
  contain: layout style;
  transition: opacity 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}

.dsh-resonance-canvas .rc-annotation-node > * {
  min-inline-size: 0;
}

.dsh-resonance-canvas .rc-annotation-node[data-custom-height='true'] {
  overflow: hidden;
}

.dsh-resonance-canvas .rc-annotation-node[data-custom-height='true'] > :not(.rc-node-body-wrap):not(.rc-inline-contexts):not([data-no-drag]) {
  flex-shrink: 0;
}

.dsh-resonance-canvas .rc-annotation-node[data-custom-height='true'] .rc-inline-contexts {
  flex: 0 1 auto;
  min-block-size: 0;
  max-block-size: 42%;
  overflow-y: auto;
}

.dsh-resonance-canvas .rc-annotation-node[data-custom-height='true'] .rc-node-body-wrap {
  flex: 1 1 auto;
  min-block-size: 0;
}

.dsh-resonance-canvas .rc-annotation-node[data-custom-height='true'] .rc-node-body {
  flex: 1 1 auto;
  min-block-size: 0;
  max-block-size: none;
  overflow-y: auto;
}

.dsh-resonance-canvas .rc-annotation-node[data-author='user']:not([data-article='true']) {
  border-color: color-mix(in srgb, var(--rc-user-accent) 28%, var(--dsw-alias-border-l2));
}

.dsh-resonance-canvas .rc-annotation-node[data-author='model']:not([data-article='true']) {
  border-color: color-mix(in srgb, var(--rc-model-accent) 32%, var(--dsw-alias-border-l2));
}

.dsh-resonance-canvas .rc-annotation-node[data-front='true'],
.dsh-resonance-canvas .rc-annotation-node[data-focused='true'] {
  z-index: 5;
}

.dsh-resonance-canvas .rc-annotation-node[data-editing='true'] {
  z-index: 6;
}

.dsh-resonance-canvas .rc-annotation-node[data-resizing='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  z-index: 6;
}

.dsh-resonance-canvas .rc-annotation-resize-width {
  position: absolute;
  inset-block-start: 10px;
  inset-block-end: 16px;
  inset-inline-end: -5px;
  width: 10px;
  cursor: ew-resize;
  touch-action: none;
  user-select: none;
  z-index: 2;
}

.dsh-resonance-canvas .rc-annotation-resize-width::after {
  content: '';
  position: absolute;
  inset-block: 8px;
  inset-inline-start: 4px;
  width: 2px;
  border-radius: 2px;
  background: transparent;
  transition: background 0.14s ease;
}

.dsh-resonance-canvas .rc-annotation-resize-height {
  position: absolute;
  inset-inline-start: 10px;
  inset-inline-end: 16px;
  inset-block-end: -5px;
  height: 10px;
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  z-index: 2;
}

.dsh-resonance-canvas .rc-annotation-resize-height::after {
  content: '';
  position: absolute;
  inset-inline: 8px;
  inset-block-start: 4px;
  height: 2px;
  border-radius: 2px;
  background: transparent;
  transition: background 0.14s ease;
}

.dsh-resonance-canvas .rc-annotation-resize {
  position: absolute;
  inset-block-end: 0;
  inset-inline-end: 0;
  width: 20px;
  height: 20px;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-border-l2));
  opacity: 0.42;
  cursor: nwse-resize;
  touch-action: none;
  user-select: none;
  z-index: 3;
  transition: opacity 0.14s ease, color 0.14s ease;
}

.dsh-resonance-canvas .rc-annotation-resize-icon {
  display: block;
  pointer-events: none;
}

.dsh-resonance-canvas .rc-annotation-node:hover .rc-annotation-resize,
.dsh-resonance-canvas .rc-annotation-node[data-focused='true'] .rc-annotation-resize,
.dsh-resonance-canvas .rc-annotation-node[data-selected='true'] .rc-annotation-resize {
  opacity: 0.72;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-annotation-resize:hover {
    color: var(--dsw-alias-state-business-primary);
    opacity: 1;
  }

  .dsh-resonance-canvas .rc-annotation-resize-width:hover::after,
  .dsh-resonance-canvas .rc-annotation-resize-height:hover::after {
    background: var(--dsw-alias-state-business-primary);
  }
}

.dsh-resonance-canvas .rc-annotation-node[data-resizing='true'] .rc-annotation-resize {
  color: var(--dsw-alias-state-business-primary);
  opacity: 1;
}

.dsh-resonance-canvas[data-selecting='true'] .rc-annotation-resize,
.dsh-resonance-canvas[data-selecting='true'] .rc-annotation-resize-width,
.dsh-resonance-canvas[data-selecting='true'] .rc-annotation-resize-height {
  cursor: crosshair;
  pointer-events: none;
}

.dsh-resonance-canvas[data-resizing='annotation'] .rc-viewport,
.dsh-resonance-canvas[data-resizing='annotation'] .rc-annotation-node {
  cursor: nwse-resize;
}

.dsh-resonance-canvas[data-resizing='annotation-width'] .rc-viewport,
.dsh-resonance-canvas[data-resizing='annotation-width'] .rc-annotation-node {
  cursor: ew-resize;
}

.dsh-resonance-canvas[data-resizing='annotation-height'] .rc-viewport,
.dsh-resonance-canvas[data-resizing='annotation-height'] .rc-annotation-node {
  cursor: ns-resize;
}

.dsh-resonance-canvas .rc-annotation-node[data-lineage='dimmed'] {
  opacity: 0.35;
}

.dsh-resonance-canvas .rc-annotation-node[data-lineage='active'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, var(--dsw-alias-border-l1, var(--dsw-alias-border-l2)));
}

.dsh-resonance-canvas .rc-annotation-node[data-source-highlight='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, transparent), 0 6px 20px rgba(0, 0, 0, 0.12);
}

.dsh-resonance-canvas .rc-annotation-node[data-focused='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 26%, transparent), 0 6px 20px rgba(0, 0, 0, 0.14);
}

.dsh-resonance-canvas .rc-annotation-node[data-selected='true'] {
  border-color: var(--dsw-alias-border-selected, var(--dsw-alias-state-business-primary));
  background: var(--dsw-alias-bg-multi-select);
  box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-node-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
  min-inline-size: 0;
}

.dsh-resonance-canvas .rc-node-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 5px;
  min-inline-size: 0;
  min-block-size: 24px;
}

.dsh-resonance-canvas .rc-code-pill {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 11px;
  line-height: 16px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

.dsh-resonance-canvas .rc-code-pill-material {
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-author-badge {
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid transparent;
  font-size: 0.78em;
  line-height: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-author-badge[data-author='user'] {
  background: var(--rc-user-badge-bg);
  border-color: var(--rc-user-badge-border);
  color: var(--rc-user-ink);
}

.dsh-resonance-canvas .rc-author-badge[data-author='model'] {
  background: var(--rc-model-badge-bg);
  border-color: var(--rc-model-badge-border);
  color: var(--rc-model-ink);
}

.dsh-resonance-canvas .rc-kind-label,
.dsh-resonance-canvas .rc-muted {
  color: var(--dsw-alias-label-secondary);
  font-size: 0.8em;
}

.dsh-resonance-canvas .rc-turn-badge {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 0.75em;
  font-weight: 600;
  background: var(--rc-model-soft);
  color: var(--rc-model-ink);
}

.dsh-resonance-canvas .rc-version-stepper,
.dsh-resonance-canvas .rc-version-pill {
  display: inline-flex;
  align-items: center;
  height: 18px;
  border: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  border-radius: 5px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
  color: var(--dsw-alias-label-secondary);
  font-size: 0.73em;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  flex-shrink: 0;
}

.dsh-resonance-canvas .rc-version-pill {
  padding: 0 5px;
}

.dsh-resonance-canvas .rc-version-stepper {
  padding: 0 1px;
  gap: 1px;
}

.dsh-resonance-canvas .rc-version-label {
  padding: 0 3px;
  user-select: none;
}

.dsh-resonance-canvas .rc-version-step-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 1.15em;
  line-height: 1;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-version-step-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsh-resonance-canvas .rc-version-step-btn:focus-visible {
  outline: 1.5px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}

.dsh-resonance-canvas .rc-version-step-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.dsh-resonance-canvas .rc-source-jump-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 18px;
  height: 18px;
  padding: 0 3px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  font: inherit;
  font-size: 0.74em;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.dsh-resonance-canvas .rc-source-jump-btn[data-with-code='true'] {
  padding: 0 5px;
}

.dsh-resonance-canvas .rc-source-jump-icon {
  display: block;
  flex-shrink: 0;
  transition: transform 0.14s ease;
}

.dsh-resonance-canvas .rc-source-jump-btn:hover,
.dsh-resonance-canvas .rc-source-jump-btn:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-source-jump-btn:focus-visible {
  outline: 1.5px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}

.dsh-resonance-canvas .rc-source-jump-btn:hover .rc-source-jump-icon,
.dsh-resonance-canvas .rc-source-jump-btn:focus-visible .rc-source-jump-icon {
  transform: translate(0.75px, -0.75px);
}

@keyframes rc-source-pulse {
  0% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-state-business-primary) 42%, transparent);
  }
  45% {
    box-shadow: 0 0 0 6px color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent);
  }
  100% {
    box-shadow: 0 0 0 0 transparent;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsh-resonance-canvas .rc-source-jump-icon {
    transition: none;
  }

  .dsh-resonance-canvas .rc-source-jump-btn:hover .rc-source-jump-icon,
  .dsh-resonance-canvas .rc-source-jump-btn:focus-visible .rc-source-jump-icon {
    transform: none;
  }

  .dsh-resonance-canvas .rc-reader-frame[data-source-pulse='true'],
  .dsh-resonance-canvas .rc-anchor-chip[data-pulse='true'],
  .dsh-resonance-canvas .rc-text-mark[data-pulse='true'],
  .dsh-resonance-canvas .rc-highlight-rect[data-pulse='true'],
  .dsh-resonance-canvas .rc-inline-item[data-pulsed='true'] {
    animation: none;
  }
}

.dsh-resonance-canvas .rc-node-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  opacity: 0.72;
  transition: opacity 0.14s ease;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-node-actions {
    opacity: 0;
  }
}

.dsh-resonance-canvas .rc-annotation-node:hover .rc-node-actions,
.dsh-resonance-canvas .rc-annotation-node:focus-within .rc-node-actions,
.dsh-resonance-canvas .rc-annotation-node[data-focused='true'] .rc-node-actions,
.dsh-resonance-canvas .rc-annotation-node[data-selected='true'] .rc-node-actions {
  opacity: 1;
}

.dsh-resonance-canvas .rc-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  text-decoration: none;
  transition: background 0.12s ease, color 0.12s ease;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-icon-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }

  .dsh-resonance-canvas .rc-icon-danger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger);
    color: var(--dsw-alias-state-error-primary);
  }
}

.dsh-resonance-canvas .rc-icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.dsh-resonance-canvas .rc-article-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  overflow: hidden;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  border-radius: 7px;
  background: var(--dsw-alias-bg-document-preview);
}

.dsh-resonance-canvas .rc-article-head > svg,
.dsh-resonance-canvas .rc-article-head > button {
  flex-shrink: 0;
}

.dsh-resonance-canvas .rc-article-jump-btn {
  width: 22px;
  height: 22px;
}

.dsh-resonance-canvas .rc-article-name {
  flex: 1 1 auto;
  min-inline-size: 0;
  font-weight: 550;
  font-size: 0.88em;
  line-height: 1.35;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: normal;
  overflow-wrap: anywhere;
}

.dsh-resonance-canvas .rc-node-quote {
  margin: 0;
  min-inline-size: 0;
  overflow-wrap: anywhere;
  padding-inline-start: 8px;
  border-inline-start: 2px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 75%, transparent);
  color: var(--dsw-alias-label-secondary);
  font-size: 0.86em;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.dsh-resonance-canvas .rc-annotation-node[data-author='user'] .rc-node-quote {
  border-inline-start-color: color-mix(in srgb, var(--rc-user-accent) 78%, transparent);
}

.dsh-resonance-canvas .rc-annotation-node[data-author='model'] .rc-node-quote {
  border-inline-start-color: color-mix(in srgb, var(--rc-model-accent) 78%, transparent);
}

.dsh-resonance-canvas .rc-node-body-wrap {
  position: relative;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
}

.dsh-resonance-canvas .rc-inline-contexts {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-inline-size: 0;
}

.dsh-resonance-canvas .rc-inline-lod-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.dsh-resonance-canvas .rc-inline-lod-chip[data-author='user'] {
  background: var(--rc-user-badge-bg);
  color: var(--rc-user-ink);
}

.dsh-resonance-canvas .rc-inline-lod-chip[data-author='model'] {
  background: var(--rc-model-badge-bg);
  color: var(--rc-model-ink);
}

.dsh-resonance-canvas .rc-inline-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2) 70%, transparent);
  border-inline-start: 2.5px solid var(--dsw-alias-border-l2);
  border-radius: 7px;
  background: var(--dsw-alias-bg-document-preview);
  min-inline-size: 0;
  transition: border-color 0.14s ease, box-shadow 0.14s ease, background 0.14s ease;
}

.dsh-resonance-canvas .rc-inline-item[data-author='user'] {
  border-inline-start-color: var(--rc-user-accent);
  background: color-mix(in srgb, var(--rc-user-soft) 36%, var(--dsw-alias-bg-document-preview));
}

.dsh-resonance-canvas .rc-inline-item[data-author='model'] {
  border-inline-start-color: var(--rc-model-accent);
  background: color-mix(in srgb, var(--rc-model-soft) 36%, var(--dsw-alias-bg-document-preview));
}

.dsh-resonance-canvas .rc-inline-item[data-lineage-active='true'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 50%, var(--dsw-alias-border-l2));
}

.dsh-resonance-canvas .rc-inline-item[data-focused='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--dsw-alias-state-business-primary) 26%, transparent);
}

.dsh-resonance-canvas .rc-inline-item[data-selected='true'] {
  border-color: var(--dsw-alias-border-selected, var(--dsw-alias-state-business-primary));
  background: var(--dsw-alias-bg-multi-select);
  box-shadow: 0 0 0 1.5px var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-inline-item[data-pulsed='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  animation: rc-source-pulse 1s ease-out;
}

.dsh-resonance-canvas .rc-inline-item-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-inline-size: 0;
}

.dsh-resonance-canvas .rc-inline-item-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 4px;
  min-inline-size: 0;
}

.dsh-resonance-canvas .rc-inline-fold-btn {
  width: 18px;
  height: 18px;
}

.dsh-resonance-canvas .rc-inline-fold-icon {
  transition: transform 0.14s ease;
}

.dsh-resonance-canvas .rc-inline-item[data-collapsed='true'] .rc-inline-fold-icon {
  transform: rotate(-90deg);
}

.dsh-resonance-canvas .rc-inline-code-pill {
  font-size: 10.5px;
  line-height: 15px;
  padding: 0 5px;
}

.dsh-resonance-canvas .rc-inline-count-btn {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 5px;
  border: 0;
  border-radius: 4px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-inline-count-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-state-business-primary);
  }
}

.dsh-resonance-canvas .rc-inline-actions {
  display: flex;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
  opacity: 0.72;
  transition: opacity 0.14s ease;
}

.dsh-resonance-canvas .rc-inline-actions .rc-icon-btn {
  width: 20px;
  height: 20px;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-inline-actions {
    opacity: 0;
  }
}

.dsh-resonance-canvas .rc-inline-item:hover .rc-inline-actions,
.dsh-resonance-canvas .rc-inline-item:focus-within .rc-inline-actions,
.dsh-resonance-canvas .rc-inline-item[data-focused='true'] .rc-inline-actions,
.dsh-resonance-canvas .rc-inline-item[data-selected='true'] .rc-inline-actions {
  opacity: 1;
}

.dsh-resonance-canvas .rc-inline-collapsed-preview {
  color: var(--dsw-alias-label-secondary);
  font-size: 0.82em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-resonance-canvas .rc-inline-item-quote {
  margin: 0;
  min-inline-size: 0;
  overflow-wrap: anywhere;
  padding-inline-start: 7px;
  border-inline-start: 2px solid color-mix(in srgb, var(--dsw-alias-label-tertiary, var(--dsw-alias-border-l2)) 75%, transparent);
  color: var(--dsw-alias-label-secondary);
  font-size: 0.82em;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.dsh-resonance-canvas .rc-inline-item[data-author='user'] .rc-inline-item-quote {
  border-inline-start-color: color-mix(in srgb, var(--rc-user-accent) 70%, transparent);
}

.dsh-resonance-canvas .rc-inline-item[data-author='model'] .rc-inline-item-quote {
  border-inline-start-color: color-mix(in srgb, var(--rc-model-accent) 70%, transparent);
}

.dsh-resonance-canvas .rc-inline-item-body-wrap {
  position: relative;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
}

.dsh-resonance-canvas .rc-inline-item-body {
  min-inline-size: 0;
  user-select: none;
  overflow-wrap: anywhere;
  font-size: 0.86em;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-inline-item-body pre,
.dsh-resonance-canvas .rc-inline-item-body table {
  max-inline-size: 100%;
  overflow-x: auto;
}

.dsh-resonance-canvas .rc-inline-item[data-soft-folded='true'] .rc-inline-item-body {
  max-block-size: 140px;
  overflow: hidden;
}

.dsh-resonance-canvas .rc-inline-item[data-soft-folded='true'] .rc-inline-item-body-wrap::after {
  content: '';
  position: absolute;
  inset-inline: 0;
  inset-block-end: 22px;
  height: 32px;
  pointer-events: none;
  background: linear-gradient(to bottom, transparent, var(--dsw-alias-bg-document-preview));
}

.dsh-resonance-canvas .rc-inline-item[data-soft-folded='true'][data-selected='true'] .rc-inline-item-body-wrap::after {
  background: linear-gradient(to bottom, transparent, var(--dsw-alias-bg-multi-select));
}

.dsh-resonance-canvas .rc-inline-item:not([data-focused='true']) .rc-inline-item-body *,
.dsh-resonance-canvas .rc-inline-item:not([data-focused='true']) .rc-inline-item-quote,
.dsh-resonance-canvas[data-selecting='true'] .rc-inline-item .rc-inline-item-body,
.dsh-resonance-canvas[data-selecting='true'] .rc-inline-item .rc-inline-item-body *,
.dsh-resonance-canvas[data-selecting='true'] .rc-inline-item .rc-inline-item-quote {
  user-select: none;
}

.dsh-resonance-canvas:not([data-selecting='true']) .rc-inline-item[data-focused='true'] .rc-inline-item-body,
.dsh-resonance-canvas:not([data-selecting='true']) .rc-inline-item[data-focused='true'] .rc-inline-item-quote {
  user-select: text;
}

.dsh-resonance-canvas .rc-node-body {
  min-inline-size: 0;
  user-select: none;
  overflow-wrap: anywhere;
  font-size: 0.92em;
  line-height: 1.55;
  overflow: visible;
}

.dsh-resonance-canvas .rc-node-body-inner {
  display: flow-root;
  min-inline-size: 0;
}

.dsh-resonance-canvas .rc-node-body .katex-display,
.dsh-resonance-canvas .rc-inline-item-body .katex-display {
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
}

.dsh-resonance-canvas .rc-annotation-node[data-soft-folded='true'] .rc-node-body {
  max-block-size: 440px;
  overflow: hidden;
}

.dsh-resonance-canvas .rc-annotation-node[data-soft-folded='true'] .rc-node-body-wrap::after {
  content: '';
  position: absolute;
  inset-inline: 0;
  inset-block-end: 24px;
  height: 44px;
  pointer-events: none;
  background: linear-gradient(to bottom, transparent, var(--dsw-alias-card-fill));
}

.dsh-resonance-canvas .rc-annotation-node[data-soft-folded='true'][data-selected='true'] .rc-node-body-wrap::after {
  background: linear-gradient(to bottom, transparent, var(--dsw-alias-bg-multi-select));
}

.dsh-resonance-canvas .rc-body-fold-btn {
  position: relative;
  z-index: 1;
  margin-block-start: 2px;
  padding: 3px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.35;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.dsh-resonance-canvas .rc-body-fold-icon {
  transition: transform 0.14s ease;
}

.dsh-resonance-canvas .rc-annotation-node[data-body-expanded='true'] .rc-body-fold-icon {
  transform: rotate(180deg);
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-body-fold-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsh-resonance-canvas .rc-node-body-lod {
  color: var(--dsw-alias-label-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.dsh-resonance-canvas .rc-annotation-node:not([data-focused='true']) .rc-node-body *,
.dsh-resonance-canvas .rc-annotation-node:not([data-focused='true']) .rc-node-quote,
.dsh-resonance-canvas[data-selecting='true'] .rc-annotation-node .rc-node-body,
.dsh-resonance-canvas[data-selecting='true'] .rc-annotation-node .rc-node-body *,
.dsh-resonance-canvas[data-selecting='true'] .rc-annotation-node .rc-node-quote {
  user-select: none;
}

.dsh-resonance-canvas:not([data-selecting='true']) .rc-annotation-node[data-focused='true'] .rc-node-body,
.dsh-resonance-canvas:not([data-selecting='true']) .rc-annotation-node[data-focused='true'] .rc-node-quote {
  user-select: text;
}

.dsh-resonance-canvas .rc-node-body > :first-child,
.dsh-resonance-canvas .rc-node-body-inner > :first-child {
  margin-block-start: 0;
}

.dsh-resonance-canvas .rc-node-body > :last-child,
.dsh-resonance-canvas .rc-node-body-inner > :last-child {
  margin-block-end: 0;
}

.dsh-resonance-canvas .rc-node-body pre,
.dsh-resonance-canvas .rc-node-body table {
  max-inline-size: 100%;
  overflow-x: auto;
}

.dsh-resonance-canvas .rc-node-links {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.dsh-resonance-canvas .rc-link-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border: 0;
  border-radius: 6px;
  background: color-mix(in srgb, var(--dsw-alias-link) 10%, transparent);
  color: var(--dsw-alias-link);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background 0.12s ease;
}

.dsh-resonance-canvas .rc-link-chip[data-target-author='user'] {
  background: var(--rc-user-soft);
  color: var(--rc-user-ink);
}

.dsh-resonance-canvas .rc-link-chip[data-target-author='model'] {
  background: var(--rc-model-soft);
  color: var(--rc-model-ink);
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-link-chip:hover {
    background: color-mix(in srgb, var(--dsw-alias-link) 18%, transparent);
  }

  .dsh-resonance-canvas .rc-link-chip[data-target-author='user']:hover {
    background: color-mix(in srgb, var(--rc-user-accent) 26%, transparent);
  }

  .dsh-resonance-canvas .rc-link-chip[data-target-author='model']:hover {
    background: color-mix(in srgb, var(--rc-model-accent) 24%, transparent);
  }
}

.dsh-resonance-canvas .rc-pending-deletion,
.dsh-resonance-canvas .rc-delete-confirm,
.dsh-resonance-canvas .rc-conflict-box {
  gap: 6px;
  padding: 7px 8px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-document-preview);
  font-size: 0.85em;
}

.dsh-resonance-canvas .rc-node-editor,
.dsh-resonance-canvas .rc-inline-composer {
  gap: 8px;
}

.dsh-resonance-canvas .rc-inline-composer {
  position: absolute;
  width: 310px;
  padding: 11px 12px;
  border: 1px solid var(--dsw-alias-state-business-primary);
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-card-fill);
  box-shadow: var(--dsw-elevation-prominent, 0 10px 28px rgba(0, 0, 0, 0.16));
  z-index: 7;
}

.dsh-resonance-canvas .rc-inline-composer-head {
  font-size: 0.9em;
}

.dsh-resonance-canvas .rc-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 7px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  resize: vertical;
}

.dsh-resonance-canvas .rc-textarea:focus {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: -1px;
}

.dsh-resonance-canvas .rc-node-editor .rc-textarea {
  min-block-size: 76px;
  max-block-size: 320px;
  overflow-y: auto;
}

.dsh-resonance-canvas .rc-reply-picker summary {
  font-size: 0.84em;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

.dsh-resonance-canvas .rc-reply-picker ul {
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
  max-block-size: 130px;
  overflow: auto;
  gap: 3px;
}

.dsh-resonance-canvas .rc-reply-picker label {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 0.82em;
  cursor: pointer;
}

.dsh-resonance-canvas .rc-popover-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}

.dsh-resonance-canvas .rc-marquee {
  display: none;
  position: absolute;
  border: 1.5px solid var(--dsw-alias-state-business-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  pointer-events: none;
  z-index: 5;
}

.dsh-resonance-canvas .rc-hud-bar {
  position: absolute;
  inset-block-start: 12px;
  inset-inline: 14px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: start;
  gap: 10px;
  pointer-events: none;
  z-index: 8;
}

.dsh-resonance-canvas .rc-hud-cluster {
  display: flex;
  align-items: center;
  gap: 6px;
  pointer-events: auto;
}

.dsh-resonance-canvas .rc-hud-left {
  justify-self: start;
  min-inline-size: 0;
}

.dsh-resonance-canvas .rc-hud-center {
  justify-self: center;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.dsh-resonance-canvas .rc-hud-right {
  justify-self: end;
}

.dsh-resonance-canvas .rc-hud-island {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-block-size: 34px;
  padding: 3px;
  border-radius: 10px;
  box-sizing: border-box;
  max-inline-size: 100%;
}

.dsh-resonance-canvas .rc-hud-sep {
  width: 1px;
  height: 14px;
  background: var(--dsw-alias-border-l2);
  margin-inline: 2px;
  flex-shrink: 0;
}

.dsh-resonance-canvas .rc-hud-btn,
.dsh-resonance-canvas .rc-toolbar-btn,
.dsh-resonance-canvas .rc-toolbar-paper {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.25;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.dsh-resonance-canvas .rc-toolbar-paper {
  padding-inline: 3px 6px;
}

.dsh-resonance-canvas .rc-hud-icon-btn {
  min-inline-size: 28px;
  padding-inline: 6px;
  justify-content: center;
}

.dsh-resonance-canvas .rc-zoom-btn {
  min-inline-size: 46px;
  padding-inline: 6px;
  justify-content: center;
  font-variant-numeric: tabular-nums;
}

.dsh-resonance-canvas .rc-hud-count,
.dsh-resonance-canvas .rc-panel-count {
  padding: 0 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 600;
  line-height: 17px;
  font-variant-numeric: tabular-nums;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-hud-btn:hover:not(:disabled),
  .dsh-resonance-canvas .rc-toolbar-btn:hover:not(:disabled),
  .dsh-resonance-canvas .rc-toolbar-paper:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsh-resonance-canvas .rc-hud-btn[data-active='true'],
.dsh-resonance-canvas .rc-toolbar-btn[data-active='true'] {
  background: var(--dsw-alias-state-business-tertiary, color-mix(in srgb, var(--dsw-alias-state-business-primary) 15%, transparent));
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-hud-btn[data-active='true'] .rc-hud-count {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent);
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-hud-btn:disabled,
.dsh-resonance-canvas .rc-toolbar-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.dsh-resonance-canvas .rc-reader-toolbar-dock {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  max-inline-size: 100%;
  pointer-events: auto;
}

.dsh-resonance-canvas .rc-reader-toolbar {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-inline-size: 100%;
}

.dsh-resonance-canvas .rc-toolbar-paper-name {
  max-inline-size: 140px;
}

.dsh-resonance-canvas .rc-toolbar-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
}

.dsh-resonance-canvas .rc-toolbar-segmented button {
  padding: 3px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.dsh-resonance-canvas .rc-toolbar-segmented button[data-active='true'] {
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1);
}

.dsh-resonance-canvas .rc-toolbar-popover {
  position: absolute;
  inset-block-start: calc(100% + 6px);
  inset-inline-start: 50%;
  transform: translateX(-50%);
  width: min(380px, calc(100vw - 40px));
  gap: 6px;
  padding: 8px;
  border-radius: 10px;
  box-shadow: var(--dsw-elevation-prominent, 0 10px 28px rgba(0, 0, 0, 0.2));
  z-index: 9;
}

.dsh-resonance-canvas .rc-viewport-dock {
  position: absolute;
  inset-block-end: 18px;
  inset-inline-end: 16px;
  z-index: 8;
  pointer-events: auto;
}

.dsh-resonance-canvas .rc-banner-stack {
  position: absolute;
  inset-block-start: 56px;
  inset-inline: 50% auto;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-inline-size: min(560px, calc(100% - 28px));
  z-index: 9;
  pointer-events: none;
}

.dsh-resonance-canvas .rc-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  border-radius: 10px;
  pointer-events: auto;
}

.dsh-resonance-canvas .rc-banner-top {
  border-color: var(--dsw-alias-border-l2);
}

.dsh-resonance-canvas .rc-banner-error {
  border-color: var(--dsw-alias-state-error-primary);
}

.dsh-resonance-canvas .rc-empty-state {
  position: absolute;
  inset-block-start: calc(50% - var(--dsh-composer-height, 0px) / 2);
  inset-inline-start: 50%;
  transform: translate(-50%, -50%);
  text-align: center;
  max-inline-size: 380px;
  pointer-events: none;
}

.dsh-resonance-canvas .rc-empty-state h2 {
  margin: 0 0 6px;
  font-size: 1.15em;
}

.dsh-resonance-canvas .rc-empty-state p {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-bottom-dock {
  position: absolute;
  inset-block-end: calc(var(--dsh-composer-height, 0px) + 10px);
  inset-inline: 14px;
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  justify-content: center;
  align-items: flex-end;
  gap: 8px;
  pointer-events: none;
  z-index: 9;
}

.dsh-resonance-canvas .rc-selection-dock,
.dsh-resonance-canvas .rc-activity-drawer {
  pointer-events: auto;
  max-inline-size: min(760px, 100%);
}

.dsh-resonance-canvas .rc-selection-dock {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.dsh-resonance-canvas .rc-selection-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  min-block-size: 36px;
  box-sizing: border-box;
  border-radius: 999px;
  gap: 8px;
  padding: 4px 6px 4px 12px;
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.16));
}

.dsh-resonance-canvas .rc-selection-bar.rc-selection-hint {
  min-block-size: 30px;
  padding: 3px 6px 3px 11px;
  gap: 7px;
  font-size: 12.5px;
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, var(--dsw-alias-card-fill));
  color: var(--dsw-alias-label-primary);
}

.dsh-resonance-canvas .rc-selection-hint > svg {
  flex-shrink: 0;
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-selection-summary {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 12.5px;
}

.dsh-resonance-canvas .rc-selection-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.dsh-resonance-canvas .rc-selection-reply-popover {
  width: min(460px, 92vw);
  padding: 10px 12px;
  border-radius: 12px;
  box-shadow: var(--dsw-elevation-prominent, 0 10px 28px rgba(0, 0, 0, 0.2));
  gap: 8px;
}

.dsh-resonance-canvas .rc-selection-reply-head {
  display: flex;
  justify-content: space-between;
  font-size: 0.88em;
  font-weight: 600;
}

.dsh-resonance-canvas .rc-activity-drawer {
  width: auto;
  max-inline-size: min(440px, calc(100vw - 32px));
  overflow: hidden;
  border-radius: 12px;
}

.dsh-resonance-canvas .rc-activity-drawer[data-compact='true'] {
  border-radius: 999px;
}

.dsh-resonance-canvas .rc-activity-drawer[data-expanded='true'] {
  width: min(440px, calc(100vw - 32px));
  box-shadow: var(--dsw-elevation-prominent, 0 10px 28px rgba(0, 0, 0, 0.2));
}

.dsh-resonance-canvas .rc-activity-bar {
  min-block-size: 34px;
  box-sizing: border-box;
  gap: 8px;
  padding: 4px 6px 4px 12px;
}

.dsh-resonance-canvas .rc-activity-status {
  display: flex;
  align-items: center;
  gap: 8px;
  min-inline-size: 0;
  font-size: 12.5px;
}

.dsh-resonance-canvas .rc-activity-summary {
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-activity-controls {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.dsh-resonance-canvas .rc-activity-body {
  max-block-size: 260px;
  overflow: auto;
  padding: 8px 12px 12px;
  border-block-start: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  gap: 10px;
}

.dsh-resonance-canvas .rc-activity-section h4 {
  margin: 0 0 4px;
  font-size: 0.78em;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-activity-reasoning {
  max-block-size: 160px;
  overflow-y: auto;
  font-size: 12.5px;
  line-height: 1.55;
}

.dsh-resonance-canvas .rc-activity-steps {
  margin: 0;
  padding: 0;
  list-style: none;
  gap: 2px;
  font-size: 12.5px;
}

.dsh-resonance-canvas .rc-activity-steps li {
  display: flex;
  align-items: center;
  gap: 6px;
}

.dsh-resonance-canvas .rc-step-jump {
  width: 100%;
  text-align: start;
  padding: 3px 7px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
  text-decoration: none;
  transition: background 0.12s ease, color 0.12s ease;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-step-jump:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-state-business-primary);
  }
}

.dsh-resonance-canvas .rc-error-text {
  margin: 0;
  color: var(--dsw-alias-state-error-primary);
  font-size: 0.86em;
}

.dsh-resonance-canvas .rc-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.86em;
  cursor: pointer;
}

.dsh-resonance-canvas .rc-btn-danger {
  color: var(--dsw-alias-state-error-primary);
}

.dsh-resonance-canvas .rc-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.dsh-resonance-canvas .rc-index-panel {
  position: absolute;
  inset-block-start: 56px;
  inset-inline-start: 14px;
  width: min(340px, calc(100% - 28px));
  max-block-size: min(460px, calc(100% - var(--dsh-composer-height, 0px) - 120px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.2));
  z-index: 8;
}

.dsh-resonance-canvas .rc-index-head {
  font-size: 13px;
}

.dsh-resonance-canvas .rc-panel-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.dsh-resonance-canvas .rc-index-search {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 9px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 7px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 0.88em;
}

.dsh-resonance-canvas .rc-index-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.dsh-resonance-canvas .rc-index-chip {
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 0.78em;
  cursor: pointer;
}

.dsh-resonance-canvas .rc-index-chip[data-active='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-index-batch {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 0.82em;
}

.dsh-resonance-canvas .rc-index-batch-btn {
  padding: 2px 6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-link);
  font: inherit;
  cursor: pointer;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-index-batch-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsh-resonance-canvas .rc-index-list {
  margin: 0;
  padding: 0;
  list-style: none;
  flex: 1 1 auto;
  min-block-size: 0;
  overflow-y: auto;
  gap: 2px;
}

.dsh-resonance-canvas .rc-index-row {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  transition: background 0.12s ease;
}

@media (hover: hover) {
  .dsh-resonance-canvas .rc-index-row:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsh-resonance-canvas .rc-index-row[data-focused='true'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent);
}

.dsh-resonance-canvas .rc-index-row[data-selected='true'] {
  background: var(--dsw-alias-bg-multi-select);
}

.dsh-resonance-canvas .rc-index-row input[type='checkbox'] {
  margin-block-start: 3px;
  cursor: pointer;
}

.dsh-resonance-canvas .rc-index-jump {
  flex: 1 1 auto;
  min-inline-size: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  gap: 3px;
  cursor: pointer;
}

.dsh-resonance-canvas .rc-index-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.dsh-resonance-canvas .rc-index-preview {
  font-size: 0.85em;
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-inline-badge {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 0.74em;
  font-weight: 600;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-canvas .rc-index-popout-btn {
  flex-shrink: 0;
  opacity: 0.55;
}

.dsh-resonance-canvas .rc-index-row:hover .rc-index-popout-btn,
.dsh-resonance-canvas .rc-index-row:focus-within .rc-index-popout-btn {
  opacity: 1;
}

.dsh-resonance-canvas .rc-index-empty {
  margin: 8px 0;
  text-align: center;
}

.dsh-resonance-canvas .rc-backup-panel {
  width: min(390px, calc(100% - 28px));
}

.dsh-resonance-canvas .rc-backup-footer {
  gap: 8px;
  padding-block-start: 8px;
  border-block-start: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
}

.dsh-resonance-canvas .rc-backup-hint {
  margin: 0;
  font-size: 0.8em;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-backup-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsh-resonance-canvas .rc-backup-row {
  align-items: center;
}

.dsh-resonance-canvas .rc-backup-row .rc-index-meta {
  flex-wrap: nowrap;
  min-inline-size: 0;
}

.dsh-resonance-canvas .rc-backup-row .rc-index-meta > svg {
  flex-shrink: 0;
}

.dsh-resonance-canvas .rc-backup-name {
  min-inline-size: 0;
  font-weight: 500;
  font-size: 0.88em;
}

.dsh-resonance-canvas .rc-backup-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 0.78em;
  color: var(--dsw-alias-label-secondary);
}

.dsh-resonance-canvas .rc-backup-row-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.dsh-resonance-canvas .rc-composer-hint {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  min-block-size: 26px;
  box-sizing: border-box;
  gap: 6px;
  padding: 2px 6px 2px 10px;
  border-radius: 999px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  font-size: 12px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}

@container (max-width: 980px) {
  .dsh-resonance-canvas .rc-toolbar-label,
  .dsh-resonance-canvas .rc-hud-right .rc-hud-label {
    display: none;
  }
}

@container (max-width: 959px) {
  .dsh-resonance-canvas .rc-viewport-dock {
    inset-block-end: calc(var(--dsh-composer-height, 0px) + 12px);
    inset-inline-end: 14px;
  }

  .dsh-resonance-canvas .rc-bottom-dock {
    inset-block-end: calc(var(--dsh-composer-height, 0px) + 54px);
  }
}

@container (max-width: 680px) {
  .dsh-resonance-canvas .rc-hud-bar {
    grid-template-columns: minmax(0, 1fr) auto;
    row-gap: 8px;
  }

  .dsh-resonance-canvas .rc-hud-center {
    grid-column: 1 / -1;
    grid-row: 2;
    justify-self: center;
  }

  .dsh-resonance-canvas .rc-banner-stack,
  .dsh-resonance-canvas .rc-index-panel {
    inset-block-start: 96px;
  }
}
`

export const STYLE_ATTR = 'data-dsh-resonance-styles'

/** Inject resonance canvas styles once per document head instead of remounting a large inline <style>. */
export function ensureCanvasStyles(doc?: Document | null): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null)
  if (!targetDoc?.head) return
  const existing = targetDoc.querySelector(`style[${STYLE_ATTR}]`)
  if (existing) {
    if (existing.textContent !== canvasStyles) existing.textContent = canvasStyles
    return
  }
  const el = targetDoc.createElement('style')
  el.setAttribute(STYLE_ATTR, '1')
  el.textContent = canvasStyles
  targetDoc.head.appendChild(el)
}

/** Remove the injected resonance canvas stylesheet from the document if present. */
export function removeCanvasStyles(doc?: Document | null): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null)
  targetDoc?.querySelector(`style[${STYLE_ATTR}]`)?.remove()
}
