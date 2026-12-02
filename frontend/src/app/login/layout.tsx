import type { Metadata } from "next";

// Title carrier for the segment: the page is a client component, so its title
// has to come from a server file. Renders children untouched.
export const metadata: Metadata = { title: "Sign in" };

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
