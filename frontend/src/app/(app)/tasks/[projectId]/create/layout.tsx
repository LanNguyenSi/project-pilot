import type { Metadata } from "next";

// Title carrier for the segment: the page is a client component, so its title
// has to come from a server file. Renders children untouched.
//
// `absolute` because a templated title does not propagate past the segment
// that carries it, and /tasks/[projectId] (the parent segment) already
// publishes a title: a plain string here would reach the tab as "New task",
// suffix-free.
export const metadata: Metadata = { title: { absolute: "New task | project-pilot" } };

export default function CreateTaskLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
