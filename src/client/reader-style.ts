export const readerStyles = `
.resonance-reader {
  min-width: 0;
  color: var(--dsw-alias-label-primary);
}

.resonance-reader__toolbar,
.resonance-reader__pagination {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.resonance-reader__toolbar {
  padding: 6px;
  background: var(--dsw-alias-bg-document-preview);
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  user-select: none;
}

.resonance-reader__pagination {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}

.resonance-reader__control {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}

.resonance-reader__control:hover:not(:disabled) {
  background: var(--dsw-alias-state-business-tertiary);
}

.resonance-reader__control:disabled {
  color: var(--dsw-alias-label-secondary);
  cursor: default;
  opacity: 0.55;
}

.resonance-reader :is(.resonance-reader__control, .resonance-reader__view, .resonance-reader__capture):focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}

.resonance-reader__view {
  max-block-size: min(66vh, 960px);
  max-block-size: min(66dvh, 960px);
  overflow: auto;
}

.resonance-reader__status {
  margin: 8px;
  color: var(--dsw-alias-label-secondary);
}

.resonance-reader__text {
  margin: 0;
  padding: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
  font: inherit;
}

.resonance-reader__text mark {
  background: var(--dsw-alias-bg-document-selection);
  color: inherit;
  scroll-margin-block: 8px;
}

.resonance-reader__pdf-well {
  min-width: 0;
  scrollbar-gutter: stable;
  background: var(--dsw-alias-bg-document-preview);
}

.resonance-reader__surface {
  position: relative;
  isolation: isolate;
  overflow: clip;
  margin-inline: auto;
  direction: ltr;
}

.resonance-reader__bitmap {
  display: block;
  width: 100%;
  height: 100%;
}

.resonance-reader__image-surface {
  width: fit-content;
  max-width: 100%;
}

.resonance-reader__image {
  display: block;
  max-width: 100%;
  height: auto;
  user-select: none;
}

/* Copyright 2014 Mozilla Foundation. Licensed under the Apache License, Version 2.0.
 * Adapted from Mozilla PDF.js 6.3.289, web/text_layer_builder.css (.textLayer)
 * and web/pdf_viewer.css ([data-main-rotation]). TextLayer supplies the geometry variables. */
.resonance-reader__pdf-text {
  position: absolute;
  inset: 0 auto auto 0;
  overflow: hidden;
  transform-origin: 0 0;
  text-align: initial;
  line-height: 1;
  letter-spacing: normal;
  word-spacing: normal;
  text-size-adjust: none;
  -webkit-text-size-adjust: none;
  forced-color-adjust: none;
  user-select: text;
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
}

.resonance-reader__pdf-text :is(span, br) {
  color: transparent;
  position: absolute;
  white-space: pre;
  cursor: text;
  transform-origin: 0 0;
  user-select: text;
}

.resonance-reader__pdf-text > :is(span, br) {
  font-size: calc(var(--text-scale-factor) * var(--font-height, 0px));
  transform: rotate(var(--rotate, 0deg)) scaleX(var(--scale-x, 1)) scale(calc(1 / var(--min-font-size)));
}

.resonance-reader__pdf-text ::selection {
  color: transparent;
  background: var(--dsw-alias-bg-document-selection);
}

.resonance-reader__pdf-text br::selection {
  background: transparent;
}

.resonance-reader__pdf-text[data-main-rotation='90'] { transform: rotate(90deg) translateY(-100%); }
.resonance-reader__pdf-text[data-main-rotation='180'] { transform: rotate(180deg) translate(-100%, -100%); }
.resonance-reader__pdf-text[data-main-rotation='270'] { transform: rotate(270deg) translateX(-100%); }

.resonance-reader__highlights,
.resonance-reader__capture {
  position: absolute;
  inset: 0;
}

.resonance-reader__highlights {
  pointer-events: none;
}

.resonance-reader__rect {
  position: absolute;
  box-sizing: border-box;
  background: var(--dsw-alias-bg-document-selection);
  scroll-margin-block: 8px;
}

.resonance-reader__rect[data-region] {
  border: 1px solid var(--dsw-alias-state-business-primary);
}

.resonance-reader__rect[data-focused],
.resonance-reader__text mark[data-focused] {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: -1px;
}

.resonance-reader__capture {
  cursor: crosshair;
  user-select: none;
  touch-action: none;
}

.resonance-reader .resonance-reader__capture:focus-visible {
  outline-offset: -2px;
}

.resonance-reader__capture > span {
  pointer-events: none;
}

.resonance-reader__cursor {
  position: absolute;
  width: 9px;
  height: 9px;
  box-sizing: border-box;
  transform: translate(-50%, -50%);
  border: 2px solid var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-document-selection);
}
`
