import { redirect } from "next/navigation";

// The full copilot moved to /chat (2026-12-07). Old links keep working, with their question.
export default async function CopilotPage({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const { q } = await searchParams;
  const text = (Array.isArray(q) ? q[0] : q)?.slice(0, 500);
  redirect(text ? `/chat?q=${encodeURIComponent(text)}` : "/chat");
}
