import Link from "next/link";
import { AppHeader } from "@/components/AppHeader";
import { DraftPreview } from "./DraftPreview";
import "../../copilot/copilot.css";

// Placeholder until the deploy flow (Fund, Permissions, Confirm) is built.
export default async function DeployPage({ params }: { params: Promise<{ strategy: string }> }) {
  const { strategy } = await params;
  return (
    <div className="fl-page">
      <AppHeader active="/" />
      <main className="fl-shell">
        <span className="fl-eyebrow">Deploy</span>
        <h1 className="deploy-stub__title">{strategy}</h1>
        <DraftPreview />
        <p className="deploy-stub__text">
          The deploy flow (connect Solflare, permissions, sign) is the next screen to build. <Link href="/chat">Back to the copilot</Link>
        </p>
      </main>
    </div>
  );
}
