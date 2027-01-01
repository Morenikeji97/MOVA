/**
 * ShipMova's social pages ("Follow us", components/ui/social-links.tsx).
 * Each button only appears once its address is set, so there is never a
 * dead link. Set in Netlify; redeploy after changing one.
 */
export type SocialLink = { name: "Instagram" | "Facebook"; href: string };

export function socialLinks(): SocialLink[] {
  return [
    // Named in full: Next.js only inlines literal process.env.NEXT_PUBLIC_*.
    { name: "Instagram" as const, href: process.env.NEXT_PUBLIC_INSTAGRAM_URL?.trim() ?? "" },
    { name: "Facebook" as const, href: process.env.NEXT_PUBLIC_FACEBOOK_URL?.trim() ?? "" },
  ].filter((l) => l.href.startsWith("https://"));
}
