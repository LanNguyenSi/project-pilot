import type { Metadata } from "next";
import Link from "next/link";
import { Card } from "@/components/ui";

// Server component: the title rides along here instead of a sibling layout.
export const metadata: Metadata = { title: "Reset password" };

function BrandMark() {
  return (
    <div className="flex flex-col items-center gap-2.5 mb-8">
      <div className="h-12 w-12 rounded-2xl bg-brand-500 flex items-center justify-center shadow-elevated">
        <span className="text-white text-xl font-bold font-display leading-none">P</span>
      </div>
      <span className="text-lg font-semibold font-display text-content-primary tracking-tight">
        project-pilot
      </span>
    </div>
  );
}

export default function ForgotPasswordPage() {
  return (
    <main className="flex min-h-screen items-center justify-center py-12 px-4">
      <div className="w-full max-w-sm animate-fade-in">
        <BrandMark />

        <Card variant="elevated" className="p-6">
          <div className="text-center space-y-4">
            <h1 className="text-section-title text-content-primary">Reset password</h1>
            <p className="text-sm text-content-secondary">
              Password reset by email is not available in this installation. An administrator of
              this project-pilot instance can issue a reset link for you.
            </p>
            <Link href="/login" className="text-sm text-brand-300 hover:text-brand-400 transition-colors">
              Back to sign in
            </Link>
          </div>
        </Card>
      </div>
    </main>
  );
}
