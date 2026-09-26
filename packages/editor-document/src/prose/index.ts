import "./prose.css";

/**
 * The prose field, on its own entry point (ADR 0021).
 *
 * Separate from the package index because its callers are not editors: the calendar and the
 * literature plugin want one document mounted in a form, and importing it through `.` would pull
 * CodeMirror and every markdown grammar into a bundle that never opens one. What this needs is the
 * *shell's* embed, which is a method on the context.
 */
export { default as ProseField } from "./ProseField.vue";
