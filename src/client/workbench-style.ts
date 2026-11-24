export const workbenchStyle = `
.dsh-resonance-workbench {
  --resonance-gutter: clamp(14px, 3vi, 32px);
  --resonance-clearance: var(--dsh-frame-top-clearance, 0px);
  --resonance-stroke: var(--dsw-alias-border-l2);
  --resonance-muted: var(--dsw-alias-label-secondary);
  --resonance-surface: var(--dsw-alias-bg-base);
  block-size: 100%;
  min-block-size: 0;
  min-inline-size: 0;
  overflow: auto;
  scroll-padding-block-start: calc(var(--resonance-clearance) + 84px);
  container: resonance / inline-size;
  isolation: isolate;
  background: var(--resonance-surface);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 1.5;
}

html[data-windows-titlebar] .dsh-resonance-workbench,
.dsh-resonance-workbench[data-conversation-composer-overlay] {
  --resonance-clearance: 0px;
}

.dsh-resonance-workbench[data-conversation-composer-overlay] {
  --resonance-composer-clearance: var(--dsh-composer-height, 152px);
  scroll-padding-block-end: var(--resonance-composer-clearance);
}

.dsh-resonance-workbench .resonance-inner {
  box-sizing: border-box;
  max-inline-size: 1440px;
  margin-inline: auto;
  padding-inline: var(--resonance-gutter);
}

.dsh-resonance-workbench .resonance-toolbar {
  position: sticky;
  inset-block-start: 0;
  z-index: 2;
  padding-block: calc(var(--resonance-clearance) + 10px) 10px;
  background: var(--resonance-surface);
  border-block-end: var(--dsh-hairline-width, 1px) solid var(--resonance-stroke);
}

.dsh-resonance-workbench .resonance-toolbar-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}

.dsh-resonance-workbench .resonance-toolbar-row h1 {
  flex: 1 1 10em;
  min-inline-size: 0;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 1.25em;
  font-weight: 650;
}

.dsh-resonance-workbench .resonance-run {
  min-inline-size: 0;
  max-inline-size: min(100%, 32ch);
  margin-inline-start: auto;
  font-size: .89em;
}

.dsh-resonance-workbench .resonance-run-status {
  margin-block-start: 3px;
  color: var(--resonance-muted);
  overflow-wrap: anywhere;
}

.dsh-resonance-workbench .resonance-run-status:empty,
.dsh-resonance-workbench .resonance-save-status:empty {
  display: none;
}

.dsh-resonance-workbench .resonance-run-status[data-status='running'] {
  color: var(--dsw-alias-link);
}

.dsh-resonance-workbench .resonance-run-status[data-status='failed'],
.dsh-resonance-workbench .resonance-error {
  color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere;
}

.dsh-resonance-workbench .resonance-run-status span + span,
.dsh-resonance-workbench .resonance-error span {
  display: block;
  max-block-size: 4.5em;
  overflow: auto;
  color: var(--resonance-muted);
}

.dsh-resonance-workbench .resonance-connection {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding-block: 16px 0;
}

.dsh-resonance-workbench .resonance-columns {
  display: grid;
  align-items: start;
  gap: 24px;
  padding-block: 20px calc(32px + var(--resonance-composer-clearance, 0px));
}

.dsh-resonance-workbench :is(.resonance-materials, .resonance-annotations) {
  display: grid;
  gap: 12px;
  min-inline-size: 0;
}

.dsh-resonance-workbench .resonance-annotations {
  border-block-start: var(--dsh-hairline-width, 1px) solid var(--resonance-stroke);
  padding-block-start: 16px;
}

.dsh-resonance-workbench .resonance-section-links {
  display: flex;
  flex: 1 0 100%;
  gap: 6px 16px;
}

@container resonance (min-width: 770px) {
  .dsh-resonance-workbench .resonance-section-links {
    display: none;
  }

  .dsh-resonance-workbench .resonance-columns {
    grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr);
  }

  .dsh-resonance-workbench .resonance-annotations {
    border-block-start: 0;
    border-inline-start: var(--dsh-hairline-width, 1px) solid var(--resonance-stroke);
    padding-block-start: 0;
    padding-inline-start: clamp(12px, 2.2cqi, 24px);
  }
}

.dsh-resonance-workbench .resonance-section-heading,
.dsh-resonance-workbench .resonance-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}

.dsh-resonance-workbench .resonance-section-heading,
.dsh-resonance-workbench .resonance-spread {
  justify-content: space-between;
}

.dsh-resonance-workbench :is(.resonance-section-heading, .resonance-form, .resonance-annotation) :is(h2, h3) {
  margin: 0;
  color: inherit;
  overflow-wrap: anywhere;
  font-size: 1em;
  font-weight: 650;
}

.dsh-resonance-workbench .resonance-section-heading h2 {
  font-size: 1.1em;
}

.dsh-resonance-workbench :is(.resonance-muted, .resonance-pending, .resonance-error, .resonance-note, .resonance-conflict p, .resonance-delete-confirm p) {
  margin: 0;
}

.dsh-resonance-workbench :is(.resonance-muted, .resonance-pending) {
  color: var(--resonance-muted);
}

.dsh-resonance-workbench :is(.resonance-button, .resonance-link, .resonance-textarea) {
  box-sizing: border-box;
  max-inline-size: 100%;
  color: inherit;
  font: inherit;
}

.dsh-resonance-workbench .resonance-button {
  min-block-size: 32px;
  padding: 4px 10px;
  border: var(--dsh-hairline-width, 1px) solid var(--resonance-stroke);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  cursor: pointer;
  font-size: .93em;
  font-weight: 500;
  text-align: center;
  overflow-wrap: anywhere;
}

.dsh-resonance-workbench .resonance-button:hover:enabled {
  background: var(--dsw-alias-interactive-bg-hover);
}

.dsh-resonance-workbench .resonance-button[data-primary='true'] {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}

.dsh-resonance-workbench .resonance-button[data-primary='true']:hover:enabled {
  background: var(--dsw-alias-button-primary-hover);
}

.dsh-resonance-workbench .resonance-button:disabled {
  opacity: .5;
  cursor: default;
}

.dsh-resonance-workbench .resonance-icon-button {
  display: inline-grid;
  place-items: center;
  flex: 0 0 auto;
  inline-size: 32px;
  padding: 0;
  border-color: transparent;
  font-size: 1.25em;
  line-height: 1;
}

.dsh-resonance-workbench .resonance-link {
  padding: 1px 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-link);
  text-align: start;
  overflow-wrap: anywhere;
  text-decoration: underline;
  text-decoration-thickness: from-font;
  text-underline-offset: 2px;
  cursor: pointer;
}

.dsh-resonance-workbench :is(.resonance-button, .resonance-link, .resonance-textarea, .resonance-reading h3, .resonance-annotation, .resonance-relations summary):focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsh-resonance-workbench .resonance-form {
  display: grid;
  gap: 10px;
  padding: 12px;
  border: var(--dsh-hairline-width, 1px) solid var(--resonance-stroke);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-card-fill);
}

.dsh-resonance-workbench .resonance-form[hidden] {
  display: none;
}

.dsh-resonance-workbench .resonance-form > label {
  display: grid;
  gap: 5px;
  min-inline-size: 0;
  color: var(--resonance-muted);
}

.dsh-resonance-workbench .resonance-textarea {
  display: block;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 4em;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--resonance-surface);
  color: var(--dsw-alias-label-primary);
  resize: vertical;
}

@media (pointer: coarse) {
  .dsh-resonance-workbench .resonance-textarea {
    font-size: max(16px, 1em);
  }
}

.dsh-resonance-workbench :is(.resonance-library, .resonance-file-draft, .resonance-annotation-list, .resonance-reply-links ul, .resonance-relations ul) {
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsh-resonance-workbench .resonance-library {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-block-size: 10em;
  overflow: auto;
  padding: 3px;
  margin: -3px;
}

.dsh-resonance-workbench .resonance-library li {
  min-inline-size: 0;
  max-inline-size: 100%;
}

.dsh-resonance-workbench .resonance-material-item {
  max-inline-size: min(100%, 36ch);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-resonance-workbench .resonance-material-item[aria-pressed='true'] {
  border-color: var(--dsw-alias-border-selected);
  background: var(--dsw-alias-interactive-bg-active);
}

.dsh-resonance-workbench .resonance-file-draft {
  display: grid;
  gap: 3px;
}

.dsh-resonance-workbench .resonance-file-draft li {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  padding-inline-start: 6px;
  border-radius: var(--dsw-radius-sm);
  background: var(--resonance-surface);
  overflow-wrap: anywhere;
}

.dsh-resonance-workbench .resonance-reading {
  display: grid;
  gap: 10px;
  min-inline-size: 0;
  padding: 12px;
  border: var(--dsh-hairline-width, 1px) solid var(--resonance-stroke);
  border-radius: var(--dsw-radius-md);
  background: var(--resonance-surface);
}

.dsh-resonance-workbench .resonance-annotation-list {
  display: grid;
  gap: 8px;
}

.dsh-resonance-workbench .resonance-annotation {
  display: grid;
  justify-items: start;
  gap: 8px;
  min-inline-size: 0;
  padding: 12px;
  border: var(--dsh-hairline-width, 1px) solid var(--resonance-stroke);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-card-fill);
}

.dsh-resonance-workbench .resonance-annotation[data-selected='true'] {
  border-color: var(--dsw-alias-border-selected);
  background: var(--dsw-alias-bg-multi-select);
}

.dsh-resonance-workbench .resonance-annotation-meta {
  color: var(--resonance-muted);
  font-size: .9em;
}

.dsh-resonance-workbench :is(.resonance-annotation-meta, .resonance-relations) label {
  display: flex;
  align-items: baseline;
  gap: 6px;
  overflow-wrap: anywhere;
  cursor: pointer;
}

.dsh-resonance-workbench :is(.resonance-annotation-meta, .resonance-relations) input {
  flex-shrink: 0;
  margin: 0;
  accent-color: var(--dsw-alias-state-business-primary);
}

.dsh-resonance-workbench .resonance-annotation-meta strong {
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}

.dsh-resonance-workbench .resonance-note {
  inline-size: 100%;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.dsh-resonance-workbench .resonance-quote {
  display: -webkit-box;
  margin: 0;
  padding-inline-start: 8px;
  border-inline-start: 2px solid var(--dsw-alias-border-selected);
  color: var(--resonance-muted);
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}

.dsh-resonance-workbench :is(.resonance-reply-links, .resonance-relations, .resonance-source-link, .resonance-annotation-actions, .resonance-pending, .resonance-delete-confirm) {
  min-inline-size: 0;
  max-inline-size: 100%;
  font-size: .9em;
}

.dsh-resonance-workbench :is(.resonance-relations, .resonance-reply-links) ul {
  display: grid;
  gap: 4px;
  max-block-size: 12em;
  overflow: auto;
  padding: 3px;
  margin-inline: -3px;
}

.dsh-resonance-workbench .resonance-relations summary {
  color: var(--resonance-muted);
  cursor: pointer;
}

.dsh-resonance-workbench :is(.resonance-pending, .resonance-reply-links) {
  color: var(--resonance-muted);
}

.dsh-resonance-workbench .resonance-danger {
  color: var(--dsw-alias-state-error-primary);
}

.dsh-resonance-workbench .resonance-danger:hover:enabled {
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.dsh-resonance-workbench :is(.resonance-delete-confirm, .resonance-conflict) {
  display: grid;
  justify-items: start;
  gap: 6px;
}
`
