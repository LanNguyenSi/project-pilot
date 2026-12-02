"use client";

import { useEffect } from "react";

/**
 * Writes an asynchronously discovered title into the document title, formatted
 * with the root layout's metadata title template (`"%s | project-pilot"`).
 *
 * Segment metadata is static, so a route whose title only becomes known after
 * a request (a project page, where the name arrives with the project payload)
 * has to write `document.title` itself. An empty name is deliberately a no-op:
 * the segment's own metadata title stays in place as the placeholder while the
 * data is loading. The next client-side navigation re-applies segment
 * metadata, so an override here never leaks to another route.
 */
export function useDocumentTitle(name: string | null | undefined): void {
  useEffect(() => {
    if (!name) return;
    document.title = `${name} | project-pilot`;
  }, [name]);
}
