import { OverlayScreen } from "../../../components/design/DesignScreen";

export const metadata = { title: "Hire, fund" };

export default function Page() {
  return <OverlayScreen base="Main" modal="HireFund" closeHref="/" />;
}
