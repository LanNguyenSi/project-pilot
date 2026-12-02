import type { Metadata } from "next";
import { TITLE_TEMPLATE } from "@/lib/app-title";

// Title carrier for the segment: the page is a client component, so its title
// has to come from a server file. Renders children untouched.
//
// The template is re-declared, not just inherited: Next applies a template
// per segment and a plain-string title stops it from reaching the segments
// below, and this segment has a titled segment under it (`create`).
// Re-declaring it keeps the suffix on /forge/create.
export const metadata: Metadata = {
  title: { default: "Forge", template: TITLE_TEMPLATE },
};

export default function ForgeLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
