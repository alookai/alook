import { buildContactMetadata, ContactView } from "./contact-view"

export const metadata = buildContactMetadata("en")

export default function ContactPage() {
  return <ContactView />
}
