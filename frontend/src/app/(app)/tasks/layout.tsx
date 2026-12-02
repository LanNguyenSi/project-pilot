import type { Metadata } from "next";
import { TITLE_TEMPLATE } from "@/lib/app-title";

// Title carrier for the segment: the page is a client component, so its title
// has to come from a server file. Renders children untouched.
//
// The template is re-declared, not just inherited: Next applies a template
// per segment and a plain-string title stops it from reaching the segments
// below, and this segment has titled segments under it (`[projectId]` and its
// `create` child). Re-declaring it keeps the suffix on every route below.
export const metadata: Metadata = {
  title: { default: "Tasks", template: TITLE_TEMPLATE },
};

export default function TasksLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
