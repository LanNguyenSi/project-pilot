import type { Metadata } from "next";

// Title carrier for the segment: the page is a client component, so its title
// has to come from a server file. Renders children untouched.
//
// A plain string is enough: /tasks/[projectId] (the parent segment)
// re-declares the title template, so it still reaches this segment and the
// tab shows "New task | project-pilot".
export const metadata: Metadata = { title: "New task" };

export default function CreateTaskLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
