/** Which business a web address or email domain belongs to, and which ones are never agencies to email. */

const SECOND_LEVEL = new Set(["co", "com", "org", "net", "on", "bc", "ab", "qc", "ns", "mb", "sk", "nb", "nl", "pe"]);
/** On these, every business has its own subdomain, so the whole host is the business. */
const SITE_HOSTS = ["wixsite.com", "squarespace.com", "wordpress.com", "weebly.com", "godaddysites.com", "square.site", "webflow.io", "myshopify.com", "business.site"];
export const FREE_MAIL = new Set(["gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "yahoo.ca", "live.com", "live.ca", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "rogers.com", "bell.net", "shaw.ca", "telus.net", "sympatico.ca"]);

/** Directories, social pages, franchises and the big agency networks. */
const NEVER = new Set([
  "clutch.co", "designrush.com", "yelp.com", "yelp.ca", "facebook.com", "linkedin.com", "instagram.com", "google.com", "goo.gl", "linktr.ee",
  "yellowpages.ca", "yellowpages.com", "upcity.com", "sortlist.com", "goodfirms.co", "bbb.org",
  "wpp.com", "omnicomgroup.com", "publicisgroupe.com", "dentsu.com", "interpublic.com", "ogilvy.com", "vml.com", "bbdo.com", "ddb.com", "mccann.com",
  "leoburnett.com", "saatchi.com", "havas.com", "fastsigns.com", "signarama.com", "allegramarketingprint.com", "minutemanpress.com",
]);

/** "https://www.Studio.on.ca/x" and "hello@studio.on.ca" are both "studio.on.ca". "" when there is none. */
export function orgDomain(value: string): string {
  let host = value.trim().toLowerCase();
  if (host.includes("@") && !host.includes("/")) host = host.slice(host.lastIndexOf("@") + 1);
  else {
    try { host = new URL(host.includes("://") ? host : `https://${host}`).hostname; } catch { return ""; }
  }
  host = host.replace(/\.$/, "").replace(/^www\./, "");
  // IP addresses and single names are never a business's site.
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return "";
  if (SITE_HOSTS.some((suffix) => host.endsWith(`.${suffix}`))) return host;
  const labels = host.split(".");
  const [second, top] = labels.slice(-2);
  const keep = labels.length > 2 && SECOND_LEVEL.has(second!) && ["uk", "au", "nz", "ca"].includes(top!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

export const neverEmailDomain = (domain: string) => NEVER.has(domain) || SITE_HOSTS.includes(domain);
