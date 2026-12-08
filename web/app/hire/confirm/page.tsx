import { OverlayScreen } from "../../../components/design/DesignScreen";

export const metadata = { title: "Hire, check and sign" };

export default function Page() {
  return <OverlayScreen base="Main" modal="HireConfirm" closeHref="/" />;
}
