/**
 * Clean product link: the URL opened in the browser usually comes with tracking parameters and search fragments
 * (Amazon: `/ref=...?crid=...&sprefix=...`). The link that goes to the group is the page's canonical one (`link
 * rel=canonical` or `og:url`), without those parameters; on Amazon, the short `/dp/<ASIN>` form.
 */
const TRACKING_PARAM =
  /^(utm_.*|gclid|fbclid|msclkid|dclid|gbraid|wbraid|ref|ref_|tag|linkcode|linkid|pf_rd_.*|pd_rd_.*|qid|sr|sprefix|crid|keywords|dib|dib_tag|content-id|cv|spm|scm|pvid|aff|aff_.*|affiliate.*|campaign.*|origin|sort|th|psc|searchid|trk|trkid|mc_cid|mc_eid|_encoding|smid|ie|s|sbo)$/i;

const AMAZON_DP = /\/(?:[^/]+\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/;

/** Same registrable domain (the last 2 or 3 labels) to accept the canonical link. */
function sameSite(a: URL, b: URL): boolean {
  const tail = (host: string): string => host.split(".").slice(-3).join(".");
  return (
    a.hostname === b.hostname ||
    tail(a.hostname) === tail(b.hostname) ||
    b.hostname.endsWith(`.${a.hostname}`)
  );
}

/** URL without tracking parameters, fragment or the `/ref=...` segment; empty if it is not http(s). */
export function cleanLink(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "";
  url.hash = "";
  url.username = "";
  url.password = "";
  if (/(^|\.)amazon\./i.test(url.hostname)) {
    const dp = AMAZON_DP.exec(url.pathname);
    if (dp) return `${url.origin}/dp/${dp[1]}`;
  }
  url.pathname = url.pathname.replace(/\/ref=[^/]*/i, "");
  for (const key of [...url.searchParams.keys()]) if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
  const query = url.searchParams.toString();
  url.search = query === "" ? "" : `?${query}`;
  return url.toString();
}

/** The link to give the group: the page's canonical one (same site), cleaned; otherwise the URL itself, cleaned. */
export function productLink(pageUrl: string, canonical: string): string {
  try {
    const page = new URL(pageUrl);
    if (canonical !== "") {
      const canon = new URL(canonical, page);
      if ((canon.protocol === "https:" || canon.protocol === "http:") && sameSite(page, canon))
        return cleanLink(canon.toString());
    }
  } catch {
    // Invalid canonical: use the URL itself.
  }
  return cleanLink(pageUrl);
}
