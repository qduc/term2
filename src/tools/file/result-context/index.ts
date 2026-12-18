// Context an edit tool's result carries so the model needs no follow-up call:
// what the file now reads around the change, and a syntax error it introduced.
export { createEditFeedbackCollector, introducedSyntaxError } from './edit-feedback.js';
