import type { Metadata } from "next";

// Title carrier for the segment: the page is a client component, so its title
// has to come from a server file. Renders children untouched.
//
// A plain string is enough: /forge (the parent segment) re-declares the title
// template, so it still reaches this segment and the tab shows
// "New project | project-pilot".
export const metadata: Metadata = { title: "New project" };

export default function ForgeCreateLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
