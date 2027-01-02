import { buildSecurityMetadata, SecurityView } from "./security-view"

export const metadata = buildSecurityMetadata("en")

export default function SecurityPage() {
  return <SecurityView locale="en" />
}
