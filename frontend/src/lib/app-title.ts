/**
 * The app name and the document title template, declared once. Next applies
 * `title.template` per route segment: a segment inherits the template of the
 * nearest ancestor that declares one, and a plain-string title consumes it
 * without passing it on. Every layout that has a titled segment below it
 * therefore re-declares TITLE_TEMPLATE, and the hook that writes an
 * asynchronously discovered title applies the same string, so the suffix is
 * spelled out nowhere else.
 */
export const APP_NAME = "project-pilot";

export const TITLE_TEMPLATE = `%s | ${APP_NAME}`;
