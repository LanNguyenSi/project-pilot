"use client";

import { useEffect } from "react";
import { TITLE_TEMPLATE } from "./app-title";

/**
 * Writes an asynchronously discovered name into the document title, formatted
 * with TITLE_TEMPLATE, the same template the metadata titles of the app run
 * through. It does not touch the metadata itself and only ever writes the
 * finished title.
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
    document.title = TITLE_TEMPLATE.replace(/%s/g, () => name);
  }, [name]);
}
