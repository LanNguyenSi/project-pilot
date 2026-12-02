import type { Metadata } from "next";
import { TITLE_TEMPLATE } from "@/lib/app-title";

// Title carrier for the segment: the page is a client component, so its title
// has to come from a server file. Renders children untouched.
//
// "Project" is the placeholder the tab shows while the project request is in
// flight; once the project loads, the page's useDocumentTitle hook replaces it
// with the project's name. The next client-side navigation re-applies the
// segment metadata, so the override never leaks to another route.
//
// The template is re-declared, not just inherited: Next applies a template
// per segment and a plain-string title stops it from reaching the segments
// below, and this segment has a titled segment under it (`create`).
export const metadata: Metadata = {
  title: { default: "Project", template: TITLE_TEMPLATE },
};

export default function ProjectTasksLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
