import { createFileRoute, Link } from "@tanstack/react-router";
import { Bell, KeyRound, ShieldCheck, Users } from "lucide-react";
import { NotificationChannelsPanel } from "@/components/notification-channels-panel";
import { useAccess } from "@/components/owner-gate";
import { AccountsPanel } from "@/components/settings/accounts-panel";
import { OwnerSecurity } from "@/components/settings/owner-access";
import { AccessManagement } from "@/components/settings/service-access";
import { PageHeading } from "@/components/shared";

/** `account` is every account's own page; the others need platform or account authority. */
const SECTIONS = {
  compte: { label: "Mon compte", icon: ShieldCheck, need: "account" },
  comptes: { label: "Comptes et accès", icon: Users, need: "accounts" },
  services: { label: "Secrets et services", icon: KeyRound, need: "platform" },
  notifications: { label: "Notifications", icon: Bell, need: "platform" },
} as const;
type Section = keyof typeof SECTIONS;
/** Former section names, kept so bookmarks and links keep working. */
const ALIASES: Record<string, Section> = { proprietaire: "compte" };

export const Route = createFileRoute("/settings")({
  validateSearch: (search: Record<string, unknown>): { section?: Section } => {
    const value = typeof search.section === "string" ? search.section : "";
    return {
      section:
        value in SECTIONS ? (value as Section) : value in ALIASES ? ALIASES[value] : undefined,
    };
  },
  component: Settings,
});

function Settings() {
  const access = useAccess();
  const visible = (Object.keys(SECTIONS) as Section[]).filter((key) => {
    const need = SECTIONS[key].need;
    return need === "account" || (need === "accounts" ? access.manageAccounts : access.platform);
  });
  const requested = Route.useSearch().section ?? "compte";
  const section = visible.includes(requested) ? requested : "compte";
  return (
    <>
      <PageHeading
        eyebrow={access.platform ? "Administration" : "Votre compte"}
        title="Réglages"
        description={
          access.platform
            ? "Votre compte, les comptes et leurs accès, les secrets et identités de service, les canaux d’alerte."
            : "Vos clés d’accès, vos sessions et votre nom affiché."
        }
      />
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Sections des réglages">
          {visible.map((key) => {
            const Icon = SECTIONS[key].icon;
            return (
              <Link
                key={key}
                to="/settings"
                search={{ section: key }}
                aria-current={section === key ? "page" : undefined}
              >
                <Icon size={15} />
                {SECTIONS[key].label}
              </Link>
            );
          })}
        </nav>
        <div className="settings-body">
          {section === "compte" && <OwnerSecurity />}
          {section === "comptes" && <AccountsPanel />}
          {section === "services" && <AccessManagement />}
          {section === "notifications" && <NotificationChannelsPanel />}
        </div>
      </div>
    </>
  );
}
