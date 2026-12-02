import type { Metadata } from "next";

// Title carrier for the segment: the page is a client component, so its title
// has to come from a server file. Renders children untouched.
//
// "Project" is the placeholder the tab shows while the project request is in
// flight; once the project loads, the page's useDocumentTitle hook replaces it
// with the project's name. The next client-side navigation re-applies the
// segment metadata, so the override never leaks to another route.
export const metadata: Metadata = { title: "Project" };

export default function ProjectTasksLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
