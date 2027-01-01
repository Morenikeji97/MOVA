import { FacebookIcon, InstagramIcon } from "@/components/ui/icons";
import { socialLinks } from "@/lib/social";
import { cn } from "@/lib/utils";

/** "Follow us" buttons for the footer (dark) and waitlist success screens. */
export function SocialLinks({ dark = false, className }: { dark?: boolean; className?: string }) {
  const links = socialLinks();
  if (links.length === 0) return null;

  return (
    <div className={className}>
      <p className={cn("text-sm font-semibold", dark ? "text-white" : "text-ink")}>Follow us</p>
      <ul className="mt-2 flex flex-wrap gap-2">
        {links.map(({ name, href }) => {
          const Icon = name === "Instagram" ? InstagramIcon : FacebookIcon;
          return (
            <li key={name}>
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(
                  "flex h-11 items-center gap-2 rounded-lg border px-4 text-sm font-semibold",
                  dark
                    ? "border-white/30 text-white hover:border-white hover:bg-white/10"
                    : "border-ink bg-white text-ink hover:bg-band",
                )}
              >
                <Icon size={18} />
                {name}
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
