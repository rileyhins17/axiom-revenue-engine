/**
 * Reads a business's own website: the home page and up to four contact, about or team pages. Plain
 * fetches, no browser. Every email address is kept with the page it was printed on.
 */
import { FREE_MAIL, orgDomain } from "@/lib/finder/finder-domains";

export type FinderFetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Page = { url: string; text: string };
export type FoundEmail = { email: string; url: string };
export type SiteRead = {
  pages: Page[]; emails: FoundEmail[]; title: string; description: string; noSolicitation: boolean; fetchedAt: string;
};

export const EXTRA_PAGES = 4;
export const TEXT_LIMIT = 12_000;
const HOME_LIMIT = 4000;
/** A free Worker has little processor time, so a very large page is cut before it is parsed. */
const HTML_LIMIT = 400_000;
const TIMEOUT_MS = 8000;
const WANTED = /\/(contact|contact-us|about|about-us|team|our-team|people|our-people|meet-the-team)(\/|\.|$)/i;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ndash: "–", mdash: "—" };
const decode = (text: string) => text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
  if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
  const code = name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return Number.isInteger(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
});

export const pageText = (html: string) => decode(html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " "))
  .replace(/\s+/g, " ").trim();

const ADDRESS = /[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

/** Addresses in mailto links, in the visible text, and written as "name [at] studio [dot] com". */
export function emailsIn(html: string, text: string, siteDomain: string): string[] {
  const found = new Set<string>();
  for (const match of html.matchAll(/mailto:([^"'?\s<>]+)/gi)) {
    try { found.add(decodeURIComponent(decode(match[1]!))); } catch { /* a badly written link */ }
  }
  const spelled = text.replace(/\s*[[(]\s*at\s*[\])]\s*/gi, "@").replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, ".");
  for (const match of spelled.matchAll(ADDRESS)) found.add(match[0]);
  return [...found].map((email) => email.trim().toLowerCase().replace(/\.+$/, "")).filter((email) => {
    if (!/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(email)) return false;
    if (/\.(png|jpe?g|gif|webp|svg|css|js)$/.test(email)) return false;
    const domain = orgDomain(email);
    // Only the business's own addresses: never a vendor's or a client's that the page happens to show.
    return domain === siteDomain || FREE_MAIL.has(domain);
  });
}

export const saysNoSolicitation = (text: string) => /\b(no|do not send( us)?|we do not (accept|respond to)) (unsolicited|solicitations?)\b|\bunsolicited (e-?mails?|messages|offers|enquiries|inquiries)[^.]{0,40}\b(not|never) (be )?(accepted|answered|welcome|read)/i.test(text);

async function readHtml(url: string, siteDomain: string, fetchImpl: FinderFetch): Promise<{ url: string; html: string } | null> {
  try {
    const response = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "text/html", "user-agent": "AxiomSiteReader/1.0" } });
    const landed = response.url || url;
    if (!response.ok || orgDomain(landed) !== siteDomain) return null;
    if (!/text\/html|application\/xhtml/i.test(response.headers.get("content-type") ?? "")) return null;
    return { url: landed, html: (await response.text()).slice(0, HTML_LIMIT) };
  } catch {
    return null;
  }
}

/** Contact, about and team pages the home page links to, on the same site. */
export function pageLinks(html: string, base: string, siteDomain: string): string[] {
  const links = new Map<string, string>();
  for (const match of html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) {
    try {
      const url = new URL(decode(match[1]!), base);
      if (!["http:", "https:"].includes(url.protocol) || orgDomain(url.href) !== siteDomain || !WANTED.test(url.pathname)) continue;
      url.hash = "";
      url.search = "";
      const key = url.pathname.replace(/\/$/, "").toLowerCase();
      if (!links.has(key)) links.set(key, url.href);
    } catch { /* not a link */ }
  }
  // Contact pages first: they are the likeliest to print an address.
  return [...links.values()].sort((a, b) => Number(/contact/i.test(b)) - Number(/contact/i.test(a))).slice(0, EXTRA_PAGES);
}

export async function readSite(website: string, fetchImpl: FinderFetch, now: Date): Promise<SiteRead | null> {
  const domain = orgDomain(website);
  if (!domain) return null;
  const home = await readHtml(website, domain, fetchImpl);
  if (!home) return null;
  const read = [home];
  for (const link of pageLinks(home.html, home.url, domain)) {
    const page = await readHtml(link, domain, fetchImpl);
    if (page) read.push(page);
  }
  const emails = new Map<string, FoundEmail>();
  let noSolicitation = false;
  const pages: Page[] = [];
  let left = TEXT_LIMIT;
  read.forEach((page, index) => {
    const text = pageText(page.html);
    for (const email of emailsIn(page.html, text, domain)) if (!emails.has(email)) emails.set(email, { email, url: page.url });
    noSolicitation ||= saysNoSolicitation(text);
    const share = index === 0 ? (read.length > 1 ? HOME_LIMIT : TEXT_LIMIT) : Math.floor(left / (read.length - index));
    const kept = text.slice(0, Math.min(share, left));
    left -= kept.length;
    pages.push({ url: page.url, text: kept });
  });
  const title = decode(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(home.html)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const description = decode(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*content\s*=\s*["']([^"']{0,500})/i.exec(home.html)?.[1] ?? "");
  return { pages, emails: [...emails.values()], title, description, noSolicitation, fetchedAt: now.toISOString() };
}

/** The cheap rules that rule a site out before any AI reads it. Null when it is worth reading. */
export function prefilter(site: SiteRead, country: "CA" | "US"): string | null {
  if (country === "CA" && site.noSolicitation) return "The site says it takes no unsolicited email";
  if (!site.emails.length) return "No email address on the site";
  const heading = `${site.title} ${site.description}`;
  if (/web[\s-]?(site )?(design|develop)/i.test(heading) && !/marketing|brand|public relations|\bPR\b|advertis|social media|content|creative/i.test(heading)) {
    return "Web design or development is the main service";
  }
  const staff = site.pages.flatMap((page) => [...page.text.matchAll(/\b(\d{2,5})\+?\s+(?:employees|staff|team members)\b/gi)].map((match) => Number(match[1])));
  if (staff.some((n) => n > 50)) return "More than about 50 staff";
  return null;
}
