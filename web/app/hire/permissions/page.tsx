import { OverlayScreen } from "../../../components/design/DesignScreen";

export const metadata = { title: "Hire, permissions" };

export default function Page() {
  return <OverlayScreen base="Main" modal="HirePermissions" closeHref="/" />;
}
