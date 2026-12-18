// Context a file tool's result carries so the model needs no follow-up call:
// what an edit now reads, a syntax error it introduced, and the definitions a
// read's lines use from local imports.
export { createEditFeedbackCollector, introducedSyntaxError } from './edit-feedback.js';
export { localImportDefinitions } from './import-definitions.js';
