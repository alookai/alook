import { ThemeToggle } from "@/components/theme/theme-toggle";
import { PublicLayout } from "@/components/layout/public-layout";

export default function PrivacyLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <PublicLayout rightSlot={<ThemeToggle />} footer="simple">
      {children}
    </PublicLayout>
  );
}
